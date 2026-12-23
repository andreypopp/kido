import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { RootStart } from './koa-agents.ts';
import { bridgeOf } from './koa-session-fixture.ts';
import { call, children, entriesOf, eventually, open, prompt, treeFixture } from './koa-tree-fixture.ts';

async function hosted(t: TestContext) {
  const started: string[] = [], held: { opening?: Promise<void> } = {};
  const f = await treeFixture(t, { answer: ({ text }) => text === 'go' ? call('spawn_agent', { topic: 'Work', name: 'kid', task: 'the task' }) : text.includes('the task') ? new Promise<string>(() => {}) : 'done' });
  const { openSession, openStore } = f.kit;
  f.kit.openSession = plan => openSession({ ...plan, plugins: { ...plan.plugins, bridge: bridgeOf({ start: async reason => { started.push(`${plan.store.facts().id},${reason}`); } }) } });
  f.kit.openStore = async (...args) => { await held.opening; return openStore(...args); };
  const { tree } = await f.start({ type: 'new' });
  const works = async () => {
    await open(tree.root).submit(prompt('go'));
    await eventually(() => children(tree).some(kid => open(kid).working), 'the subagent');
    return children(tree)[0];
  };
  return { ...f, started, held, tree, works, life: () => tree.root.view.life.type };
}

test('a switch shows its phase and closes nothing before the other session is open', async t => {
  const f = await hosted(t), { tree } = f, kid = await f.works(), { id } = tree.root, answer = Promise.withResolvers<void>();
  f.held.opening = answer.promise;
  const switched = tree.newSession();
  await eventually(() => f.life() === 'switching', 'the phase');
  assert.deepEqual([tree.root.id, kid && open(kid).working], [id, true]);
  answer.resolve();
  assert.deepEqual(await switched, { cancelled: false });
  assert.deepEqual([tree.root.id === id, f.life(), children(tree).length], [false, 'ready', 0]);
});

test('a new session stays in the directory of the session that was resumed', async t => {
  const f = await hosted(t), { tree } = f, other = join(f.dir, 'other');
  await mkdir(other);
  const { tree: before } = await f.start({ type: 'new' }, {}, other), { file } = before.root;
  assert.ok(file);
  await before.close('quit');
  await tree.switchSession(file);
  await tree.newSession();
  assert.equal(tree.root.cwd, other);
});

test('the bridge gets startup at each start of koa, reload after a reload, and resume and new only for a change in the running koa', async t => {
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
  await tree.newSession();
  assert.deepEqual(seen(), [`${tree.root.id},new`]);
  await tree.switchSession(file);
  assert.deepEqual(seen(), [`${id},resume`]);
  assert.ok((await entriesOf(tree.root)).length);
});

test('a switch to the open session does nothing', async t => {
  const f = await hosted(t), { tree, started } = f, { file = '' } = tree.root, kid = await f.works(), before = tree.root.session;
  started.length = 0;
  assert.deepEqual([await tree.switchSession(file), started, tree.root.session === before, kid?.stopping], [{ cancelled: true }, [], true, false]);
});
