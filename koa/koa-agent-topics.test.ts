import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hook, ToolTask } from '@earendil-works/pi-durable';
import type { Context } from '@earendil-works/pi-ai';
import { agentFixture, at, failing, get, hold, pollUntil, text, type AgentFixture } from './koa-agent-fixture.ts';
import { deriveRecords, liveRecords } from './koa-status.ts';
import { allTopics, MESSAGE, postMessage, storedLine, TOPIC } from './koa-topics.ts';
import { call, open } from './koa-tree-fixture.ts';
import { parseTopicId, parseTopicName, type TopicId } from './records.ts';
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

const id = (text: string) => { const topic = parseTopicId(text); assert.ok(topic); return topic; };
const A = id('aaaaaaaa'), B = id('bbbbbbbb');
const count = (s: AgentFixture) => allTopics(s.root.view.topics).length;

const rename = (s: AgentFixture, topic: string, name: string) => s.root.session?.commit([{ type: TOPIC, data: { topic, change: { type: 'name', name, by: 'model' } } }]);

test('a work or post for "New topic" goes to the topic of this run that had the name, and not to one of an earlier run', async t => {
  const s = await agentFixture(t), held = hold(call('post_message', { topic: 'New topic', message: 'Posted' }, 'post'));
  for (const topic of [A, B]) await s.root.view.ensureTopic(topic);
  await s.say(s.root, 'before', { topic: B });
  await s.idle(s.root);
  s.on('the question', held.step, call('async_bash', { topic: 'new topic', name: 'job', command: 'true' }), call('spawn_agent', { topic: 'New topic', name: 'kid', task: 'work' }));
  await s.say(s.root, 'the question', { topic: A });
  await held.entered;
  await rename(s, A, 'Named');
  held.open();
  await pollUntil(() => s.tree.all().length === 2, 5000, 'the subagent');
  assert.equal(postMessage(s.root.view.topics, 'post')?.topic, A);
  assert.deepEqual((await s.data(s.root, 'koa.job')).map(({ topic }) => topic), [A]);
  assert.equal(s.root.extension?.childTopic(s.agent('kid').id), A);
  assert.equal(count(s), 2);
});

test('"New topic (spoken)" from the line of a spoken message counts only in its run, and a topic with that name comes first', async t => {
  const s = await agentFixture(t);
  const ask = async (text: string, topic: TopicId, target: string) => {
    s.on(text, call('post_message', { topic: target, message: 'Posted' }, text));
    await s.root.view.ensureTopic(topic);
    await open(s.root).submit({ type: 'user', id: text, mode: 'prompt', text, images: [], spoken: true, topic, line: storedLine(s.root.view.topics, topic, { spoken: true }) });
    await s.idle(s.root);
    return postMessage(s.root.view.topics, text)?.topic;
  };
  assert.deepEqual([await ask('first', B, 'New topic (spoken)'), await ask('second', A, 'New topic (spoken)')], [B, A]);
  await rename(s, B, 'New topic (spoken)');
  assert.equal(await ask('third', A, 'New topic (spoken)'), B);
});

test('"New topic" is an error with the ids when two chats of the run had the name, and an id still works', async t => {
  const s = await agentFixture(t), first = hold(call('list_topics', {})), posts = (topic: string, id: string) => call('post_message', { topic, message: 'Posted' }, id);
  for (const topic of [A, B]) await s.root.view.ensureTopic(topic);
  s.on('the question', first.step);
  s.on('the second', posts('New topic', 'guess'), call('async_bash', { topic: 'New topic', name: 'job', command: 'true' }, 'job'), call('spawn_agent', { topic: 'New topic', name: 'kid', task: 'work' }, 'kid'), posts(B, 'post'));
  await s.say(s.root, 'the question', { topic: A });
  await first.entered;
  await s.say(s.root, 'the second', { mode: 'steer', topic: B });
  await rename(s, A, 'Named');
  first.open();
  await s.idle(s.root);
  const results = (await s.entries(s.root)).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' ? [[entry.message.toolCallId, contentText(entry.message.content, '')] as const] : []);
  for (const wanted of ['guess', 'job', 'kid']) assert.match(new Map(results).get(wanted) ?? '', new RegExp(`Ambiguous topic: New topic.*\\ntopic ${A}: Named\\ntopic ${B}: New topic`));
  assert.deepEqual([postMessage(s.root.view.topics, 'guess'), postMessage(s.root.view.topics, 'post')?.topic, count(s), s.root.host.jobs.jobs.size, s.tree.all().length], [undefined, B, 2, 0, 1]);
});

