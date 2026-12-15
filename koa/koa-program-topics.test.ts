import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { posted, postTool, realFixture, writeSession } from './koa-program-fixture.ts';
import { ofType, pollUntil, gatedCommand, selfPane } from './koa-agent-fixture.ts';
import type { PageRecord } from './koa-records.ts';
import type { Routes } from './page/http.ts';
import { TOPIC, MESSAGE } from './koa-topics.ts';
import { contentText } from './text.ts';
import { selectTopicRows } from './runs.ts';
import { topicMark } from '../webview/ui/topic-row.ts';
import { createTopics } from './page/topics.ts';
import { parseTopicId, type TopicId } from './records.ts';
const topicOf = (value: string): TopicId => { const id = parseTopicId(value); assert.ok(id); return id; };

const A = 'aaaaaaaa', B = 'bbbbbbbb';
type App = Awaited<ReturnType<typeof realFixture>>;
const bashUpdate = (record: PageRecord): record is Extract<PageRecord, { type: 'item' | 'reset' }> =>
  record.type === 'item' && record.item.kind === 'bash' || record.type === 'reset' && record.items.some(item => item.kind === 'bash');
const reminder = 'You ended your turn without post_message';
const noPost = { when: reminder, text: '' };
const silent = (text: string) => [{ text }, noPost];
const send = (app: App, text: string, topic = A) => app.post('prompt', { topic, text, mode: 'prompt', attachments: [] });
function state(app: App) {
  const value = app.records().filter(ofType('state')).at(-1); assert.ok(value); return value;
}
function branch(app: App) { const file = state(app).sessionFile; assert.ok(file); return SessionManager.open(file).getBranch(); }
async function finished(app: App, text: string, topic = A, nudged = false) {
  const cursor = app.count();
  assert.equal((await send(app, text, topic)).status, 200);
  const started = await app.until(ofType('state', record => !!record.turn), cursor);
  const idle = await app.until(ofType('state', record => !record.turn), app.records().indexOf(started) + 1);
  if (nudged) {
    const again = await app.until(ofType('state', record => !!record.turn), app.records().indexOf(idle) + 1);
    await app.until(ofType('state', record => !record.turn), app.records().indexOf(again) + 1);
  }
}
test('a selected child-only topic stays readable without activity after archive and restore', async t => {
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
    assert.equal((await app.post('view', { type: 'record', id: child.id })).status, 200);
    const childState = await app.until(ofType('state', record => record.view.type === 'subagent'));
    assert.equal((await app.post('seen', { sessionId: root.sessionId, topics: [] })).status, 200);
    assert.equal(state(app).view.id, childState.view.id, 'a root read report does not navigate away from a child');
    await app.feed({ id: 'select-child-topic', kind: 'select', text: address });
    await app.until(ofType('state', record => record.view.type === 'root' && record.view.selection.type === 'topic' && record.view.selection.topic === topic.id));
    const items = await (await fetch(app.url(`items?before=10000&topic=${topic.id}`))).json();
    assert.deepEqual(items.items, []);
    await app.feed({ id: 'close-child-topic', kind: 'close', text: child.id });
    await app.until(ofType('state', record => 'topics' in record && record.view.type === 'root' && record.view.selection.type === 'topic' && !record.children?.length && record.topics.some(row => row.id === topic.id)));
    assert.equal((await app.post('topics/archive', { topic: topic.id, archived: true })).status, 200);
    await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === topic.id && row.archived)));
    assert.equal((await app.post('view', { type: 'root', selection: { type: 'topic', topic: topic.id } })).status, 200);
    const cursor = app.count();
    assert.equal((await app.post('topics/archive', { topic: topic.id, archived: false })).status, 200);
    const restored = await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === topic.id && !row.archived)), cursor);
    assert.ok('topics' in restored);
    const row = restored.topics.find(row => row.id === topic.id);
    assert.ok(row);
    assert.equal(topicMark({ ...row, name: row.name, working: false, waiting: false, queued: false, unread: 0, kids: [] }, new Date()), undefined);
    assert.equal(Object.hasOwn(row, 'at'), false);
    const active = restored.topics.find(row => row.id === A);
    assert.ok(active);
    assert.deepEqual(createTopics({ changed() {} }).ordered([row, active]).map(row => row.id), [A, topic.id]);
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
  const read = () => app.post('seen', { sessionId, topics: [{ topic: A, at: Number.MAX_SAFE_INTEGER }] });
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
    assert.deepEqual(await (await app.post('prompt', { topic: B, text: 'B steer', mode: 'prompt', attachments: [], sendId })).json(), { disposition: 'queued' });
    assert.deepEqual(await (await app.post('prompt', { topic: A, text: 'A follow', mode: 'follow_up', attachments: [] })).json(), { disposition: 'queued' });
    const queued = await app.until(ofType('state', record => record.queue.steering.some(row => row.text === 'B steer') && record.queue.followUp.some(row => row.text === 'A follow')));
    const steer = queued.queue.steering.find(row => row.text === 'B steer');
    assert.equal(steer?.topic, B);
    assert.equal(steer?.id, sendId);
    assert.equal(queued.queue.followUp.find(row => row.text === 'A follow')?.topic, A);
  } finally { app.provider.release('working'); }
  await app.until(ofType('state', record => !record.turn && !record.queue.steering.length && !record.queue.followUp.length), cursor);
  const delivered = (await pageItems(app)).items.find(item => item.kind === 'user' && item.text === 'B steer');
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
  await app.post('topics/name', { topic: A, name: 'Archive subject' });
  const notices = () => branch(app).flatMap(entry => entry.type === 'custom_message' && entry.customType === 'koa.topic-notice' ? [entry] : []);
  const before = await pageItems(app), cursor = app.count();
  assert.equal((await app.post('topics/archive', { topic: A, archived: true })).status, 200);
  assert.equal(notices().length, 2);
  assert.equal(notices()[0].content, `[topic ${A}: Archive subject] The user renamed this topic from "New topic" to "Archive subject".`);
  assert.equal(notices()[1].content, `[topic ${A}: Archive subject] The user archived this topic. Post into it only when it has new input.`);
  assert.equal(notices()[1].display, false);
  assert.equal(state(app).turn, undefined); assert.equal(app.provider.requests.length, 2);
  assert.deepEqual((await pageItems(app)).items, before.items);
  assert.equal(app.records().slice(cursor).filter(ofType('item')).length, 0);
  await app.post('topics/archive', { topic: A, archived: true });
  assert.equal(notices().length, 2);
  assert.equal((await app.post('view', { type: 'root', selection: { type: 'topic', topic: A } })).status, 200);
  const peer = await app.subscribe(state(app).view.id);
  await peer.until(ofType('reset'));
  await finished(app, 'Next request', A, true);
  const after = state(app); assert.ok('topics' in after);
  assert.ok(after.view.type === 'root');
  assert.deepEqual(after.view.selection, { type: 'topic', topic: A });
  assert.equal(after.topics.find(row => row.id === A)?.archived, false, 'a delivered user prompt restores its topic');
  await peer.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === A && !row.archived)));
  assert.equal(notices().length, 2);
  assert.match(JSON.stringify(app.provider.requests[2].body.messages), /The user archived this topic\. Post into it only when it has new input\./);
  await app.post('topics/archive', { topic: A, archived: true });
  await app.post('topics/archive', { topic: A, archived: false });
  assert.equal(notices().length, 4);
  assert.equal(notices()[3].content, `[topic ${A}: Archive subject] The user restored this topic from the archive.`);
  await app.post('topics/archive', { topic: A, archived: true });
  await finished(app, 'New input', B);
  assert.equal(notices().length, 5);
  const current = state(app); assert.ok('topics' in current); assert.equal(current.topics.find(row => row.id === A)?.archived, false);
  const live = await pageItems(app), cursorBefore = app.count();
  assert.equal((await send(app, '/back')).status, 200);
  assert.deepEqual(await pageItems(app), live);
  assert.deepEqual(app.records().slice(cursorBefore).filter(ofType('reset')), []);
  const sessionFile = state(app).sessionFile; assert.ok(sessionFile);
  const resumed = await realFixture(t, { replies: [], args: ['--session', sessionFile] });
  for (const { items } of [live, await pageItems(resumed)]) {
    assert.equal(items.some(item => JSON.stringify(item).includes('The user archived this topic') || JSON.stringify(item).includes('The user restored this topic')), false);
  }
  assert.deepEqual(app.provider.violations, []);
});

