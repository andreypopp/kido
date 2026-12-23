import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Agent, RootStart } from './koa-agents.ts';
import { loadPlugins } from './koa-extensions.ts';
import { call, children, entriesOf, eventually, open, prompt, treeFixture } from './koa-tree-fixture.ts';
import { contentText } from './text.ts';

const plugin = `export default pi => {
  const { koaHost: host } = globalThis;
  pi.on('session_before_switch', event => host.before(event));
  pi.on('session_before_fork', event => host.before(event));
  pi.on('session_start', ({ reason }, ctx) => { host.started.push([ctx.sessionManager.getSessionId(), reason].join()); });
  pi.registerCommand('act', { description: '', handler: (args, ctx) => host.act(ctx, args) });
};\n`;
type Result = { cancelled: boolean };
type Next = { sessionManager: { getSessionId(): string } };
type Commands = Next & {
  newSession(options?: { withSession(ctx: Commands): Promise<void> }): Promise<Result>; switchSession(file: string, options?: { withSession(ctx: Commands): Promise<void> }): Promise<Result>;
  fork(id: string, options?: { position: 'before' | 'at' }): Promise<Result>; reload(): Promise<void>; shutdown(): void;
};
type Before = { type: string; reason?: string; targetSessionFile?: string; entryId?: string; position?: string };

// Real plugins in a real tree: `host.before` answers the two questions, and run() gives a command of an agent the context of a plugin.
async function hosted(t: TestContext) {
  const asked: Before[] = [], calls: string[] = [], requests: string[] = [], started: string[] = [];
  const host = { started, before: (event: Before): unknown => { asked.push(event); return undefined; }, act: async (_ctx: Commands): Promise<void> => {} };
  Object.assign(globalThis, { koaHost: host });
  const f = await treeFixture(t, {
    options: { shutdown: () => { calls.push('shutdown'); }, reload: async () => { calls.push('reload'); } },
    answer: ({ text, context }) => {
      requests.push(JSON.stringify(context.messages.filter(({ role }) => role !== 'system')));
      return text === 'go' ? call('spawn_agent', { topic: 'Work', name: 'kid', task: 'the task' }) : text.includes('the task') ? new Promise<string>(() => {}) : 'done';
    },
  }), faux = f.kit.loadPlugins;
  f.kit.loadPlugins = async plan => {
    const loaded = await loadPlugins({ ...plan, cwd: f.dir, trusted: true }), { models } = await faux(plan);
    return { ...loaded, models, bind: own => Object.assign(loaded.bind(own), { models }) };
  };
  await mkdir(join(f.dir, '.pi/extensions'), { recursive: true });
  await writeFile(join(f.dir, '.pi/extensions/host.ts'), plugin);
  const { tree } = await f.start({ type: 'new' });
  const run = async <T,>(agent: Agent, act: (ctx: Commands) => Promise<T>): Promise<T> => {
    let result: { value: T } | undefined;
    host.act = async ctx => { result = { value: await act(ctx) }; };
    const command = agent.commands.find(({ name }) => name === 'act');
    assert.ok(command);
    await command.run('', agent.view.hooks.ui);
    assert.ok(result, f.said.join('\n'));
    return result.value;
  };
  const works = async () => {
    await open(tree.root).submit(prompt('go'));
    await eventually(() => children(tree).some(kid => open(kid).working), 'the subagent');
    return children(tree)[0];
  };
  return { ...f, calls, requests, asked, started, host, tree, run, works, life: () => tree.root.view.life.type };
}

