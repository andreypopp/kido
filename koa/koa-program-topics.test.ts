import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { upload, posted, realFixture, writeSession } from './koa-program-fixture.ts';
import { ofType, pollUntil, gatedCommand, selfPane } from './koa-agent-fixture.ts';
import type { Ref, RowsPage, RunsReply, WireRow } from './koa-records.ts';
import type { RowModel } from './row-client.ts';
import { parseTopicId } from './records.ts';
import { TOPIC, MESSAGE } from './koa-topics.ts';
import { contentText, isRecord } from './text.ts';
import { A, B, send, state, branch, finished, type App } from './testdata/topic-program.ts';
const visible = (model: RowModel, name: string) => {
  const topic = parseTopicId(name); assert.ok(topic);
  return model.scopes.get(topic)?.list.rows ?? [];
};
const users = (rows: WireRow[]) => rows.filter(row => row.kind === 'user');
const command = (row: WireRow) => row.kind === 'notice' && row.notice.name === 'command';
const refsOf = (rows: WireRow[]): Ref[] => [...new Map(rows.flatMap(row => row.kind === 'run' ? row.parts.flatMap(part =>
  part.type === 'ref' ? [[part.ref.seq + ':' + (part.ref.part ?? 'all'), part.ref] as const] : []) : [])).values()];

async function stepsIn(app: App, topic: string, page: { epoch: string; rows: WireRow[] }) {
  const response = await app.call('runs', { type: 'details', topic, epoch: page.epoch, refs: refsOf(page.rows) });
  assert.equal(response.status, 200);
  const detail: RunsReply = await response.json(); assert.equal(detail.type, 'details');
  return [...detail.groups.flatMap(group => group.steps), ...page.rows.flatMap(row => row.kind === 'run' ?
    row.parts.flatMap(part => part.type === 'step' ? [part.step] : []) : [])];
}

const reminder = 'You ended your turn without post_message';
const noPost = { when: reminder, text: '' };
const silent = (text: string) => [{ text }, noPost];

test('rebuilding a moved bash notice keeps its topic without classifying again', async t => {
  const gate = 'release-moved-job';
  const app = await realFixture(t, { env: { KO_JOB_MOVE_MS: '50' }, models: [{ provider: 'fake', id: 'fake-model' }, { provider: 'fake', id: 'small' }],
    settings: { koa: { topics: { model: 'fake/small' } } }, replies: [
      { when: 'start bash', tools: [{ name: 'bash', args: { command: gatedCommand(gate, '', 'done\n') } }] }, ...posted(A, 'Job moved'),
      { model: 'small', when: 'start bash', text: 'Background work' }, { when: 'still running', text: '' }, { when: 'job ', text: '' },
    ],
  });
  const cursor = app.count();
  assert.equal((await send(app, 'start bash', A)).status, 200);
  await app.until(ofType('state', record => 'topics' in record && record.topics.some(topic => topic.id === A && topic.name === 'Background work') && !!record.jobs.length), cursor);
  await app.until(ofType('state', record => !record.turn && !!record.jobs.length), cursor);
  const ending = app.count();
  await writeFile(join(app.cwd, gate), '');
  await pollUntil(() => branch(app).some(entry => entry.type === 'custom_message' && entry.customType === 'ko-notice'), 5000, 'saved job notice');
  const noticeTurn = await app.until(ofType('state', record => !!record.turn && !record.jobs.length), ending);
  await app.until(ofType('state', record => !record.turn && !record.jobs.length), app.records().indexOf(noticeTurn) + 1);
  const owned = branch(app).find(entry => entry.type === 'custom_message' && entry.customType === 'ko-notice');
  assert.ok(owned?.type === 'custom_message');
  assert.ok(isRecord(owned.details));
  assert.equal(owned.details.topic, A);
  const calls = app.provider.requests.length, file = state(app).sessionFile; assert.ok(file);
  const switching = app.count();
  assert.equal((await app.call('sessionsSwitch', { path: file })).status, 200);
  await app.until(ofType('state', record => record.life.type === 'ready'), switching);
  const page = await fetchRows(app, A);
  assert.ok((await stepsIn(app, A, page)).some(step => step.kind === 'job'));
  assert.equal(app.provider.requests.length, calls);
  assert.deepEqual(app.provider.violations, []);
});

test('a child-only topic stays readable while its child is live', async t => {
  const app = await realFixture(t, { panes: [selfPane()], settings: { koa: { topics: { model: 'off' } } }, replies: [
    { when: 'spawn', tools: [{ name: 'spawn_agent', args: { topic: 'Work', name: 'kid', task: 'wait', model: 'fake/fake-model' } }] },
    { when: 'spawn', text: 'started' }, { when: 'wait', gate: 'child', text: 'done' }, { when: 'message from', text: 'noted' },
  ] });
  try {
    await send(app, 'spawn');
    const root = await app.until(ofType('state', record => 'topics' in record && record.topics.some(topic => topic.name === 'Work') && !!record.children?.length));
    assert.ok('topics' in root);
    const topic = root.topics.find(topic => topic.name === 'Work'); assert.ok(topic);
    const child = root.children?.find(child => child.name === 'kid'); assert.ok(child);
    let address = '';
    await pollUntil(async () => { address = (await app.statusRevisions()).at(-1)?.status.records.find(record => record.title === 'Work')?.id ?? ''; return !!address; });
    assert.equal(topic.record, address);
    const stream = await app.subscribe(child.id);
    const childState = await stream.until(ofType('state'));
    assert.equal((await app.call('seen', { sessionId: root.sessionId, topics: [] })).status, 200);
    assert.equal(state(app).view.id, root.view.id);
    assert.equal(childState.view.id, child.view);
    const page = await fetchRows(app, topic.id);
    assert.deepEqual(page.rows.filter(row => row.kind !== 'card'), []);
    assert.equal((await app.call('topicsArchive', { topic: topic.id, archived: true })).status, 200);
    await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === topic.id && row.archived)));
    const cursor = app.count();
    assert.equal((await app.call('topicsArchive', { topic: topic.id, archived: false })).status, 200);
    const restored = await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === topic.id && !row.archived)), cursor);
    assert.ok('topics' in restored);
    const row = restored.topics.find(row => row.id === topic.id);
    assert.ok(row);
    assert.ok(row.at !== undefined && child.started !== undefined && Math.abs(row.at - child.started) < 1000, 'a child-only topic has the time of its spawn');
  } finally { app.provider.release('child'); }
});

