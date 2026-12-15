#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-}" in
  ''|docs|--update-schemas) ;;
  *) echo "usage: scripts/lint.sh [docs|--update-schemas]" >&2; exit 1 ;;
esac
failed=0
if [[ "${1:-}" == docs ]]; then
  python3 scripts/lint-docs.py || failed=1
  python3 scripts/lint-names.py docs || failed=1
  if [[ "$failed" == 0 ]]; then echo 'lint docs: PASS'; fi
  exit "$failed"
fi
python3 scripts/lint-docs.py || failed=1
python3 scripts/lint-names.py || failed=1
make -C koa lint || failed=1
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
# A negative pid or a process group reaches kill(2) only through ko_sys::pid and signal_child.
signal_pattern='\bkillpg\b|\bkill[[:space:]]*\([[:space:]]*-'
signals=$( {
  grep -rnE "$signal_pattern" bench --include='*.c' --include='*.h' --include='*.py'
  grep -rnE '\bos\.kill' bench --include='*.py' \
    | grep -vE '^bench/client\.py:[0-9]+:    os\.kill\(pid, sig\)$'
  grep -rnE '\blibc::kill(pg)?\b|\bkillpg\b|nix::sys::signal|Command::new\([[:space:]]*"kill"' ko ko_* fuzz --include='*.rs' \
    | grep -vE '^ko_sys/src/pid/desktop\.rs:'
} || true)
if [[ -n "$signals" ]]; then
  echo "$signals" | sed 's/$/: signals must go through ko_sys::pid or signal_child/'
  failed=1
fi
# The ring header's atomics are sequentially consistent; only the loom model's acquire/release
# twin, which shows the lost wakeup without them, uses another ordering.
orderings=$(grep -rnoE 'Ordering::[A-Za-z]+' ko_pane ko_pane_wire ko_server --include='*.rs' \
  | grep -vE '^ko_pane_wire/src/ring/model\.rs:|:Ordering::SeqCst$' || true)
if [[ -n "$orderings" ]]; then
  echo "$orderings" | sed 's/$/: ko_pane, ko_pane_wire and ko_server use only Ordering::SeqCst/'
  failed=1
fi
PYTHONPYCACHEPREFIX="$scratch/pycache" python3 -m py_compile kow/kow || failed=1
make check-ko-tls || failed=1
python3 - <<'PY' || failed=1
import glob
import pathlib
import re
import subprocess
import tomllib

zig = re.search(r'^release=(\S+)$', pathlib.Path('scripts/install-zig.sh').read_text(), re.M).group(1)
zon = pathlib.Path('third_party/ghostty/build.zig.zon').read_text()
if f'.minimum_zig_version = "{zig}"' not in zon:
    print('scripts/install-zig.sh: zig release differs from third_party/ghostty minimum_zig_version')
    raise SystemExit(1)

packages = tomllib.loads(pathlib.Path('Cargo.lock').read_text())['package']
patch = tomllib.loads(pathlib.Path('Cargo.toml').read_text()).get('patch', {}).get('crates-io', {}).get('quiche', {})
if not patch.get('git') or not patch.get('rev'):
    print('Cargo.toml: the pinned quiche patch must specify git and rev')
    raise SystemExit(1)
quiche = [package for package in packages if package['name'] == 'quiche']
rev = patch['rev']
if len(quiche) != 1 or quiche[0].get('source') != f'git+{patch["git"]}?rev={rev}#{rev}':
    print('Cargo.lock: quiche must use the pinned andreypopp/quiche patch exactly once')
    raise SystemExit(1)

locked = {package['name'] for package in packages}
listed = set(pathlib.Path('scripts/crates.txt').read_text().split())
for name in sorted(locked - listed):
    print(f'Cargo.lock: package {name} is not in scripts/crates.txt')
for name in sorted(listed - locked):
    print(f'scripts/crates.txt: {name} is not in Cargo.lock')
verus_crates = re.search(r'^crates_version=(\S+)$', pathlib.Path('scripts/verus.sh').read_text(), re.M).group(1)
workspace = tomllib.loads(pathlib.Path('Cargo.toml').read_text())['workspace']['dependencies']
for name in ('vstd', 'verus_state_machines_macros'):
    if workspace.get(name) != f'={verus_crates}':
        print(f'Cargo.toml: {name} is not pinned to ={verus_crates}, the crates version of scripts/verus.sh')
        raise SystemExit(1)
