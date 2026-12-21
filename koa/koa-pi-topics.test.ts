import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadSdk } from './koa-sdk.ts';
import { sessionEntryToContextMessages, type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { transcript } from './koa-transcript.ts';
import { foldTopics, topicSnapshot, BASH, MESSAGE, TOPIC } from './koa-topics.ts';
import { parseTopicId } from './records.ts';
import { captureFeed } from './koa-feed-fixture.ts';
import type { RowFeedRecord } from './koa-records.ts';
import { stateIdle } from './testdata/scenario-parts.ts';
import type { Reply } from './koa-fake-provider.ts';
import { startProvider, writeAgentDir } from './koa-fake-provider.ts';
import { pollUntil } from './koa-agent-fixture.ts';
import { contentText } from './text.ts';

async function fixture(t: { after(hook: () => unknown): void }, replies: Reply[], extension?: ExtensionFactory, tools?: string[]) {
  const dir = await mkdtemp('/tmp/koa-pi-topics-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const provider = await startProvider(replies);
  t.after(() => provider.close());
  await writeAgentDir(dir, provider.baseUrl, { compaction: { enabled: false, keepRecentTokens: 1 } });
  const { pi } = await loadSdk(fileURLToPath(new URL('./node_modules/@earendil-works/pi-coding-agent', import.meta.url)));
  const manager = pi.SessionManager.inMemory(dir);
  const settingsManager = pi.SettingsManager.create(dir, dir);
  const resourceLoader = new pi.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true, extensionFactories: extension ? [extension] : [] });
  await resourceLoader.reload();
  const { session } = await pi.createAgentSession({ cwd: dir, agentDir: dir, ...(tools ? { tools } : { noTools: 'all' }), sessionManager: manager, settingsManager, resourceLoader });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: 'rpc' });
  return { session, manager, provider, dir };
}

test('unit3 real pi cross-topic steer and follow-up reach the model in their existing modes', { timeout: 15000 }, async t => {
  const { session, provider } = await fixture(t, [{ gate: 'A', text: 'A reply' }, { text: 'B reply' }, { text: 'A follow reply' }]);
  const running = session.prompt('[topic aaaaaaaa] A working');
  await pollUntil(() => provider.requests.length === 1, 5000, 'A request');
  try {
    await session.prompt('[topic bbbbbbbb] B steer', { streamingBehavior: 'steer' });
    await session.prompt('[topic aaaaaaaa] A follow', { streamingBehavior: 'followUp' });
    assert.deepEqual(session.getSteeringMessages(), ['[topic bbbbbbbb] B steer']);
    assert.deepEqual(session.getFollowUpMessages(), ['[topic aaaaaaaa] A follow']);
  } finally { provider.release('A'); }
  await running;
  assert.deepEqual(session.messages.flatMap(message => message.role === 'user' ? [contentText(message.content)] : []), ['[topic aaaaaaaa] A working', '[topic bbbbbbbb] B steer', '[topic aaaaaaaa] A follow']);
  assert.ok(provider.requests.some(request => JSON.stringify(request.body.messages).includes('B steer')));
  assert.ok(provider.requests.some(request => JSON.stringify(request.body.messages).includes('A follow')));
  assert.deepEqual(provider.violations, []);
});
test('real pi supplies partial tool arguments in updates and clears them on abort', { timeout: 15000 }, async t => {
  const { session, manager } = await fixture(t, [{ tools: [{ name: 'post_message', args: { topic: 'Work', message: 'A message that is still streaming' }, pieces: 12 }] }]);
  const updates: object[] = [];
  let aborted: Promise<void> | undefined;
  session.subscribe(event => {
    if (event.type !== 'message_update' || event.message.role !== 'assistant') return;
    const call = event.message.content.find(block => block.type === 'toolCall');
    if (call?.type !== 'toolCall') return;
    updates.push(structuredClone(call.arguments));
    if (!aborted && typeof call.arguments.message === 'string' && call.arguments.message.length > 0) aborted = session.abort();
  });
  await session.prompt('post something');
  await aborted;
  assert.ok(updates.some(args => 'topic' in args && args.topic === 'Work' && !('message' in args)));
  const partial = updates.find(args => 'message' in args && typeof args.message === 'string' && args.message.length > 0);
  assert.ok(partial);
  const entry = manager.getBranch().findLast(entry => entry.type === 'message' && entry.message.role === 'assistant');
  assert.ok(entry?.type === 'message' && entry.message.role === 'assistant');
  assert.equal(entry.message.stopReason, 'aborted');
  const call = entry.message.content.find(block => block.type === 'toolCall');
  assert.ok(call?.type === 'toolCall');
  // pi clears a tool call's partial arguments when it stores an aborted message.
  assert.deepEqual(call.arguments, {});
});

