import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { RpcError } from '../webview/app/types.ts';
import type { Input, SessionEvent } from './koa-contract.ts';
import { parseTopicId } from './records.ts';
import { noTopics } from './koa-topics.ts';
import { gate, prompt, sessionFixture } from './koa-session-fixture.ts';
import { dropTopics, submitPrompt, takenBack } from './koa-submit.ts';

const input: Input = { type: 'user', id: 'send', sendId: 'send', mode: 'steer', text: 'hello', images: [] };

function parts(answer: 'accepted' | 'duplicate' | 'handled' | Error, queued: Input[] = []) {
  const calls: string[] = [], topic = parseTopicId('aaaaaaaa'), listeners = new Set<(event: SessionEvent) => void>();
  return { calls, listeners, emit: (event: SessionEvent) => { for (const listener of [...listeners]) listener(event); }, plan: { input, topic, sent: () => { calls.push('sent'); }, taken: async () => false, draft: { key: 'new', page: 'page', revision: 1 }, clear: async ({ key }: { key: string }) => { calls.push('clear ' + key); },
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
    assert.deepEqual(started.calls, ['ensure aaaaaaaa', 'submit', ...(answer === 'duplicate' ? ['clear new'] : [])]);
  }
});

const again = ({ session }: Pick<Awaited<ReturnType<typeof sessionFixture>>, 'session'>, id: string) =>
  submitPrompt({ ...parts('accepted').plan, session, input: prompt(id), topic: undefined, taken: value => takenBack(session, value) });
const stale = (error: unknown) => error instanceof RpcError && JSON.stringify(error.data) === '{"kind":"stale"}';

test('a prompt that was taken back is refused under its old id, also in the next koa, and one that waits is queued', { timeout: 20_000 }, async t => {
  const held = gate(fauxAssistantMessage('first answer')), app = await sessionFixture(t, { replies: [held.reply, ...Array.from({ length: 6 }, () => fauxAssistantMessage('more'))] });
  assert.equal(await again(app, 'first'), 'started');
  await held.entered;
  for (const id of ['mine', 'waits']) assert.equal(await again(app, id), 'queued');
  await app.session.withdraw(['mine']);
  await assert.rejects(again(app, 'mine'), stale);
  assert.deepEqual([await again(app, 'first'), await again(app, 'waits')], ['started', 'queued']);
  held.open();
  let next = app;
  for (const reason of ['reload', 'quit'] as const) {
    next = await next.reopen(reason);
    await assert.rejects(again(next, 'mine'), stale);
    for (const id of ['first', 'waits']) assert.notEqual(await again(next, id), 'handled');
  }
  assert.equal(await again(next, 'mine again'), next.session.queued.length ? 'queued' : 'started');
});

for (const end of ['an abort', 'an error'] as const) test(`a prompt whose run ended with ${end} was sent`, { timeout: 20_000 }, async t => {
  const held = gate(fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'bad request' })), app = await sessionFixture(t, { replies: [held.reply] });
  await again(app, 'first');
  await held.entered;
  if (end === 'an abort') await app.session.abort(); else held.open();
  await app.until(event => event.type === 'agent_settled');
  assert.equal(await again(app, 'first'), 'started');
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
