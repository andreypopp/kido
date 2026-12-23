import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostFacts } from './koa-agents.ts';
import { loadPlugins } from './koa-extensions.ts';
import { koaDirs, loadSdk, piCommand } from './koa-sdk.ts';
import { fixtureSettings, xdgEnv } from './koa-fake-provider.ts';

const home = mkdtempSync('/tmp/koa-sdk-');
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
Object.assign(process.env, xdgEnv(home));
const { config } = koaDirs(process.env, home);
await mkdir(config, { recursive: true });
await writeFile(join(config, 'settings.json'), JSON.stringify(fixtureSettings({})));

test('the sdk is the pi of koa\'s node_modules and its loader loads an extension', async t => {
  const dir = await mkdtemp('/tmp/koa-sdk-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.PI_PACKAGE_DIR = dir;
  const sdk = await loadSdk();
  assert.equal(sdk.pi.getPackageDir(), fileURLToPath(new URL('./node_modules/@earendil-works/pi-coding-agent', import.meta.url)));
  const extension = join(dir, 'extension.ts');
  await writeFile(extension, `import { getPackageDir } from '@earendil-works/pi-coding-agent';
export default (pi: any) => { pi.registerCommand(getPackageDir(), { handler: async () => {} }); };`);
  const { extensions, errors } = await sdk.loader.loadExtensions([extension], dir, sdk.pi.createEventBus(), sdk.loader.createExtensionRuntime());
  assert.deepEqual(errors, []);
  assert.deepEqual([...extensions[0].commands.keys()], [sdk.pi.getPackageDir()]);
});

test('the directories follow XDG, and an empty variable counts as not set', () => {
  assert.deepEqual(koaDirs({ XDG_CONFIG_HOME: '/c', XDG_STATE_HOME: '/s', XDG_CACHE_HOME: '/x', PI_CODING_AGENT_DIR: '/pi' }, '/home/u'), { config: '/c/koa', state: '/s/koa', cache: '/x/koa' });
  assert.deepEqual(koaDirs({ XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '' }, '/home/u'), { config: '/home/u/.config/koa', state: '/home/u/.local/state/koa', cache: '/home/u/.cache/koa' });
});

test('a command for pi names the directory of koa, and quotes only what the shell would change', () => {
  assert.equal(piCommand(koaDirs({}, '/home/u'), 'install', 'npm:@a/b@^1.0'), "pi --agent-dir /home/u/.config/koa install 'npm:@a/b@^1.0'");
  assert.equal(piCommand(koaDirs({}, "/home/it's me")), "pi --agent-dir '/home/it'\\''s me/.config/koa'");
});

test('the settings are one file, which takes each write and which an error names', async t => {
  const dir = await mkdtemp('/tmp/koa-sdk-'), dirs = koaDirs({}, dir), cwd = join(dir, 'project'), file = join(dirs.config, 'settings.json');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { settings } = await loadSdk(), own = { packages: ['npm:not-installed'], defaultThinkingLevel: 'low' };
  await mkdir(dirs.config, { recursive: true });
  await writeFile(file, JSON.stringify(own));
  const manager = settings({ dirs, cwd, trusted: true });
  assert.deepEqual(manager.getGlobalSettings(), own);
  manager.setDefaultModelAndProvider('acme', 'one');
  await manager.flush();
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { ...own, defaultProvider: 'acme', defaultModel: 'one' });
  await writeFile(file, '{ broken');
  await manager.reload();
  const [{ scope, path, error }, ...rest] = manager.drainErrors();
  assert.deepEqual({ scope, path, name: error.name, rest }, { scope: 'global', path: file, name: 'SyntaxError', rest: [] });
});

test('a program of the user does not get the agent directory of koa, and gets one that the user set', () => {
  const agentDir = (value: string) => hostFacts({ XDG_CONFIG_HOME: '/c', PI_CODING_AGENT_DIR: value }, '/').env.PI_CODING_AGENT_DIR;
  assert.deepEqual([agentDir('/c/koa'), agentDir('/mine')], [undefined, '/mine']);
});

test('a start asks for the lists of the models, also after another refresh cut the last one, never with PI_OFFLINE, and an open session has the new models', async t => {
  const sdk = await loadSdk(), runtime = await sdk.modelRuntime(), all = runtime.refresh.bind(runtime), asked = Promise.withResolvers<void>();
  const model = (id: string) => ({ id, name: id, reasoning: false, input: ['text' as const], contextWindow: 1000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  let requests = 0;
  runtime.registerProvider('fake', { api: 'openai-completions', baseUrl: 'http://127.0.0.1:9', apiKey: 'key', models: [model('old')], refreshModels: async ({ allowNetwork, signal }) => {
    if (!allowNetwork) return [model('old')];
    if (++requests > 1) return [model('new')];
    asked.resolve();
    await once(signal, 'abort');
    throw signal.reason;
  } });
  const { models } = await loadPlugins({ dirs: sdk.dirs, cwd: home, trusted: false, projects: [] }), names = () => models.getAvailableSnapshot().flatMap(({ provider, id }) => provider === 'fake' ? [id] : []);
  const refresh = t.mock.method(runtime, 'refresh', async (options: Parameters<typeof all>[0]) => { await all({ ...options, providers: ['fake'] }); throw Error('no network'); });
  t.after(() => { delete process.env.PI_OFFLINE; });
  process.env.PI_OFFLINE = '1';
  sdk.refreshModels();
  await sdk.modelRuntime();
  assert.deepEqual([refresh.mock.callCount(), names()], [0, ['old']]);
  delete process.env.PI_OFFLINE;
  sdk.refreshModels();
  await asked.promise;
  await all({ allowNetwork: false, providers: ['fake'] });
  await assert.rejects(refresh.mock.calls[0].result ?? Promise.resolve(), /no network/);
  assert.deepEqual(names(), ['old']);
  (await loadSdk()).refreshModels();
  await sdk.modelRuntime();
  await assert.rejects(refresh.mock.calls[1]?.result ?? Promise.resolve(), /no network/);
  assert.deepEqual([requests, names()], [2, ['new']]);
});
