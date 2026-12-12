import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { realFixture, writeSession } from './koa-program-fixture.ts';
import { ofType, pollUntil, gatedCommand, selfPane } from './koa-agent-fixture.ts';
import { parseTopicId } from './records.ts';
import type { Routes } from './page/http.ts';
import { contentText } from './text.ts';
import type { WireItem } from './koa-records.ts';
import { TURN, TOPIC, TURN_TOPIC, turnDetails } from './koa-topics.ts';

const A = 'aaaaaaaa', B = 'bbbbbbbb';
type App = Awaited<ReturnType<typeof realFixture>>;
const send = (app: App, text: string, topic = A) => app.post('prompt', { topic, text, mode: 'prompt', attachments: [] });
function state(app: App) {
  const value = app.records().filter(ofType('state')).at(-1);
  assert.ok(value);
  return value;
}
function branch(app: App) {
  const file = state(app).sessionFile;
  assert.ok(file);
  return SessionManager.open(file).getBranch();
}

const releaseGate = `async ctx => { const { watch, existsSync, writeFileSync } = await import('node:fs'); const { join } = await import('node:path'); await new Promise((resolve, reject) => { const path = join(ctx.cwd, 'release'); const finish = error => { clearTimeout(timer); watcher.close(); error ? reject(error) : resolve(); }; const check = () => { if (existsSync(path)) finish(); }; const watcher = watch(ctx.cwd, check); const timer = setTimeout(() => finish(new Error('input gate timed out')), 5000); writeFileSync(join(ctx.cwd, 'entered'), 'entered'); check(); }); }`;
const inputHook = (text: string) => `export default function(pi) { pi.on('input', async (event, ctx) => { if (event.text === ${JSON.stringify(text)}) await (${releaseGate})(ctx); }); }`;

