import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRecord } from './text.ts';
import { realFixture, posted, savedSession } from './koa-program-fixture.ts';
import { MESSAGE, TOPIC } from './koa-topics.ts';
import { branch, reopen } from './testdata/topic-program.ts';
import { lastOf, ofType } from './koa-agent-fixture.ts';
import { parseTopicId } from './records.ts';
import type { RowModel } from './row-client.ts';
import type { WireRow } from './koa-records.ts';

const A = 'aaaaaaaa', B = 'bbbbbbbb', C = 'cccccccc';
type App = Awaited<ReturnType<typeof realFixture>>;
const file = (app: App) => { const path = lastOf(app.records(), 'state').sessionFile; assert.ok(path); return path; };
const seen = async (app: App) => (await branch(app)).flatMap(entry => entry.type === 'custom' && entry.customType === 'koa.seen' ? [entry.data] : []);
const report = (topic: string, at: number) => ({ topics: [{ topic, at }] });
const send = (app: App, text: string, topic = A) => app.call('prompt', { topic, text, mode: 'prompt', attachments: [] });
const posts = (model: RowModel, name = A) => {
  const topic = parseTopicId(name); assert.ok(topic);
  return (model.scopes.get(topic)?.list.rows ?? []).filter((row): row is Extract<WireRow, { kind: 'text' }> => row.kind === 'text' && row.post !== undefined);
};
async function post(app: App, text: string, topic = A, answer = text) {
  const cursor = app.count();
  assert.equal((await send(app, text, topic)).status, 200);
  const started = await app.until(ofType('state', record => !!record.turn), cursor);
  await app.until(ofType('state', record => !record.turn), app.records().indexOf(started) + 1);
  const row = await app.untilRows(model => posts(model, topic).find(row => row.final && row.text === answer));
  assert.ok(row.kind === 'text' && row.post);
  const stored = (await branch(app)).findLast(entry => entry.type === 'custom' && entry.customType === 'koa.message' && isRecord(entry.data) && typeof entry.data.call === 'string');
  assert.ok(stored?.type === 'custom' && isRecord(stored.data) && typeof stored.data.call === 'string');
  assert.equal(row.at, stored.data.at);
  assert.equal(row.post.at, row.at);
  return { ...row, seq: row.item, call: stored.data.call };
}
const unread = ofType('unread');
const topics = (app: App) => lastOf(app.records(), 'unread').topics;

test('root streams share read times across reports and a new load', async t => {
  const app = await realFixture(t, {
    replies: [...posted(A, 'one'), ...posted(A, 'two')],
  });
  const peer = await app.subscribe(lastOf(app.records(), 'state').view.id);
  await peer.until(ofType('reset'));
  assert.deepEqual(peer.records().slice(-3).map(record => record.type), ['unread', 'notices', 'reset']);
  assert.equal((await app.call('seen', { sessionId: 'stale', topics: [] })).status, 500);
  assert.equal((await app.call('seen', report(A, -1))).status, 500);
  const first = await post(app, 'first', A, 'one');
  const root = await app.until(ofType('unread', row => row.topics.length));
  assert.deepEqual(root.topics, [{ topic: A, at: 0, count: 1, first: first.seq, newest: first.at }]);
  assert.deepEqual(await peer.until(ofType('unread', row => row.topics.length)), root);
  const start = app.count(), remote = peer.records().length;
  assert.equal((await peer.call('seen', report(A, first.at))).status, 200);
  assert.deepEqual((await app.until(unread, start)).topics, []);
  assert.deepEqual((await peer.until(unread, remote)).topics, []);
  assert.equal((await app.call('seen', report(A, first.at))).status, 200);
  assert.equal((await app.call('seen', report(A, first.at - 1))).status, 200);
  assert.deepEqual((await seen(app)), [{ type: 'floor', at: 0 }, { type: 'topics', times: [{ topic: A, at: first.at }] }]);
  const second = await post(app, 'second', A, 'two');
  const { reset: snapshot } = await reopen(app);
  assert.notEqual(snapshot.epoch, root.epoch);
  const restored = posts(app.readRows()).find(row => row.text === second.text && row.at === second.at);
  assert.ok(restored);
  const restoredUnread = { type: 'unread', epoch: snapshot.epoch, topics: [{ topic: A, at: first.at, count: 1, first: restored.item, newest: second.at }] };
  assert.deepEqual(app.records()[app.records().indexOf(snapshot) - 1], restoredUnread);
  const page = await app.call('rows', { type: 'page', scope: { type: 'topic', topic: A }, before: Number.MAX_SAFE_INTEGER });
  assert.equal(page.status, 200);
  const { epoch, version } = await page.json();
  await app.untilRows(model => model.epoch === epoch && model.version === version ? true : undefined);
  const catchup = await app.subscribe(lastOf(app.records(), 'state').view.id, { epoch, version });
  await catchup.until(ofType('resume'));
  assert.deepEqual(lastOf(catchup.records(), 'unread'), restoredUnread);
  assert.deepEqual(catchup.records().slice(0, 3).map(record => record.type), ['hello', 'state', 'unread']);
});

