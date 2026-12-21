import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionManager, type SessionEntry, type SessionHeader } from '@earendil-works/pi-coding-agent';
import { isRecord } from './text.ts';
import { realFixture, posted } from './koa-program-fixture.ts';
import { lastOf, ofType } from './koa-agent-fixture.ts';
import { parseTopicId } from './records.ts';
import type { RowModel } from './row-client.ts';
import type { WireRow } from './koa-records.ts';

const A = 'aaaaaaaa', B = 'bbbbbbbb', C = 'cccccccc';
type App = Awaited<ReturnType<typeof realFixture>>;
const file = (app: App) => { const path = lastOf(app.records(), 'state').sessionFile; assert.ok(path); return path; };
const entries = (app: App) => SessionManager.open(file(app)).getEntries();
const seen = (app: App) => entries(app).flatMap(entry => entry.type === 'custom' && entry.customType === 'koa.seen' ? [entry.data] : []);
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
  const stored = entries(app).findLast(entry => entry.type === 'custom' && entry.customType === 'koa.message' && isRecord(entry.data) && typeof entry.data.call === 'string');
  assert.ok(stored?.type === 'custom' && isRecord(stored.data) && typeof stored.data.call === 'string');
  assert.equal(row.at, stored.data.at);
  assert.equal(row.post.at, row.at);
  return { ...row, seq: row.item, call: stored.data.call };
}
const unread = ofType('unread');
const topics = (app: App) => lastOf(app.records(), 'unread').topics;

test('root streams share read times across reports, restore and tree navigation', async t => {
  const app = await realFixture(t, {
    replies: [...posted(A, 'one'), ...posted(A, 'two'), ...posted(A, 'three')],
    extensions: { 'back.ts': `export default function(pi) { pi.registerCommand('back', { description: 'fixture navigation', handler: async (_args, ctx) => { const entry = ctx.sessionManager.getBranch().find(entry => entry.type === 'message' && entry.message.role === 'toolResult'); if (!entry) throw Error('missing tool result'); await ctx.navigateTree(entry.id, { summarize: false }); } }); }` },
  });
  const peer = await app.subscribe(lastOf(app.records(), 'state').view.id);
  await peer.until(ofType('reset'));
  assert.equal(peer.records().at(-2)?.type, 'unread');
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
  assert.deepEqual(seen(app), [{ type: 'floor', at: 0 }, { type: 'topics', times: [{ topic: A, at: first.at }] }]);
  const second = await post(app, 'second', A, 'two');
  const before = app.count();
  assert.equal((await app.call('sessionsSwitch', { path: file(app) })).status, 200);
  const snapshot = await app.until(ofType('reset', row => row.epoch !== root.epoch), before);
  await app.until(ofType('state', row => row.life.type === 'ready'), before);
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
  const back = app.count();
  assert.equal((await send(app, '/back')).status, 200);
  await app.until(ofType('reset', row => row.epoch !== snapshot.epoch), back);
  assert.ok(posts(app.readRows()).some(row => row.text === first.text && row.at === first.at));
  assert.deepEqual(topics(app), []);
  const third = await post(app, 'third', A, 'three');
  assert.deepEqual(topics(app), [{ topic: A, at: first.at, count: 1, first: third.seq, newest: third.at }]);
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
  assert.deepEqual(seen(app).at(-1), { type: 'topics', times: [{ topic: A, at: readA.at }, { topic: C, at: readC.at }, { topic: B, at: marker.at }] });
  const move = app.count();
  assert.equal((await app.call('topicsTurn', { epoch: lastOf(app.records(), 'unread').epoch, seq: marker.seq, topic: C })).status, 200);
  const source = [{ topic: C, at: readC.at, count: 2, first: unreadC.seq, newest: marker.at }];
  assert.deepEqual((await app.until(unread, move)).topics, source);
  const unreadB = await post(app, 'unread B', B);
  const merge = app.count(), count = seen(app).length;
  assert.equal((await app.call('topicsMerge', { from: A, into: B })).status, 200);
  await app.until(ofType('state'), merge);
  assert.deepEqual(topics(app), [...source, { topic: B, at: marker.at, count: 1, first: unreadB.seq, newest: unreadB.at }]);
  assert.equal(seen(app).length, count);
  const chain = app.count();
  assert.equal((await app.call('topicsMerge', { from: C, into: A })).status, 200);
  const combined = [{ topic: B, at: unreadC.at - 1, count: 3, first: unreadC.seq, newest: unreadB.at }];
  assert.deepEqual((await app.until(unread, chain)).topics, combined);
  assert.deepEqual(seen(app).slice(count), [{ type: 'topics', times: [{ topic: B, at: unreadC.at - 1 }] }]);
  const readD = await post(app, 'read D', D), readTarget = app.count();
  assert.equal((await app.call('seen', report(D, readD.at))).status, 200);
  assert.deepEqual((await app.until(unread, readTarget)).topics, combined);
  const onward = app.count(), before = seen(app).length;
  assert.equal((await app.call('topicsMerge', { from: B, into: D })).status, 200);
  assert.deepEqual((await app.until(unread, onward)).topics, [{ topic: D, at: unreadC.at - 1, count: 4, first: unreadC.seq, newest: readD.at }]);
  assert.deepEqual(seen(app).slice(before), [{ type: 'topics', times: [{ topic: D, at: unreadC.at - 1 }] }]);
});