test('an old name reaches its topic after a rename, an archive and a merge, and a topic that has the name now comes first', async t => {
  const s = await agentFixture(t), topic = await s.root.view.workTopic('Old'), into = await s.root.view.workTopic('Into');
  let serial = 0;
  const post = async (name: string) => {
    const id = `post-${++serial}`;
    s.on(id, call('post_message', { topic: name, message: 'Posted' }, id));
    await s.say(s.root, id, { topic });
    await s.idle(s.root);
    return postMessage(s.root.view.topics, id)?.topic;
  };
  assert.equal(await post('Old'), topic);
  await rename(s, topic, 'New');
  assert.deepEqual([await post('Old'), await post('New')], [topic, topic]);
  await s.root.view.archiveTopic(topic, true);
  assert.equal(await post('Old'), topic);
  assert.equal(archived(s, topic), false);
  await s.root.view.mergeTopic(topic, into);
  assert.deepEqual([await post('Old'), await post('New')], [into, into]);
  const taken = await s.root.view.workTopic('Other');
  await rename(s, taken, 'Old');
  assert.equal(await post('Old'), taken);
});

for (const state of ['reload', 'lost', 'compaction'] as const) test(`a sent and a queued prompt keep the line of their submit over a rename and a ${state}`, async t => {
  const s = await agentFixture(t, { settings: { compaction: { enabled: true, keepRecentTokens: 200 } } }), topic = await s.root.view.workTopic('Old'), held = hold('ok');
  await s.say(s.root, 'x'.repeat(4000), { topic });
  await s.idle(s.root);
  s.on('the first', held.step);
  await s.say(s.root, 'the first', { topic });
  await held.entered;
  await s.say(s.root, 'the queued', { mode: 'followUp', topic });
  await rename(s, topic, 'New');
  held.open();
  if (state !== 'compaction') { s.on('the first', 'ok'); await s.reopen(state); }
  await s.idle(s.root);
  if (state === 'compaction') await s.root.session?.compact();
  let seen: Context | undefined;
  s.on('the last', ({ context }) => { seen = context; return 'ok'; });
  await s.say(s.root, 'the last', { topic });
  await s.idle(s.root);
  const lines = seen?.messages.filter(({ role }) => role === 'user').map(({ content }) => contentText(content, '')) ?? [];
  assert.deepEqual(['the first', 'the queued', 'the last'].map(text => lines[lines.indexOf(text) - 1]), [`[topic ${topic}: Old]`, `[topic ${topic}: Old]`, `[topic ${topic}: New]`]);
});

test('a topic that a message gets later keeps its line over a rename, a move, a compaction and a fork', async t => {
  const s = await agentFixture(t, { settings: { compaction: { enabled: true, keepRecentTokens: 200 } } }), topic = await s.root.view.workTopic('Old');
  await s.say(s.root, 'the summarized ' + 'x'.repeat(4000), { topic });
  await s.idle(s.root);
  await s.root.extension?.receive({ kind: 'user', text: 'the late' }, 'late');
  await s.idle(s.root);
  const input = (await s.entries(s.root)).findLast(row => row.type === 'message' && row.message.role === 'user');
  assert.ok(input);
  await s.root.view.post('reply', 'Late work', 'Posted', [Number(input.id)]);
  const [{ line, entry, at: time, topic: placed }] = await s.data(s.root, 'koa.message');
  assert.equal(line, `[topic ${String(placed)}: Late work]`);
  await rename(s, String(placed), 'New');
  await s.root.session?.commit([{ type: MESSAGE, data: { type: 'entry', entry: Number(entry), topic, at: Number(time), line: 'a later line' } }]);
  const lines = async (text: string) => {
    let seen: Context | undefined;
    s.on(text, ({ context }) => { seen = context; return 'ok'; });
    await s.say(s.root, text, { topic });
    await s.idle(s.root);
    return seen?.messages.filter(({ role }) => role === 'user').map(({ content }) => contentText(content, '')) ?? [];
  };
  await s.root.session?.compact();
  const compacted = await lines('after the compaction');
  assert.equal(compacted.some(text => text.startsWith('the summarized')), false);
  assert.equal(compacted[compacted.indexOf('the late') - 1], line);
  await s.open({ type: 'fork', file: String(s.root.file), id: 'fork-session' });
  const forked = await lines('after the fork');
  assert.equal(forked[forked.indexOf('the late') - 1], line);
});

