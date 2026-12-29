"""Run one isolated two-seat experiment under dbus-run-session."""
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess as sp
import sys
import tempfile
import time

APP, MODE = sys.argv[1:]
if APP not in ('foot', 'mousepad', 'featherpad', 'chrome') or MODE not in ('shared', 'separate'):
    raise SystemExit('expected: foot|mousepad|featherpad|chrome separate|shared')
SHARED = MODE == 'shared'
SIDES = (0, 1)
EDITOR = APP in ('mousepad', 'featherpad')
TTY = r'''
import os, sys, tty
tty.setraw(0)
os.write(1, b'\x1b[?1002h\x1b[?1006h')
with open(sys.argv[1], 'wb', buffering=0) as f:
    while True:
        f.write(os.read(0, 4096))
'''
PAGE = '''<body style="margin:0"><textarea autofocus style="width:100%;height:100%"></textarea>
<script>
const t=document.querySelector('textarea'); let log='';
function report(){document.title='probe:'+t.value+':'+log+':end'}
t.oninput=report;
t.onpointerdown=e=>{log+='D'; report()};
t.onpointermove=e=>{if(e.buttons){log+='M'; report()}};
t.onpointerup=e=>{log+='U'; report()}; report();
</script>'''


def until(fn, timeout=6):
    deadline = time.monotonic() + timeout
    while not (v := fn()):
        if time.monotonic() > deadline:
            raise TimeoutError(fn)
        time.sleep(.025)
    return v


def launch(*args):
    with (root / f'{len(children)}.log').open('wb') as log:
        children.append(sp.Popen(args, start_new_session=True, stderr=log, stdout=log))


def rpc(method, **params):
    request = dict(jsonrpc='2.0', id=1, method=method, params=params)
    stream.write(json.dumps(request).encode() + b'\n')
    reply = json.loads(stream.readline())
    if 'error' in reply:
        raise RuntimeError(reply)
    return reply['result']


def event(i, kind, code=0, down=False, x=0, y=0):
    return rpc('seat_probe', seat=i, win_id=ids[i], kind=kind, code=code, down=down, x=x, y=y)


def tap(i, code):
    event(i, 'key', code, True)
    event(i, 'key', code)


def save():
    for i in SIDES:
        event(i, 'key', 29, True)
        event(i, 'mods', 4)
        tap(i, 31)
        event(i, 'key', 29)
        event(i, 'mods')


def readback():
    if APP == 'chrome':
        titles = {w['win_id']: w['title'] for w in rpc('windows')}
        return [titles[k].split('probe:')[1].split(':end')[0].split(':') for k in ids]
    result = []
    for p in paths:
        text = p.read_text().rstrip('\n')
        if EDITOR:
            result.append([re.sub('[0\\n]', '', text), 2560 - text.count('0')])
            continue
        mouse = r'\x1b\[<[0-9;]+[Mm]'
        result.append([re.sub(mouse, '', text), re.findall(mouse, text)])
    return result


