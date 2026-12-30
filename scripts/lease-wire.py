"""Black-box input lease tests. Python stdlib only, no host display or toolkit."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
import signal
import socket
import struct
import subprocess
import tempfile
import time
from contextlib import ExitStack


def words(*args):
    return struct.pack(f'={len(args)}I', *args)


def connect(path):
    sock = stack.enter_context(socket.socket(socket.AF_UNIX))
    sock.settimeout(3)
    sock.connect(path)
    return sock


class Control:
    def __init__(self, path):
        self.sock = connect(path)
        self.stream = stack.enter_context(self.sock.makefile('rb'))

    def __call__(self, method, error=None, **params):
        req = dict(jsonrpc='2.0', id=1, method=method, params=params)
        self.sock.sendall(json.dumps(req).encode() + b'\n')
        reply = json.loads(self.stream.readline())
        if error:
            assert reply.get('error', {}).get('code') == error, (req, reply)
            return
        assert 'result' in reply, (req, reply)
        return reply['result']

    def acquire(self, win, seat=0, **kwargs):
        result = self('input_lease_acquire', win_id=win, seat=seat,
                      classes=['keys', 'motion', 'buttons'], **kwargs)
        return result and result['grant_id']

    def batch(self, grant, *events, **kwargs):
        return self('input_lease_batch', grant_id=grant, events=events, **kwargs)

    def release(self, grant):
        self('input_lease_release', grant_id=grant)

    def ends(self):
        return self('input_lease_events')['events']


class Peer:
    """One mapped xdg_toplevel. wl_display.sync delimits observations."""
    def __init__(self, path, seat):
        self.sock = connect(path)
        self.reader = stack.enter_context(self.sock.makefile('rb'))
        self.globals = {}
        self.cancelled = []
        self.selected = set()
        self.call(1, 1, 2)  # get_registry
        self.sync()
        for oid, interface in enumerate(('wl_compositor', 'wl_shm', 'xdg_wm_base', 'wl_seat'), 3):
            name = self.globals[interface][seat if oid == 6 else 0]
            text = interface.encode() + b'\0'
            self.send(2, 0, words(name, len(text)) + text.ljust((len(text)+3) & ~3, b'\0') + words(1, oid))
        self.call(6, 1, 7)  # keyboard
        self.call(6, 0, 8)  # pointer
        self.call(3, 0, 9)  # surface
        self.call(5, 2, 10, 9)
        self.call(10, 1, 11)  # toplevel
        self.call(9, 6)
        self.sync()
        fd = os.memfd_create('wire-peer')
        try:
            os.ftruncate(fd, 65536)
            self.send(4, 0, words(12, 65536), [(socket.SOL_SOCKET, socket.SCM_RIGHTS, words(fd))])
        finally:
            os.close(fd)
        self.call(12, 0, 13, 0, 128, 128, 512, 1)
        self.call(9, 1, 13, 0, 0)
        self.damage(0)
        self.sync()

    def send(self, oid, op, payload, fds=()):
        header = words(oid, (len(payload) + 8) << 16 | op)
        assert self.sock.sendmsg([header, payload], fds) == len(payload) + 8

    def call(self, oid, op, *args):
        self.send(oid, op, words(*args))

    def damage(self, x):
        self.call(9, 2, x, 0, 4, 4)
        self.call(9, 6)
        self.sync()

    def sync(self):
        self.call(1, 0, 14)
        trace = []
        while True:
            oid, op, size = struct.unpack('=IHH', self.reader.read(8))
            payload = self.reader.read(size - 8)
            if oid == 14:
                return trace
            if oid == 1 and op == 0:
                raise AssertionError(payload)
            if oid == 2 and op == 0:
                name, n = struct.unpack_from('=II', payload)
                self.globals.setdefault(payload[8:7+n].decode(), []).append(name)
            if oid == 5:
                self.send(5, 3, payload)
            if oid in (10, 16):
                self.send(oid, 4, payload)
            if (oid, op) in ((20, 2), (23, 1)):
                self.cancelled.append(oid)
            if (oid, op) in ((19, 5), (22, 1)) and payload != words(0):
                self.selected.add(oid)
            if oid in (7, 8):
                # Strip serial and event time only, never key/button state or coordinates.
                skip = {7: {1: 1, 2: 1, 3: 2, 4: 1}, 8: {0: 1, 1: 1, 2: 1, 3: 2, 4: 1}}
                data = struct.unpack(f'={len(payload)//4}I', payload)
                if op == 3:
                    self.serial = data[0]
                trace.append((oid, op, *data[skip[oid].get(op, 0):]))


def key(name, action='tap'):
    return dict(kind='key', key=name, action=action)


def pointer(kind, x=10):
    return dict(kind='pointer', pointer_kind=kind, x=x, y=10)


def run(seats, order):
    global stack
    with ExitStack() as stack:
        tmp = stack.enter_context(tempfile.TemporaryDirectory())
        proc = stack.enter_context(subprocess.Popen([os.getenv('ARGOS_BIN', './argos'), 'start'],
            stdout=subprocess.PIPE, env=dict(os.environ, XDG_RUNTIME_DIR=tmp, ARGOS_SEATS=str(seats))))
        stack.callback(proc.terminate)
        banner = json.loads(proc.stdout.readline())
        clients = [Control(banner['rpc_socket']) for _ in range(2)]
        peers = [Peer(banner['wayland_socket'], seat) for seat in (0, seats-1)]
        a, b = clients
        assert len(a('windows')) == 2
        if order == [0]*6 + [1]*6:
            deadlines(proc, a, b, peers, seats)
        grants = [a.acquire(1), b.acquire(2, seats-1)]
        traces = [[], []]
        steps = [[key('Shift', 'down'), pointer('down'), key(letter), pointer('move', 30),
                  pointer('up', 30), key('Shift', 'up')] for letter in 'ab']
        for i in order:
            result = clients[i].batch(grants[i], steps[i].pop(0))
            assert result['applied'] == 1, result
            traces[i].extend(peers[i].sync())
            assert not peers[1-i].sync()
        for i in range(2):
            clients[i].release(grants[i])
            traces[i].extend(peers[i].sync())
            assert (7, 3, [30, 48][i], 1) in traces[i] and (8, 3, 272, 0) in traces[i], traces
        if order[0] == 1:
            boundaries(a, b, peers, banner, seats, proc)
        return traces


def deadlines(proc, a, b, peers, seats):
    def sleeps():
        # Each blocking poll yields a voluntary context switch on Linux.
        with open(f'/proc/{proc.pid}/status') as status:
            return next(int(line.split()[1]) for line in status if line.startswith('voluntary_ctxt_switches:'))

    grant = a.acquire(1, ttl_ms=5000)
    time.sleep(.35)  # let the initial journal and damage flush finish
    before = sleeps()
    time.sleep(1)
    wakes = sleeps() - before
    assert wakes <= 2, wakes
    p, q = peers

    def release_time(start):
        # Read only. No sync, damage or RPC can wake the daemon on our behalf.
        while True:
            oid, op, size = struct.unpack('=IHH', p.reader.read(8))
            payload = p.reader.read(size - 8)
            if (oid, op) == (7, 3):
                assert payload[8:] == words(30, 0), payload
                return (time.monotonic() - start) * 1000

    a.batch(grant, key('a', 'down'))
    assert (7, 3, 30, 1) in p.sync()
    start = time.monotonic()
    a('input_lease_renew', grant_id=grant, ttl_ms=80)
    before = sleeps()
    idle = release_time(start)
    time.sleep(.04)
    expiry_wakes = sleeps() - before
    assert 1 <= expiry_wakes <= 2 and 78 <= idle < 100, (expiry_wakes, idle)
    assert a.ends()[-1]['reason'] == 'expired'

    grant = a.acquire(1, ttl_ms=5000)
    other = b.acquire(2, seats-1)
    a.batch(grant, key('a', 'down'))
    assert (7, 3, 30, 1) in p.sync()
    samples = []
    with ThreadPoolExecutor(max_workers=1) as pool:
        start = time.monotonic()
        a('input_lease_renew', grant_id=grant, ttl_ms=30)
        expiry = pool.submit(release_time, start)
        while not expiry.done():
            sent = time.monotonic()
            assert b.batch(other, key('b'))['applied'] == 1
            samples.append((time.monotonic() - sent) * 1000)
            q.damage(len(samples) % 120)
            assert time.monotonic() - start < 1
        loaded = expiry.result()
    b.release(other)
    # Drain only modifier reset and secondary seat leave before trace comparison.
    assert p.sync() == [(7, 4, 0, 0, 0, 0)]
    assert q.sync() == [(7, 4, 0, 0, 0, 0)] + ([(7, 2, 9)] if seats > 1 else [])
    assert len(samples) >= 10 and a.ends()[-1]['reason'] == 'expired'
    p99 = sorted(samples)[len(samples) * 99 // 100]
    assert 28 <= loaded < 50 and p99 < 10, (loaded, p99)
    print(f'PASS 5s lease: {wakes} switches/s, silent 80 ms key-up {idle:.3f} ms ({expiry_wakes} wake), '
          f'{len(samples)} input + damage cycles, batch p99 {p99:.3f} ms, loaded 30 ms key-up {loaded:.3f} ms')


def after_poll_delay(proc, client, method, **params):
    # Hold the daemon in its poll and queue the request before resuming.
    # The elapsed poll exceeds the TTL, but the client has 250 ms to use it.
    time.sleep(.005)
    proc.send_signal(signal.SIGSTOP)
    try:
        os.waitpid(proc.pid, os.WUNTRACED)
        time.sleep(.4)
        req = dict(jsonrpc='2.0', id=1, method=method, params=dict(params, ttl_ms=250))
        client.sock.sendall(json.dumps(req).encode() + bytes([10]))
    finally:
        proc.send_signal(signal.SIGCONT)
    return json.loads(client.stream.readline())['result']


def isolation(a, b, p, proc):
    # Use a valid keyboard serial and two distinct selection sources.
    a('key', win_id=1, key='Shift', action='down')
    p.sync()
    managers = [(18, 'wl_data_device_manager')]
    desktop = 'zwp_primary_selection_device_manager_v1' in p.globals
    if desktop:
        managers.append((21, 'zwp_primary_selection_device_manager_v1'))
    for manager, iface in managers:
        name = p.globals[iface][0]
        text = iface.encode() + bytes(1)
        p.send(2, 0, words(name, len(text)) + text.ljust((len(text)+3) & ~3, bytes(1)) + words(1, manager))
        p.call(manager, 1, manager+1, 6)
        p.call(manager, 0, manager+2)
        p.send(manager+2, 0, words(11) + b'text/plain' + bytes(2))
        p.call(manager+1, int(manager == 18), manager+2, p.serial)
    p.sync()
    assert p.selected == {manager+1 for manager, _ in managers} and not p.cancelled, (p.selected, p.cancelled)
    # Idle long enough for a stale pre-poll clock to consume the entire TTL.
    g = after_poll_delay(proc, a, 'input_lease_acquire', win_id=1,
                         classes=['keys', 'buttons', 'motion'])['grant_id']
    assert a.batch(g, pointer('click'))['applied'] == 1
    trace = p.sync()
    press = trace.index((8, 3, 272, 1))
    masks = [ev[2] for ev in trace[:press] if ev[:2] == (7, 4)]
    assert masks and masks[-1] == 0, trace
    a.release(g)
    p.sync()
    g = a.acquire(1)
    assert a.batch(g, key('a'))['applied'] == 1
    trace = p.sync()
    masks = [ev[2] for ev in trace[:trace.index((7, 3, 30, 1))] if ev[:2] == (7, 4)]
    assert masks and masks[-1] == 0, trace
    a.release(g)
    a('key', win_id=1, key='Shift', action='up')
    p.sync()
    g = a.acquire(1, ttl_ms=2000)
    after_poll_delay(proc, a, 'input_lease_renew', grant_id=g)
    # A key-only grant cannot deliver supplementary characters. Never paste instead.
    assert a.batch(g, dict(kind='type', text='🙂'))['refused']['reason'] == 'no_text_sink'
    assert a.batch(g, dict(kind='type', text='Aλ'), dict(pointer('drag'), to_x=60, to_y=20))['applied'] == 2
    a.release(g)
    p.sync()
    assert not p.cancelled
    if not desktop:
        return
    # A data-device drag is seat-wide, unlike an implicit pointer grab.
    g = a.acquire(1)
    other = b.acquire(2)
    a.batch(g, pointer('down'))
    p.sync()
    p.call(19, 0, 0, 9, 0, p.serial)
    p.sync()
    refused = b.batch(other, pointer('move'))
    assert refused['refused']['reason'] == 'busy', refused
    a.release(g)
    b.release(other)
    # Drain only modifier reset and secondary seat leave before trace comparison.
    assert p.sync() == [(7, 4, 0, 0, 0, 0)]
    assert q.sync() == [(7, 4, 0, 0, 0, 0)] + ([(7, 2, 9)] if seats > 1 else [])
    p.sync()


def boundaries(a, b, peers, banner, seats, proc):
    p, q = peers
    admin = Control(banner['admin_socket'])
    if seats == 1:
        isolation(a, b, p, proc)
        q.sync()
    if seats == 2:
        a.acquire(1, seat=1, error=-32012)
        g = b.acquire(2, seat=1)
        refused = b.batch(g, dict(kind='type', text='λ'))
        assert refused['refused']['reason'] == 'no_text_sink', refused
        b.release(g)
    g = a.acquire(1, region=dict(x=0, y=0, width=50, height=50))
    b.batch(g, key('a'), error=-32009)
    b('type', win_id=1, text='blocked', error=-32013)
    a.batch(g, key('a'), dict(kind='focus'), error=-32602)
    a.batch(g, key('a'), dict(pointer('drag'), to_x=90, to_y=10), error=-32602)
    assert not p.sync() and not q.sync()
    seq = a('windows')[0]['damage_seq']
    p.damage(90)
    assert a.batch(g, key('a'), expect_seq=seq)['applied'] == 1
    assert (7, 3, 30, 1) in p.sync()
    p.damage(0)
    a.batch(g, key('a'), expect_seq=seq, error=-32010)
    seq = a('windows')[0]['damage_seq']
    for _ in range(66):
        p.damage(90)
    a.batch(g, key('a'), expect_seq=seq, error=-32010)
    assert not p.sync()
    held = a.batch(g, key('Shift', 'down'))
    failed = a.batch(g, key('a', 'down'), key('b', 'up'))
    assert failed['held'] == held['held'] and failed['released']['keys'] == [30]
    assert p.sync().count((7, 3, 30, 0)) == 1
    admin('human_control', win_id=1, active=True)
    assert a.ends()[-1]['reason'] == 'taken_over'
    assert p.sync().count((7, 3, 42, 0)) == 1
    a.acquire(1, error=-32011)
    assert not p.sync()
    admin('human_control', win_id=1, active=False)
    g = a.acquire(1)
    admin('viewer_attach')
    admin('viewer_key', win_id=1, key=30, pressed=True)
    admin('viewer_key', win_id=1, key=30, pressed=False)
    assert a.ends()[-1]['reason'] == 'preempted'
    admin('viewer_detach')
    assert (7, 3, 30, 0) in p.sync()
    # A second toplevel on the same connection cannot bypass the grant.
    p.call(3, 0, 15)
    p.call(5, 2, 16, 15)
    p.call(16, 1, 17)
    p.call(17, 1, 11)  # set_parent
    p.call(15, 6)
    p.sync()
    p.call(15, 1, 13, 0, 0)
    p.call(15, 2, 0, 0, 128, 128)
    p.call(15, 6)
    p.sync()
    g = a.acquire(1)
    b('type', win_id=3, text='blocked', error=-32013)
    b.acquire(3, error=-32008)
    assert not p.sync()
    a.release(g)
    b.release(b.acquire(3))
    first = b.ends()
    for _ in range(100):
        a.release(a.acquire(1))
    assert first and first == b.ends()
    g = a.acquire(1, ttl_ms=2000)
    a.batch(g, key('a', 'down'), pointer('down'))
    a('input_lease_renew', grant_id=g, ttl_ms=20)
    deadline = time.monotonic() + 2
    while a.ends()[-1]['grant_id'] != g:
        assert time.monotonic() < deadline
    assert a.ends()[-1]['reason'] == 'expired'
    trace = p.sync()
    assert trace.count((7, 3, 30, 0)) == trace.count((8, 3, 272, 0)) == 1, trace
    g = a.acquire(1)
    a.batch(g, key('a', 'down'), pointer('down'))
    a.sock.shutdown(socket.SHUT_WR)
    assert a.stream.read() == b''
    trace = p.sync()
    assert trace.count((7, 3, 30, 0)) == trace.count((8, 3, 272, 0)) == 1 and not q.sync()
    fresh = Control(banner['rpc_socket'])
    fresh.batch(g, key('b'), error=-32009)
    assert not fresh.ends()
    g = fresh.acquire(1)
    p.call(9, 1, 0, 0, 0)
    p.call(9, 6)
    p.sync()
    assert [e['reason'] for e in fresh.ends()] == ['target_gone']


for count in (1, 2):
    solo = run(count, [0]*6 + [1]*6)
    assert solo == run(count, [0, 1]*6) == run(count, [1, 0]*6)
    print('PASS', count, 'seats: serial-normalized traces, silent other peer')
