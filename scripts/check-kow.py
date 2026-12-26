import importlib.machinery
import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile


if __name__ == '__main__':
    source = Path(__file__).resolve().parents[1] / 'kow/kow'
    loader = importlib.machinery.SourceFileLoader('kow', str(source))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    kow = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = kow
    loader.exec_module(kow)

    with tempfile.TemporaryDirectory(prefix='kow-check-') as temporary:
        root = Path(temporary)
        payload = root / 'payload'
        kow.extract(payload)
        for path in sorted(payload.rglob('*')):
            if path.suffix == '.py' or path.name == 'ko-devices':
                compile(path.read_bytes(), str(path), 'exec')
            elif path.suffix == '.sh':
                subprocess.run(['bash', '-n', path], check=True, timeout=10)
                lines = iter(enumerate(path.read_text().splitlines(keepends=True), 1))
                for number, line in lines:
                    if not line.endswith("<<'PY'\n"):
                        continue
                    body = []
                    for _, line in lines:
                        if line.rstrip('\n') == 'PY':
                            break
                        body.append(line)
                    else:
                        raise SyntaxError(f'{path}:{number}: missing PY delimiter')
                    compile('\n' * number + ''.join(body), str(path), 'exec')
        print('PASS kow and payload syntax')
        kow.test_workspace_template(root)
        kow.test_bootstrap(root)
        kow.test_saved_plans(root)
        kow.test_transport_check(root)
        kow.test_tls_parsers()
