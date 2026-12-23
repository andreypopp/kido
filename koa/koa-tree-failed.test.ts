import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { agentFixture, hold, pollUntil, text } from './koa-agent-fixture.ts';
import { Agents, conversationOf } from './koa-agent.ts';
import { call, open } from './koa-tree-fixture.ts';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { contentText } from './text.ts';

// A tree whose subagent "kid" works, and whose session file cannot open while `broken` is true.
async function failing(t: TestContext, name = 'kid') {
  const s = await agentFixture(t), result = hold('the result'), state = { broken: false };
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
    s, state, result, row, notices, reports, texts,
    async breaks() {
      const kid = await s.spawn('kid', 'the task', result.step);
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

for (const [how, cause] of [['stop_agent', 'stopped'], ['a quit', 'koa restarted']] as const) test(`${how} ends a failed subagent for good`, async t => {
  const f = await failing(t), { s } = f, id = await f.breaks();
  if (how === 'stop_agent') {
    assert.match(text(await s.run(s.root, 'stop_agent', { agent: 'kid' })), /^stopped kid/);
    assert.deepEqual(s.root.children, []);
  }
  f.state.broken = false;
  await s.reopen(how === 'a quit' ? 'quit' : 'reload');
  assert.deepEqual([s.root.children.length, await f.row(id)], [0, { owes: true, ended: cause }]);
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
});
