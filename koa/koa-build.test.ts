import assert from 'node:assert/strict';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { appPlugin } from '../webview/app/build.ts';
import { share } from './koa-build-fixture.ts';

test('koa installs the launcher, bundle and support files only', async () => {
  assert.deepEqual((await readdir(share)).sort(), ['build.json', 'index.html', 'koa-shell.sh', 'package.json', 'server.js', 'server.js.map', 'skills']);
  assert.notEqual((await stat(join(share, '../../bin/koa'))).mode & 0o111, 0);
  assert.deepEqual((await readdir(join(share, 'skills'), { recursive: true })).sort(),
    (await readdir(new URL('./skills/', import.meta.url), { recursive: true })).sort());
});
test('React and the shared UI stay within the page budget', async () => {
  const typescript = await import('typescript/unstable/sync');
  const root = fileURLToPath(new URL('.', import.meta.url));
  const result = await build({ absWorkingDir: root, entryPoints: ['page/page.ts'], outdir: 'page', bundle: true, format: 'esm', platform: 'browser', target: 'safari26', jsx: 'automatic', write: false, metafile: true,
    define: { 'process.env.NODE_ENV': '"production"' }, nodePaths: ['../webview/ui/node_modules'],
    plugins: [appPlugin({ root, typescript, tsconfig: fileURLToPath(new URL('page/tsconfig.json', import.meta.url)) })],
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