async function finished(app: App, text: string, topic = A) {
  const cursor = app.count();
  assert.deepEqual((await send(app, text, topic)).status, 200);
  await app.until(ofType('item', record => record.item.kind === 'assistant' && record.item.final), cursor);
  await app.until(ofType('state', record => !record.working), app.count() - 1);
}
async function pageItems(app: App): Promise<Routes['/items']['response']> {
  const current = state(app), topics = 'topics' in current && current.topics.length ? current.topics.map(row => row.id) : [undefined];
  const pages: Routes['/items']['response'][] = await Promise.all(topics.map(async topic => {
    const response = await fetch(app.url(`items?before=${Number.MAX_SAFE_INTEGER}${topic ? '&topic=' + topic : ''}`));
    assert.deepEqual(response.status, 200); return response.json();
  }));
  const rows = new Map<number, WireItem>();
  for (const page of pages) for (const item of page.items) if (rows.get(item.seq)?.kind !== 'assistant' || item.kind !== 'notify') rows.set(item.seq, item);
  return { epoch: pages[0].epoch, from: Math.min(...pages.map(page => page.from)), more: pages.some(page => page.more), items: [...rows.values()].sort((a, b) => a.seq - b.seq) };
}
test('a typed command owns its row without making its unknown topic, also after rebuild', {timeout:15000}, async t => {
  const app=await realFixture(t,{replies:[{text:'answer'}],extensions:{'back.ts':`export default function(pi){pi.registerCommand('back',{description:'fixture rebuild',handler:async(_args,ctx)=>{const entry=ctx.sessionManager.getBranch().find(entry=>entry.type==='message'&&entry.message.role==='assistant');if(!entry)throw Error('missing assistant');await ctx.navigateTree(entry.id,{summarize:false})}})}`}});
  await finished(app,'first',A);const cursor=app.count();
  assert.deepEqual((await send(app,'/session',B)).status,200);
  const item=await app.until(ofType('item',record=>record.item.kind==='command'),cursor);assert.ok('topic' in item.item);assert.deepEqual(item.item.topic,B);
  const current=state(app);assert.ok('topics' in current);assert.equal(current.topics.some(topic=>topic.id===B),false);
  const fetchItems=async(topic:string):Promise<Routes['/items']['response']>=>(await fetch(app.url(`items?topic=${topic}&before=${Number.MAX_SAFE_INTEGER}`))).json();
  assert.equal((await fetchItems(B)).items.some(row=>row.kind==='command'),true);assert.equal((await fetchItems(A)).items.some(row=>row.kind==='command'),false);
  const start=app.count();await send(app,'/back',A);await app.until(ofType('reset'),start);
  assert.equal((await fetchItems(B)).items.some(row=>row.kind==='command'&&'topic' in row&&row.topic===B),true);
});
test('the first topic window includes startup notices and a later topic does not',{timeout:15000},async t=>{
  const app=await realFixture(t,{replies:[{text:'Alpha'},{text:'Beta'}],extensions:{'startup.ts':`export default function(pi){pi.on('session_start',(_event,ctx)=>{ctx.ui.notify('Startup wide notice','info')})}`}});
  await finished(app,'Alpha',A);await finished(app,'Beta',B);
  for(const topic of [A,B]){const result:Routes['/items']['response']=await(await fetch(app.url(`items?topic=${topic}&before=${Number.MAX_SAFE_INTEGER}`))).json();assert.equal(result.items.some(item=>item.kind==='notify'&&item.text.text==='Startup wide notice'),topic===A)}
});
test('the small model names new topics with one tool-free low-reasoning request each',{timeout:15000},async t=>{
  const app=await realFixture(t,{models:[{provider:'fake',id:'fake-model'},{provider:'fake',id:'small'}],settings:{koa:{topics:{model:'fake/small'}}},replies:[{text:'A'},{text:'B'},{model:'small',when:'Initial subject',text:'Initial subject'},{model:'small',when:'Another subject',text:'Short subject'}]});
  await finished(app,'Initial subject',A);await finished(app,'Another subject',B);await pollUntil(()=>{const s=state(app);return 'topics'in s&&s.topics.some(row=>row.id===B&&row.name==='Short subject')},5000,'model topic name');
  const small=app.provider.requests.filter(request=>request.body.model==='small');assert.equal(small.length,2);assert.equal(small[0].body.tools,undefined);assert.equal(small[0].body.reasoning_effort,'low');assert.match(JSON.stringify(small[1].body.messages),/Another subject/);
});
for (const choice of ['2','none','bad','99','failure']) test(`a peer small-model choice ${choice} routes with live topic context`,{timeout:15000},async t=>{
  const app=await realFixture(t,{panes:[selfPane()],models:[{provider:'fake',id:'fake-model'},{provider:'fake',id:'small'}],settings:{koa:{topics:{model:'fake/small'}}},replies:[{text:'Alpha answer'},{text:'Beta answer'},{text:'Peer answer'},{text:'Second peer answer'},{model:'small',when:'Peer second report',text:'1'},{model:'small',when:'Alpha context',text:'Alpha context'},{model:'small',when:'Beta context',text:'Beta subject'},{model:'small',when:'New message:',text:choice,status:choice==='failure'?500:undefined},{model:'small',when:'Peer report',text:'Fallback subject'}]});
  await finished(app,'Alpha context',A);await finished(app,'Beta context',B);await pollUntil(()=>{const s=state(app);return 'topics'in s&&s.topics.some(row=>row.id===B&&row.name==='Beta subject')},5000,'Beta name');
  const cursor=app.count();await app.feed({id:'peer-choice',kind:'message',text:'Peer report',from:{type:'pane',pane:'pane_2',session:'peer-session',name:'Reporter'},relation:'sibling'});
  const delivered=await app.until(ofType('item',record=>record.item.kind==='agent'&&record.item.text.text==='Peer report'),cursor);assert.ok(delivered.item.kind==='agent');
  const request=app.provider.requests.find(request=>request.body.model==='small'&&JSON.stringify(request.body.messages).includes('New message:'));assert.ok(request);const context=JSON.stringify(request.body.messages);assert.match(context,/1\. Beta subject/);assert.match(context,/2\. Alpha context/);assert.match(context,/Alpha answer/);assert.match(context,/Beta answer/);assert.match(context,/Reporter \(peer\)/);assert.equal(request.body.tools,undefined);
  if(choice==='2'){
    assert.equal(delivered.item.topic,A);assert.equal((await app.post('topics/archive',{topic:B,archived:true})).status,200);const next=app.count();await app.feed({id:'second-peer',kind:'message',text:'Peer second report',from:{type:'pane',pane:'pane_2',session:'peer-session',name:'Reporter'},relation:'sibling'});await app.until(ofType('item',record=>record.item.kind==='agent'&&record.item.text.text==='Peer second report'),next);const classified=app.provider.requests.filter(request=>request.body.model==='small'&&JSON.stringify(request.body.messages).includes('New message:')).at(-1);assert.ok(classified);const latest=JSON.stringify(classified.body.messages);assert.ok(!latest.includes('Beta subject'));assert.match(latest,/last exchanged a message with this sender in topic 1/);
  }else{const topic=delivered.item.topic;assert.ok(topic!==A&&topic!==B);await pollUntil(()=>{const s=state(app);return 'topics'in s&&s.topics.some(row=>row.id===topic&&row.name==='Fallback subject')},5000,'fallback name')}
  const warnings=app.records().filter(ofType('item',record=>record.item.kind==='notify'&&record.item.level==='warning'&&record.item.text.text.startsWith('Topic names:')));assert.equal(warnings.length,choice==='bad'||choice==='99'||choice==='failure'?1:0);
});
for(const model of ['fake/missing','broken'])test(`an unusable topic model ${model} warns and falls back without blocking delivery`,{timeout:15000},async t=>{
  const app=await realFixture(t,{panes:[selfPane()],settings:{koa:{topics:{model}}},setup:async({cwd,sessions})=>['--session',await writeSession(cwd,sessions,1,'Legacy')],replies:[{text:'Peer answer'}]});const before=state(app);assert.ok('topics'in before);const original=before.topics[0]?.id;assert.ok(original);const cursor=app.count();await app.feed({id:'invalid-model',kind:'message',text:'Peer report',from:{type:'pane',pane:'pane_2',session:'peer-session',name:'Reporter'}});const delivered=await app.until(ofType('item',record=>record.item.kind==='agent'),cursor);assert.ok(delivered.item.kind==='agent');assert.notEqual(delivered.item.topic,original);assert.equal(app.records().filter(ofType('item',record=>record.item.kind==='notify'&&record.item.level==='warning')).length,1);assert.ok(app.provider.requests.every(request=>request.body.model==='fake-model'));
});
test('off makes no small-model call or warning for names and peer messages',{timeout:15000},async t=>{
  const app=await realFixture(t,{panes:[selfPane()],settings:{koa:{topics:{model:'off'}}},replies:[{text:'A'},{text:'B'},{text:'Peer'}]});await finished(app,'A',A);await finished(app,'B',B);const cursor=app.count();await app.feed({id:'off-peer',kind:'message',text:'Peer report',from:{type:'pane',pane:'pane_2',session:'peer-session',name:'Reporter'}});const delivered=await app.until(ofType('item',record=>record.item.kind==='agent'),cursor);assert.ok(delivered.item.kind==='agent');assert.ok(delivered.item.topic!==A&&delivered.item.topic!==B);assert.ok(app.provider.requests.every(request=>request.body.model==='fake-model'));assert.equal(app.records().filter(ofType('item',record=>record.item.kind==='notify'&&record.item.level==='warning')).length,0);
});
for(const action of ['rename','merge','navigate'])test(`an in-flight topic name is cancelled by ${action} and fast turns share it`,{timeout:15000},async t=>{
  const app=await realFixture(t,{models:[{provider:'fake',id:'fake-model'},{provider:'fake',id:'small'}],settings:{koa:{topics:{model:'fake/small'}}},extensions:{'back.ts':`export default function(pi){pi.registerCommand('back',{description:'back',handler:async(_args,ctx)=>{const entry=ctx.sessionManager.getBranch().find(entry=>entry.type==='message'&&entry.message.role==='assistant');if(!entry)throw Error('missing target');await ctx.navigateTree(entry.id,{summarize:false})}})}`},replies:[{text:'A'},{text:'B'},{text:'B again'},{model:'small',when:'Alpha context',text:'Alpha named'},{model:'small',when:'Beta context',gate:'name',text:'Late name'}]});
  await finished(app,'Alpha context',A);await pollUntil(()=>{const s=state(app);return 'topics'in s&&s.topics.some(row=>row.id===A&&row.name==='Alpha named')},5000,'Alpha name');await finished(app,'Beta context',B);await finished(app,'Beta again',B);
  const calls=app.provider.requests.filter(request=>request.body.model==='small');assert.equal(calls.length,2);const pending=calls.find(request=>JSON.stringify(request.body.messages).includes('Beta context'));assert.ok(pending);
  try{if(action==='rename'){const cursor=app.count();assert.equal((await app.post('topics/name',{topic:B,name:'User name'})).status,200);await app.until(ofType('state',record=>'topics'in record&&record.topics.some(row=>row.id===B&&row.name==='User name')),cursor);}else if(action==='merge')assert.equal((await app.post('topics/merge',{from:B,into:A})).status,200);else{const cursor=app.count();await send(app,'/back',A);await app.until(ofType('reset'),cursor)}await pollUntil(()=>pending.aborted,5000,'name cancelled');}finally{app.provider.release('name')}
  assert.equal(branch(app).some(entry=>entry.type==='custom'&&entry.customType===TOPIC&&JSON.stringify(entry.data).includes('Late name')),false);
  if(action==='rename'){const s=state(app);assert.ok('topics'in s);assert.equal(s.topics.find(row=>row.id===B)?.name,'User name')}
});
test('a command topic gets a model name at its first turn',{timeout:15000},async t=>{
  const app=await realFixture(t,{models:[{provider:'fake',id:'fake-model'},{provider:'fake',id:'small'}],settings:{koa:{topics:{model:'fake/small'}}},replies:[{text:'A'},{text:'B'},{model:'small',when:'Alpha context',text:'Alpha named'},{model:'small',when:'First turn after command',text:'Model subject'}]});await finished(app,'Alpha context',A);assert.equal((await send(app,'!printf command-subject',B)).status,200);await app.until(ofType('state',record=>record.bash.some(card=>card.phase==='completed')));const before=state(app);assert.ok('topics'in before);assert.match(before.topics.find(row=>row.id===B)?.name??'',/printf/);await finished(app,'First turn after command',B);await pollUntil(()=>{const s=state(app);return 'topics'in s&&s.topics.some(row=>row.id===B&&row.name==='Model subject')},5000,'model command topic name');
});
for(const failure of ['http','tool'])test(`a naming ${failure} failure warns once and leaves topics unnamed`,{timeout:15000},async t=>{
  const app=await realFixture(t,{models:[{provider:'fake',id:'fake-model'},{provider:'fake',id:'small'}],settings:{koa:{topics:{model:'fake/small'}}},replies:[{text:'A'},{text:'B'},{model:'small',when:'Alpha context',status:failure==='http'?500:undefined,tools:failure==='tool'?[{name:'unexpected',args:{}}]:undefined},{model:'small',when:'Beta context',status:failure==='http'?500:undefined,tools:failure==='tool'?[{name:'unexpected',args:{}}]:undefined}]});await finished(app,'Alpha context',A);await finished(app,'Beta context',B);await pollUntil(()=>app.records().some(ofType('item',record=>record.item.kind==='notify'&&record.item.level==='warning')),5000,'naming warning');const s=state(app);assert.ok('topics'in s);assert.equal(s.topics.find(row=>row.id===B)?.name,undefined);assert.equal(app.records().filter(ofType('item',record=>record.item.kind==='notify'&&record.item.level==='warning')).length,1);assert.equal(app.provider.requests.filter(request=>request.body.model==='small').length,2);
});
test('root user rows expose whether their turn can move', {timeout:15000},async t=>{
  const app=await realFixture(t,{replies:[{text:'New answer'}],setup:async({cwd,sessions})=>['--session',await writeSession(cwd,sessions,1,'Legacy')]});
  const old=(await pageItems(app)).items.find(item=>item.kind==='user');assert.ok(old&&old.kind==='user');assert.equal(old.movable,false);
  await finished(app,'A new marked turn',A);const current=(await pageItems(app)).items.find(item=>item.kind==='user'&&item.text==='A new marked turn');assert.ok(current&&current.kind==='user');assert.equal(current.movable,true);assert.equal('turn' in current,false);
});
test('abort requires a target', { timeout: 10000 }, async t => {
  const app = await realFixture(t, { replies: [] });
  assert.deepEqual((await app.post('abort', {})).status, 400);
});
test('abort command and turn are independent across topics', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'A done' }] });
  await send(app, 'A working'); await pollUntil(() => app.provider.requests.length === 1, 5000, 'A request');
  try {
    await send(app, '!' + gatedCommand('command-one'), B);
    await app.until(ofType('state', record => record.bash.some(card => card.phase === 'running')));
    assert.deepEqual((await app.post('abort', { target: 'command' })).status, 200);
    const stopped = await app.until(ofType('state', record => record.bash.some(card => card.phase === 'completed')));
    assert.deepEqual(stopped.working, true);
    const cursor = app.count(); await send(app, '!' + gatedCommand('command-two'), B);
    await app.until(ofType('state', record => record.bash.some(card => card.phase === 'running')), cursor);
    assert.deepEqual((await app.post('abort', { target: 'turn' })).status, 200);
    const idle = await app.until(ofType('state', record => !record.working && record.bash.some(card => card.phase === 'running')), cursor);
    assert.ok(idle.bash.some(card => card.phase === 'running'));
  } finally { await writeFile(join(app.cwd, 'command-two'), 'release'); app.provider.release('A'); }
});
test('items requires a root topic and returns its hundred, shared summary and foreign error', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [], setup: async ({ cwd, sessions }) => {
    const manager = SessionManager.create(cwd, sessions);
    for (let index = 0; index < 56; index++) {
      const topic = index === 20 ? B : A;
      manager.appendCustomMessageEntry(TURN, '', false, { turn: String(index).padStart(8, '0'), origin: { type: 'topic', topic } });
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
  const messages = page.items.filter(item => (item.kind === 'user' || item.kind === 'assistant') && item.topic === A);
  assert.deepEqual(messages.length, 100); assert.equal(page.items.some(item => item.kind === 'user' && item.topic === B), false); assert.deepEqual(page.more, true);
  assert.ok(page.items.some(item => item.kind === 'summary' && item.text === 'session-wide summary'));
  assert.ok(page.items.some(item => item.kind === 'assistant' && item.topic === B && item.error === 'B failed'));
  const other: Routes['/items']['response'] = await (await fetch(app.url(`items?topic=${B}&before=${Number.MAX_SAFE_INTEGER}`))).json();
  assert.ok(other.items.some(item => item.kind === 'assistant' && item.topic === B && item.error === 'B failed'));
});
test('topic routes name, archive, move and merge record changes and publish state', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ text: 'first answer' }, { text: 'other answer' }] });
  await finished(app, 'first'); await finished(app, 'other', B);
  const before = await pageItems(app), user = before.items.find(item => item.kind === 'user' && item.text === 'first'); assert.ok(user);
  const marker = branch(app).find(entry => entry.type === 'custom_message' && entry.customType === TURN); assert.ok(marker?.type === 'custom_message');
  const turn = turnDetails(marker.details)?.turn; assert.ok(turn);
  for (const kind of ['name', 'archive', 'turn', 'merge'] as const) {
    const cursor = app.count();
    const body: Record<string, unknown> = kind === 'name' ? { topic: A, name: '  Alpha   name  ' } : kind === 'archive' ? { topic: A, archived: true } : kind === 'merge' ? { from: A, into: B } : { epoch: before.epoch, seq: user.seq, topic: B };
    assert.deepEqual((await app.post(`topics/${kind}`, body)).status, 200);
    const custom = branch(app).findLast(entry => entry.type === 'custom' && entry.customType === (kind === 'turn' ? TURN_TOPIC : TOPIC));
    assert.ok(custom?.type === 'custom');
    assert.deepEqual(custom.data, kind === 'name' ? { topic: A, change: { type: 'name', name: 'Alpha name', by: 'user' } } : kind === 'archive' ? { topic: A, change: { type: 'archive', archived: true } } : kind === 'merge' ? { topic: A, change: { type: 'merge', into: B } } : { turn, topic: B });
    await app.until(ofType('state', record => 'topics' in record && (kind === 'name' ? record.topics.some(row => row.id === A && row.name === 'Alpha name') : kind === 'archive' ? record.topics.some(row => row.id === A && row.archived) : !record.topics.some(row => row.id === A))), cursor);
    if (kind === 'merge') {
      assert.deepEqual(app.records().slice(cursor).filter(ofType('item', record => record.item.kind === 'retopic')), []);
      const current = state(app); assert.ok('merged' in current); assert.deepEqual(current.merged, [[A, B]]);
    }
    if (kind === 'merge' || kind === 'turn') {
      if (kind === 'turn') await app.until(ofType('item', record => record.item.kind === 'retopic'), cursor);
      assert.deepEqual(app.records().slice(cursor).filter(ofType('item', record => record.item.kind === 'retopic')).length, kind === 'turn' ? 1 : 0);
      const after = await pageItems(app);
      assert.ok(after.items.filter(item => item.kind === 'user' || item.kind === 'assistant').every(item => item.topic === B));
    }
  }
});
test('topic route edges reject invalid, unknown and dropped ids and preserve no-ops', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ text: 'A done' }, { text: 'B done' }, { gate: 'run', text: 'running done' }] });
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
  await send(app, 'running'); await pollUntil(() => app.provider.requests.length === 3, 5000, 'running topic');
  try {
    await send(app, 'drop me', 'cccccccc'); await app.post('queue/clear', { topic: 'cccccccc' });
    for (const [path, body, status] of [
      ['name', { topic: 'bad', name: 'Name' }, 400], ['name', { topic: A, name: '' }, 400], ['name', { topic: A, name: 'bad\tname' }, 400], ['name', { topic: A, name: 'x'.repeat(201) }, 400],
      ['name', { topic: 'dddddddd', name: 'Unknown' }, 404], ['archive', { topic: 'cccccccc', archived: true }, 404], ['archive', { topic: B, archived: 'true' }, 400],
      ['archive', { topic: A, archived: true }, 409], ['merge', { from: A, into: A }, 400], ['merge', { from: A, into: 'dddddddd' }, 404],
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
test('all topic routes refuse a child view', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [
    { when: 'spawn', tools: [{ name: 'spawn_agent', args: { name: 'kid', task: 'child task', model: 'fake/fake-model' } }] },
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
  return request.body.messages.flatMap(message => { const content = message.content; assert.ok(typeof content === 'string' || Array.isArray(content)); const text = contentText(content); return text.startsWith('[topic ') ? [text] : []; });
}
test('a held topic keeps its user name and colour after its turn starts', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'A done' }, { gate: 'B', text: 'B done' }] });
  await send(app, 'A'); await pollUntil(() => app.provider.requests.length === 1, 5000, 'A request');
  await send(app, 'B', B);
  const held = await app.until(ofType('state', record => 'held' in record && record.held.some(row => row.topic === B))); assert.ok('topics' in held);
  const colour = held.topics.find(row => row.id === B)?.colour; assert.notEqual(colour, undefined);
  assert.deepEqual((await app.post('topics/name', { topic: B, name: 'Beta work' })).status, 200);
  await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === B && row.name === 'Beta work' && row.colour === colour)));
  app.provider.release('A'); await pollUntil(() => app.provider.requests.length === 2, 5000, 'B request');
  assert.ok(labels(app, 1).includes(`[topic ${B}: Beta work]`));
  app.provider.release('B');
  await app.until(ofType('state', record => !record.working && 'topics' in record && record.topics.some(row => row.id === B && row.name === 'Beta work' && row.colour === colour && row.at > 0)));
});
test('a rename rewrites the old marker in the next model request', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ text: 'first answer' }, { text: 'next answer' }] });
  await finished(app, 'first');
  assert.deepEqual((await app.post('topics/name', { topic: A, name: 'Revised' })).status, 200);
  await finished(app, 'next');
  assert.deepEqual(labels(app, 1), [`[topic ${A}: Revised]`, `[topic ${A}: Revised]`]);
});
test('a move rewrites the old marker in the next model request', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ text: 'first answer' }, { text: 'target answer' }, { text: 'next answer' }] });
  await finished(app, 'first'); await finished(app, 'target', B);
  assert.deepEqual((await app.post('topics/name', { topic: B, name: 'Destination' })).status, 200);
  const before = await pageItems(app), first = before.items.find(item => item.kind === 'user' && item.text === 'first'); assert.ok(first);
  const moving = app.count();
  assert.deepEqual((await app.post('topics/turn', { epoch: before.epoch, seq: first.seq, topic: B })).status, 200);
  const moved = await app.until(ofType('state', record => 'merged' in record && record.merged.some(([from, to]) => from === A && to === B)), moving); assert.ok('topics' in moved && 'merged' in moved);
  assert.deepEqual(moved.topics.map(row => row.id), [B]);
  assert.deepEqual(moved.merged, [[A, B]]);
  await finished(app, 'next', B);
  assert.deepEqual(labels(app, 2), Array(3).fill(`[topic ${B}: Destination]`));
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
test('held inputs keep an emptied topic until take-back', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ text: 'first answer' }, { gate: 'B', text: 'target answer' }] });
  await finished(app, 'first');
  await send(app, 'target', B);
  await app.until(ofType('state', record => 'turn' in record && record.turn?.topic === B));
  await send(app, 'held A');
  await app.until(ofType('state', record => 'held' in record && record.held.some(row => row.topic === A)));
  const before = await pageItems(app), first = before.items.find(item => item.kind === 'user' && item.text === 'first'); assert.ok(first);
  const moving = app.count();
  assert.equal((await app.post('topics/turn', { epoch: before.epoch, seq: first.seq, topic: B })).status, 200);
  const kept = await app.until(ofType('state'), moving); assert.ok('topics' in kept && 'merged' in kept);
  assert.deepEqual(kept.topics.map(row => row.id), [A, B]); assert.deepEqual(kept.merged, []);
  const cursor = app.count();
  assert.equal((await app.post('queue/clear', { topic: A })).status, 200);
  const emptied = await app.until(ofType('state', record => 'held' in record && !record.held.length), cursor);
  assert.ok('topics' in emptied && 'merged' in emptied);
  assert.deepEqual(emptied.topics.map(row => row.id), [B]); assert.deepEqual(emptied.merged, [[A, B]]);
  app.provider.release('B');
});
function replyNamed(items: readonly WireItem[], text: string) {
  const reply = items.find(item => item.kind === 'assistant' && item.blocks.some(block => block.type === 'text' && block.text === text)); assert.ok(reply); return reply;
}
test('a move emits disjoint inherited ranges and rebuild keeps the new topics without retopic', { timeout: 20000 }, async t => {
  const app = await realFixture(t, { replies: [
    { when: 'spawn', tools: [{ name: 'spawn_agent', args: { name: 'kid', task: 'wait child', model: 'fake/fake-model' } }] },
    { when: 'spawn', text: 'P done' }, { when: 'wait child', gate: 'child', text: 'child report' },
    { when: 'intervening', text: 'Q done' }, { when: 'notice from kid', text: 'R done' },
  ] });
  await finished(app, 'spawn'); await finished(app, 'intervening', B);
  const cursor = app.count(); app.provider.release('child');
  await app.until(ofType('item', record => record.item.kind === 'assistant' && record.item.final && record.item.blocks.some(block => block.type === 'text' && block.text === 'R done')), cursor);
  await app.until(ofType('state', record => !record.working), app.count() - 1);
  const before = await pageItems(app), user = before.items.find(item => item.kind === 'user' && item.text === 'spawn'), report = before.items.find(item => item.kind === 'agent' && item.inbound.form === 'report'); assert.ok(user && report);
  const start = app.count();
  assert.deepEqual((await app.post('topics/turn', { epoch: before.epoch, seq: user.seq, topic: B })).status, 200);
  const correction = await app.until(ofType('item', record => record.item.kind === 'retopic'), start); assert.ok(correction.item.kind === 'retopic');
  assert.deepEqual(correction.item.ranges, [[user.seq, replyNamed(before.items, 'P done').seq], [report.seq, replyNamed(before.items, 'R done').seq]]);
  const changed = await pageItems(app);
  assert.ok(changed.items.filter(item => item.kind === 'user' || item.kind === 'assistant' || item.kind === 'agent').every(item => item.topic === B));
  const file = state(app).sessionFile; assert.ok(file); const switching = app.count();
  assert.deepEqual((await app.post('sessions/switch', { path: file })).status, 200);
  await app.until(ofType('state', record => record.life.type === 'ready'), switching);
  const rebuilt = await pageItems(app);
  assert.deepEqual(rebuilt.items.filter(item => item.kind === 'retopic'), []);
  assert.deepEqual(rebuilt.items.filter(item => item.kind === 'user' || item.kind === 'assistant' || item.kind === 'agent').map(item => [item.seq, item.topic]), changed.items.filter(item => item.kind === 'user' || item.kind === 'assistant' || item.kind === 'agent').map(item => [item.seq, item.topic]));
});
test('a move rejects an epoch from before tree navigation', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ text: 'answer' }], extensions: { 'back.ts': `export default function(pi) { pi.registerCommand('back', { description: 'fixture navigation', handler: async (_args, ctx) => { const entry=ctx.sessionManager.getBranch().find(entry=>entry.type==='message' && entry.message.role==='assistant'); if(!entry)throw new Error('missing assistant'); await ctx.navigateTree(entry.id,{summarize:false}); } }); }` } });
  await finished(app, 'first'); const before = await pageItems(app), user = before.items.find(item => item.kind === 'user'); assert.ok(user);
  const cursor = app.count(); await send(app, '/back'); await app.until(ofType('reset', record => record.epoch !== before.epoch), cursor);
  assert.deepEqual((await app.post('topics/turn', { epoch: before.epoch, seq: user.seq, topic: A })).status, 409);
  const after = await pageItems(app); assert.notEqual(after.epoch, before.epoch);
  assert.deepEqual((await app.post('topics/turn', { epoch: after.epoch, seq: user.seq, topic: A })).status, 200);
});
test('archiving a starting or running topic is refused', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'answer' }], extensions: { 'input.ts': inputHook('first') } });
  const first = send(app, 'first');
  await pollUntil(() => readFile(join(app.cwd, 'entered'), 'utf8').then(() => true, () => false), 5000, 'preflight entered');
  try {
    assert.deepEqual((await app.post('topics/archive', { topic: A, archived: true })).status, 409);
    await writeFile(join(app.cwd, 'release'), 'release'); await first;
    await pollUntil(() => app.provider.requests.length === 1, 5000, 'running request');
    assert.deepEqual((await app.post('topics/archive', { topic: A, archived: true })).status, 409);
    assert.deepEqual((await app.post('topics/archive', { topic: A, archived: false })).status, 200);
  } finally { await writeFile(join(app.cwd, 'release'), 'release'); await first.catch(() => undefined); app.provider.release('A'); }
});

