import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { foldSeen, seenAt } from './koa-seen.ts';
import { noTopics } from './koa-topics.ts';
import { parseTopicId } from './records.ts';

test('seen entries assign times in file order across branches and the floor limits the read', () => {
  const topic = parseTopicId('aaaaaaaa'); assert.ok(topic);
  const entry = (id: string, parentId: string | null, data: unknown): SessionEntry => ({ type: 'custom', id, parentId, timestamp: '', customType: 'koa.seen', data });
  const rows = [entry('1', null, { type: 'topics', times: [{ topic, at: 90 }] }), entry('2', '1', { type: 'floor', at: 40 }), entry('3', '1', { type: 'topics', times: [{ topic, at: 60 }] })];
  const topics = noTopics();
  assert.equal(seenAt(foldSeen(rows.slice(0, 1)), topics, topic), undefined);
  assert.equal(seenAt(foldSeen(rows), topics, topic), 60);
  assert.equal(seenAt(foldSeen([...rows, entry('4', '3', { type: 'topics', times: [{ topic, at: 20 }] })]), topics, topic), 40);
});