test('topic labels rise without a stream, fall on a read, and stay absent for a read during the hold', async t => {
  const app = await realFixture(t, { panes: [selfPane()], settings: { koa: { topics: { model: 'off' } } }, replies: [...posted(A, 'answer'), ...posted(A, 'quick answer'), ...posted(B, 'other topic')] });
  const sessionId = state(app).sessionId;
  assert.ok(sessionId);
  const record = async () => (await app.statusRevisions()).at(-1)?.status.records.find(record => record.id.startsWith('topic/'));
  const label = async () => (await record())?.label;
  app.disconnect();
  assert.equal((await send(app, 'First topic')).status, 200);
  await pollUntil(async () => await label() === '1', 5000, 'unread label without a stream');
  const address = (await record())?.id;
  assert.ok(address);
  const read = () => app.call('seen', { sessionId, topics: [{ topic: A, at: Number.MAX_SAFE_INTEGER }] });
  assert.equal((await read()).status, 200);
  await pollUntil(async () => await label() === undefined, 5000, 'cleared unread label');

  const peer = await app.subscribe(state(app).view.id);
  await peer.until(ofType('reset'));
  const from = (await app.statusRevisions()).length;
  assert.equal((await send(app, 'Second prompt')).status, 200);
  await peer.until(ofType('unread', row => row.topics.some(topic => topic.topic === A)));
  assert.equal(await label(), undefined, 'the rise has not been published');
  assert.equal((await read()).status, 200);
  await peer.until(ofType('unread', row => !row.topics.length), peer.records().findIndex(ofType('unread', row => row.topics.length)) + 1);
  assert.equal((await send(app, 'Other topic', B)).status, 200);
  await pollUntil(async () => (await app.statusRevisions()).at(-1)?.status.records.some(row => row.id !== address && row.label === '1') === true,
    5000, 'later unread label');
  assert.equal((await app.statusRevisions()).slice(from).some(({ status }) => status.records.some(row => row.id === address && row.label !== undefined)), false);
});

test('unit3 cross-topic Return steers during work and explicit follow-up keeps its mode', async t => {
  const app = await realFixture(t, { settings: { koa: { topics: { model: 'off' } } }, replies: [
    { gate: 'working', text: 'initial reply' }, { text: 'steered reply' }, ...posted(A, 'followed reply'),
  ] });
  const cursor = app.count(), sendId = 'c68885a6-1fe6-47ff-8177-a43f4099bfba';
  await send(app, 'A working', A);
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'working request');
  try {
    const discardedId = 'c68885a6-1fe6-47ff-8177-a43f4099bfbb', discardedTopic = 'cccccccc', from = app.count();
    assert.deepEqual(await (await app.call('prompt', { topic: discardedTopic, text: 'New topic', mode: 'prompt', attachments: [], sendId: discardedId })).json(), { disposition: 'queued' });
    await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === discardedTopic) && record.queue.steering.some(row => row.id === discardedId)), from);
    const removed = app.count();
    assert.equal((await app.call('queueRemove', { id: discardedId, topic: discardedTopic })).status, 200);
    const next = await app.until(ofType('state', record => 'topics' in record && !record.queue.steering.some(row => row.id === discardedId)), removed);
    assert.ok('topics' in next);
    assert.equal(next.topics.some(row => row.id === discardedTopic), false);
    assert.deepEqual(await (await app.call('prompt', { topic: B, text: 'B steer', mode: 'prompt', attachments: [], sendId })).json(), { disposition: 'queued' });
    assert.deepEqual(await (await app.call('prompt', { topic: A, text: 'A follow', mode: 'follow_up', attachments: [] })).json(), { disposition: 'queued' });
    const queued = await app.until(ofType('state', record => record.queue.steering.some(row => row.text === 'B steer') && record.queue.followUp.some(row => row.text === 'A follow')));
    const steer = queued.queue.steering.find(row => row.text === 'B steer');
    assert.equal(steer?.topic, B);
    assert.equal(steer?.id, sendId);
    assert.equal(queued.queue.followUp.find(row => row.text === 'A follow')?.topic, A);
  } finally { app.provider.release('working'); }
  await app.until(ofType('state', record => !record.turn && !record.queue.steering.length && !record.queue.followUp.length), cursor);
  const delivered = (await pageRows(app)).rows.find(item => item.kind === 'user' && item.text === 'B steer');
  assert.equal(delivered?.kind === 'user' ? delivered.sendId : undefined, sendId);
  assert.ok(app.provider.requests.some(request => JSON.stringify(request.body.messages).includes('B steer')));
  assert.ok(app.provider.requests.some(request => JSON.stringify(request.body.messages).includes('A follow')));
  assert.deepEqual(app.provider.violations, []);
});

test('archive notices enter context without a turn or a page row', async t => {
  const app = await realFixture(t, { settings: { koa: { topics: { model: 'off' } } }, replies: [
    ...posted(A, 'initial'), ...silent('next'),
    { tools: [{ name: 'post_message', args: { topic: A, message: 'New input answer' } }] }, { text: 'done' },
  ], extensions: { 'back.ts': `export default function(pi){pi.registerCommand('back',{description:'navigate to the current leaf',handler:async(_args,ctx)=>{const entry=ctx.sessionManager.getLeafId();await ctx.navigateTree(entry,{summarize:false})}})}` } });
  await finished(app, 'Archive subject');
  await app.call('topicsName', { topic: A, name: 'Archive subject' });
  const notices = () => branch(app).flatMap(entry => entry.type === 'custom_message' && entry.customType === 'koa.topic-notice' ? [entry] : []);
  const before = await pageRows(app), cursor = app.count();
  const root = state(app);
  assert.ok('topics' in root);
  const address = root.topics.find(topic => topic.id === A)?.record;
  assert.ok(address);
  const peer = await app.subscribe(state(app).view.id);
  await peer.until(ofType('reset'));
  const count = peer.records().filter(ofType('state')).length;
  assert.deepEqual([
    Object.hasOwn(root.view, 'selection'),
    (await app.post('view', { type: 'root', sessionId: root.sessionId, selection: { type: 'all' } })).status,
    (await app.post('view', { type: 'record', sessionId: root.sessionId, id: address })).status,
    peer.records().filter(ofType('state')).length,
  ], [false, 404, 404, count]);
  assert.equal((await app.call('topicsArchive', { topic: A, archived: true })).status, 200);
  assert.equal(notices().length, 2);
  assert.equal(notices()[0].content, `[topic ${A}: Archive subject] The user renamed this topic from "New topic" to "Archive subject".`);
  assert.equal(notices()[1].content, `[topic ${A}: Archive subject] The user archived this topic. Post into it only when it has new input.`);
  assert.equal(notices()[1].display, false);
  assert.equal(state(app).turn, undefined); assert.equal(app.provider.requests.length, 2);
  assert.deepEqual((await pageRows(app)).rows, before.rows);
  assert.equal(app.records().slice(cursor).filter(ofType('rows', record => record.changes.some(change => change.rows.length))).length, 0);
  await app.call('topicsArchive', { topic: A, archived: true });
  assert.equal(notices().length, 2);

  const archived = await peer.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === A && row.archived)));
  await finished(app, 'Next request', A, true);
  const after = state(app); assert.ok('topics' in after);
  assert.ok(after.view.type === 'root');

  assert.equal(after.topics.find(row => row.id === A)?.archived, false, 'a delivered user prompt restores its topic');
  await peer.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === A && !row.archived)), peer.records().indexOf(archived) + 1);
  assert.equal(notices().length, 2);
  assert.match(JSON.stringify(app.provider.requests[2].body.messages), /The user archived this topic\. Post into it only when it has new input\./);
  await app.call('topicsArchive', { topic: A, archived: true });
  await app.call('topicsArchive', { topic: A, archived: false });
  assert.equal(notices().length, 4);
  assert.equal(notices()[3].content, `[topic ${A}: Archive subject] The user restored this topic from the archive.`);
  await app.call('topicsArchive', { topic: A, archived: true });
  await finished(app, 'New input', B);
  assert.equal(notices().length, 5);
  const current = state(app); assert.ok('topics' in current); assert.equal(current.topics.find(row => row.id === A)?.archived, false);
  const live = await pageRows(app), cursorBefore = app.count();
  assert.equal((await send(app, '/back')).status, 200);
  assert.deepEqual(await pageRows(app), live);
  assert.deepEqual(app.records().slice(cursorBefore).filter(ofType('reset')), []);
  const sessionFile = state(app).sessionFile; assert.ok(sessionFile);
  const resumed = await realFixture(t, { replies: [], args: ['--session', sessionFile] });
  for (const { rows } of [live, await pageRows(resumed)]) {
    assert.equal(rows.some(item => JSON.stringify(item).includes('The user archived this topic') || JSON.stringify(item).includes('The user restored this topic')), false);
  }
  assert.deepEqual(app.provider.violations, []);
});

