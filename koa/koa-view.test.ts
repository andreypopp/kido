import assert from 'node:assert/strict';


import { captureFeed } from './koa-feed-fixture.ts';
import { mkdtempSync } from 'node:fs';
import { test } from 'node:test';
import { sessionEntryToContextMessages, SessionManager, type AgentSession, type AgentSessionRuntime, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { attachments } from './koa-attach.ts';
import { createView, type Own } from './koa-view.ts';
import { allTopics, foldTopics, topicSnapshot, MESSAGE, TOPIC } from './koa-topics.ts';
import type { RowFeedRecord } from './koa-records.ts';
import { parseTopicId, parseTopicName } from './records.ts';


const compose = (own: Own) => ({ ...own, jobs: [], topics: [], merged: [], agents: [], pathEditor: false, view: { id: 'root', path: [], type: 'root' as const, selection: { type: 'all' as const } } });
const entriesManager = (entries: SessionEntry[]) => ({ getEntries: () => entries, getBranch: () => entries, getLeafEntry: () => entries.at(-1), getEntry: (id: string) => entries.find(entry => entry.id === id), getEntryCount: () => entries.length });

test('posts make named topics, restore archives, move alone and set the root sidebar', t => {
  const dir = mkdtempSync('/tmp/koa-view-post-'), manager = SessionManager.inMemory(dir);
  const session: AgentSession = Object.assign(Object.create(null), { sessionId: 'session', sessionName: 'test', sessionManager: manager, getSessionStats: () => ({ totalMessages: manager.getEntryCount() }), getAvailableThinkingLevels: () => [], async sendCustomMessage(message: Parameters<AgentSession['sendCustomMessage']>[0]) { manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details); } });
  const runtime: AgentSessionRuntime = Object.assign(Object.create(null), { cwd: dir });
  let line = '', publications = 0;
  const view = createView({ sessionEntryToContextMessages, root: () => ({ small: undefined, warning(error) { throw error; }, namingDeadlineMs: 1000 }), dir, metrics: false, attached: attachments(dir), name: 'test', cwd: dir, home: dir, agent: () => ({ session, runtime }), compose, status(_value, text) { line = text; }, title() {}, closed: () => false, cancelEditor() {}, shutdown() {}, changed() { publications++; } });
  t.after(() => view.close()); view.refresh();
  const result = view.post('first', 'Work', 'Posted first\nMore');
  assert.match(result, /Posted to new topic .*: Work\./);
  const topic = view.topicsState().topics[0].id;
  assert.equal(line, 'Posted first');
  assert.equal(view.feed.items().filter(item => item.kind === 'assistant').length, 1);
  const output = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Not a sidebar message' }], stopReason: 'stop' as const, api: 'openai-completions' as const, provider: 'test', model: 'test', timestamp: 3, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  view.hooks.onEvent({ type: 'message_end', message: output });
  assert.equal(line, 'Posted first');
  assert.match(view.post('second', 'work', 'Posted second'), /Posted to topic/);
  assert.equal(view.topicsState().topics.length, 1);
  view.archiveTopic(topic, true);
  const notices = manager.getBranch().filter(entry => entry.type === 'custom_message');
  assert.equal(notices.length, 1);
  assert.ok(notices[0].type === 'custom_message');
  assert.equal(notices[0].customType, 'koa.topic-notice');
  assert.equal(notices[0].display, false);
  assert.equal(notices[0].content, `[topic ${topic}: Work] The user archived this topic. Post into it only when it has new input.`);
  assert.match(view.post('third', topic, 'Restored'), /restored from the archive/);
  assert.equal(view.topicsState().topics[0].archived, false);
  assert.deepEqual(manager.getBranch().filter(entry => entry.type === 'custom_message'), notices);
  const before = manager.getBranch().length;
  assert.throws(() => view.post('bad', 'dddddddd', 'bad'), /Unknown topic/);
  assert.throws(() => view.post('empty', 'New name', '  '), /empty/i);
  assert.equal(manager.getBranch().length, before);
  const other = view.workTopic('Other');
  const commandTopic = parseTopicId('cccccccc'); assert.ok(commandTopic);
  view.prepareCommand(commandTopic, 'echo hello');
  assert.equal(allTopics(view.topics).find(row => row.id === commandTopic)?.name, 'echo hello');
  assert.deepEqual(manager.getBranch().filter(entry => entry.type === 'custom_message'), notices);
  const name = parseTopicName('Work'); assert.ok(name);
  assert.deepEqual(view.nameTopic(other, name), { type: 'changed' });
  const renamed = manager.getBranch().filter(entry => entry.type === 'custom_message');
  assert.equal(renamed.length, 2);
  assert.deepEqual(renamed[1].type === 'custom_message' && { customType: renamed[1].customType, display: renamed[1].display, content: renamed[1].content, details: renamed[1].details }, {
    customType: 'koa.topic-notice', display: false, content: `[topic ${other}: Work] The user renamed this topic from "Other" to "Work".`, details: undefined,
  });
  assert.deepEqual(view.nameTopic(other, name), { type: 'unchanged' });
  assert.deepEqual(manager.getBranch().filter(entry => entry.type === 'custom_message'), renamed);
  const unchanged = manager.getBranch().length;
  assert.throws(() => view.post('ambiguous', 'work', 'No'), error => error instanceof Error && /Ambiguous/.test(error.message) && error.message.includes(topic) && error.message.includes(other));
  assert.equal(manager.getBranch().length, unchanged);
  assert.deepEqual(view.moveMessage(view.feed.epoch, 0, other), { type: 'changed' });
  const moved = manager.getBranch().at(-1);
  assert.ok(moved?.type === 'custom');
  assert.deepEqual(moved.data, { type: 'post', call: 'first', at: view.feed.items()[0].at, message: 'Posted first\nMore', topic: other });
  let clock = Date.now() + 1000; t.mock.method(Date, 'now', () => clock);
  const started = clock;
  const streamed = { ...output, timestamp: started, content: [{ type: 'toolCall' as const, id: 'streamed', name: 'post_message', arguments: { message: 'First words', topic } }] };
  view.feed.message(streamed, 'start');
  assert.equal(view.feed.items().some(item => item.kind === 'assistant' && item.post?.call === 'streamed'), false);
  view.hooks.onEvent({ type: 'message_update', message: streamed, assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, toolCall: streamed.content[0], partial: streamed } });
  assert.deepEqual(view.feed.items().flatMap(item => item.kind === 'assistant' && item.post?.call === 'streamed' ? [item.blocks] : []), [[{ type: 'text', text: 'First words' }]]);
  const streamedCall = view.feed.items().flatMap(item => item.kind === 'assistant' ? item.blocks.filter(block => block.type === 'tool' && block.id === 'streamed') : []);
  assert.equal(streamedCall.length, 1);
  assert.ok(streamedCall[0].type === 'tool');
  assert.deepEqual(streamedCall[0].post, { type: 'topic', topic });
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.at, started);
  streamed.content[0].arguments.message = 'First words and more'; view.feed.message(streamed, 'update');
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.at, started);
  view.post('streamed', topic, 'First words and more');
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.at, started);
  clock = started + 1000;
  view.feed.notify('Owned warning', 'warning', topic);
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.at, clock);
  clock += 1000; view.feed.notify('Session warning', 'warning');
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.at, clock - 1000);
  const records = captureFeed<RowFeedRecord>({ open: view.feed.openRows }, JSON.parse); t.after(records.close);
  const published = publications;
  for (const before of [view.feed.items().length, view.feed.items().length - 1]) {
    const page = view.feed.rowsPage({ type: 'topic', topic }, before);
    assert.ok(page.change.rows.some(row => row.kind === 'notice'
      && row.notice.content.type === 'text' && row.notice.content.text === 'Owned warning'));
  }
  assert.equal(publications, published);
  view.feed.rebuild(manager.getBranch(), 'session');
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.at, clock - 1000);
  view.feed.rebuild(manager.getBranch(), 'other-session');
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.at, started);
  assert.deepEqual(view.mergeTopic(other, topic), { type: 'changed' });
  const merged = manager.getBranch().filter(entry => entry.type === 'custom_message');
  assert.equal(merged.length, 3);
  assert.deepEqual(merged[2].type === 'custom_message' && { customType: merged[2].customType, display: merged[2].display, content: merged[2].content, details: merged[2].details }, {
    customType: 'koa.topic-notice', display: false, content: `[topic ${topic}: Work] The user merged topic "Work" (${other}) into this topic; use this topic for it.`, details: undefined,
  });
  assert.deepEqual(view.mergeTopic(topic, topic), { type: 'refused', reason: 'same' });
  assert.deepEqual(manager.getBranch().filter(entry => entry.type === 'custom_message'), merged);
  view.prepareCommand(other, 'echo merged source');
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.name, 'echo merged source');
});

