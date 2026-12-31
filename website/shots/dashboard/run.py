#!/usr/bin/env python3
"""Capture `koapp dashboard` in Kido.app, light and dark, in the visual-test VM: website/README.md, "Screenshots".

dashboard/run.py          on the host: build, run the scene in the VM, write the pair to /tmp/koapp-dashboard-shots
dashboard/run.py guest    the part in the VM, which the first form starts
"""
import base64, datetime, json, os, shutil, subprocess, sys, time
from pathlib import Path
KIT = Path(os.path.realpath(__file__)).parent
C = KIT.parent.parent.parent
W = Path('/tmp/koapp-shots-work')           # shared with the guest
RESULT = Path('/tmp/koapp-dashboard-shots')
APP = C / 'app/build/xcode.noindex/derived-demo/Build/Products/Release/KidoDev.app'
KO = APP / 'Contents/Resources/ko/bin/ko'
HOME = Path.home()
D = Path('/private/tmp/planner-shots')      # on the guest's own disk
S, P, FONTS = D / 'state/ko', HOME / 'planner', HOME / 'Library/Fonts'
ID = 'com.andreypopp.kido.dev'
FRAME = '<' + b'[[120,90],[1200,760]]'.hex() + '>'
PATH = f'{D}/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'
ENV = {'HOME': str(HOME), 'USER': 'kido', 'LOGNAME': 'kido', 'SHELL': '/bin/zsh', 'LANG': 'en_US.UTF-8', 'PATH': PATH, 'TMPDIR': os.environ.get('TMPDIR', '/tmp'),
       'ZDOTDIR': str(D / 'zdot'), 'XDG_STATE_HOME': str(D / 'state'), 'XDG_CONFIG_HOME': str(D / 'config'), 'XDG_CACHE_HOME': str(D / 'cache'), 'XDG_DATA_HOME': str(D / 'data')}
log = lambda *a: print(*a, flush=True)
run = lambda *a, **k: subprocess.run([str(x) for x in a], capture_output=True, text=True, env=ENV, timeout=60, **k)

def wait(test, what, seconds=30):
    end = time.time() + seconds
    while time.time() < end:
        if v := test(): return v
        time.sleep(0.2)
    raise SystemExit('timeout: ' + what)
def api(path, method='GET', body=None):
    r = run(KO, 'api', '--server', S, '-X', method, *(['--input', '-'] if body is not None else []), path, input=json.dumps(body) if body is not None else None)
    if r.returncode: raise SystemExit(f'{method} {path}: {r.stdout} {r.stderr}')
    return json.loads(r.stdout) if r.stdout.strip() else None
def screen(p): return run(KO, 'api', '--server', S, f'/panes/{p}/screen').stdout
def text(p, s): api(f'/panes/{p}/input', 'POST', {'type': 'text', 'data': base64.b64encode(s.encode()).decode()})

def page(p, script):
    r = run(KO, 'page', '--server', S, 'eval', p, script)
    return json.loads(r.stdout) if r.returncode == 0 and r.stdout.strip() else None
def shows(p, *words): wait(lambda: all(w in (page(p, 'return document.body.innerText') or '') for w in words), f'{words} in {p}')
def ask(request):
    (D / 'done').unlink(missing_ok=True)
    (D / 'req.tmp').write_text(request); (D / 'req.tmp').rename(D / 'req')
    wait((D / 'done').exists, request, 20); log(request, (D / 'done').read_text())

def open_todos(dash):
    """Click the app in the dashboard, then make the dashboard the narrow column. Gives the pane of the app."""
    ask('click [data-entry="app:todos.ts"]')
    tree = lambda: api('/layout')['layout']['sessions'][0]['windows'][0]['tree']
    wait(lambda: len(tree().get('children', [])) == 2, 'the app beside the dashboard')
    doc = api('/layout'); left, right = doc['layout']['sessions'][0]['windows'][0]['tree']['children']
    if left['pane'] != dash: raise SystemExit('the dashboard is not at the left')
    move = left['cols'] - round((left['cols'] + right['cols']) * 0.37)
    left['cols'] -= move; right['cols'] += move
    api('/layout', 'PUT', {'revision': doc['revision'], 'layout': doc['layout']})
    log('split', [(x['pane'], x['cols']) for x in tree()['children']])
    return right['pane']

def library():
    out = set()
    for a in ('', 'Caches', 'WebKit', 'HTTPStorages', 'Preferences', 'Saved Application State', 'Application Support', 'Containers', 'Logs'):
        d = HOME / 'Library' / a
        if d.is_dir(): out |= {str(x) for x in d.iterdir()}
    return out