test('reports clamp to posts, and chained merges lower the read time only for unread source posts', async t => {
  const D = 'dddddddd';
  const app = await realFixture(t, { replies: [...posted(A, 'read A'), ...posted(B, 'read B'), ...posted(C, 'read C'), ...posted(C, 'unread C'), ...posted(B, 'marker'), ...posted(B, 'unread B'), ...posted(D, 'read D')] });
  const readA = await post(app, 'read A');
  await post(app, 'read B', B);
  const readC = await post(app, 'read C', C), unreadC = await post(app, 'unread C', C);
  const marker = await post(app, 'marker', B);
  const read = app.count();
  assert.equal((await app.call('seen', { topics: [...report(A, readA.at).topics, ...report(C, readC.at).topics, ...report(B, marker.at + 100000).topics, ...report(D, marker.at).topics] })).status, 200);
  assert.deepEqual((await app.until(unread, read)).topics, [{ topic: C, at: readC.at, count: 1, first: unreadC.seq, newest: unreadC.at }]);
  assert.deepEqual((await seen(app)).at(-1), { type: 'topics', times: [{ topic: A, at: readA.at }, { topic: C, at: readC.at }, { topic: B, at: marker.at }] });
  const move = app.count();
  assert.equal((await app.call('topicsTurn', { epoch: lastOf(app.records(), 'unread').epoch, seq: marker.seq, topic: C })).status, 200);
  const source = [{ topic: C, at: readC.at, count: 2, first: unreadC.seq, newest: marker.at }];
  assert.deepEqual((await app.until(unread, move)).topics, source);
  const unreadB = await post(app, 'unread B', B);
  const merge = app.count(), count = (await seen(app)).length;
  assert.equal((await app.call('topicsMerge', { from: A, into: B })).status, 200);
  await app.until(ofType('state'), merge);
  assert.deepEqual(topics(app), [...source, { topic: B, at: marker.at, count: 1, first: unreadB.seq, newest: unreadB.at }]);
  assert.equal((await seen(app)).length, count);
  const chain = app.count();
  assert.equal((await app.call('topicsMerge', { from: C, into: A })).status, 200);
  const combined = [{ topic: B, at: unreadC.at - 1, count: 3, first: unreadC.seq, newest: unreadB.at }];
  assert.deepEqual((await app.until(unread, chain)).topics, combined);
  assert.deepEqual((await seen(app)).slice(count), [{ type: 'topics', times: [{ topic: B, at: unreadC.at - 1 }] }]);
  const readD = await post(app, 'read D', D), readTarget = app.count();
  assert.equal((await app.call('seen', report(D, readD.at))).status, 200);
  assert.deepEqual((await app.until(unread, readTarget)).topics, combined);
  const onward = app.count(), before = (await seen(app)).length;
  assert.equal((await app.call('topicsMerge', { from: B, into: D })).status, 200);
  assert.deepEqual((await app.until(unread, onward)).topics, [{ topic: D, at: unreadC.at - 1, count: 4, first: unreadC.seq, newest: readD.at }]);
  assert.deepEqual((await seen(app)).slice(before), [{ type: 'topics', times: [{ topic: D, at: unreadC.at - 1 }] }]);
});

