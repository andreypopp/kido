import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionManager, type SessionEntry, type SessionHeader } from '@earendil-works/pi-coding-agent';
import { isRecord } from './text.ts';
import { realFixture, posted } from './koa-program-fixture.ts';
import { lastOf, ofType } from './koa-agent-fixture.ts';

const A = 'aaaaaaaa', B = 'bbbbbbbb', C = 'cccccccc';
type App = Awaited<ReturnType<typeof realFixture>>;
const file = (app: App) => { const path = lastOf(app.records(), 'state').sessionFile; assert.ok(path); return path; };
const entries = (app: App) => SessionManager.open(file(app)).getEntries();
const seen = (app: App) => entries(app).flatMap(entry => entry.type === 'custom' && entry.customType === 'koa.seen' ? [entry.data] : []);
const report = (topic: string, at: number) => ({ topics: [{ topic, at }] });
const send = (app: App, text: string, topic = A) => app.post('prompt', { topic, text, mode: 'prompt', attachments: [] });
const isPost = ofType('item', ({ item }) => item.kind === 'assistant' && !!item.post);
async function post(app: App, text: string, topic = A) {
  const cursor = app.count();
  assert.equal((await send(app, text, topic)).status, 200);
  const started = await app.until(ofType('state', record => !!record.turn), cursor);
  await app.until(ofType('state', record => !record.turn), app.records().indexOf(started) + 1);
  const row = app.records().slice(cursor).findLast(isPost)?.item;
  assert.ok(row?.kind === 'assistant' && row.post);
  const stored = entries(app).find(entry => entry.type === 'custom' && entry.customType === 'koa.message' && isRecord(entry.data) && entry.data.call === row.post?.call);
  assert.ok(stored?.type === 'custom' && isRecord(stored.data));
  assert.equal(row.at, stored.data.at);
  return { ...row, post: row.post };
}
const unread = ofType('unread');
const topics = (app: App) => lastOf(app.records(), 'unread').topics;

test('root streams share read times across reports, restore and tree navigation', { timeout: 20000 }, async t => {
  const app = await realFixture(t, {
    replies: [...posted(A, 'one'), ...posted(A, 'two'), ...posted(A, 'three')],
    extensions: { 'back.ts': `export default function(pi) { pi.registerCommand('back', { description: 'fixture navigation', handler: async (_args, ctx) => { const entry = ctx.sessionManager.getBranch().find(entry => entry.type === 'message' && entry.message.role === 'toolResult'); if (!entry) throw Error('missing tool result'); await ctx.navigateTree(entry.id, { summarize: false }); } }); }` },
  });
  const peer = await app.subscribe(lastOf(app.records(), 'state').view.id);
  await peer.until(ofType('reset'));
  assert.equal(peer.records().at(-2)?.type, 'unread');
  assert.equal((await app.post('seen', { sessionId: 'stale', topics: [] })).status, 409);
  assert.equal((await app.post('seen', report(A, -1))).status, 400);
  const first = await post(app, 'first');
  const root = await app.until(ofType('unread', row => row.topics.length));
  assert.deepEqual(root.topics, [{ topic: A, at: 0, count: 1, first: first.seq }]);
  assert.deepEqual(await peer.until(ofType('unread', row => row.topics.length)), root);
  const start = app.count(), remote = peer.records().length;
  assert.equal((await peer.post('seen', report(A, first.at))).status, 200);
  assert.deepEqual((await app.until(unread, start)).topics, []);
  assert.deepEqual((await peer.until(unread, remote)).topics, []);
  assert.equal((await app.post('seen', report(A, first.at))).status, 200);
  assert.equal((await app.post('seen', report(A, first.at - 1))).status, 200);
  assert.deepEqual(seen(app), [{ type: 'floor', at: 0 }, { type: 'topics', times: [{ topic: A, at: first.at }] }]);
  const second = await post(app, 'second');
  const before = app.count();
  assert.equal((await app.post('sessions/switch', { path: file(app) })).status, 200);
  const snapshot = await app.until(ofType('reset', row => row.epoch !== root.epoch), before);
  await app.until(ofType('state', row => row.life.type === 'ready'), before);
  const restored = snapshot.items.find(item => item.kind === 'assistant' && item.post?.call === second.post?.call);
  assert.ok(restored);
  assert.deepEqual(app.records()[app.records().indexOf(snapshot) - 1], { type: 'unread', epoch: snapshot.epoch, topics: [{ topic: A, at: first.at, count: 1, first: restored.seq }] });
  const catchup = await app.subscribe(lastOf(app.records(), 'state').view.id, `&epoch=${snapshot.epoch}&after=${restored.seq - 1}`);
  await catchup.until(isPost);
  assert.equal(catchup.records()[1]?.type, 'unread');
  const back = app.count();
  assert.equal((await send(app, '/back')).status, 200);
  const branched = await app.until(ofType('reset', row => row.epoch !== snapshot.epoch), back);
  assert.ok(branched.items.some(item => item.kind === 'assistant' && item.post?.call === first.post?.call));
  assert.deepEqual(topics(app), []);
  const third = await post(app, 'third');
  assert.deepEqual(topics(app), [{ topic: A, at: first.at, count: 1, first: third.seq }]);
});

