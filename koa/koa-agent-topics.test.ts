import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { makeFixture, selfPane, startSession, createChannel, mountTopicView, stubAgent, entriesOf, gatedCommand, jobId, jobOf, pollUntil, savedSession, assistant } from './koa-agent-fixture.ts';
import { isRecord } from './text.ts';
import { MESSAGE, TOPIC, stepTopics, allTopics } from './koa-topics.ts';
import { deriveRecords, liveRecords } from './koa-status.ts';

async function mixedContext(s: Awaited<ReturnType<typeof startSession>>, message: unknown) {
  const topic = s.channel.host.self.view.workTopic('bbbbbbbb');
  stepTopics(s.channel.host.self.view.topics, { type: 'custom', id: '00000009', parentId: null, timestamp: new Date(100).toISOString(), customType: MESSAGE, data: { type: 'user', topic, at: 100, index: 0 } });
  assert.ok(isRecord(message));
  const incoming = { ...message, role: 'custom', timestamp: 101 };
  const user = { role: 'user', content: 'Start B', timestamp: 100 };
  await s.emit('agent_start');
  const [result] = await s.emit('context', { messages: [user, incoming] }, { sessionManager: { getBranch: () => [] } });
  assert.ok(isRecord(result)); assert.ok(Array.isArray(result.messages));
  assert.equal(result.messages.length, 4);
  assert.deepEqual(result.messages[1], user);
  assert.deepEqual(result.messages[3], incoming);
  assert.match(result.messages[0].content, /^\[topic bbbbbbbb(?:\]|:)/);
  assert.match(result.messages[2].content, /^\[topic aaaaaaaa(?:\]|:)/);
  assert.equal(result.messages.filter(row => row.customType === 'koa.topic-label' && row.content.includes('aaaaaaaa')).length, 1);
}

const A = 'aaaaaaaa';

