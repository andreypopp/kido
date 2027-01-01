import { textResult } from './koa-item.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type Mock, type TestContext } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage } from '@earendil-works/pi-ai';
import { defineExtension, defineTool, type EntryDraft, type RunFailureReason } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { customDraft, messageDraft } from './extension/entries.ts';
import { attachments } from './koa-attach.ts';
import type { BashResultMessage, Input, Session, SessionEvent, Store, StoredEntry, Usage } from './koa-contract.ts';
import { captureFeed } from './koa-feed-fixture.ts';
import { queueFeed } from './koa-feed.ts';
import { threadRows } from './row-client.ts';
import type { RowFeedRecord } from './koa-records.ts';
import { resolveSelection } from './page/topics.ts';
import { gate, prompt, sessionFixture, type FixtureReply } from './koa-session-fixture.ts';
import { bashDraft, conversationOf, openStore } from './koa-store.ts';
import { allTopics, loadTopics, messageTopic, seenAt, topicSnapshot, MESSAGE, TOPIC, type Small } from './koa-topics.ts';
import { compactionDraft, piDraft, storeFixture } from './koa-transcript-fixture.ts';
import { createView, type Own, type ViewOptions } from './koa-view.ts';
import { parseTopicId, parseTopicName, type RootSelection } from './records.ts';

const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'), C = parseTopicId('cccccccc');
assert.ok(A && B && C);
const edit = (topic: string, change: JsonValue) => customDraft(TOPIC, { topic, change }, 1);
const made = (topic: string) => edit(topic, { type: 'made' });
const user = (content: string, timestamp: number, input: Parameters<typeof piDraft>[1] = {}) => piDraft({ role: 'user', content, timestamp }, input);
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const answer = (content: string | AssistantMessage['content'], timestamp: number, stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage =>
  ({ role: 'assistant', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content, stopReason, api: 'openai-completions', provider: 'test', model: 'test', timestamp, usage });
const joins = (body: string, at: number) => messageDraft({ customType: 'ko-notice', content: body, display: true, details: { topic: B, agent: { name: 'kid' }, body, inbound: { form: 'report', relation: 'child' } } }, at);
const command = (sendId?: string): BashResultMessage & { id: string } => ({ id: sendId ?? 'command', role: 'bashExecution', command: 'pwd', output: '/work', exitCode: 0, cancelled: false, truncated: false, timestamp: 5, ...(sendId && { sendId }) });
const settled: SessionEvent = { type: 'agent_settled', aborted: false };
const cancelled: SessionEvent = { type: 'compaction_end', reason: 'manual', result: undefined, aborted: true, willRetry: false };

// The order of koa-session.ts: an entry comes after the change of its commit, and commit() resolves after both.
async function fakeSession(t: TestContext, ...drafts: EntryDraft[]) {
  let writes: Promise<unknown> = Promise.resolve();
  t.after(() => writes);
  const store = await storeFixture(t, ...drafts), listeners = new Set<(event: SessionEvent) => void>(), written: StoredEntry[] = [];
  const emit = (...events: SessionEvent[]) => {
    for (const event of events) {
      if (event.type === 'agent_start' || event.type === 'agent_settled') live.working = live.running = event.type === 'agent_start';
      for (const listener of [...listeners]) listener(event);
    }
  };
  const deliver = async (...drafts: EntryDraft[]) => {
    const entries = await store.append(...drafts);
    for (const entry of entries) emit({ type: 'entry', entry });
    return entries.map(entry => Number(entry.id));
  };
  const write = (...drafts: EntryDraft[]): Promise<number[]> => {
    const added = store.append(...drafts).then(entries => {
      written.push(...entries);
      for (const entry of entries) emit({ type: 'entry', entry });
      return entries.map(entry => Number(entry.id));
    });
    writes = Promise.allSettled([writes, added]);
    return added;
  };
  const live: { working: boolean; running: boolean; queued: Input[]; usage: Mock<Session['usage']> } = { working: false, running: false, queued: [], usage: t.mock.fn(async (): Promise<Usage> => ({ tokens: 1, window: 100, cost: 0, total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } })) };
  const session: Session = Object.assign(Object.create(null), {
    store, harness: store.harness, thinking: 'off', levels: ['off'], usage: live.usage, lastOutcome: async () => undefined,
    commit: (edits: Parameters<Session['commit']>[0]) => write(...edits.map(({ type, data }) => customDraft(type, data, Date.now()))),
    append: async (...[customType, data, text = '', display]: Parameters<Session['append']>) => (await write({ kind: 'koa.custom', data: { at: Date.now(), customType, display: display ?? true, details: data }, model: [{ role: 'user', content: text, timestamp: Date.now() }] }))[0],
    recordCommand: async ({ id: _, topic, sendId, ...message }: Parameters<Session['recordCommand']>[0]) => (await write(bashDraft(message, { topic, sendId })))[0],
    subscribe(listener: (event: SessionEvent) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  });
  Object.defineProperties(session, { working: { get: () => live.working }, running: { get: () => live.running }, queued: { get: () => live.queued } });
  const end = async (message: AssistantMessage) => {
    emit({ type: 'message_end', message });
    const [entry] = await store.append(piDraft(message));
    emit({ type: 'entry', entry, live: message });
    return Number(entry.id);
  };
  const notices = async () => { await writes; return written.flatMap(entry => entry.type === 'custom_message' ? [{ type: entry.customType, display: entry.display, content: entry.content }] : []); };
  return { session, store, emit, deliver, end, live, written, notices };
}
type Fake = Pick<Awaited<ReturnType<typeof fakeSession>>, 'session'> & { store: Store };

const compose = (own: Own) => ({ ...own, jobs: [], topics: [], merged: [], agents: [], pathEditor: false, view: { id: 'root', path: [], type: 'root' as const, selection: { type: 'all' as const } } });
function createTestView(t: TestContext, options: Partial<ViewOptions> & { small?: Small; namingDeadlineMs?: number } = {}) {
  const dir = mkdtempSync('/tmp/koa-view-'), warnings: unknown[] = [], statuses: [string, string][] = [];
  const { small, namingDeadlineMs = 60000, ...rest } = options;
  const view = createView({ root: () => ({ small, warning(error) { warnings.push(error); }, namingDeadlineMs }), dir, metrics: false, attached: attachments(() => dir), name: 'test', cwd: dir, home: dir, compose: own => ({ ...compose(own), ...view.topicsState() }),
    status(value, text) { statuses.push([value, text]); }, title() {}, closed: () => false, abortCommand() {}, cancelEditor() {}, shutdown() {}, changed() {}, ...rest });
  t.after(() => view.close());
  return { view, warnings, statuses, line: () => statuses.at(-1)?.[1] };
}
async function attached(t: TestContext, fake: Fake, options?: Parameters<typeof createTestView>[1]) {
  const made = createTestView(t, options);
  await made.view.attach(fake.session);
  return made;
}
type View = ReturnType<typeof createView>;
const drained = (view: View) => view.ensureTopic(allTopics(view.topics)[0]?.id ?? A);
const small = () => {
  const asked: { text: string; signal: AbortSignal; answer(reply: string): void }[] = [], waiting: (() => void)[] = [];
  const model: Small = { complete: (context, signal) => new Promise(answer => { asked.push({ text: JSON.stringify(context.messages), signal, answer }); waiting.splice(0).forEach(done => { done(); }); }) };
  return { model, asked, next: async (count: number) => { while (asked.length < count) await new Promise<void>(done => { waiting.push(done); }); return asked[count - 1]; } };
};
const unread = (view: View, topic: string) => view.feed.unreadTopics().find(row => row.topic === topic)?.count ?? 0;
const kinds = (view: View) => view.feed.items().flatMap(item => item.kind === 'retopic' ? [] : [item.kind]);
async function sameAsNewLoad(view: View, { store }: { store: Store }): Promise<void> {
  const topics = loadTopics(await store.items(), await store.topics(), store.facts()), read = (of: typeof topics) => ({ snapshot: topicSnapshot(of), all: allTopics(of), seen: allTopics(of).map(row => seenAt(of, row.id)) });
  assert.deepEqual(read(view.topics), read(topics));
}

test('posts make named topics, restore archives, move alone and set the root sidebar', async t => {
  const fake = await fakeSession(t), { view, line } = await attached(t, fake);
  assert.match((await view.post('first', 'Work', 'Posted first\nMore')).text, /^Posted to new topic .*: Work\.$/);
  const topic = view.topicsState().topics[0].id;
  assert.equal(line(), 'Posted first');
  await fake.end(answer('Not a sidebar message', 3));
  assert.equal(line(), 'Posted first');
  assert.match((await view.post('second', 'work', 'Posted second')).text, /^Posted to topic/);
  assert.deepEqual([view.topicsState().topics.length, line()], [1, 'Posted second']);
  await view.archiveTopic(topic, true);
  const archive = { type: 'koa.topic-notice', display: false, content: `[topic ${topic}: Work] The user archived this topic. Post into it only when it has new input.` };
  assert.deepEqual(await fake.notices(), [archive]);
  assert.match((await view.post('third', topic, 'Restored')).text, /restored from the archive/);
  assert.equal(view.topicsState().topics[0].archived, false);
  const before = fake.written.length;
  await assert.rejects(view.post('bad', 'dddddddd', 'bad'), /Unknown topic/);
  await assert.rejects(view.post('empty', 'New name', '  '), /empty/i);
  assert.equal(fake.written.length, before);
  const other = await view.workTopic('Other'), name = parseTopicName('Work'); assert.ok(name);
  await view.prepareCommand(C, 'echo hello');
  assert.equal(allTopics(view.topics).find(row => row.id === C)?.name, 'echo hello');
  const rows = view.feed.items().length;
  assert.deepEqual(await view.nameTopic(other, name), { type: 'changed' });
  const rename = { ...archive, content: `[topic ${other}: Work] The user renamed this topic from "Other" to "Work".` };
  assert.deepEqual(await fake.notices(), [archive, rename]);
  assert.equal(view.feed.items().length, rows, 'a notice for the agent is not a row');
  assert.deepEqual(await view.nameTopic(other, name), { type: 'unchanged' });
  const unchanged = fake.written.length;
  await assert.rejects(view.post('ambiguous', 'work', 'No'), error => error instanceof Error && /Ambiguous/.test(error.message) && error.message.includes(topic) && error.message.includes(other));
  assert.equal(fake.written.length, unchanged);
  assert.deepEqual(await view.moveMessage(view.feed.epoch, 0, other), { type: 'changed' });
  await sameAsNewLoad(view, fake);
  assert.deepEqual(await Promise.all([view.mergeTopic(other, topic), view.archiveTopic(other, true, true)]), [{ type: 'changed' }, { type: 'unchanged' }]);
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.archived, false);
  assert.deepEqual(await fake.notices(), [archive, rename, { ...archive, content: `[topic ${topic}: Work] The user merged topic "Work" (${other}) into this topic; use this topic for it.` }]);
  assert.deepEqual(await view.mergeTopic(topic, topic), { type: 'refused', reason: 'same' });
  assert.deepEqual(await view.moveMessage('old', 0, topic), { type: 'refused', reason: 'stale' });
  await sameAsNewLoad(view, fake);
});
test('two parallel posts to one new name make one topic', async t => {
  const fake = await fakeSession(t), { view } = await attached(t, fake);
  const [one, two] = await Promise.all([view.post('one', 'Work', 'First'), view.post('two', ' work', 'Second')]);
  const [topic, ...others] = view.topicsState().topics;
  assert.deepEqual(others, []);
  assert.deepEqual([one.text, two.text], [`Posted to new topic ${topic.id}: Work.`, `Posted to topic ${topic.id}: Work.`]);
  await sameAsNewLoad(view, fake);
});
test('a streamed post is a row when its call is complete, and the post keeps its time', async t => {
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const fake = await fakeSession(t, made(A), user('Input', 500, { topic: A })), { view } = await attached(t, fake);
  const call = { type: 'toolCall' as const, id: 'streamed', name: 'post_message', arguments: { message: 'First words', topic: A } }, message = answer([call], 1000, 'toolUse');
  const posts = () => view.feed.items().filter(item => item.kind === 'assistant' && item.call === 'streamed').length;
  fake.emit({ type: 'message_start', message });
  assert.equal(posts(), 0);
  fake.emit({ type: 'message_update', message, assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, toolCall: call, partial: message } });
  assert.equal(posts(), 1);
  await fake.end(message);
  now = 2000;
  await view.post('streamed', A, 'First words');
  assert.deepEqual([posts(), view.topicsState().topics.map(row => row.at)], [1, [1000]]);
  await view.annotatePost('streamed', Promise.resolve([{ from: 0, to: 5 }]));
  await view.annotatePost('unknown', Promise.resolve([{ from: 0, to: 5 }]));
  await view.annotatePost('streamed', Promise.resolve([]));
  assert.equal((await fake.store.items()).filter(row => row.kind === 'annotations').length, 1);
});
test('a post to a new topic gives the page a list that is not stale', async t => {
  const before = Array.from({ length: 250 }, (_, index) => user(`Before ${index}`, 1, { topic: A }));
  const fake = await fakeSession(t, made(A), ...before), { view } = await attached(t, fake);
  const records = await captureFeed<RowFeedRecord>({ open: view.feed.openRows }, JSON.parse); t.after(records.close);
  fake.emit({ type: 'agent_start' });
  await fake.deliver(user('Work', 2, { topic: A }));
  await fake.end(answer([{ type: 'thinking', thinking: 'Some work' }, { type: 'toolCall', id: 'call', name: 'post_message', arguments: { topic: 'New work', message: 'Posted' } }], 3, 'toolUse'));
  records.drain();
  await view.post('call', 'New work', 'Posted');
  const topic = allTopics(view.topics).find(row => row.name === 'New work')?.id;
  const histories = records.drain().flatMap(record => record.type === 'rows' ? record.scopes.flatMap(({ scope, history }) => scope.type === 'topic' && scope.topic === topic ? [history.type] : []) : []);
  assert.ok(histories.includes('own'));
  assert.ok(!histories.includes('stale'));
});
test('an old post without text lists its topic at its time, without a row or an unread post', async t => {
  const fake = await fakeSession(t, customDraft('koa.seen', { type: 'floor', at: 0 }, 1), made(A), customDraft(MESSAGE, { type: 'post', call: 'old', topic: A, at: 10 }, 10));
  assert.deepEqual((await fake.store.items()).map(({ kind, shown, text }) => ({ kind, shown, text })), [{ kind: 'post', shown: false, text: undefined }]);
  const { view } = await attached(t, fake);
  assert.deepEqual(view.topicsState().topics.map(({ id, at }) => [id, at]), [[A, 10]]);
  assert.deepEqual([kinds(view), unread(view, A)], [[], 0]);
});
test('a job of a turn with two topics gets the first at once and the choice of the model later', async t => {
  const model = small(), fake = await fakeSession(t, made(A), made(B)), { view } = await attached(t, fake, { small: model.model }), assigned = Promise.withResolvers<string>();
  fake.emit({ type: 'agent_start' });
  await fake.deliver(user('In A', 1, { topic: A }), joins('In B', 2));
  const asked = async () => { for (let count = 1; ; count++) { const question = await model.next(count); if (/<command>/.test(question.text)) return question; } };
  assert.equal(await view.jobTopic('make', topic => { assigned.resolve(topic); }), A);
  (await asked()).answer('2');
  assert.equal(await assigned.promise, B);
});
test('merge and move keep an unread post unread and a read post read', async t => {
  const posted = (call: string, topic: string, at: number) => customDraft(MESSAGE, { type: 'post', call, topic, at, message: call }, at);
  const seen = (topic: string, at: number) => customDraft('koa.seen', { type: 'topics', times: [{ topic, at }] }, 1), floor = customDraft('koa.seen', { type: 'floor', at: 0 }, 1);
  const load = async (...drafts: EntryDraft[]) => (await attached(t, await fakeSession(t, made(A), made(B), floor, ...drafts))).view;
  const partly = await load(posted('a', A, 10), posted('b', B, 20), seen(B, 20));
  await partly.mergeTopic(A, B);
  assert.equal(seenAt(partly.topics, B), 9);
  const read = await load(posted('a', A, 30), posted('b', B, 20), seen(A, 30), seen(B, 20));
  await read.mergeTopic(A, B);
  assert.equal(seenAt(read.topics, B), 30);
  const moved = await load(posted('a', A, 30), posted('b', B, 20), seen(A, 30), seen(B, 20));
  await moved.moveMessage(moved.feed.epoch, 0, B);
  assert.deepEqual([seenAt(moved.topics, B), unread(moved, B)], [30, 0]);
});
test('an exact archive applies only to a topic that is still listed after a move', async t => {
  const fake = await fakeSession(t, made(A), made(B), user('In A', 1, { topic: A })), { view } = await attached(t, fake);
  assert.deepEqual(view.topicsState().topics.map(row => row.id), [A]);
  await view.moveMessage(view.feed.epoch, 0, B);
  assert.deepEqual(view.topicsState().topics.map(row => row.id), [B]);
  assert.ok(allTopics(view.topics).some(row => row.id === A));
  const notices = await fake.notices(), count = fake.written.length;
  assert.deepEqual(await view.archiveTopic(A, true, true), { type: 'unchanged' });
  assert.deepEqual(await fake.notices(), notices);
  assert.equal(fake.written.length, count);
  assert.deepEqual(await view.archiveTopic(B, true, true), { type: 'changed' });
  assert.equal(view.topicsState().topics[0].archived, true);
  assert.equal((await fake.notices()).length, notices.length + 1);
});
test('a move ends its preparation, also when its commit fails', async t => {
  const fake = await fakeSession(t, made(A), made(B), user('In A', 1, { topic: A })), { view } = await attached(t, fake), { prepareMove } = view.feed;
  let held = 0;
  const prepare = t.mock.method(view.feed, 'prepareMove', async (seq: number) => { const end = await prepareMove(seq); held++; return () => { held--; end(); }; });
  const failed = t.mock.method(fake.session, 'commit', async () => { throw Error('The disk is full'); });
  await assert.rejects(view.moveMessage(view.feed.epoch, 0, B), /disk is full/);
  assert.deepEqual([prepare.mock.callCount(), held], [1, 0]);
  failed.mock.restore();
  assert.deepEqual(await view.moveMessage(view.feed.epoch, 0, B), { type: 'changed' });
  assert.deepEqual([prepare.mock.callCount(), held], [2, 0]);
});
test('a failed post commit leaves both inputs available for a retry', async t => {
  const fake = await fakeSession(t, made(B)), { view } = await attached(t, fake);
  const [entry] = await fake.deliver(user('From ko', 2, { unfiled: true }));
  const [another] = await fake.deliver(user('Also from ko', 3, { unfiled: true }));
  const full = t.mock.method(fake.session, 'commit', async () => { throw Error('The disk is full'); });
  await assert.rejects(view.post('answer', B, 'Answer', [entry, another]), /disk is full/);
  assert.deepEqual([messageTopic(view.topics, entry), messageTopic(view.topics, another)], [undefined, undefined]);
  full.mock.restore();
  await view.post('answer', B, 'Answer', [entry, another]);
  assert.deepEqual([messageTopic(view.topics, entry), messageTopic(view.topics, another)], [B, B]);
});
test('a page report does not pass the newest post and does not go back', async t => {
  const fake = await fakeSession(t), { view } = await attached(t, fake);
  t.mock.method(Date, 'now', () => 100);
  await view.post('one', 'Work', 'First');
  const topic = view.topicsState().topics[0].id;
  assert.equal(unread(view, topic), 1);
  await view.acceptSeen([{ topic, at: 5000 }]);
  assert.deepEqual([seenAt(view.topics, topic), unread(view, topic)], [100, 0]);
  const count = fake.written.length;
  await view.acceptSeen([{ topic, at: 50 }, { topic: B, at: 50 }]);
  assert.equal(fake.written.length, count);
});

