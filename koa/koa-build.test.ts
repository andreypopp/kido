import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

test('React and the shared UI stay within the page budget', async () => {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const result = await build({
    absWorkingDir: root, entryPoints: ['page/page.ts'], bundle: true, write: false,
    format: 'esm', platform: 'browser', target: 'safari26', metafile: true, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    alias: { react: resolve(root, '../webview/ui/node_modules/react'), 'react-dom': resolve(root, '../webview/ui/node_modules/react-dom') },
  });
  let bytes = 0;
  for (const output of Object.values(result.metafile.outputs)) {
    for (const [path, input] of Object.entries(output.inputs)) {
      if (/node_modules\/(react|react-dom|scheduler)\/|webview\/ui\//.test(path)) bytes += input.bytesInOutput;
    }
  }
  console.log('SIZE koa shared UI=' + bytes);
  assert.ok(bytes <= 843000, '702,194 measured unminified bytes plus 20% for React and shared UI changes');
});

test('installed find loads without the checkout dependencies', () => {
  const entry = new URL('../build/koa/share/koa/koa/page/find.ts', import.meta.url);
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `import { lowered, matchesIn } from ${JSON.stringify(entry.href)};
    process.stdout.write(JSON.stringify(matchesIn({ lowered: lowered('one TWO two') }, 'two')));`], { encoding: 'utf8' });
  assert.equal(output, '[4,8]');
});

test('the shipped sources include every reachable root module', () => {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const shipped = new Set(execFileSync('make', ['-s', '-f', 'Makefile', '-f', '-', 'print-sources'], { cwd: root, encoding: 'utf8', input: 'print-sources:;@echo $(KOA_SRC)\n' }).trim().split(/\s+/));
  const visited = new Set<string>();
  const visit = (path: string) => {
    if (visited.has(path)) return;
    visited.add(path);
    const name = relative(root, path);
    if (!name.includes('/')) assert.ok(shipped.has(name), 'Missing shipped module: ' + name);
    const source = readFileSync(path, 'utf8');
    for (const match of source.matchAll(/(?:from\s*|import\s*\(?)['"](\.[^'"]+\.ts)['"]/g)) {
      const next = resolve(dirname(path), match[1]);
      if (next.startsWith(root)) visit(next);
    }
  };
  for (const entry of ['koa.ts', 'koa-agent.ts', 'page/page.ts']) visit(resolve(root, entry));
});