for (const mode of ['no-chat', 'composer', 'old-made', 'after-owned'] as const) test(`first-topic claim ${mode} is equal live and after rebuild`, t => {
  const dir = mkdtempSync('/tmp/koa-view-first-'), manager = SessionManager.inMemory(dir);
  const session: AgentSession = Object.assign(Object.create(null), { sessionId: 'session', sessionName: 'test', sessionManager: manager, getSessionStats: () => ({ totalMessages: manager.getEntryCount() }), getAvailableThinkingLevels: () => [] });
  const runtime: AgentSessionRuntime = Object.assign(Object.create(null), { cwd: dir });
  const view = createView({ sessionEntryToContextMessages, root: () => ({ small: undefined, warning(error) { throw error; }, namingDeadlineMs: 1000 }), dir, metrics: false, attached: attachments(dir), name: 'test', cwd: dir, home: dir, agent: () => ({ session, runtime }), compose, status() {}, title() {}, closed: () => false, cancelEditor() {}, shutdown() {}, changed() {} });
  t.after(() => view.close()); view.refresh();
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  if (mode !== 'no-chat') view.ensureTopic(A);
  const deliver = (text: string, owned: boolean, at: number) => {
    const message = { role: 'user' as const, content: text, timestamp: at };
    if (owned) view.prompts.started(view.prompts.add(text, [], undefined, A));
    view.hooks.onEvent({ type: 'message_start', message });
    view.hooks.onEvent({ type: 'message_end', message });
    manager.appendMessage(message);
    view.hooks.onEvent({ type: 'thinking_level_changed', level: 'off' });
    if (!owned) assert.equal(view.topicsState().topics.some(row => row.name === 'from ko prompt'), mode === 'after-owned');
  };
  deliver('First message', mode === 'composer' || mode === 'after-owned', 1);
  if (mode === 'after-owned') deliver('No chat later', false, 2);
  const reply = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Reply' }], stopReason: 'stop' as const, api: 'openai-completions' as const, provider: 'test', model: 'test', timestamp: 3, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  view.hooks.onEvent({ type: 'message_end', message: reply }); manager.appendMessage(reply);
  view.hooks.onEvent({ type: 'thinking_level_changed', level: 'off' });
  assert.deepEqual(view.topicsState(), topicSnapshot(foldTopics(manager.getBranch())));
  const snapshot = view.topicsState();
  assert.equal(snapshot.first, mode === 'no-chat' || mode === 'old-made' ? snapshot.topics[0]?.id : A);
  if (mode === 'old-made') assert.notEqual(snapshot.first, A);
  assert.equal(snapshot.topics.length, mode === 'after-owned' ? 2 : 1);
});