headers = subprocess.check_output(['scripts/bindgen.sh', '--print-hash'], text=True).strip()
if f'// ghostty headers sha256: {headers}\n' not in pathlib.Path('ko_vt_sys/src/bindings.rs').read_text():
    print('ko_vt_sys/src/bindings.rs: header hash differs from third_party/ghostty/include; regenerate: make bindgen')
    raise SystemExit(1)
if locked != listed:
    raise SystemExit(1)

errors = 0
def report(path, text, offset, message):
    global errors
    print(f"{path}:{text.count(chr(10), 0, offset) + 1}: {message}")
    errors += 1

def candidates(pattern, paths):
    if not paths:
        return set()
    result = subprocess.run(['git', 'grep', '--no-index', '-l', '-E', pattern, '--', *paths], capture_output=True, text=True)
    if result.returncode not in (0, 1):
        raise RuntimeError(result.stderr)
    return set(result.stdout.splitlines())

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

blocking = (
    r'\b(?:thread\s*::\s*sleep|fd\s*::\s*wait|flush_blocking|Link\s*::\s*upgrade'
    r'|connect_within|Limit\s*::\s*Idle|wire\s*::\s*request|request_within|connect\s*::\s*connect)\b'
    r'|\breceive\s*\('
)
for path in ['ko_client/src/ffi/engine.rs', *glob.glob('ko_client/src/ffi/engine/*.rs')]:
    text = pathlib.Path(path).read_text()
    code, _ = lexical(text)
    for match in re.finditer(blocking, code):
        report(path, text, match.start(), 'the client engine must not block on I/O')

# A glob or named import of libc's kill makes a bare kill( call; only ko_sys::pid signals.
for path in glob.glob('ko/**/*.rs', recursive=True) + glob.glob('ko_*/**/*.rs', recursive=True):
    if path == 'ko_sys/src/pid/desktop.rs':
        continue
    text = pathlib.Path(path).read_text()
    code, _ = lexical(text)
    if re.search(r'\buse\s+libc::(\*|kill(?:pg)?\b|\{[^}]*(\*|\bkill(?:pg)?\b))', code):
        for match in re.finditer(r'(?<![\w:])kill(?:pg)?\s*\(', code):
            report(path, text, match.start(), 'signals must go through ko_sys::pid')

socket_bypasses = (
    r'\b(?:UnixStream|TcpStream)\s*::\s*(?:connect(?:_timeout)?|pair|from)\b'
    r'|\bfrom_raw_fd\b|\blibc\s*::\s*(?:socket(?:pair)?|accept4?|send(?:to|msg)?|writev?)\b'
    r'|\bfd\s*::\s*write\s*\('
)
for path in glob.glob('ko_client/src/**/*.rs', recursive=True) + glob.glob('ko_tui/src/**/*.rs', recursive=True):
    file = pathlib.Path(path)
    if 'tests' in file.parts or file.name == 'tests.rs':
        continue
    text = file.read_text()
    code = re.sub(
        r'^#\[cfg\(test\)\]\n(?:#\[[^\n]*\]\n)*(?:pub\([^)]*\) )?mod tests \{.*?^\}',
        lambda match: re.sub(r'[^\n]', ' ', match.group()), text, flags=re.M | re.S,
    )
    code = re.sub(r'//[^\n]*', lambda match: ' ' * len(match.group()), code)
    for match in re.finditer(socket_bypasses, code):
        if path == 'ko_tui/src/tty.rs' and code.startswith('fd::write(self.output.as_fd(), rest)', match.start()):
            continue
        report(path, text, match.start(), 'client stream sockets must connect and write through ko_sys::sock')

fuzz_allowed = {
    'ko_e2e/tests/e2e/config.rs': {
        'b"KO_FUZZ_SECONDS=abc".to_vec(),': 1,
        'b"KO_FUZZ_SEED=abc".to_vec(),': 1,
    },
}
for path in glob.glob('ko/**/*.rs', recursive=True) + glob.glob('ko_*/**/*.rs', recursive=True):
    text = pathlib.Path(path).read_text()
    allowed = fuzz_allowed.get(path, {})
    for match in re.finditer(r'^.*KO_FUZZ_\w+.*$', text, re.M):
        statement = match.group().strip()
        if allowed.get(statement, 0) > 0:
            allowed[statement] -= 1
        else:
            report(path, text, match.start(), 'fuzz variables are read in fuzz/ only')
