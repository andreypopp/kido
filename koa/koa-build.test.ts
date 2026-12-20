import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { appPlugin } from '../webview/app/build.ts';
import { share } from './koa-build-fixture.ts';

test('koa installs only the launcher and bundle', async () => {
  assert.deepEqual((await readdir(share)).sort(), ['build.json', 'index.html', 'server.js', 'server.js.map']);
  assert.notEqual((await stat(join(share, '../../bin/koa'))).mode & 0o111, 0);
});
test('the installed launcher attaches with both host variables', async () => {
  const { server } = JSON.parse(await readFile(join(share, 'build.json'), 'utf8'));
  const launcher = await readFile(join(share, '../../bin/koa'), 'utf8');
  assert.ok(launcher.includes(`exec ko webview attach --key "${server}:PI_CODING_AGENT_DIR=\${PI_CODING_AGENT_DIR-}:PI_OFFLINE=\${PI_OFFLINE-}" --host-env PI_CODING_AGENT_DIR --host-env PI_OFFLINE --program koa -- "$@"`));
});
test('React and the shared UI stay within the page budget', async () => {
  const typescript = await import('typescript/unstable/sync');
  const root = fileURLToPath(new URL('.', import.meta.url));
  const result = await build({ absWorkingDir: root, entryPoints: ['page/page.ts'], outdir: 'page', bundle: true, format: 'esm', platform: 'browser', target: 'safari26', jsx: 'automatic', write: false, metafile: true,
    define: { 'process.env.NODE_ENV': '"production"' }, tsconfig: join(root, 'tsconfig.json'),
    plugins: [appPlugin({ root, typescript, tsconfig: join(root, 'tsconfig.json') })],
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