test('the append cursor consumes persisted entries without replaying live messages', async t => {
  const dir = mkdtempSync('/tmp/koa-view-cursor-'), manager = SessionManager.inMemory(dir);
  const session: AgentSession = Object.assign(Object.create(null), { sessionId: 'session', sessionManager: manager, getSessionStats: () => ({ totalMessages: manager.getEntryCount() }), getAvailableThinkingLevels: () => [] });
  const runtime: AgentSessionRuntime = Object.assign(Object.create(null), { cwd: dir });
  const view = createView({ sessionEntryToContextMessages, root: () => ({ small: undefined, warning(error) { throw error; }, namingDeadlineMs: 1000 }), dir, metrics: false, attached: attachments(dir), name: 'test', cwd: dir, home: dir, agent: () => ({ session, runtime }), compose, status() {}, title() {}, closed: () => false, cancelEditor() {}, shutdown() {}, changed() {} });
  t.after(() => view.close()); view.refresh();
  const epoch = view.feed.epoch, branch = t.mock.method(manager, 'getBranch'), entries = t.mock.method(manager, 'getEntries');
  const message = { role: 'user' as const, content: 'Live', timestamp: 1 };
  view.hooks.onEvent({ type: 'message_start', message }); view.hooks.onEvent({ type: 'message_end', message }); manager.appendMessage(message);
  const custom = { role: 'custom' as const, customType: 'test', content: 'Live notice', display: true, timestamp: 2 };
  manager.appendCustomMessageEntry('test', 'Silent notice', true);
  manager.appendCustomMessageEntry(custom.customType, custom.content, custom.display);
  view.hooks.onEvent({ type: 'message_start', message: custom }); view.hooks.onEvent({ type: 'message_end', message: custom });
  const late = { ...custom, content: 'Late notice', timestamp: 3 };
  view.hooks.onEvent({ type: 'message_start', message: late }); view.hooks.onEvent({ type: 'message_end', message: late });
  const lateId = manager.appendCustomMessageEntry(late.customType, late.content, late.display);
  await Promise.resolve();
  const saved = manager.getEntry(lateId); assert.ok(saved);
  assert.equal(view.feed.items().at(-1)?.at, Date.parse(saved.timestamp));
  manager.appendSessionInfo('Renamed'); view.hooks.onEvent({ type: 'session_info_changed', name: 'Renamed' });
  view.refresh();
  const rows = () => view.feed.items().flatMap(item => item.kind === 'retopic' ? [] : [item.kind === 'user' || item.kind === 'notice' ? item.text : item.kind]);
  assert.deepEqual(rows(), ['Live', 'Silent notice', 'Live notice', 'Late notice']);
  assert.deepEqual([branch.mock.callCount(), entries.mock.callCount(), view.feed.epoch], [0, 0, epoch]);
  const rebuilt = manager.getBranch();
  assert.deepEqual(view.topicsState(), topicSnapshot(foldTopics(rebuilt)));
  const live = rows(); view.feed.rebuild(rebuilt, 'session');
  assert.deepEqual(rows(), live);
});