test('root posts go to their topics and copy excludes plain model output', async t => {
  const app = await realFixture(t, { settings: { koa: { topics: { model: 'off' } } }, replies: [
    { text: 'Private work', tools: [{ name: 'post_message', args: { topic: A, message: 'Answer A' }, pieces: 8 }, { name: 'post_message', args: { topic: 'Another subject', message: 'Answer B' } }] },
    { gate: 'list', tools: [{ name: 'list_topics', args: {} }] },
    { text: 'More work, not an answer' },
  ] });
  const cursor = app.count();
  await send(app, 'Question A');
  const s = await app.until(ofType('state', record => 'topics' in record && record.topics.length === 2), cursor); assert.ok('topics' in s);
  const other = s.topics.find(topic => topic.name === 'Another subject'); assert.ok(other);
  await app.post('topics/archive', { topic: other.id, archived: true });
  app.provider.release('list');
  await app.until(ofType('state', record => !record.turn), cursor);
  for (const [topic, text] of [[A, 'Answer A'], [other.id, 'Answer B']]) {
    const response = await send(app, '/copy', topic);
    assert.deepEqual(await response.json(), { disposition: 'handled', action: { type: 'copy', text }, row: false });
    const page: Routes['/items']['response'] = await (await fetch(app.url(`items?topic=${topic}&before=999`))).json();
    const posts = selectTopicRows(page.items, item => item, () => undefined, topicOf(topic), 0).filter(item => item.kind === 'assistant' && item.post);
    assert.equal(posts.length, 1); assert.ok(posts[0].kind === 'assistant');
    assert.deepEqual(posts[0].blocks, [{ type: 'text', text }]);
    assert.equal(posts[0].topic, topic);
    assert.doesNotMatch(JSON.stringify(page), /Private work|More work, not an answer/);
    const refs = page.items.flatMap(item => item.kind === 'work' ? [{ seq: item.seq, revision: item.revision }] : []);
    const detail = await app.post('runs', { type: 'details', topic, epoch: page.epoch, refs });
    assert.equal(detail.status, 200);
    assert.match(JSON.stringify(await detail.json()), /"type":"output"/);
  }
  const entries = branch(app);
  assert.equal(entries.filter(entry => entry.type === 'custom' && entry.customType === MESSAGE && JSON.stringify(entry.data).includes('post')).length, 2);
  const context = JSON.stringify(app.provider.requests.at(-1)?.body.messages);
  assert.match(context, /topic aaaaaaaa/); assert.match(context, /Another subject/); assert.match(context, /archived/);
});

test('a typed command owns its row without making its unknown topic, also after rebuild', async t => {
  const app=await realFixture(t,{replies:posted(A, 'answer'),extensions:{'back.ts':`export default function(pi){pi.registerCommand('back',{description:'fixture rebuild',handler:async(_args,ctx)=>{const entry=ctx.sessionManager.getBranch().find(entry=>entry.type==='message'&&entry.message.role==='assistant');if(!entry)throw Error('missing assistant');await ctx.navigateTree(entry.id,{summarize:false})}})}`}});
  await finished(app,'first',A);const cursor=app.count();
  assert.deepEqual((await send(app,'/session',B)).status,200);
  const item=await app.until(ofType('item',record=>record.item.kind==='command'),cursor);assert.ok('topic' in item.item);assert.deepEqual(item.item.topic,B);
  const current=state(app);assert.ok('topics' in current);assert.equal(current.topics.some(topic=>topic.id===B),false);
  const fetchItems=async(topic:string):Promise<Routes['/items']['response']>=>(await fetch(app.url(`items?topic=${topic}&before=${Number.MAX_SAFE_INTEGER}`))).json();
  assert.equal((await fetchItems(B)).items.some(row=>row.kind==='command'),true);assert.equal((await fetchItems(A)).items.some(row=>row.kind==='command'),false);
  const start=app.count();await send(app,'/back',A);await app.until(ofType('reset'),start);
  assert.equal((await fetchItems(B)).items.some(row=>row.kind==='command'&&'topic' in row&&row.topic===B),true);
});

