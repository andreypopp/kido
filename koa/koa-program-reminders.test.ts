import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleRows } from './testdata/row-assertions.ts';
import { postTool, realFixture, nativeSource } from './koa-program-fixture.ts';
import { pollUntil } from './koa-agent-fixture.ts';
import { contentText } from './text.ts';
import { A, branch, send, waitForTurns } from './testdata/topic-program.ts';

const reminder = 'You ended your turn without post_message';

const script = nativeSource(`{ tools: [defineTool({ name: 'script', description: 'Run a script.', parameters: obj({}), replay: 'unsafe', execute: async (_args, api, context) => {
  const { output } = await api.executeTool('post_message', { topic: '${A}', message: 'Visible answer' }, context);
  return { output };
} })] }`);

for (const outcome of ['recovers', 'still silent', 'posts', 'script posts', 'invalid post', 'aborts'] as const) test(`root post reminder: ${outcome}`, async t => {
  const post = postTool(A, 'Visible answer');
  const app = await realFixture(t, { settings: { koa: { topics: { model: 'off' } } }, extensions: { 'script.ts': script }, replies: [
    outcome === 'posts' ? { tools: [post] } : outcome === 'script posts' ? { tools: [{ name: 'script', args: {} }] } : outcome === 'invalid post' ? { tools: [{ name: 'post_message', args: { topic: A } }] } : outcome === 'aborts' ? { gate: 'abort', text: 'Not sent' } : { text: 'Plain answer' },
    ...(outcome === 'recovers' ? [{ when: reminder, tools: [post] }, { when: reminder, text: '' }]
      : outcome === 'still silent' ? [{ when: reminder, text: 'Still plain' }]
      : outcome === 'posts' || outcome === 'script posts' || outcome === 'invalid post' ? [{ text: '' }] : []),
  ] });
  const cursor = app.count();
  assert.equal((await send(app, 'A question')).status, 200);
  if (outcome === 'aborts') {
    await pollUntil(() => app.provider.requests.length === 1, 5000, 'model request');
    assert.equal((await app.call('abort', { target: 'turn' })).status, 200);
    app.provider.release('abort');
  }
  const nudged = outcome === 'recovers' || outcome === 'still silent';
  await waitForTurns(app, cursor, nudged);
  const history = await branch(app);
  const notices = history.filter(entry => entry.type === 'custom_message' && contentText(entry.content).includes(reminder));
  assert.equal(notices.length, nudged ? 1 : 0);
  assert.ok(notices.every(entry => entry.type === 'custom_message' && !entry.display));
  assert.equal(app.provider.requests.length, outcome === 'recovers' ? 3 : outcome === 'aborts' ? 1 : 2);
  const posts = visibleRows(app.readRows()).flatMap(row => row.kind === 'text' && row.post ? [row.item] : []);
  assert.equal(new Set(posts).size, outcome === 'aborts' || outcome === 'still silent' || outcome === 'invalid post' ? 0 : 1);
});