test('the published turn retains its topics beyond a new subscriber’s reset window', t => {
  const dir = mkdtempSync('/tmp/koa-view-turn-'), manager = SessionManager.inMemory(dir);
  const session: AgentSession = Object.assign(Object.create(null), { sessionId: 'session', sessionName: 'test', sessionManager: manager, getSessionStats: () => ({ totalMessages: manager.getEntryCount() }), getAvailableThinkingLevels: () => [] });
  const runtime: AgentSessionRuntime = Object.assign(Object.create(null), { cwd: dir });
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'), C = parseTopicId('cccccccc'); assert.ok(A && B && C);
  const view = createView({ sessionEntryToContextMessages, root: () => ({ small: undefined, warning(error) { throw error; }, namingDeadlineMs: 1000 }), dir, metrics: false, attached: attachments(dir), name: 'test', cwd: dir, home: dir, agent: () => ({ session, runtime }),
    compose: own => ({ ...compose(own), first: A, topics: [A, B, C].map(id => ({ id, archived: false, colour: 0 })) }),
    status() {}, title() {}, closed: () => false, cancelEditor() {}, shutdown() {}, changed() {} });
  t.after(() => view.close());
  for (const topic of [A, B, C]) manager.appendCustomEntry(TOPIC, { topic, change: { type: 'made' } });
  view.refresh();
  const active = captureFeed<RowFeedRecord>({ open: view.feed.openEvents }, JSON.parse); t.after(active.close);
  view.hooks.onEvent({ type: 'agent_start' });
  manager.appendCustomEntry(MESSAGE, { type: 'user', topic: A, at: 1, index: 0 });
  manager.appendMessage({ role: 'user', content: 'Start in A', timestamp: 1 });
  manager.appendCustomMessageEntry('ko-notice', 'Work in B', true, { topic: B, agent: { name: 'kid' }, body: 'Work in B', inbound: { form: 'report', relation: 'child' } });
  view.refresh();
  for (let index = 0; index < 101; index++) view.post(`call-${index}`, C, `Posted ${index}`);
  const other = captureFeed<RowFeedRecord>({ open: view.feed.openRows }, JSON.parse); t.after(other.close);
  const late = other.drain(), reset = late.find(row => row.type === 'reset');
  assert.ok(reset && reset.lists.some(list => list.more));
  assert.equal(reset.lists.some(list => list.rows.some(row => row.kind === 'user'
    || row.kind === 'run' && row.parts.some(part => (part.type === 'ref' ? part.ref.seq : part.step.source.seq) === 1))), false);
  const state = late.find(row => row.type === 'state');
  assert.ok(state && 'topics' in state);
  assert.deepEqual(state.turn?.topics, [A, B, C]);
  const live = active().flatMap(row => row.type === 'state' && 'topics' in row && row.turn ? [row.turn.topics] : []);
  assert.deepEqual(live.at(-1), [A, B, C]);
  assert.ok(live.some(topics => topics.length === 2));
  view.hooks.onEvent({ type: 'agent_settled', aborted: false });
  view.hooks.onEvent({ type: 'compaction_start', reason: 'manual' });
  const compacting = active().findLast(row => row.type === 'state');
  assert.ok(compacting && 'topics' in compacting);
  assert.deepEqual(compacting.turn?.topics, []);
  view.hooks.onEvent({ type: 'compaction_end', reason: 'manual', result: undefined, aborted: true, willRetry: false });
  view.hooks.onEvent({ type: 'agent_start' });
  const inA = { role: 'user' as const, content: 'Finish in A', timestamp: 200 };
  view.prompts.started(view.prompts.add(inA.content, [], undefined, A));
  view.hooks.onEvent({ type: 'message_start', message: inA }); view.hooks.onEvent({ type: 'message_end', message: inA }); manager.appendMessage(inA);
  view.hooks.onEvent({ type: 'agent_settled', aborted: false });
  const from = active().length;
  view.hooks.onEvent({ type: 'agent_start' });
  const starting = active().slice(from).find(row => row.type === 'state');
  assert.ok(starting && 'topics' in starting);
  assert.deepEqual(starting.turn?.topics, [], 'a new run does not publish the previous turn’s topic');
});

