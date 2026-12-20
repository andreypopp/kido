#!/usr/bin/env python3
"""Capture the website's screenshots: website/README.md, "Screenshots".

run.py check            check what a run needs; opens no window
run.py [SCENE ...]      capture the scenes (hero ko app koa, default all) and write the review page
run.py install          copy the captures to website/src/assets
"""
import base64, json, os, shutil, subprocess, sys, threading, time, urllib.parse, uuid
from pathlib import Path

KIT = Path(__file__).resolve().parent
ROOT = KIT.parent.parent
APP = ROOT / 'app/build/xcode.noindex/derived-demo/Build/Products/Release/KidoDev.app'
KO = APP / 'Contents/Resources/ko/bin/ko'
KOA = ROOT / 'build/koa'
ASSETS = ROOT / 'website/src/assets'
D = Path(os.path.realpath(os.environ.get('KIDO_SHOTS_STATE', '/tmp/kido-shots-run')))
HELPER = Path(os.environ.get('KIDO_SHOTS_HELPER', '/tmp/kido-shots/helper/KidoShots.app'))
# The helper serves only these directories: helper/main.swift.
REQ = Path('/tmp/kido-shots/req')
OUT = Path('/tmp/kido-shots/out/website')
REVIEW = Path('/tmp/kido-shots-review')
SERVER = D / 'state/ko'
CWD = D / 'home/src/tides'
TOOL = D / 'bin/shots-tool'
SCENES = ('ko', 'koa', 'hero', 'app')
APPEARANCES = ('light', 'dark')
# [[x, y], [width, height]] of the window, in points.
FRAME = '<' + b'[[120,90],[1200,760]]'.hex() + '>'
ENV = {k: v for k, v in os.environ.items() if not k.startswith('KO_') and k != 'KIDO_APP_SERVER'}
ids = {}


def run(*args, **kw):
    return subprocess.run([str(a) for a in args], capture_output=True, text=True, **kw)


def wait(test, what, seconds=10):
    end = time.time() + seconds
    while time.time() < end:
        if test():
            return
        time.sleep(0.2)
    raise SystemExit('timeout: ' + what)


def api(path, method='GET', body=None):
    r = run(KO, 'api', '--server', SERVER, '-X', method, *(['--input', '-'] if body is not None else []), path,
            input=json.dumps(body) if body is not None else None, env=ENV)
    if r.returncode:
        raise SystemExit(f'{method} {path}: {r.stdout} {r.stderr}')
    return json.loads(r.stdout) if r.stdout.strip() else None


def text(pane, s):
    api(f'/panes/{pane}/input', 'POST', {'type': 'text', 'data': base64.b64encode(s.encode()).decode()})


def screen(pane):
    r = run(KO, 'api', '--server', SERVER, f'/panes/{pane}/screen', env=ENV)
    return r.stdout


def client(*messages, settle=0.6):
    """Act as one more client of the server: say hello, send the messages, leave."""
    p = subprocess.Popen([KO, 'api', '--server', SERVER, '--stream', '/client'], stdin=subprocess.PIPE,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, text=True, env=ENV)
    for m in ({'type': 'hello', 'name': 'shots', 'webview': False, 'focused': True, 'sizing': {'type': 'disabled'}},) + messages:
        p.stdin.write(json.dumps(m) + '\n')
        p.stdin.flush()
        time.sleep(0.2)
    time.sleep(settle)
    p.stdin.close()
    p.terminate()
    p.wait()


def page(pane, path):
    client({'type': 'page', 'pane': pane, 'path': path})


def focus(pane):
    client({'type': 'select', 'request': 1, 'pane': pane})


def pane(command=None):
    new = {'cwd': str(CWD)}
    if command:
        new['command'] = {'type': 'shell', 'command': command}
    return {'pane': {'new': new}}


def P(name):
    return {'pane': ids[name]}


def put(windows, floats=()):
    return api('/layout', 'PUT', {'revision': api('/layout')['revision'], 'layout': {'sessions': [
        {'id': ids['session'], 'name': 'tides', 'windows': windows, 'floats': list(floats)}]}})


# koa

def live_client():
    """A client that stays connected, because only a live client may call a page through the server."""
    if 'client' not in ids:
        p = subprocess.Popen([KO, 'api', '--server', SERVER, '--stream', '/client'], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=ENV)
        p.stdin.write(json.dumps({'type': 'hello', 'name': 'shots-rpc', 'webview': True, 'focused': False, 'sizing': {'type': 'disabled'}}) + '\n')
        p.stdin.flush()
        for line in p.stdout:
            message = json.loads(line)
            if message.get('type') == 'welcome':
                ids['client'] = message['client']
                break
        threading.Thread(target=p.stdout.read, daemon=True).start()
    return ids['client']


