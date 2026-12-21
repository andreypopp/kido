import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTopicId } from './records.ts';
import type { WireRow } from './koa-records.ts';
import { installRecord, isUnread, markSent, readPosts, rootLedger, seenReport, type RootLedger } from './page/transcript/unread.ts';

const id = (value: string) => { const topic = parseTopicId(value); assert.ok(topic); return topic; };
const A = id('aaaaaaaa'), B = id('bbbbbbbb'), C = id('cccccccc');
const post = (topic: typeof A, at: number): Extract<WireRow, { kind: 'text' }> => ({ kind: 'text', key: 't' + at + '.0', seq: at,
  item: at, index: 0, at, topic, first: true, final: true, post: { at }, text: 'Reply', counted: true, annotations: [] });
const times = (ledger: RootLedger) => seenReport(ledger).map(({ topic, at }) => ({ topic, at }));

test('read times are inclusive, use the later time, and apply only to posts with a row', () => {
  const ledger = rootLedger('root', 'session');
  const row = { topic: A, at: 4, count: 3, first: 5, newest: 7 };
  installRecord(ledger, { type: 'unread', epoch: 'one', topics: [row] });
  assert.deepEqual([4, 5].map(at => isUnread(ledger, 'one', post(A, at))), [false, true]);
  assert.equal(isUnread(ledger, 'one', post(B, 8)), false);
  assert.equal(isUnread(ledger, 'two', post(A, 8)), false);
  assert.equal(isUnread(ledger, 'one', { kind: 'user', key: 'u8', seq: 8, item: 8, at: 8, topic: A, counted: true, text: 'Question', images: [], attachments: [] }), false);
  assert.equal(readPosts(ledger, 'two', [post(A, 6)]), false);
  readPosts(ledger, 'one', [post(A, 6)]);
  installRecord(ledger, { type: 'unread', epoch: 'two', topics: [row] });
  assert.deepEqual([5, 6, 7].map(at => isUnread(ledger, 'two', post(A, at))), [false, false, true]);
});

test('reports contain the newest time per topic, sent times still cover posts, and a conflict drops local times', () => {
  const ledger = rootLedger('root', 'session');
  installRecord(ledger, { type: 'unread', epoch: 'one', topics: [A, B].map(topic => ({ topic, at: 0, count: 5, first: 1, newest: 7 })) });
  readPosts(ledger, 'one', [post(A, 5), post(A, 1), post(B, 3), post(C, 4)]);
  const first = seenReport(ledger);
  assert.deepEqual(times(ledger), [{ topic: A, at: 5 }, { topic: B, at: 3 }]);
  readPosts(ledger, 'one', [post(A, 7)]);
  markSent(ledger, first);
  assert.deepEqual(times(ledger), [{ topic: A, at: 7 }]);
  assert.equal(isUnread(ledger, 'one', post(B, 3)), false);
  assert.equal(readPosts(ledger, 'one', [post(B, 3)]), false);
  ledger.pending.clear();
  assert.deepEqual(times(ledger), []);
  assert.equal(isUnread(ledger, 'one', post(A, 5)), true);
  assert.equal(isUnread(ledger, 'one', post(B, 3)), true);
});

test('the feed, not the answer, confirms a read; a lower host time after the answer drops it', () => {
  const ledger = rootLedger('root', 'session');
  const row = { topic: B, at: 10, count: 2, first: 20, newest: 21 };
  installRecord(ledger, { type: 'unread', epoch: 'one', topics: [row] });
  readPosts(ledger, 'one', [post(B, 20)]);
  markSent(ledger, seenReport(ledger));
  installRecord(ledger, { type: 'unread', epoch: 'one', topics: [row] });
  assert.equal(isUnread(ledger, 'one', post(B, 20)), false, 'an unchanged record keeps the sent read');
  installRecord(ledger, { type: 'unread', epoch: 'one', topics: [{ ...row, at: 5 }] });
  assert.equal(isUnread(ledger, 'one', post(B, 20)), true, 'a lowered time drops the sent read');
  readPosts(ledger, 'one', [post(B, 20)]);
  markSent(ledger, seenReport(ledger));
  installRecord(ledger, { type: 'unread', epoch: 'one', topics: [{ ...row, at: 20, count: 1, first: 21 }] });
  assert.equal(ledger.pending.size, 0);
  assert.equal(isUnread(ledger, 'one', post(B, 21)), true);
});

test('an old answer does not mark a newer read of the same time as sent', () => {
  const ledger = rootLedger('root', 'session');
  const row = { topic: B, at: 0, count: 1, first: 20, newest: 20 };
  installRecord(ledger, { type: 'unread', epoch: 'one', topics: [row] });
  readPosts(ledger, 'one', [post(B, 20)]);
  const old = seenReport(ledger);
  installRecord(ledger, { type: 'unread', epoch: 'one', topics: [] });
  installRecord(ledger, { type: 'unread', epoch: 'one', topics: [row] });
  readPosts(ledger, 'one', [post(B, 20)]);
  markSent(ledger, old);
  assert.deepEqual(times(ledger), [{ topic: B, at: 20 }]);
});
