import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTopicId } from './records.ts';
import { prompts } from './koa-queue.ts';
import { bashCommand } from './prompt.ts';
import { makeFixture, createFakePi, koaExtension } from './koa-agent-fixture.ts';

test('the root guideline explains posts and hidden topic labels once', async () => {
  const fixture = makeFixture();
  try {
    const { pi, emit } = createFakePi();
    koaExtension(pi);
    const event: { systemPromptOptions: { promptGuidelines: string[]; sections: Record<string, string> } } = { systemPromptOptions: { promptGuidelines: [], sections: {} } };
    await emit('before_agent_start', event);
    const topics = event.systemPromptOptions.promptGuidelines.filter(rule => rule.startsWith('You talk to the user in a chat with topics, as Zulip has.'));
    assert.equal(topics.length, 1);
    assert.ok(topics[0].includes('[topic ID: NAME]') && topics[0].includes('The user sees only what you post with post_message(topic, message).'));
    assert.equal(event.systemPromptOptions.promptGuidelines.some(rule => rule.startsWith('A hidden line [topic …] names')), false);
  } finally { await fixture.restore(); }
});



test('bang commands keep shell text and context choice', () => {
  assert.deepEqual(bashCommand('! echo hi'), { command: 'echo hi', excludeFromContext: false, prefixLength: 1 });
  assert.deepEqual(bashCommand('!!echo hi\nnext'), { command: 'echo hi\nnext', excludeFromContext: true, prefixLength: 2 });
  assert.deepEqual(bashCommand('!'), { command: '', excludeFromContext: false, prefixLength: 1 });
  assert.equal(bashCommand('hello ! echo'), undefined);
});
import type { Attachment } from './koa-records.ts';

const a: Attachment = { id: 'a', name: 'a.png', path: '/tmp/a.png', kind: 'image', mimeType: 'image/png', size: 1 };
const b: Attachment = { ...a, id: 'b', name: 'b.png', path: '/tmp/b.png' };

test('equal queued texts keep their identity through take-back and delivery', t => {
  const topic = parseTopicId('aaaaaaaa'); assert.ok(topic);
  let at = 100;
  t.mock.method(Date, 'now', () => at);
  const queue = prompts(topic => topic);
  const first = { role: 'user' as const, timestamp: 0, content: '' };
  const second = { ...first }, follow = { ...first };
  const A = queue.add('', [a], undefined, topic, 'first');
  at = 200;
  const B = queue.add('', [b], undefined, topic, 'second');
  queue.queued(A, 'steer', first);
  queue.queued(B, 'steer', second);
  queue.queued(queue.add('', [b], undefined, topic, 'later'), 'followUp', follow);
  assert.deepEqual([...queue.topics()], [[topic, 200]]);
  assert.equal(queue.start(first)?.id, A.id);
  assert.deepEqual(queue.view().steering.map(row => row.id), [A.id, B.id]);
  assert.equal(queue.takeBack([second, follow], { id: A.id, topic }), undefined);
  const cleared = queue.takeBack([second, follow], { id: B.id, topic });
  assert.deepEqual(cleared?.steering.map(row => row.id), [B.id]);
  const replacement = { ...second };
  queue.queued(B, 'steer', replacement);
  assert.deepEqual(queue.view().steering.map(row => row.id), [A.id, B.id]);
  queue.end(first);
  queue.endClear();
  assert.deepEqual(queue.view().steering.map(row => row.id), [B.id]);
  assert.equal(queue.start(replacement)?.id, B.id);
  queue.end(replacement);
  assert.deepEqual([...queue.topics()], []);
});

test('an unbound queued delivery does not consume metadata for a page send', () => {
  const queue = prompts(topic => topic);
  const sent = queue.add('Page text', [a], undefined, undefined, 'page-id');
  queue.started(sent, true);
  const unbound = { role: 'user' as const, timestamp: 0, content: 'Other text' };
  assert.equal(queue.start(unbound, true), undefined);
  queue.end(unbound);
  const delivered = queue.start({ ...unbound, content: sent.text });
  assert.deepEqual([delivered?.sendId, delivered?.text, delivered?.attachments], ['page-id', 'Page text', [a]]);
});
