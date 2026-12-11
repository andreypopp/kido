import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { parseTopicId, parseTurnId, parseTopicName } from './records.ts';
import { TURN, TOPIC, TURN_TOPIC, BASH, noTopics, foldTopics, stepTopics, touchTopics, topicList, topicOf, resolveTopic, newestTopic, nameable, lineage, bashTopic, turnDetails } from './koa-topics.ts';

function topic(value: string) {
  const id = parseTopicId(value);
  assert.ok(id);
  return id;
}
function turn(value: string) {
  const id = parseTurnId(value);
  assert.ok(id);
  return id;
}
const A = topic('aaaaaaaa'), B = topic('bbbbbbbb'), C = topic('cccccccc');
const P = turn('11111111'), Q = turn('22222222'), R = turn('33333333');
type EntryInput = { [K in SessionEntry['type']]: Omit<Extract<SessionEntry, { type: K }>, 'id' | 'parentId' | 'timestamp'> }[SessionEntry['type']];
function entry(value: EntryInput): SessionEntry {
  return { id: 'dddddddd', parentId: null, timestamp: '2026-01-01T00:00:00Z', ...value };
}
const edit = (topic: typeof A, change: object) => entry({ type: 'custom', customType: TOPIC, data: { topic, change } });
const made = (topic: typeof A) => edit(topic, { type: 'made' });
const marker = (turn = P, origin: object = { type: 'topic', topic: A }) => entry({ type: 'custom_message', customType: TURN, details: { turn, origin }, content: '', display: false });
const move = (turn: typeof P, topic: typeof A) => entry({ type: 'custom', customType: TURN_TOPIC, data: { turn, topic } });
function message(role: 'user' | 'assistant' | 'bashExecution' = 'assistant', timestamp = 42, content = ''): SessionEntry {
  if (role === 'user') return entry({ type: 'message', message: { role, timestamp, content } });
  if (role === 'bashExecution') return entry({ type: 'message', message: { role, timestamp, command: '', output: '', exitCode: 0, cancelled: false, truncated: false } });
  return entry({ type: 'message', message: { role, timestamp, content: [{ type: 'text', text: content }], api: 'openai-responses', provider: 'openai', model: 'test', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop' } });
}
const row = (id = A, colour = 0, at = 0, extra = {}) => ({ id, colour, at, archived: false, ...extra });
function fold(branch: SessionEntry[]) {
  const result = foldTopics(branch);
  const incremental = noTopics();
  for (const entry of branch) stepTopics(incremental, entry);
  assert.deepEqual(result, incremental);
  return result;
}

test('1. made and markers make topics once', () => {
  assert.deepEqual(topicList(fold([made(A), marker(), made(A), marker(P, { type: 'topic', topic: B }), move(P, C)])), [row()]);
  assert.deepEqual(topicList(fold([marker()])), [row()]);
});
test('2. moves follow inheritance, not the reverse', () => {
  const branch = [marker(), made(B), made(C), marker(Q, { type: 'turn', turn: P }), move(P, B)];
  let topics = fold(branch);
  assert.deepEqual([topicOf(topics, P), topicOf(topics, Q)], [B, B]);
  topics = fold([...branch, move(Q, C)]);
  assert.deepEqual([topicOf(topics, P), topicOf(topics, Q)], [B, C]);
});
test('3. merge chains and invalid merges', () => {
  const topics = fold([made(A), made(B), made(C), edit(A, { type: 'merge', into: B }), edit(B, { type: 'merge', into: C }), edit(C, { type: 'merge', into: A }), edit(C, { type: 'merge', into: C }), edit(topic('eeeeeeee'), { type: 'merge', into: C })]);
  assert.deepEqual(topicList(topics), [row(C, 2)]);
  assert.deepEqual(resolveTopic(topics, A), C);
  assert.deepEqual(topicList(fold([made(A), made(B), made(C), edit(A, { type: 'merge', into: B }), edit(A, { type: 'merge', into: C })])), [row(B, 1), row(C, 2)]);
});
test('4. merge keeps target archive; markers do not restore', () => {
  assert.deepEqual(topicList(fold([made(A), made(B), edit(B, { type: 'archive', archived: true }), edit(A, { type: 'merge', into: B }), marker(P, { type: 'topic', topic: B })])), [row(B, 1, 0, { archived: true })]);
});
test('5. legacy topic uses first entry id', () => {
  const topics = fold([entry({ type: 'session_info', name: 'koa' }), message('user', 10, 'hello'), marker()]);
  assert.deepEqual(topicList(topics), [row(topic('dddddddd'), 0, 10, { name: 'hello' }), row(A, 1)]);
  assert.deepEqual(topicOf(topics, undefined), 'dddddddd');
  assert.deepEqual(topicOf(fold([marker()]), undefined), undefined);
});
test('6. first topic names', () => {
  for (const name of ['', 'koa', 'Session']) {
    const branch = [message('user', 10, 'First line\nsecond'), entry({ type: 'session_info', name })];
    assert.deepEqual(topicList(fold(branch)), [row(topic('dddddddd'), 0, 10, { name: name && name !== 'koa' ? name : 'First line' })]);
    assert.deepEqual(topicList(fold([...branch, edit(topic('dddddddd'), { type: 'name', name: 'Chosen', by: 'user' })])), [row(topic('dddddddd'), 0, 10, { name: 'Chosen' })]);
  }
});
test('7. missing origin falls back to preceding turn', () => {
  const topics = fold([marker(), marker(Q, { type: 'turn', turn: R })]);
  assert.deepEqual(topicOf(topics, Q), A);
});
test('8. lineage', () => {
  assert.deepEqual(lineage(fold([marker(), marker(Q, { type: 'turn', turn: P }), marker(R, { type: 'turn', turn: Q })]), R), [R, Q, P]);
});
test('9. colours survive edits and wrap', () => {
  const branch = [made(A), made(B), made(C), edit(A, { type: 'merge', into: C }), edit(B, { type: 'archive', archived: true }), edit(C, { type: 'name', name: 'Third', by: 'user' })];
  assert.deepEqual(topicList(fold(branch)), [row(B, 1, 0, { archived: true }), row(C, 2, 0, { name: 'Third' })]);
  const topics = fold([...branch, edit(B, { type: 'dropped' }), ...['dddddddd', 'eeeeeeee', 'ffffffff', '00000000'].map(id => made(topic(id)))]);
  assert.deepEqual(topicList(topics)[1], row(topic('dddddddd'), 3));
  assert.deepEqual(topicList(topics).at(-1), row(topic('00000000'), 0));
});
test('10. empty made topics accept edits', () => {
  assert.deepEqual(topicList(fold([made(A), edit(A, { type: 'name', name: 'Empty', by: 'user' }), edit(A, { type: 'archive', archived: true })])), [row(A, 0, 0, { name: 'Empty', archived: true })]);
  assert.deepEqual(topicList(fold([made(A), made(B), edit(A, { type: 'merge', into: B })])), [row(B, 1)]);
});
test('10b. dropping requires no marker or paired command', () => {
  assert.deepEqual(topicList(fold([made(A), edit(A, { type: 'dropped' })])), []);
  assert.deepEqual(topicList(fold([marker(), edit(A, { type: 'dropped' })])), [row()]);
  const bash = entry({ type: 'custom', customType: BASH, data: { topic: A } });
  assert.deepEqual(topicList(fold([made(A), bash, message('bashExecution', 9), edit(A, { type: 'dropped' })])), [row(A, 0, 9)]);
});
test('moved direct turns keep their original topic', () => {
  assert.deepEqual(topicList(fold([marker(), made(B), move(P, B), edit(A, { type: 'dropped' })])), [row(), row(B, 1)]);
});
test('moved inherited turns keep their original topic', () => {
  assert.deepEqual(topicList(fold([marker(), marker(Q, { type: 'turn', turn: P }), made(B), move(P, B), edit(A, { type: 'dropped' })])), [row(), row(B, 1)]);
});
test('a completed bash protects its topic before its message', () => {
  const bash = entry({ type: 'custom', customType: BASH, data: { topic: A } });
  assert.deepEqual(topicList(fold([made(A), bash, edit(A, { type: 'dropped' }), message('bashExecution', 9)])), [row(A, 0, 9)]);
});
test('a late bash pair protects its topic', () => {
  const bash = entry({ type: 'custom', customType: BASH, data: { topic: A } });
  assert.deepEqual(topicList(fold([made(A), message('bashExecution', 9), bash, edit(A, { type: 'dropped' })])), [row(A, 0, 9)]);
});
test('a marker explicitly makes the reserved first topic', () => {
  const D = topic('dddddddd');
  const bash = entry({ type: 'custom', customType: BASH, data: { topic: A } });
  const topics = fold([made(A), message('bashExecution', 9), bash, marker(P, { type: 'topic', topic: D }), message('user', 10, 'Hello')]);
  assert.deepEqual(topicOf(topics, P), D);
  assert.deepEqual(topicList(topics), [row(A, 0, 9), row(D, 1, 10)]);
});
test('a made edit explicitly makes the reserved first topic', () => {
  const D = topic('dddddddd');
  const bash = entry({ type: 'custom', customType: BASH, data: { topic: A } });
  assert.deepEqual(topicList(fold([made(A), message('bashExecution', 9), bash, made(D)])), [row(A, 0, 9), row(D, 1)]);
});
test('a marker restores a dropped topic', () => {
  assert.deepEqual(topicList(fold([made(A), edit(A, { type: 'dropped' }), marker()])), [row()]);
});
test('15. model naming eligibility', () => {
  assert.deepEqual(nameable(fold([made(A)]), A), true);
  for (const by of ['command', 'user', 'model']) {
    assert.deepEqual(nameable(fold([made(A), edit(A, { type: 'name', name: 'Name', by })]), A), by === 'command');
  }
  assert.deepEqual(nameable(fold([message('user', 1, 'Hello')]), topic('dddddddd')), false);
});
test('11. activity uses message time and touch agrees', () => {
  const start = fold([marker()]);
  const stepped = fold([marker(), message(), entry({ type: 'custom', customType: 'other', data: {} })]);
  assert.deepEqual(topicList(stepped), [row(A, 0, 42)]);
  assert.deepEqual(topicList(fold([marker(), message(), made(B), move(P, B)])), [row(), row(B, 1, 42)]);
  assert.deepEqual(topicList(fold([marker(), message(), made(B), edit(A, { type: 'merge', into: B })])), [row(B, 1, 42)]);
  touchTopics(start, P, 42);
  assert.deepEqual(topicList(start), topicList(stepped));
  assert.deepEqual(newestTopic(stepped), A);
});
test('12. bash pairs by completion order, aliases and fallback', () => {
  const bash = (topic: typeof A) => entry({ type: 'custom', customType: BASH, data: { topic } });
  const topics = fold([marker(), made(B), made(C), bash(B), bash(C), message('bashExecution', 11), message('bashExecution', 12), message('bashExecution', 13), edit(B, { type: 'merge', into: C })]);
  assert.deepEqual([0, 1, 2].map(index => bashTopic(topics, index)), [C, C, A]);
  assert.deepEqual(topicList(topics), [row(A, 0, 13), row(C, 2, 12)]);
  const late = fold([marker(), made(B), message('bashExecution', 11), bash(B)]);
  assert.deepEqual(bashTopic(late, 0), B);
  assert.deepEqual(topicList(late), [row(), row(B, 1, 11)]);
});
test('13. empty fold and incremental folds agree', () => {
  assert.deepEqual(fold([]), noTopics());
  const first = noTopics(), second = noTopics();
  stepTopics(first, made(A));
  assert.deepEqual(topicList(second), []);
});
test('14. parsers refuse invalid data', () => {
  assert.deepEqual([parseTopicId('bad'), parseTurnId('bad'), parseTopicName('bad]'), parseTopicName('x'.repeat(201)), turnDetails({ turn: P })], Array(5).fill(undefined));
  assert.deepEqual(turnDetails({ turn: P, origin: { type: 'topic', topic: A } }), { turn: P, origin: { type: 'topic', topic: A } });
  assert.deepEqual(topicList(fold([made(A), entry({ type: 'custom', customType: TOPIC, data: { topic: A, change: { type: 'archive', archived: 'yes' } } })])), [row()]);
  assert.deepEqual(topicList(fold([made(A), edit(A, { type: 'name', name: 'Bad', by: 'other' })])), [row()]);
});
