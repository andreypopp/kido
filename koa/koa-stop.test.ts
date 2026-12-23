import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { gate, notice, prompt, sessionFixture } from './koa-session-fixture.ts';

const A = 'aaaaaaaa', B = 'bbbbbbbb';

async function stopped(t: Parameters<typeof sessionFixture>[0]) {
  const held = gate(fauxAssistantMessage('cut'));
  const app = await sessionFixture(t, { replies: [held.reply, fauxAssistantMessage('for the rest'), fauxAssistantMessage('for the rest'), fauxAssistantMessage('for the rest')] });
  await app.session.submit(prompt('first', 'first', { topic: A }));
  await held.entered;
  await app.session.submit(prompt('mine', 'typed text', { topic: A, modelText: 'typed text\n/upload/file' }));
  await app.session.submit(notice('report', 'a report'));
  await app.session.submit(prompt('other', 'other topic', { topic: B }));
  const from = app.events.length, taken = await app.session.withdraw(['mine']);
  await app.session.abort();
  await app.until(event => event.type === 'entry' && JSON.stringify(event.entry).includes('for the rest'), from);
  await app.until(() => !app.session.working && !app.session.queued.length);
  return { app, taken, text: async () => JSON.stringify(await app.store.since(0)) };
}

test('a Stop returns the prompt of its topic as typed, and the report and the other topic are answered', { timeout: 10_000 }, async t => {
  const { app, taken, text } = await stopped(t), entries = await text();
  assert.deepEqual(taken.map(input => input.type === 'user' && [input.id, input.text]), [['mine', 'typed text']]);
  assert.equal(entries.includes('typed text'), false);
  assert.ok(entries.includes('a report') && entries.includes('other topic'));
  assert.deepEqual(app.session.queued, []);
});

test('a taken-back prompt runs when it is sent again with a new id, and its old id is a duplicate', { timeout: 10_000 }, async t => {
  const { app, text } = await stopped(t);
  assert.equal(await app.session.submit(prompt('mine', 'typed text', { topic: A })), 'duplicate');
  assert.equal((await text()).includes('typed text'), false);
  app.faux.appendResponses([fauxAssistantMessage('second answer')]);
  assert.equal(await app.session.submit(prompt('mine-again', 'typed text', { topic: A })), 'accepted');
  assert.ok((await text()).includes('typed text'));
});

test('an abort with no run and no queue changes nothing', { timeout: 10_000 }, async t => {
  const { session, store } = await sessionFixture(t);
  const before = await store.since(0);
  await session.abort();
  assert.deepEqual(await store.since(0), before);
  assert.equal(session.working, false);
});