test('settle waiters resolve together on settle and when the session stops', async t => {
  const dir = mkdtempSync('/tmp/koa-view-');
  const session: AgentSession = Object.assign(Object.create(null), { getSessionStats: () => ({ totalMessages: 0 }), sessionManager: entriesManager([]) });
  const runtime: AgentSessionRuntime = Object.assign(Object.create(null), { cwd: dir });
  const view = createView({ sessionEntryToContextMessages, dir, metrics: false, attached: attachments(dir), name: 'test', cwd: dir, home: dir, agent: () => ({ session, runtime }), compose: () => { throw Error('a starting view does not publish'); }, status() {}, title() {}, closed: () => false, cancelEditor() {}, shutdown() {}, changed() {} });
  t.after(() => view.close());
  const first = view.waitForSettled(), second = view.waitForSettled();
  view.hooks.onEvent({ type: 'agent_start' });
  view.hooks.onEvent({ type: 'agent_settled', aborted: false });
  assert.deepEqual(await Promise.all([first, second]), ['event', 'event']);
  const stopped = [view.waitForSettled(), view.waitForSettled()];
  view.newSessionScope();
  assert.deepEqual(await Promise.all(stopped), ['stopped', 'stopped']);
  const fresh = view.waitForSettled();
  view.hooks.onEvent({ type: 'agent_settled', aborted: false });
  assert.equal(await fresh, 'event');
});
test('unchanged turn and settle share one session stats sample', t => {
  const dir = mkdtempSync('/tmp/koa-view-stats-'), manager = SessionManager.inMemory(dir);
  const getSessionStats = t.mock.fn(() => ({ totalMessages: manager.getEntryCount(), contextUsage: { tokens: manager.getEntryCount(), contextWindow: 100, percent: manager.getEntryCount() } }));
  const session: AgentSession = Object.assign(Object.create(null), { sessionId: 'session', sessionName: 'test', sessionManager: manager, getSessionStats, getAvailableThinkingLevels: () => [] });
  const runtime: AgentSessionRuntime = Object.assign(Object.create(null), { cwd: dir });
  const view = createView({ sessionEntryToContextMessages, dir, metrics: false, attached: attachments(dir), name: 'test', cwd: dir, home: dir, agent: () => ({ session, runtime }), compose, status() {}, title() {}, closed: () => false, cancelEditor() {}, shutdown() {}, changed() {} });
  t.after(() => view.close());
  view.refresh();
  manager.appendMessage({ role: 'user', content: 'next', timestamp: 1 });
  view.hooks.onEvent({ type: 'turn_end', message: { role: 'user', content: 'next', timestamp: 1 }, toolResults: [] });
  view.hooks.onEvent({ type: 'agent_settled', aborted: false });
  assert.equal(getSessionStats.mock.callCount(), 2);
  assert.deepEqual(view.state.context, { tokens: 1, window: 100, percent: 1 });
});