test('a post for "New topic" makes a topic when no line of the turn had that name', async t => {
  const s = await agentFixture(t);
  await s.root.view.ensureTopic(A);
  await s.say(s.root, 'before', { topic: A });
  await s.idle(s.root);
  const topic = await s.root.view.workTopic('Alpha');
  s.on('the question', call('post_message', { topic: 'New topic', message: 'Posted' }, 'post'));
  await s.say(s.root, 'the question', { topic });
  await s.idle(s.root);
  assert.ok(![A, topic, undefined].includes(postMessage(s.root.view.topics, 'post')?.topic));
  assert.equal(count(s), 3);
});

test('identical steers keep distinct references across steps and only the answered one changes its line', async t => {
  const s = await agentFixture(t, { settings: { steeringMode: 'all' } }), held = hold(call('list_topics', {}));
  const requests: string[][] = [], record = (context: Context) => {
    const lines = context.messages.filter(message => message.role === 'user').map(message => contentText(message.content));
    requests.push(lines);
    return lines.flatMap(line => /^\[unfiled input (\d+)\]$/.exec(line)?.[1] ?? []).map(Number);
  };
  s.on('Begin', held.step);
  s.on('identical', call('post_message', { topic: 'Other', message: 'Unrelated' }),
    ({ context }) => call('post_message', { topic: 'Rejected', message: 'Not sent', input_refs: [record(context)[1], 999999] }),
    ({ context }) => call('post_message', { topic: 'Second', message: 'Second answer', input_refs: [record(context)[1]] }),
    ({ context }) => call('post_message', { topic: 'First', message: 'First answer', input_refs: record(context) }),
    ({ context }) => { record(context); return ''; });
  await s.say(s.root, 'Begin');
  await held.entered;
  for (const id of ['one', 'two']) await s.root.extension?.receive({ kind: 'steer', text: 'identical', agent: { name: 'Reporter' }, relation: 'sibling' }, id);
  held.open();
  await s.idle(s.root);
  const inputs = (await s.entries(s.root)).filter(entry => entry.type === 'custom_message' && entry.customType === 'ko-steer');
  assert.equal(inputs.length, 2);
  const [first, second] = inputs.map(entry => `[unfiled input ${entry.id}]`);
  const lines = requests.map(request => request.flatMap((line, at) => line.endsWith('identical') ? [request[at - 1]] : []));
  const topic = (name: string) => `[topic ${allTopics(s.root.view.topics).find(row => row.name === name)?.id}: ${name}]`;
  assert.deepEqual(lines, [[first, second], [first, second], [first, topic('Second')], [topic('First'), topic('Second')]]);
  assert.equal(count(s), 3);
});

const notices = (s: AgentFixture) => s.custom(s.root, 'koa.topic-notice');