test('only a successful post files its named inputs, once and in the same commit', async t => {
  const fake = await fakeSession(t), { view } = await attached(t, fake);
  const [one, two] = await fake.deliver(user('One', 1, { unfiled: true }), user('Two', 2, { unfiled: true }));
  await fake.end(answer('No post', 3));
  assert.deepEqual(view.topicsState().topics, []);
  const commit = t.mock.method(fake.session, 'commit');
  await view.post('other', 'Other work', 'Unrelated');
  const [other] = allTopics(view.topics);
  await view.archiveTopic(other.id, true);
  const [explicit] = await fake.deliver(user('Explicit', 4, { topic: A }));
  const before = commit.mock.callCount();
  for (const refs of [[one, two, 99999], [one, one], [explicit]]) await assert.rejects(view.post('bad', other.id, 'Invalid', refs), /input reference/);
  assert.equal(commit.mock.callCount(), before);
  assert.equal(allTopics(view.topics)[0].archived, true);
  assert.deepEqual([one, two].map(id => messageTopic(view.topics, id)), [undefined, undefined]);
  await view.post('reply', other.id, 'Both', [two, one]);
  assert.equal(commit.mock.callCount(), before + 1);
  assert.deepEqual([one, two].map(id => messageTopic(view.topics, id)), [other.id, other.id]);
  assert.equal(allTopics(view.topics)[0].archived, false);
  const replay = await view.post('reply', async () => { throw Error('No lookup on replay'); }, 'Both', [two, one]);
  assert.equal(replay.type, 'replayed');
  await assert.rejects(view.post('again', 'New subject', 'No', [one]), /input reference/);
  assert.equal(commit.mock.callCount(), before + 1);
  await sameAsNewLoad(view, fake);
});

