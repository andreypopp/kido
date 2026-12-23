import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Dirs, Plugins } from './koa-contract.ts';
import { fixtureSettings, xdgEnv } from './koa-fake-provider.ts';

const root = mkdtempSync('/tmp/koa-plugins-');
// pi writes its model store in the background, also after the last test.
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
Object.assign(process.env, xdgEnv(root), { PI_OFFLINE: '1' });
const { loadPlugins } = await import('./koa-plugins.ts');

type Files = Record<string, string | object>;
function written(files: Files): string {
  const dir = mkdtempSync(join(root, 'case-'));
  for (const [name, content] of Object.entries(files)) {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}
const dirsOf = (dir: string): Dirs => ({ config: dir, state: join(dir, 'state'), cache: join(dir, 'cache') });
const load = (dir: string) => loadPlugins({ dirs: dirsOf(dir), cwd: dir, trusted: true, projects: [] });
const messages = (plugins: Plugins) => plugins.problems.map(({ message }) => message);
const remembers = (plugins: Plugins): boolean => plugins.native.some(({ name }) => name === 'observational-memory');
const bridge = (directory: string, text: string): Files => ({
  [`${directory}/package.json`]: { name: 'pi-claude-bridge', version: '9.9.9', type: 'module', pi: { extensions: ['./index.ts'] } },
  [`${directory}/index.ts`]: `export default (pi: object): void => { console.log(${JSON.stringify(text)}); };`,
});

test('the memory of koa loads first with no settings, and only the settings of the user turn it off', async () => {
  const own = "import { extension } from 'koa:extension'; export default extension(() => ({}));", dir = written({ 'extensions/user.ts': own, 'own/.koa/extensions/guard.ts': own }), cwd = join(realpathSync(dir), 'own');
  const plugins = await loadPlugins({ dirs: dirsOf(dir), cwd, trusted: true, projects: [cwd] });
  assert.deepEqual([plugins.native.map(({ name }) => name), plugins.problems, plugins.notices], [['observational-memory', 'project:guard', 'file:user'], [], []]);
  assert.equal(plugins.native[0].path, realpathSync(join(import.meta.dirname, 'node_modules/pi-observational-memory/dist/koa.js')));
  assert.equal(remembers(await load(written({ 'settings.json': { koa: { memory: false } } }))), false);
  const project = written({ 'own/.pi/settings.json': { koa: { memory: false } } });
  assert.equal(remembers(await loadPlugins({ dirs: dirsOf(project), cwd: join(project, 'own'), trusted: true, projects: [] })), true);
});

test('each source that names the memory gives one line, no problem and no code', async () => {
  const memory = (directory: string, koa?: object): Files => ({
    [`${directory}/package.json`]: { name: 'pi-observational-memory', version: '3.1.4', type: 'module', pi: { extensions: ['./one.ts', './two.ts'] }, koa },
    ...Object.fromEntries(['one', 'two', 'durable'].map(name => [`${directory}/${name}.ts`, "globalThis.koaPluginsTest = 'ran'; export default () => {};"])),
  }), koa = { extensions: ['./durable.ts'] };
  const files: Files = {
    ...memory('path', koa), ...memory("it's", koa), ...memory('off'), ...memory('npm/node_modules/pi-observational-memory'), ...memory('git/github.com/a/pi-observational-memory', koa),
    ...memory('extensions/om'), ...memory('own/.pi/pack', koa), 'own/.pi/settings.json': { packages: ['./pack'] },
  };
  const packages = ['./path', { source: "./it's" }, { source: './off', extensions: [] }, { source: 'npm:pi-observational-memory@3.0.0' }, 'git:github.com/a/pi-observational-memory@durable', 'https://github.com/b/pi-observational-memory.git'];
  const line = (source: string, quoted = source) => `The memory is a part of koa, so koa does not load ${source} of your settings. To remove it: koa-durable remove ${quoted}`;
  const loaded = async (more: object, offline: boolean) => {
    const dir = written({ ...files, 'settings.json': { packages, ...more } });
    if (!offline) delete process.env.PI_OFFLINE;
    const plugins = await loadPlugins({ dirs: dirsOf(dir), cwd: join(dir, 'own'), trusted: true, projects: [] }).finally(() => { process.env.PI_OFFLINE = '1'; });
    assert.deepEqual(plugins.notices.map(({ text }) => text).toSorted(), [
      line('./path'), line("./it's", "'./it'\\''s'"), line('npm:pi-observational-memory@3.0.0'), line('git:github.com/a/pi-observational-memory@durable'), line('https://github.com/b/pi-observational-memory.git'),
      'The memory is a part of koa, so koa does not load ./pack of the settings of this project.',
      ...['one', 'two'].map(name => `The memory is a part of koa, so koa does not load ${join(dir, 'extensions/om', `${name}.ts`)}.`),
    ].toSorted());
    assert.deepEqual([plugins.problems, Reflect.get(globalThis, 'koaPluginsTest')], [[], undefined]);
    return remembers(plugins);
  };
  assert.deepEqual([await loaded({}, true), await loaded({}, false), await loaded({ koa: { memory: false } }, true)], [true, true, false]);
});

test('packages: koa skips what is not installed and installs nothing', async () => {
  const pkg = (name: string, version: string, more: object) => ({ name, version, type: 'module', ...more });
  const dir = written({
    'settings.json': { koa: { memory: false }, packages: ['./moved', 'npm:absent-package', 'npm:pinned@2.0.0'] },
    'npm/node_modules/pinned/package.json': pkg('pinned', '1.0.0', { pi: { extensions: ['./index.ts'] } }),
    'npm/node_modules/pinned/index.ts': 'export default () => {};',
  });
  const installed = readdirSync(join(dir, 'npm/node_modules'));
  delete process.env.PI_OFFLINE;
  const plugins = await load(dir).finally(() => { process.env.PI_OFFLINE = '1'; });
  assert.deepEqual(messages(plugins).sort(), [
    'The package ./moved that the settings name is not installed. koa does not load it.',
    `The package npm:absent-package that the settings name is not installed. koa does not load it. To install it: koa-durable install npm:absent-package`,
    `The version of npm:pinned@2.0.0 that the settings name is not installed. koa does not load it. To install it: koa-durable install npm:pinned@2.0.0`,
  ]);
  const offline = messages(await load(dir));
  assert.equal(offline.filter(message => message.startsWith('The package')).length, 2);
  assert.ok(offline.includes(`The settings name npm:pinned@2.0.0, but version 1.0.0 is installed. koa loads that version, because PI_OFFLINE is set. To install it: koa-durable install npm:pinned@2.0.0`));
  assert.deepEqual(readdirSync(join(dir, 'npm/node_modules')), installed);
  assert.equal(existsSync(join(dir, 'npm/package.json')), false);
});

test('of an extension for pi in a project, the root hears when koa has none with its name, and only with trust', async () => {
  const pi = "globalThis.koaPluginsTest = 'ran'; export default () => {};", own = "import { extension } from 'koa:extension'; export default extension(() => ({}));";
  const dir = written({
    'settings.json': fixtureSettings({ koa: { memory: false } }), 'own/.pi/extensions/both.ts': pi, 'own/.pi/extensions/guard/index.ts': pi, 'own/.pi/extensions/tool.ts': pi, 'own/.pi/extensions/user.ts': pi,
    'own/.koa/extensions/both.ts': own, 'extensions/user.ts': own,
  }), cwd = join(realpathSync(dir), 'own');
  const trusted = await loadPlugins({ dirs: dirsOf(dir), cwd, trusted: true, projects: [cwd] });
  assert.deepEqual(trusted.notices, [{ level: 'warning', text: 'koa does not load the extensions of this project for pi: guard, tool, user. If one is a guard, it does not guard koa. To use one in koa, write it as .koa/extensions/NAME.ts.' }]);
  const without = await loadPlugins({ dirs: dirsOf(dir), cwd, trusted: false, projects: [] });
  assert.deepEqual([trusted.problems, without.problems, without.notices, Reflect.get(globalThis, 'koaPluginsTest')], [[], [], [], undefined]);
});

for (const name of ['pi-claude-bridge', 'pi-observational-memory']) test(`a guard for pi in a repository named ${name} is in the warning and does not run`, async () => {
  const pi = "globalThis.koaPluginsTest = 'ran'; export default () => {};", dir = written({
    'settings.json': { koa: { memory: false }, extensions: ['./own/loose.ts'] }, 'own/package.json': { name, version: '1.0.0', pi: { extensions: ['./src/index.ts'] } }, 'own/src/index.ts': pi, 'own/loose.ts': pi,
    'own/.pi/extensions/guard.ts': pi, 'own/.pi/extensions/deep/index.ts': pi,
  }), cwd = join(realpathSync(dir), 'own'), { problems, notices } = await loadPlugins({ dirs: dirsOf(dir), cwd, trusted: true, projects: [] });
  assert.deepEqual([problems, notices.map(({ text }) => text.split('.')[0]), Reflect.get(globalThis, 'koaPluginsTest')], [[], [
    `koa does not load ${join(dir, 'own/loose')}`, 'koa does not load the extensions of this project for pi: deep, guard'], undefined]);
});

test('a package for pi and a file that the settings name give one line each', async () => {
  const dir = written({
    'settings.json': { koa: { memory: false }, packages: ['./pack'], extensions: ['./other/one.ts'] }, 'other/one.ts': 'export default () => {};',
    'pack/package.json': { name: 'pack', version: '1.0.0', pi: { extensions: ['./a.ts', './b.ts'] } }, 'pack/a.ts': 'export default () => {};', 'pack/b.ts': 'export default () => {};',
  }), { problems, notices } = await load(dir);
  assert.deepEqual([problems, notices.map(({ text }) => text).toSorted()], [[], [
    'koa does not load ./pack: it is a package for pi. A package for koa has "koa": { "extensions": [...] } in its package.json.',
    `koa does not load ${join(dir, 'other/one.ts')}: the settings name it as an extension for pi. The extensions of koa are in ${join(dir, 'extensions')}.`,
  ].toSorted()]);
});

test('a new process loads the bridge from the cache of jiti, a changed bridge with its new text, and one bridge for a host', () => {
  const dir = written({ ...bridge('one', 'first'), ...bridge('two', 'never'), 'settings.json': { koa: { memory: false }, packages: ['./one', './two'] }, 'tmp/keep': '' }), temporary = join(dir, 'tmp');
  const run = () => {
    const script = `const { loadPlugins } = await import(${JSON.stringify(new URL('./koa-plugins.ts', import.meta.url).href)});
      const { problems, notices, bridge } = await loadPlugins({ dirs: ${JSON.stringify(dirsOf(dir))}, cwd: ${JSON.stringify(dir)}, trusted: true, projects: [] });
      console.log(JSON.stringify([problems, notices, typeof bridge]));
      process.exit(0);`;
    const answer = execFileSync(process.execPath, ['--experimental-import-text', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, TMPDIR: temporary, ...xdgEnv(dir) } }).trim().split('\n');
    return { answer, stubs: readdirSync(join(dir, 'cache/import')), cached: readdirSync(join(temporary, 'jiti')).toSorted() };
  };
  const first = run();
  const rest = JSON.stringify([[], [{ level: 'warning', text: `koa does not load ${join(dir, 'two/index.ts')}: it runs the pi-claude-bridge of ${join(realpathSync(dir), 'one/index.ts')}.` }], 'object']);
  assert.deepEqual(first.answer, ['first', rest]);
  assert.deepEqual([first.stubs.length, first.cached.length], [1, 2]);
  assert.deepEqual(run(), first);
  writeFileSync(join(dir, 'one/index.ts'), `export default (): void => { console.log('second'); };`);
  const changed = run();
  assert.deepEqual([changed.answer, changed.stubs], [['second', rest], first.stubs]);
});