test('manual archive wakes the root once for a settled child and leaves it in place', async t => {
  const s = await agentFixture(t), kid = await s.spawn('kid', 'finish', 'finished'), { view } = s.root;
  await pollUntil(async () => (await reports(s)).length === 1);
  await s.idle(s.root);
  const topic = s.root.extension?.childTopic(kid.id);
  assert.ok(topic);
  let requests = 0, lines: string[] = [];
  s.on('The user archived', ({ context }) => {
    requests++;
    lines = context.messages.flatMap(message => message.role === 'user' ? [contentText(message.content, '')] : []);
    return 'ok';
  });
  const archive = () => view.archiveTopic(topic, true, true);
  assert.deepEqual(await Promise.all([archive(), archive()]), [{ type: 'changed' }, { type: 'unchanged' }]);
  await pollUntil(() => requests === 1);
  await s.idle(s.root);
  const [notice] = await notices(s);
  assert.deepEqual(notice.details, { topic });
  assert.ok(notice.text.startsWith(`[topic ${topic}: work] The user archived`));
  assert.ok(notice.text.includes(`subagent kid (${kid.id})`));
  assert.match(notice.text, /list_topics.*Do not post.*later reports or notices.*restores.*only if work must continue/);
  assert.equal(lines.at(-1), notice.text);
  assert.doesNotMatch(lines.at(-2) ?? '', /^\[(topic|unfiled input) /);
  const entries = (await s.entries(s.root)).flatMap(entry => entry.type === 'custom_message' && entry.customType === 'koa.topic-notice' ? [entry.display] : []);
  assert.deepEqual(entries, [false]);
  assert.deepEqual([archived(s, topic), s.agent('kid').id, view.unreadCounts().size, await reminded(s), await s.data(s.root, MESSAGE)], [true, kid.id, 0, 0, []]);
  await view.archiveTopic(topic, false);
  await pollUntil(async () => (await notices(s)).length === 2);
  assert.deepEqual([requests, open(s.root).working], [1, false]);
  await archive();
  await pollUntil(() => requests === 2);
  await s.idle(s.root);
  assert.equal((await notices(s)).length, 3);
});

test('a failed cleanup admission leaves the manual archive uncommitted', async t => {
  const s = await agentFixture(t), kid = await s.spawn('kid', 'finish'), { session, view } = s.root;
  await pollUntil(async () => (await reports(s)).length === 1);
  await s.idle(s.root);
  const topic = s.root.extension?.childTopic(kid.id);
  assert.ok(topic && session);
  const { storage } = session.store, commit = storage.commit.bind(storage);
  let includesEdit = false;
  storage.commit = (batches, ...args) => {
    const admission = batches.find(batch => batch.some(write => write.type === 'submission' && write.value.type === 'input'));
    if (!admission) return commit(batches, ...args);
    includesEdit = admission.some(write => write.type === 'entry' && write.value.kind === TOPIC);
    return Promise.reject(Error('cannot store cleanup'));
  };
  await assert.rejects(view.archiveTopic(topic, true, true), /cannot store cleanup/);
  assert.deepEqual([includesEdit, archived(s, topic)], [true, false]);
});

test('manual archive steers a busy root for a service without aborting or retrying cleanup', async t => {
  const s = await agentFixture(t), { view } = s.root, topic = await view.workTopic('Serve'), end = s.gate('end');
  await s.run(s.root, 'async_bash', { name: 'serve', topic, command: end.wait, service: true });
  const busy = hold(call('list_topics', {}, 'still-working')), cleanup = hold('unused');
  s.on('busy', busy.step);
  s.on('The user archived', cleanup.step);
  await s.say(s.root, 'busy', { topic });
  await busy.entered;
  await view.archiveTopic(topic, true);
  await view.archiveTopic(topic, true);
  await pollUntil(() => open(s.root).queued.length === 1);
  assert.deepEqual(open(s.root).queued.map(({ mode, topic, line, unfiled, sendId }) => [mode, topic, line, unfiled, sendId]), [['steer', undefined, undefined, undefined, undefined]]);
  busy.open();
  await cleanup.entered;
  assert.ok((await s.entries(s.root)).some(entry => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolCallId === 'still-working' && !entry.message.isError));
  assert.match((await notices(s))[0].text, /service serve/);
  assert.equal(liveRecords(s.root).children.length, 1);
  await open(s.root).abort();
  await s.idle(s.root);
  await end.open();
  await pollUntil(async () => (await s.custom(s.root, 'ko-notice')).some(({ text }) => text.includes('serve')));
  await s.idle(s.root);
  assert.deepEqual([archived(s, topic), (await notices(s)).length, await reminded(s)], [true, 1, 0]);
});

test('manual archive resolves nested work through a merge and skips stale, ended and unrelated work', async t => {
  const s = await agentFixture(t), { view } = s.root, kid = await s.spawn('kid', 'start'), end = s.gate('end');
  const source = s.root.extension?.childTopic(kid.id), target = await view.workTopic('Target'), other = await view.workTopic('Other');
  assert.ok(source);
  await s.run(kid, 'spawn_agent', { name: 'nested', task: 'finish' });
  await s.run(kid, 'async_bash', { name: 'build', command: end.wait });
  await s.run(s.root, 'async_bash', { name: 'unrelated', topic: other, command: end.wait });
  await s.run(s.root, 'async_bash', { name: 'ended', topic: source, command: 'true' });
  await pollUntil(async () => (await s.custom(s.root, 'ko-notice')).some(({ text }) => text.includes('"ended"')));
  await s.idle(s.root);
  await view.mergeTopic(source, target);
  assert.deepEqual(await view.archiveTopic(source, true, true), { type: 'unchanged' });
  assert.equal(archived(s, target), false);
  await view.archiveTopic(source, true);
  await pollUntil(async () => (await notices(s)).length >= 2);
  await s.idle(s.root);
  const cleanup = (await notices(s)).filter(({ text }) => text.includes('The user archived'));
  assert.equal(cleanup.length, 1);
  assert.ok(cleanup[0].text.startsWith(`[topic ${target}: Target]`));
  for (const work of ['job build', 'subagent nested']) assert.ok(cleanup[0].text.includes(work));
  assert.ok(cleanup[0].text.includes(`of kid (${kid.id})`));
  assert.doesNotMatch(cleanup[0].text, /unrelated|job ended/);
});

test('only the root can edit existing topics; the tools do not notify, list hidden topics or restore', async t => {
  const s = await agentFixture(t), kid = await s.spawn('kid', 'finish'), { view } = s.root;
  await pollUntil(async () => (await reports(s)).length === 1);
  await s.idle(s.root);
  const names = ['archive_topic', 'rename_topic', 'restore_topic'];
  for (const agent of [s.root, kid]) assert.deepEqual(names.filter(name => open(agent).tools.includes(name)), agent === kid ? [] : names.slice(0, 2));
  const [row] = view.topicsState().topics, topic = row.id;
  const before = (await s.data(s.root, TOPIC)).length;
  const archive = (topic: string) => s.run(s.root, 'archive_topic', { topic });
  const name = (topic: string, name: string) => s.run(s.root, 'rename_topic', { topic, name });
  assert.ok(text(await archive('WORK')).includes(topic));
  assert.ok(text(await name(topic, '  Better   name  ')).includes('Better name'));
  assert.ok(text(await archive(topic)).includes(topic));
  assert.ok(text(await name('Better name', 'Better name')).includes(topic));
  for (const bad of ['', 'a\nb']) assert.match(text(await name(topic, bad)), /valid topic name/);
  assert.match(text(await archive('work')), /Unknown/);
  assert.match(text(await name('Missing', 'Fresh')), /Unknown/);
  assert.match(text(await archive('dddddddd')), /Unknown/);
  await s.idle(s.root);
  assert.deepEqual(view.topicsState().topics, [{ ...row, name: 'Better name', archived: true }]);
  assert.deepEqual((await s.data(s.root, TOPIC)).slice(before).map(edit => edit.change), [{ type: 'archive', archived: true }, { type: 'name', name: 'Better name', by: 'model' }]);
  assert.deepEqual([count(s), await notices(s), view.unreadCounts().size, await reminded(s)], [1, [], 0, 0]);
  const other = await view.workTopic('Other');
  assert.ok(text(await name(other, 'deadbeef')).includes(other));
  assert.ok(text(await archive('deadbeef')).includes(other));
  assert.ok(text(await name(other, 'Better name')).includes(other));
  assert.deepEqual(view.topicsState().topics.map(({ id }) => id), [topic]);
  assert.deepEqual([archived(s, other), await notices(s)], [true, []]);
  assert.match(text(await archive('Better name')), /Ambiguous/);
  await s.run(s.root, 'spawn_agent', { topic: other, name: 'second', task: 'finish' });
  assert.match(text(await archive('Better name')), /Ambiguous/);
  await view.mergeTopic(topic, other);
  await name(other, topic);
  assert.match(text(await archive(topic)), /Unknown/);
  assert.match(text(await name(topic, 'Wrong')), /Unknown/);
  assert.deepEqual(view.topicsState().topics.map(({ name, archived }) => [name, archived]), [[topic, false]]);
});

test('archive suppresses only archived chat reminders; rename and rejected edits still need a post', async t => {
  const s = await agentFixture(t), { view } = s.root, a = await view.workTopic('Alpha'), b = await view.workTopic('Beta');
  const ask = async (question: string, action: ReturnType<typeof call>) => {
    s.on(question, action);
    await s.say(s.root, question, { topic: a });
    await s.idle(s.root);
    return reminded(s);
  };
  assert.equal(await ask('rename this', call('rename_topic', { topic: a, name: 'New' })), 1);
  assert.equal(await ask('invalid archive', call('archive_topic', { topic: 'Unknown' })), 2);
  assert.equal(await ask('archive this', call('archive_topic', { topic: a })), 2);
  assert.equal(archived(s, a), true);
  const held = hold(call('list_topics', {}));
  s.on('live question', held.step);
  s.on('archive again', call('archive_topic', { topic: a }));
  await s.say(s.root, 'live question', { topic: b });
  await held.entered;
  await s.say(s.root, 'archive again', { mode: 'steer', topic: a });
  held.open();
  await s.idle(s.root);
  const reminders = await s.custom(s.root, 'koa.post-reminder');
  assert.equal(reminders.length, 3);
  assert.ok(reminders.at(-1)?.text.includes(b));
  assert.deepEqual([archived(s, a), archived(s, b), await notices(s)], [true, false, []]);
});

for (const action of ['archive', 'rename', 'unchanged'] as const) test(`a replayed ${action} after a lost host keeps the user's later topic edit`, async t => {
  const committed = Promise.withResolvers<string>();
  let attempts = 0;
  const s = await agentFixture(t, { plugins: () => [{ name: 'cut', hooks: [hook(ToolTask, {
    async afterTool(call, result, _api, { abortSignal }) {
      if (call.id !== 'edit' || ++attempts > 1) return;
      assert.ok(abortSignal);
      committed.resolve(contentText(result.output ?? []));
      await new Promise<void>(resolve => abortSignal.addEventListener('abort', () => resolve(), { once: true }));
    },
  })] }] }), { view } = s.root, topic = await view.workTopic('Alpha');
  await s.say(s.root, '/seed', { topic });
  await s.idle(s.root);
  if (action === 'unchanged') await s.run(s.root, 'archive_topic', { topic });
  s.on('edit now', action === 'rename' ? call('rename_topic', { topic: 'Alpha', name: 'Beta' }, 'edit') : call('archive_topic', { topic: 'Alpha' }, 'edit'));
  await s.say(s.root, 'edit now');
  const result = await committed.promise;
  assert.ok(result.includes(topic));
  if (action !== 'rename') assert.deepEqual(await view.archiveTopic(topic, false), { type: 'changed' });
  const name = parseTopicName('User choice');
  assert.ok(name);
  await view.nameTopic(topic, name);
  const before = await s.data(s.root, TOPIC);
  await s.reopen('lost');
  const results = async () => (await s.entries(s.root)).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolCallId === 'edit' ? [text(entry.message)] : []);
  await pollUntil(async () => (await results()).length > 0);
  assert.deepEqual([attempts, await results()], [2, [result]]);
  assert.deepEqual(await s.data(s.root, TOPIC), before);
  assert.deepEqual(s.root.view.topicsState().topics.map(({ name, archived }) => [name, archived]), [['User choice', false]]);
});

