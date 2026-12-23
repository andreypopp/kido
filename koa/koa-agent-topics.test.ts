import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from '@earendil-works/pi-ai';
import { agentFixture, at, failing, get, hold, pollUntil, text, type AgentFixture } from './koa-agent-fixture.ts';
import { deriveRecords, liveRecords } from './koa-status.ts';
import { allTopics } from './koa-topics.ts';
import { call } from './koa-tree-fixture.ts';
import { parseTopicName } from './records.ts';
import { contentText } from './text.ts';

const reports = async (s: AgentFixture) => (await s.custom(s.root, 'ko-notice')).filter(({ details }) => get(details, 'inbound', 'form') === 'report');
const archived = (s: AgentFixture, topic: string) => allTopics(s.root.view.topics).find(row => row.id === topic)?.archived;

// Runs a turn in topic B. Gives the label line before each message of the context that contains one of the texts.
async function labels(s: AgentFixture, topic: string, ...texts: string[]): Promise<(string | undefined)[]> {
  let seen: Context | undefined;
  s.on('Start B', ({ context }) => { seen = context; return call('post_message', { topic, message: 'Posted' }); });
  await s.say(s.root, 'Start B', { topic });
  await s.idle(s.root);
  assert.ok(seen);
  const lines = seen.messages.filter(({ role }) => role === 'user').map(({ content }) => contentText(content, ''));
  return texts.map(wanted => {
    const index = lines.findIndex(line => line.includes(wanted));
    assert.ok(index > 0, `no message with ${wanted}`);
    assert.equal(/^\[topic /.test(at(lines, index - 1)) && index > 1 && /^\[topic /.test(at(lines, index - 2)), false, 'one label for one message');
    return lines[index - 1];
  });
}

for (const resume of ['message_agent', 'spawn_agent'] as const) test(`a child and its ${resume} resume keep topic A in every delivery and label its report once in a B run`, async t => {
  const s = await agentFixture(t), A = await s.root.view.workTopic('Alpha'), B = await s.root.view.workTopic('Beta');
  s.on('the first work', 'first report');
  s.on('more work', 'second report');
  await s.run(s.root, 'spawn_agent', { topic: A, name: 'kid', task: 'the first work' });
  const { id } = s.agent('kid');
  assert.equal(s.root.extension?.childTopic(id), A);
  assert.equal(liveRecords(s.root).children[0]?.topic, A);
  assert.equal(deriveRecords(s.root, 10).records.find(row => row.title === 'kid')?.selectable, true);
  await pollUntil(async () => (await reports(s)).length === 1);
  await s.run(s.root, 'stop_agent', { agent: 'kid' });
  if (resume === 'message_agent') await s.run(s.root, resume, { to: 'kid', message: 'more work' });
  else await s.run(s.root, resume, { resume_from: id, name: 'kid', task: 'more work' });
  assert.equal(s.agent('kid').id, id);
  await pollUntil(async () => (await reports(s)).length === 2);
  await s.root.extension?.receive({ kind: 'notice', agent: { name: 'kid', session: id }, text: 'kid stopped' }, 'm1');
  await s.root.extension?.receive({ kind: 'system', child: id, text: 'stopped child' }, 'm2');
  await s.idle(s.root);
  assert.deepEqual((await s.custom(s.root, 'ko-notice')).map(({ details }) => get(details, 'topic')), [A, A, A, A]);
  assert.deepEqual((await s.data(s.root, 'koa.agent')).map(({ topic }) => topic), [A, A]);
  assert.deepEqual(await labels(s, B, 'first report', 'second report', 'kid stopped', 'stopped child', 'Start B'), [...Array.from({ length: 4 }, () => `[topic ${A}: Alpha]`), `[topic ${B}: Beta]`]);
});

for (const tool of ['spawn_agent', 'async_bash'] as const) test(`${tool} restores the archive without a topic notice`, async t => {
  const s = await agentFixture(t), A = await s.root.view.workTopic('Alpha'), end = s.gate('end');
  const work = (name: string) => s.run(s.root, tool, tool === 'spawn_agent' ? { topic: A, name, task: 'work' } : { topic: A, name, command: end.wait });
  assert.match(text(await s.run(s.root, 'async_bash', { topic: 'Taken work', name: 'taken', command: end.wait })), /^started job/);
  await s.root.view.archiveTopic(A, true);
  const notices = async () => (await s.custom(s.root, 'koa.topic-notice')).length;
  await pollUntil(async () => await notices() === 1, 2000, 'the notice of the archive');
  assert.match(text(await work('taken')), /taken/);
  assert.equal(archived(s, A), true, 'a refused start leaves the topic archived');
  assert.match(text(await work('fresh')), /^(?:spawned|started)/);
  assert.deepEqual([archived(s, A), await notices()], [false, 1]);
});

test('root work tools refuse missing topics before they start anything', async t => {
  const s = await agentFixture(t);
  assert.match(text(await s.run(s.root, 'spawn_agent', { name: 'kid', task: 'work' })), /topic is required/);
  assert.match(text(await s.run(s.root, 'async_bash', { name: 'job', command: 'printf forbidden' })), /topic/);
  assert.deepEqual([s.tree.all().length, s.root.host.jobs.jobs.size], [1, 0]);
});

test('unknown ids and ambiguous names refuse root work without starting a child or job', async t => {
  const s = await agentFixture(t);
  const shared = parseTopicName('Shared');
  assert.ok(shared);
  for (const name of ['One', 'Two']) await s.root.view.nameTopic(await s.root.view.workTopic(name), shared);
  for (const [topic, reason] of [['dddddddd', /Unknown/], ['Shared', /Ambiguous/]] as const) for (const tool of ['spawn_agent', 'async_bash']) {
    assert.match(text(await s.run(s.root, tool, { topic, name: 'forbidden', ...(tool === 'spawn_agent' ? { task: 'work' } : { command: 'printf forbidden' }) })), reason);
  }
  assert.deepEqual([s.tree.all().length, s.root.host.jobs.jobs.size, await s.data(s.root, 'koa.agent')], [1, 0, []]);
});

test('a job records topic A for streams and labels its end notice once in a B run', async t => {
  const s = await agentFixture(t), A = await s.root.view.workTopic('Alpha'), B = await s.root.view.workTopic('Beta'), end = s.gate('end');
  await s.run(s.root, 'async_bash', { topic: A, name: 'build', stream: true, command: `echo before; ${end.wait}` });
  assert.deepEqual([...s.root.host.jobs.jobs.values()].map(({ topic }) => topic), [A]);
  await pollUntil(async () => (await s.custom(s.root, 'ko-stream')).length === 1);
  await end.open('after\n');
  await pollUntil(async () => (await s.custom(s.root, 'ko-notice')).length === 1);
  const sent = [...await s.custom(s.root, 'ko-stream'), ...await s.custom(s.root, 'ko-notice')];
  assert.deepEqual(sent.map(({ details }) => get(details, 'topic')), sent.map(() => A));
  assert.deepEqual(await labels(s, B, 'job "build" (', 'Start B'), [`[topic ${A}: Alpha]`, `[topic ${B}: Beta]`]);
});

const reminded = async (s: AgentFixture) => (await s.custom(s.root, 'koa.post-reminder')).length;

for (const [name, posts, count] of [['no post', false, 1], ['a post', true, 0]] as const) test(`a user message that a run answers with ${name} gets ${count} reminders`, async t => {
  const s = await agentFixture(t), topic = await s.root.view.workTopic('Alpha');
  if (posts) s.on('a question', call('post_message', { topic, message: 'The answer' }));
  await s.say(s.root, 'a question', { topic });
  await s.idle(s.root);
  assert.equal(await reminded(s), count);
});

test('a user message after a post in the same run needs a new post', async t => {
  const s = await agentFixture(t), topic = await s.root.view.workTopic('Alpha'), held = hold(call('list_topics', {}));
  s.on('the first question', call('post_message', { topic, message: 'The first answer' }), held.step);
  await s.say(s.root, 'the first question', { topic });
  await held.entered;
  await s.say(s.root, 'the second question', { mode: 'steer', topic });
  held.open();
  await s.idle(s.root);
  assert.equal(await reminded(s), 1);
});

test('an abort, an error and a run with no user message get no reminder', async t => {
  const s = await agentFixture(t), topic = await s.root.view.workTopic('Alpha'), held = hold('never said');
  s.on('abort this', held.step);
  await s.say(s.root, 'abort this', { topic });
  await held.entered;
  await s.root.session?.abort();
  await s.idle(s.root);
  s.on('fail this', failing('model down'));
  await s.say(s.root, 'fail this', { topic });
  await s.idle(s.root);
  await s.root.extension?.receive({ kind: 'system', text: 'for your information' }, 'm1');
  await s.idle(s.root);
  assert.equal(await reminded(s), 0);
});

test('a run that a lost koa continues gets exactly one reminder', async t => {
  const s = await agentFixture(t), topic = await s.root.view.workTopic('Alpha'), held = hold('never said');
  s.on('a question', held.step);
  await s.say(s.root, 'a question', { topic });
  await held.entered;
  s.on('a question', 'plain text');
  await s.reopen('lost');
  await pollUntil(async () => await reminded(s) > 0, 5000, 'the reminder');
  await s.idle(s.root);
  await s.reopen('lost');
  await s.idle(s.root);
  assert.equal(await reminded(s), 1);
});