test('saved compaction adds one summary without resetting the live transcript', t => {
  const dir = mkdtempSync('/tmp/koa-view-');
  const entries: SessionEntry[] = [{ type: 'message', id: 'user', parentId: null, timestamp: new Date(1).toISOString(), message: { role: 'user', content: 'before', timestamp: 1 } }];
  const session: AgentSession = Object.assign(Object.create(null), {
    getSessionStats: () => ({ totalMessages: 1 }), getAvailableThinkingLevels: () => [], sessionId: 'session', sessionName: 'test',
    sessionManager: entriesManager(entries),
  });
  const runtime: AgentSessionRuntime = Object.assign(Object.create(null), { cwd: dir });
  const view = createView({ sessionEntryToContextMessages,
    dir, metrics: false, attached: attachments(dir), name: 'test', cwd: dir, home: dir,
    agent: () => ({ session, runtime }), compose,
    status() {}, title() {}, closed: () => false, cancelEditor() {}, shutdown() {}, changed() {},
  });
  t.after(() => view.close());
  view.refresh();
  const branch = t.mock.method(session.sessionManager, 'getBranch');
  const records = captureFeed<RowFeedRecord>({ open: view.feed.openRows }, JSON.parse); t.after(records.close);
  const initial = view.feed.items()[0]?.revision;
  view.hooks.onEvent({ type: 'compaction_start', reason: 'manual' });
  const running = view.feed.items().at(-1);
  assert.ok(running?.kind === 'command');
  const before = { seq: running.seq, revision: running.revision };
  entries.push({ type: 'compaction', id: 'compact', parentId: 'user', timestamp: new Date(3).toISOString(), summary: 'saved', tokensBefore: 100, firstKeptEntryId: 'user' });
  view.hooks.onEvent({ type: 'compaction_end', reason: 'manual', result: { summary: 'saved', tokensBefore: 100, firstKeptEntryId: 'user' }, aborted: false, willRetry: false });
  assert.equal(records().filter(record => record.type === 'reset').length, 1);
  const compacted = view.feed.items().at(-1);
  assert.ok(compacted?.kind === 'summary' && compacted.source === 'compaction');
  assert.equal(compacted.seq, before.seq);
  assert.equal(compacted.revision, before.revision + 1);
  assert.equal(compacted.at, 3);
  assert.equal(view.feed.items()[0]?.revision, initial);
  view.hooks.onEvent({ type: 'compaction_start', reason: 'manual' });
  view.state.bash.push({ id: 'bash', command: 'pwd', excludeFromContext: false, started: 4, phase: 'completed', ended: 5, result: { output: { text: dir, cut: 0 }, exit: 0, cancelled: false, truncated: false } });
  entries.push({ type: 'message', id: 'bash', parentId: 'compact', timestamp: new Date(5).toISOString(), message: { role: 'bashExecution', command: 'pwd', output: dir, exitCode: 0, cancelled: false, truncated: false, timestamp: 5 } });
  view.hooks.onEvent({ type: 'compaction_end', reason: 'manual', result: undefined, aborted: true, willRetry: false });
  assert.deepEqual(view.state.bash, []);
  assert.equal(records().filter(record => record.type === 'reset').length, 1);
  assert.equal(branch.mock.callCount(), 0);
});

test('a persisted command appends before the state that removes its live card', t => {
  const dir=mkdtempSync('/tmp/koa-view-'), entries: SessionEntry[]=[];
  const session: AgentSession=Object.assign(Object.create(null),{sessionId:'session',sessionName:'test',getSessionStats:()=>({totalMessages:entries.length}),getAvailableThinkingLevels:()=>[],sessionManager:entriesManager(entries)});
  const runtime: AgentSessionRuntime=Object.assign(Object.create(null),{cwd:dir});
  const view=createView({sessionEntryToContextMessages,dir,metrics:false,attached:attachments(dir),name:'test',cwd:dir,home:dir,agent:()=>({session,runtime}),
    compose: own => ({ ...own, jobs: [], agents: [], pathEditor: false, view: { type: 'subagent', id: 'child', path: [] } }),
    status(){},title(){},closed:()=>false,cancelEditor(){},shutdown(){},changed(){}});
  t.after(()=>view.close());view.refresh();
  const records = captureFeed<RowFeedRecord>({ open: view.feed.openRows }, JSON.parse); t.after(records.close);
  records().length = 0;
  view.state.bash.push({id:'command',command:'pwd',excludeFromContext:false,started:4,phase:'completed',ended:5,result:{output:{text:dir,cut:0},exit:0,cancelled:false,truncated:false}});
  const finished = view.state.bash[0];
  view.state.bash[0] = { id: 'command', command: 'pwd', excludeFromContext: false, started: 4, phase: 'running', output: { text: dir, cut: 0 } };
  entries.push({type:'message',id:'command',parentId:null,timestamp:new Date(5).toISOString(),message:{role:'bashExecution',command:'pwd',output:dir,exitCode:0,cancelled:false,truncated:false,timestamp:5}});
  const message = { role: 'custom' as const, customType: 'test', content: 'Arrived after bash', display: true, timestamp: 6 };
  entries.push({type:'custom_message',id:'notice',parentId:'command',timestamp:new Date(6).toISOString(),customType:message.customType,content:message.content,display:true});
  view.hooks.onEvent({type:'message_start',message}); view.hooks.onEvent({type:'message_end',message});
  assert.deepEqual(view.feed.items(), [], 'the notice waits behind the persisted command');
  view.state.bash[0] = finished;
  view.settleBash();
  const published = records();
  const bash = published.findIndex(record => record.type === 'rows' && record.changes.some(change => change.rows.some(row => row.kind === 'bash')));
  assert.ok(bash >= 0);
  assert.deepEqual(view.feed.items().map(item=>item.kind),['bash','notice']);
  const state = published.findLast(record => record.type === 'state');
  assert.ok(state && published.indexOf(state) > bash);
  assert.deepEqual(state.bash, []);
  view.hooks.onEvent({type:'agent_start'});
  view.state.bash.push({id:'A',command:'pwd',excludeFromContext:false,started:6,phase:'completed',ended:7,result:{output:{text:dir,cut:0},exit:0,cancelled:false,truncated:false}},{id:'B',command:'make',excludeFromContext:false,started:8,phase:'running',output:{text:'running',cut:0}});
  entries.push({type:'message',id:'A',parentId:'notice',timestamp:new Date(7).toISOString(),message:{role:'bashExecution',command:'pwd',output:dir,exitCode:0,cancelled:false,truncated:false,timestamp:7}});
  records().length=0;view.hooks.onEvent({type:'agent_settled',aborted:false});
  const append = records().findIndex(record => record.type === 'rows' && record.changes.some(change => change.rows.some(row => row.kind === 'bash' && row.item === 2)));
  assert.ok(append>=0,'settling publishes a completed execution while another command runs');
  assert.deepEqual(view.feed.items().map(item=>item.kind),['bash','notice','bash']);
  assert.deepEqual(view.state.bash.map(card=>card.id),['B']);
  assert.ok(records().slice(append + 1).some(record => record.type === 'state' && record.bash.length === 1));
});