test('root posts go to new and saved UUID topics and copy excludes plain model output', async t => {
  const existing = '11111111-1111-4111-8111-111111111111';
  const app = await realFixture(t, { settings: { koa: { topics: { model: 'off' } } }, setup: async ({ cwd, sessions }) => {
    const file = await writeSession(cwd, sessions, 1, 'Saved session');
    const manager = SessionManager.open(file);
    manager.appendCustomEntry(TOPIC, { topic: existing, change: { type: 'made' } });
    manager.appendCustomEntry(MESSAGE, { type: 'user', topic: existing, at: 1, index: 0 });
    return ['--session', file];
  }, replies: [
    { text: 'Private work', tools: [{ name: 'post_message', args: { topic: existing, message: 'Answer A' }, pieces: 8 }, { name: 'post_message', args: { topic: 'Another subject', message: 'Answer B' } }] },
    { gate: 'list', tools: [{ name: 'list_topics', args: {} }] },
    { text: 'More work, not an answer' },
  ] });
  const cursor = app.count();
  const resumed = state(app); assert.ok('topics' in resumed);
  assert.ok(resumed.topics.some(topic => topic.id === existing));
  assert.equal((await send(app, 'Question A', existing)).status, 200);
  const s = await app.until(ofType('state', record => 'topics' in record && record.topics.some(topic => topic.name === 'Another subject')), cursor); assert.ok('topics' in s);
  const other = s.topics.find(topic => topic.name === 'Another subject'); assert.ok(other);
  await app.call('topicsArchive', { topic: other.id, archived: true });
  app.provider.release('list');
  await app.until(ofType('state', record => !record.turn), cursor);
  assert.match(other.id, /^[0-9a-f]{8}$/);
  for (const [topic, text] of [[existing, 'Answer A'], [other.id, 'Answer B']]) {
    const response = await send(app, '/copy', topic);
    assert.deepEqual(await response.json(), { disposition: 'handled', action: { type: 'copy', text }, row: false });
    const page = await fetchRows(app, topic);
    const posts = page.rows.filter(row => row.kind === 'text' && row.post);
    assert.equal(posts.length, 1); assert.ok(posts[0].kind === 'text');
    assert.equal(posts[0].text, text);
    assert.equal(posts[0].topic, topic);
    assert.doesNotMatch(JSON.stringify(page), /Private work|More work, not an answer/);
    const refs = refsOf(page.rows);
    const detail = await app.call('runs', { type: 'details', topic, epoch: page.epoch, refs });
    assert.equal(detail.status, 200);
    const body: RunsReply = await detail.json(); assert.equal(body.type, 'details');
    assert.ok(body.groups.some(group => group.steps.some(step => step.kind === 'output')));
  }
  await t.test('run details hide a post call only in its destination topic', async () => {
    const page = await fetchRows(app, existing);
    const refs = refsOf(page.rows);
    for (const [topic, expected] of [[existing, []], [other.id, ['Answer A']]] as const) {
      const response = await app.call('runs', { type: 'details', topic, epoch: page.epoch, refs });
      assert.equal(response.status, 200);
      const body: RunsReply = await response.json(); assert.equal(body.type, 'details');
      const posts = body.groups.flatMap(group => group.steps.flatMap(step => step.kind === 'post' && step.post?.type === 'topic'
        && step.post.topic === existing ? step.parts.flatMap(part => part.kind === 'prose' ? [part.text] : []) : []));
      assert.deepEqual(posts, expected);
    }
  });
  const entries = branch(app);
  assert.equal(entries.filter(entry => entry.type === 'custom' && entry.customType === MESSAGE && JSON.stringify(entry.data).includes('post')).length, 2);
  const context = JSON.stringify(app.provider.requests.at(-1)?.body.messages);
  const listing = entries.find(entry => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === 'list_topics');
  assert.ok(listing);
  assert.ok(JSON.stringify(listing).includes(`topic ${existing}`));
  assert.ok(context.includes(`topic ${other.id}: Another subject (archived)`));
});

test('a typed command owns its row without making its unknown topic, also after rebuild', async t => {
  const app=await realFixture(t,{replies:posted(A, 'answer'),extensions:{'back.ts':`export default function(pi){pi.registerCommand('back',{description:'fixture rebuild',handler:async(_args,ctx)=>{const entry=ctx.sessionManager.getBranch().find(entry=>entry.type==='message'&&entry.message.role==='assistant');if(!entry)throw Error('missing assistant');await ctx.navigateTree(entry.id,{summarize:false})}})}`}});
  await finished(app,'first',A);
  assert.deepEqual((await send(app,'/session',B)).status,200);
  const current=state(app);assert.ok('topics' in current);assert.equal(current.topics.some(topic=>topic.id===B),false);
  assert.equal((await fetchRows(app, B)).rows.some(command),true);assert.equal((await fetchRows(app, A)).rows.some(command),false);
  const before = await fetchRows(app, A), user = users(before.rows)[0]; assert.ok(user);
  const start=app.count();await send(app,'/back',A);await app.until(ofType('reset', record => record.epoch !== before.epoch),start);
  assert.deepEqual((await app.call('topicsTurn', { epoch: before.epoch, seq: user.item, topic: A })).status, 500);
  const after = await fetchRows(app, A); assert.notEqual(after.epoch, before.epoch);
  assert.deepEqual((await app.call('topicsTurn', { epoch: after.epoch, seq: user.item, topic: A })).status, 200);
  assert.equal((await fetchRows(app, B)).rows.some(command),true);
});

test('abort command and turn are independent across topics', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'A done' }] });

  await send(app, 'A working'); await pollUntil(() => app.provider.requests.length === 1, 5000, 'A request');
  try {
    await send(app, '!' + gatedCommand('command-one'), B);
    await app.until(ofType('state', record => record.bash.some(card => card.phase === 'running')));
    assert.deepEqual((await app.call('abort', { target: 'command' })).status, 200);
    const stopped = await app.until(ofType('state', record => record.bash.some(card => card.phase === 'completed')));
    assert.notEqual(stopped.turn, undefined);
    const cursor = app.count(); await send(app, '!' + gatedCommand('command-two'), B);
    await app.until(ofType('state', record => record.bash.some(card => card.phase === 'running')), cursor);
    assert.deepEqual((await app.call('abort', { target: 'turn' })).status, 200);
    const idle = await app.until(ofType('state', record => !record.turn && record.bash.some(card => card.phase === 'running')), cursor);
    assert.ok(idle.bash.some(card => card.phase === 'running'));
  } finally { await writeFile(join(app.cwd, 'command-two'), 'release'); app.provider.release('A'); }
});