test('merging fully read topics keeps the later read time', async t => {
  const app = await realFixture(t, { replies: [...posted(A, 'older'), ...posted(B, 'target'), ...posted(C, 'newer')] });
  const older = await post(app, 'older'), target = await post(app, 'target', B), newer = await post(app, 'newer', C);
  const read = app.count();
  assert.equal((await app.call('seen', { topics: [...report(A, older.at).topics, ...report(B, target.at).topics, ...report(C, newer.at).topics] })).status, 200);
  assert.deepEqual((await app.until(unread, read)).topics, []);
  const before = (await seen(app)).length;
  for (const from of [A, C]) {
    const cursor = app.count();
    assert.equal((await app.call('topicsMerge', { from, into: B })).status, 200);
    await app.until(ofType('state'), cursor);
    assert.deepEqual(topics(app), []);
    assert.deepEqual((await seen(app)).slice(before), from === A ? [] : [{ type: 'topics', times: [{ topic: B, at: newer.at }] }]);
  }
});

test('a read post stays read only when moved to a fully read topic', async t => {
  const app = await realFixture(t, { replies: [...posted(B, 'old'), ...posted(C, 'unread'), ...posted(A, 'read')] });
  const old = await post(app, 'old', B), pending = await post(app, 'unread', C), moved = await post(app, 'read');
  const start = app.count(), waiting = [{ topic: C, at: 0, count: 1, first: pending.seq, newest: pending.at }];
  assert.equal((await app.call('seen', { topics: [...report(A, moved.at).topics, ...report(B, old.at).topics] })).status, 200);
  assert.deepEqual((await app.until(unread, start)).topics, waiting);
  const epoch = lastOf(app.records(), 'unread').epoch, firstMove = app.count(), before = (await seen(app)).length;
  assert.equal((await app.call('topicsTurn', { epoch, seq: moved.seq, topic: B })).status, 200);
  await app.until(ofType('state'), firstMove);
  assert.deepEqual(topics(app), waiting);
  assert.deepEqual((await seen(app)).slice(before), [{ type: 'topics', times: [{ topic: B, at: moved.at }] }]);
  const secondMove = app.count();
  assert.equal((await app.call('topicsTurn', { epoch, seq: moved.seq, topic: C })).status, 200);
  assert.deepEqual((await app.until(unread, secondMove)).topics, [{ ...waiting[0], count: 2, newest: moved.at }]);
  assert.equal((await seen(app)).length, before + 1);
});

test('a restart keeps new posts unread', async t => {
  const original = await realFixture(t, { replies: posted(A, 'old') });
  const old = await post(original, 'old');
  original.signal('SIGTERM');
  await original.close;
  const resumed = await realFixture(t, { replies: [], args: ['--session', file(original)] });
  assert.notEqual(lastOf(resumed.records(), 'reset').epoch, lastOf(original.records(), 'reset').epoch);
  const reply = posts(resumed.readRows()).find(row => row.text === old.text && row.at === old.at);
  assert.ok(reply);
  assert.deepEqual(topics(resumed), [{ topic: A, at: 0, count: 1, first: reply.item, newest: reply.at }]);
});

test('the first post after old posts without read times starts the tracking', async t => {
  const app = await realFixture(t, { replies: posted(A, 'new'), setup: async ({ cwd, sessions }) => ['--session', await savedSession(cwd, sessions, manager => {
    manager.appendCustomEntry(TOPIC, { topic: A, change: { type: 'made' } });
    manager.appendCustomEntry(MESSAGE, { type: 'user', topic: A, at: 1, index: 0 });
    manager.appendMessage({ role: 'user', content: 'old question', timestamp: 1 });
    manager.appendMessage({ role: 'assistant', api: 'openai-completions', provider: 'fake', model: 'fake-model', content: [{ type: 'toolCall', id: 'call_legacy_0', name: 'post_message', arguments: { topic: A, message: 'old' } }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'toolUse', timestamp: 2 });
    manager.appendCustomEntry(MESSAGE, { type: 'post', call: 'call_legacy_0', topic: A, at: 3 });
    manager.appendMessage({ role: 'toolResult', toolCallId: 'call_legacy_0', toolName: 'post_message', content: [{ type: 'text', text: 'posted' }], isError: false, timestamp: 4 });
  })] });
  assert.deepEqual(posts(app.readRows()).map(row => row.text), ['old']);
  assert.deepEqual(topics(app), []);
  assert.deepEqual(await seen(app), []);
  const next = await post(app, 'new');
  assert.deepEqual(await seen(app), [{ type: 'floor', at: 3 }]);
  assert.deepEqual(topics(app), [{ topic: A, at: 3, count: 1, first: next.seq, newest: next.at }]);
});