test('the first topic window includes startup notices and a later topic does not', async t=>{
  const app=await realFixture(t,{replies:[...posted(A, 'Alpha'), ...posted(B, 'Beta')],extensions:{'startup.ts':`export default function(pi){pi.on('session_start',(_event,ctx)=>{ctx.ui.notify('Startup wide notice','info')})}`}});
  await finished(app,'Alpha',A);await finished(app,'Beta',B);
  for(const topic of [A,B]){const result:Routes['/items']['response']=await(await fetch(app.url(`items?topic=${topic}&before=${Number.MAX_SAFE_INTEGER}`))).json();assert.equal(result.items.some(item=>item.kind==='notify'&&item.text.text==='Startup wide notice'),topic===A)}
});

test('the small model names new topics with one tool-free low-reasoning request each', async t=>{
  const app=await realFixture(t,{models:[{provider:'fake',id:'fake-model'},{provider:'fake',id:'small'}],settings:{koa:{topics:{model:'fake/small'}}},replies:[...posted(A, 'A'), ...posted(B, 'B'), {model:'small',when:'Initial subject',text:'Initial subject'},{model:'small',when:'Another subject',text:'Short subject'}]});
  await finished(app,'Initial subject',A);await finished(app,'Another subject',B);await pollUntil(()=>{const s=state(app);return 'topics'in s&&s.topics.some(row=>row.id===B&&row.name==='Short subject')},5000,'model topic name');
  const small=app.provider.requests.filter(request=>request.body.model==='small');assert.equal(small.length,2);assert.equal(small[0].body.tools,undefined);assert.equal(small[0].body.reasoning_effort,'low');assert.match(JSON.stringify(small[1].body.messages),/Another subject/);
});

for(const action of ['rename','merge','navigate'])test(`an in-flight topic name is cancelled by ${action} and fast turns share it`, async t=>{
  const app=await realFixture(t,{models:[{provider:'fake',id:'fake-model'},{provider:'fake',id:'small'}],settings:{koa:{topics:{model:'fake/small'}}},extensions:{'back.ts':`export default function(pi){pi.registerCommand('back',{description:'back',handler:async(_args,ctx)=>{const entry=ctx.sessionManager.getBranch().find(entry=>entry.type==='message'&&entry.message.role==='assistant');if(!entry)throw Error('missing target');await ctx.navigateTree(entry.id,{summarize:false})}})}`},replies:[...posted(A, 'A'), ...posted(B, 'B'), ...posted(B, 'B again'), {model:'small',when:'Alpha context',text:'Alpha named'},{model:'small',when:'Beta context',gate:'name',text:'Late name'}]});
  await finished(app,'Alpha context',A);await pollUntil(()=>{const s=state(app);return 'topics'in s&&s.topics.some(row=>row.id===A&&row.name==='Alpha named')},5000,'Alpha name');await finished(app,'Beta context',B);await finished(app,'Beta again',B);
  const calls=app.provider.requests.filter(request=>request.body.model==='small');assert.equal(calls.length,2);const pending=calls.find(request=>JSON.stringify(request.body.messages).includes('Beta context'));assert.ok(pending);
  try{if(action==='rename'){const cursor=app.count();assert.equal((await app.post('topics/name',{topic:B,name:'User name'})).status,200);await app.until(ofType('state',record=>'topics'in record&&record.topics.some(row=>row.id===B&&row.name==='User name')),cursor);}else if(action==='merge')assert.equal((await app.post('topics/merge',{from:B,into:A})).status,200);else{const cursor=app.count();await send(app,'/back',A);await app.until(ofType('reset'),cursor)}await pollUntil(()=>pending.aborted,5000,'name cancelled');}finally{app.provider.release('name')}
  assert.equal(branch(app).some(entry=>entry.type==='custom'&&entry.customType===TOPIC&&JSON.stringify(entry.data).includes('Late name')),false);
  if(action==='rename'){const s=state(app);assert.ok('topics'in s);assert.equal(s.topics.find(row=>row.id===B)?.name,'User name')}
});

test('a command topic gets a model name at its first turn', async t=>{
  const app=await realFixture(t,{models:[{provider:'fake',id:'fake-model'},{provider:'fake',id:'small'}],settings:{koa:{topics:{model:'fake/small'}}},replies:[...posted(A, 'A'), ...posted(B, 'B'), {model:'small',when:'Alpha context',text:'Alpha named'},{model:'small',when:'First turn after command',text:'Model subject'}]});await finished(app,'Alpha context',A);assert.equal((await send(app,'!printf command-subject',B)).status,200);await app.until(ofType('state',record=>record.bash.some(card=>card.phase==='completed')));const before=state(app);assert.ok('topics'in before);assert.match(before.topics.find(row=>row.id===B)?.name??'',/printf/);await finished(app,'First turn after command',B);await pollUntil(()=>{const s=state(app);return 'topics'in s&&s.topics.some(row=>row.id===B&&row.name==='Model subject')},5000,'model command topic name');
});