test('a plugin that cancels leaves the session and its subagents as they are', async t => {
  const f = await hosted(t), { tree } = f, kid = await f.works(), { id, file } = tree.root, other = (await f.start({ type: 'new' })).tree;
  const target = String(other.root.file);
  await other.close('quit');
  f.asked.length = 0;
  f.host.before = event => { f.asked.push(event); return { cancel: true }; };
  const first = (await entriesOf(tree.root)).find(entry => entry.type === 'message' && entry.message.role === 'user')?.id ?? '';
  assert.deepEqual([await tree.newSession(), await tree.switchSession(target), await f.run(tree.root, ctx => ctx.newSession()), await f.run(tree.root, ctx => ctx.fork(first))], Array.from({ length: 4 }, () => ({ cancelled: true })));
  assert.deepEqual(f.asked.map(({ type, reason, targetSessionFile, entryId, position }) => [type, reason ?? entryId, targetSessionFile ?? position]), [
    ['session_before_switch', 'new', undefined], ['session_before_switch', 'resume', target], ['session_before_switch', 'new', undefined], ['session_before_fork', first, 'before'],
  ]);
  assert.deepEqual([tree.root.id, tree.root.file, f.life(), children(tree), kid && open(kid).working], [id, file, 'ready', [kid], true]);
});

test('a switch that a plugin holds shows its phase and closes nothing before the answer', async t => {
  const f = await hosted(t), { tree } = f, kid = await f.works(), { id } = tree.root, answer = Promise.withResolvers<void>();
  f.host.before = () => answer.promise;
  const switched = tree.newSession();
  await eventually(() => f.life() === 'switching', 'the phase');
  assert.deepEqual([tree.root.id, kid && open(kid).working], [id, true]);
  answer.resolve();
  assert.deepEqual(await switched, { cancelled: false });
  assert.deepEqual([tree.root.id === id, f.life(), children(tree).length], [false, 'ready', 0]);
});

test('a plugin makes a session, works in it, makes one more from there, and an error there keeps it', async t => {
  const f = await hosted(t), { tree } = f, { id, file } = tree.root, seen: string[] = [];
  assert.deepEqual(await f.run(tree.root, ctx => ctx.newSession({ withSession: async next => {
    seen.push(next.sessionManager.getSessionId());
    await next.newSession({ withSession: async last => { seen.push(last.sessionManager.getSessionId()); throw Error('odd plugin'); } });
  } })), { cancelled: false });
  assert.deepEqual([seen.length, seen[1], new Set([id, ...seen]).size], [2, tree.root.id, 3]);
  assert.deepEqual([f.life(), f.said.filter(line => line.includes('odd plugin')).length], ['ready', 1]);
  assert.deepEqual(await f.run(tree.root, ctx => ctx.switchSession(String(file))), { cancelled: false });
  assert.equal(tree.root.id, id);
});

for (const position of ['before', 'at'] as const) test(`a plugin forks ${position} a prompt`, async t => {
  const f = await hosted(t), { tree } = f, { id } = tree.root;
  const say = async (text: string) => {
    await open(tree.root).submit(prompt(text));
    await eventually(() => f.requests.at(-1)?.includes(text) && !open(tree.root).working && !open(tree.root).queued.length, text);
  };
  for (const text of ['say one', 'say two', 'say three']) await say(text);
  const two = (await entriesOf(tree.root)).find(entry => entry.type === 'message' && entry.message.role === 'user' && contentText(entry.message.content) === 'say two');
  assert.ok(two);
  await assert.rejects(f.run(tree.root, ctx => ctx.fork('99999')));
  assert.deepEqual([tree.root.id, f.life()], [id, 'ready']);
  assert.deepEqual(await f.run(tree.root, ctx => ctx.fork(two.id, { position })), { cancelled: false });
  assert.notEqual(tree.root.id, id);
  assert.equal(tree.root.view.state.editor?.text, position === 'before' ? 'say two' : undefined);
  await say('and now');
  assert.deepEqual(['say one', 'say two', 'say three'].map(text => f.requests.at(-1)?.includes(text)), [true, position === 'at', false]);
});

test('a subagent cannot change its session, and shutdown ends it with no report; the root ends koa', async t => {
  const f = await hosted(t), { tree } = f, kid = await f.works();
  assert.ok(kid);
  await assert.rejects(f.run(kid, ctx => ctx.newSession()));
  await f.run(kid, async ctx => { ctx.shutdown(); });
  await eventually(() => !children(tree).length, 'the end of the subagent');
  assert.deepEqual([(await entriesOf(tree.root)).filter(entry => entry.type === 'custom' && entry.customType === 'koa.report').length, f.said.filter(line => line.includes('not available in a subagent')).length, f.calls], [0, 1, []]);
  await f.run(tree.root, ctx => ctx.reload());
  await f.run(tree.root, async ctx => { ctx.shutdown(); });
  await eventually(() => f.calls.length === 2, 'the end of koa');
  assert.deepEqual(f.calls, ['reload', 'shutdown']);
});