for path, statements in fuzz_allowed.items():
    for statement, left in statements.items():
        if left:
            report(path, '', 0, f'stale KO_FUZZ_ allowance {statement!r} ({left} unused)')

# ko_e2e waits for events; its one fixed wait is the idle measurement, and harness.rs holds the poll tick.
rust_sleeps = {
    'ko_e2e/tests/e2e/idle.rs': {'std::thread::sleep(Duration::from_secs(2));': 1},
}
for path in candidates(r'thread::(sleep|park_timeout)', glob.glob('ko_e2e/tests/e2e/*.rs')):
    if path == 'ko_e2e/tests/e2e/harness.rs':
        continue
    text = pathlib.Path(path).read_text()
    for match in re.finditer(r'^.*thread::(sleep|park_timeout).*$', text, re.M):
        statement = match.group().strip().split('//')[0].rstrip()
        allowed = rust_sleeps.get(path, {})
        if allowed.get(statement, 0) == 0:
            report(path, text, match.start(), 'thread::sleep outside the allowlist')
        else:
            allowed[statement] -= 1
for path, statements in rust_sleeps.items():
    for statement, left in statements.items():
        if left:
            report(path, '', 0, f'stale thread::sleep allowance {statement!r} ({left} unused)')
raise SystemExit(1 if errors else 0)
PY
make --no-print-directory build >&2
build/ko/bin/ko api-schema > "$scratch/openapi.json"
if [[ "${1:-}" == --update-schemas ]]; then
  cp "$scratch/openapi.json" share/ko/openapi.json
elif ! diff -u share/ko/openapi.json "$scratch/openapi.json"; then
  echo 'share/ko/openapi.json:1: OpenAPI snapshot differs; regenerate: scripts/lint.sh --update-schemas'
  failed=1
fi
build/ko/bin/ko api-schema --client > "$scratch/client-model.json"
if [[ "${1:-}" == --update-schemas ]]; then
  cp "$scratch/client-model.json" share/ko/client-model.json
elif ! diff -u share/ko/client-model.json "$scratch/client-model.json"; then
  echo 'share/ko/client-model.json:1: client model schema differs; regenerate: scripts/lint.sh --update-schemas'
  failed=1
fi
build/ko/bin/ko api-schema --config > "$scratch/config-schema.json"
if [[ "${1:-}" == --update-schemas ]]; then
  cp "$scratch/config-schema.json" share/ko/config-schema.json
elif ! diff -u share/ko/config-schema.json "$scratch/config-schema.json"; then
  echo 'share/ko/config-schema.json:1: configuration schema differs; regenerate: scripts/lint.sh --update-schemas'
  failed=1
fi
python3 app/scripts/gen-topic-colours.py webview/ui/topic-colour.css "$scratch/TopicColours.swift"
if [[ "${1:-}" == --update-schemas ]]; then
  cp "$scratch/TopicColours.swift" app/App/TopicColours.swift
  make -C app ko-model
elif ! diff -u app/App/TopicColours.swift "$scratch/TopicColours.swift"; then
  echo 'app/App/TopicColours.swift:1: generated colours differ; regenerate: make schemas'
  failed=1
fi
. ./koa/scripts/node.sh
if node_ok; then
  :
else
  status=$?
  if [[ "$status" == 2 ]]; then failed=1; fi
  exit "$failed"
fi
make scripts/openapi/node_modules/.package-lock.json
scripts/openapi/node_modules/.bin/openapi-typescript "$scratch/openapi.json" --default-non-nullable false -o "$scratch/ko-api.d.ts" >/dev/null
if [[ "${1:-}" == --update-schemas ]]; then
  cp "$scratch/ko-api.d.ts" webview/ko-api.d.ts
elif ! diff -u webview/ko-api.d.ts "$scratch/ko-api.d.ts"; then
  echo 'webview/ko-api.d.ts:1: generated types differ; regenerate: scripts/lint.sh --update-schemas'
  failed=1
fi
if [[ "$failed" == 0 ]]; then echo 'lint: PASS'; fi
exit "$failed"
