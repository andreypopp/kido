import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { build } from 'esbuild';
import { appPlugin } from '../webview/app/build.ts';
import { share } from './koa-build-fixture.ts';
import { packageCommands } from './koa-packages.ts';
import { programName } from './koa-sdk.ts';
import pkg from './package.json' with { type: 'json' };
import { install } from './scripts/install.ts';

const out = join(share, '../..');

test('koa builds only the launcher, the bundle, the files for extensions and the skills', async () => {
  assert.deepEqual((await readdir(share)).sort(), ['build.json', 'extension', 'index.html', 'package.json', 'server.js', 'server.js.map', 'skills', 'start.cjs']);
  assert.notEqual((await stat(join(out, 'bin', programName))).mode & 0o111, 0);
});
test('the bundle has no copy of a package that pi loads too', async () => {
  const { sources }: { sources: string[] } = JSON.parse(await readFile(join(share, 'server.js.map'), 'utf8'));
  assert.ok(sources.length > 50);
  assert.deepEqual(sources.filter(path => /node_modules\/(@earendil-works|typebox)\//.test(path)), []);
});
test('the installed launcher attaches with the host variables', async () => {
  const { server } = JSON.parse(await readFile(join(share, 'build.json'), 'utf8'));
  const launcher = await readFile(join(out, 'bin', programName), 'utf8');
  assert.ok(launcher.includes(`exec ko webview attach --key "${server}:XDG_CONFIG_HOME=\${XDG_CONFIG_HOME-}:XDG_STATE_HOME=\${XDG_STATE_HOME-}:XDG_CACHE_HOME=\${XDG_CACHE_HOME-}:HOME=\${HOME-}:PI_OFFLINE=\${PI_OFFLINE-}\${ko_generation:+:generation=$ko_generation}" --host-env XDG_CONFIG_HOME --host-env XDG_STATE_HOME --host-env XDG_CACHE_HOME --host-env HOME --host-env PI_OFFLINE --program ${programName} -- "$@"`));
});
test('the launcher runs the commands of koa in the terminal', async () => {
  const launcher = await readFile(join(out, 'bin', programName), 'utf8');
  assert.ok(launcher.includes(`\n  ${Object.keys(packageCommands).join('|')}) own "$@" ;;\n`));
});
test('an install keeps the files of a running host and removes unused builds later', async t => {
  const dir = await realpath(await mkdtemp('/tmp/koa-install-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prefix = join(dir, 'prefix'), builds = join(prefix, 'share', `${programName}-builds`);
  async function installed(build: string, processes?: string) {
    const from = join(dir, build), tree = join(from, 'share', programName);
    await mkdir(tree, { recursive: true });
    await mkdir(join(from, 'bin'));
    await mkdir(join(from, 'node_modules/late'), { recursive: true });
    await writeFile(join(from, 'bin', programName), '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(join(from, 'node_modules/late/package.json'), '{ "name": "late", "type": "module", "exports": "./index.js" }');
    await writeFile(join(from, 'node_modules/late/index.js'), 'export default import.meta.url;');
    await writeFile(join(tree, 'build.json'), JSON.stringify({ build, server: 'same', files: 'f' }));
    await writeFile(join(tree, 'late.mjs'), `export default ${JSON.stringify(build)};`);
    await writeFile(join(tree, 'server.js'), `console.log('ready'); process.stdin.once('data', async () => {
      console.log((await import('./late.mjs')).default, (await import('late')).default); process.exit(); });`);
    install(from, prefix, () => processes);
  }
  const names = async () => {
    const [lock, ...rest] = await readdir(builds);
    assert.deepEqual(rest, []);
    return (await readdir(join(builds, lock))).filter(name => name !== 'node_modules').map(name => name.replace(/-f$/, '')).sort();
  };
  await mkdir(join(prefix, 'share/other'), { recursive: true });
  await mkdir(join(prefix, 'bin'));
  await writeFile(join(prefix, 'bin/other'), '');
  await installed('a', '');
  const program = join(prefix, 'share', programName, 'server.js');
  const child = spawn(process.execPath, [program], { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(child, 'close'), lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, 'ready');
  await installed('b', `node ${program} --ko-host=/tmp/x`);
  await installed('c');
  assert.deepEqual(await names(), ['a', 'b', 'c']);
  child.stdin.end('go');
  assert.match(String((await lines.next()).value), new RegExp(`^a file://${builds}/[0-9a-f]+/node_modules/late/index.js$`));
  await closed;
  await mkdir(join(builds, 'unused/build'), { recursive: true });
  await installed('d', '');
  assert.deepEqual(await names(), ['c', 'd']);
  install(join(dir, 'd'), prefix, () => '');
  assert.deepEqual(await names(), ['c', 'd']);
  assert.match(await readlink(join(prefix, 'share', programName)), /\/d-f$/);
  await Promise.all(['share/other', 'bin/other'].map(path => access(join(prefix, path))));
  assert.deepEqual((await readdir(join(prefix, 'bin'))).sort(), [programName, 'other'].sort());
  await rm(join(prefix, 'share', programName));
  await mkdir(join(prefix, 'share', programName));
  assert.throws(() => install(join(dir, 'd'), prefix, () => ''), /is not a link/);
});
test('each file of pi that koa loads by its path is a joined module', async () => {
  const root = fileURLToPath(new URL('.', import.meta.url)), named = new Set<string>();
  for (const file of (await readdir(root)).filter(name => /^koa-.*\.ts$/.test(name) && !/(test|fixture)\.ts$/.test(name))) {
    for (const [, path] of (await readFile(join(root, file), 'utf8')).matchAll(/'((?:core|cli|extensions|modes|utils)\/[\w/-]+\.js)'/g)) named.add(path);
  }
  assert.ok(named.size > 15);
  for (const path of named) assert.match(await readFile(join(out, 'node_modules/@earendil-works/pi-coding-agent/dist', path), 'utf8'), /^export \* from/, path);
});
test('an installed tree has all packages that koa loads', async t => {
  const dir = await realpath(await mkdtemp('/tmp/koa-installed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  install(out, dir, () => '');
  const env = { PATH: process.env.PATH, HOME: dir, PI_OFFLINE: '1' };
  const run = promisify(execFile);
  assert.match((await run(join(dir, 'bin', programName), ['--help'], { env, cwd: dir })).stdout, /Usage/);
  const probe = join(await realpath(join(dir, 'share', programName)), 'probe.mjs');
  await build({ entryPoints: [fileURLToPath(new URL('./testdata/packages-probe.ts', import.meta.url))], outfile: probe, bundle: true, format: 'esm', platform: 'node', external: Object.keys(pkg.dependencies) });
  const watch = join(dir, 'watch.mjs');
  await writeFile(watch, `import { registerHooks } from 'node:module';
import { isMainThread } from 'node:worker_threads';
if (isMainThread) registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (/\\/(@earendil-works|typebox)\\//.test(url) && !String(loaded.source).startsWith('export * from')) console.log('a second copy: ' + url.split('node_modules/').slice(1).join());
  return loaded;
} });`);
  assert.equal((await run(process.execPath, ['--import', watch, probe, dir], { env, cwd: dir })).stdout, 'native:true,function,function extension:tool codemode:42 mcp:function images:16x16,16x16 workers:2 memory:function bridge:function,function,function\n');
  await access(join(await realpath(join(dir, 'share', programName)), '../node_modules/pi-observational-memory/LICENSE'));
  // The probe wrote the skills and the extension. This is the test and the type check that the skill names.
  const extensions = join(dir, '.config/koa/extensions'), examples = join(dir, '.local/state/koa/skills/koa-extension');
  await writeFile(join(extensions, 'own.test.ts'), `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call, openTest } from 'koa:extension/test';
import count from '${examples}/examples/count-lines.ts';
test('count', async () => { const own = await openTest(count, { cwd: import.meta.dirname, replies: [call('count_lines', { path: 'own.test.ts' }), 'done'] }); assert.equal(await own.prompt('go'), 'done'); await own.close(); });`);
  await run(process.execPath, ['--import', join(dir, 'share', programName, 'extension/hooks.ts'), '--test', join(extensions, 'own.test.ts')], { env, cwd: dir });
  const tsc = fileURLToPath(new URL('./node_modules/.bin/tsc', import.meta.url));
  for (const project of [extensions, examples]) await run(tsc, ['-p', project], { env, cwd: dir }).catch(error => assert.fail(error.stdout));
  const wrong = join(extensions, 'wrong.ts');
  await writeFile(wrong, "import { defineTool, obj } from 'koa:extension'; defineTool({ name: 'a', description: '', parameters: obj({}), execute: async () => ({ output: [] }) });");
  await assert.rejects(run(tsc, ['-p', extensions], { env, cwd: dir }), { stdout: /replay/ });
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
