import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTopicId } from './records.ts';
import type { WireRow } from './koa-records.ts';
import { isUnread, readPosts, rootLedger, seenReport, settleSeen } from './page/transcript/unread.ts';

const id = (value: string) => { const topic = parseTopicId(value); assert.ok(topic); return topic; };
const A = id('aaaaaaaa'), B = id('bbbbbbbb'), C = id('cccccccc');
const post = (topic: typeof A, at: number): Extract<WireRow, { kind: 'text' }> => ({ kind: 'text', key: 't' + at + '.0', seq: at,
  item: at, index: 0, at, topic, first: true, final: true, post: { at }, text: 'Reply', counted: true, annotations: [] });

test('read times are inclusive, use the later time, and apply only to posts with a row', () => {
  const ledger = rootLedger('root', 'session');
  ledger.record = { epoch: 'one', topics: new Map([[A, { topic: A, at: 4, count: 3, first: 5 }]]) };
  assert.deepEqual([4, 5].map(at => isUnread(ledger, 'one', post(A, at))), [false, true]);
  assert.equal(isUnread(ledger, 'one', post(B, 8)), false);
  assert.equal(isUnread(ledger, 'two', post(A, 8)), false);
  assert.equal(isUnread(ledger, 'one', { kind: 'user', key: 'u8', seq: 8, item: 8, at: 8, topic: A, counted: true, text: 'Question', images: [], attachments: [] }), false);
  readPosts(ledger, 'one', [post(A, 6)]);
  ledger.record = { ...ledger.record, epoch: 'two' };
  assert.deepEqual([5, 6, 7].map(at => isUnread(ledger, 'two', post(A, at))), [false, false, true]);
});

test('reports contain the newest time per topic, and a conflict drops local times', () => {
  const ledger = rootLedger('root', 'session');
  ledger.record = { epoch: 'one', topics: new Map([A, B].map(topic => [topic, { topic, at: 0, count: 5, first: 1 }])) };
  readPosts(ledger, 'one', [post(A, 5), post(A, 1), post(B, 3), post(C, 4)]);
  const first = seenReport(ledger);
  assert.deepEqual(first, [{ topic: A, at: 5 }, { topic: B, at: 3 }]);
  readPosts(ledger, 'one', [post(A, 7)]);
  settleSeen(ledger, first, 'accepted');
  assert.deepEqual(seenReport(ledger), [{ topic: A, at: 7 }]);
  settleSeen(ledger, seenReport(ledger), 'stale');
  assert.deepEqual(seenReport(ledger), []);
  assert.equal(isUnread(ledger, 'one', post(A, 5)), true);
});

test('an older response cannot retire a newer local read after a record confirms the old time', () => {
  const ledger = rootLedger('root', 'session');
  const row = { topic: B, at: 0, count: 2, first: 20 };
  ledger.record = { epoch: 'one', topics: new Map([[B, row]]) };
  readPosts(ledger, 'one', [post(B, 20)]);
  const sent = seenReport(ledger);
  ledger.record = { epoch: 'one', topics: new Map([[B, { ...row, at: 20, count: 1, first: 21 }]]) };
  settleSeen(ledger, [...ledger.record.topics.values()], 'accepted');
  assert.deepEqual(seenReport(ledger), []);
  readPosts(ledger, 'one', [post(B, 21)]);
  settleSeen(ledger, sent, 'accepted');
  assert.deepEqual(seenReport(ledger), [{ topic: B, at: 21 }]);
});