def rpc(pane, fn, arg):
    """Call koa's page API through the server's proxy route of the pane's page."""
    build = json.loads((KOA / 'share/koa/build.json').read_text())['build']
    version = api('/version')
    r = run('curl', '-s', '--unix-socket', SERVER / 'socket', '-X', 'POST', '-H', 'Content-Type: application/json', '-H', 'X-App-Build: ' + build,
            '-H', 'ko-protocol: ' + version['protocol'], '-H', 'ko-vt: ' + version['vt'], '-H', 'Ko-Client: ' + live_client(),
            '--data', json.dumps([arg]), '-w', '\n%{http_code}', f'http://ko/panes/{pane}/webview/@rpc/koa-api/{fn}')
    body, code = r.stdout.rsplit('\n', 1)
    if code not in ('200', '204'):
        raise SystemExit(f'{fn}: {code} {body}')
    return json.loads(body) if body.strip() else None


def session(pane):
    return api('/panes/' + pane)['vars']['koa.session']


def prompt(pane, topic, words, name=None):
    rpc(pane, 'prompt', {'sessionId': session(pane), 'text': words, 'mode': 'prompt', 'attachments': [], 'topic': topic, 'sendId': str(uuid.uuid4())})
    time.sleep(1)
    wait(lambda: api('/panes/' + pane)['status']['kind']['pane']['status']['state']['type'] != 'working', 'the turn of ' + words[:20], 30)
    if name:
        rpc(pane, 'topicsName', {'sessionId': session(pane), 'topic': topic, 'name': name})


def koa_pane(name, agent, window_key):
    r = api('/panes', 'POST', {'session': 'tides', 'name': name, 'cwd': str(CWD), 'command': {'type': 'koa', 'name': agent, 'start': {'type': 'new'}}})
    ids[name] = r['pane']
    ids[window_key] = r['window']
    wait(lambda: 'koa.session' in api('/panes/' + r['pane'])['vars'], 'koa', 30)
    time.sleep(1)
    return r['pane']


def location(pane, topic):
    sid = session(pane)
    file = next((D / 'pi-sessions').rglob(f'*{sid}*.jsonl'))
    return '/?' + urllib.parse.urlencode({'session': str(file), 'topic': topic, 'at': 'following'})


# The app and the captures

def windows(pid):
    """The on-screen windows of the app, the largest first: [id, x, y, width, height]."""
    rows = [line.split() for line in run(TOOL, 'windows', pid).stdout.splitlines()]
    return sorted(rows, key=lambda f: -float(f[3]))


def launch(appearance):
    env = {**ENV, 'KIDO_APP_SERVER': str(SERVER), 'XDG_STATE_HOME': str(D / 'state'), 'XDG_CONFIG_HOME': str(D / 'config')}
    log = open(D / 'app.log', 'a')
    p = subprocess.Popen([APP / 'Contents/MacOS/KidoDev', '-NSRequiresAquaSystemAppearance', 'YES' if appearance == 'light' else 'NO',
                          '-windowFrame', FRAME, '-sidebarCollapsed', 'NO'],
                         env=env, stdout=log, stderr=log)
    wait(lambda: windows(p.pid) and float(windows(p.pid)[0][3]) >= 1200, 'the window', 60)
    time.sleep(0.5)
    run('open', APP)
    time.sleep(1.0)
    wait(lambda: api('/layout')['layout']['sessions'][0]['windows'][0].get('cols', 0) > 100, 'the size', 20)
    # Input to a pane can arrive as a paste, which nvim inserts: its commands go through its server socket.
    run('nvim', '--server', D / 'nvim.sock', '--remote-send',
        f'<Esc>:set background={appearance} | hi Normal guifg=NONE guibg=NONE | hi NormalNC guifg=NONE guibg=NONE<CR>10G0<C-L>')
    return p


def close(p):
    p.terminate()
    p.wait(15)


def capture(window, out):
    """Ask the helper for a capture of one window, with its shadow."""
    done = REQ / (out.stem + '.done')
    done.unlink(missing_ok=True)
    out.unlink(missing_ok=True)
    (REQ / (out.stem + '.tmp')).write_text(f'{window} {out}')
    (REQ / (out.stem + '.tmp')).rename(REQ / (out.stem + '.req'))
    wait(done.exists, 'the helper: is KidoShots running?', 15)
    answer = done.read_text()
    done.unlink()
    if not answer.startswith('0 ') or not out.exists():
        raise SystemExit(f'the capture of window {window} failed: {answer.strip()}. Does KidoShots have Screen Recording?')