test('a move after the run gives a notice, but no row, no unread post and no run', async t => {
  const s = await agentFixture(t), { view } = s.root;
  for (const topic of [A, B]) await view.ensureTopic(topic);
  let requests = 0;
  s.on('the question', () => { requests++; return call('post_message', { topic: A, message: 'Posted' }); });
  await s.say(s.root, 'the question', { topic: A });
  await s.idle(s.root);
  const seen = () => [view.feed.items().filter(({ kind }) => kind !== 'retopic').length, view.unreadCounts(), requests, s.root.session?.working], before = seen(), seq = view.feed.items().findIndex(({ kind }) => kind === 'user');
  assert.deepEqual(await view.moveMessage(view.feed.epoch, seq, B), { type: 'changed' });
  await pollUntil(async () => (await s.custom(s.root, 'koa.topic-notice')).length === 1, 5000, 'the notice');
  assert.deepEqual(seen(), before);
  assert.deepEqual(await view.moveMessage(view.feed.epoch, seq, B), { type: 'unchanged' });
  await view.mergeTopic(A, B);
  assert.deepEqual(await view.moveMessage(view.feed.epoch, seq, A), { type: 'unchanged' });
  await pollUntil(async () => (await s.custom(s.root, 'koa.topic-notice')).length === 2, 5000, 'the notice of the merge');
  assert.match((await s.custom(s.root, 'koa.topic-notice'))[1].text, /The user merged/);
});