def setup():
    for d in ('bin', 'zdot', 'config/ko', 'state', 'cache', 'data'): (D / d).mkdir(parents=True)
    D.chmod(0o700)
    shutil.copy(C / 'website/shots/config.yaml', D / 'config/ko/config.yaml')
    shutil.copytree(KIT / 'planner', P)
    (D / 'bin/ko').symlink_to(KO)
    # bin/koapp wants the host's path of node; the guest sees Homebrew through a link, so name the real one.
    a = C / 'webview/app'
    node = os.path.realpath((C / 'build/koapp/share/koapp-dashboard/node-path').read_text().strip())
    (D / 'bin/koapp').write_text(f'''#!/bin/sh
[ "$1" = dashboard ] && exec "{C}/build/koapp/bin/koapp-broker" "{C}/build/ko/bin/ko" "{node}" "{a}/dashboard-gate.ts" "{a}/dashboard-host.ts"
exec "{a}/bin/koapp" "$@"
'''); (D / 'bin/koapp').chmod(0o755)
    (D / 'zdot/.zshenv').write_text(f'export PATH={PATH}\n')
    (D / 'zdot/.zshrc').write_text("PROMPT='%F{4}%~%f %# '\nsetopt no_beep\n")

def guest():
    before = library(); had_fonts = FONTS.exists(); fonts = []
    locks = Path(f'/tmp/koapp-{os.getuid()}'); had_locks = locks.exists()      # the broker's
    if D.exists() or P.exists(): raise SystemExit('left-overs of a run: look first')
    procs = []
    try:
        FONTS.mkdir(exist_ok=True)
        for f in (W / 'fonts').iterdir():
            shutil.copy(f, FONTS / f.name); fonts.append(FONTS / f.name)
        setup()
        subprocess.Popen([KO, 'server', '--server', S], env=ENV, stdin=subprocess.DEVNULL, stdout=open(D / 'server.log', 'w'), stderr=subprocess.STDOUT, start_new_session=True)
        wait(lambda: run(KO, 'api', '--server', S, '/version').returncode == 0, 'server')
        pane = lambda cmd=None: {'pane': {'new': {'cwd': str(P), **({'command': {'type': 'shell', 'command': cmd}} if cmd else {})}}}
        doc = api('/layout', 'PUT', {'revision': api('/layout')['revision'], 'layout': {'sessions': [{'name': 'planner', 'windows': [
            {'name': 'dashboard', 'tree': pane()},
            {'name': 'code', 'tree': {'split': 'h', 'children': [pane("nvim -c 'set number nowrap' .koapp/services/todo.ts"), pane()]}}]}]}})
        w = doc['layout']['sessions'][0]['windows']
        dash, shell = w[0]['tree']['pane'], w[1]['tree']['children'][1]['pane']
        for p in (dash, shell): wait(lambda: '%' in screen(p), 'the prompt')
        text(dash, 'koapp dashboard\n')
        wait(lambda: 'y/' in screen(dash).lower() or 'trust' in screen(dash).lower(), 'the trust question')
        log(screen(dash)); text(dash, 'y\n')
        time.sleep(4); log(screen(dash)); log(json.dumps(api(f'/panes/{dash}'))[:1500])
        def t(days, h, m=0):                # a working day
            at = datetime.datetime.now().replace(hour=h, minute=m, second=0, microsecond=0) + datetime.timedelta(days=days)
            while at.weekday() > 4: at += datetime.timedelta(days=1)
            return at.astimezone().isoformat()
        calls = [('todo.add', {'title': 'Book the train to Hamburg', 'dueTo': t(1, 10)}), ('todo.add', {'title': 'Water the plants'}),
                 ('todo.add', {'title': 'Dentist', 'dueTo': t(3, 14, 30)}), ('todo.add', {'title': 'Buy coffee beans'}),
                 ('calendar.schedule', {'title': 'Team lunch', 'startsAt': t(1, 12, 30)}),
                 ('contacts.add', {'name': 'Ana Lima', 'email': 'ana@example.org'}), ('contacts.add', {'name': 'Jonas Beck', 'email': 'jonas@example.org'})]
        (D / 'seed.sh').write_text(''.join(f"koapp call {n} '{json.dumps(a)}'\n" for n, a in calls) + 'koapp search; echo SEEDED\n')
        text(shell, f'sh {D}/seed.sh\n')
        wait(lambda: 'SEEDED' in screen(shell), 'the seed', 60)
        log(screen(shell)); text(shell, 'clear\n')
        run('defaults', 'write', ID, 'nativeSidebarWidth', '-float', 256)   # as in the other pairs
        for look in ('light', 'dark'):
            env = {**ENV, 'KIDO_APP_SERVER': str(S), 'SHOT_DIR': str(D), 'SHOT_LOOK': look, 'DYLD_INSERT_LIBRARIES': str(W / 'capture.dylib')}
            p = subprocess.Popen([APP / 'Contents/MacOS/KidoDev', '-windowFrame', FRAME, '-sidebarCollapsed', 'NO'],
                                 env=env, stdout=open(W / f'app-{look}.log', 'w'), stderr=subprocess.STDOUT)
            procs.append(p)
            time.sleep(4); log('open', run('open', APP).stderr)
            shows(dash, 'todos', '3 services run')
            app = open_todos(dash)
            shows(app, 'Dentist', 'Team lunch')
            # The sidebar shows the running time of the app: the same in both pictures.
            age = lambda: (time.clock_gettime_ns(time.CLOCK_MONOTONIC) - api(f'/panes/{app}')['started']) / 1e9
            if not 0 < age() < 14: raise SystemExit(f'the app is {age()} s old')
            time.sleep(14.2 - age())
            ask(str(W / f'raw-{look}.png'))
            api(f'/panes/{app}', 'DELETE')
            p.terminate(); p.wait(15)
    finally:
        for p in procs:
            if p.poll() is None: p.kill()
        try: log((D / 'server.log').read_text()[-1500:])
        except OSError: pass
        run(KO, 'kill-server', '--server', S); time.sleep(1)
        for f in fonts: f.unlink()
        if not had_fonts: FONTS.rmdir()
        run('defaults', 'delete', ID)
        shutil.rmtree(D, ignore_errors=True); shutil.rmtree(P, ignore_errors=True)
        for x in sorted(library() - before):
            if ID in x or 'KidoDev' in x or x.endswith('/Logs/Kido'): shutil.rmtree(x, ignore_errors=True) if os.path.isdir(x) else os.unlink(x)
            else: log('new in Library, kept:', x)
        log('locks:', had_locks, sorted(x.name for x in locks.glob('*')))
        if not had_locks: shutil.rmtree(locks, ignore_errors=True)
        W.unlink()                          # the guest's link to the share, which kido-vm made
        log('left:', run('pgrep', '-fl', 'KidoDev|koapp|planner').stdout, *Path('/tmp').glob('koapp*'))