def experiment():
    sock = str(root / 'foot.sock')
    if APP == 'foot' and SHARED:
        launch('foot', '--server=' + sock)
        until(lambda: Path(sock).is_socket())
    for i, p in enumerate(paths):
        if APP == 'foot':
            args = ['footclient', '-s', sock] if SHARED else ['foot']
            launch(*args, 'python3', '-c', TTY, str(p))
            until(p.exists)
        elif EDITOR:
            p.write_text(('0'*80 + '\n')*32)
            if APP == 'mousepad':
                flag = '--opening-mode=window' if SHARED else '--disable-server'
            else:
                flag = '--win' if SHARED else '--standalone'
            launch(APP, flag, str(p))
        else:
            p.write_text(PAGE)
            profile = root / ('profile' if SHARED else f'profile{i}')
            launch('google-chrome-stable', '--ozone-platform=wayland', '--disable-gpu',
                   '--no-first-run', '--no-default-browser-check', '--password-store=basic',
                   '--disable-dev-shm-usage', '--user-data-dir=' + str(profile), '--new-window', p.as_uri())

        def mapped():
            for w in rpc('windows'):
                if w['win_id'] in ids or not w['damage_seq']:
                    continue
                if APP == 'chrome' and 'probe:' not in w['title']:
                    continue
                return w['win_id']
        ids.append(until(mapped))
    print(APP, MODE, 'windows', ids)
    clients = [event(i, 'focus') for i in SIDES]
    if (clients[0] == clients[1]) != SHARED:
        raise RuntimeError(('wrong topology', clients))
    event(0, 'key', 42, True)
    event(0, 'mods', 1)
    for _ in range(60):
        tap(0, 30)
        tap(1, 48)
    event(0, 'key', 42)
    event(0, 'mods')
    if EDITOR:
        save()
    try:
        until(lambda: sum(len(v[0]) for v in readback()) >= 120, 1.5)
    except TimeoutError:
        pass
    before = readback()
    print('clients', clients, 'text', before)
    for kind, down, x in [('move', False, 90), ('button', True, 90), ('move', False, 160),
                          ('move', False, 200), ('button', False, 200)]:
        for i in SIDES:
            event(i, kind, 272, down, x+40+i*20, 200)
    if EDITOR:
        tap(0, 44)
        tap(1, 45)
        save()
    try:
        until(lambda: all(a != b for a, b in zip(readback(), before)), 1)
    except TimeoutError:
        pass
    after = readback()
    print('after', after)
    a, b = [v[0] for v in before]
    wrong = a.lower().count('b') + b.lower().count('a')
    exact = a == 'A'*60 and b == 'b'*60
    if EDITOR:
        drag = [after[i][1] > 0 and after[i][0] == before[i][0] + 'zx'[i] for i in SIDES]
    elif APP == 'foot':
        drag = [bool(re.fullmatch('0,32(,32)*,0', ','.join(m[3:].split(';')[0] for m in log)))
                and log[-1].endswith('m') for _, log in after]
    else:
        drag = [bool(re.fullmatch('DM+U', log)) for _, log in after]
    print('RESULT', APP, MODE, 'clients', clients, 'sent=120', 'A/b', a.count('A'), b.count('b'),
          'wrong', wrong, 'exact', exact, 'drag', drag)
    for log in sorted(root.glob('*.log')):
        lines = log.read_text(errors='replace').splitlines()
        for line in lines:
            if ('wl_seat' in line and ('.bind(' in line or '.name(' in line)) or (
                    'wl_keyboard' in line and ('.enter(' in line or '.leave(' in line)) or (
                    'wl_pointer' in line and '.button(' in line):
                print(log.name, line)


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    children, ids = [], []
    paths = [root / (str(i) + ('.html' if APP == 'chrome' else '.txt')) for i in SIDES]
    for var in ['DISPLAY', 'WAYLAND_SOCKET', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME']:
        os.environ.pop(var, None)
    os.environ.update(HOME=tmp, XDG_RUNTIME_DIR=tmp, ARGOS_SEAT_PROBE='1',
                      QT_QPA_PLATFORM='wayland', GDK_BACKEND='wayland')
    daemon = sp.Popen(['./argos', 'start', '--session', 'probe'], stdout=sp.PIPE)
    try:
        banner = json.loads(daemon.stdout.readline())
        os.environ.update(WAYLAND_DISPLAY=banner['wayland_socket'], WAYLAND_DEBUG='client')
        conn = socket.socket(socket.AF_UNIX)
        conn.settimeout(4)
        conn.connect(banner['admin_socket'])
        stream = conn.makefile('rwb', buffering=0)
        experiment()
    finally:
        for child in children:
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        for child in children:
            try:
                child.wait(timeout=2)
            except sp.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
        daemon.terminate()
        daemon.wait(timeout=3)
        if sys.exc_info()[0]:
            for log in sorted(root.glob('*.log')):
                print(log.name, log.read_text(errors='replace').splitlines()[-8:])
