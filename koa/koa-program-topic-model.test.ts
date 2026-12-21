import { test } from 'node:test';
import assert from 'node:assert/strict';
import { posted, realFixture } from './koa-program-fixture.ts';
import { ofType, pollUntil, selfPane } from './koa-agent-fixture.ts';
import { TOPIC } from './koa-topics.ts';
import { A, B, send, state, branch, finished } from './testdata/topic-program.ts';
import type { RowModel } from './row-client.ts';
import type { RunsReply } from './koa-records.ts';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const warnings = (model: RowModel) => [...model.scopes.values()].flatMap(({ list }) => list.rows.filter(row => row.kind === 'notice' && row.notice.name === 'notify' && row.notice.level === 'warning'));

test('the small model names new topics with one tool-free low-reasoning request each', async t=>{
  const app=await realFixture(t,{models:[{provider:'fake',id:'fake-model'},{provider:'fake',id:'small'}],settings:{koa:{topics:{model:'fake/small'}}},replies:[...posted(A, 'A'), ...posted(B, 'B'), ...posted('cccccccc', 'C'), {model:'small',when:'Initial subject',text:'Initial subject'},{model:'small',when:'Another subject',text:'Short subject'}, {model:'small',when:'First turn after command',text:'Model subject'}]});
  await finished(app,'Initial subject',A);await finished(app,'Another subject',B);await pollUntil(()=>{const s=state(app);return 'topics'in s&&s.topics.some(row=>row.id===B&&row.name==='Short subject')},5000,'model topic name');
  const small=app.provider.requests.filter(request=>request.body.model==='small');assert.equal(small.length,2);assert.equal(small[0].body.tools,undefined);assert.equal(small[0].body.reasoning_effort,'low');assert.match(JSON.stringify(small[1].body.messages),/Another subject/);
  const C = 'cccccccc', cursor = app.count();
  assert.equal((await send(app, '!printf command-subject', C)).status, 200);
  const before = await app.until(ofType('state', record => record.bash.some(card => card.phase === 'completed')), cursor);
  assert.ok('topics' in before);
  assert.match(before.topics.find(row => row.id === C)?.name ?? '', /printf/);
  assert.equal(app.provider.requests.filter(request => request.body.model === 'small').length, 2);
  await finished(app, 'First turn after command', C);
  await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === C && row.name === 'Model subject')), cursor);
});

for(const action of ['rename','merge','navigate'])test(`an in-flight topic name is cancelled by ${action} and fast turns share it`, async t=>{
  const app=await realFixture(t,{models:[{provider:'fake',id:'fake-model'},{provider:'fake',id:'small'}],settings:{koa:{topics:{model:'fake/small'}}},extensions:{'back.ts':`export default function(pi){pi.registerCommand('back',{description:'back',handler:async(_args,ctx)=>{const entry=ctx.sessionManager.getBranch().find(entry=>entry.type==='message'&&entry.message.role==='assistant');if(!entry)throw Error('missing target');await ctx.navigateTree(entry.id,{summarize:false})}})}`},replies:[...posted(A, 'A'), ...posted(B, 'B'), ...posted(B, 'B again'), {model:'small',when:'Alpha context',text:'Alpha named'},{model:'small',when:'Beta context',gate:'name',text:'Late name'}]});
  await finished(app,'Alpha context',A);await pollUntil(()=>{const s=state(app);return 'topics'in s&&s.topics.some(row=>row.id===A&&row.name==='Alpha named')},5000,'Alpha name');await finished(app,'Beta context',B);await finished(app,'Beta again',B);
  const calls=app.provider.requests.filter(request=>request.body.model==='small');assert.equal(calls.length,2);const pending=calls.find(request=>JSON.stringify(request.body.messages).includes('Beta context'));assert.ok(pending);
  try{if(action==='rename'){const cursor=app.count();assert.equal((await app.call('topicsName',{topic:B,name:'User name'})).status,200);await app.until(ofType('state',record=>'topics'in record&&record.topics.some(row=>row.id===B&&row.name==='User name')),cursor);}else if(action==='merge')assert.equal((await app.call('topicsMerge',{from:B,into:A})).status,200);else{const cursor=app.count();await send(app,'/back',A);await app.until(ofType('reset'),cursor)}await pollUntil(()=>pending.aborted,5000,'name cancelled');}finally{app.provider.release('name')}
  assert.equal(branch(app).some(entry=>entry.type==='custom'&&entry.customType===TOPIC&&JSON.stringify(entry.data).includes('Late name')),false);
  if(action==='rename'){const s=state(app);assert.ok('topics'in s);assert.equal(s.topics.find(row=>row.id===B)?.name,'User name')}
});