async function fetchRows(app: App, topic: string) {
  const response = await app.call('rows', { type: 'page', scope: { type: 'topic', topic }, before: Number.MAX_SAFE_INTEGER });
  assert.equal(response.status, 200);
  const { epoch, from, more, change }: RowsPage = await response.json();
  assert.deepEqual(change.scope, { type: 'topic', topic });
  return { epoch, from, more, rows: change.rows };
}

async function pageRows(app: App) {
  const current = state(app); assert.ok('topics' in current);
  const pages = await Promise.all(current.topics.map(topic => fetchRows(app, topic.id)));
  const rows = new Map<string, WireRow>();
  for (const page of pages) for (const row of page.rows) rows.set(row.key, row);
  return { epoch: pages[0].epoch, from: Math.min(...pages.map(page => page.from)), more: pages.some(page => page.more), rows: [...rows.values()].sort((a,b) => a.seq-b.seq) };
}
test('rows requires a root topic and returns its coverage, shared summary and segment errors', async t => {
  const app = await realFixture(t, { replies: [], setup: async ({ cwd, sessions }) => {
    const manager = SessionManager.create(cwd, sessions);
    for (const topic of [A, B]) manager.appendCustomEntry(TOPIC, { topic, change: { type: 'made' } });
    for (let index = 0; index < 56; index++) {
      const topic = index === 20 ? B : A;
      manager.appendCustomEntry(MESSAGE, { type: 'user', topic, at: index * 2, index: 0 });
      manager.appendMessage({ role: 'user', content: `${topic} ${index}`, timestamp: index * 2 });
      manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: `${topic} reply ${index}` }], api: 'openai-completions', provider: 'fake', model: 'fake-model', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: index === 20 ? 'error' : 'stop', ...(index === 20 ? { errorMessage: 'B failed' } : {}), timestamp: index * 2 + 1 });
      if (index === 20) manager.appendCompaction('session-wide summary', null, 1);
    }
    manager.appendSessionInfo('topics history'); const file = manager.getSessionFile(); assert.ok(file); return ['--session', file];
  } });
  assert.equal((await app.call('rows', { type: 'page', scope: { type: 'agent' }, before: Number.MAX_SAFE_INTEGER })).status, 500);
  const page = await fetchRows(app, A), messages = page.rows.filter(row => row.kind === 'user');
  assert.equal(messages.length, 55); assert.ok(messages.every(row => row.topic === A)); assert.equal(page.more, false);
  const steps = await stepsIn(app, A, page);
  assert.ok(steps.some(step => step.parts.some(part => part.kind === 'notice' && part.row.content.type === 'summary' && part.row.content.text === 'session-wide summary')));
  assert.doesNotMatch(JSON.stringify(page), /B failed/, 'the error of B’s segment files into B');
  const other = await fetchRows(app, B);
  const failed = other.rows.find(row => row.kind === 'run' && row.summary.failed);
  assert.ok(failed);
  assert.doesNotMatch(JSON.stringify(other), /B failed/);
  const detail = await app.call('runs', { type: 'details', topic: B, epoch: other.epoch, refs: refsOf([failed]) });
  assert.equal(detail.status, 200);
  const body: RunsReply = await detail.json(); assert.equal(body.type, 'details');
  assert.deepEqual(body.groups.flatMap(group => group.steps.flatMap(step => step.kind === 'notice' ? step.parts.flatMap(part =>
    part.kind === 'notice' && part.row.name === 'error' ? [[step.level, part.row.content]] : []) : [])), [['error', { type: 'text', text: 'B failed' }]]);
});

test('topic routes name, archive, move and merge record changes and publish state', async t => {
  const app = await realFixture(t, { replies: [...silent('first answer'), ...silent('other answer')] });
  await finished(app, 'first', A, true); await finished(app, 'other', B, true);
  const before = await pageRows(app), user = users(before.rows).find(row => row.text === 'first'); assert.ok(user);
  for (const kind of ['name', 'archive', 'turn', 'merge'] as const) {
    const cursor = app.count();
    const body: Record<string, unknown> = kind === 'name' ? { topic: A, name: '  Alpha   name  ' } : kind === 'archive' ? { topic: A, archived: true } : kind === 'merge' ? { from: A, into: B } : { epoch: before.epoch, seq: user.item, topic: B };
    assert.deepEqual((await app.call(kind === 'name' ? 'topicsName' : kind === 'archive' ? 'topicsArchive' : kind === 'merge' ? 'topicsMerge' : 'topicsTurn', body)).status, 200);
    const custom = branch(app).findLast(entry => entry.type === 'custom' && entry.customType === (kind === 'turn' ? MESSAGE : TOPIC));
    assert.ok(custom?.type === 'custom');
    assert.deepEqual(custom.data, kind === 'name' ? { topic: A, change: { type: 'name', name: 'Alpha name', by: 'user' } } : kind === 'archive' ? { topic: A, change: { type: 'archive', archived: true } } : kind === 'merge' ? { topic: A, change: { type: 'merge', into: B } } : { type: 'user', at: user.at, index: 0, topic: B });
    await app.until(ofType('state', record => 'topics' in record && (kind === 'name' ? record.topics.some(row => row.id === A && row.name === 'Alpha name') : kind === 'archive' ? record.topics.some(row => row.id === A && row.archived) : !record.topics.some(row => row.id === A))), cursor);
    if (kind === 'merge') {
      const current = state(app); assert.ok('merged' in current); assert.deepEqual(current.merged, [[A, B]]);
    }
    if (kind === 'merge' || kind === 'turn') {
      const moved = ofType('rows', record => record.moved);
      if (kind === 'turn') await app.until(moved, cursor);
      assert.deepEqual(app.records().slice(cursor).filter(moved).map(record => record.moved), kind === 'turn' ? [{ from: A, to: B, seq: user.item }] : []);
      const after = await pageRows(app);
      assert.ok(after.rows.filter(item => item.kind === 'user').every(item => item.topic === B));
    }
  }
});