test('a new session and a fork stay in the directory of the session that was resumed', async t => {
  const f = await hosted(t), { tree } = f, other = join(f.dir, 'other');
  await mkdir(other);
  const { tree: before } = await f.start({ type: 'new' }, {}, other), { file } = before.root;
  assert.ok(file);
  await open(before.root).submit(prompt('say one'));
  await eventually(() => f.requests.at(-1)?.includes('say one') && !open(before.root).working, 'the answer');
  await before.close('quit');
  await tree.switchSession(file);
  const one = (await entriesOf(tree.root)).find(entry => entry.type === 'message' && entry.message.role === 'user');
  assert.ok(one);
  assert.deepEqual(await f.run(tree.root, ctx => ctx.fork(one.id, { position: 'at' })), { cancelled: false });
  assert.equal(tree.root.cwd, other);
  await tree.newSession();
  assert.equal(tree.root.cwd, other);
});

test('plugins get startup at each start of koa, reload after a reload, and resume, new and fork only for a change in the running koa', async t => {
  const f = await hosted(t), { started } = f, seen = () => started.splice(0), { id, file = '' } = f.tree.root;
  assert.deepEqual(seen(), [`${id},startup`]);
  const kid = await f.works();
  assert.deepEqual(seen(), [`${kid.id},startup`]);
  const again = async (selection: RootStart, reason: string, env?: NodeJS.ProcessEnv) => {
    const { tree } = await f.start(selection, env);
    assert.deepEqual(new Set(seen()), new Set(tree.all().map(agent => `${agent.id},${reason}`)));
    return tree;
  };
  await f.tree.close('lost');
  await (await again({ type: 'session', file }, 'startup')).close('reload');
  await (await again({ type: 'session', file }, 'reload', { KOA_RELOAD: 'reload' })).close('quit');
  for (const selection of [{ type: 'continue' }, { type: 'new', id }, { type: 'fork', file }] as const) await (await again(selection, 'startup')).close('quit');
  const tree = await again({ type: 'session', file }, 'startup');
  await f.run(tree.root, ctx => ctx.newSession());
  assert.deepEqual(seen(), [`${tree.root.id},new`]);
  await f.run(tree.root, ctx => ctx.switchSession(file));
  assert.deepEqual(seen(), [`${id},resume`]);
  const [entry] = await entriesOf(tree.root);
  await f.run(tree.root, ctx => ctx.fork(entry.id, { position: 'at' }));
  assert.deepEqual(seen(), [`${tree.root.id},fork`]);
});

test('a plugin that switches to the open session opens it again, and the list of the page does nothing', async t => {
  const f = await hosted(t), { tree, started } = f, { id, file = '' } = tree.root, seen: string[] = [];
  const kid = await f.works(), before = tree.root.session;
  await eventually(() => !open(tree.root).working, 'the end of the turn');
  assert.deepEqual([await tree.switchSession(file), f.asked, tree.root.session === before, kid.stopping], [{ cancelled: true }, [], true, false]);
  started.length = 0;
  assert.deepEqual(await f.run(tree.root, ctx => ctx.switchSession(file, { withSession: async next => { seen.push(next.sessionManager.getSessionId()); } })), { cancelled: false });
  assert.deepEqual([f.asked.map(({ reason, targetSessionFile }) => [reason, targetSessionFile]), started, seen], [[['resume', file]], [`${id},resume`], [id]]);
  assert.deepEqual([tree.root.id, tree.root.file, f.life(), tree.root.session === before, kid.stopping], [id, file, 'ready', false, true]);
  await open(tree.root).submit(prompt('after'));
  await eventually(() => f.requests.at(-1)?.includes('after'), 'the request');
  assert.ok(f.requests.at(-1)?.includes('the task'));
});
