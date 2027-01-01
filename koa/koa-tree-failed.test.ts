import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { agentFixture, hold, pollUntil, text, type Step } from './koa-agent-fixture.ts';
import { Agents } from './koa-agent.ts';
import { conversationOf } from './koa-store.ts';
import { liveRecords } from './koa-status.ts';
import { call, open } from './koa-tree-fixture.ts';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { contentText } from './text.ts';

const below = 'Commands of its own subagents can still run.';

// A tree whose subagent "kid" works, and whose session file cannot open while `broken` is true.
async function failing(t: TestContext, name = 'kid') {
  const s = await agentFixture(t), result = hold('the result'), state = { broken: false }, steps: Step[] = [];
  const { openStore } = s.kit;
  let file: string | undefined;
  s.kit.openStore = async (path, create) => {
    if (state.broken && path === file) throw Error('the disk is away');
    return openStore(path, create);
  };
  const row = async (id: string) => {
    const session = open(s.root), doc = await session.harness.snapshot(Agents, (await conversationOf(session)).id, BACKGROUND_CONTEXT);
    const found = doc?.children[id];
    return found && { owes: found.owes, ended: found.ended };
  };
  const notices = async () => (await s.custom(s.root, 'ko-notice')).filter(({ text }) => text.includes('could not start again')).length;
  const reports = async () => (await s.data(s.root, 'koa.report')).map(({ text }) => text);
  const texts = async (wanted: string) => (await s.entries(s.agent(name))).filter(entry => (entry.type === 'message' && entry.message.role === 'user' || entry.type === 'custom_message') && contentText(entry.type === 'message' && entry.message.role === 'user' ? entry.message.content : entry.type === 'custom_message' ? entry.content : '').includes(wanted)).length;
  return {
    s, state, steps, result, row, notices, reports, texts,
    // The notices that the user gets from now on.
    shown() {
      const { hooks } = s.root.view, { notify } = hooks, lines: string[] = [];
      hooks.notify = (message, level) => { lines.push(message); notify(message, level); };
      return lines;
    },
    async breaks() {
      const kid = await s.spawn('kid', 'the task', ...steps, result.step);
      await result.entered;
      file = kid.file;
      state.broken = true;
      await s.reopen();
      await pollUntil(async () => await notices() === 1, 5000, 'the notice');
      await s.idle(s.root);
      return kid.id;
    },
  };
}

test('a subagent that cannot open after a reload stays as failed with its work, each start tries it, and Start again continues it', async t => {
  const f = await failing(t), { s } = f, id = await f.breaks(), life = () => s.agent('kid').view.life;
  assert.deepEqual([life().type, s.agent('kid').id, await f.row(id), s.tree.resolveView(id)?.agent.name], ['failed', id, { owes: true, ended: undefined }, 'kid']);
  const [row] = (await s.root.extension?.scope(0))?.rows ?? [];
  assert.deepEqual([row?.name, row?.state, row?.status], ['kid', 'running', 'error']);
  assert.deepEqual((await s.custom(s.root, 'ko-notice')).map(({ text }) => text), [`subagent @kid could not start again: the disk is away\n${below}\nmessage it to try again, or stop_agent to end it`]);
  await s.reopen();
  await pollUntil(async () => await f.notices() === 2, 5000, 'the notice of the second start');
  assert.equal(life().type, 'failed');
  await s.tree.retry(s.agent('kid'));
  await pollUntil(async () => await f.notices() === 3, 5000, 'the notice of the retry');
  f.state.broken = false;
  await s.tree.retry(s.agent('kid'));
  assert.deepEqual([life().type, s.agent('kid').id], ['ready', id]);
  f.result.open();
  await pollUntil(async () => (await f.reports()).length === 1, 5000, 'the report');
  assert.deepEqual([await f.reports(), await f.row(id), await f.texts('the task')], [['the result'], { owes: false, ended: undefined }, 1]);
});

test('a message to a failed subagent starts it or gives the error, and arrives once', async t => {
  const f = await failing(t), { s } = f;
  const id = await f.breaks();
  s.tree.openInbox();
  const feed = (message: string) => { s.fx.feed({ id: message, kind: 'message', text: message, data: { to: id }, from: { type: 'pane', pane: 'pane_2', session: 'boss-session', name: 'boss' }, relation: 'sibling' }); };
  assert.equal(text(await s.run(s.root, 'message_agent', { to: 'kid', message: 'lost words' })), 'could not message kid: the disk is away');
  feed('from-ko-refused');
  await pollUntil(() => s.fx.acks().length === 1);
  f.state.broken = false;
  assert.match(text(await s.run(s.root, 'message_agent', { to: 'kid', message: 'found words', mode: 'steer' })), /^delivered to kid/);
  feed('from-ko-accepted');
  await pollUntil(() => s.fx.acks().length === 2);
  f.result.open();
  await pollUntil(async () => (await f.row(id))?.owes === false, 5000, 'the report');
  await s.idle(s.agent('kid'));
  assert.deepEqual(s.fx.acks().map(({ type }) => type), ['refuse', 'ack']);
  assert.deepEqual([await f.texts('lost words'), await f.texts('found words'), await f.texts('from-ko-refused'), await f.texts('from-ko-accepted')], [0, 1, 0, 1]);
});