test('topic route edges reject invalid, unknown and dropped ids and preserve no-ops', async t => {
  const app = await realFixture(t, { extensions: { 'startup.ts':`export default function(pi){pi.on('session_start',(_event,ctx)=>{ctx.ui.notify('Startup wide notice','info')})}`}, replies: [...posted(A, 'A done'), ...posted(B, 'B done'), ...posted(A, 'running done', 'run')] });
  await finished(app, 'A'); await finished(app, 'B', B);
  for (const topic of [A, B]) {
    const page = await fetchRows(app, topic);
    const notices = [...page.rows.flatMap(row => row.kind === 'notice' ? [row.notice] : []),
      ...(await stepsIn(app, topic, page)).flatMap(step => step.parts.flatMap(part => part.kind === 'notice' ? [part.row] : []))];
    assert.equal(notices.some(notice => notice.name === 'notify' && notice.content.type === 'text' && notice.content.text === 'Startup wide notice'), topic === A);
  }
  assert.deepEqual((await app.call('topicsName', { topic: A, name: 'Alpha' })).status, 200);
  let count = branch(app).length;
  assert.deepEqual((await app.call('topicsName', { topic: A, name: ' Alpha ' })).status, 200);
  assert.deepEqual((await app.call('topicsArchive', { topic: A, archived: false })).status, 200);
  assert.deepEqual(branch(app).length, count);
  assert.deepEqual((await app.call('topicsArchive', { topic: B, archived: true })).status, 200);
  count = branch(app).length;
  assert.deepEqual((await app.call('topicsArchive', { topic: B, archived: true })).status, 200);
  assert.deepEqual(branch(app).length, count);
  await send(app, 'running'); await pollUntil(() => app.provider.requests.length === 5, 5000, 'running topic');
  try {
    await send(app, 'drop me', 'cccccccc'); await app.call('queueClear', { topic: 'cccccccc' });
    for (const [path, body, message] of [
      ['topicsName', { topic: 'bad', name: 'Name' }, 'A valid topic id is required'],
      ['topicsName', { topic: A, name: '' }, 'A valid topic name is required'],
      ['topicsName', { topic: A, name: 'bad\tname' }, 'A valid topic name is required'],
      ['topicsName', { topic: A, name: 'x'.repeat(201) }, 'A valid topic name is required'],
      ['topicsName', { topic: 'dddddddd', name: 'Unknown' }, 'The topic does not exist'],
      ['topicsArchive', { topic: 'cccccccc', archived: true }, 'The topic does not exist'],
      ['topicsMerge', { from: A, into: A }, 'A topic cannot merge into itself'],
      ['topicsMerge', { from: A, into: 'dddddddd' }, 'The topic does not exist'],
    ] as const) {
      const refused = await app.call(path, body);
      assert.equal(refused.status, 500);
      assert.deepEqual(await refused.json(), { message }, JSON.stringify(body));
    }
    assert.equal((await app.call('topicsArchive', { topic: A, archived: true })).status, 200);
    assert.deepEqual((await app.call('topicsMerge', { from: A, into: B })).status, 200);
    assert.deepEqual((await app.call('topicsMerge', { from: B, into: A })).status, 500);
    assert.deepEqual((await app.call('topicsName', { topic: A, name: 'Merged' })).status, 200);
    assert.deepEqual((await app.call('topicsArchive', { topic: A, archived: false })).status, 200);
    const latest = branch(app).findLast(entry => entry.type === 'custom' && entry.customType === TOPIC); assert.ok(latest?.type === 'custom');
    assert.deepEqual(latest.data, { topic: B, change: { type: 'archive', archived: false } });
    assert.deepEqual((await send(app, '/session', B)).status, 200);
    const page = await pageRows(app), metadata = page.rows.find(command), first = users(page.rows)[0]; assert.ok(metadata?.kind === 'notice' && first);
    for (const [seq, epoch, topic, message, data] of [
      [metadata.item, page.epoch, B, 'The row has no turn'],
      [Number.MAX_SAFE_INTEGER, page.epoch, B, 'The row has no turn'],
      [-1, page.epoch, B, 'A non-negative row number is required'],
      [0, 'stale', B, 'The transcript changed', { kind: 'stale' }],
      [0, page.epoch, 'dddddddd', 'The topic does not exist'],
    ] as const) {
      const refused = await app.call('topicsTurn', { seq, epoch, topic });
      assert.equal(refused.status, 500);
      assert.deepEqual(await refused.json(), data ? { message, data } : { message });
    }
    const before = branch(app).length;
    assert.deepEqual((await app.call('topicsTurn', { epoch: page.epoch, seq: first.item, topic: B })).status, 200);
    assert.deepEqual(branch(app).length, before);
  } finally { app.provider.release('run'); }
});

function labels(app: App, index: number): string[] {
  const request = app.provider.requests[index]; assert.ok(request);
  return request.body.messages.flatMap(message => { if (message.role !== 'user') return []; const content = message.content; assert.ok(typeof content === 'string' || Array.isArray(content)); const text = contentText(content); return text.startsWith('[topic ') ? [text] : []; });
}

test('a queued topic keeps its user name and colour after delivery', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'A done' }, ...posted(B, 'B done', 'B'), { when: 'The user renamed this topic', text: 'Notice received' }] });
  await send(app, 'A'); await pollUntil(() => app.provider.requests.length === 1, 5000, 'A request');
  await send(app, 'B', B);
  const held = await app.until(ofType('state', record => record.queue.steering.some(row => row.topic === B))); assert.ok('topics' in held);
  const colour = held.topics.find(row => row.id === B)?.colour; assert.notEqual(colour, undefined);
  assert.deepEqual((await app.call('topicsName', { topic: B, name: 'Beta work' })).status, 200);
  await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === B && row.name === 'Beta work' && row.colour === colour)));
  app.provider.release('A'); await pollUntil(() => app.provider.requests.length === 2, 5000, 'B request');
  assert.ok(labels(app, 1).includes(`[topic ${B}: Beta work]`));
  app.provider.release('B');
  await pollUntil(() => app.provider.requests.length === 3, 5000, 'rename notice continuation');
  assert.ok(labels(app, 2).includes(`[topic ${B}: Beta work] The user renamed this topic from "New topic" to "Beta work".`));
  await app.until(ofType('state', record => !record.turn && 'topics' in record && record.topics.some(row => row.id === B && row.name === 'Beta work' && row.colour === colour && row.at !== undefined)));
  assert.deepEqual(app.provider.violations, []);
});

test('a rename updates each message label in the next model request', async t => {
  const app = await realFixture(t, { replies: [...posted(A, 'first answer'), ...posted(A, 'next answer')] });
  await finished(app, 'first');
  assert.deepEqual((await app.call('topicsName', { topic: A, name: 'Revised' })).status, 200);
  await finished(app, 'next');
  assert.deepEqual(labels(app, 2), [`[topic ${A}: Revised]`, `[topic ${A}: Revised] The user renamed this topic from "New topic" to "Revised".`, `[topic ${A}: Revised]`]);
});

test('a move updates each message label in the next model request', async t => {
  const app = await realFixture(t, { replies: [...silent('first answer'), ...silent('target answer'), ...posted(B, 'next answer')] });
  await finished(app, 'first', A, true); await finished(app, 'target', B, true);
  assert.deepEqual((await app.call('topicsName', { topic: B, name: 'Destination' })).status, 200);
  const before = await pageRows(app), first = users(before.rows).find(row => row.text === 'first'); assert.ok(first);
  const moving = app.count();
  assert.deepEqual((await app.call('topicsTurn', { epoch: before.epoch, seq: first.item, topic: B })).status, 200);
  const moved = await app.until(ofType('state', record => 'merged' in record && record.merged.some(([from, to]) => from === A && to === B)), moving); assert.ok('topics' in moved && 'merged' in moved);
  assert.deepEqual(moved.topics.map(row => row.id), [B]);
  assert.deepEqual(moved.merged, [[A, B]]);
  const scoped = await fetchRows(app, B);
  assert.deepEqual(scoped.rows.filter(item => item.kind === 'user').map(item => item.topic), [B, B]);
  const response = await app.call('runs', { type: 'details', topic: 'all', epoch: scoped.epoch, refs: refsOf(scoped.rows) });
  assert.equal(response.status, 200);
  const detail: RunsReply = await response.json(); assert.equal(detail.type, 'details');
  const replies = detail.groups.flatMap(group => group.steps.flatMap(step => step.kind === 'output' && step.body ? [step.body.text] : []));
  assert.deepEqual(replies, ['first answer', 'target answer']);
  assert.deepEqual(app.provider.violations, []);
  await finished(app, 'next', B);
  assert.deepEqual(labels(app, 4), [`[topic ${B}: Destination]`, `[topic ${B}: Destination]`, `[topic ${B}: Destination] The user renamed this topic from "New topic" to "Destination".`, `[topic ${B}: Destination]`]);
  assert.deepEqual((await app.call('topicsName', { topic: A, name: 'Restored' })).status, 200);
  assert.deepEqual((await app.call('topicsArchive', { topic: A, archived: true })).status, 200);
  const after = await pageRows(app);
  const restoring = app.count();
  assert.deepEqual((await app.call('topicsTurn', { epoch: after.epoch, seq: first.item, topic: A })).status, 200);
  const restored = await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === A)), restoring); assert.ok('topics' in restored);
  assert.deepEqual(restored.topics.map(row => row.id), [A, B]);
  assert.equal(restored.topics[0]?.name, 'Restored');
  assert.equal(restored.topics[0]?.archived, true);
  assert.equal(restored.topics[0]?.colour, 0);
});