for(const failure of ['http','tool'])test(`a naming ${failure} failure warns once and leaves topics unnamed`, async t=>{
  const app=await realFixture(t,{models:[{provider:'fake',id:'fake-model'},{provider:'fake',id:'small'}],settings:{koa:{topics:{model:'fake/small'}}},replies:[...posted(A, 'A'), ...posted(B, 'B'), {model:'small',when:'Alpha context',status:failure==='http'?500:undefined,tools:failure==='tool'?[{name:'unexpected',args:{}}]:undefined},{model:'small',when:'Beta context',status:failure==='http'?500:undefined,tools:failure==='tool'?[{name:'unexpected',args:{}}]:undefined}]});await finished(app,'Alpha context',A);await finished(app,'Beta context',B);await pollUntil(()=>app.records().some(ofType('item',record=>record.item.kind==='notify'&&record.item.level==='warning')),5000,'naming warning');const s=state(app);assert.ok('topics'in s);assert.equal(s.topics.find(row=>row.id===B)?.name,undefined);assert.equal(app.records().filter(ofType('item',record=>record.item.kind==='notify'&&record.item.level==='warning')).length,1);assert.equal(app.provider.requests.filter(request=>request.body.model==='small').length,2);
});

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
  const idle = ofType('state', record => !record.turn);
  const working = ofType('state', record => !!record.turn);
  const start = await app.until(working, cursor);
  const first = await app.until(idle, app.records().indexOf(start) + 1);
  const nudged = outcome === 'recovers' || outcome === 'still silent';
  if (nudged) {
    const next = await app.until(working, app.records().indexOf(first) + 1);
    await app.until(idle, app.records().indexOf(next) + 1);
  }
  const history = branch(app);
  const notices = history.filter(entry => entry.type === 'custom_message' && contentText(entry.content).includes(reminder));
  assert.equal(notices.length, nudged ? 1 : 0);
  assert.ok(notices.every(entry => entry.type === 'custom_message' && !entry.display));
  assert.equal(app.provider.requests.length, outcome === 'recovers' ? 3 : outcome === 'aborts' ? 1 : 2);
  const posts = app.records().filter(ofType('item', record => record.item.kind === 'assistant' && !!record.item.post));
  assert.equal(new Set(posts.map(record => record.item.seq)).size, outcome === 'recovers' || outcome === 'posts' ? 1 : 0);
});

test('abort requires a target', async t => {
  const app = await realFixture(t, { replies: [] });
  assert.deepEqual((await app.post('abort', {})).status, 400);
});

test('abort command and turn are independent across topics', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'A done' }] });
  await send(app, 'A working'); await pollUntil(() => app.provider.requests.length === 1, 5000, 'A request');
  try {
    await send(app, '!' + gatedCommand('command-one'), B);
    await app.until(ofType('state', record => record.bash.some(card => card.phase === 'running')));
    assert.deepEqual((await app.post('abort', { target: 'command' })).status, 200);
    const stopped = await app.until(ofType('state', record => record.bash.some(card => card.phase === 'completed')));
    assert.notEqual(stopped.turn, undefined);
    const cursor = app.count(); await send(app, '!' + gatedCommand('command-two'), B);
    await app.until(ofType('state', record => record.bash.some(card => card.phase === 'running')), cursor);
    assert.deepEqual((await app.post('abort', { target: 'turn' })).status, 200);
    const idle = await app.until(ofType('state', record => !record.turn && record.bash.some(card => card.phase === 'running')), cursor);
    assert.ok(idle.bash.some(card => card.phase === 'running'));
  } finally { await writeFile(join(app.cwd, 'command-two'), 'release'); app.provider.release('A'); }
});

async function pageItems(app: App): Promise<Routes['/items']['response']> {
  const current = state(app); assert.ok('topics' in current);
  const pages: Routes['/items']['response'][] = await Promise.all(current.topics.map(async topic => (await fetch(app.url(`items?topic=${topic.id}&before=${Number.MAX_SAFE_INTEGER}`))).json()));
  const rows = new Map<number, Routes['/items']['response']['items'][number]>();
  for (const page of pages) for (const item of page.items) rows.set(item.seq, item);
  return { epoch: pages[0].epoch, from: Math.min(...pages.map(page => page.from)), more: pages.some(page => page.more), items: [...rows.values()].sort((a,b) => a.seq-b.seq) };
}
for(const model of ['fake/missing','broken'])test(`an unusable topic model ${model} warns and falls back without blocking delivery`, async t=>{
  const app = await realFixture(t, { settings: { koa: { topics: { model } } }, replies: [...posted(A, 'One answer'), ...posted(B, 'Two answers')] });
  await finished(app, 'First topic', A); await finished(app, 'Second topic', B);
  await pollUntil(() => app.records().some(ofType('item', record => record.item.kind === 'notify' && record.item.level === 'warning')));
  assert.equal(app.records().filter(ofType('item', record => record.item.kind === 'notify' && record.item.level === 'warning')).length, 1);
  assert.ok(app.provider.requests.every(request => request.body.model === 'fake-model'));
});

test('off makes no small-model call or warning for names and peer messages', async t=>{
  const app=await realFixture(t,{panes:[selfPane()],settings:{koa:{topics:{model:'off'}}},replies:[...posted(A, 'A'), ...posted(B, 'B'), {text:'Peer'}]});await finished(app,'A',A);await finished(app,'B',B);const cursor=app.count();await app.feed({id:'off-peer',kind:'message',text:'Peer report',from:{type:'pane',pane:'pane_2',session:'peer-session',name:'Reporter'}});const delivered=await app.until(ofType('item',record=>record.item.kind==='agent'),cursor);assert.ok(delivered.item.kind==='agent');assert.ok(delivered.item.topic!==A&&delivered.item.topic!==B);assert.ok(app.provider.requests.every(request=>request.body.model==='fake-model'));assert.equal(app.records().filter(ofType('item',record=>record.item.kind==='notify'&&record.item.level==='warning')).length,0);
});