def shot(p, name, float_=False):
    wins = windows(p.pid)
    out = OUT / f'{name}.png'
    if not float_:
        return capture(wins[0][0], out)
    main, float_window = wins[0], wins[1]
    parts = [OUT / f'{name}.part{i}.png' for i in range(2)]
    capture(main[0], parts[0])
    capture(float_window[0], parts[1])
    r = run(TOOL, 'compose', parts[0], parts[1], float(float_window[1]) - float(main[1]), float(float_window[2]) - float(main[2]), out)
    if r.returncode:
        raise SystemExit('compose: ' + r.stderr)
    for part in parts:
        part.unlink()


def both(name, prepare=lambda: None, after_launch=lambda: None, settle=2.0, float_=False):
    for appearance in APPEARANCES:
        prepare()
        p = launch(appearance)
        try:
            after_launch()
            time.sleep(settle)
            shot(p, f'{name}-{appearance}', float_)
        finally:
            close(p)
        print('captured', name, appearance, flush=True)


# The run

def check():
    problems = []
    for path, how in ((APP, 'make -C app demo-build'), (KOA / 'bin/koa', 'make -C koa build'), (HELPER, 'website/README.md, "Screenshots"')):
        if not path.exists():
            problems.append(f'{path} is missing: {how}')
    for program in ('node', 'nvim', 'kitten', 'jq', 'git', 'swiftc', 'curl'):
        if not shutil.which(program):
            problems.append(f'{program} is not on PATH')
    if not problems:
        build_tool()
        if run(TOOL, 'locked').returncode:
            problems.append('the screen is locked')
    return problems


def build_tool():
    TOOL.parent.mkdir(parents=True, exist_ok=True)
    if not TOOL.exists() or TOOL.stat().st_mtime < (KIT / 'tool.swift').stat().st_mtime:
        r = run('swiftc', '-O', KIT / 'tool.swift', '-o', TOOL)
        if r.returncode:
            raise SystemExit(r.stderr)


def prepare():
    if D.parent != Path('/private/tmp'):
        raise SystemExit(f'{D}: the state directory must be in /tmp')
    if SERVER.exists():
        run(KO, 'kill-server', '--server', SERVER, env=ENV)
    shutil.rmtree(D, ignore_errors=True)
    for d in ('bin', 'config/ko', 'home/src', 'tmp', 'pi', 'pi-sessions', 'state'):
        (D / d).mkdir(parents=True, exist_ok=True)
    D.chmod(0o700)
    shutil.copy(KIT / 'config.yaml', D / 'config/ko/config.yaml')
    (D / 'bin/ko').symlink_to(KO)
    (D / 'bin/koa').write_text(f'#!/bin/sh\nexec {KOA}/bin/koa "$@"\n')
    (D / 'bin/koa').chmod(0o755)
    home = D / 'home'
    (home / '.zshenv').write_text(f'export PATH={D}/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin\n')
    (home / '.zshrc').write_text("PROMPT='%F{4}%~%f %# '\nsetopt no_beep\nalias ls='ls -G'\n")
    build_tool()
    project()
    for d in (OUT, REQ):
        d.mkdir(parents=True, exist_ok=True)


def project():
    """The invented project: a git history of seven commits and one change in the work tree."""
    shutil.copytree(KIT / 'project', CWD)
    shutil.copy(KIT / 'server-head.ts', CWD / 'src/server.ts')
    git = lambda *args, **env: run('git', '-C', CWD, *args, env={**ENV, 'GIT_CONFIG_GLOBAL': '/dev/null', **env})
    git('init', '-q', '-b', 'main')
    for day, subject in enumerate(('Predict tide levels from harmonic constituents', 'Serve the levels of a harbour as JSON', 'Add Brest',
                                   'Answer 404 for an unknown harbour', 'Compare Cuxhaven with the tide table',
                                   'Pin the clock in the Brest test', 'Add Hamburg'), 11):
        (CWD / '.rev').write_text(f'{day - 10}\n')
        git('add', '-A')
        date = f'2026-12-{day} 10:00:00 +0100'
        git('-c', 'user.name=Mika', '-c', 'user.email=mika@example.org', 'commit', '-q', '-m', subject,
            GIT_AUTHOR_DATE=date, GIT_COMMITTER_DATE=date)
    shutil.copy(KIT / 'project/src/server.ts', CWD / 'src/server.ts')