test('root status keeps the latest visible message through work, errors and resume', t => {
  const dir = mkdtempSync('/tmp/koa-view-');
  const entries: SessionEntry[] = [];
  const session: AgentSession = Object.assign(Object.create(null), {
    getSessionStats: () => ({ totalMessages: entries.length }), getAvailableThinkingLevels: () => [],
    sessionManager: entriesManager(entries),
  });
  const runtime: AgentSessionRuntime = Object.assign(Object.create(null), { cwd: dir });
  const statuses: [string, string][] = [];
  const view = createView({ sessionEntryToContextMessages,
    dir, metrics: false, attached: attachments(dir), name: 'test', cwd: dir, home: dir,
    agent: () => ({ session, runtime }),
    compose,
    status: (value, message) => { statuses.push([value, message]); },
    title() {}, closed: () => false, cancelEditor() {}, shutdown() {}, changed() {},
  });
  t.after(() => view.close());
  const user = (content: string) => {
    const message = { role: 'user' as const, content, timestamp: entries.length };
    entries.push({ type: 'message', id: String(entries.length), parentId: entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(), message });
    view.hooks.onEvent({ type: 'message_end', message });
  };
  user('\n## **User** request\nDetails');
  view.hooks.onEvent({ type: 'agent_start' });
  assert.deepEqual(statuses.at(-1), ['working', 'User request']);
  view.hooks.onEvent({ type: 'compaction_start', reason: 'manual' });
  assert.deepEqual(statuses.at(-1), ['working', 'User request']);
  view.finishCompaction({ type: 'done' });
  for (const [stopReason, errorMessage, expected] of [
    ['toolUse', undefined, ['done', 'User request']],
    ['stop', undefined, ['done', 'Ready with code']],
    ['error', '\n **Provider** `failed`\nDetails', ['error', 'Ready with code']],
  ] as const) {
    view.hooks.onEvent({ type: 'agent_start' });
    view.hooks.onEvent({ type: 'message_end', message: { role: 'assistant', content: stopReason === 'stop' ? [{ type: 'text', text: '\n \n## **Ready** with `code`\nMore' }] : [{ type: 'toolCall', id: 'call', name: 'read', arguments: {} }], stopReason, errorMessage, api: 'anthropic-messages', provider: 'test', model: 'test', timestamp: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } });
    view.hooks.onEvent({ type: 'agent_settled', aborted: false });
    assert.deepEqual(statuses.at(-1), expected);
  }
  view.hooks.onEvent({ type: 'agent_start' });
  assert.deepEqual(statuses.at(-1), ['working', 'Ready with code']);
  view.hooks.onEvent({ type: 'compaction_start', reason: 'manual' });
  view.finishCompaction({ type: 'failed', message: '**Compaction** `failed`\nDetails' });
  assert.deepEqual(statuses.at(-1), ['error', 'Ready with code']);
  user('Next **request**\nMore');
  assert.deepEqual(statuses.at(-1), ['error', 'Next request']);
  user('/command arguments');
  assert.deepEqual(statuses.at(-1), ['error', 'Next request']);
  for (const text of ['/tmp/report.txt', ' \n/tmp/report.txt']) {
    const message = { role: 'user' as const, content: text, timestamp: 0 };
    view.prompts.started(view.prompts.add(text, [{ id: 'file', name: 'report.txt', size: 1, path: '/tmp/report.txt', kind: 'file' }]));
    view.hooks.onEvent({ type: 'message_start', message });
    view.hooks.onEvent({ type: 'message_end', message });
    assert.deepEqual(statuses.at(-1), ['error', 'Next request']);
  }
  view.resetSession();
  view.refresh();
  assert.deepEqual(statuses.at(-1), ['idle', 'Next request']);
  const epoch = view.feed.epoch;
  const items = view.feed.items().slice();
  const branch = t.mock.method(session.sessionManager, 'getBranch');
  const all = t.mock.method(session.sessionManager, 'getEntries');
  view.refresh(); view.hooks.treeNavigated(undefined);
  assert.deepEqual([branch.mock.callCount(), all.mock.callCount()], [0, 0]);
  assert.equal(view.feed.epoch, epoch);
  assert.deepEqual(view.feed.items(), items);
  assert.deepEqual(statuses.at(-1), ['idle', 'Next request']);
  const reply = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'First block' }, { type: 'text' as const, text: 'Last block' }], stopReason: 'stop' as const, api: 'anthropic-messages' as const, provider: 'test', model: 'test', timestamp: 100, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  view.hooks.onEvent({type:'message_end', message:reply});
  entries.push({type:'message', id:'reply', parentId:entries.at(-1)?.id ?? null, timestamp:new Date(100).toISOString(), message:reply});
  assert.deepEqual(statuses.at(-1), ['idle', 'Last block']);
  view.resetSession(); view.refresh();
  assert.deepEqual(statuses.at(-1), ['idle', 'Last block']);
  entries.splice(0, entries.length, { type: 'message', id: 'other', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Other **branch**\nDetails', timestamp: 0 } });
  view.hooks.treeNavigated(undefined);
  assert.deepEqual(statuses.at(-1), ['idle', 'Other branch']);
});

