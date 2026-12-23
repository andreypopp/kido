import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import type { Agent } from './koa-agents.ts';
import { loadPlugins } from './koa-extensions.ts';
import { call, children, entriesOf, eventually, open, prompt, treeFixture } from './koa-tree-fixture.ts';
import { contentText } from './text.ts';

// `act` runs in a command of the plugin. `before` answers session_before_switch and session_before_fork.
type Host = { log: unknown[]; act(ctx: ExtensionCommandContext, pi: { appendEntry(type: string, data: unknown): void }): Promise<void>; before(): unknown };
const plugin = `export default pi => {
  const { koaPluginHost: host } = globalThis, id = ctx => ctx.sessionManager.getSessionId();
  for (const type of ['session_start', 'session_shutdown', 'resources_discover']) pi.on(type, (event, ctx) => { host.log.push([type, event.reason, id(ctx), event.targetSessionFile]); });
  for (const type of ['session_before_switch', 'session_before_fork']) pi.on(type, (event, ctx) => { host.log.push([type, event.reason ?? event.position, id(ctx), event.targetSessionFile]); return host.before(); });
  pi.registerCommand('act', { description: '', handler: (args, ctx) => host.act(ctx, pi) });
};\n`;

async function hosted(t: TestContext, plugins: Record<string, string> = {}) {
  const host: Host = { log: [], act: async () => {}, before: () => undefined }, calls: string[] = [], requests: string[] = [];
  Object.assign(globalThis, { koaPluginHost: host });
  const f = await treeFixture(t, {
    settings: { defaultProjectTrust: 'always' },
    options: { shutdown: () => { calls.push('shutdown'); }, reload: async () => { calls.push('reload'); } },
    answer: ({ text, context }) => {
      requests.push(JSON.stringify(context.messages.filter(({ role }) => role !== 'system')));
      if (text === 'job') return call('async_bash', { name: 'wait', topic: 'Wait', command: 'mkfifo gate; : > ready; cat gate; echo finished > done' });
      return text === 'go' ? call('spawn_agent', { topic: 'Work', name: 'kid', task: 'the task' }) : text.includes('the task') ? new Promise<string>(() => {}) : 'done';
    },
  }), faux = f.kit.loadPlugins;
  f.kit.loadPlugins = async plan => {
    const loaded = await loadPlugins(plan), { models } = await faux(plan);
    return { ...loaded, models, bind: own => Object.assign(loaded.bind(own), { models }) };
  };
  await mkdir(join(f.dir, '.pi/extensions'), { recursive: true });
  for (const [name, text] of Object.entries({ ...plugins, 'host.ts': plugin })) await writeFile(join(f.dir, '.pi/extensions', name), text);
  const { tree } = await f.start({ type: 'new' });
  const run = async (agent: Agent, act: Host['act']): Promise<void> => {
    host.act = act;
    const command = agent.commands.find(({ name }) => name === 'act');
    assert.ok(command);
    await command.run('', agent.view.hooks.ui);
  };
  const say = async (text: string) => {
    const before = requests.length;
    await open(tree.root).submit(prompt(text));
    await eventually(() => requests.length > before && !open(tree.root).working && !open(tree.root).queued.length, text);
  };
  const texts = async (agent: Agent) => (await entriesOf(agent)).flatMap(entry => entry.type === 'message' && entry.message.role === 'user' ? [contentText(entry.message.content)] : entry.type === 'custom' && entry.customType === 'mark' ? [`mark ${JSON.stringify(entry.data)}`] : []);
  return { ...f, host, calls, requests, tree, run, say, texts };
}

test('the plugins hear of each replacement in the order of pi and with its reasons', async t => {
  const f = await hosted(t), { tree, host } = f, a = tree.root.id, file = String(tree.root.file), next = async (act: Host['act']) => { host.log.length = 0; await f.run(tree.root, act); return host.log; };
  assert.deepEqual(host.log, [['session_start', 'startup', a, undefined], ['resources_discover', 'startup', a, undefined]]);
  await f.say('one');
  const made = await next(async ctx => { await ctx.newSession(); }), b = tree.root.id;
  assert.deepEqual(made, [['session_before_switch', 'new', a, undefined], ['session_shutdown', 'new', a, undefined], ['session_start', 'new', b, undefined], ['resources_discover', 'startup', b, undefined]]);
  const back = await next(async ctx => { await ctx.switchSession(file); });
  assert.deepEqual(back, [['session_before_switch', 'resume', b, file], ['session_shutdown', 'resume', b, file], ['session_start', 'resume', a, undefined], ['resources_discover', 'startup', a, undefined]]);
  const first = (await entriesOf(tree.root)).find(entry => entry.type === 'message' && entry.message.role === 'user')?.id ?? '';
  const forked = await next(async ctx => { await ctx.fork(first); });
  assert.deepEqual(forked, [['session_before_fork', 'before', a, undefined], ['session_shutdown', 'fork', a, undefined], ['session_start', 'fork', tree.root.id, undefined], ['resources_discover', 'startup', tree.root.id, undefined]]);
  assert.equal(tree.root.view.state.editor?.text, 'one');
  await f.say('other');
  assert.deepEqual(await f.texts(tree.root), ['other']);
  host.log.length = 0;
  const { id, file: last } = tree.root;
  await tree.close('reload');
  await f.start({ type: 'session', file: String(last) }, { KOA_RELOAD: '1' });
  assert.deepEqual(host.log, [['session_shutdown', 'reload', id, undefined], ['session_start', 'reload', id, undefined], ['resources_discover', 'reload', id, undefined]]);
});

