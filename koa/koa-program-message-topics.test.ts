import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { realFixture } from './koa-program-fixture.ts';
import { ofType, pollUntil } from './koa-agent-fixture.ts';
import type { Routes } from './page/http.ts';
import type { RunsReply } from './koa-records.ts';

const A = 'aaaaaaaa', B = 'bbbbbbbb';
test('another chat steers the same run and each user message owns its topic', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'first', text: 'first output' }, { text: 'second output' }] });
  const send = (text: string, topic: string) => app.post('prompt', { topic, text, mode: 'prompt', attachments: [] });
  await send('alpha question', A);
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'first request');
  await send('beta question', B);
  const queued = await app.until(ofType('state', record => record.queue.steering.some(row => row.text === 'beta question')));
  assert.equal('held' in queued, false);
  assert.deepEqual(queued.queue.steering.map(row => 'topic' in row ? row.topic : undefined), [B]);
  const cursor = app.count(); app.provider.release('first');
  const idle = await app.until(ofType('state', record => !record.turn && app.provider.requests.length === 2), cursor);
  assert.ok(idle.sessionFile);
  const branch = SessionManager.open(idle.sessionFile).getBranch();
  assert.equal(branch.some(entry => entry.type === 'custom_message' && entry.customType === 'koa.turn'), false);
  const entries = branch.filter(entry => entry.type === 'custom' && entry.customType === 'koa.message');
  assert.equal(entries.length, 2);
  assert.match(JSON.stringify(app.provider.requests[1].body.messages), /\[topic bbbbbbbb: New topic\]/);
  const page: Routes['/items']['response'] = await (await fetch(app.url(`items?topic=${B}&before=${Number.MAX_SAFE_INTEGER}`))).json();
  assert.ok(page.items.some(item => item.kind === 'user' && item.text === 'beta question' && item.topic === B));
  assert.ok(page.items.filter(item => item.kind === 'assistant').every(item => item.topic === undefined));
});

test('a stop takes back only its chats prompts and resends other chats in order', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'initial', text: 'aborted' }, { gate: 'other', text: 'other reply' }, { text: 'last reply' }] });
  const send = (text: string, topic: string, mode = 'prompt') => app.post('prompt', { topic, text, mode, attachments: [] });
  await send('initial', A);
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'initial request');
  await send('take back', A); await send('other first', B); await send('other second', B, 'follow_up');
  assert.equal((await app.post('abort', { target: 'turn' })).status, 200);
  const result = await app.post('queue/clear', { topic: A });
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).steering.map((row: { text: string }) => row.text), ['take back']);
  await pollUntil(() => app.provider.requests.length === 2, 5000, 'other chat restarted');
  const state = app.records().filter(ofType('state')).at(-1); assert.ok(state);
  assert.deepEqual(state.queue.followUp.map(row => [row.text, row.topic]), [['other second', B]]);
  app.provider.release('initial'); app.provider.release('other');
  await app.until(ofType('state', record => !record.turn && app.provider.requests.length === 3));
  const users = app.records().filter(ofType('item', record => record.item.kind === 'user')).map(record => record.item).filter(item => item.kind === 'user');
  assert.deepEqual(users.map(item => [item.text, item.topic]), [['initial', A], ['other first', B], ['other second', B]]);
});