test('warm child lookups and discovery read only new branch entries', async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const id = '1'.repeat(32);
    const child = (topic: string) => ({ type: 'custom' as const, customType: 'koa.agent', data: { owner: 'self-session', role: 'subagent', name: 'kid', session: id, cwd: '/tmp', model: 'm', topic } });
    const s = await startSession(fx, { entries: [child(A)] });
    const { host } = s.channel, root = host.self, extension = host.extension; assert.ok(extension);
    const kid = stubAgent({ id, name: 'kid', parent: root, host, children: [], view: { state: { dialogs: [] }, root: { value: 'idle' } } });
    root.children.push(kid);
    Object.assign(root, { extension });
    assert.equal(extension.childTopic(id), A);
    Object.assign(s.registryReads, { branch: 0, entry: 0 });
    await extension.scope(1000);
    const [entry] = liveRecords(root).children;
    assert.equal(entry?.topic, A);
    assert.equal(deriveRecords(root, 10).records.find(row => row.title === 'kid')?.selectable, true);
    assert.equal(extension.childTopic(id), A);
    assert.deepEqual(s.registryReads, { branch: 0, entry: 0 });
    const B = 'bbbbbbbb';
    s.entries.push(child(B));
    assert.equal(extension.childTopic(id), B);
    assert.deepEqual(s.registryReads, { branch: 0, entry: 1 });
    s.entries.pop();
    assert.equal(extension.childTopic(id), A);
  } finally { await fx.restore(); }
});
for (const resume of ['message_agent', 'spawn_agent'] as const) test(`a child and its ${resume} resume keep topic A in every delivery and label its report once in a B run`, async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const channel = createChannel();
    let starts = 0;
    Object.assign(channel.host, { spawn: async (plan: { id: string }) => { starts++; return stubAgent({ id: plan.id, extension: { receive: async () => {} } }); }, find: () => undefined });
    const s = await startSession(fx, { channel });
    await s.tool('spawn_agent').execute('spawn', { topic: A, name: 'kid', task: 'work', model: 'acme/m' });
    const child = entriesOf(s, 'koa.agent').find(entry => entry.role === 'subagent');
    assert.ok(child); assert.equal(child.topic, A); assert.equal('turn' in child, false);
    savedSession(join(fx.dir, 'sessions', 'caller'), process.cwd(), String(child.session));
    if (resume === 'message_agent') await s.tool(resume).execute('resume', { to: 'kid', message: 'continue' });
    else await s.tool(resume).execute('resume', { resume_from: String(child.session), name: 'kid', task: 'continue' });
    assert.equal(starts, 2);
    const extension = channel.host.extension; assert.ok(extension);
    extension.receiveReport({ name: 'kid', session: String(child.session) }, 'done', false);
    const report = channel.deliveries.at(-1)?.delivery;
    assert.ok(report?.type === 'custom');
    await mixedContext(s, report.message);
    await extension.receive({ kind: 'notice', agent: { name: 'kid', session: String(child.session) }, text: 'kid stopped' });
    await extension.receive({ kind: 'system', child: String(child.session), text: 'stopped child' });
    assert.deepEqual(channel.deliveries.slice(-3).map(({ delivery }) => delivery.type === 'custom' && isRecord(delivery.message.details) ? delivery.message.details.topic : undefined), [A, A, A]);
  } finally { await fx.restore(); }
});
for (const tool of ['spawn_agent', 'async_bash'] as const) test(`${tool} restores the archive without a topic notice`, async t => {
  const fx = makeFixture(); t.after(() => fx.restore());
  fx.setPanes([selfPane()]);
  const channel = createChannel();
  Object.assign(channel.host, { spawn: async (plan: { id: string }) => stubAgent({ id: plan.id, extension: { receive: async () => {} } }) });
  const s = await startSession(fx, { channel });
  const view = mountTopicView(channel.host.self, fx.dir, { small: undefined, warning(error) { throw error; }, namingDeadlineMs: 100 }, manager => {
    manager.appendCustomEntry(TOPIC, { topic: A, change: { type: 'made' } });
    manager.appendCustomEntry(TOPIC, { topic: A, change: { type: 'archive', archived: true } });
  });
  t.after(() => view.close());
  const taken = await s.tool('async_bash').execute('hold', { topic: 'Taken work', name: 'taken', command: gatedCommand(join(fx.dir, 'taken')) });
  assert.equal(!!taken.isError, false);
  const refused = await s.tool(tool).execute('refuse', tool === 'spawn_agent' ? { topic: A, name: 'taken', task: 'work', model: 'acme/m' }
    : { topic: A, name: 'taken', command: 'printf forbidden' });
  assert.match(JSON.stringify(refused), /taken/);
  assert.equal(allTopics(view.topics).find(topic => topic.id === A)?.archived, true, `${tool} leaves a refused topic archived`);
  const result = await s.tool(tool).execute('work', tool === 'spawn_agent' ? { topic: A, name: 'kid', task: 'work', model: 'acme/m' }
    : { topic: A, name: 'job', command: gatedCommand(join(fx.dir, 'release')) });
  assert.equal(!!result.isError, false);
  assert.equal(allTopics(view.topics).find(topic => topic.id === A)?.archived, false);
  assert.equal(view.feed.items().length, 0);
});
test('root work tools refuse missing topics before they start anything', async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    for (const [tool, args] of [['spawn_agent', { name: 'kid', task: 'work', model: 'acme/m' }], ['async_bash', { name: 'job', command: 'printf forbidden' }]] as const) {
      const result = await s.tool(tool).execute('missing', args);
      assert.match(JSON.stringify(result), /topic is required/);
    }
    assert.deepEqual(entriesOf(s, 'koa.agent'), []);
  } finally { await fx.restore(); }
});
test('a job records topic A for streams and labels its end notice once in a B run', async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const channel = createChannel(), s = await startSession(fx, { channel });
    const gate = join(fx.dir, 'release');
    const result = await s.tool('async_bash').execute('job', { topic: A, name: 'build', stream: true, command: gatedCommand(gate, 'before\n', 'after\n') });
    assert.equal(jobOf(jobId(result)).topic, A);
    writeFileSync(gate, '');
    await pollUntil(() => channel.deliveries.some(({ delivery }) => delivery.type === 'custom' && delivery.message.customType === 'ko-notice'), 5000, 'job notice');
    const inputs = channel.deliveries.filter(({ delivery }) => delivery.type === 'custom' && ['ko-stream', 'ko-notice'].includes(delivery.message.customType));
    const notice = inputs.find(({ delivery }) => delivery.type === 'custom' && delivery.message.customType === 'ko-notice')?.delivery;
    assert.ok(notice?.type === 'custom');
    await mixedContext(s, notice.message);
    assert.ok(inputs.some(({ delivery }) => delivery.type === 'custom' && delivery.message.customType === 'ko-stream'));
    assert.deepEqual(inputs.map(({ delivery }) => delivery.type === 'custom' && isRecord(delivery.message.details) ? delivery.message.details.topic : undefined), inputs.map(() => A));
  } finally { await fx.restore(); }
});