test('a late joining input continues A before held B can start', { timeout: 20000 }, async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'A done' }, { when: 'joining A', gate: 'join', text: 'joined done' }, { when: 'held B', text: 'B done' }], extensions: { 'hold.ts': inputHook('joining A') } });
  await send(app, 'first A');
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'A run');
  await send(app, 'held B', B);
  const joined = send(app, 'joining A');
  await pollUntil(() => readFile(join(app.cwd, 'entered'), 'utf8').then(() => true, () => false), 5000, 'join hook');
  const cursor = app.count(); app.provider.release('A');
  await app.until(ofType('state', record => !record.working), cursor);
  await writeFile(join(app.cwd, 'release'), 'release');
  await joined;
  await pollUntil(() => app.provider.requests.length === 2, 5000, 'late join run');
  await app.post('complete', { text: '', pos: 0 });
  const running = state(app); assert.ok('held' in running && 'turn' in running);
  assert.deepEqual(running.turn?.topic, A);
  assert.deepEqual(running.held.map(row => row.topic), [B]);
  const user = app.records().findLast(ofType('item', record => record.item.kind === 'user' && record.item.text === 'joining A'));
  assert.ok(user?.item.kind === 'user' && user.item.topic === A);
  const after = app.count(); app.provider.release('join');
  const reply = await app.until(ofType('item', record => record.item.kind === 'assistant' && record.item.final && record.item.topic === A), after);
  assert.ok(reply.item.kind === 'assistant');
  await pollUntil(() => app.provider.requests.length === 3, 5000, 'B after joined run');
  const markers = branch(app).filter(entry => entry.type === 'custom_message' && entry.customType === TURN);
  assert.deepEqual(markers.length, 2);
});
test('take-back collects same-topic inputs held during preflight', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ text: 'first done' }], extensions: { 'hold.ts': inputHook('first') } });
  const first = send(app, 'first');
  await pollUntil(() => readFile(join(app.cwd, 'entered'), 'utf8').then(() => true, () => false), 5000, 'input gate');
  const uploaded = await (await app.post('attachments', { name: 'held.txt', type: 'text/plain', size: 1 })).json();
  const chunk = await fetch(app.url(`attachments/${uploaded.id}/0`), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array([120]) });
  assert.deepEqual(chunk.status, 200);
  assert.deepEqual(await (await app.post('prompt', { topic: A, text: 'held A', mode: 'prompt', attachments: [uploaded.id] })).json(), { disposition: 'queued' });
  await app.until(ofType('state', record => 'held' in record && record.held.some(row => row.text === 'held A')));
  const taken = await (await app.post('queue/clear', { topic: A })).json();
  assert.deepEqual(taken.followUp.map((row: { text: string }) => row.text), ['held A']);
  assert.deepEqual((await app.post(`attachments/${uploaded.id}/delete`)).status, 200);
  await writeFile(join(app.cwd, 'release'), 'release');
  await first;
});
test('reusing a dropped topic restores its original colour for held prompts and commands', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'A done' }] });
  await send(app, 'working A');
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'A run');
  await send(app, 'first B', B);
  const made = await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === B) && record.held.some(row => row.text === 'first B'))); assert.ok('topics' in made);
  const colour = made.topics.find(row => row.id === B)?.colour;
  assert.notEqual(colour, undefined);
  await app.post('queue/clear', { topic: B });
  await send(app, 'second B', B);
  const reused = await app.until(ofType('state', record => 'held' in record && record.held.some(row => row.text === 'second B'))); assert.ok('topics' in reused);
  assert.deepEqual(reused.topics.find(row => row.id === B)?.colour, colour);
  await app.post('queue/clear', { topic: B });
  await send(app, '!printf restored', B);
  await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === B && row.name === 'printf restored' && row.colour === colour)));
});
test('a held root prompt survives selecting a child view', { timeout: 20000 }, async t => {
  const app = await realFixture(t, { replies: [
    { when: 'launch', tools: [{ name: 'spawn_agent', args: { name: 'kid', task: 'child waiting', model: 'fake/fake-model' } }] },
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
  assert.deepEqual((await app.post('view', { id: child })).status, 200);
  await app.until(ofType('state', record => record.view.id === child));
  app.provider.release('A');
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes('held B')), 5000, 'B after view change');
  await app.post('view', { id: root });
  const cursor = app.count(); app.provider.release('B');
  const reply = await app.until(ofType('item', record => record.item.kind === 'assistant' && record.item.final && record.item.topic === B), cursor);
  assert.ok(reply.item.kind === 'assistant' && reply.item.topic === B);
});
test('topic prompts require an id and persist their marker and row topics', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ text: 'answer' }] });
  assert.deepEqual((await fetch(app.base + 'prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: state(app).sessionId, text: 'missing', mode: 'prompt', attachments: [] }) })).status, 400);
  assert.deepEqual((await send(app, 'hello')).status, 200);
  const reply = await app.until(ofType('item', record => record.item.kind === 'assistant' && record.item.final));
  assert.ok(reply.item.kind === 'assistant');
  assert.deepEqual(reply.item.topic, A);
  const user = app.records().filter(ofType('item', record => record.item.kind === 'user')).at(-1)?.item;
  assert.ok(user?.kind === 'user');
  assert.deepEqual(user.topic, A);
  const markers = branch(app).filter(entry => entry.type === 'custom_message' && entry.customType === TURN);
  assert.deepEqual(markers.length, 1);
  const marker = markers[0];
  assert.ok(marker?.type === 'custom_message');
  assert.deepEqual(turnDetails(marker.details)?.origin, { type: 'topic', topic: parseTopicId(A) });
  assert.match(JSON.stringify(app.provider.requests[0]?.body.messages), /\[topic aaaaaaaa: not named yet\]/);
  const live = state(app);
  assert.ok('topics' in live);
  assert.deepEqual(live.topics.find(row => row.id === A)?.at, reply.item.at);
  const sessionFile = state(app).sessionFile;
  assert.ok(sessionFile);
  const resumed = await realFixture(t, { replies: [], args: ['--session', sessionFile] });
  const reset = resumed.records().findLast(ofType('reset'));
  assert.deepEqual(reset?.items.filter(item => item.kind === 'user' || item.kind === 'assistant').map(item => item.topic), [A, A]);
  const rebuilt = state(resumed);
  assert.ok('topics' in rebuilt);
  assert.deepEqual(rebuilt.topics, live.topics);
});
test('another topic waits outside pi; take-back drops an unused topic; stop starts held work', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ gate: 'first', text: 'first' }, { gate: 'second', text: 'second' }] });
  await send(app, 'start');
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'first request');
  assert.deepEqual(await (await send(app, 'other', B)).json(), { disposition: 'queued' });
  const waiting = await app.until(ofType('state', record => 'held' in record && record.held.some(row => row.topic === B)));
  assert.deepEqual(waiting.queue, { steering: [], followUp: [] });
  assert.deepEqual((await (await app.post('queue/clear', { topic: B })).json()).followUp.map((row: { text: string }) => row.text), ['other']);
  await app.until(ofType('state', record => 'topics' in record && !record.topics.some(row => row.id === B)));
  assert.deepEqual((await send(app, 'again', 'cccccccc')).status, 200);
  assert.deepEqual((await app.post('abort', { target: 'turn' })).status, 200);
  await pollUntil(() => app.provider.requests.length === 2, 5000, 'held turn after stop');
  assert.match(JSON.stringify(app.provider.requests[1]?.body.messages), /again/);
  assert.deepEqual((await send(app, 'return to A')).status, 200);
  await app.post('queue/clear', { topic: A });
  const kept = state(app);
  assert.ok('topics' in kept && kept.topics.some(row => row.id === A));
  app.provider.release('second');
});
test('preflight inputs reserve one marker and later join the same topic', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ gate: 'answer', text: 'first' }, { text: 'joined' }], extensions: { 'preflight.ts': inputHook('first') } });
  const first = send(app, 'first');
  await pollUntil(async () => (await readFile(join(app.cwd, 'entered'), 'utf8').catch(() => '')) === 'entered', 5000, 'input hook entered');
  assert.deepEqual(await (await send(app, 'second')).json(), { disposition: 'queued' });
  const preflight = await app.until(ofType('state', record => 'held' in record && record.held.some(row => row.text === 'second' && row.topic === A)));
  assert.ok('turn' in preflight && preflight.turn?.topic === A);
  assert.ok('held' in preflight && preflight.held.some(row => row.text === 'second' && row.topic === A));
  await writeFile(join(app.cwd, 'release'), 'release');
  assert.deepEqual((await first).status, 200);
  await app.until(ofType('state', record => record.queue.steering.some(row => row.text === 'second')));
  const settledFrom = app.count();
  app.provider.release('answer');
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages).includes('second')), 5000, 'joined input in a model request');
  await app.until(ofType('state', record => !record.working && 'held' in record && !record.held.length), settledFrom);
  const entries = branch(app), markers = entries.filter(entry => entry.type === 'custom_message' && entry.customType === TURN);
  assert.deepEqual(markers.length, 1);
  const firstUser = entries.findIndex(entry => entry.type === 'message' && entry.message.role === 'user');
  const markerIndex = entries.findIndex(entry => entry.id === markers[0]?.id);
  assert.ok(markerIndex >= 0 && markerIndex < firstUser);
  assert.deepEqual(entries.slice(markerIndex + 1, firstUser).filter(entry => entry.type === 'message' && (entry.message.role === 'user' || entry.message.role === 'assistant' || entry.message.role === 'toolResult') || entry.type === 'custom_message' && entry.display), []);
});
test('a bang command names its topic and retains it after rebuild', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [] });
  assert.deepEqual((await send(app, '! printf topics', B)).status, 200);
  const reset = await app.until(ofType('reset', record => record.items.some(item => item.kind === 'bash')));
  const bash = reset.items.find(item => item.kind === 'bash');
  assert.ok(bash?.kind === 'bash');
  assert.deepEqual(bash.topic, B);
  await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === B && row.name === 'printf topics')));
  assert.deepEqual((await send(app, '!printf\ttabs', 'cccccccc')).status, 200);
  await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === 'cccccccc' && row.name === 'printf tabs')));
});