test('a detach or a second attach during a load ends the first silently', async t => {
  const first = await fakeSession(t, user('In the first', 1)), second = await fakeSession(t, user('In the second', 1)), { view, line } = createTestView(t);
  const release = first.store.hold(), loading = view.attach(first.session);
  await view.attach(second.session);
  release(); await loading;
  assert.deepEqual([line(), view.life.type], ['In the second', 'ready']);
  first.emit({ type: 'agent_start' });
  assert.equal(view.state.turn, undefined);
  const again = view.attach(first.session);
  view.detach(); await again;
  assert.deepEqual([line(), view.feed.items().length], ['', 0]);
});
test('entries that arrive during a load are in the view once', async t => {
  const fake = await fakeSession(t, user('Before', 1)), { view, line } = createTestView(t);
  const release = fake.store.hold(), loading = view.attach(fake.session);
  await fake.deliver(user('During', 2));
  release(); await loading;
  assert.deepEqual([kinds(view), line()], [['user', 'user'], 'During']);
  await fake.deliver(user('After', 3));
  assert.deepEqual([kinds(view), line()], [['user', 'user', 'user'], 'After']);
});
test('a change before or after message_end, and one change with two entries, give the rows of a new load', async t => {
  const fake = await fakeSession(t), { view } = await attached(t, fake), partial = (message: AssistantMessage) => ({ ...message, content: [] });
  fake.emit({ type: 'agent_start' });
  const early = answer('Change first', 1), late = answer('Change last', 2);
  fake.emit({ type: 'message_start', message: partial(early) });
  const [entry] = await fake.store.append(piDraft(early));
  assert.deepEqual(kinds(view), ['assistant']);
  fake.emit({ type: 'message_end', message: early }, { type: 'entry', entry, live: early });
  fake.emit({ type: 'message_start', message: partial(late) });
  await fake.end(late);
  await fake.deliver(user('One', 3), user('Two', 4));
  assert.deepEqual(kinds(view), ['assistant', 'assistant', 'user', 'user']);
  assert.equal(view.feed.items().every(item => item.final), true);
});
test('a rebuilt index loads again and keeps the turn, also during the first load', async t => {
  const fake = await fakeSession(t, user('Before', 1)), { view } = createTestView(t), message = answer('Streamed', 2);
  const release = fake.store.hold(), loading = view.attach(fake.session);
  fake.emit({ type: 'agent_start' }, { type: 'message_start', message });
  fake.store.rebuilt();
  release(); await loading; await drained(view);
  assert.deepEqual([kinds(view), !!view.state.turn, view.root.value], [['user', 'assistant'], true, 'working']);
  const { epoch } = view.feed;
  fake.store.rebuilt(); await drained(view);
  assert.notEqual(view.feed.epoch, epoch);
  assert.deepEqual([kinds(view), !!view.state.turn], [['user', 'assistant'], true]);
  await fake.end(message);
  assert.deepEqual(kinds(view), ['user', 'assistant']);
});
test('a rebuilt index in a turn keeps its start and its topics', async t => {
  const fake = await fakeSession(t, made(A), made(B), user('Old', 100, { topic: A })), { view } = await attached(t, fake);
  await view.moveMessage(view.feed.epoch, 0, B);
  fake.emit({ type: 'agent_start' });
  await fake.deliver(user('Go', 300, { topic: A }));
  await fake.end(answer([{ type: 'toolCall', id: 'call', name: 'read', arguments: {} }], 301, 'toolUse'));
  const records = await captureFeed<RowFeedRecord>({ open: view.feed.openEvents }, JSON.parse); t.after(records.close);
  const turn = () => { const state = records().findLast(record => record.type === 'state'); assert.ok(state && 'topics' in state && state.turn); return { input: view.feed.items()[state.turn.from].kind, topics: state.turn.topics, at: view.feed.items()[state.turn.from].at }; };
  view.publish();
  assert.deepEqual([view.state.turn?.from, view.feed.items()[1].kind], [2, 'retopic']);
  fake.store.rebuilt(); await drained(view);
  assert.equal(view.state.turn?.from, 1);
  assert.deepEqual(turn(), { input: 'user', topics: [A], at: 300 });
  view.publish();
  assert.deepEqual(turn(), { input: 'user', topics: [A], at: 300 });
});
test('a change that the load has is not applied to its rows again', async t => {
  const fake = await fakeSession(t, made(A), made(B)), { items } = fake.store, read = Promise.withResolvers<void>(), { view } = createTestView(t);
  t.mock.method(fake.store, 'items', async () => { await read.promise; return items(); });
  const loading = view.attach(fake.session), [entry] = await fake.deliver(user('During', 200, { topic: A }));
  await fake.deliver(customDraft(MESSAGE, { type: 'entry', entry, topic: B }, 201)); await fake.deliver(edit(C, { type: 'made' }));
  await fake.deliver(user('Later', 205, { topic: C }));
  read.resolve(); await loading;
  await sameAsNewLoad(view, fake);
  await fake.deliver(user('After', 300, { topic: A }));
  assert.deepEqual(view.feed.items().map(({ kind, topic }) => [kind, topic]), [['user', B], ['user', C], ['user', A]]);
  await sameAsNewLoad(view, fake);
});
for (const newer of ['queued work', 'an abort']) test(`${newer} at attach takes precedence over the stored answer`, async t => {
  const fake = await fakeSession(t, piDraft(answer('Done', 200))), { view } = createTestView(t, { root: undefined });
  fake.session.lastOutcome = async () => 'done';
  const release = fake.store.hold(), loading = view.attach(fake.session);
  if (newer === 'an abort') fake.emit({ type: 'agent_start' }, { type: 'agent_settled', aborted: true });
  else {
    fake.live.queued = [prompt('next', 'Next')];
    fake.emit({ type: 'queue', inputs: fake.live.queued });
  }
  release(); await loading;
  assert.equal(view.root.value, 'idle');
});
test('only a run that works at the attach has a turn from its last input', async t => {
  for (const working of [true, false]) {
    const fake = await fakeSession(t, user('Old', 100), piDraft(answer('Done', 200)), user('Without an answer', 300));
    fake.live.working = fake.live.running = working;
    const { view } = await attached(t, fake);
    fake.emit({ type: 'agent_start' });
    assert.deepEqual([view.state.turn?.from, view.state.turn?.since === 300], working ? [2, true] : [3, false]);
    fake.emit(settled, { type: 'agent_start' });
    assert.notEqual(view.state.turn?.since, 300);
  }
});
test('a reopen in an answer keeps its turn after a reload and has none after a stop', async t => {
  for (const reason of ['reload', 'stop'] as const) {
    const cut = gate(fauxAssistantMessage('Cut')), last = gate(fauxAssistantMessage('Last')), first = await sessionFixture(t, { replies: [cut.reply, last.reply] }), { view } = createTestView(t);
    await view.attach(first.session);
    await first.session.submit(prompt('First')); await cut.entered;
    const turn = view.state.turn; assert.ok(turn);
    view.detach();
    const next = await first.reopen(reason);
    await view.attach(next.session);
    assert.equal(view.state.turn?.from, reason === 'reload' ? turn.from : undefined);
    if (reason === 'stop') await next.session.submit(prompt('Second'));
    await last.entered;
    const { from } = view.state.turn ?? {}, item = from === undefined ? undefined : view.feed.items().slice(from).find(({ kind }) => kind !== 'retopic');
    assert.deepEqual([item?.kind, view.feed.items().slice(from).filter(({ kind }) => kind === 'user').length], ['user', 1]);
    last.open(); await next.until(event => event.type === 'agent_settled');
    assert.equal(view.state.turn, undefined);
    await drained(view);
  }
});

test('a stored queue has a turn of its own after a stop, and follows the open run after a reload', async t => {
  for (const reason of ['stop', 'quit', 'reload'] as const) {
    const cut = gate(fauxAssistantMessage('Cut')), next = gate(fauxAssistantMessage('Next')), first = await sessionFixture(t, { waits: true, replies: [cut.reply, next.reply, fauxAssistantMessage('Last')] }), { view } = createTestView(t);
    await view.attach(first.session); first.session.resume();
    await first.session.submit(prompt('First')); await cut.entered;
    await first.session.submit(prompt('Queued', 'Queued', { mode: 'followUp' }));
    const turn = view.state.turn; assert.ok(turn);
    view.detach();
    const again = await first.reopen(reason);
    await view.attach(again.session);
    const { length } = view.feed.items();
    assert.equal(view.state.turn?.from, reason === 'reload' ? turn.from : length, reason);
    again.session.resume(); await next.entered;
    assert.equal(view.state.turn?.from, reason === 'reload' ? turn.from : length, reason);
    next.open(); await again.until(event => event.type === 'agent_settled');
    assert.equal(view.state.turn, undefined);
    await drained(view);
  }
});
test('a rebuilt index before a stored queue runs keeps the turn after the stopped input', async t => {
  const fake = await fakeSession(t, user('Stopped', 100)), { view } = createTestView(t);
  fake.live.working = true;
  await view.attach(fake.session);
  assert.equal(view.state.turn?.from, 1);
  fake.store.rebuilt(); await drained(view);
  assert.equal(view.state.turn?.from, 1);
});