test('real pi abort inside a tool stores a terminal step, so the next delivery starts a turn', { timeout: 15000 }, async t => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  let entered = false;
  const { session, manager, dir } = await fixture(t, [{ tools: [{ name: 'gated', args: {} }] }, { text: 'reply to delivery' }], pi => {
    pi.registerTool({ name: 'gated', label: 'gated', description: 'Wait for abort', parameters: Type.Object({}),
      execute: async (_id, _params, signal) => {
        assert.ok(signal);
        entered = true;
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return { content: [{ type: 'text', text: 'tool observed abort' }], details: {} };
      },
    });
  }, ['gated']);
  for (const topic of [A, B]) manager.appendCustomEntry(TOPIC, { topic, change: { type: 'made' } });
  manager.appendCustomEntry(BASH, { topic: B });
  const running = session.prompt('run a tool');
  await pollUntil(() => entered, 5000, 'tool execution');
  await session.abort(); await running;
  const saved = manager.getBranch().flatMap(entry => entry.type === 'message' ? [entry.message] : []);
  assert.deepEqual(saved.map(message => message.role === 'assistant' ? [message.role, message.stopReason] : message.role), ['system', 'user', ['assistant', 'toolUse'], 'toolResult', ['assistant', 'aborted']]);
  const input = saved.find(message => message.role === 'user'); assert.ok(input);
  manager.appendCustomEntry(MESSAGE, { type: 'user', topic: A, at: input.timestamp, index: 0 });
  await session.sendCustomMessage({ customType: 'koa.notice', content: 'report', display: true,
    details: { agent: { name: 'probe', session: 's1' }, body: 'probe done', inbound: { form: 'report', relation: 'child' }, topic: B } }, { triggerTurn: true });
  const branch = manager.getBranch(), topics = foldTopics(branch);
  const view = transcript({ dir, sessionEntryToContextMessages, flushMs: 1, topics: () => topics }); t.after(() => view.close());
  view.rebuild(branch);
  view.state({ ...stateIdle(dir), ...topicSnapshot(topics) });
  const feed = captureFeed<RowFeedRecord>({ open: view.openRows }, JSON.parse); t.after(feed.close);
  const reset = feed.drain().find(record => record.type === 'reset');
  const list = reset?.lists.find(list => list.scope.type === 'topic' && list.scope.topic === B);
  assert.ok(reset && list);
  const refs = list.rows.flatMap(row => row.kind === 'run' ? row.parts.flatMap(part => part.type === 'ref' ? [part.ref] : []) : []);
  assert.ok(refs.length);
  const report = view.items().find(item => item.kind === 'agent' && item.text.text === 'probe done');
  assert.ok(report?.kind === 'agent' && report.starts);
  const filing = view.filing([1, report.seq]);
  assert.ok(filing);
  assert.notEqual(filing.segments.get(1), filing.segments.get(report.seq), 'the aborted tool belongs to the preceding turn');
  const details = view.iterateRuns(reset.epoch, refs);
  assert.equal(details.type, 'details');
  const shown = [...list.rows.flatMap(row => row.kind === 'run' ? row.parts.flatMap(part => part.type === 'step' ? [part.step] : []) : []), ...details.groups.flatMap(group => [...group.items])];
  assert.match(JSON.stringify(shown), /probe done/);
  assert.doesNotMatch(JSON.stringify(shown), /gated|tool observed abort/);
});

test('real pi hidden custom messages append without starting a turn, including compaction', { timeout: 15000 }, async t => {
  const { session, manager, provider } = await fixture(t, [{ gate: 'step', text: 'first reply' }, { text: 'after notice' }, { text: 'history two' }, { gate: 'summary', text: 'Summary' }, { text: 'Split-turn summary' }]);
  let runs = 0;
  session.subscribe(event => { if (event.type === 'agent_start') runs++; });
  const notice = (content: string) => session.sendCustomMessage({ customType: 'koa.topic-notice', content, display: false });
  const recorded = (text: string) => manager.getBranch().some(entry => entry.type === 'custom_message' && entry.content === text);
  await notice('idle notice');
  assert.equal(recorded('idle notice'), true);
  assert.equal(runs, 0); assert.equal(provider.requests.length, 0);
  const running = session.prompt('first');
  await pollUntil(() => provider.requests.length === 1, 5000, 'model step');
  await notice('running notice');
  assert.equal(recorded('running notice'), false);
  provider.release('step'); await running;
  const branch = manager.getBranch();
  assert.ok(branch.findIndex(entry => entry.type === 'custom_message' && entry.content === 'running notice') > branch.findIndex(entry => entry.type === 'message' && entry.message.role === 'assistant'));
  assert.equal(runs, 1);
  await session.prompt('history two');
  const compaction = session.compact();
  await pollUntil(() => provider.requests.length === 4, 5000, 'summary request');
  try {
    await notice('compaction notice');
    assert.equal(recorded('compaction notice'), true);
    assert.equal(runs, 2);
    assert.equal(provider.requests.length, 4);
  } finally { provider.release('summary'); }
  await compaction;
  assert.deepEqual(provider.violations, []);
});