test('resume_from meets a failed subagent and gives it the task', async t => {
  const f = await failing(t), { s } = f, id = await f.breaks(), again = () => s.run(s.root, 'spawn_agent', { name: 'kid', resume_from: id, task: 'one more task' });
  s.on('one more task', 'more');
  assert.equal(text(await again()), 'could not spawn agent: the disk is away');
  assert.deepEqual([s.agent('kid').view.life.type, await f.row(id)], ['failed', { owes: true, ended: undefined }]);
  f.state.broken = false;
  assert.match(text(await again()), /^spawned kid/);
  f.result.open();
  await pollUntil(async () => (await f.reports()).includes('more'), 5000, 'the report');
  assert.deepEqual([s.agent('kid').id, await f.texts('one more task'), await f.row(id)], [id, 1, { owes: false, ended: undefined }]);
});

for (const [how, cause] of [['stop_agent', 'stopped'], ['a quit', 'koa restarted'], ['/new', 'stopped']] as const) test(`${how} ends a failed subagent and its job for good`, async t => {
  const f = await failing(t), { s } = f, ready = join(s.dir, 'ready'), end = join(s.dir, 'end');
  f.steps.push(call('async_bash', { name: 'server', command: `trap 'echo stopped > ${end}; exit 1' TERM; : > ${ready}; mkfifo ${end}.gate; cat ${end}.gate` }));
  const id = await f.breaks();
  await pollUntil(() => existsSync(ready), 5000, 'the job');
  assert.equal(existsSync(end), false);
  const shown = f.shown();
  if (how === 'stop_agent') {
    assert.equal(text(await s.run(s.root, 'stop_agent', { agent: 'kid' })), `stopped kid; it had not reported on its last work\n${below}`);
    assert.deepEqual(s.root.children, []);
  }
  const file = String(s.root.file);
  if (how === 'a quit') await s.tree.close('quit');
  if (how === '/new') await s.tree.newSession();
  await pollUntil(() => existsSync(end), 5000, 'the end of the job');
  if (how !== 'a quit') assert.deepEqual(shown, [...(how === '/new' ? ['new session'] : []), `@kid is stopped. ${below}`]);
  f.state.broken = false;
  if (how === '/new') await s.open({ type: 'session', file }); else await s.reopen(how === 'a quit' ? 'quit' : 'reload');
  assert.deepEqual([s.root.children.length, await f.row(id)], [0, { owes: true, ended: cause }]);
});

test('a switch to a session that a lost koa left, with a subagent that cannot open, says it below the line of the session', async t => {
  const f = await failing(t), { s } = f;
  await f.breaks();
  const file = String(s.root.file);
  await s.tree.close('lost');
  await s.open({ type: 'new' });
  const shown = f.shown();
  await s.tree.switchSession(file);
  assert.deepEqual([shown[0]?.startsWith('session: '), shown.slice(1)], [true, [`subagent @kid could not start again: the disk is away\n${below}`]]);
});

test('the notice of a stop by the user says that work below a failed subagent can still run', async t => {
  const f = await failing(t), { s } = f;
  await f.breaks();
  const shown = f.shown();
  s.tree.openInbox();
  s.fx.feed({ id: 'close-kid', kind: 'close', text: String(liveRecords(s.root).children[0]?.record.id), from: { type: 'user', person: { login: 'ana', owner: true } } });
  const texts = async () => (await s.custom(s.root, 'ko-notice')).map(({ text }) => text).filter(text => text.startsWith('the user stopped'));
  await pollUntil(async () => (await texts()).length === 1, 5000, 'the notice');
  assert.deepEqual([await texts(), shown], [[`the user stopped subagent @kid\n${below}`], [`@kid is stopped. ${below}`]]);
});

test('a subagent does not wait for the report of its failed subagent, and reports again when it comes', async t => {
  const s = await agentFixture(t), result = hold('the part'), { openStore } = s.kit;
  let broken = false, file: string | undefined;
  s.kit.openStore = async (path, create) => { if (broken && path === file) throw Error('the disk is away'); return openStore(path, create); };
  s.on('do a part', result.step);
  s.on('could not start again', 'without the part');
  s.on('notice from sub', 'with the part');
  await s.spawn('kid', 'the task', call('spawn_agent', { name: 'sub', task: 'do a part' }), 'waiting');
  await result.entered;
  await s.idle(s.agent('kid'));
  file = s.agent('sub').file;
  broken = true;
  await s.reopen();
  const reports = async () => (await s.data(s.root, 'koa.report')).map(({ text }) => text);
  await pollUntil(async () => (await reports()).includes('without the part'), 5000, 'the report without the part');
  broken = false;
  await s.tree.retry(s.agent('sub'));
  result.open();
  await pollUntil(async () => (await reports()).includes('with the part'), 5000, 'the report with the part');
  assert.equal((await reports()).filter(report => report === 'with the part').length, 1);
  assert.deepEqual((await s.custom(s.agent('kid'), 'ko-notice')).filter(({ text }) => text.includes('could not start again')).map(({ text }) => text.includes(below)), [false]);
  await s.idle(s.agent('kid'));
  broken = true;
  await s.reopen();
  assert.equal(s.agent('sub').view.life.type, 'failed');
  assert.equal(text(await s.run(s.agent('kid'), 'stop_agent', { agent: 'sub' })), 'stopped sub; it had reported');
});