test('merging fully read topics keeps the later read time', async t => {
  const app = await realFixture(t, { replies: [...posted(A, 'older'), ...posted(B, 'target'), ...posted(C, 'newer')] });
  const older = await post(app, 'older'), target = await post(app, 'target', B), newer = await post(app, 'newer', C);
  const read = app.count();
  assert.equal((await app.call('seen', { topics: [...report(A, older.at).topics, ...report(B, target.at).topics, ...report(C, newer.at).topics] })).status, 200);
  assert.deepEqual((await app.until(unread, read)).topics, []);
  const before = seen(app).length;
  for (const from of [A, C]) {
    const cursor = app.count();
    assert.equal((await app.call('topicsMerge', { from, into: B })).status, 200);
    await app.until(ofType('state'), cursor);
    assert.deepEqual(topics(app), []);
    assert.deepEqual(seen(app).slice(before), from === A ? [] : [{ type: 'topics', times: [{ topic: B, at: newer.at }] }]);
  }
});

test('a read post stays read only when moved to a fully read topic', async t => {
  const app = await realFixture(t, { replies: [...posted(B, 'old'), ...posted(C, 'unread'), ...posted(A, 'read')] });
  const old = await post(app, 'old', B), pending = await post(app, 'unread', C), moved = await post(app, 'read');
  const start = app.count(), waiting = [{ topic: C, at: 0, count: 1, first: pending.seq, newest: pending.at }];
  assert.equal((await app.call('seen', { topics: [...report(A, moved.at).topics, ...report(B, old.at).topics] })).status, 200);
  assert.deepEqual((await app.until(unread, start)).topics, waiting);
  const epoch = lastOf(app.records(), 'unread').epoch, firstMove = app.count(), before = seen(app).length;
  assert.equal((await app.call('topicsTurn', { epoch, seq: moved.seq, topic: B })).status, 200);
  await app.until(ofType('state'), firstMove);
  assert.deepEqual(topics(app), waiting);
  assert.deepEqual(seen(app).slice(before), [{ type: 'topics', times: [{ topic: B, at: moved.at }] }]);
  const secondMove = app.count();
  assert.equal((await app.call('topicsTurn', { epoch, seq: moved.seq, topic: C })).status, 200);
  assert.deepEqual((await app.until(unread, secondMove)).topics, [{ ...waiting[0], count: 2, newest: moved.at }]);
  assert.equal(seen(app).length, before + 1);
});

test('a restart keeps new posts unread, but the first legacy post starts tracking after old posts', async t => {
  const original = await realFixture(t, { replies: posted(A, 'old') });
  const old = await post(original, 'old');
  const lines: (SessionHeader | SessionEntry)[] = (await readFile(file(original), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  const floor = lines.find(row => row.type === 'custom' && row.customType === 'koa.seen');
  assert.ok(floor?.type === 'custom');
  const launch = (legacy: boolean) => realFixture(t, { replies: legacy ? posted(A, 'new') : [], extensions: legacy ? { 'branch.ts': `export default function(pi) { pi.registerCommand('branch', { description: 'fixture navigation', handler: async (role, ctx) => { const entry = ctx.sessionManager.getEntries().find(entry => entry.type === 'message' && entry.message.role === role); if (!entry) throw Error('missing branch point'); await ctx.navigateTree(entry.id, { summarize: false }); } }); }` } : {}, setup: async ({ sessions }) => {
    const path = join(sessions, 'resume.jsonl');
    const rows = legacy ? lines.filter(row => row !== floor).map(row => row.type !== 'session' && row.parentId === floor.id ? { ...row, parentId: floor.parentId } : row) : lines;
    const jsonl = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
    await writeFile(path, legacy ? jsonl.replaceAll(JSON.stringify(old.call), '"call_legacy_0"') : jsonl);
    return ['--session', path];
  } });
  const resumed = await launch(false);
  const snapshot = lastOf(resumed.records(), 'reset');
  assert.notEqual(snapshot.epoch, lastOf(original.records(), 'reset').epoch);
  const reply = posts(resumed.readRows()).find(row => row.text === old.text && row.at === old.at);
  assert.ok(reply);
  assert.deepEqual(topics(resumed), [{ topic: A, at: 0, count: 1, first: reply.item, newest: reply.at }]);
  const legacy = await launch(true);
  assert.deepEqual(topics(legacy), []);
  assert.deepEqual(seen(legacy), []);
  const navigate = async (role: string) => {
    const cursor = legacy.count();
    assert.equal((await send(legacy, `/branch ${role}`)).status, 200);
    return legacy.until(ofType('reset'), cursor);
  };
  await navigate('user');
  assert.deepEqual(posts(legacy.readRows()), []);
  const next = await post(legacy, 'new');
  assert.ok(next.at > old.at, `new post ${next.seq} at ${next.at} must be after ${old.at}`);
  assert.deepEqual(seen(legacy), [{ type: 'floor', at: old.at }]);
  assert.deepEqual(topics(legacy), [{ topic: A, at: old.at, count: 1, first: next.seq, newest: next.at }]);
  await navigate('toolResult');
  assert.ok(posts(legacy.readRows()).some(row => row.text === old.text && row.at === old.at));
  assert.deepEqual(topics(legacy), []);
});
