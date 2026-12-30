"""Run the Blood storyboard against three real PTYs, not the host desktop."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from itertools import groupby
import json
import os
from pathlib import Path
import select
import shutil
import signal
import socket
import subprocess as sp
import tempfile
from threading import Barrier
import time

ARGOS = os.getenv('ARGOS_BIN', './argos')
LIMIT = 5
# OSC title follows mouse-mode setup. Mirror every received byte, including escapes.
TTY = r'''
import os, socket, sys, tty
tty.setraw(0)
s = socket.socket(socket.AF_UNIX)
s.connect(sys.argv[1])
s.sendall(bytes("%d %d\n" % os.get_terminal_size(0), "ascii"))
os.write(1, b'\x1b[?1002h\x1b[?1006h\x1b]2;' + sys.argv[2].encode() + b'\x07ready')
while data := os.read(0, 4096):
    s.sendall(data)
    os.write(1, b'#')
'''


def save(path, data):
    path.write_text(json.dumps(data, sort_keys=True, indent=2) + '\n')


def stop(child):
    child.terminate()
    try:
        child.wait(timeout=2)
    except sp.TimeoutExpired:
        child.kill()
        child.wait()


class Actor:
    def __init__(self, stack, banner, i, terminal):
        self.sock = stack.enter_context(socket.socket(socket.AF_UNIX))
        self.sock.settimeout(LIMIT)
        self.sock.connect(banner['rpc_socket'])
        self.stream = stack.enter_context(self.sock.makefile('rb'))
        self.terminal = stack.enter_context(terminal)
        name = ['alpha', 'bravo', 'charlie'][i]
        w = self.call('wait_window', title=name, timeout_ms=4000)
        self.pid = w['pid']
        self.win = w['win_id']
        self.seq = w['damage_seq']
        seat = [0, 1, 0][i]
        self.grant = self.call('input_lease_acquire', win_id=self.win, seat=seat,
                               classes=['keys', 'buttons', 'motion'], ttl_ms=30000)['grant_id']
        # Use the actual PTY grid, not the initial size requested from foot.
        terminal.settimeout(LIMIT)
        with terminal.makefile("rb", buffering=0) as stream:
            cols, rows = map(int, stream.readline().split())
        x, y = 11 + i * 6, 6 + i * 3
        steps = [dict(turn=1, kind='key', value=name[0]), dict(turn=2, kind='type', value=name[1:])]
        for turn, kind, cell in [(3, 'down', x), (4, 'move', x+20), (5, 'up', x+20)]:
            steps.append(dict(turn=turn, kind=kind, nx=(cell-.5)/cols, ny=(y-.5)/rows))
        steps.append(dict(turn=6, kind='key', value='xyz'[i]))
        self.track = dict(actor=name, principal='driver-' + name, seat=seat, win_id=self.win,
                          width=w['width'], height=w['height'], steps=steps)
        self.expected = (name + f'\x1b[<0;{x};{y}M\x1b[<32;{x+20};{y}M\x1b[<0;{x+20};{y}m' + 'xyz'[i]).encode()
        self.observed = b''

    def call(self, method, **params):
        request = dict(jsonrpc='2.0', id=1, method=method, params=params)
        self.sock.sendall(json.dumps(request).encode() + b'\n')
        reply = json.loads(self.stream.readline())
        assert 'result' in reply, (request, reply)
        return reply['result']

    def deliver(self, barrier, event):
        barrier.wait(timeout=LIMIT)
        reply = self.call('input_lease_batch', grant_id=self.grant, events=[event])
        assert reply['applied'] == 1, reply

    def verify(self, deadline):
        while len(self.observed) < len(self.expected):
            self.terminal.settimeout(max(.001, deadline-time.monotonic()))
            data = self.terminal.recv(4096)
            self.observed += data
            assert data and self.expected.startswith(self.observed), (self.expected, self.observed)
        frame = self.call('wait_damage', win_id=self.win, since_seq=self.seq, timeout_ms=3000)
        assert frame['damage_seq'] > self.seq and time.monotonic() < deadline, frame
        return dict(actor=self.track['actor'], expected=self.expected.decode(), observed=self.observed.decode(),
                    before=self.seq, after=frame['damage_seq'])


def execute(actors, independent, directory, stalled):
    tracks = [a.track for a in actors]
    path = directory / 'tracks.json'
    save(path, tracks)
    plan = json.loads(sp.check_output([ARGOS, 'story-plan', path], timeout=LIMIT))
    assert len(plan) == 18
    if stalled:
        independent.send_signal(signal.SIGSTOP)
        _, status = os.waitpid(independent.pid, os.WUNTRACED)
        assert os.WIFSTOPPED(status)
    checks = []
    start = time.monotonic()
    try:
        with ThreadPoolExecutor(max_workers=3) as pool:
            for turn, group in groupby(plan, key=lambda c: c['turn']):
                cues = list(group)
                assert [c['track'] for c in cues] == [0, 1, 2], turn
                barrier = Barrier(3)
                jobs = [pool.submit(actors[c['track']].deliver, barrier, c['event']) for c in cues]
                for job in jobs:
                    job.result(timeout=LIMIT)
        for actor in actors[:2]:
            checks.append(actor.verify(start + LIMIT))
        elapsed = time.monotonic() - start
        if stalled:
            assert not select.select([actors[2].terminal], [], [], 0)[0]
    finally:
        if stalled:
            independent.send_signal(signal.SIGCONT)
    checks.append(actors[2].verify(time.monotonic() + LIMIT))
    for actor in actors:
        actor.call('input_lease_release', grant_id=actor.grant)
    assert not select.select([a.terminal for a in actors], [], [], 0)[0]
    return plan, dict(stalled=stalled, tracks=tracks, recipients=[c['observed'] for c in checks]), dict(
        stalled=stalled, checks=checks, sibling_seconds=elapsed, limit_seconds=LIMIT)


def audit(path, tracks, plan):
    """Normalize connection-local refs only after checking owner, target and every applied event."""
    owners, active, delivered = {}, {}, []
    targets = {(t['win_id'], t['seat']): i for i, t in enumerate(tracks)}
    for record in map(json.loads, path.read_text().splitlines()):
        action = record['entry'].get('Action', {})
        method = action.get('method')
        if method not in ('input_lease_acquire', 'input_lease_batch', 'input_lease_release'):
            continue
        owner = record['principal']
        params = json.loads(action['params_json'])
        if method == 'input_lease_acquire':
            i = targets[params['win_id'], params['seat']]
            assert owner not in owners and i not in owners.values()
            owners[owner] = i
            active[owner] = record['seq']
        else:
            assert active[owner] == params['lease_ref']
            if method == 'input_lease_release':
                del active[owner]
            else:
                i = owners[owner]
                cue = plan[len(delivered)]
                assert params['events'] == [c['event'] for c in plan if c['track'] == i and c['turn'] == cue['turn']]
                delivered.append(dict(turn=cue['turn'], track=i, event=params['events'][0]))
    assert not active and len(owners) == len(tracks)
    delivered.sort(key=lambda c: (c['turn'], c['track']))
    assert delivered == plan
    return delivered, {tracks[i]['principal']: owner for owner, i in owners.items()}


def scenario(directory, stalled):
    directory.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        env = dict(os.environ, HOME=tmp, XDG_RUNTIME_DIR=tmp, XDG_STATE_HOME=tmp, ARGOS_SEATS='2')
        for var in ['DISPLAY', 'WAYLAND_SOCKET', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME']:
            env.pop(var, None)

        def launch(*args):
            child = sp.Popen(args, env=env, stdout=sp.PIPE)
            stack.callback(stop, child)
            return child

        daemon = launch(ARGOS, 'start')
        assert select.select([daemon.stdout], [], [], LIMIT)[0]
        banner = json.loads(daemon.stdout.readline())
        env['WAYLAND_DISPLAY'] = banner['wayland_socket']
        server_path = tmp + '/server'
        server = launch('foot', '-d', 'error', '-o', 'pad=0x0', '--server=' + server_path, '--print-pid=1')
        assert select.select([server.stdout], [], [], LIMIT)[0] and int(server.stdout.readline()) == server.pid
        listener = stack.enter_context(socket.socket(socket.AF_UNIX))
        listener.bind(tmp + '/tty')
        listener.settimeout(LIMIT)
        listener.listen()
        actors = []
        for i, name in enumerate(['alpha', 'bravo', 'charlie']):
            cmd = ['footclient', '-s', server_path] if i < 2 else ['foot', '-d', 'error', '-o', 'pad=0x0']
            child = launch(*cmd, '-W', '80x24', 'python3', '-c', TTY, tmp + '/tty', name)
            actors.append(Actor(stack, banner, i, listener.accept()[0]))
        assert [a.pid for a in actors] == [server.pid, server.pid, child.pid]
        plan, trace, report = execute(actors, child, directory, stalled)
        stop(child)
        stop(server)
        daemon.terminate()
        daemon.wait(timeout=LIMIT)
        shutil.copyfile(banner['journal_path'], directory / 'events.jsonl')
        trace['cues'], report['principals'] = audit(directory / 'events.jsonl', trace['tracks'], plan)
        return trace, report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--runs', type=int, default=10)
    args = parser.parse_args()
    if args.runs < 1 or not __debug__:
        parser.error('positive run count and enabled assertions required')
    baseline = None
    for run in range(1, args.runs+1):
        directory = args.out / f'run-{run:02d}'
        results = [scenario(directory / mode, mode == 'stalled') for mode in ('live', 'stalled')]
        save(directory / 'trace.json', [trace for trace, _ in results])
        current = (directory / 'trace.json').read_bytes()
        if baseline is None:
            baseline = current
        save(directory / 'report.json', dict(identical=current == baseline, scenarios=[r for _, r in results]))
        assert current == baseline, directory
        print(f'PASS {run}/{args.runs}: 3 exact recipients, stalled peer, identical logical trace')


if __name__ == '__main__':
    main()