def host():
    """Nothing here opens a window on the host. The licensed font is on the share only during the run."""
    def step(*a, quiet=60): subprocess.run([str(C / 'scripts/quiet-limit'), str(quiet), '--', *map(str, a)], cwd=C, check=True)
    step('make', 'build', quiet=600)
    step('make', '-C', 'webview/app', 'dashboard')
    step('make', '-C', 'app', 'vm')
    step('make', '-C', 'app', 'demo-build', quiet=600)
    shutil.rmtree(W, ignore_errors=True)
    (W / 'fonts').mkdir(parents=True, mode=0o700)
    try:
        step('clang', '-dynamiclib', '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', '-framework', 'ImageIO', KIT / 'capture.m', '-o', W / 'capture.dylib')
        fonts = list((HOME / 'Library/Fonts').glob('PragmataPro_Mono_*_liga_*.ttf'))
        if not fonts: raise SystemExit('PragmataPro Mono Liga is not in ~/Library/Fonts')
        for f in fonts: shutil.copy(f, W / 'fonts')
        step(C / 'app/vm/.build/out/Products/Release/kido-vm', 'exec', '--dir', W, '--', '/usr/bin/python3', '-I', KIT / 'run.py', 'guest', quiet=120)
    finally:
        shutil.rmtree(W / 'fonts')
    RESULT.mkdir(exist_ok=True)
    for look in ('light', 'dark'):
        # The guest's display profile is its own; the other pairs have Display P3.
        step('sips', '--matchTo', '/System/Library/ColorSync/Profiles/Display P3.icc', W / f'raw-{look}.png', '--out', RESULT / f'shot-koapp-dashboard-{look}.png')
        print(RESULT / f'shot-koapp-dashboard-{look}.png')

if __name__ == '__main__':
    guest() if sys.argv[1:] == ['guest'] else host()