test('a queued root prompt survives a child subscription', async t => {
  const app = await realFixture(t, { replies: [
    { when: 'launch', tools: [{ name: 'spawn_agent', args: { topic: A, name: 'kid', task: 'child waiting', model: 'fake/fake-model' } }] },
    { when: 'launch', gate: 'A', text: 'A done' }, { when: 'child waiting', gate: 'kid', text: 'child done' },
    { when: 'held B', gate: 'B', text: 'B done' }, { when: 'notice from kid', text: 'noted' },
  ] });
  await send(app, 'launch');
  const listed = await app.until(ofType('state', record => record.agents.some(agent => agent.name === 'kid')));
  const kid = listed.agents.find(agent => agent.name === 'kid'); assert.ok(kid?.target.type === 'view');
  const child = kid.target.id;
  const named = await app.subscribe(child); assert.equal(named.status, 200);
  await pollUntil(() => app.provider.requests.length === 3, 5000, 'root and child runs');
  const reset = await named.until(ofType('reset'));
  assert.equal((await named.call('rows', { type: 'page', scope: { type: 'topic', topic: A }, before: Number.MAX_SAFE_INTEGER })).status, 500);
  assert.equal((await named.call('rows', { type: 'page', scope: { type: 'agent' }, before: Number.MAX_SAFE_INTEGER })).status, 200);
  for (const [path, body] of [['topicsName', { topic: A, name: 'Name' }], ['topicsArchive', { topic: A, archived: true }], ['topicsMerge', { from: A, into: B }], ['topicsTurn', { topic: A, epoch: reset.epoch, seq: 0 }]] as const) assert.deepEqual((await named.call(path, body)).status, 500);
  await send(app, 'held B', B);
  app.provider.release('A');
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes('held B')), 5000, 'B runs on the root');
  const cursor = app.count(); app.provider.release('B');
  await app.until(ofType('state', record => !record.turn), cursor);
  assert.ok((await stepsIn(app, B, await fetchRows(app, B))).some(step => step.kind === 'output' && step.final && step.body?.text === 'B done'));
  app.provider.release('kid');
});

test('topic prompts require an id and persist message ownership over resume', async t => {
  const app = await realFixture(t, { replies: silent('answer') });
  const missing = await app.call('prompt', { topic: undefined, text: 'missing', mode: 'prompt', attachments: [] });
  assert.equal(missing.status, 500);
  assert.deepEqual((await missing.json()).data, { kind: 'topic_required' });
  assert.deepEqual((await send(app, 'hello')).status, 200);
  const started = await app.until(ofType('state', record => !!record.turn));
  await pollUntil(() => app.provider.requests.length === 2, 5000, 'reminder reply');
  await app.until(ofType('state', record => !record.turn), app.records().indexOf(started) + 1);
  const page = await fetchRows(app, A);
  assert.ok((await stepsIn(app, A, page)).some(step => step.kind === 'output' && step.final && step.body?.text === 'answer'));
  const user = page.rows.find(row => row.kind === 'user');
  assert.ok(user?.kind === 'user');
  assert.deepEqual(user.topic, A);
  const markers = branch(app).filter(entry => entry.type === 'custom' && entry.customType === MESSAGE);
  assert.deepEqual(markers.length, 1);
  const marker = markers[0];
  assert.ok(marker?.type === 'custom');
  assert.deepEqual(marker.data, { type: 'user', topic: A, at: user.at, index: 0 });
  assert.match(JSON.stringify(app.provider.requests[0]?.body.messages), /\[topic aaaaaaaa: New topic\]/);
  const live = state(app);
  assert.ok('topics' in live);
  assert.deepEqual(live.topics.find(row => row.id === A)?.at, user.at);
  const sessionFile = state(app).sessionFile;
  assert.ok(sessionFile);
  const resumed = await realFixture(t, { replies: [], args: ['--session', sessionFile] });
  const rebuiltPage = await fetchRows(resumed, A);
  assert.deepEqual(rebuiltPage.rows.filter(row => row.kind === 'user').map(row => row.topic), [A]);
  const positions = (rows: WireRow[]) => refsOf(rows).map(({ seq, part }) => ({ seq, part }));
  assert.deepEqual(positions(rebuiltPage.rows), positions(page.rows));
  assert.deepEqual((await stepsIn(resumed, A, rebuiltPage)).map(step => [step.kind, step.body?.text]), (await stepsIn(app, A, page)).map(step => [step.kind, step.body?.text]));
  const rebuilt = state(resumed);
  assert.ok('topics' in rebuilt);
  assert.deepEqual(rebuilt.topics, live.topics);
});

test('a bang command names its topic and retains it after rebuild', async t => {
  const app = await realFixture(t, { replies: [] });
  assert.deepEqual((await send(app, '! printf topics', B)).status, 200);
  const bash = await app.untilRows(model => visible(model, B).find(row => row.kind === 'bash'));
  assert.ok(bash.kind === 'bash');
  assert.deepEqual(bash.topic, B);
  await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === B && row.name === 'printf topics')));
  assert.deepEqual((await send(app, '!printf\ttabs', 'cccccccc')).status, 200);
  await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === 'cccccccc' && row.name === 'printf tabs')));
});

test('the first topic follows a session name change without a rebuild', async t => {
  const app = await realFixture(t, { replies: [], setup: async ({ cwd, sessions }) => ['--session', await writeSession(cwd, sessions, 1, 'Before')] });
  const before = state(app);
  assert.ok('topics' in before);
  const first = before.topics[0];
  assert.ok(first);
  assert.deepEqual(first.name, 'Before');
  const cursor = app.count();
  assert.deepEqual((await send(app, '/name After', first.id)).status, 200);
  const renamed = await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === first.id && row.name === 'After')), cursor);
  assert.deepEqual(renamed.name, 'After');
  assert.deepEqual(app.records().slice(cursor).filter(ofType('reset')), []);
});