test('the published turn retains its topics beyond the reset window of a new subscriber', async t => {
  const fake = await fakeSession(t, made(A), made(B), made(C)), { view } = await attached(t, fake, { compose: own => ({ ...compose(own), first: A, topics: [A, B, C].map(id => ({ id, archived: false, colour: 0 })) }) });
  const active = await captureFeed<RowFeedRecord>({ open: view.feed.openEvents }, JSON.parse); t.after(active.close);
  const turn = () => { const state = active().findLast(row => row.type === 'state'); assert.ok(state && 'topics' in state); return state.turn?.topics; };
  fake.emit({ type: 'agent_start' });
  await fake.deliver(user('Start in A', 1, { topic: A }));
  await fake.deliver(joins('Work in B', 2));
  for (let index = 0; index < 101; index++) await view.post(`call-${index}`, C, `Posted ${index}`);
  assert.deepEqual(turn(), [A, B, C]);
  fake.emit(settled, { type: 'compaction_start', reason: 'manual' });
  assert.deepEqual(turn(), []);
  fake.emit(cancelled, { type: 'agent_start' });
  await fake.deliver(user('Finish in A', 200, { topic: A }));
  fake.emit(settled, { type: 'agent_start' });
  assert.deepEqual(turn(), [], 'a new run does not publish the topic of the previous turn');
});
async function pageRows(view: View) {
  const records = await captureFeed<RowFeedRecord>({ open: view.feed.openRows }, JSON.parse), reset = records().find(record => record.type === 'reset');
  records.close();
  assert.ok(reset); assert.ok(reset.lists.some(({ rows }) => rows.length));
  return reset.lists.map(({ scope, rows }) => ({ scope, rows: rows.map(row => row.kind) }));
}
async function realSession(t: TestContext) {
  const entered = Promise.withResolvers<void>();
  const hold = defineExtension({ name: 'test.hold', tools: [defineTool({ name: 'hold', description: 'hold', parameters: obj({}), execute: async (_args, _api, { abortSignal }) => {
    await new Promise(done => { abortSignal?.addEventListener('abort', done, { once: true }); entered.resolve(); });
    return { output: [] };
  } })] });
  const fake = await sessionFixture(t, { extensions: [hold], settings: { compaction: { keepRecentTokens: 1 } }, replies: [fauxAssistantMessage('One'), fauxAssistantMessage('Two')] }), { session, events, faux } = fake;
  const made = createTestView(t), { view } = made;
  assert.ok(A); await view.attach(session); await view.ensureTopic(A);
  const run = async (text: string) => { const from = events.length; await session.submit(prompt(text, text, { topic: A })); return () => fake.until(event => event.type === 'agent_settled', from); };
  await (await run('First'))(); await (await run('Second'))();
  const compact = async (reply: FixtureReply, answer = fauxAssistantMessage('the summary')) => {
    const summary = gate(answer);
    faux.setResponses([summary.reply, reply]);
    const done = session.compact();
    await summary.entered;
    return { done, open: summary.open };
  };
  const equal = async () => {
    await drained(view);
    const { view: fresh } = await attached(t, fake), facts = (of: View) => of.feed.items().flatMap(({ stored, kind, topic, final, error, role }) => stored ? [{ kind, topic, final, error, role }] : []);
    assert.deepEqual(facts(view), facts(fresh));
    assert.deepEqual(await pageRows(view), await pageRows(fresh));
    await sameAsNewLoad(view, fake);
    fresh.detach();
  };
  return { ...fake, ...made, run, compact, equal, entered: entered.promise };
}
test('a prompt that starts and ends in a manual compaction leaves it running', async t => {
  const { view, statuses, run, compact, equal } = await realSession(t), compaction = await compact(fauxAssistantMessage('Three'));
  const turn = view.state.turn; assert.ok(turn);
  await (await run('Inside'))();
  assert.deepEqual([view.state.turn, view.state.compaction, statuses.at(-1)], [turn, 'running', ['working', 'Inside']]);
  compaction.open(); await compaction.done;
  assert.deepEqual([view.state.turn, view.state.compaction, statuses.at(-1)], [undefined, 'idle', ['done', 'Inside']]);
  await equal();
});
test('a prompt that still runs when the compaction ends keeps its turn', async t => {
  const reply = gate(fauxAssistantMessage('Three')), { view, statuses, run, compact } = await realSession(t), compaction = await compact(reply.reply, fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'bad request' })), end = await run('Inside');
  await reply.entered;
  const turn = view.state.turn; assert.ok(turn);
  compaction.open(); await assert.rejects(compaction.done, /bad request/);
  assert.deepEqual([view.state.turn, view.state.compaction, statuses.at(-1)?.[0]], [turn, 'idle', 'working']);
  reply.open(); await end();
  assert.deepEqual([view.state.turn, statuses.at(-1)?.[0]], [undefined, 'done']);
});
const failure = (reason: RunFailureReason, text: string, compaction?: true): SessionEvent => ({ type: 'agent_settled', aborted: false, failure: { reason, text, ...(compaction && { compaction }) } });
async function problems(view: View) {
  const records = await captureFeed<RowFeedRecord>({ open: view.feed.openRows }, JSON.parse), reset = records().find(record => record.type === 'reset');
  records.close();
  assert.ok(reset);
  return reset.lists.flatMap(({ scope, rows }) => rows.flatMap(row => row.kind === 'notice' && row.notice.name === 'error' && view.feed.items()[row.seq]?.kind === 'failure' && 'text' in row.notice.content ? [[scope.type === 'topic' ? scope.topic : scope.type, row.notice.level, row.notice.content.text]] : []));
}
test('a run that loses its model shows its error in the topic of its newest input', async t => {
  let gone = false;
  // A prompt without a model is refused, so the model goes after that check.
  const fake = await sessionFixture(t, { parts: { idleCompactionDue: async () => { gone = true; return false; } } }), { view, statuses } = await attached(t, fake), run = async (text: string, topic: string) => { gone = false; const from = fake.events.length; await fake.session.submit(prompt(text, text, { topic })); await fake.until(event => event.type === 'agent_settled', from); };
  await fake.session.commit([A, B].map(topic => ({ type: TOPIC, data: { topic, change: { type: 'made' } } })));
  const { provider, id } = fake.faux.getModel(), line = `Model ${provider}/${id} is not available`, getModel = fake.models.getModel.bind(fake.models);
  fake.models.getModel = (...args) => gone ? undefined : getModel(...args);
  await run('First', A); await run('Second', B);
  assert.deepEqual([view.state.turn, statuses.at(-1)], [undefined, ['error', 'Second']]);
  assert.deepEqual(await problems(view), [[A, 'error', line], [B, 'error', line]]);
});
test('a run that ends with its failed compaction has the status error, and its topic and one notice show why', async t => {
  const fake = await sessionFixture(t, { settings: { compaction: { keepRecentTokens: 1 }, retry: { enabled: false } }, replies: [fauxAssistantMessage('One'), fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'prompt is too long' }), fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'bad request' })] });
  const { view, statuses } = await attached(t, fake), run = async (id: string) => { const from = fake.events.length; await fake.session.submit(prompt(id)); return fake.until(event => event.type === 'agent_settled', from); };
  await run('First');
  const end = await run('Second');
  assert.deepEqual(end, failure('model_error', 'Context overflow recovery failed: Summarization failed: bad request', true));
  assert.deepEqual([view.state.turn, statuses.at(-1)], [undefined, ['error', 'Second']]);
  assert.equal(view.feed.notices.record().notices.filter(({ level }) => level).length, 1);
  assert.deepEqual(await problems(view), []);
});
test('a run that fails in a manual compaction gives its status after the compaction', async t => {
  const fake = await fakeSession(t, made(A)), { view, statuses } = await attached(t, fake);
  fake.emit({ type: 'compaction_start', reason: 'manual' }, { type: 'agent_start' });
  await fake.deliver(user('Work', 10, { topic: A }));
  fake.emit(failure('turn_limit', '3 turns'));
  assert.equal(statuses.at(-1)?.[0], 'working');
  fake.emit(cancelled);
  assert.deepEqual([statuses.at(-1), await problems(view)], [['error', 'Work'], [[A, 'error', '3 turns']]]);
});
test('the line of a failed run comes only when no answer of the run shows the reason', async t => {
  const fake = await fakeSession(t, made(A)), { view, statuses } = await attached(t, fake), start: SessionEvent = { type: 'agent_start' };
  const errored = async (at: number) => { await fake.end({ ...answer('', at, 'error'), errorMessage: 'overloaded' }); };
  const lines = async (run: () => Promise<void> | void) => {
    const before = (await problems(view)).length;
    fake.emit(start); await run();
    assert.equal(statuses.at(-1)?.[0], 'error');
    return (await problems(view)).slice(before).map(([, , text]) => text);
  };
  await fake.deliver(user('Work', 10, { topic: A }));
  assert.deepEqual(await lines(async () => { await errored(20); fake.emit(failure('model_error', 'overloaded')); }), []);
  assert.deepEqual(await lines(async () => { await errored(30); fake.emit(failure('faulted', 'storage')); }), ['storage']);
  await fake.deliver(user('More', 40, { topic: A }));
  assert.deepEqual(await lines(() => { fake.emit(failure('model_error', 'Compaction failed: bad request', true)); }), ['Compaction failed: bad request']);
  assert.deepEqual(await lines(() => { fake.emit(failure('model_error', 'no answer')); }), ['no answer'], 'the errored answer is of an earlier input');
  fake.emit(start); await fake.end(answer('Good', 50)); fake.emit(settled);
  assert.equal(statuses.at(-1)?.[0], 'done');
});
test('a run that failed while its session opened gives its status and its line without a start', async t => {
  const input = user('Work', 10, { topic: A }), errored = piDraft({ ...answer('', 20, 'error'), errorMessage: 'overloaded' }), merged = edit(A, { type: 'merge', into: B });
  for (const [drafts, reason, lines] of [
    [[errored], 'model_error', []], [[errored], 'restart_limit', [[A, 'error', 'Why']]], [[], 'model_error', [[A, 'error', 'Why']]], [[merged], 'restart_limit', [[B, 'error', 'Why']]],
  ] as const) {
    const fake = await fakeSession(t, made(A), made(B), input, ...drafts), { view, statuses } = await attached(t, fake);
    view.feed.answer(textResult('reloaded', 'info'));
    fake.emit(failure(reason, 'Why'));
    assert.deepEqual([view.state.turn, statuses.at(-1), (await problems(view)).filter(([, level]) => level === 'error')], [undefined, ['error', 'Work'], lines]);
  }
});
test('a run that goes on after a reload without its model fails in the topic of its input', async t => {
  const held = gate(fauxAssistantMessage('One')), first = await sessionFixture(t, { waits: true, replies: [held.reply] }), { provider, id } = first.faux.getModel();
  first.session.resume();
  await first.session.commit([{ type: TOPIC, data: { topic: A, change: { type: 'made' } } }]);
  await first.session.submit(prompt('Work', 'Work', { topic: A })); await held.entered;
  first.models.unregisterProvider(provider);
  const next = await first.reopen(), { view, statuses } = await attached(t, next);
  next.session.resume(); await next.until(event => event.type === 'agent_settled');
  assert.deepEqual([view.state.turn, statuses.at(-1), await problems(view)], [undefined, ['error', 'Work'], [[A, 'error', `Model ${provider}/${id} is not available`]]]);
});
test('a failed run of a subagent keeps its last message and gets the line without a topic', async t => {
  const fake = await fakeSession(t, user('Work', 10)), { view, statuses } = await attached(t, fake, { root: undefined });
  fake.emit({ type: 'agent_start' }); await fake.end(answer('Partly', 20)); fake.emit(failure('orphaned', 'missing_task'));
  const last = view.feed.items().at(-1);
  assert.deepEqual([statuses.at(-1), last?.kind, last?.topic], [['error', 'Partly'], 'failure', undefined]);
});
test('a command that completes in a turn lists its new topic before and after its row comes', async t => {
  const { view, session, faux, run, equal, entered } = await realSession(t), ended = Date.now() + 1000;
  const records = await captureFeed<RowFeedRecord>({ open: view.feed.openEvents }, JSON.parse); t.after(records.close);
  const listed = () => { const state = records().findLast(record => record.type === 'state'); assert.ok(state && 'topics' in state); return state.topics.filter(row => row.id === B).map(({ name, at }) => ({ name, at })); };
  faux.setResponses([fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' })]);
  const end = await run('Work'); await entered;
  await view.prepareCommand(B, 'pwd');
  const card = { id: 'one', topic: B, command: 'pwd', excludeFromContext: false, started: 4 };
  view.state.bash.push({ ...card, phase: 'running', output: { text: '', cut: 0 } }); view.publish();
  assert.deepEqual(listed(), []);
  view.state.bash = [{ ...card, phase: 'completed', ended, result: { output: { text: '/work', cut: 0 }, exit: 0, cancelled: false, truncated: false } }]; view.publish();
  const stored = session.recordCommand({ ...command(), id: 'one', topic: B, timestamp: ended });
  await view.dropEmptyTopic(B);
  assert.deepEqual([listed(), view.state.bash.length, kinds(view).filter(kind => kind === 'bash').length], [[{ name: 'pwd', at: ended }], 1, 0]);
  await view.abort('turn'); await end(); await stored;
  assert.deepEqual([listed(), view.state.bash.length, kinds(view).filter(kind => kind === 'bash').length], [[{ name: 'pwd', at: ended }], 0, 1]);
  await equal();
});
test('a topic that only the queue has is listed and kept until its prompt is withdrawn', async t => {
  const { view, session, faux, run, entered } = await realSession(t), listed = () => view.topicsState().topics.some(row => row.id === B), known = () => allTopics(view.topics).some(row => row.id === B);
  faux.setResponses([fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' })]);
  const end = await run('Work'); await entered;
  await view.ensureTopic(B);
  assert.equal(listed(), false);
  await session.submit(prompt('queued', 'Queued', { mode: 'followUp', topic: B, sendId: 'queued' }));
  await view.dropEmptyTopic(B);
  assert.deepEqual([listed(), known()], [true, true]);
  assert.equal((await session.withdraw(['queued'])).length, 1);
  assert.deepEqual([listed(), known()], [false, true]);
  await view.dropEmptyTopic(B);
  assert.equal(known(), false);
  await view.abort('turn'); await end();
});
test('an abort in a tool ends the turn, and a rename after it adds no row', async t => {
  const { view, session, faux, statuses, run, equal, entered } = await realSession(t);
  faux.setResponses([fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' })]);
  const end = await run('Work'); await entered;
  assert.deepEqual(await view.abort('turn'), 'done'); await end();
  assert.deepEqual([view.state.turn, view.state.aborted, statuses.at(-1)?.[0]], [undefined, true, 'idle']);
  await equal();
  const rows = view.feed.items().length, name = parseTopicName('Renamed'), topic = view.topicsState().first; assert.ok(name && topic);
  const noticed = Promise.withResolvers<void>();
  session.subscribe(event => { if (event.type === 'entry' && event.entry.type === 'custom_message' && !event.entry.display) noticed.resolve(); });
  await view.nameTopic(topic, name); await noticed.promise;
  assert.equal(view.feed.items().length, rows);
  await equal();
});
test('a saved compaction becomes an unshown item at its time', async t => {
  const fake = await fakeSession(t, user('Before', 1)), { view } = await attached(t, fake), { epoch } = view.feed;
  fake.emit({ type: 'compaction_start', reason: 'manual' });
  assert.deepEqual(kinds(view), ['user']);
  await fake.deliver(compactionDraft('saved', 3));
  fake.emit({ type: 'compaction_end', reason: 'manual', result: { summary: 'saved', tokensBefore: 100, firstKeptEntryId: '1' }, aborted: false, willRetry: false });
  assert.deepEqual([kinds(view), view.feed.items()[1].at, view.feed.epoch], [['user', 'unshown'], 3, epoch]);
});
test('a stored command appends before the state that removes its card', async t => {
  const fake = await fakeSession(t), { view } = await attached(t, fake);
  const records = await captureFeed<RowFeedRecord>({ open: view.feed.openRows }, JSON.parse); t.after(records.close);
  const card = (id: string, sendId?: string) => ({ id, command: 'pwd', excludeFromContext: false, started: 4, phase: 'running' as const, output: { text: '', cut: 0 }, ...(sendId && { sendId }) });
  view.state.bash.push(card('one'), card('two', 'send'), card('three'));
  records.drain();
  await fake.session.recordCommand(command('send'));
  const published = records.drain(), row = published.findIndex(record => record.type === 'rows'), state = published.findIndex(record => record.type === 'state' && record.bash.length === 2);
  assert.ok(row >= 0 && state > row);
  assert.deepEqual(view.state.bash.map(card => card.id), ['one', 'three']);
  await fake.session.recordCommand(command());
  assert.deepEqual([view.state.bash.map(card => card.id), kinds(view)], [['three'], ['bash', 'bash']]);
});
test('the queue has the typed text, its topic and the time when it came', async t => {
  let now = 100; t.mock.method(Date, 'now', () => now);
  const fake = await fakeSession(t, made(A), made(B)), { view } = await attached(t, fake), input = (id: string, mode: Input['mode']): Input => ({ id, mode, type: 'user', text: 'Same', modelText: 'Same, for the model', images: [], topic: A, sendId: id });
  const queue = (...inputs: Input[]) => { fake.live.queued = inputs; fake.emit({ type: 'queue', inputs }); };
  queue(input('one', 'steer')); now = 200; queue(input('one', 'steer'), input('two', 'followUp'));
  const row = { text: 'Same', attachments: [], topic: A };
  assert.deepEqual(view.own().queue, { steering: [{ id: 'one', ...row }], followUp: [{ id: 'two', ...row }] });
  assert.deepEqual(view.topicsState().topics.map(({ id, at }) => [id, at]), [[A, 200]]);
  queue(input('one', 'steer'));
  assert.deepEqual(view.topicsState().topics.map(({ id, at }) => [id, at]), [[A, 100]]);
  await view.mergeTopic(A, B);
  assert.equal(view.own().queue.steering[0].topic, B);
  queue();
  assert.deepEqual(view.topicsState().topics, []);
});
test('an input restores its archived topic and gets a name for a new one', async t => {
  const model = small(), fake = await fakeSession(t, made(A), edit(A, { type: 'archive', archived: true }));
  const { view } = await attached(t, fake, { small: model.model });
  await fake.deliver(user('For the model', 1, { topic: A, text: 'As typed' }));
  const question = await model.next(1), named = Promise.withResolvers<void>();
  assert.match(question.text, /As typed/);
  await drained(view);
  assert.equal(allTopics(view.topics)[0].archived, false);
  const stop = fake.store.follow(() => { named.resolve(); });
  question.answer('A subject'); await named.promise; stop(); await drained(view);
  assert.equal(allTopics(view.topics)[0].name, 'A subject');
  await sameAsNewLoad(view, fake);
});
test('a session without a name has the default name and no entry for it', async t => {
  const fake = await fakeSession(t), { view } = await attached(t, fake, { name: undefined });
  await view.attach(fake.session);
  assert.deepEqual([view.state.name, fake.written], ['koa', []]);
  fake.emit({ type: 'session_info_changed', name: 'Renamed' });
  assert.equal(view.state.name, 'Renamed');
});
test('an unchanged context sample does not publish again', async t => {
  const fake = await fakeSession(t), { view } = await attached(t, fake), message = answer('', 1);
  const count = fake.live.usage.mock.callCount();
  fake.emit({ type: 'turn_end', message, toolResults: [] }, settled);
  assert.equal(fake.live.usage.mock.callCount(), count + 2);
  await drained(view);
  assert.deepEqual(view.state.context, { tokens: 1, window: 100, percent: 1 });
});
test('each published state has a queued input and its topic one time, and the page stays in its chat', async t => {
  const page = { sendId: 'beta' }, cases = { prompt: page, steer: { ...page, mode: 'steer' }, 'follow up': { ...page, mode: 'followUp' }, 'old topic': { ...page, topic: A }, withdrawn: page, 'after a rebuild': page, 'sent in a rebuild': page } as const;
  for (const [name, more] of Object.entries(cases)) {
    const reply = gate(fauxAssistantMessage('One')), { session, store, events, until } = await sessionFixture(t, { replies: [reply.reply, fauxAssistantMessage('Two'), fauxAssistantMessage('Three')] });
    const topic: typeof B = 'topic' in more ? more.topic : B, states: { queued: number; rows: number; listed: number; shown: RootSelection }[] = [];
    const { view } = createTestView(t, { compose: own => {
      const { topics, merged } = view.topicsState();
      states.push({ shown: resolveSelection({ type: 'topic', topic }, topics, merged), queued: [...own.queue.steering, ...own.queue.followUp].filter(({ text }) => text === 'beta').length, rows: view.feed.items().filter(({ kind }) => kind === 'user').length - 1, listed: topics.filter(({ id }) => id === topic).length });
      return { ...compose(own), topics, merged };
    } });
    const { follow, items } = store, following = t.mock.method(store, 'follow', follow);
    await view.attach(session); await view.ensureTopic(A); await view.ensureTopic(B);
    await session.submit(prompt('alpha', 'alpha', { topic: A })); await reply.entered;
    const start = events.length, dropped: Promise<void>[] = [], submit = () => session.submit(prompt('beta', 'beta', { topic: B, ...more }));
    if (name !== 'sent in a rebuild') await submit();
    session.subscribe(event => { if (event.type === 'message_end') dropped.push(view.dropEmptyTopic(topic)); });
    if (name === 'withdrawn') await session.withdraw(['beta']);
    if (name.endsWith('a rebuild')) {
      t.mock.method(store, 'items', async () => { if (name === 'sent in a rebuild') await submit(); reply.open(); await until(event => event.type === 'agent_settled', start); return items(); });
      following.mock.calls[0].arguments[0]({ type: 'rebuilt' });
    }
    reply.open(); await until(event => event.type === 'agent_settled', start);
    await Promise.all(dropped); await drained(view);
    const seen = states.slice(states.findIndex(({ queued, rows }) => queued + rows > 0)), gone = seen.findIndex(({ queued }) => !queued);
    for (const [at, { queued, rows, listed, shown }] of seen.entries()) assert.deepEqual([queued + rows, listed, shown], name === 'withdrawn' && at >= gone ? [0, 0, { type: 'all' }] : [1, 1, { type: 'topic', topic }], `${name}: state ${at} of ${seen.length}`);
    assert.equal(allTopics(view.topics).some(row => row.id === topic), name !== 'withdrawn', name);
  }
});
test('waiting prompts leave the queue one at a time or together, each with its topic until its row is there', async t => {
  for (const followUpMode of ['one-at-a-time', 'all']) {
    const reply = gate(fauxAssistantMessage('One')), { session, events, until } = await sessionFixture(t, { settings: { followUpMode }, replies: [reply.reply, ...['Two', 'Three'].map(text => fauxAssistantMessage(text))] });
    const waits = [['beta', B], ['gamma', C]] as const, states: { queue: string[]; rows: number; listed: boolean[] }[] = [];
    const { view } = createTestView(t, { compose: own => {
      const { topics, merged } = view.topicsState();
      states.push({ queue: own.queue.followUp.map(({ text }) => text), rows: view.feed.items().filter(({ kind }) => kind === 'user').length - 1, listed: waits.map(([, topic]) => topics.some(({ id }) => id === topic)) });
      return { ...compose(own), topics, merged };
    } });
    await view.attach(session); for (const topic of [A, B, C]) await view.ensureTopic(topic);
    await session.submit(prompt('alpha', 'alpha', { topic: A })); await reply.entered;
    for (const [id, topic] of waits) await session.submit(prompt(id, id, { mode: 'followUp', topic, sendId: id }));
    const from = states.length - 1, start = events.length;
    reply.open(); await until(event => event.type === 'agent_settled', start); await drained(view);
    const seen = states.slice(from);
    for (const { queue, rows, listed } of seen) assert.deepEqual([queue, listed], [['beta', 'gamma'].slice(rows), [true, true]], followUpMode);
    assert.deepEqual([...new Set(seen.map(({ rows }) => rows))], [0, 1, 2], followUpMode);
    assert.equal(events.slice(start).filter(event => event.type === 'message_start').length, followUpMode === 'all' ? 2 : 3, followUpMode);
  }
});
test('the state of a reload is the last record of a page, and a page that connects after it gets everything', async t => {
  const reply = gate(fauxAssistantMessage('One')), { session, events, until } = await sessionFixture(t, { replies: [reply.reply] }), { view } = createTestView(t);
  await view.attach(session); await view.ensureTopic(A); await view.ensureTopic(B);
  await session.submit(prompt('alpha', 'alpha', { topic: A })); await reply.entered;
  const open = async (feed: 'openEvents' | 'openRows') => { const records = await captureFeed<RowFeedRecord>({ open: view.feed[feed] }, JSON.parse); t.after(records.close); return records; };
  const pages = [await open('openEvents'), await open('openRows')], start = events.length;
  const { ui } = view.hooks;
  view.life = { type: 'reloading' }; view.publish();
  const sent = pages.map(records => records().length);
  for (const records of pages) { const last = records().at(-1); assert.ok(last?.type === 'state' && last.life.type === 'reloading' && 'topics' in last && last.topics.length === 1); }
  const silent = (when: string) => { assert.deepEqual(pages.map(records => records().slice(sent[pages.indexOf(records)]).map(({ type }) => type)), [[], []], when); };
  await view.post('call', B, 'A post');
  await view.nameTopic(A, parseTopicName('Renamed') ?? assert.fail());
  view.feed.answer(textResult('A job ended', 'info'), A);
  reply.open(); await until(event => event.type === 'agent_settled', start); await drained(view);
  silent('before detach()');
  view.detach(); silent('at detach()');
  await session.close('reload');
  view.detach(); view.publish(); view.feed.answer(textResult('Late output', 'info'), A); ui.notify('Late notice', 'info'); view.life = { type: 'ready' };
  silent('after detach()');
  for (const records of [await open('openEvents'), await open('openRows')]) {
    const state = records().find(record => record.type === 'state'); assert.ok(state && 'topics' in state);
    assert.deepEqual([state.life.type, state.topics.map(({ id, name }) => [id, name])], ['reloading', [[A, 'Renamed'], [B, undefined]]]);
    const count = records().length; view.publish(); view.feed.answer(textResult('Later', 'info'), A); assert.equal(records().length, count);
  }
  const reset = (await open('openRows'))().find(record => record.type === 'reset');
  assert.equal(reset?.through, view.feed.items().length - 1);
  for (const text of ['alpha', 'A post']) assert.match(JSON.stringify(reset), new RegExp(text));
});
test('an attach that ends after the state of a reload keeps that life', async t => {
  const { session } = await sessionFixture(t), { view } = createTestView(t), attaching = view.attach(session);
  view.life = { type: 'reloading' }; view.publish();
  const records = await captureFeed<RowFeedRecord>({ open: view.feed.openEvents }, JSON.parse); t.after(records.close);
  const count = records().length;
  await attaching;
  assert.deepEqual([view.life.type, records().length], ['reloading', count]);
});
async function switching(t: TestContext) {
  const { view } = createTestView(t), topicsOf = new Map<string | undefined, string[]>();
  const session = async (id: string, topic = A) => {
    assert.ok(topic);
    const fixture = await sessionFixture(t, { replies: [fauxAssistantMessage(`Answer in ${id}`)] }), { store, session } = fixture, { facts, items } = store, read = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>();
    t.mock.method(store, 'facts', () => ({ ...facts(), id }));
    t.mock.method(store, 'items', async () => { asked.resolve(); await read.promise; return items(); });
    await session.commit([{ type: TOPIC, data: { topic, change: { type: 'made' } } }]);
    await session.submit(prompt(`Prompt in ${id}`, `Prompt in ${id}`, { topic })); await fixture.until(event => event.type === 'agent_settled');
    topicsOf.set(id, [topic]);
    return { session, asked: asked.promise, read: () => { read.resolve(); } };
  };
  const one = await session('one', A), two = await session('two', B), three = await session('three', C);
  one.read(); await view.attach(one.session);
  const open = async (feed: 'openEvents' | 'openRows') => { const records = await captureFeed<RowFeedRecord>({ open: view.feed[feed] }, JSON.parse); t.after(records.close); return records; };
  const pages = [await open('openEvents'), await open('openRows')], counts = pages.map(records => records().length);
  const sent = () => pages.map((records, index) => {
    const added = records().slice(counts[index]);
    for (const record of added) if (record.type === 'state' && 'topics' in record && record.life.type !== 'failed') assert.deepEqual(record.topics.map(({ id }) => id), topicsOf.get(record.sessionId), record.sessionId);
    return added.flatMap(record => record.type === 'state' ? [`${record.sessionId} ${record.life.type}`] : record.type === 'reset' ? ['reset'] : []).filter((text, at, all) => text !== all[at - 1]);
  });
  return { view, one, two, three, pages, sent, open, leave: () => { view.life = { type: 'switching' }; view.detach(); } };
}
const rowsText = (records: () => RowFeedRecord[]) => JSON.stringify(records().findLast(record => record.type === 'reset'));
test('a switch keeps the rows of the old session until the one reset of the next', async t => {
  const { view, one, two, sent, open, leave, pages } = await switching(t), old = view.hooks.ui;
  leave();
  assert.deepEqual(sent(), [['one switching'], ['one switching']]);
  const unread = pages.map(records => records().filter(({ type }) => type === 'unread').length);
  await one.session.close('switch');
  const next = view.hooks.ui;
  old.notify('Late notice', 'info'); old.setStatus('late', 'Late'); view.feed.answer(textResult('Late output', 'info'), A); view.publish(); assert.equal(await old.confirm('Late', 'dialog'), false);
  next.notify('Early notice', 'info');
  const answer = next.confirm('Trust', 'the folder'), shown = view.state.dialogs[0]; assert.ok(shown);
  for (const records of pages) { const last = records().findLast(record => record.type === 'state'); assert.deepEqual([last?.sessionId, last?.dialogs.map(({ id }) => id)], ['one', [shown.id]]); }
  view.removeDialog(shown.id, { type: 'confirmed', confirmed: true }); assert.equal(await answer, true);
  const attaching = view.attach(two.session); await two.asked;
  assert.deepEqual(sent(), [['one switching'], ['one switching']]);
  assert.deepEqual(pages.map(records => records().filter(({ type }) => type === 'unread').length), unread);
  assert.match(rowsText(await open('openRows')), /Prompt in one/);
  const { entries } = two.session.store; let between = false;
  t.mock.method(two.session.store, 'entries', async (ids: readonly number[]) => { if (!between) { between = true; old.notify('Notice before ready', 'info'); } return entries(ids); });
  two.read(); await attaching; assert.ok(between);
  assert.deepEqual(sent(), [['one switching', 'two switching', 'two ready'], ['one switching', 'two switching', 'reset', 'two ready']]);
  assert.deepEqual(view.feed.items().map(({ kind }) => kind), ['user', 'assistant']);
  assert.deepEqual(view.feed.notices.record().notices.map(({ text }) => text.text).filter(text => /notice|Late/i.test(text)).sort(), ['Early notice', 'Late notice', 'Notice before ready']);
  assert.deepEqual(view.state.statuses, {});
  assert.doesNotMatch(JSON.stringify((await open('openRows'))()), /in one/);
});
test('a second switch, before a load or in it, gives the page only whole sessions', async t => {
  for (const during of [false, true]) {
    const { view, two, three, sent, leave } = await switching(t);
    leave();
    if (during) { const attaching = view.attach(two.session); await two.asked; leave(); two.read(); await attaching; } else leave();
    three.read(); await view.attach(three.session);
    assert.deepEqual(sent(), [['one switching', 'three switching', 'three ready'], ['one switching', 'three switching', 'reset', 'three ready']]);
  }
});
test('a switch that fails clears what the page kept, and shows the notices of the next session', async t => {
  const { view, one, two, sent, open, leave, pages } = await switching(t);
  leave(); view.hooks.ui.notify('A plugin failed', 'error');
  two.session.store.items = async () => { throw Error('The disk is gone'); };
  await assert.rejects(view.attach(two.session), /disk is gone/);
  view.detach(); view.fail(Error('The disk is gone'));
  const state = pages[0]().findLast(record => record.type === 'state'); assert.ok(state && 'topics' in state);
  assert.deepEqual([state.life.type, state.topics, state.queue, view.feed.notices.record().notices.map(({ text }) => text.text)], ['failed', [], { steering: [], followUp: [] }, ['A plugin failed']]);
  assert.ok(sent().every(records => !records.includes('two switching')));
  await one.session.close('switch');
  assert.doesNotMatch(JSON.stringify((await open('openRows'))()), /Prompt in one/);
  view.life = { type: 'starting' }; view.detach();
  assert.deepEqual(view.feed.items(), []);
});
test('a switch that does not begin leaves the session as it was, with its dialogs and its records', async t => {
  const { view, one, pages, sent } = await switching(t), before = view.life, epoch = view.feed.epoch;
  view.life = { type: 'switching' }; view.publish();
  const answer = view.hooks.ui.confirm('Leave?', 'A plugin asks'), [asked] = view.state.dialogs; assert.ok(asked);
  for (const records of pages) assert.deepEqual(records().findLast(record => record.type === 'state')?.dialogs.map(({ id }) => id), [asked.id]);
  await one.session.commit([{ type: TOPIC, data: { topic: A ?? null, change: { type: 'name', name: 'Renamed', by: 'user' } } }]); view.hooks.notify('Meanwhile', 'info');
  view.removeDialog(asked.id, { type: 'confirmed', confirmed: false }); assert.equal(await answer, false);
  view.life = before; view.publish();
  assert.deepEqual(sent(), [['one switching', 'one ready'], ['one switching', 'one ready']]);
  const state = pages[0]().findLast(record => record.type === 'state'); assert.ok(state && 'topics' in state);
  assert.deepEqual([state.topics.map(({ name }) => name), state.dialogs, view.feed.epoch, view.feed.notices.record().notices.at(-1)?.text.text], [['Renamed'], [], epoch, 'Meanwhile']);
});
test('koa can end in a switch, before the next session and in its load', async t => {
  for (const loading of [false, true]) {
    const { view, two, sent, leave } = await switching(t); leave(); view.hooks.notify('Not shown', 'info');
    const attaching = loading ? view.attach(two.session) : undefined; if (loading) await two.asked;
    view.close(); two.read(); await attaching;
    assert.deepEqual(sent(), [['one switching'], ['one switching']]);
  }
});
// What an exit in this state leaves in the file. Each call of open() gives a store of its own copy, and the session of it later.
async function stored(t: TestContext, state: 'whole' | 'answer' | 'tool' | 'queue') {
  const reply = gate(fauxAssistantMessage('Cut')), inTool = Promise.withResolvers<void>();
  const hold = defineExtension({ name: 'test.hold', tools: [defineTool({ name: 'hold', description: 'hold', parameters: obj({}), execute: async (_args, _api, { abortSignal }) => {
    inTool.resolve(); await new Promise(done => { abortSignal?.addEventListener('abort', done, { once: true }); }); return { output: [] };
  } })] });
  const from = await sessionFixture(t, { extensions: [hold], replies: [fauxAssistantMessage('One'), state === 'tool' ? fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' }) : reply.reply] });
  await from.session.commit([{ type: TOPIC, data: { topic: A ?? null, change: { type: 'made' } } }]);
  await from.session.submit(prompt('first', 'first', { topic: A, sendId: 'first' })); await from.until(event => event.type === 'agent_settled');
  if (state !== 'whole') { await from.session.submit(prompt('second', 'second', { topic: A, sendId: 'second' })); await (state === 'tool' ? inTool.promise : reply.entered); }
  if (state === 'queue') await from.session.submit(prompt('third', 'third', { topic: A, sendId: 'third', mode: 'followUp' }));
  let copies = 0;
  return async () => {
    const file = join(from.dir, `${++copies}.sqlite`); for (const part of ['', '-wal']) await copyFile(from.file + part, file + part);
    const store = await openStore(file); if ('type' in store) throw Error('The file is in use');
    const { follow } = store, following = t.mock.method(store, 'follow', follow);
    return { store, rebuilt: () => { following.mock.calls[0].arguments[0]({ type: 'rebuilt' }); },
      open: () => sessionFixture(t, { extensions: [hold], waits: true, plan: { store }, replies: [fauxAssistantMessage('Next'), fauxAssistantMessage('Last')] }) };
  };
}
async function shownPages(t: TestContext, view: View) {
  const open = async (feed: 'openEvents' | 'openRows') => { const records = await captureFeed<RowFeedRecord>({ open: view.feed[feed] }, JSON.parse); t.after(records.close); return records; };
  const pages = [await open('openEvents'), await open('openRows')] as const, start = pages.map(records => records().length);
  return { states: () => pages[0]().slice(start[0]).flatMap(record => record.type === 'state' && 'topics' in record ? [record] : []), resets: () => pages[1]().slice(start[1]).filter(({ type }) => type === 'reset').length };
}
const whole = (view: View) => ({ life: view.life.type, turn: view.state.turn?.from, queue: view.own().queue.followUp.map(({ id }) => id), topics: view.topicsState().topics.map(({ id }) => id), statuses: view.root.value,
  items: view.feed.items().map(({ kind, topic, final, error, role, stored }) => ({ kind, topic, final, error, role, stored })) });
for (const state of ['whole', 'answer', 'tool', 'queue'] as const) for (const change of ['nothing', 'a rebuilt index', 'entries']) test(`a shown store that gets its session equals an attach alone: ${state}, ${change} between`, async t => {
  const rebuild = change === 'a rebuilt index';
  const copy = await stored(t, state), one = await copy(), two = await copy(), { view } = createTestView(t), { view: alone } = createTestView(t), page = await shownPages(t, view);
  await view.show(one.store);
  const [first] = page.states(); assert.ok(first);
  assert.deepEqual([page.states().length, page.resets(), first.life.type, first.sessionId, first.topics.map(({ id }) => id), first.turn], [1, 1, 'starting', 'session-1', [A], undefined]);
  await assert.rejects(view.nameTopic(A ?? assert.fail(), parseTopicName('No') ?? assert.fail()), /session changed/);
  view.hooks.ui.notify('Before the session', 'info'); alone.hooks.ui.notify('Before the session', 'info');
  const opened = await one.open();
  const other = await two.open();
  if (rebuild) one.rebuilt();
  if (change === 'entries') for (const { session } of [opened, other]) {
    await session.recordCommand({ ...command('between'), topic: B });
    await session.append('test.note', null, 'A note');
    await session.commit([{ type: TOPIC, data: { topic: A ?? null, change: { type: 'name', name: 'Named', by: 'user' } } }]);
  }
  await view.attach(opened.session);
  assert.equal(page.resets(), rebuild ? 2 : 1);
  assert.equal(view.feed.notices.record().notices.filter(({ text }) => text.text === 'Before the session').length, 1);
  await alone.attach(other.session);
  assert.deepEqual([view.state.turn?.from, view.own().queue.followUp.map(({ id }) => id)], [state === 'whole' ? undefined : 2, state === 'queue' ? ['third'] : []]);
  assert.deepEqual(whole(view), whole(alone));
  assert.deepEqual(await pageRows(view), await pageRows(alone));
  for (const { session } of [opened, other]) session.resume();
  if (state !== 'whole') await Promise.all([opened, other].map(({ until }) => until(event => event.type === 'agent_settled')));
  await drained(view); await drained(alone);
  assert.deepEqual(whole(view), whole(alone));
  assert.deepEqual(await pageRows(view), await pageRows(alone));
  await sameAsNewLoad(view, one);
  assert.equal(page.resets(), rebuild ? 2 : 1);
});
test('a session, a detach or a second store can come while the rows of a shown store load', async t => {
  const copy = await stored(t, 'answer');
  for (const next of ['attach', 'store', 'detach'] as const) {
    const one = await copy(), two = await copy(), { items } = one.store, read = Promise.withResolvers<void>(), { view } = createTestView(t), page = await shownPages(t, view);
    t.mock.method(one.store, 'items', async () => { const rows = await items(); await read.promise; return rows; });
    const showing = view.show(one.store);
    if (next === 'detach') view.detach();
    const { store, open } = next === 'attach' ? one : two, showed = next === 'attach' ? undefined : view.show(store), opened = await open(), attaching = view.attach(opened.session);
    read.resolve(); await Promise.all([showing, showed, attaching]);
    const { view: alone } = createTestView(t); await alone.attach(opened.session);
    assert.deepEqual([whole(view), await pageRows(view)], [whole(alone), await pageRows(alone)], next);
    if (next !== 'detach') assert.equal(page.resets(), 1, next);
  }
});
test('a store that is shown but does not open keeps its rows, and another show replaces them', async t => {
  const copy = await stored(t, 'whole');
  for (const life of ['starting', 'switching'] as const) {
    const [old, one, two] = [await copy(), await copy(), await copy()], { view } = createTestView(t);
    if (life === 'switching') { await view.attach((await old.open()).session); view.life = { type: life }; view.detach(); }
    const page = await shownPages(t, view);
    await view.show(one.store);
    assert.deepEqual([page.resets(), page.states().map(({ life }) => life.type)], [1, [life]]);
    view.detach(); await one.store.storage.close(BACKGROUND_CONTEXT); view.fail(Error('The session cannot open'));
    const failed = page.states().at(-1); assert.ok(failed);
    assert.deepEqual([failed.life.type, failed.topics.map(({ id }) => id), view.feed.items().map(({ kind }) => kind), page.resets()], ['failed', [A], ['user', 'assistant'], 1]);
    view.life = { type: 'starting' }; view.detach();
    assert.deepEqual(view.feed.items(), []);
    await view.show(two.store);
    assert.deepEqual(view.feed.items().map(({ kind }) => kind), ['user', 'assistant']);
  }
});
test('a detach ends when no directory can be made, and only the images are missing until there is space again', async t => {
  const fake = await fakeSession(t, made(A), piDraft({ role: 'user', content: [{ type: 'image', data: 'eA==', mimeType: 'image/png' }], timestamp: 1 }, { topic: A })), { view } = createTestView(t);
  const dir = view.state.home, written: string[] = [];
  t.mock.method(process.stderr, 'write', (text: string) => { written.push(text); return true; });
  const image = async () => { await view.feed.historyEntries('all'); return view.feed.imageFile('0.0', { epoch: view.feed.epoch, revision: 0 }); };
  await view.attach(fake.session);
  assert.equal((await image()).size, 1);
  rmSync(dir, { recursive: true }); writeFileSync(dir, '');
  view.life = { type: 'picking' }; view.detach();
  assert.deepEqual([view.feed.items(), view.state.dialogs, [...allTopics(view.topics)]], [[], [], []]);
  written.length = 0;
  for (const text of ['The disk is full', 'The disk is full', 'Another reason']) view.fail(Error(text));
  assert.deepEqual(written, ['koa: The disk is full\n', 'koa: Another reason\n']);
  view.life = { type: 'starting' };
  await view.show(fake.store); await view.attach(fake.session);
  assert.equal(view.life.type, 'ready');
  await assert.rejects(image());
  rmSync(dir); view.life = { type: 'picking' }; view.detach();
  await view.show(fake.store); await view.attach(fake.session);
  assert.equal((await image()).size, 1);
});
test('a switch between a shown store and its session gives the page only whole sessions', async t => {
  const copy = await stored(t, 'whole');
  for (const life of ['starting', 'switching'] as const) for (const fails of [false, true]) {
    const [one, two] = [await copy(), await copy()], { facts, items } = two.store, { view } = createTestView(t), page = await shownPages(t, view), read = Promise.withResolvers<void>();
    t.mock.method(two.store, 'facts', () => ({ ...facts(), id: 'session-2' }));
    await view.show(one.store);
    view.life = { type: life }; view.detach(); await one.store.storage.close(BACKGROUND_CONTEXT);
    t.mock.method(two.store, 'items', async () => { await read.promise; if (fails) throw Error('The disk is gone'); return (await items()).slice(0, 1); });
    t.mock.method(two.store, 'topics', async () => ({ rows: [], floors: [] }));
    const showing = view.show(two.store), answer = view.hooks.ui.confirm('Trust', 'the folder'), [dialog] = view.state.dialogs;
    view.removeDialog(dialog.id, { type: 'confirmed', confirmed: true }); assert.equal(await answer, true);
    read.resolve();
    if (fails) { await assert.rejects(showing, /disk is gone/); view.detach(); view.fail(Error('The disk is gone')); }
    else { await showing; await view.attach((await two.open()).session); }
    for (const { sessionId, topics } of page.states()) assert.deepEqual(topics.map(({ id }) => id), sessionId === 'session-1' ? [A] : [], `${life}, ${fails}`);
    assert.deepEqual([page.states().at(-1)?.life.type, page.states().at(-1)?.sessionId, view.feed.items().length], fails ? ['failed', 'session-2', 0] : ['ready', 'session-2', 1]);
    if (!fails) assert.equal(page.resets(), 2);
  }
});
test('after a shown store failed to open, a request for its older rows is an error', async t => {
  const store = await storeFixture(t, made(A), ...Array.from({ length: 300 }, (_, at) => user(`Message ${at}`, at + 1, { topic: A }))), { view } = createTestView(t);
  await shownPages(t, view); await view.show(store);
  t.mock.method(store, 'entries', async () => { throw Error('The store is closed'); });
  view.detach(); view.fail(Error('The session cannot open'));
  assert.equal(view.feed.items().length, 300);
  await assert.rejects(view.feed.rowsPage({ type: 'topic', topic: A ?? assert.fail() }, 100), /store is closed/);
});
test('a reload in a switch is the last record of the page, with the topics of the old session', async t => {
  const { view, two, sent, leave } = await switching(t), last = ['one switching', 'one reloading'];
  leave(); view.life = { type: 'reloading' }; view.publish();
  assert.deepEqual(sent(), [last, last]);
  two.read(); await view.attach(two.session);
  assert.deepEqual([sent(), view.life.type], [[last, last], 'reloading']);
});
test('a detach for another reason clears the page', async t => {
  const fake = await fakeSession(t, made(A), user('In A', 1, { topic: A })), { view } = await attached(t, fake);
  const records = await captureFeed<RowFeedRecord>({ open: view.feed.openRows }, JSON.parse); t.after(records.close);
  view.life = { type: 'picking' }; view.detach();
  const state = records().findLast(record => record.type === 'state');
  assert.ok(state && 'topics' in state);
  assert.deepEqual([state.life.type, state.topics, view.feed.items()], ['picking', [], []]);
});
test('the queue of a page has no prompt of an extension', async t => {
  const reply = gate(fauxAssistantMessage('One')), { session, events, until } = await sessionFixture(t, { replies: [reply.reply, fauxAssistantMessage('Two')] }), { view } = createTestView(t);
  await view.attach(session);
  await session.submit(prompt('alpha')); await reply.entered;
  const turn = view.state.turn; assert.ok(turn);
  assert.deepEqual([turn.from, view.feed.items().filter(({ kind }) => kind !== 'retopic').map(({ kind }) => kind)], [0, ['user']]);
  await session.submit(prompt('extension', 'extension', { mode: 'steer' })); await session.submit(prompt('page', 'page', { mode: 'steer', sendId: 'page' }));
  assert.deepEqual([session.queued.map(({ id }) => id), view.own().queue.steering.map(({ id }) => id)], [['extension', 'page'], ['page']]);
  const start = events.length; reply.open(); await until(event => event.type === 'agent_settled', start);
  assert.deepEqual([view.own().queue.steering, view.feed.items().filter(({ kind }) => kind === 'user').length], [[], 3]);
});
test('a queued steer from a peer gets one row and makes no topic', async t => {
  const reply = gate(fauxAssistantMessage('One')), { session, events, until } = await sessionFixture(t, { replies: [reply.reply, fauxAssistantMessage('Two')] }), states: { queued: number; reports: number; listed: number }[] = [];
  const { view } = createTestView(t, { compose: own => {
    states.push({ queued: own.queue.steering.length + own.queue.followUp.length, reports: view.feed.items().filter(({ kind }) => kind === 'agent').length, listed: view.topicsState().topics.length });
    return { ...compose(own), ...view.topicsState() };
  } });
  await view.attach(session); await view.ensureTopic(A);
  await session.submit(prompt('alpha', 'alpha', { topic: A })); await reply.entered;
  const from = states.length, start = events.length;
  await session.submit({ type: 'custom', id: 'report', mode: 'followUp', unfiled: true, customType: 'ko-message', content: 'From a peer', display: true, details: { agent: { name: 'peer', session: 'peer' }, body: 'From a peer', inbound: { form: 'steer' } } });
  reply.open(); await until(event => event.type === 'agent_settled', start); await drained(view);
  const seen = states.slice(from);
  assert.deepEqual(seen, seen.toSorted((a, b) => a.reports - b.reports || a.listed - b.listed));
  assert.deepEqual([seen[0], seen.at(-1)], [{ queued: 0, reports: 0, listed: 1 }, { queued: 0, reports: 1, listed: 1 }]);
});
test('the session stats count the messages of the session and have its context', async t => {
  const { view, session, store } = await realSession(t), { userMessages, assistantMessages, toolCalls, toolResults, totalMessages, tokens, contextUsage, sessionFile, sessionId } = await view.sessionStats(), usage = await session.usage();
  assert.deepEqual([userMessages, assistantMessages, toolCalls, toolResults, totalMessages], [2, 2, 0, 0, 4]);
  assert.deepEqual([sessionFile, sessionId, tokens], [store.facts().file, store.facts().id, usage.total]);
  assert.deepEqual([contextUsage?.tokens, contextUsage?.contextWindow], [usage.tokens, usage.window]);
});
test('root status keeps the latest visible message through work, errors and a new load', async t => {
  const fake = await fakeSession(t), { view, statuses } = await attached(t, fake, { root: undefined });
  await fake.deliver(user('\n## **User** request\nDetails', 1));
  fake.emit({ type: 'agent_start' }, { type: 'compaction_start', reason: 'manual' });
  assert.deepEqual(statuses.at(-1), ['working', 'User request']);
  fake.emit(cancelled, settled);
  for (const [message, expected] of [
    [answer([{ type: 'toolCall', id: 'call', name: 'read', arguments: {} }], 2, 'toolUse'), ['done', 'User request']],
    [answer('\n \n## **Ready** with `code`\nMore', 3), ['done', 'Ready with code']],
    [{ ...answer([], 4, 'error'), errorMessage: '**Provider** failed' }, ['error', 'Ready with code']],
  ] as const) {
    fake.emit({ type: 'agent_start' }); await fake.end(message); fake.emit(expected[0] === 'error' ? failure('model_error', '**Provider** failed') : settled);
    assert.deepEqual(statuses.at(-1), expected);
  }
  fake.emit({ type: 'agent_start' }, settled, { type: 'compaction_start', reason: 'manual' }, { type: 'compaction_end', reason: 'manual', result: undefined, aborted: false, willRetry: false, errorMessage: '**Compaction** failed' });
  assert.deepEqual(statuses.at(-1), ['error', 'Ready with code']);
  await fake.deliver(user('Next **request**\nMore', 5));
  await fake.deliver(user('/command arguments', 6));
  assert.deepEqual(statuses.at(-1), ['error', 'Next request']);
  await view.attach(fake.session);
  assert.deepEqual(statuses.at(-1), ['idle', 'Next request']);
  await fake.end(answer([{ type: 'text', text: 'First block' }, { type: 'text', text: 'Last block' }], 7));
  await view.attach(fake.session);
  assert.deepEqual(statuses.at(-1), ['idle', 'Last block']);
});

test('a wait for the first page that ends does not end a later one', async t => {
  const { view } = createTestView(t), open = async () => { const page = await captureFeed<RowFeedRecord>({ open: view.feed.openRows }, JSON.parse); t.after(page.close); return page; };
  const one = await open(), first = view.feed.pageHasRows();
  one(); one.close();
  let ended = false;
  const second = view.feed.pageHasRows().then(() => { ended = true; });
  await first;
  assert.equal(ended, false);
  (await open())();
  await second;
});

const listed = (view: View) => {
  const { read, notices } = view.feed.notices.record();
  return [read, notices.map(({ source, level, text }) => [source, level, text.text])];
};

test('an error before the session stays unread, and a summary of the session is read', async t => {
  const fake = await fakeSession(t, compactionDraft('What came before', 1)), { view } = createTestView(t);
  view.hooks.ui.notify('No trust', 'error');
  await view.attach(fake.session);
  assert.deepEqual(listed(view), [1, [['compaction', undefined, 'compacted · What came before'], ['koa', 'error', 'No trust']]]);
});

for (const root of [true, false]) test(`the list of ${root ? 'a root' : 'a subagent'} gets what is of the session and not what is of a chat`, async t => {
  const fake = await fakeSession(t, made(A)), { view } = await attached(t, fake, root ? {} : { root: undefined });
  const custom = (customType: string, content: string, more: { display?: boolean; details?: { topic: string } } = {}) => messageDraft({ customType, content, display: true, ...more }, 2);
  view.hooks.ui.notify('From a hook', 'warning');
  view.feed.answer(textResult('An answer in a topic', 'info'), A);
  view.feed.answer(textResult('An answer with no topic', 'info'));
  await fake.deliver(compactionDraft('Cut', 2), custom('branch_summary', 'Left branch'), custom('test.note', 'A note'), custom('koa.continued', 'Continues'),
    custom('test.topic', 'Of a topic', { details: { topic: A } }), custom('test.hidden', 'Hidden', { display: false }));
  assert.deepEqual(listed(view), [0, [['koa', 'warning', 'From a hook'], ...root ? [['koa', undefined, 'An answer with no topic']] : [],
    ['compaction', undefined, 'compacted · Cut'], ['koa', undefined, 'branch · Left branch'],
    ...root ? [['test.note', undefined, 'A note'], ['koa', undefined, 'Continues']] : []]]);
});

test('a compaction that failed or was cancelled is in the list', async t => {
  const fake = await fakeSession(t), { view } = await attached(t, fake);
  fake.emit({ type: 'compaction_start', reason: 'manual' }, { type: 'compaction_end', reason: 'manual', result: undefined, aborted: false, willRetry: false, errorMessage: 'Summarization failed' });
  fake.emit({ type: 'compaction_start', reason: 'manual' }, cancelled);
  assert.deepEqual(listed(view), [0, [['compaction', 'error', 'compaction · Summarization failed'], ['compaction', undefined, 'compaction cancelled']]]);
});

test('each subscribe gets the whole list after the unread posts, and a change reaches each feed', async t => {
  const fake = await fakeSession(t, made(A), user('Input', 1, { topic: A })), { view } = await attached(t, fake);
  view.hooks.ui.notify('One', 'info');
  const first = await captureFeed<RowFeedRecord>({ open: view.feed.openRows }, JSON.parse); t.after(first.close);
  const reset = first().find(record => record.type === 'reset'); assert.ok(reset);
  const resumed = await captureFeed<RowFeedRecord, { epoch: string; version: number }>({ open: view.feed.openRows }, JSON.parse, { epoch: reset.epoch, version: reset.version }); t.after(resumed.close);
  const events = await captureFeed<RowFeedRecord>({ open: view.feed.openEvents }, JSON.parse); t.after(events.close);
  const opening = (records: RowFeedRecord[]) => records.map(record => record.type === 'notices' ? `notices ${record.reset} ${record.notices.length}` : record.type);
  assert.deepEqual(opening(first()), ['state', 'unread', 'notices true 1', 'reset']);
  assert.deepEqual(opening(resumed()), ['state', 'unread', 'notices true 1', 'resume']);
  assert.deepEqual(opening(events()), ['state', 'unread', 'notices true 1']);
  for (const records of [first, resumed, events]) records.drain();
  view.hooks.ui.notify('Two', 'info');
  for (const records of [first, resumed, events]) assert.deepEqual(opening(records.drain().filter(({ type }) => type === 'notices')), ['notices false 1']);
});

test('a summary that was stored without its list comes at the next load', async t => {
  const first = await sessionFixture(t), { view } = createTestView(t);
  await view.attach(first.session);
  view.hooks.ui.notify('Makes the document', 'info');
  view.detach();
  const next = await first.reopen(), conversation = await conversationOf(next.session);
  await conversation.commit(async tx => { await tx.appendEntry(conversation.id, compactionDraft('Lost', 5)); }, BACKGROUND_CONTEXT);
  const again = createTestView(t);
  await again.view.attach(next.session);
  assert.deepEqual(listed(again.view), [0, [['compaction', undefined, 'compacted · Lost'], ['koa', undefined, 'Makes the document']]]);
});

test('a save of the list that fails ends the session, and is no notice', async t => {
  const fake = await sessionFixture(t), { view } = createTestView(t);
  await view.attach(fake.session);
  fake.store.storage.commit = () => Promise.reject(Error('disk full'));
  view.hooks.ui.notify('Before the failure', 'error');
  await fake.until(event => event.type === 'failed');
  assert.deepEqual([view.life.type, fake.notices], ['failed', []]);
  assert.match(view.life.type === 'failed' ? view.life.message : '', /disk full/);
  assert.deepEqual(listed(view), [0, [['koa', 'error', 'Before the failure']]]);
  const later = t.mock.method(fake.session.harness, 'commit');
  view.hooks.ui.notify('After the failure', 'error');
  assert.equal(later.mock.callCount(), 0);
});

test('a compaction that fails after a switch is not in the list of the next session', async t => {
  const one = await fakeSession(t), two = await fakeSession(t), { view } = await attached(t, one);
  // As /compact of koa-main.ts keeps and ends it.
  const request = { ended: false };
  view.compactRequest = request;
  one.emit({ type: 'compaction_start', reason: 'manual' });
  view.life = { type: 'switching' }; view.detach();
  await view.attach(two.session);
  if (!request.ended) view.finishCompaction({ type: 'failed', message: 'the session is closed' });
  assert.deepEqual(listed(view), [0, []]);
});

test('a summary that only a rebuild of the index brings is in the list, also after a later one', async t => {
  const fake = await fakeSession(t, made(A)), { view } = await attached(t, fake);
  const [lost] = await fake.store.append(compactionDraft('Lost', 1));
  fake.store.rebuilt();
  await drained(view);
  fake.emit({ type: 'entry', entry: lost });
  await fake.deliver(compactionDraft('Later', 2));
  assert.deepEqual(listed(view), [0, [['compaction', undefined, 'compacted · Lost'], ['compaction', undefined, 'compacted · Later']]]);
});

for (const root of [true, false]) test(`a text that an extension appends is ${root ? 'in the list and in no chat' : 'a step of the chat'}`, async t => {
  const fake = await fakeSession(t, made(A)), { view } = await attached(t, fake, root ? {} : { root: undefined });
  await fake.deliver(messageDraft({ customType: 'test.note', content: 'A note', display: true }, 2));
  assert.deepEqual([kinds(view).filter(kind => kind === 'notice' || kind === 'unshown'), listed(view)[1]], root ? [['unshown'], [['test.note', undefined, 'A note']]] : [['notice'], []]);
});

test('a turn that a failed compaction ends shows its error in its topic, and a manual /compact does not', async t => {
  const fake = await fakeSession(t, made(A)), { view } = await attached(t, fake);
  const failed: SessionEvent = { type: 'compaction_end', reason: 'manual', result: undefined, aborted: false, willRetry: false, errorMessage: 'No summary' };
  fake.emit({ type: 'agent_start' });
  await fake.deliver(user('Work', 10, { topic: A }));
  fake.emit({ type: 'compaction_start', reason: 'manual' }, failed, failure('model_error', 'Context overflow', true));
  assert.deepEqual(await problems(view), [[A, 'error', 'Context overflow']]);
  fake.emit({ type: 'compaction_start', reason: 'manual' }, failed);
  assert.deepEqual(await problems(view), [[A, 'error', 'Context overflow']]);
});

test('the output limit of a session fails the turn of the newest input', async t => {
  const fake = await fakeSession(t, made(A), user('Work', 10, { topic: A })), { view } = await attached(t, fake);
  const stopped: unknown = Reflect.get(view, 'stopped');
  assert.equal(typeof stopped, 'function');
  view.stopped('The model reached its output limit');
  assert.deepEqual([await problems(view), listed(view)[1]], [[[A, 'error', 'The model reached its output limit']], []]);
});

// A page of a reader on the row feed, as koa-main opens it.
async function pageOf(t: TestContext, view: View, reader?: string) {
  const { subscriber, take, close } = queueFeed(new AbortController().signal), records: RowFeedRecord[] = [];
  t.after(close);
  if (reader !== undefined) { subscriber.reader = reader; view.join(reader); await drained(view); }
  await view.feed.openRows(subscriber, 'root');
  const read = () => { for (let json = take(); json !== undefined; json = take()) records.push(JSON.parse(json)); return records; };
  return {
    unread: () => read().findLast(record => record.type === 'unread')?.topics.map(row => [row.topic, row.count]),
    threads: () => read().findLast(record => record.type === 'reset')?.threads ?? [],
  };
}
const floorOf = (at: number, person?: string) => customDraft('koa.seen', { type: 'floor', at, ...(person && { person }) }, 1);
const postedAt = (call: string, topic: string, at: number) => customDraft(MESSAGE, { type: 'post', call, topic, at, message: call }, at);
const seenTo = (topic: string, at: number, person?: string) => customDraft('koa.seen', { type: 'topics', times: [{ topic, at }], ...(person && { person }) }, 1);

test('a topic that one reader reads stays unread for the others', async t => {
  const fake = await fakeSession(t, made(A), floorOf(0)), { view } = await attached(t, fake);
  const [ana, second] = [await pageOf(t, view, 'ana'), await pageOf(t, view, 'ana')], owner = await pageOf(t, view), ben = await pageOf(t, view, '__proto__');
  await view.post('one', A, 'First');
  await view.acceptSeen([{ topic: A, at: Date.now() }], 'ana');
  assert.deepEqual([ana.unread(), second.unread(), ben.unread(), owner.unread()], [[], [], [[A, 1]], [[A, 1]]]);
  assert.deepEqual(view.readers, ['ana', '__proto__']);
  await sameAsNewLoad(view, fake);
});
test('a new reader starts with everything read, also after a reopen', async t => {
  const fake = await fakeSession(t, made(A), floorOf(0), postedAt('old', A, 10)), { view } = await attached(t, fake);
  const page = await pageOf(t, view, 'ana');
  assert.deepEqual([page.unread(), seenAt(view.topics, A, 'ana')], [[], 10]);
  await view.post('new', A, 'Later');
  assert.deepEqual(page.unread(), [[A, 1]]);
  const written = fake.written.length, again = (await attached(t, fake)).view, reopened = await pageOf(t, again, 'ana');
  assert.deepEqual([reopened.unread(), seenAt(again.topics, A, 'ana'), fake.written.length], [[[A, 1]], 10, written]);
});
test('merge and move treat each reader by their own marks', async t => {
  const load = async (...drafts: EntryDraft[]) => (await attached(t, await fakeSession(t, made(A), made(B), floorOf(0), floorOf(0, 'ana'), floorOf(0, 'ben'), ...drafts))).view;
  const posts = [postedAt('a', A, 30), postedAt('b', B, 20)];
  const merged = await load(...posts, seenTo(A, 30), seenTo(B, 20), seenTo(B, 40, 'ana'), seenTo(A, 30, 'ben'));
  await merged.mergeTopic(A, B);
  assert.deepEqual([undefined, 'ana', 'ben'].map(reader => seenAt(merged.topics, B, reader)), [30, 29, 0]);
  const moved = await load(...posts, seenTo(A, 30, 'ana'), seenTo(B, 20, 'ana'), seenTo(A, 30, 'ben'));
  await moved.moveMessage(moved.feed.epoch, 0, B);
  assert.deepEqual([undefined, 'ana', 'ben'].map(reader => [seenAt(moved.topics, A, reader), seenAt(moved.topics, B, reader)]), [[0, 0], [30, 30], [30, 0]]);
});
test('a thread holds a post that only a connected reader has not read, and the owner does not see it as unread', async t => {
  const fake = await fakeSession(t, made(A), floorOf(0), floorOf(0, 'ana'), postedAt('a', A, 10), postedAt('b', A, 20), seenTo(A, 20)), { view } = await attached(t, fake);
  const posts = (page: Awaited<ReturnType<typeof pageOf>>) => page.threads().flatMap(thread => thread.rows);
  const alone = await pageOf(t, view);
  assert.equal(posts(alone).length, 1);
  await pageOf(t, view, 'ana');
  const owner = await pageOf(t, view), thread = owner.threads()[0];
  assert.equal(thread.rows.length, 2);
  assert.equal(threadRows(thread, () => false).length, 1);
});

const olga = { login: 'olga', name: 'Olga Öst', owner: true }, anaLind = { login: 'ana', name: 'Ana Lind', owner: false };
const noticed = (view: View) => view.feed.notices.record().notices.map(notice => notice.text.text);

const actedOn = async (t: TestContext, ...readers: EntryDraft[]) => {
  const fake = await fakeSession(t, made(A), made(B), made(C), user('In A', 1, { topic: A }), ...readers);
  const { view } = await attached(t, fake, { owner: () => olga });
  const hidden = async () => (await fake.notices()).map(notice => String(notice.content).replace(/^\[[^\]]*\] /, '').split(' ').slice(0, 2).join(' '));
  return { view, hidden };
};
const topicActions = async (view: View, renamer: typeof olga) => {
  const name = parseTopicName('New'); assert.ok(name && A && B && C);
  await view.nameTopic(A, name, renamer);
  await view.archiveTopic(A, true);
  await view.archiveTopic(A, false, false, olga);
  await view.moveMessage(view.feed.epoch, 0, B, renamer);
  await view.mergeTopic(B, C, olga);
};

test('an owner alone does the topic actions: no line, and the model hears of the user', async t => {
  const { view, hidden } = await actedOn(t);
  await topicActions(view, olga);
  view.acted(olga, 'stopped the turn');
  view.acted(undefined, 'stopped the turn');
  assert.deepEqual([noticed(view), await hidden()], [[], ['The user', 'The user', 'The user', 'The user', 'The user']]);
});
test('in a session with a reader the list and the model are told who did each topic action', async t => {
  const { view, hidden } = await actedOn(t, floorOf(0, 'ana'));
  await topicActions(view, anaLind);
  assert.deepEqual(noticed(view), ['Ana renamed the topic "New topic" to "New"', 'Olga archived the topic "New"', 'Olga restored the topic "New"', 'Ana moved a message to the topic "New topic"', 'Olga merged the topic "New topic" into "New topic"']);
  assert.deepEqual(await hidden(), ['Ana Lind', 'Olga Öst', 'Olga Öst', 'Ana Lind', 'Olga Öst']);
});