def start(stack):
    agent_dir = D / 'pi'
    provider = subprocess.Popen(['node', ROOT / 'koa/koa-fake-provider.ts', '@' + str(KIT / 'script.json'), agent_dir,
                                 '{"koa":{"topics":{"model":"off"}}}',
                                 '[{"provider":"anthropic","id":"claude-opus-5-5","name":"Claude Opus 5.5","contextWindow":200000}]'],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=open(D / 'provider.log', 'w'), text=True, cwd=D)
    stack.append(lambda: (provider.stdin.close(), provider.wait(10)))
    provider.stdout.readline()
    env = {'HOME': str(D / 'home'), 'USER': os.environ['USER'], 'LOGNAME': os.environ['USER'], 'SHELL': '/bin/zsh', 'LANG': 'en_US.UTF-8',
           'PATH': f'{D}/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', 'TMPDIR': str(D / 'tmp'), 'EDITOR': 'nvim',
           'XDG_STATE_HOME': str(D / 'state'), 'XDG_CONFIG_HOME': str(D / 'config'),
           'PI_CODING_AGENT_DIR': str(agent_dir), 'PI_CODING_AGENT_SESSION_DIR': str(D / 'pi-sessions'), 'PI_OFFLINE': '1', 'PI_SKIP_VERSION_CHECK': '1'}
    subprocess.Popen([KO, 'server', '--server', SERVER], env=env, stdout=open(D / 'server.log', 'w'), stderr=subprocess.STDOUT,
                     stdin=subprocess.DEVNULL, start_new_session=True)
    stack.append(lambda: run(KO, 'kill-server', '--server', SERVER, env=ENV))
    wait(lambda: run(KO, 'api', '--server', SERVER, '/version', env=ENV).returncode == 0, 'the ko server')
    if not run('pgrep', '-f', 'KidoShots.app/Contents/MacOS/KidoShots').stdout.strip():
        run('open', '-n', '-g', HELPER)
    stack.append(lambda: (REQ / 'quit').write_text(''))


def setup():
    """The session: a code window with three panes, and an agent with three named topics."""
    doc = api('/layout', 'PUT', {'revision': api('/layout')['revision'], 'layout': {'sessions': [{'name': 'tides', 'windows': [
        {'name': 'code', 'tree': {'split': 'h', 'children': [
            pane(f"nvim --listen {D}/nvim.sock -c 'set number nowrap' src/server.ts"),
            {'split': 'v', 'children': [pane('npm test'), pane()]}]}}]}]}})
    s = doc['layout']['sessions'][0]
    tree = s['windows'][0]['tree']
    ids.update(session=s['id'], code=s['windows'][0]['id'], nvim=tree['children'][0]['pane'],
               test=tree['children'][1]['children'][0]['pane'], shell=tree['children'][1]['children'][1]['pane'])
    a = koa_pane('agent', 'tides', 'agent_window')
    prompt(a, 'c0000003', 'The Brest test fails sometimes. Find the cause, do not loop it.', 'Flaky Brest test')
    prompt(a, 'b0000002', 'Cut 0.4.0 when the tests pass.', 'Release 0.4')
    prompt(a, 'a0000001', 'Add Hamburg to the harbours, and check its levels against the tide table.', 'Add Hamburg')
    prompt(a, 'a0000001', 'Which constituents does Hamburg use?')
    time.sleep(2)


def code_tree():
    return {'split': 'h', 'children': [P('nvim'), {'split': 'v', 'children': [P('test'), P('shell')]}]}


def scene_ko():
    put([{'id': ids['code'], 'name': 'code', 'tree': code_tree()}, {'id': ids['agent_window'], 'name': 'agent', 'tree': P('agent')}])
    focus(ids['nvim'])
    done = []

    def fill():
        if done:
            return
        done.append(1)
        s = ids['shell']
        text(s, 'clear\n')
        time.sleep(0.5)
        api(f'/panes/{s}/clear_history', 'POST')
        text(s, 'kitten icat tide.png\n')
        time.sleep(1.5)
        text(s, "ko api /panes | jq -r '.[].status.title'\n")
        time.sleep(1)
    both('ko', after_launch=fill)


def scene_koa():
    put([{'id': ids['agent_window'], 'name': 'agent', 'tree': P('agent')}, {'id': ids['code'], 'name': 'code', 'tree': code_tree()}])
    open_topic = lambda: page(ids['agent'], location(ids['agent'], 'a0000001'))
    # A first launch lets the page load its topic once, so the captures show it settled.
    open_topic()
    close(launch('light'))
    both('koa', prepare=open_topic, settle=3.0)


