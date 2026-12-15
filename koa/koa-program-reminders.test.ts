import { test } from 'node:test';
import assert from 'node:assert/strict';
import { postTool, realFixture } from './koa-program-fixture.ts';
import { ofType, pollUntil } from './koa-agent-fixture.ts';
import { contentText } from './text.ts';
import { A, branch, send, waitForTurns } from './testdata/topic-program.ts';

const reminder = 'You ended your turn without post_message';

for (const outcome of ['recovers', 'still silent', 'posts', 'aborts'] as const) test(`root post reminder: ${outcome}`, async t => {
  const post = postTool(A, 'Visible answer');
  const app = await realFixture(t, { settings: { koa: { topics: { model: 'off' } } }, replies: [
    outcome === 'posts' ? { tools: [post] } : outcome === 'aborts' ? { gate: 'abort', text: 'Not sent' } : { text: 'Plain answer' },
    ...(outcome === 'recovers' ? [{ when: reminder, tools: [post] }, { when: reminder, text: '' }]
      : outcome === 'still silent' ? [{ when: reminder, text: 'Still plain' }]
      : outcome === 'posts' ? [{ text: '' }] : []),
  ] });
  const cursor = app.count();
  assert.equal((await send(app, 'A question')).status, 200);
  if (outcome === 'aborts') {
    await pollUntil(() => app.provider.requests.length === 1, 5000, 'model request');
    assert.equal((await app.post('abort', { target: 'turn' })).status, 200);
    app.provider.release('abort');
  }
  const nudged = outcome === 'recovers' || outcome === 'still silent';
  await waitForTurns(app, cursor, nudged);
  const history = branch(app);
  const notices = history.filter(entry => entry.type === 'custom_message' && contentText(entry.content).includes(reminder));
  assert.equal(notices.length, nudged ? 1 : 0);
  assert.ok(notices.every(entry => entry.type === 'custom_message' && !entry.display));
  assert.equal(app.provider.requests.length, outcome === 'recovers' ? 3 : outcome === 'aborts' ? 1 : 2);
  const posts = app.records().filter(ofType('item', record => record.item.kind === 'assistant' && !!record.item.post));
  assert.equal(new Set(posts.map(record => record.item.seq)).size, outcome === 'recovers' || outcome === 'posts' ? 1 : 0);
});