test('a command in B during A has B on its live card and rebuilt row', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'A done' }] });
  await send(app, 'A working');
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'A request');
  assert.equal((await send(app, '!printf from-B', B)).status, 200);
  const completed = await app.until(ofType('state', record => record.bash.some(card => card.phase === 'completed' && card.command === 'printf from-B')));
  assert.deepEqual(completed.bash.find(card => card.command === 'printf from-B')?.topic, B);
  assert.equal((await send(app, '!!printf from-A', A)).status, 200);
  await app.until(ofType('state', record => record.bash.some(card => card.phase === 'completed' && card.command === 'printf from-A')));
  assert.deepEqual(app.provider.requests.length, 1);
  app.provider.release('A');
  const bashRows = (model: RowModel) => [A, B].map(topic => visible(model, topic).flatMap(row =>
    row.kind === 'bash' ? [[row.command, row.topic, row.excludeFromContext]] : []));
  const expected = [[['printf from-A', A, true]], [['printf from-B', B, false]]];
  const finishedRows = (model: RowModel) => {
    const rows = bashRows(model);
    if (rows.flat().length >= 2) return rows;
  };
  assert.deepEqual(await app.untilRows(finishedRows), expected);
  const file = state(app).sessionFile;
  assert.ok(file);
  const resumed = await realFixture(t, { replies: [], args: ['--session', file] });
  assert.deepEqual(await resumed.untilRows(finishedRows), expected);
});

test('a forked child receives no root topic labels', async t => {
  const app = await realFixture(t, { replies: [
    { when: 'fork now', tools: [{ name: 'spawn_agent', args: { topic: A, name: 'kid', task: 'child task', fork: true, model: 'fake/fake-model' } }] },
    { when: 'fork now', gate: 'parent', text: 'parent done' },
    { when: 'child task', text: 'child done' },
    { when: 'notice from kid', text: 'noted' },
  ] });
  await send(app, 'fork now');
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes('child task')), 5000, 'forked child request');
  const child = app.provider.requests.find(request => JSON.stringify(request.body.messages.at(-1)).includes('child task'));
  assert.ok(child);
  assert.ok(!JSON.stringify(child.body.messages).includes('[topic'), JSON.stringify(child.body.messages));
  app.provider.release('parent');
});

test('queued inputs keep an emptied topic until take-back', async t => {
  const app = await realFixture(t, { replies: [...silent('first answer'), ...posted(B, 'target answer', 'B')] });
  await finished(app, 'first', A, true);
  await send(app, 'target', B);
  await app.until(ofType('state', record => !!record.turn && app.provider.requests.length === 3));
  await send(app, 'held A');
  await app.until(ofType('state', record => record.queue.steering.some(row => row.topic === A)));
  const before = await pageRows(app), first = users(before.rows).find(row => row.text === 'first'); assert.ok(first);
  const moving = app.count();
  assert.equal((await app.call('topicsTurn', { epoch: before.epoch, seq: first.item, topic: B })).status, 200);
  const kept = await app.until(ofType('state'), moving); assert.ok('topics' in kept && 'merged' in kept);
  assert.deepEqual(kept.topics.map(row => row.id), [A, B]); assert.deepEqual(kept.merged, []);
  const cursor = app.count();
  assert.equal((await app.call('queueClear', { topic: A })).status, 200);
  const emptied = await app.until(ofType('state', record => !record.queue.steering.length), cursor);
  assert.ok('topics' in emptied && 'merged' in emptied);
  assert.deepEqual(emptied.topics.map(row => row.id), [B]); assert.deepEqual(emptied.merged, [[A, B]]);
  app.provider.release('B');
});

test('a one-row move persists over a real reopen without rebuilt retopic', async t => {
  const app = await realFixture(t, { replies: [
    { when: 'spawn', tools: [{ name: 'spawn_agent', args: { topic: A, name: 'kid', task: 'wait child', model: 'fake/fake-model' } }] },
    { when: 'spawn', text: 'P done' }, { ...noPost }, { when: 'wait child', gate: 'child', text: 'child report' },
    { when: 'intervening', text: 'Q done' }, { ...noPost }, { when: 'notice from kid', text: 'R done' },
  ] });
  await finished(app, 'spawn', A, true); await finished(app, 'intervening', B, true);
  const cursor = app.count(); app.provider.release('child');
  const delivering = await app.until(ofType('state', record => !!record.turn), cursor);
  await app.until(ofType('state', record => !record.turn), app.records().indexOf(delivering) + 1);
  const originalReport = await fetchRows(app, A);
  const reportSteps = await stepsIn(app, A, originalReport);
  assert.ok(reportSteps.some(step => step.kind === 'output' && step.body?.text === 'R done'));
  const before = await pageRows(app), user = users(before.rows).find(row => row.text === 'spawn'); assert.ok(user);
  assert.ok(reportSteps.some(step => step.kind === 'agent' && step.label.startsWith('report from @kid')));
  const start = app.count();
  assert.deepEqual((await app.call('topicsTurn', { epoch: before.epoch, seq: user.item, topic: B })).status, 200);
  const correction = await app.until(ofType('rows', record => record.moved), start);
  assert.deepEqual(correction.moved, { from: A, to: B, seq: user.item });
  const changed = await fetchRows(app, B), reportTopic = await fetchRows(app, A);
  assert.ok(changed.rows.filter(item => item.kind === 'user').every(item => item.topic === B));
  assert.ok(changed.rows.filter(row => row.kind === 'text').every(row => row.topic === undefined));
  assert.ok((await stepsIn(app, A, reportTopic)).some(step => step.kind === 'agent' && step.label.startsWith('report from @kid')), 'moving the user row does not move the report’s turn');
  const file = state(app).sessionFile; assert.ok(file); const switching = app.count();
  assert.deepEqual((await app.call('sessionsSwitch', { path: file })).status, 200);
  await app.until(ofType('state', record => record.life.type === 'ready'), switching);
  const rebuilt = await fetchRows(app, B);
  assert.deepEqual(app.records().slice(switching).filter(ofType('rows', record => record.moved)), []);
  const placement = (page: typeof changed) => page.rows.filter(row => row.kind === 'user' || row.kind === 'text' || row.kind === 'run')
    .map(row => [row.key, row.kind, 'topic' in row ? row.topic : undefined]);
  assert.deepEqual(placement(rebuilt), placement(changed));
  assert.deepEqual(placement(await fetchRows(app, A)), placement(reportTopic));
});

test('a replacement failure clears old queued prompts and topics', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'A done' }], args: ['--model', 'fake/fake-model'], setup: async ({ cwd, sessions }) => { await writeSession(cwd, sessions, 1, 'other'); } });
  await send(app, 'A working');
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'A request');
  await send(app, 'heldB', B);
  await app.until(ofType('state', record => record.queue.steering.some(row => row.topic === B)));
  const rows = await (await app.call('sessionsList', { scope: 'current' })).json();
  const other = rows.rows.find((row: { name?: string }) => row.name === 'other');
  assert.ok(other);
  const models = join(app.agentDir, 'models.json'), good = await readFile(models, 'utf8');
  await writeFile(models, JSON.stringify({ providers: {} }));
  const cursor = app.count();
  assert.deepEqual((await app.call('sessionsSwitch', { path: other.path })).status, 500);
  const failed = await app.until(ofType('state', record => record.life.type === 'failed'), cursor);
  assert.ok('topics' in failed);
  assert.deepEqual(failed.queue, { steering: [], followUp: [] });
  assert.deepEqual(failed.topics, []);
  assert.match(JSON.stringify(failed.life), /model/i);
  await writeFile(models, good);
  const recovery = app.count();
  const start = await app.call('agentStart');
  assert.equal(start.status, 200, await start.text() + app.stderr());
  await app.until(ofType('state', record => record.life.type === 'ready'), recovery);
});