test('unknown ids and ambiguous names refuse root work without starting a child or job', async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const channel = createChannel(); let started = 0;
    Object.assign(channel.host, { spawn: async () => { started++; return stubAgent({ id: 'forbidden' }); } });
    const s = await startSession(fx, { channel });
    for (const topic of ['aaaaaaaa', 'bbbbbbbb']) {
      channel.host.self.view.workTopic(topic);
      stepTopics(channel.host.self.view.topics, { type: 'custom', id: '00000009', parentId: null, timestamp: new Date().toISOString(), customType: TOPIC, data: { topic, change: { type: 'name', name: 'Shared', by: 'model' } } });
    }
    for (const [topic, reason] of [['dddddddd', 'Unknown'], ['Shared', 'Ambiguous']]) for (const tool of ['spawn_agent', 'async_bash']) {
      const result = await s.tool(tool).execute('refuse', { topic, name: 'forbidden', task: 'work', model: 'acme/m', command: 'printf forbidden' });
      assert.match(JSON.stringify(result), new RegExp(reason));
    }
    assert.equal(started, 0);
    assert.deepEqual(entriesOf(s, 'koa.agent'), []);
    assert.deepEqual(channel.deliveries, []);
  } finally { await fx.restore(); }
});

test('delayed parent delivery changes report bookkeeping only when its sent callback runs', async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const reports: boolean[] = [];
    const channel = createChannel();
    Object.assign(channel.host.self, { parent: stubAgent({ id: 'parent', children: [], extension: { childTopic: () => undefined, markWork() {}, childState: () => ({ reported: false }), receiveReport: (_child: unknown, _text: string, interim: boolean) => { reports.push(interim); } } }), name: 'worker' });
    const s = await startSession(fx, { channel, name: 'worker' });
    await s.emit('agent_start');
    await s.emit('message_start', { message: { role: 'user', content: 'task' } });
    const send = channel.host.deliver, held: (() => void)[] = [];
    channel.host.deliver = (delivery, sent) => { held.push(() => send(delivery, sent)); };
    const extension = channel.host.extension; assert.ok(extension);
    await extension.receive({ kind: 'message', agent: { name: 'parent', session: 'parent' }, relation: 'parent', text: 'next' });
    assert.deepEqual(held.length, 1);
    assert.deepEqual(s.messages, []);
    await s.emit('turn_end', { message: assistant('stop', 'answer'), toolResults: [] });
    assert.deepEqual(reports, []);
    const deliver = held[0]; assert.ok(deliver); deliver();
    await s.emit('turn_end', { message: assistant('stop', 'answer'), toolResults: [] });
    assert.deepEqual(reports, [true]);
  } finally { await fx.restore(); }
});