test('items requires a root topic and returns its hundred, coverage, shared summary and files a segment\'s error into its topic', async t => {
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
  const missing = new URL(app.url(`items?before=${Number.MAX_SAFE_INTEGER}`)); missing.searchParams.delete('topic');
  assert.deepEqual((await fetch(missing)).status, 400);
  const response = await fetch(app.url(`items?topic=${A}&before=${Number.MAX_SAFE_INTEGER}`)); assert.deepEqual(response.status, 200);
  const page: Routes['/items']['response'] = await response.json();
  const shown = selectTopicRows(page.items, item => item, () => undefined, topicOf(A), 0), messages = shown.filter(item => item.kind === 'user');
  assert.deepEqual(messages.length, 55); assert.equal(shown.some(item => item.kind === 'user' && item.topic === B), false); assert.deepEqual(page.more, false);
  assert.ok(page.items.some(item => item.kind === 'digest' && item.lead === 'session-wide summary'));
  assert.doesNotMatch(JSON.stringify(page), /B failed/, 'the error of B\'s segment files into B');
  const other: Routes['/items']['response'] = await (await fetch(app.url(`items?topic=${B}&before=${Number.MAX_SAFE_INTEGER}`))).json();
  const failed = other.items.find(item => item.kind === 'work' && 'summary' in item && item.summary?.failed);
  assert.ok(failed);
  assert.doesNotMatch(JSON.stringify(other), /B failed/);
  const detail = await app.post('runs', { type: 'details', topic: B, epoch: other.epoch, refs: [{ seq: failed.seq, revision: failed.revision }] });
  assert.equal(detail.status, 200);
  assert.match(JSON.stringify(await detail.json()), /"error":"B failed"/);
});

test('topic routes name, archive, move and merge record changes and publish state', async t => {
  const app = await realFixture(t, { replies: [...silent('first answer'), ...silent('other answer')] });
  await finished(app, 'first', A, true); await finished(app, 'other', B, true);
  const before = await pageItems(app), user = before.items.find(item => item.kind === 'user' && item.text === 'first'); assert.ok(user);
  for (const kind of ['name', 'archive', 'turn', 'merge'] as const) {
    const cursor = app.count();
    const body: Record<string, unknown> = kind === 'name' ? { topic: A, name: '  Alpha   name  ' } : kind === 'archive' ? { topic: A, archived: true } : kind === 'merge' ? { from: A, into: B } : { epoch: before.epoch, seq: user.seq, topic: B };
    assert.deepEqual((await app.post(`topics/${kind}`, body)).status, 200);
    const custom = branch(app).findLast(entry => entry.type === 'custom' && entry.customType === (kind === 'turn' ? MESSAGE : TOPIC));
    assert.ok(custom?.type === 'custom');
    assert.deepEqual(custom.data, kind === 'name' ? { topic: A, change: { type: 'name', name: 'Alpha name', by: 'user' } } : kind === 'archive' ? { topic: A, change: { type: 'archive', archived: true } } : kind === 'merge' ? { topic: A, change: { type: 'merge', into: B } } : { type: 'user', at: user.at, index: 0, topic: B });
    await app.until(ofType('state', record => 'topics' in record && (kind === 'name' ? record.topics.some(row => row.id === A && row.name === 'Alpha name') : kind === 'archive' ? record.topics.some(row => row.id === A && row.archived) : !record.topics.some(row => row.id === A))), cursor);
    if (kind === 'merge') {
      assert.deepEqual(app.records().slice(cursor).filter(ofType('item', record => record.item.kind === 'retopic')), []);
      const current = state(app); assert.ok('merged' in current); assert.deepEqual(current.merged, [[A, B]]);
    }
    if (kind === 'merge' || kind === 'turn') {
      if (kind === 'turn') await app.until(ofType('item', record => record.item.kind === 'retopic'), cursor);
      assert.deepEqual(app.records().slice(cursor).filter(ofType('item', record => record.item.kind === 'retopic')).length, kind === 'turn' ? 1 : 0);
      const after = await pageItems(app);
      assert.ok(after.items.filter(item => item.kind === 'user').every(item => item.topic === B));
    }
  }
});

test('topic route edges reject invalid, unknown and dropped ids and preserve no-ops', async t => {
  const app = await realFixture(t, { replies: [...posted(A, 'A done'), ...posted(B, 'B done'), ...posted(A, 'running done', 'run')] });
  await finished(app, 'A'); await finished(app, 'B', B);
  assert.deepEqual((await app.post('topics/name', { topic: A, name: 'Alpha' })).status, 200);
  let count = branch(app).length;
  assert.deepEqual((await app.post('topics/name', { topic: A, name: ' Alpha ' })).status, 200);
  assert.deepEqual((await app.post('topics/archive', { topic: A, archived: false })).status, 200);
  assert.deepEqual(branch(app).length, count);
  assert.deepEqual((await app.post('topics/archive', { topic: B, archived: true })).status, 200);
  count = branch(app).length;
  assert.deepEqual((await app.post('topics/archive', { topic: B, archived: true })).status, 200);
  assert.deepEqual(branch(app).length, count);
  await send(app, 'running'); await pollUntil(() => app.provider.requests.length === 5, 5000, 'running topic');
  try {
    await send(app, 'drop me', 'cccccccc'); await app.post('queue/clear', { topic: 'cccccccc' });
    for (const [path, body, status] of [
      ['name', { topic: 'bad', name: 'Name' }, 400], ['name', { topic: A, name: '' }, 400], ['name', { topic: A, name: 'bad\tname' }, 400], ['name', { topic: A, name: 'x'.repeat(201) }, 400],
      ['name', { topic: 'dddddddd', name: 'Unknown' }, 404], ['archive', { topic: 'cccccccc', archived: true }, 404], ['archive', { topic: B, archived: 'true' }, 400],
      ['archive', { topic: A, archived: true }, 200], ['merge', { from: A, into: A }, 400], ['merge', { from: A, into: 'dddddddd' }, 404],
    ] as const) assert.deepEqual((await app.post(`topics/${path}`, body)).status, status, JSON.stringify(body));
    assert.deepEqual((await app.post('topics/merge', { from: A, into: B })).status, 200);
    assert.deepEqual((await app.post('topics/merge', { from: B, into: A })).status, 400);
    assert.deepEqual((await app.post('topics/name', { topic: A, name: 'Merged' })).status, 200);
    assert.deepEqual((await app.post('topics/archive', { topic: A, archived: false })).status, 200);
    const latest = branch(app).findLast(entry => entry.type === 'custom' && entry.customType === TOPIC); assert.ok(latest?.type === 'custom');
    assert.deepEqual(latest.data, { topic: B, change: { type: 'archive', archived: false } });
    assert.deepEqual((await send(app, '/session', B)).status, 200);
    const page = await pageItems(app), metadata = page.items.find(item => item.kind === 'command'), first = page.items.find(item => item.kind === 'user'); assert.ok(metadata && first);
    for (const [seq, epoch, topic, status] of [[metadata.seq, page.epoch, B, 400], [Number.MAX_SAFE_INTEGER, page.epoch, B, 400], [-1, page.epoch, B, 400], [0, 'stale', B, 409], [0, page.epoch, 'dddddddd', 404]] as const) assert.deepEqual((await app.post('topics/turn', { seq, epoch, topic })).status, status);
    const before = branch(app).length;
    assert.deepEqual((await app.post('topics/turn', { epoch: page.epoch, seq: first.seq, topic: B })).status, 200);
    assert.deepEqual(branch(app).length, before);
  } finally { app.provider.release('run'); }
});