def scene_hero():
    put([{'id': ids['agent_window'], 'name': 'agent', 'tree': {'split': 'h', 'children': [P('agent'), {'split': 'v', 'children': [P('nvim'), P('test')]}]}},
         {'id': ids['code'], 'name': 'code', 'tree': P('shell')}])
    focus(ids['agent'])
    both('hero', prepare=lambda: page(ids['agent'], location(ids['agent'], 'all')), settle=3.0)


def scene_app():
    if 'docs' not in ids:
        r = api('/panes', 'POST', {'session': 'tides', 'name': 'build', 'cwd': str(CWD)})
        ids['build'], ids['build_window'] = r['pane'], r['window']
        wait(lambda: '%' in screen(ids['build']), 'the prompt')
        text(ids['build'], 'npm run build\n')
        prompt(koa_pane('docs', 'docs', 'docs_window'), 'd0000004', 'Document the Hamburg endpoint in the README.', 'README')
    git_float = {'x': 57, 'y': 5, 'cols': 56, 'rows': 13, 'title': 'git', 'border': True}
    doc = put([{'id': ids['code'], 'name': 'code', 'tree': P('nvim')},
               {**({'id': ids['tests_window']} if 'tests_window' in ids else {}), 'name': 'tests', 'tree': {'split': 'h', 'children': [P('test'), P('shell')]}},
               {'id': ids['agent_window'], 'name': 'agent', 'tree': P('agent')},
               {'id': ids['build_window'], 'name': 'build', 'tree': P('build')},
               {'id': ids['docs_window'], 'name': 'docs', 'tree': P('docs')}],
              [{'pane': ids['float'] if 'float' in ids else {'new': {'cwd': str(CWD)}}, **git_float}])
    s = doc['layout']['sessions'][0]
    ids['tests_window'] = s['windows'][1]['id']
    if 'float' not in ids:
        f = ids['float'] = s['floats'][0]['pane']
        wait(lambda: '%' in screen(f), 'the prompt')
        text(f, 'git log --oneline\n')
        time.sleep(1)
    focus(ids['nvim'])

    def fail():
        text(ids['build'], 'npm run build\n')
        time.sleep(1.5)
    both('app', after_launch=fail, float_=True)


def review():
    """Old (website/src/assets) and new (the captures) side by side."""
    REVIEW.mkdir(parents=True, exist_ok=True)
    rows = []
    for name in ('hero', 'ko', 'app', 'koa'):
        for a in APPEARANCES:
            for kind, src in (('old', ASSETS / f'shot-{name}-{a}.png'), ('new', OUT / f'{name}-{a}.png')):
                if src.exists():
                    run('sips', '-Z', '1600', src, '--out', REVIEW / f'{kind}-{name}-{a}.png')
            rows.append(f'<h2>{name} {a}</h2><div class="pair"><figure><figcaption>old</figcaption><img src="old-{name}-{a}.png"></figure>'
                        f'<figure><figcaption>new</figcaption><img src="new-{name}-{a}.png"></figure></div>')
    (REVIEW / 'index.html').write_text('<!doctype html><meta charset="utf-8"><title>Kido screenshots: old and new</title>'
                                       '<style>body{margin:0;padding:24px;font:15px -apple-system,sans-serif;background:#888}'
                                       '.pair{display:grid;grid-template-columns:1fr 1fr;gap:8px}img{width:100%}figure{margin:0}</style>'
                                       '<h1>Old (website/src/assets) and new</h1>' + ''.join(rows))
    print('review:', REVIEW / 'index.html')


def main(args):
    if args == ['check']:
        problems = check()
        print('\n'.join(problems) or 'ready')
        return 1 if problems else 0
    if args == ['install']:
        for name in SCENES:
            for a in APPEARANCES:
                shutil.copy(OUT / f'{name}-{a}.png', ASSETS / f'shot-{name}-{a}.png')
        return 0
    scenes = args or list(SCENES)
    if set(scenes) - set(SCENES):
        raise SystemExit(__doc__)
    problems = check()
    if problems:
        raise SystemExit('\n'.join(problems))
    stack = []
    try:
        prepare()
        start(stack)
        setup()
        for name in [s for s in SCENES if s in scenes]:
            globals()['scene_' + name]()
    finally:
        for undo in reversed(stack):
            undo()
    review()
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