for(const failure of ['http','tool'])test(`a naming ${failure} failure warns once and leaves topics unnamed`, async t=>{
  const app=await realFixture(t,{models:[{provider:'fake',id:'fake-model'},{provider:'fake',id:'small'}],settings:{koa:{topics:{model:'fake/small'}}},replies:[...posted(A, 'A'), ...posted(B, 'B'), {model:'small',when:'Alpha context',status:failure==='http'?500:undefined,tools:failure==='tool'?[{name:'unexpected',args:{}}]:undefined},{model:'small',when:'Beta context',status:failure==='http'?500:undefined,tools:failure==='tool'?[{name:'unexpected',args:{}}]:undefined}]});await finished(app,'Alpha context',A);await finished(app,'Beta context',B);await app.untilRows(model => warnings(model)[0]);const s=state(app);assert.ok('topics'in s);assert.equal(s.topics.find(row=>row.id===B)?.name,undefined);assert.equal(warnings(app.readRows()).length,1);assert.equal(app.provider.requests.filter(request=>request.body.model==='small').length,2);
});

for(const model of ['fake/missing','broken'])test(`an unusable topic model ${model} warns and falls back without blocking delivery`, async t=>{
  const app = await realFixture(t, { settings: { koa: { topics: { model } } }, replies: [...posted(A, 'One answer'), ...posted(B, 'Two answers')] });
  await finished(app, 'First topic', A); await finished(app, 'Second topic', B);
  await app.untilRows(model => warnings(model)[0]);
  assert.equal(warnings(app.readRows()).length, 1);
  assert.ok(app.provider.requests.every(request => request.body.model === 'fake-model'));
});

test('off makes no small-model call or warning for names and peer messages', async t=>{
  const app = await realFixture(t, { panes: [selfPane()], settings: { koa: { topics: { model: 'off' } } }, replies: [...posted(A, 'A'), ...posted(B, 'B'), { text: 'Peer' }] });
  await finished(app, 'A', A); await finished(app, 'B', B);
  const cursor = app.count();
  await app.feed({ id: 'off-peer', kind: 'message', text: 'Peer report', from: { type: 'pane', pane: 'pane_2', session: 'peer-session', name: 'Reporter' } });
  await app.until(ofType('state', record => !!record.turn), cursor);
  const settled = await app.until(ofType('state', record => !record.turn), cursor + 1);
  assert.ok('topics' in settled);
  const topic = settled.topics.find(row => row.name === '@Reporter')?.id;
  assert.ok(topic && topic !== A && topic !== B);
  const model = app.readRows();
  const parts = model.scopes.get(topic)?.list.rows.flatMap(row => row.kind === 'run' ? row.parts : []) ?? [];
  const response = await app.call('runs', { type: 'details', topic, epoch: model.epoch, refs: parts.flatMap(part => part.type === 'ref' ? [part.ref] : []) });
  assert.equal(response.status, 200);
  const details: RunsReply = await response.json(); assert.equal(details.type, 'details');
  const steps = [...parts.flatMap(part => part.type === 'step' ? [part.step] : []), ...details.groups.flatMap(group => group.steps)];
  assert.ok(steps.some(step => step.agent?.direction === 'in' && step.parts.some(part => part.kind === 'agent' && part.text === 'Peer report')));
  assert.ok(app.provider.requests.every(request => request.body.model === 'fake-model'));
  assert.equal(warnings(app.readRows()).length, 0);
});

test('/reload applies a changed koa.topics.model to the next topic name', async t => {
  let settings = '';
  const app = await realFixture(t, { models: [{ provider: 'fake', id: 'fake-model' }, { provider: 'fake', id: 'small' }, { provider: 'fake', id: 'small2' }], settings: { koa: { topics: { model: 'fake/small' } } }, setup: async ({ dir }) => { settings = join(dir, 'agent', 'settings.json'); }, replies: [...posted(A, 'A'), ...posted(B, 'B'), { model: 'small', when: 'Alpha context', text: 'Alpha named' }, { model: 'small2', when: 'Beta context', text: 'Beta named' }] });
  await finished(app, 'Alpha context', A);
  await pollUntil(() => { const s = state(app); return 'topics' in s && s.topics.some(row => row.id === A && row.name === 'Alpha named'); }, 5000, 'Alpha name');
  await writeFile(settings, JSON.stringify({ ...JSON.parse(await readFile(settings, 'utf8')), koa: { topics: { model: 'fake/small2' } } }));
  assert.equal((await (await send(app, '/reload', A)).json()).row, false);
  await finished(app, 'Beta context', B);
  const small = () => app.provider.requests.filter(request => request.body.model !== 'fake-model').map(request => request.body.model);
  await pollUntil(() => small().length === 2, 5000, 'second name request');
  assert.deepEqual(small(), ['small', 'small2']);
  await pollUntil(() => { const s = state(app); return 'topics' in s && s.topics.some(row => row.id === B && row.name === 'Beta named'); }, 5000, 'Beta name');
});