test('withSession works in the new session, and the old context cannot change it', async t => {
  const f = await hosted(t), { tree, calls } = f, { id, file } = tree.root, thrown: string[] = [];
  await f.say('one');
  let given = '';
  await f.run(tree.root, async (old, pi) => {
    pi.appendEntry('mark', 'old');
    await old.newSession({ withSession: async ctx => {
      given = ctx.sessionManager.getSessionId();
      await ctx.sendUserMessage('from the plugin');
      ctx.ui.setEditorText('new text');
    } });
    pi.appendEntry('mark', 'late');
    old.ui.setEditorText('late text');
    for (const act of [() => old.newSession(), () => old.fork('1'), () => old.switchSession(String(file)), () => old.reload(), async () => old.shutdown()]) await act().catch(error => { thrown.push(String(error)); });
  });
  assert.equal(given, tree.root.id);
  assert.notEqual(given, id);
  await eventually(() => f.requests.at(-1)?.includes('from the plugin') && !open(tree.root).working, 'the answer');
  assert.deepEqual([await f.texts(tree.root), tree.root.view.state.editor?.text], [['from the plugin'], 'new text']);
  assert.equal(thrown.length, 5);
  for (const text of thrown) assert.match(text, /of a session that closed\. After newSession\(\)/);
  assert.deepEqual([tree.root.id, calls], [given, []]);
  assert.equal(f.said.filter(line => line.includes('after its session closed')).length, 2);
  await tree.switchSession(String(file));
  assert.deepEqual(await f.texts(tree.root), ['one', 'mark "old"']);
});

test('a cancel after a plugin that throws keeps a running job, and a throw alone cancels nothing', async t => {
  const f = await hosted(t, { 'bad.ts': `export default pi => { for (const type of ['session_before_switch', 'session_before_fork']) pi.on(type, () => { throw new Error('odd plugin'); }); };` }), { tree, host } = f, { id } = tree.root;
  await f.say('job');
  await eventually(() => existsSync(join(f.dir, 'ready')), 'the job');
  host.before = () => ({ cancel: true });
  const first = (await entriesOf(tree.root)).find(entry => entry.type === 'message' && entry.message.role === 'user')?.id ?? '';
  assert.deepEqual(await tree.newSession(), { cancelled: true });
  await f.run(tree.root, async ctx => { assert.deepEqual(await ctx.fork(first), { cancelled: true }); });
  assert.equal(tree.root.id, id);
  assert.equal(f.said.filter(line => line.includes('odd plugin')).length, 2);
  await writeFile(join(f.dir, 'gate'), 'go');
  await eventually(() => existsSync(join(f.dir, 'done')), 'the end of the job');
  await eventually(() => f.requests.at(-1)?.includes('wait') && !open(tree.root).working, 'the notice');
  host.before = () => undefined;
  assert.deepEqual(await tree.newSession(), { cancelled: false });
  assert.notEqual(tree.root.id, id);
});

test('a plugin of a subagent cannot replace a session, and its reload moves the tree', async t => {
  const f = await hosted(t), { tree } = f, { id, file } = tree.root;
  await open(tree.root).submit(prompt('go'));
  await eventually(() => children(tree).some(kid => open(kid).working), 'the subagent');
  const [kid] = children(tree), thrown: string[] = [];
  assert.ok(kid);
  await f.run(kid, async ctx => {
    for (const act of [() => ctx.newSession(), () => ctx.fork('1'), () => ctx.switchSession(String(file))]) await act().catch(error => { thrown.push(String(error)); });
    await ctx.reload();
  });
  assert.deepEqual(thrown, ['new session', 'fork', 'resume'].map(what => `Error: ${what} is not available in a subagent`));
  assert.deepEqual([f.calls, tree.root.id, open(kid).working], [['reload'], id, true]);
});