test('sibling navigation matches a fresh load, and the same leaf does not replay', t => {
  const dir = mkdtempSync('/tmp/koa-view-siblings-'), manager = SessionManager.inMemory(dir);
  const message = (content: string, timestamp: number) => manager.appendMessage({ role: 'user', content, timestamp });
  const root = message('Common', 1), left = message('Left', 2);
  manager.branch(root); const right = message('Right', 3); manager.branch(left);
  const session: AgentSession = Object.assign(Object.create(null), { sessionId: 'session', sessionManager: manager, getSessionStats: () => ({ totalMessages: manager.getEntryCount() }), getAvailableThinkingLevels: () => [] });
  const runtime: AgentSessionRuntime = Object.assign(Object.create(null), { cwd: dir });
  const make = (name: string) => {
    const path = `${dir}/${name}`;
    return createView({ sessionEntryToContextMessages, root: () => ({ small: undefined, warning(error) { throw error; }, namingDeadlineMs: 1000 }), dir: path, metrics: false, attached: attachments(path), name, cwd: dir, home: dir, agent: () => ({ session, runtime }), compose, status() {}, title() {}, closed: () => false, cancelEditor() {}, shutdown() {}, changed() {} });
  };
  const live = make('live'), fresh = make('fresh');
  t.after(() => { live.close(); fresh.close(); });
  live.refresh(); const epoch = live.feed.epoch;
  manager.branch(right); live.hooks.treeNavigated(undefined); fresh.refresh();
  const text = (view: typeof live) => view.feed.items().flatMap(item => item.kind === 'user' ? [item.text] : []);
  assert.notEqual(live.feed.epoch, epoch);
  assert.deepEqual(text(live), ['Common', 'Right']);
  assert.deepEqual(text(live), text(fresh));
  assert.deepEqual(live.topicsState(), fresh.topicsState());
  const branch = t.mock.method(manager, 'getBranch'), entries = t.mock.method(manager, 'getEntries');
  const current = live.feed.epoch; live.hooks.treeNavigated(undefined);
  assert.deepEqual([live.feed.epoch, branch.mock.callCount(), entries.mock.callCount()], [current, 0, 0]);
});
