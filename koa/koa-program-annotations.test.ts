import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleRows, waitNotice } from './testdata/row-assertions.ts';
import { fresh, postTool, realFixture, nativeSource } from './koa-program-fixture.ts';
import { ofType, pollUntil } from './koa-agent-fixture.ts';
import { A, branch, finished, reopen, send, state } from './testdata/topic-program.ts';
import type { RowModel } from './row-client.ts';

const extension = nativeSource(`{
  tools: [defineTool({ name: 'script', description: 'Run a script.', parameters: obj({}), replay: 'unsafe', execute: async (_args, api, context) => {
    for (const message of ['😀 A or B?', ' ', 'Should I proceed?']) await api.executeTool('post_message', { topic: '${A}', message }, context);
    return { output: [{ type: 'text', text: 'Done' }] };
  } })],
  async annotate(markdown) {
    await koa.append('test-request', { markdown });
    switch (markdown) {
      case '😀 A or B?': return [{ type: 'question', kind: 'choice', range: [2, 9], options: [[2, 3], [7, 8]] }];
      case 'Should I proceed?': return [{ type: 'question', kind: 'yes_no', range: [0, 17], options: [] }];
      case 'Should I stop?': return [{ type: 'question', kind: 'yes_no', range: [0, 14], options: [] }];
      case 'Rejected?': throw Error('No model');
      case 'Late?': return late.promise;
    }
    return [];
  },
  commands: [{ name: 'late', description: 'Answer late', run: async (name, ui) => {
    late.resolve([{ type: 'question', kind: 'open', range: [0, 5], options: [] }]);
    await late.promise;
    const entries: any[] = await koa.entries({ type: 'stored' });
    ui.notify(name + ' late annotations: ' + entries.filter(entry => entry.customType === 'koa.annotations' && entry.data.annotations[0].kind === 'open').length);
  } }],
}`, 'const late = Promise.withResolvers<any>();');

test('post annotations reach the rows of a script, and a failed post, a rejection or a late answer stores none', async t => {
  const app = await realFixture(t, { extensions: { 'annotations.ts': extension }, replies: [
    { tools: [{ name: 'script', args: {} }] }, { tools: [postTool(A, 'Rejected?'), postTool(A, 'Should I stop?')] }, { text: '' },
    { tools: [postTool(A, 'Late?')] }, { text: '' }, { tools: [postTool(A, 'Hello')] }, { text: '' },
  ] });
  const rows = (model: RowModel) => visibleRows(model).flatMap(row => row.kind === 'text' && row.post ? [[row.text, row.annotations]] : []);
  await finished(app, 'Ask');
  const expected = [
    ['😀 A or B?', [{ type: 'question', kind: 'choice', range: [2, 9], options: [[2, 3], [7, 8]] }]],
    ['Should I proceed?', [{ type: 'question', kind: 'yes_no', range: [0, 17] }]],
    ['Rejected?', []],
    ['Should I stop?', [{ type: 'question', kind: 'yes_no', range: [0, 14] }]],
  ];
  await pollUntil(() => rows(app.readRows()).filter(([, annotations]) => annotations.length).length === 3, 5000, 'the annotations');
  assert.deepEqual(rows(app.readRows()), expected);
  assert.deepEqual((await branch(app)).flatMap(entry => entry.type === 'custom' && entry.customType === 'test-request' ? [entry.data] : []),
    [{ markdown: '😀 A or B?' }, { markdown: 'Should I proceed?' }, { markdown: 'Rejected?' }, { markdown: 'Should I stop?' }]);
  const results = (await branch(app)).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' ? [[entry.message.toolName, entry.message.isError]] : []);
  assert.deepEqual(results, [['script', false], ['post_message', false], ['post_message', false]]);
  await pollUntil(() => app.stderr().includes('koa: No model'), 5000, 'the rejection in the log');

  await reopen(app);
  assert.deepEqual(rows(app.readRows()), expected);
  const replay = await fresh(app, t);
  await replay.until(ofType('reset'));
  assert.deepEqual(rows(replay.readRows()), expected);

  await finished(app, 'Ask late');
  const old = state(app).sessionId, cursor = app.count();
  assert.equal((await app.call('sessionsNew')).status, 200);
  await app.until(ofType('state', record => record.sessionId !== old && record.life.type === 'ready'), cursor);
  await finished(app, 'A first message');
  assert.equal((await send(app, '/late switch')).status, 200);
  const notice = await waitNotice(app, row => row.content.type === 'text' && row.content.text.startsWith('switch late'));
  assert.ok(notice.content.type === 'text');
  assert.equal(notice.content.text, 'switch late annotations: 0');
  assert.equal(state(app).life.type, 'ready');
});
