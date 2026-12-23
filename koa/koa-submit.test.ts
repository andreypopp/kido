import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Input, SessionEvent } from './koa-contract.ts';
import { parseTopicId } from './records.ts';
import { noTopics } from './koa-topics.ts';
import { dropTopics, submitPrompt } from './koa-submit.ts';

const input: Input = { type: 'user', id: 'send', sendId: 'send', mode: 'steer', text: 'hello', images: [] };

function parts(answer: 'accepted' | 'duplicate' | 'handled' | Error, queued: Input[] = []) {
  const calls: string[] = [], topic = parseTopicId('aaaaaaaa'), listeners = new Set<(event: SessionEvent) => void>();
  return { calls, listeners, emit: (event: SessionEvent) => { for (const listener of [...listeners]) listener(event); }, plan: { input, topic, sent: () => { calls.push('sent'); },
    view: { topics: noTopics(), ensureTopic: async (id: string) => { calls.push('ensure ' + id); }, dropEmptyTopic: async (id: string) => { calls.push('drop ' + id); } },
    session: { queued, subscribe: (listener: (event: SessionEvent) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, submit: async () => { calls.push('submit'); if (answer instanceof Error) throw answer; return answer; } } } };
}

test('a prompt that a plugin takes is handled and its empty topic goes away', async () => {
  const { calls, plan } = parts('handled');
  assert.equal(await submitPrompt(plan), 'handled');
  assert.deepEqual(calls, ['ensure aaaaaaaa', 'submit', 'drop aaaaaaaa']);
});

test('an accepted or repeated prompt is queued or started and keeps its topic', async () => {
  for (const answer of ['accepted', 'duplicate'] as const) {
    const started = parts(answer), waiting = parts(answer, [input]);
    assert.deepEqual([await submitPrompt(started.plan), await submitPrompt(waiting.plan)], ['started', 'queued']);
    assert.deepEqual(started.calls, ['ensure aaaaaaaa', 'submit']);
  }
});

test('a refused prompt drops its empty topic and shows the error', async () => {
  const { calls, plan } = parts(new Error('Session is closed'));
  await assert.rejects(submitPrompt(plan), /Session is closed/);
  assert.deepEqual(calls, ['ensure aaaaaaaa', 'submit', 'drop aaaaaaaa']);
});

const entry: SessionEvent = { type: 'entry', entry: { type: 'message', id: '1', parentId: null, timestamp: '', message: { role: 'user', content: 'hello', timestamp: 1 }, input: { sendId: 'send' } } };

test('a queued prompt is sent once when its entry comes, and never when it is taken back', async () => {
  const delivered = parts('accepted', [input]), taken = parts('accepted', [input]);
  for (const { plan, emit } of [delivered, taken]) { await submitPrompt(plan); emit({ type: 'queue', inputs: [input] }); }
  delivered.emit(entry); delivered.emit({ type: 'queue', inputs: [] }); delivered.emit(entry);
  taken.emit({ type: 'queue', inputs: [] }); taken.emit(entry);
  assert.deepEqual([delivered, taken].map(({ calls, listeners }) => [calls.filter(call => call === 'sent').length, listeners.size]), [[1, 0], [0, 0]]);
});

test('a refused or handled prompt leaves no listener', async () => {
  const handled = parts('handled'), refused = parts(new Error('closed'));
  await submitPrompt(handled.plan); await submitPrompt(refused.plan).catch(() => {});
  assert.deepEqual([handled.listeners.size, refused.listeners.size], [0, 0]);
});

test('a topic that cannot be dropped gives a warning, and the other topics go', async () => {
  const calls: string[] = [], topics = ['aaaaaaaa', 'bbbbbbbb'].map(id => ({ topic: parseTopicId(id) }));
  await dropTopics({ dropEmptyTopic: async id => { calls.push(id); if (id === 'aaaaaaaa') throw Error('closed'); }, feed: { notify: text => { calls.push(text); } } }, [...topics, {}]);
  assert.deepEqual(calls, ['aaaaaaaa', 'An empty topic stays in the list: closed', 'bbbbbbbb']);
});