test('all topic routes refuse a child view', async t => {
  const app = await realFixture(t, { replies: [
    { when: 'spawn', tools: [{ name: 'spawn_agent', args: { topic: A, name: 'kid', task: 'child task', model: 'fake/fake-model' } }] },
    { when: 'spawn', text: 'parent done' }, { when: 'child task', gate: 'child', text: 'child done' }, { when: 'notice from kid', text: 'noted' },
  ] });
  await finished(app, 'spawn');
  const listed = await app.until(ofType('state', record => record.agents.some(agent => agent.name === 'kid'))), kid = listed.agents.find(agent => agent.name === 'kid'); assert.ok(kid?.target.type === 'view');
  const child = await app.subscribe(kid.target.id); assert.deepEqual(child.status, 200);
  const reset = await child.until(ofType('reset'));
  assert.deepEqual((await child.get(`items?before=${Number.MAX_SAFE_INTEGER}&topic=${A}`)).status, 400);
  assert.deepEqual((await child.get(`items?before=${Number.MAX_SAFE_INTEGER}`)).status, 200);
  try {
    for (const [path, body] of [['name', { topic: A, name: 'Name' }], ['archive', { topic: A, archived: true }], ['merge', { from: A, into: B }], ['turn', { topic: A, epoch: reset.epoch, seq: 0 }]] as const) assert.deepEqual((await child.post(`topics/${path}`, body)).status, 409);
  } finally { app.provider.release('child'); }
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
  assert.deepEqual((await app.post('topics/name', { topic: B, name: 'Beta work' })).status, 200);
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
  assert.deepEqual((await app.post('topics/name', { topic: A, name: 'Revised' })).status, 200);
  await finished(app, 'next');
  assert.deepEqual(labels(app, 2), [`[topic ${A}: Revised]`, `[topic ${A}: Revised] The user renamed this topic from "New topic" to "Revised".`, `[topic ${A}: Revised]`]);
});

test('a move updates each message label in the next model request', async t => {
  const app = await realFixture(t, { replies: [...silent('first answer'), ...silent('target answer'), ...posted(B, 'next answer')] });
  await finished(app, 'first', A, true); await finished(app, 'target', B, true);
  assert.deepEqual((await app.post('topics/name', { topic: B, name: 'Destination' })).status, 200);
  const before = await pageItems(app), first = before.items.find(item => item.kind === 'user' && item.text === 'first'); assert.ok(first);
  const moving = app.count();
  assert.deepEqual((await app.post('topics/turn', { epoch: before.epoch, seq: first.seq, topic: B })).status, 200);
  const moved = await app.until(ofType('state', record => 'merged' in record && record.merged.some(([from, to]) => from === A && to === B)), moving); assert.ok('topics' in moved && 'merged' in moved);
  assert.deepEqual(moved.topics.map(row => row.id), [B]);
  assert.deepEqual(moved.merged, [[A, B]]);
  await finished(app, 'next', B);
  assert.deepEqual(labels(app, 4), [`[topic ${B}: Destination]`, `[topic ${B}: Destination]`, `[topic ${B}: Destination] The user renamed this topic from "New topic" to "Destination".`, `[topic ${B}: Destination]`]);
  assert.deepEqual((await app.post('topics/name', { topic: A, name: 'Restored' })).status, 200);
  assert.deepEqual((await app.post('topics/archive', { topic: A, archived: true })).status, 200);
  const after = await pageItems(app);
  const restoring = app.count();
  assert.deepEqual((await app.post('topics/turn', { epoch: after.epoch, seq: first.seq, topic: A })).status, 200);
  const restored = await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === A)), restoring); assert.ok('topics' in restored);
  assert.deepEqual(restored.topics.map(row => row.id), [A, B]);
  assert.equal(restored.topics[0]?.name, 'Restored');
  assert.equal(restored.topics[0]?.archived, true);
  assert.equal(restored.topics[0]?.colour, 0);
});

test('a move rejects an epoch from before tree navigation', async t => {
  const app = await realFixture(t, { replies: posted(A, 'answer'), extensions: { 'back.ts': `export default function(pi) { pi.registerCommand('back', { description: 'fixture navigation', handler: async (_args, ctx) => { const entry=ctx.sessionManager.getBranch().find(entry=>entry.type==='message' && entry.message.role==='assistant'); if(!entry)throw new Error('missing assistant'); await ctx.navigateTree(entry.id,{summarize:false}); } }); }` } });
  await finished(app, 'first'); const before = await pageItems(app), user = before.items.find(item => item.kind === 'user'); assert.ok(user);
  const cursor = app.count(); await send(app, '/back'); await app.until(ofType('reset', record => record.epoch !== before.epoch), cursor);
  assert.deepEqual((await app.post('topics/turn', { epoch: before.epoch, seq: user.seq, topic: A })).status, 409);
  const after = await pageItems(app); assert.notEqual(after.epoch, before.epoch);
  assert.deepEqual((await app.post('topics/turn', { epoch: after.epoch, seq: user.seq, topic: A })).status, 200);
});

