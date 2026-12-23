import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentFixture, captureStatusRecords, getRows, pollUntil } from './koa-agent-fixture.ts';

test('the record of a service is idle, that of a job works, and their texts are clean and bounded', async t => {
  const written = captureStatusRecords(t), s = await agentFixture(t), end = s.gate('end');
  const latest = (title: string) => getRows(s.fx.posts('/panes/pane_1/status').at(-1) ?? { records: [] }, 'records').find(record => record.title === title);
  await s.run(s.root, 'async_bash', { topic: 'work', name: 'server', service: true, command: end.wait });
  await s.run(s.root, 'async_bash', { topic: 'work', name: 'λ'.repeat(32), command: `${end.wait} # ${'λ'.repeat(1100)}` });
  await s.run(s.root, 'async_bash', { topic: 'work', name: 'a:b; λ', command: `${end.wait};\n: '\x1b\x9b λ'` });
  await pollUntil(() => !!latest('a:b; λ'), 5000, 'the records');
  assert.equal(latest('server')?.state, 'idle');
  assert.equal(latest('λ'.repeat(32))?.state, 'working');
  const msg = String(latest('λ'.repeat(32))?.msg);
  assert.ok(Buffer.byteLength(msg) <= 2048 && Buffer.byteLength(msg) > 2044 && msg.endsWith('λ'), 'cut at a whole character');
  assert.doesNotMatch(String(latest('a:b; λ')?.msg), /\p{Cc}/u);
  assert.deepEqual(written, [], 'nothing goes to the terminal');
});
