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

test('queued topic activity keeps each send time until delivery or take-back', t => {
  const topic = parseTopicId('aaaaaaaa'); assert.ok(topic);
  let at = 100;
  t.mock.method(Date, 'now', () => at);
  const queue = prompts();
  queue.add('first', 'steer', [], undefined, topic);
  at = 200; queue.add('second', 'followUp', [], undefined, topic);
  queue.update({ steering: ['first'], followUp: ['second'] });
  assert.deepEqual([...queue.topics()], [[topic, 200]]);
  at = 300; queue.update({ steering: [], followUp: ['second'] });
  assert.deepEqual([...queue.topics()], [[topic, 200]]);
  queue.start('first');
  queue.beginClear(); queue.takeBack({ steering: [], followUp: ['second'] }); queue.endClear();
  assert.deepEqual([...queue.topics()], []);
});

test('equal prompt texts follow pi queue mode, not submission order', () => {
  const queue = prompts();
  queue.add('same', 'followUp', [a]); queue.add('same', 'steer', [b]);
  queue.update({ steering: [], followUp: ['same'] });
  queue.update({ steering: ['same'], followUp: ['same'] });
  queue.update({ steering: [], followUp: ['same'] });
  assert.deepEqual((queue.start('same')?.attachments ?? []), [b]);
  queue.update({ steering: [], followUp: [] });
  assert.deepEqual((queue.start('same')?.attachments ?? []), [a]);
  queue.add('', 'followUp', [a]); queue.add('', 'steer', [b]);
  assert.deepEqual((queue.start('')?.attachments ?? []), [b]); assert.deepEqual((queue.start('')?.attachments ?? []), [a]);
});

test('delivered empty texts do not remain in the queue or return in take-back', () => {
  const queue = prompts();
  queue.add('', 'followUp', [a]); queue.update({ steering: [], followUp: [''] });
  queue.add('', 'steer', [b]); queue.update({ steering: [''], followUp: [''] });
  assert.deepEqual((queue.start('')?.attachments ?? []), [b]);
  assert.deepEqual(queue.view(), { steering: [], followUp: [{ text: '', attachments: [a] }] });
  assert.deepEqual((queue.start('')?.attachments ?? []), [a]);
  assert.deepEqual(queue.view(), { steering: [], followUp: [] });
  queue.beginClear();
  assert.deepEqual(queue.takeBack({ steering: [''], followUp: [''] }), { steering: [], followUp: [] });
  queue.endClear();
  queue.add('', 'steer', [a]); queue.update({ steering: [''], followUp: ['external'] });
  queue.update({ steering: [], followUp: ['external'] });
  assert.deepEqual((queue.start('')?.attachments ?? []), [a]);
  queue.add('', 'steer', [b]); queue.update({ steering: [''], followUp: ['external'] });
  assert.deepEqual(queue.view(), { steering: [{ text: '', attachments: [b] }], followUp: [{ text: 'external', attachments: [] }] });
});

test('a delivering duplicate is not in the visible queue or taken back', () => {
  const queue = prompts();
  queue.add('same', 'steer', [a]); queue.add('same', 'steer', [b]);
  queue.update({ steering: ['same', 'same'], followUp: [] });
  queue.update({ steering: ['same'], followUp: [] });
  assert.deepEqual(queue.view(), { steering: [{ text: 'same', attachments: [b] }], followUp: [] });
  queue.beginClear(); queue.update({ steering: [], followUp: [] });
  assert.deepEqual(queue.takeBack({ steering: ['same'], followUp: [] }), { steering: [{ text: 'same', attachments: [b] }], followUp: [] });
  queue.endClear();
  assert.deepEqual((queue.start('same')?.attachments ?? []), [a]);
});
