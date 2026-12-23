import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSdk, ownSettingsPath } from './koa-sdk.ts';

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

test('koa\'s own settings file replaces keys of the user\'s file and takes each write', async t => {
  const agentDir = await mkdtemp('/tmp/koa-sdk-'), cwd = join(agentDir, 'project');
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const { pi, settings } = await loadSdk();
  const user = join(agentDir, 'settings.json'), own = ownSettingsPath(agentDir);
  for (const name of ['old', 'shared', 'new']) {
    await mkdir(join(agentDir, name, 'extensions'), { recursive: true });
    await writeFile(join(agentDir, name, 'extensions/index.ts'), 'export default () => {};');
  }
  const userText = '{ "packages": ["./old", "./shared", "npm:not-installed"], "defaultThinkingLevel": "low", "compaction": { "enabled": false } }\n';
  await writeFile(user, userText);
  const manager = settings({ agentDir, cwd, trusted: true });
  const packages = async () => {
    const { extensions } = await new pi.DefaultPackageManager({ cwd, agentDir, settingsManager: manager }).resolve(async () => 'skip');
    return extensions.map(({ path }) => path.slice(agentDir.length + 1).split('/')[0]);
  };
  assert.deepEqual(manager.getGlobalSettings(), JSON.parse(userText));
  assert.deepEqual(await packages(), ['old', 'shared']);
  await mkdir(join(agentDir, 'koa-durable'));
  await writeFile(own, '{ "packages": ["./new", "./shared"] }');
  await writeFile(user, userText.replace('"low"', '"high"'));
  await manager.reload();
  assert.deepEqual(manager.getGlobalSettings(), { ...JSON.parse(userText), packages: ['./new', './shared'], defaultThinkingLevel: 'high' });
  assert.deepEqual(await packages(), ['new', 'shared']);
  manager.setDefaultModelAndProvider('acme', 'one');
  await manager.flush();
  assert.equal(await readFile(user, 'utf8'), userText.replace('"low"', '"high"'));
  assert.deepEqual(JSON.parse(await readFile(own, 'utf8')), { packages: ['./new', './shared'], defaultProvider: 'acme', defaultModel: 'one' });
  for (const path of [own, user]) {
    await writeFile(path, '{ broken');
    await manager.reload();
    const [{ scope, path: reported, error }, ...rest] = manager.drainErrors();
    assert.deepEqual({ scope, reported, name: error.name, rest }, { scope: 'global', reported: path, name: 'SyntaxError', rest: [] });
  }
});