test('a users move changes only that row and leaves the models rows session wide', async t => {
  const noPost = { when: 'You ended your turn without post_message', text: '' };
  const app = await realFixture(t, { replies: [{ text: 'A reply' }, noPost, { text: 'B reply' }, noPost] });
  for (const [text, topic] of [['one', A], ['two', B]]) {
    let cursor = app.count();
    assert.equal((await app.post('prompt', { topic, text, mode: 'prompt', attachments: [] })).status, 200);
    for (let turn = 0; turn < 2; turn++) {
      const busy = await app.until(ofType('state', record => !!record.turn), cursor);
      const idle = await app.until(ofType('state', record => !record.turn), app.records().indexOf(busy) + 1);
      cursor = app.records().indexOf(idle) + 1;
    }
  }
  const get = async (topic: string): Promise<Routes['/items']['response']> => (await fetch(app.url(`items?topic=${topic}&before=${Number.MAX_SAFE_INTEGER}`))).json();
  const page = await get(A), user = page.items.find(item => item.kind === 'user'); assert.ok(user);
  assert.equal((await app.post('topics/turn', { epoch: page.epoch, seq: user.seq, topic: B })).status, 200);
  const moved = await get(B);
  assert.deepEqual(moved.items.filter(item => item.kind === 'user').map(item => item.topic), [B, B]);
  const all = await get('all');
  const refs = all.items.flatMap(item => item.kind === 'work' ? [{ seq: item.seq, revision: item.revision }] : []);
  const response = await app.post('runs', { type: 'details', topic: 'all', epoch: all.epoch, refs });
  assert.equal(response.status, 200);
  const detail: RunsReply = await response.json(); assert.equal(detail.type, 'details');
  const replies = detail.groups.flatMap(group => group.items.flatMap(item => item.kind === 'assistant' && !item.topic
    ? item.blocks.flatMap(block => block.type === 'output' ? [block.text] : []) : []));
  assert.deepEqual(replies, ['A reply', 'B reply']);
  assert.deepEqual(app.provider.violations, []);
});

for (const action of ['remove', 'merge'] as const) test(`pending prompts occupy a topic through ${action}`, async t => {
  const app = await realFixture(t, { replies: [{ gate: 'hold', text: 'reply' }] });
  await app.post('prompt', { topic: A, text: 'working', mode: 'prompt', attachments: [] });
  await pollUntil(() => app.provider.requests.length === 1);
  for (const text of ['first', 'second']) await app.post('prompt', { topic: B, text, mode: 'prompt', attachments: [] });
  if (action === 'merge') {
    assert.equal((await app.post('topics/merge', { from: B, into: A })).status, 200);
    const state = await app.until(ofType('state', record => 'merged' in record && record.merged.some(([from, into]) => from === B && into === A)));
    assert.deepEqual(state.queue.steering.map(row => row.topic), [A, A]);
    const result = await app.post('queue/clear', { topic: A });
    assert.equal(result.status, 200);
    assert.deepEqual((await result.json()).steering.map((row: { text: string }) => row.text), ['first', 'second']);
  } else {
    const queued = await app.until(ofType('state', record => record.queue.steering.length === 2));
    const [first, second] = queued.queue.steering;
    assert.equal((await app.post('queue/remove', { topic: B, id: first.id })).status, 200);
    await app.post('topics/name', { topic: A, name: 'After remove' });
    const state = await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === A && row.name === 'After remove')));
    assert.ok('topics' in state);
    assert.equal(state.topics.some(row => row.id === B), true);
    assert.deepEqual(state.queue.steering.map(row => [row.id, row.text, row.topic]), [[second.id, 'second', B]]);
    assert.equal((await app.post('queue/clear', { topic: null })).status, 400);
    const cleared = await app.post('queue/clear', { topic: undefined });
    assert.equal(cleared.status, 200);
    assert.deepEqual((await cleared.json()).steering, state.queue.steering);
  }
});

test('a failed resend returns the selected prompt and every undelivered prompt', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'hold', text: 'reply' }] });
  await app.post('prompt', { topic: A, text: 'working', mode: 'prompt', attachments: [] });
  await pollUntil(() => app.provider.requests.length === 1);
  await app.post('prompt', { topic: A, text: 'selected', mode: 'prompt', attachments: [] });
  const uploaded = await (await app.post('attachments', { name: 'resend.txt', type: 'text/plain', size: 1 })).json();
  assert.equal((await fetch(app.url(`attachments/${uploaded.id}/0`), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array([120]) })).status, 200);
  await app.post('prompt', { topic: B, text: 'retained', mode: 'prompt', attachments: [uploaded.id] });
  const { rm } = await import('node:fs/promises');
  await rm(uploaded.path);
  const response = await app.post('queue/clear', { topic: A });
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.deepEqual(body.unsent.steering.map((row: { text: string; topic: string }) => [row.text, row.topic]), [['selected', A], ['retained', B]]);
});