test('a queued root prompt survives selecting a child view', async t => {
  const app = await realFixture(t, { replies: [
    { when: 'launch', tools: [{ name: 'spawn_agent', args: { topic: A, name: 'kid', task: 'child waiting', model: 'fake/fake-model' } }] },
    { when: 'launch', gate: 'A', text: 'A done' }, { when: 'child waiting', gate: 'kid', text: 'child done' },
    { when: 'held B', gate: 'B', text: 'B done' },
  ] });
  const root = state(app).view.id;
  await send(app, 'launch');
  const listed = await app.until(ofType('state', record => record.agents.some(agent => agent.name === 'kid')));
  const kid = listed.agents.find(agent => agent.name === 'kid'); assert.ok(kid?.target.type === 'view');
  const child = kid.target.id;
  await pollUntil(() => app.provider.requests.length === 3, 5000, 'root and child runs');
  await send(app, 'held B', B);
  assert.deepEqual((await app.post('view', { type: 'record', id: child })).status, 200);
  await app.until(ofType('state', record => record.view.id === child));
  app.provider.release('A');
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes('held B')), 5000, 'B after view change');
  await app.post('view', { type: 'record', id: root });
  const cursor = app.count(); app.provider.release('B');
  const reply = await app.until(ofType('item', record => record.item.kind === 'assistant' && record.item.final && record.item.blocks.some(block => block.type === 'output' && block.text === 'B done')), cursor);
  assert.ok(reply.item.kind === 'assistant' && reply.item.topic === undefined);
});

test('topic prompts require an id and persist message ownership over resume', async t => {
  const app = await realFixture(t, { replies: silent('answer') });
  assert.deepEqual((await fetch(app.base + 'prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: state(app).sessionId, text: 'missing', mode: 'prompt', attachments: [] }) })).status, 400);
  assert.deepEqual((await send(app, 'hello')).status, 200);
  const reply = await app.until(ofType('item', record => record.item.kind === 'assistant' && record.item.final));
  assert.ok(reply.item.kind === 'assistant');
  await pollUntil(() => app.provider.requests.length === 2, 5000, 'reminder reply');
  await app.until(ofType('state', record => !record.turn), app.count() - 1);
  assert.deepEqual(reply.item.topic, undefined);
  const user = app.records().filter(ofType('item', record => record.item.kind === 'user')).at(-1)?.item;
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
  const reset = resumed.records().findLast(ofType('reset'));
  assert.deepEqual(reset?.items.filter(item => item.kind === 'user' || item.kind === 'work').map(item => [item.kind, 'topic' in item ? item.topic : undefined]),
    [['user', A], ['work', undefined], ['work', undefined]]);
  const rebuilt = state(resumed);
  assert.ok('topics' in rebuilt);
  assert.deepEqual(rebuilt.topics, live.topics);
});

test('a bang command names its topic and retains it after rebuild', async t => {
  const app = await realFixture(t, { replies: [] });
  assert.deepEqual((await send(app, '! printf topics', B)).status, 200);
  const result = await app.until(bashUpdate);
  assert.equal(result.type, 'item');
  const bash = result.item;
  assert.ok(bash.kind === 'bash');
  assert.deepEqual(bash.topic, B);
  await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === B && row.name === 'printf topics')));
  assert.deepEqual((await send(app, '!printf\ttabs', 'cccccccc')).status, 200);
  await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === 'cccccccc' && row.name === 'printf tabs')));
});