test('reports clamp to posts, and moves and merges use the destination time', { timeout: 20000 }, async t => {
  const app = await realFixture(t, { replies: [...posted(A, 'one'), ...posted(A, 'two'), ...posted(B, 'three'), ...posted(B, 'four'), ...posted(C, 'five')] });
  const first = await post(app, 'first'), second = await post(app, 'second');
  assert.deepEqual(topics(app), [{ topic: A, at: 0, count: 2, first: first.seq }]);
  assert.equal((await app.post('seen', report(A, first.at))).status, 200);
  await app.until(ofType('unread', row => row.topics.some(topic => topic.first === second.seq)));
  assert.deepEqual(topics(app), [{ topic: A, at: first.at, count: 1, first: second.seq }]);
  const third = await post(app, 'third', B);
  assert.equal((await app.post('seen', { topics: [...report(B, third.at + 100000).topics, ...report('dddddddd', third.at).topics] })).status, 200);
  assert.deepEqual(seen(app).at(-1), { type: 'topics', times: [{ topic: B, at: third.at }] });
  const fourth = await post(app, 'fourth', B);
  assert.ok(topics(app).some(row => row.topic === B && row.first === fourth.seq && row.at === third.at));
  const fifth = await post(app, 'fifth', C), read = app.count();
  assert.equal((await app.post('seen', { topics: [...report(B, fourth.at).topics, ...report(C, fifth.at).topics] })).status, 200);
  await app.until(ofType('unread', row => row.topics.every(topic => topic.topic === A)), read);
  const move = app.count();
  assert.equal((await app.post('topics/turn', { epoch: lastOf(app.records(), 'unread').epoch, seq: second.seq, topic: B })).status, 200);
  assert.deepEqual((await app.until(unread, move)).topics, []);
  const merge = app.count();
  assert.equal((await app.post('topics/merge', { from: A, into: B })).status, 200);
  assert.deepEqual((await app.until(unread, merge)).topics, [{ topic: B, at: first.at, count: 3, first: second.seq }]);
  assert.deepEqual(seen(app).at(-1), { type: 'topics', times: [{ topic: B, at: first.at }] });
  const opposite = app.count(), count = seen(app).length;
  assert.equal((await app.post('topics/merge', { from: C, into: B })).status, 200);
  assert.deepEqual((await app.until(unread, opposite)).topics, [{ topic: B, at: first.at, count: 4, first: second.seq }]);
  assert.equal(seen(app).length, count);
});