test('removing a page prompt preserves a queued extension prompt', async t => {
  const app = await realFixture(t, {
    replies: [{ gate: 'hold', text: 'first' }, { text: 'second' }],
    extensions: { 'external.ts': `export default function(pi) { pi.registerCommand('external', { description: 'fixture', handler: async () => {
      pi.sendUserMessage('External prompt kept', { deliverAs: 'steer' });
    } }); }` },
  });
  await app.post('prompt', { topic: A, text: 'working', mode: 'prompt', attachments: [] });
  await pollUntil(() => app.provider.requests.length === 1);
  await app.post('prompt', { topic: A, text: '/external', mode: 'prompt', attachments: [] });
  await app.post('prompt', { topic: A, text: 'Page prompt removed', mode: 'prompt', attachments: [] });
  const queued = await app.until(ofType('state', record => record.queue.steering.length === 1));
  assert.equal((await app.post('queue/remove', { topic: A, id: queued.queue.steering[0].id })).status, 200);
  app.provider.release('hold');
  await app.until(ofType('item', record => record.item.kind === 'user' && record.item.text === 'External prompt kept'));
  await app.until(ofType('state', record => !record.turn && app.provider.requests.length === 2));
  assert.doesNotMatch(JSON.stringify(app.provider.requests[1].body.messages), /Page prompt removed/);
});

test('real pi take-back preserves queued child reports and job notices exactly once', async t => {
  const app = await realFixture(t, {
    replies: [{ gate: 'hold', text: 'first reply' }, { text: 'notices received' }],
    settings: { steeringMode: 'all' },
    extensions: { 'deliver.ts': `export default function(pi) { pi.registerCommand('deliver', { description: 'fixture deliveries', handler: async () => {
      pi.sendMessage({ customType: 'ko-agent', content: 'Unique child report', display: false, details: { topic: 'aaaaaaaa' } }, { deliverAs: 'steer' });
      pi.sendMessage({ customType: 'ko-notice', content: 'Unique job notice', display: false, details: { topic: 'aaaaaaaa' } }, { deliverAs: 'steer' });
    } }); }` },
  });
  await app.post('prompt', { topic: A, text: 'working', mode: 'prompt', attachments: [] });
  await pollUntil(() => app.provider.requests.length === 1);
  await app.post('prompt', { topic: B, text: 'take back user text', mode: 'prompt', attachments: [] });
  assert.equal((await app.post('prompt', { topic: A, text: '/deliver', mode: 'prompt', attachments: [] })).status, 200);
  assert.equal((await app.post('queue/clear', { topic: B })).status, 200);
  app.provider.release('hold');
  await app.until(ofType('state', record => !record.turn && app.provider.requests.length === 2));
  const messages = JSON.stringify(app.provider.requests[1].body.messages);
  assert.equal(messages.includes('take back user text'), false);
  for (const text of ['Unique child report', 'Unique job notice']) assert.equal(messages.split(text).length - 1, 1, text);
});

test('real pi keeps a queued first topic in every state through message start', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'hold', text: 'first' }, { text: 'second' }] });
  await app.post('prompt', { topic: A, text: 'working', mode: 'prompt', attachments: [] });
  await pollUntil(() => app.provider.requests.length === 1);
  const cursor = app.count();
  await app.post('prompt', { topic: B, text: 'queued first send', mode: 'prompt', attachments: [] });
  const queued = await app.until(ofType('state', record => record.queue.steering.some(row => row.topic === B)), cursor);
  const id = queued.queue.steering[0].id;
  const accepted = app.records().findIndex((record, index) => index >= cursor && record.type === 'state' && record.queue.steering.some(row => row.topic === B));
  app.provider.release('hold');
  const delivered = await app.until(ofType('item', record => record.item.kind === 'user' && record.item.sendId === id), accepted);
  assert.equal(delivered.item.kind === 'user' && delivered.item.text, 'queued first send');
  await app.until(ofType('state', record => record.queue.steering.length === 0), accepted);
  const frames = app.records().slice(accepted);
  const itemIndex = frames.indexOf(delivered);
  assert.ok(itemIndex > 0);
  for (const record of frames.slice(0, itemIndex)) if (record.type === 'state') assert.equal(record.queue.steering.some(row => row.id === id), true);
  for (const record of app.records().slice(accepted)) if (record.type === 'state' && 'topics' in record) assert.equal(record.topics.some(row => row.id === B), true);
});