test('removing a held prompt restores its attachments like a take-back', { timeout: 15000 }, async t => {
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
    const removed = await app.post(`queue/${action}`, action === 'clear' ? { topic } : { topic, kind: 'held', index: 0, text });
    assert.deepEqual(removed.status, 200);
    assert.deepEqual((await app.post(`attachments/${uploaded.id}/delete`)).status, 200, action);
  }
});
test('a replacement failure drops the old session held prompts', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'A done' }], args: ['--provider', 'fake', '--model', 'fake-model'], setup: async ({ cwd, sessions }) => { await writeSession(cwd, sessions, 1, 'other'); } });
  await send(app, 'A working');
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'A request');
  await send(app, 'heldB', B);
  await app.until(ofType('state', record => 'held' in record && record.held.some(row => row.topic === B)));
  const rows = await (await app.post('sessions/list', { scope: 'current' })).json();
  const other = rows.rows.find((row: { name?: string }) => row.name === 'other');
  assert.ok(other);
  await writeFile(join(app.agentDir, 'models.json'), JSON.stringify({ providers: {} }));
  const cursor = app.count();
  assert.deepEqual((await app.post('sessions/switch', { path: other.path })).status, 409);
  const failed = await app.until(ofType('state', record => record.life.type === 'failed'), cursor);
  assert.ok('held' in failed);
  assert.deepEqual(failed.held, []);
});
test('the first topic follows a session name change without a rebuild', { timeout: 15000 }, async t => {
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
test('a command in B during A has B on its live card and rebuilt row', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ gate: 'A', text: 'A done' }] });
  await send(app, 'A working');
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'A request');
  await send(app, '!printf from-B', B);
  const completed = await app.until(ofType('state', record => record.bash.some(card => card.phase === 'completed' && card.command === 'printf from-B')));
  assert.deepEqual(completed.bash.find(card => card.command === 'printf from-B')?.topic, B);
  assert.deepEqual(app.provider.requests.length, 1);
  app.provider.release('A');
  const reset = await app.until(ofType('reset', record => record.items.some(item => item.kind === 'bash')));
  const command = reset.items.find(item => item.kind === 'bash');
  assert.ok(command?.kind === 'bash');
  assert.deepEqual(command.topic, B);
  const file = state(app).sessionFile;
  assert.ok(file);
  const resumed = await realFixture(t, { replies: [], args: ['--session', file] });
  const row = resumed.records().findLast(ofType('reset'))?.items.find(item => item.kind === 'bash');
  assert.ok(row?.kind === 'bash');
  assert.deepEqual(row.topic, B);
});
test('same-topic inputs steer while another topic remains outside pi', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ gate: 'first', text: 'first' }, { when: 'joinA', gate: 'second', text: 'A done' }, { when: 'heldB', text: 'B done' }] });
  await send(app, 'A start');
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'first A request');
  await send(app, 'heldB', B);
  const waiting = await app.until(ofType('state', record => 'held' in record && record.held.some(row => row.topic === B)));
  assert.ok('topics' in waiting);
  assert.deepEqual(waiting.topics.find(row => row.id === B)?.colour, 1);
  await send(app, 'joinA');
  await app.until(ofType('state', record => record.queue.steering.some(row => row.text === 'joinA')));
  app.provider.release('first');
  await pollUntil(() => app.provider.requests.length === 2, 5000, 'joined A request');
  assert.ok(!JSON.stringify(app.provider.requests[1]?.body.messages).includes('heldB'));
  app.provider.release('second');
  await pollUntil(() => app.provider.requests.length === 3, 5000, 'B request');
  const runningB = await app.until(ofType('state', record => 'turn' in record && record.turn?.topic === B));
  assert.ok('topics' in runningB);
  assert.deepEqual(runningB.topics.find(row => row.id === B)?.colour, 1);
});
test('a switch suspends held work; a cancelled switch resumes it', { timeout: 20000 }, async t => {
  for (const cancelled of [false, true]) {
    const app = await realFixture(t, {
      replies: [{ gate: 'old', text: 'old' }, { when: cancelled ? 'heldB' : 'fresh', text: 'next' }],
      extensions: cancelled ? { 'cancel.ts': `export default function(pi) { pi.on('session_before_switch', () => ({ cancel: true })); }` } : {},
    });
    const previous = state(app).sessionId;
    await send(app, 'old');
    await pollUntil(() => app.provider.requests.length === 1, 5000, 'old request');
    await send(app, 'heldB', B);
    const cursor = app.count();
    assert.deepEqual(await (await app.post('sessions/new')).json(), { cancelled });
    if (!cancelled) {
      await app.until(ofType('state', record => record.sessionId !== previous && record.life.type === 'ready'), cursor);
      await send(app, 'fresh', 'cccccccc');
    }
    await pollUntil(() => app.provider.requests.length === 2, 5000, 'next request');
    assert.match(JSON.stringify(app.provider.requests[1]?.body.messages), cancelled ? /heldB/ : /fresh/);
    assert.deepEqual(app.provider.violations, []);
    if (!cancelled) assert.ok(!JSON.stringify(app.provider.requests[1]?.body.messages).includes('heldB'));
  }
});
test('a handled preflight starts the next held input without a run of its own', { timeout: 15000 }, async t => {
  const app = await realFixture(t, { replies: [{ when: 'next', text: 'answer' }], extensions: { 'handled.ts': `export default function(pi) { pi.registerCommand('handled', { description: 'fixture gate', handler: async (_args, ctx) => (${releaseGate})(ctx) }); }` } });
  const first = send(app, '/handled');
  await pollUntil(async () => !!(await readFile(join(app.cwd, 'entered'), 'utf8').catch(() => '')), 5000, 'handled command entered');
  assert.deepEqual(await (await send(app, 'next', B)).json(), { disposition: 'queued' });
  await writeFile(join(app.cwd, 'release'), 'release');
  assert.deepEqual((await (await first).json()).disposition, 'handled');
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'held input after handled command');
  assert.match(JSON.stringify(app.provider.requests[0]?.body.messages), /next/);
  assert.deepEqual(branch(app).filter(entry => entry.type === 'custom_message' && entry.customType === TURN).length, 2);
});
test('automatic compaction inside A does not release B before A settles', { timeout: 20000 }, async t => {
  const app = await realFixture(t, { settings: { compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 1 } }, replies: [
    { text: 'history' }, { gate: 'a1', text: 'A finished', tokens: { prompt: 90000, completion: 5 } }, { gate: 'summary', text: 'Summary of topic A' }, { text: 'Summary of split turn A' }, { when: 'heldB', text: 'B finished' },
  ] });
  await send(app, 'history');
  await app.until(ofType('state', record => !record.working && 'topics' in record && record.topics.some(row => row.at > 0)));
  await send(app, 'A next');
  await pollUntil(() => app.provider.requests.length === 2, 5000, 'A request');
  await send(app, 'heldB', B);
  app.provider.release('a1');
  const compact = await app.until(ofType('state', record => record.compaction === 'running'));
  assert.ok('turn' in compact && compact.turn?.topic === A);
  assert.ok('held' in compact && compact.held.some(row => row.topic === B));
  await pollUntil(() => app.provider.requests.length === 3, 5000, 'summary request');
  const cursor = app.count();
  app.provider.release('summary');
  await pollUntil(() => app.provider.requests.length === 5, 5000, 'B after compaction').catch(error => { throw new Error(String(error) + JSON.stringify({ violations: app.provider.violations, requests: app.provider.requests.map(request => request.body.messages), entries: branch(app).map(entry => ({ type: entry.type, id: entry.id })), states: app.records().slice(cursor).filter(ofType('state')), stderr: app.stderr() })); });
  await app.until(ofType('state', record => 'turn' in record && record.turn?.topic === B), cursor);
  const records = app.records().slice(cursor).filter(ofType('state'));
  const settled = records.findIndex(record => !record.working && 'held' in record && record.held.some(row => row.topic === B));
  const started = records.findIndex(record => 'turn' in record && record.turn?.topic === B);
  assert.ok(settled >= 0 && started > settled, JSON.stringify(records));
  const context = JSON.stringify(app.provider.requests[4]?.body.messages);
  assert.match(context, /\[topic bbbbbbbb: not named yet\]/);
  assert.ok(context.indexOf('[topic aaaaaaaa: not named yet]') >= 0 && context.indexOf('[topic aaaaaaaa: not named yet]') < context.indexOf('A finished'), context);
});
test('a prompt during manual compaction waits and starts after it', { timeout: 20000 }, async t => {
  const app = await realFixture(t, { settings: { compaction: { enabled: false, reserveTokens: 16384, keepRecentTokens: 1 } }, replies: [
    { text: 'history one' }, { text: 'history two' }, { gate: 'summary', text: 'Summary' }, { text: 'Split-turn summary' }, { when: 'after compact', text: 'B done' },
  ] });
  for (const text of ['one', 'two']) {
    const cursor = app.count();
    await send(app, text);
    await app.until(ofType('state', record => !record.working && 'topics' in record && record.topics.some(row => row.at > 0)), cursor);
  }
  await send(app, '/compact');
  await pollUntil(() => app.provider.requests.length === 3, 5000, 'manual summary');
  assert.deepEqual(await (await send(app, 'after compact', B)).json(), { disposition: 'queued' });
  const held = await app.until(ofType('state', record => 'held' in record && record.held.some(row => row.topic === B)));
  assert.ok('held' in held && held.held.some(row => row.topic === B));
  assert.ok(!('turn' in held) || held.turn === undefined);
  app.provider.release('summary');
  await pollUntil(() => app.provider.requests.length === 5, 5000, 'B after manual compaction');
  assert.match(JSON.stringify(app.provider.requests[4]?.body.messages), /after compact/);
});
test('a forked child receives no root topic markers', { timeout: 20000 }, async t => {
  const app = await realFixture(t, { replies: [
    { when: 'fork now', tools: [{ name: 'spawn_agent', args: { name: 'kid', task: 'child task', fork: true, model: 'fake/fake-model' } }] },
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