test('a read post stays read only when moved to a fully read topic', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [...posted(B, 'old'), ...posted(C, 'unread'), ...posted(A, 'read')] });
  const old = await post(app, 'old', B), pending = await post(app, 'unread', C), moved = await post(app, 'read');
  const start = app.count(), waiting = [{ topic: C, at: 0, count: 1, first: pending.seq }];
  assert.equal((await app.post('seen', { topics: [...report(A, moved.at).topics, ...report(B, old.at).topics] })).status, 200);
  assert.deepEqual((await app.until(unread, start)).topics, waiting);
  const epoch = lastOf(app.records(), 'unread').epoch, firstMove = app.count(), before = seen(app).length;
  assert.equal((await app.post('topics/turn', { epoch, seq: moved.seq, topic: B })).status, 200);
  await app.until(ofType('state'), firstMove);
  assert.deepEqual(topics(app), waiting);
  assert.deepEqual(seen(app).slice(before), [{ type: 'topics', times: [{ topic: B, at: moved.at }] }]);
  const secondMove = app.count();
  assert.equal((await app.post('topics/turn', { epoch, seq: moved.seq, topic: C })).status, 200);
  assert.deepEqual((await app.until(unread, secondMove)).topics, [{ ...waiting[0], count: 2 }]);
  assert.equal(seen(app).length, before + 1);
});

test('a restart keeps new posts unread, but the first legacy post starts tracking after old posts', { timeout: 20000 }, async t => {
  const original = await realFixture(t, { replies: posted(A, 'old') });
  const old = await post(original, 'old');
  const lines: (SessionHeader | SessionEntry)[] = (await readFile(file(original), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  const floor = lines.find(row => row.type === 'custom' && row.customType === 'koa.seen');
  assert.ok(floor?.type === 'custom');
  const launch = (legacy: boolean) => realFixture(t, { replies: legacy ? posted(A, 'new') : [], extensions: legacy ? { 'branch.ts': `export default function(pi) { pi.registerCommand('branch', { description: 'fixture navigation', handler: async (role, ctx) => { const entry = ctx.sessionManager.getEntries().find(entry => entry.type === 'message' && entry.message.role === role); if (!entry) throw Error('missing branch point'); await ctx.navigateTree(entry.id, { summarize: false }); } }); }` } : {}, setup: async ({ sessions }) => {
    const path = join(sessions, 'resume.jsonl');
    const rows = legacy ? lines.filter(row => row !== floor).map(row => row.type !== 'session' && row.parentId === floor.id ? { ...row, parentId: floor.parentId } : row) : lines;
    const jsonl = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
    await writeFile(path, legacy ? jsonl.replaceAll(JSON.stringify(old.post.call), '"call_legacy_0"') : jsonl);
    return ['--session', path];
  } });
  const resumed = await launch(false);
  const snapshot = lastOf(resumed.records(), 'reset');
  assert.notEqual(snapshot.epoch, lastOf(original.records(), 'reset').epoch);
  const reply = snapshot.items.find(item => item.kind === 'assistant' && item.post?.call === old.post?.call);
  assert.ok(reply);
  assert.deepEqual(topics(resumed), [{ topic: A, at: 0, count: 1, first: reply.seq }]);
  const legacy = await launch(true);
  assert.deepEqual(topics(legacy), []);
  assert.deepEqual(seen(legacy), []);
  const navigate = async (role: string) => {
    const cursor = legacy.count();
    assert.equal((await send(legacy, `/branch ${role}`)).status, 200);
    return legacy.until(ofType('reset'), cursor);
  };
  const earlier = await navigate('user');
  assert.ok(!earlier.items.some(item => item.kind === 'assistant' && item.post));
  const next = await post(legacy, 'new');
  assert.ok(next.at > old.at, `new post ${next.seq} at ${next.at} must be after ${old.at}`);
  assert.deepEqual(seen(legacy), [{ type: 'floor', at: old.at }]);
  assert.deepEqual(topics(legacy), [{ topic: A, at: old.at, count: 1, first: next.seq }]);
  const oldBranch = await navigate('toolResult');
  assert.ok(oldBranch.items.some(item => item.kind === 'assistant' && item.post?.call === 'call_legacy_0'));
  assert.deepEqual(topics(legacy), []);
});