test('real pi queued user timestamps remain stable and messages keep send order', { timeout: 15000 }, async t => {
  const { session, manager, provider } = await fixture(t, [{ gate: 'first', text: 'first reply' }, { text: 'second reply' }, { text: 'third reply' }]);
  const starts = new Map<string, number>();
  session.subscribe(event => {
    if (event.type === 'message_start' && event.message.role === 'user') starts.set(contentText(event.message.content), event.message.timestamp);
  });
  const running = session.prompt('initial');
  await pollUntil(() => provider.requests.length === 1, 5000, 'first request');
  await Promise.all(['queued one', 'queued two'].map(text => session.prompt(text, { streamingBehavior: 'steer' })));
  provider.release('first');
  await running;
  assert.deepEqual([...starts.keys()], ['initial', 'queued one', 'queued two']);
  for (const text of ['queued one', 'queued two']) {
    const entry = manager.getBranch().find(entry => entry.type === 'message' && entry.message.role === 'user' && contentText(entry.message.content) === text);
    assert.ok(entry?.type === 'message' && entry.message.role === 'user');
    assert.equal(entry.message.timestamp, starts.get(text));
    const context = session.messages.find(message => message.role === 'user' && contentText(message.content) === text);
    assert.ok(context?.role === 'user');
    assert.equal(context.timestamp, starts.get(text));
  }
  assert.deepEqual(manager.getBranch().flatMap(entry => entry.type === 'message' && entry.message.role === 'user' ? [contentText(entry.message.content)] : []), ['initial', 'queued one', 'queued two']);
  assert.deepEqual(provider.violations, []);
});

test('real pi refuses a prompt during manual compaction without accepting its text', { timeout: 15000 }, async t => {
  const { session, provider } = await fixture(t, [{ text: 'history one' }, { text: 'history two' }, { gate: 'summary', text: 'Summary' }, { text: 'Split-turn summary' }]);
  await session.prompt('history one');
  await session.prompt('history two');
  const compaction = session.compact();
  await pollUntil(() => provider.requests.length === 3, 5000, 'summary request');
  let accepted = false;
  try {
    await assert.rejects(session.prompt('during compaction', { streamingBehavior: 'steer', preflightResult: () => { accepted = true; } }), /Cannot submit a prompt while compaction is in progress/);
    assert.equal(accepted, false);
    assert.equal(session.messages.some(message => message.role === 'user' && contentText(message.content) === 'during compaction'), false);
  } finally { provider.release('summary'); }
  await compaction;
  assert.deepEqual(provider.violations, []);
});

test('real pi retains a prompt sent before another prompt starts its run', { timeout: 15000 }, async t => {
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  const { session, provider } = await fixture(t, [{ gate: 'second', text: 'second reply' }, { text: 'first reply' }], pi => {
    pi.on('input', async event => {
      if (event.text === 'first') { entered = true; await gate; }
    });
  });
  const first = session.prompt('first', { streamingBehavior: 'steer' });
  await pollUntil(() => entered, 5000, 'first input hook');
  const second = session.prompt('second', { streamingBehavior: 'steer' });
  await pollUntil(() => provider.requests.length === 1, 5000, 'second starts before first');
  release();
  await first;
  assert.deepEqual(session.getSteeringMessages(), ['first']);
  provider.release('second');
  await second;
  const users = session.messages.flatMap(message => message.role === 'user' ? [contentText(message.content)] : []);
  assert.deepEqual(users, ['second', 'first']);
  assert.deepEqual(provider.violations, []);
});

test('real pi stop clearQueue and resend keep the other chats messages in order', { timeout: 15000 }, async t => {
  const { session, provider } = await fixture(t, [{ gate: 'running', text: 'aborted' }, { gate: 'resend', text: 'resumed' }, { text: 'followed' }]);
  const running = session.prompt('initial');
  await pollUntil(() => provider.requests.length === 1, 5000, 'running request');
  for (const [text, streamingBehavior] of [['A remove', 'steer'], ['B first', 'steer'], ['B second', 'followUp']] as const) await session.prompt(text, { streamingBehavior });
  await session.abort();
  const cleared = session.clearQueue();
  assert.deepEqual(cleared, { steering: ['A remove', 'B first'], followUp: ['B second'] });
  provider.release('running');
  await running;
  const resumed = session.prompt(cleared.steering[1], { streamingBehavior: 'steer' });
  await pollUntil(() => provider.requests.length === 2, 5000, 'resend request');
  await session.prompt(cleared.followUp[0], { streamingBehavior: 'followUp' });
  assert.deepEqual(session.getFollowUpMessages(), ['B second']);
  provider.release('resend');
  await resumed;
  assert.deepEqual(session.messages.flatMap(message => message.role === 'user' ? [contentText(message.content)] : []), ['initial', 'B first', 'B second']);
  assert.deepEqual(session.clearQueue(), { steering: [], followUp: [] });
  assert.deepEqual(provider.violations, []);
});