test('a successful switch drops old queued work and a cancelled switch loses nothing', async t => {
  for (const cancelled of [false, true]) {
    const app = await realFixture(t, {
      replies: [{ gate: 'old', text: 'old' }, { when: cancelled ? 'heldB' : 'fresh', text: 'next' }, noPost],
      extensions: cancelled ? { 'cancel.ts': `export default function(pi) { pi.on('session_before_switch', () => ({ cancel: true })); }` } : {},
    });
    const previous = state(app).sessionId;
    await send(app, 'old');
    await pollUntil(() => app.provider.requests.length === 1, 5000, 'old request');
    await send(app, 'heldB', B);
    const cursor = app.count();
    assert.deepEqual(await (await app.call('sessionsNew')).json(), { cancelled });
    if (cancelled) { assert.equal(state(app).sessionId, previous); app.provider.release('old'); }
    if (!cancelled) {
      await app.until(ofType('state', record => record.sessionId !== previous && record.life.type === 'ready'), cursor);
      await send(app, 'fresh', 'cccccccc');
    }
    await pollUntil(() => app.provider.requests.length >= 3, 5000, 'next request and its reminder');
    assert.match(JSON.stringify(app.provider.requests[1]?.body.messages), cancelled ? /heldB/ : /fresh/);
    assert.deepEqual(app.provider.violations, []);
    if (!cancelled) assert.ok(!JSON.stringify(app.provider.requests[1]?.body.messages).includes('heldB'));
  }
});

test('take-back drops an unused topic and keeps occupied and ensured command topics', async t => {
  const app = await realFixture(t, { replies: [{ gate:'run', text:'done' }] });
  await send(app,'working'); await pollUntil(()=>app.provider.requests.length===1);
  for (const [action, topic] of [['clear', 'cccccccc'], ['remove', 'dddddddd']] as const) {
    const uploaded = await (await upload(app.base, new File(['x'], `${action}.txt`, { type: 'text/plain' }))).json();

    const text = `held-${action}`;
    assert.deepEqual(await (await app.call('prompt', { topic, text, mode: 'prompt', attachments: [uploaded.id] })).json(), { disposition: 'queued' });
    assert.deepEqual((await app.call('detach', { id: uploaded.id })).status, 500);
    const queued = await app.until(ofType('state', record => record.queue.steering.some(prompt => prompt.topic === topic && prompt.text === text)));
    const prompt = queued.queue.steering.find(prompt => prompt.topic === topic && prompt.text === text);
    assert.ok(prompt);
    const removing = app.count();
    const removed = await app.call(action === 'clear' ? 'queueClear' : 'queueRemove', action === 'clear' ? { topic } : { topic, id: prompt.id });
    assert.deepEqual(removed.status, 200);
    await app.until(ofType('state', record => !record.queue.steering.some(row => row.id === prompt.id)), removing);
    assert.deepEqual((await app.call('detach', { id: uploaded.id })).status, 200, action);
  }
  await send(app,'unused',B);
  const made = await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === B) && record.queue.steering.some(row => row.text === 'unused')));
  assert.ok('topics' in made);
  const colour = made.topics.find(row => row.id === B)?.colour;
  assert.notEqual(colour, undefined);
  const missingB = ofType('state', record => 'topics' in record && !record.topics.some(row => row.id === B));
  let clearing = app.count();
  assert.deepEqual((await (await app.call('queueClear',{topic:B})).json()).steering.map((row:{text:string})=>row.text),['unused']);
  await app.until(missingB, clearing);
  const reusing = app.count();
  await send(app, 'second B', B);
  const reused = await app.until(ofType('state', record => record.queue.steering.some(row => row.text === 'second B')), reusing);
  assert.ok('topics' in reused);
  assert.equal(reused.topics.find(row => row.id === B)?.colour, colour);
  clearing = app.count();
  assert.equal((await app.call('queueClear', { topic: B })).status, 200);
  await app.until(missingB, clearing);
  await send(app,'occupied',A); await app.call('queueClear',{topic:A});
  const starting = app.count();
  assert.equal((await send(app, '!printf preserve', B)).status, 200);
  const command = await app.until(ofType('state', record => 'topics' in record && record.bash.some(card => card.phase === 'completed')), starting);
  assert.ok('topics' in command);
  assert.deepEqual(command.topics.filter(row => row.id === B).map(row => [row.name, row.colour]), [['printf preserve', colour]]);
  const pairing = app.count();
  assert.equal((await send(app, 'paired', B)).status, 200);
  await app.until(ofType('state', record => record.queue.steering.some(row => row.topic === B && row.text === 'paired')), pairing);
  const cursor=app.count(); await app.call('queueClear',{topic:B}); await app.call('topicsName',{topic:A,name:'After take-back'});
  const current=await app.until(ofType('state',record=>'topics' in record&&record.topics.some(row=>row.id===A&&row.name==='After take-back')),cursor);
  assert.ok('topics' in current);
  assert.deepEqual(current.topics.filter(row => row.id === B).map(row => [row.name, row.colour]), [['printf preserve', colour]]); assert.deepEqual(current.topics.map(row=>row.id),[A,B]); assert.deepEqual(current.queue,{steering:[],followUp:[]});
});

test('automatic compaction retains both queued-message topics and their context labels', async t => {
  const app=await realFixture(t,{settings:{compaction:{enabled:true,reserveTokens:16384,keepRecentTokens:1}},replies:[
    ...posted(A, 'History'), {gate:'run',text:'A finished',tokens:{prompt:90000,completion:5}},
    {when:'queued B',text:'B finished'},
    {gate:'summary',text:'Summary of both chats'}, {text:'Split summary'}, { when: reminder, text: '' }, ...posted(B, 'After compaction'),
  ]});
  await finished(app,'History'); await send(app,'A next'); await pollUntil(()=>app.provider.requests.length===3);
  await send(app,'queued B',B); app.provider.release('run');
  const compact = await app.until(ofType('state',record=>record.compaction==='running'));
  assert.ok('topics' in compact); assert.deepEqual(compact.topics.map(row=>row.id),[A,B]);
  const cursor=app.count(); app.provider.release('summary');
  await pollUntil(()=>app.provider.requests.some(request=>JSON.stringify(request.body.messages.at(-1)).includes('queued B')));
  await app.until(ofType('state',record=>!record.turn&&record.compaction==='idle'&&!record.queue.steering.length),cursor);
  assert.ok(JSON.stringify(app.provider.requests).includes('[topic bbbbbbbb: New topic]'));
  const current=state(app); assert.ok('topics' in current); assert.deepEqual(current.topics.map(row=>row.id),[A,B]);
  await finished(app,'After compaction',B);
  assert.equal(labels(app,app.provider.requests.length-1).at(-1),'[topic bbbbbbbb: New topic]');
});
