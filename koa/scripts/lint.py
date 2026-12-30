import glob
import pathlib
import re
import os

os.chdir(pathlib.Path(__file__).resolve().parents[2])

errors = 0
def report(path, text, offset, message):
    global errors
    print(f"{path}:{text.count(chr(10), 0, offset) + 1}: {message}")
    errors += 1

# Mask literals before looking for comments, and comments before looking for code.
def lexical(text):
    pattern = r'"(?:\\[\s\S]|[^"\\])*"|\'(?:\\[\s\S]|[^\'\\])*\'|`(?:\\[\s\S]|[^`\\])*`|(?<=[(,=:\[!&|?{};])[ \t]*/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\[\n])+/[a-z]*|//[^\n]*|/\*[\s\S]*?\*/'
    comments = []
    def mask(match):
        token = match.group()
        if token.startswith(('//', '/*')):
            comments.append((match.start(), token))
        return re.sub(r'[^\n]', ' ', token)
    return re.sub(pattern, mask, text), comments

ts_sources = glob.glob('webview/ui/*.tsx') + glob.glob('webview/*.ts') + glob.glob('koa/*.ts') + glob.glob('koa/extension/*.ts') + glob.glob('koa/skills/koa-extension/examples/*.ts') + glob.glob('.koa/extensions/*.ts') + glob.glob('koa/page/*.ts') + glob.glob('koa/page/transcript/*.ts') + glob.glob('koa/visual/*.ts') + glob.glob('kodiff/*.ts') + glob.glob('kodiff/page/*.ts') + glob.glob('kodiff/page/*.tsx') + glob.glob('kodiff/scripts/*.ts') + glob.glob('kodiff/scripts/*.mjs') + glob.glob('kodiff/visual/*.ts')
for directory, children, files in os.walk('webview/app'):
    children[:] = [name for name in children if name not in {'node_modules', 'build'}]
    ts_sources.extend(os.path.join(directory, name) for name in files if name.endswith('.ts'))
signal_sites = {'koa/koa-child.ts': {'function': 'signalChild', 'count': 0}, 'koa/koa-supervise.ts': {'function': 'signalGroup', 'count': 0}, 'webview/app/signals.ts': {'function': 'endOwnGroup', 'count': 0}}
for path in ts_sources:
    text = pathlib.Path(path).read_text()
    code, _ = lexical(text)
    allowed = signal_sites.get(path)
    function = re.search(r'\bfunction\s+' + allowed['function'] + r'\s*\([^)]*\)[^{]*\{', code) if allowed else None
    start = end = -1
    if function:
        start = function.end()
        depth = 1
        end = start
        while end < len(code) and depth:
            depth += (code[end] == '{') - (code[end] == '}')
            end += 1
    for match in re.finditer(r'\bprocess\.kill\s*\(', code):
        if start <= match.start() < end:
            allowed['count'] += 1
        else:
            report(path, text, match.start(), 'process.kill must occur only in signalChild, signalGroup or endOwnGroup')
for path, site in signal_sites.items():
    if site['count'] != 1:
        report(path, '', 0, 'expected exactly one process.kill call in ' + site['function'])

core = [path for path in ts_sources if path.startswith(('koa/', 'kodiff/'))]
for path in core:
    text = pathlib.Path(path).read_text()
    code, _ = lexical(text)
    for match in re.finditer(r'\bas\b(?!\s+const\b)|(?<![\w.])any\b|(?<=[\w)\]])!(?!=)', code):
        report(path, text, match.start(), 'TS hygiene: assertion or any')

for directory, children, files in os.walk('koa'):
    children[:] = [child for child in children if child != 'node_modules']
    for path in (os.path.join(directory, file) for file in files if file.endswith('.ts')):
        if path == 'koa/koa-store.ts':
            continue
        text = pathlib.Path(path).read_text()
        code, _ = lexical(text)
        for match in re.finditer(r'\b(?:openNodeSqliteStorage|openNodeSqliteDatabase|SqliteStorage)\b', code):
            report(path, text, match.start(), match.group() + ': only openStore of koa/koa-store.ts opens a session file')

history = r'\b(previously|no longer|(?<!be )used to|formerly|as of now|since this fix)\b'
for path in ts_sources:
    text = pathlib.Path(path).read_text()
    _, comments = lexical(text)
    for offset, comment in comments:
        for match in re.finditer(history, comment, re.I):
            report(path, text, offset + match.start(), 'comment history: ' + match.group())

for path in glob.glob('koa/page/transcript/*.ts'):
    for number, line in enumerate(pathlib.Path(path).read_text().split('\n'), 1):
        if len(line) > 160:
            print(f"{path}:{number}: line longer than 160 columns")
            errors += 1

scroll_writes = {'koa/page/transcript/engine.ts': 2}
for path in glob.glob('koa/page/*.ts') + glob.glob('koa/page/transcript/*.ts'):
    text = pathlib.Path(path).read_text()
    code, _ = lexical(text)
    found = list(re.finditer(r'\.scrollTop\s*=(?!=)|\.scrollTo\s*\(|\.scrollIntoView\s*\(', code))
    if len(found) != scroll_writes.get(path, 0):
        for match in found:
            report(path, text, match.start(), 'scroll write: only the transcript engine writes scrollTop, once, and the tail of a command output')
        if not found:
            report(path, text, 0, 'expected the scroll writes of the transcript engine')

raise SystemExit(1 if errors else 0)