test('removing a queued prompt restores its attachments like a take-back', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'A done' }] });
  await send(app, 'A working');
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'A request');
  for (const [action, topic] of [['clear', B], ['remove', 'cccccccc']] as const) {
    const uploaded = await (await app.post('attachments', { name: `${action}.txt`, type: 'text/plain', size: 1 })).json();
    const chunk = await fetch(app.url(`attachments/${uploaded.id}/0`), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array([120]) });
    assert.deepEqual(chunk.status, 200);
    const text = `held-${action}`;
    assert.deepEqual(await (await app.post('prompt', { topic, text, mode: 'prompt', attachments: [uploaded.id] })).json(), { disposition: 'queued' });
    assert.deepEqual((await app.post(`attachments/${uploaded.id}/delete`)).status, 409);
    const queued = await app.until(ofType('state', record => record.queue.steering.some(prompt => prompt.topic === topic && prompt.text === text)));
    const prompt = queued.queue.steering.find(prompt => prompt.topic === topic && prompt.text === text);
    assert.ok(prompt);
    const removed = await app.post(`queue/${action}`, action === 'clear' ? { topic } : { topic, id: prompt.id });
    assert.deepEqual(removed.status, 200);
    assert.deepEqual((await app.post(`attachments/${uploaded.id}/delete`)).status, 200, action);
  }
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
  await send(app, '!printf from-B', B);
  const completed = await app.until(ofType('state', record => record.bash.some(card => card.phase === 'completed' && card.command === 'printf from-B')));
  assert.deepEqual(completed.bash.find(card => card.command === 'printf from-B')?.topic, B);
  assert.deepEqual(app.provider.requests.length, 1);
  app.provider.release('A');
  const result = await app.until(bashUpdate);
  assert.equal(result.type, 'item');
  const command = result.item;
  assert.ok(command.kind === 'bash');
  assert.deepEqual(command.topic, B);
  const file = state(app).sessionFile;
  assert.ok(file);
  const resumed = await realFixture(t, { replies: [], args: ['--session', file] });
  const row = resumed.records().findLast(ofType('reset'))?.items.find(item => item.kind === 'bash');
  assert.ok(row?.kind === 'bash');
  assert.deepEqual(row.topic, B);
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
  const before = await pageItems(app), first = before.items.find(item => item.kind === 'user' && item.text === 'first'); assert.ok(first);
  const moving = app.count();
  assert.equal((await app.post('topics/turn', { epoch: before.epoch, seq: first.seq, topic: B })).status, 200);
  const kept = await app.until(ofType('state'), moving); assert.ok('topics' in kept && 'merged' in kept);
  assert.deepEqual(kept.topics.map(row => row.id), [A, B]); assert.deepEqual(kept.merged, []);
  const cursor = app.count();
  assert.equal((await app.post('queue/clear', { topic: A })).status, 200);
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
  const sealed = await app.until(ofType('item', record => record.item.kind === 'work' && record.item.role === 'terminal'), cursor);
  await app.until(ofType('state', record => !record.turn), cursor);
  const reset = app.records().filter(ofType('reset')).at(-1); assert.ok(reset);
  const { seq, revision } = sealed.item;
  const details = await app.post('runs', { type: 'details', topic: 'all', epoch: reset.epoch, refs: [{ seq, revision }] });
  assert.equal(details.status, 200);
  assert.match(JSON.stringify(await details.json()), /R done/);
  const before = await pageItems(app), user = before.items.find(item => item.kind === 'user' && item.text === 'spawn'), report = before.items.find(item => item.kind === 'work' && item.role === 'report'); assert.ok(user && report);
  const start = app.count();
  assert.deepEqual((await app.post('topics/turn', { epoch: before.epoch, seq: user.seq, topic: B })).status, 200);
  const correction = await app.until(ofType('item', record => record.item.kind === 'retopic'), start); assert.ok(correction.item.kind === 'retopic');
  assert.deepEqual(correction.item.ranges, [[user.seq, user.seq]]);
  const changed = await pageItems(app);
  assert.ok(changed.items.filter(item => item.kind === 'user').every(item => item.topic === B));
  assert.ok(changed.items.filter(item => item.kind === 'assistant').every(item => item.topic === undefined));
  const reportAfter = changed.items.find(item => item.kind === 'work' && item.role === 'report'); assert.ok(reportAfter?.kind === 'work' && reportAfter.role === 'report');
  assert.equal(reportAfter.topic, A, 'the wire keeps the work\'s topic; the projection applies the listing');
  const file = state(app).sessionFile; assert.ok(file); const switching = app.count();
  assert.deepEqual((await app.post('sessions/switch', { path: file })).status, 200);
  await app.until(ofType('state', record => record.life.type === 'ready'), switching);
  const rebuilt = await pageItems(app);
  assert.deepEqual(rebuilt.items.filter(item => item.kind === 'retopic'), []);
  const placement = (page: typeof changed) => page.items.filter(item => item.kind === 'user' || item.kind === 'assistant' || item.kind === 'work')
    .map(item => [item.seq, item.kind, 'topic' in item ? item.topic : undefined]);
  assert.deepEqual(placement(rebuilt), placement(changed));
});

test('reusing a dropped topic restores its original colour for queued prompts and commands', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'A done' }] });
  await send(app, 'working A');
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'A run');
  await send(app, 'first B', B);
  const made = await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === B) && record.queue.steering.some(row => row.text === 'first B'))); assert.ok('topics' in made);
  const colour = made.topics.find(row => row.id === B)?.colour;
  assert.notEqual(colour, undefined);
  await app.post('queue/clear', { topic: B });
  await send(app, 'second B', B);
  const reused = await app.until(ofType('state', record => record.queue.steering.some(row => row.text === 'second B'))); assert.ok('topics' in reused);
  assert.deepEqual(reused.topics.find(row => row.id === B)?.colour, colour);
  await app.post('queue/clear', { topic: B });
  await send(app, '!printf restored', B);
  await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === B && row.name === 'printf restored' && row.colour === colour)));
});

test('a replacement failure clears old queued prompts and topics', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'A done' }], args: ['--provider', 'fake', '--model', 'fake-model'], setup: async ({ cwd, sessions }) => { await writeSession(cwd, sessions, 1, 'other'); } });
  await send(app, 'A working');
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'A request');
  await send(app, 'heldB', B);
  await app.until(ofType('state', record => record.queue.steering.some(row => row.topic === B)));
  const rows = await (await app.post('sessions/list', { scope: 'current' })).json();
  const other = rows.rows.find((row: { name?: string }) => row.name === 'other');
  assert.ok(other);
  await writeFile(join(app.agentDir, 'models.json'), JSON.stringify({ providers: {} }));
  const cursor = app.count();
  assert.deepEqual((await app.post('sessions/switch', { path: other.path })).status, 409);
  const failed = await app.until(ofType('state', record => record.life.type === 'failed'), cursor);
  assert.ok('topics' in failed);
  assert.deepEqual(failed.queue, { steering: [], followUp: [] });
  assert.deepEqual(failed.topics, []);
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
    assert.deepEqual(await (await app.post('sessions/new')).json(), { cancelled });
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
  await send(app,'unused',B);
  assert.deepEqual((await (await app.post('queue/clear',{topic:B})).json()).steering.map((row:{text:string})=>row.text),['unused']);
  await app.until(ofType('state', record=>'topics' in record&&!record.topics.some(row=>row.id===B)));
  await send(app,'occupied',A); await app.post('queue/clear',{topic:A});
  await send(app,'paired',B); await send(app,'!printf preserve',B);
  await app.until(ofType('state',record=>record.bash.some(card=>card.phase==='completed')));
  const cursor=app.count(); await app.post('queue/clear',{topic:B}); await app.post('topics/name',{topic:A,name:'After take-back'});
  const current=await app.until(ofType('state',record=>'topics' in record&&record.topics.some(row=>row.id===A&&row.name==='After take-back')),cursor);
  assert.ok('topics' in current); assert.deepEqual(current.topics.map(row=>row.id),[A,B]); assert.deepEqual(current.queue,{steering:[],followUp:[]});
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
