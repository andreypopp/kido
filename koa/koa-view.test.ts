import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { test } from 'node:test';
import { sessionEntryToContextMessages, SessionManager, type AgentSession, type AgentSessionRuntime, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { attachments } from './koa-attach.ts';
import { createView } from './koa-view.ts';
import { allTopics, foldTopics, topicSnapshot } from './koa-topics.ts';
import { parseTopicId, parseTopicName } from './records.ts';


test('posts make named topics, restore archives, move alone and set the root sidebar', t => {
  const dir = mkdtempSync('/tmp/koa-view-post-'), manager = SessionManager.inMemory(dir);
  const session: AgentSession = Object.assign(Object.create(null), { sessionManager: manager, async sendCustomMessage(message: Parameters<AgentSession['sendCustomMessage']>[0]) { manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details); } });
  const runtime: AgentSessionRuntime = Object.assign(Object.create(null), { cwd: dir });
  let line = '', publications = 0;
  const view = createView({ sessionEntryToContextMessages, root: { small: undefined, warning(error) { throw error; }, namingDeadlineMs: 1000 }, dir, metrics: false, attached: attachments(dir), name: 'test', cwd: dir, home: dir, agent: () => ({ session, runtime }), compose: () => { throw Error('starting'); }, status(_value, text) { line = text; }, title() {}, closed: () => false, cancelEditor() {}, shutdown() {}, agentsChanged() {}, changed() { publications++; } });
  t.after(() => view.close());
  const result = view.post('first', 'Work', 'Posted first\nMore');
  assert.match(result, /Posted to new topic .*: Work\./);
  const topic = view.topicsState().topics[0].id;
  assert.equal(line, 'Posted first');
  assert.equal(view.feed.items().filter(item => item.kind === 'assistant').length, 1);
  const output = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Not a sidebar message' }], stopReason: 'stop' as const, api: 'openai-completions' as const, provider: 'test', model: 'test', timestamp: 3, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  view.hooks.onEvent({ type: 'message_end', message: output });
  assert.equal(line, 'Posted first');
  assert.match(view.post('second', 'work', 'Posted second'), /Posted to topic/);
  assert.equal(view.topicsState().topics.length, 1);
  view.archiveTopic(topic, true);
  const notices = manager.getBranch().filter(entry => entry.type === 'custom_message');
  assert.equal(notices.length, 1);
  assert.ok(notices[0].type === 'custom_message');
  assert.equal(notices[0].customType, 'koa.topic-notice');
  assert.equal(notices[0].display, false);
  assert.equal(notices[0].content, `[topic ${topic}: Work] The user archived this topic. Post into it only when it has new input.`);
  assert.match(view.post('third', topic, 'Restored'), /restored from the archive/);
  assert.equal(view.topicsState().topics[0].archived, false);
  assert.deepEqual(manager.getBranch().filter(entry => entry.type === 'custom_message'), notices);
  const before = manager.getBranch().length;
  assert.throws(() => view.post('bad', 'dddddddd', 'bad'), /Unknown topic/);
  assert.throws(() => view.post('empty', 'New name', '  '), /empty/i);
  assert.equal(manager.getBranch().length, before);
  const other = view.workTopic('Other');
  const commandTopic = parseTopicId('cccccccc'); assert.ok(commandTopic);
  view.prepareCommand(commandTopic, 'echo hello');
  assert.equal(allTopics(view.topics).find(row => row.id === commandTopic)?.name, 'echo hello');
  assert.deepEqual(manager.getBranch().filter(entry => entry.type === 'custom_message'), notices);
  const name = parseTopicName('Work'); assert.ok(name);
  assert.deepEqual(view.nameTopic(other, name), { type: 'changed' });
  const renamed = manager.getBranch().filter(entry => entry.type === 'custom_message');
  assert.equal(renamed.length, 2);
  assert.deepEqual(renamed[1].type === 'custom_message' && { customType: renamed[1].customType, display: renamed[1].display, content: renamed[1].content, details: renamed[1].details }, {
    customType: 'koa.topic-notice', display: false, content: `[topic ${other}: Work] The user renamed this topic from "Other" to "Work".`, details: undefined,
  });
  assert.deepEqual(view.nameTopic(other, name), { type: 'unchanged' });
  assert.deepEqual(manager.getBranch().filter(entry => entry.type === 'custom_message'), renamed);
  const unchanged = manager.getBranch().length;
  assert.throws(() => view.post('ambiguous', 'work', 'No'), error => error instanceof Error && /Ambiguous/.test(error.message) && error.message.includes(topic) && error.message.includes(other));
  assert.equal(manager.getBranch().length, unchanged);
  assert.deepEqual(view.moveMessage(view.feed.epoch, 0, other), { type: 'changed' });
  const moved = manager.getBranch().at(-1);
  assert.ok(moved?.type === 'custom');
  assert.deepEqual(moved.data, { type: 'post', call: 'first', at: view.feed.items()[0].at, topic: other });
  let clock = Date.now() + 1000; t.mock.method(Date, 'now', () => clock);
  const started = clock;
  const streamed = { ...output, timestamp: started, content: [{ type: 'toolCall' as const, id: 'streamed', name: 'post_message', arguments: { message: 'First words', topic } }] };
  view.feed.message(streamed, 'start');
  assert.equal(view.feed.items().some(item => item.kind === 'assistant' && item.post?.call === 'streamed'), false);
  view.hooks.onEvent({ type: 'message_update', message: streamed, assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, toolCall: streamed.content[0], partial: streamed } });
  assert.deepEqual(view.feed.items().flatMap(item => item.kind === 'assistant' && item.post?.call === 'streamed' ? [item.blocks] : []), [[{ type: 'text', text: 'First words' }]]);
  const streamedCall = view.feed.items().flatMap(item => item.kind === 'assistant' ? item.blocks.filter(block => block.type === 'tool' && block.id === 'streamed') : []);
  assert.equal(streamedCall.length, 1);
  assert.ok(streamedCall[0].type === 'tool');
  assert.deepEqual(streamedCall[0].post, { type: 'topic', topic });
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.at, started);
  streamed.content[0].arguments.message = 'First words and more'; view.feed.message(streamed, 'update');
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.at, started);
  view.post('streamed', topic, 'First words and more');
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.at, started);
  clock = started + 1000;
  view.feed.notify('Owned warning', 'warning', topic);
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.at, clock);
  clock += 1000; view.feed.notify('Session warning', 'warning');
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.at, clock - 1000);
  const published = publications;
  for (const before of [view.feed.items().length, view.feed.items().length - 1]) {
    const request = new IncomingMessage(new Socket());
    request.method = 'GET'; request.url = `/items?topic=${topic}&before=${before}`;
    const response = new ServerResponse(request);
    let body = '';
    response.end = (value?: unknown) => { if (typeof value === 'string') body = value; return response; };
    assert.equal(view.feed.handle(request, response, { type: 'selected' }), true);
    assert.equal(response.statusCode, 200);
    assert.ok(JSON.parse(body).items.some((item: { sendId?: string; text?: { text: string } }) => item.text?.text === 'Owned warning'));
  }
  assert.equal(publications, published);
  view.feed.rebuild(manager.getBranch(), 'session', manager.getBranch().at(-1)?.id);
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.at, clock - 1000);
  view.feed.rebuild(manager.getBranch(), 'other-session', manager.getBranch().at(-1)?.id);
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.at, started);
  assert.deepEqual(view.mergeTopic(other, topic), { type: 'changed' });
  const merged = manager.getBranch().filter(entry => entry.type === 'custom_message');
  assert.equal(merged.length, 3);
  assert.deepEqual(merged[2].type === 'custom_message' && { customType: merged[2].customType, display: merged[2].display, content: merged[2].content, details: merged[2].details }, {
    customType: 'koa.topic-notice', display: false, content: `[topic ${topic}: Work] The user merged topic "Work" (${other}) into this topic; use this topic for it.`, details: undefined,
  });
  assert.deepEqual(view.mergeTopic(topic, topic), { type: 'refused', reason: 'same' });
  assert.deepEqual(manager.getBranch().filter(entry => entry.type === 'custom_message'), merged);
  view.prepareCommand(other, 'echo merged source');
  assert.equal(view.topicsState().topics.find(row => row.id === topic)?.name, 'echo merged source');
});

for (const mode of ['no-chat', 'composer', 'old-made', 'after-owned'] as const) test(`first-topic claim ${mode} is equal live and after rebuild`, t => {
  const dir = mkdtempSync('/tmp/koa-view-first-'), manager = SessionManager.inMemory(dir);
  const session: AgentSession = Object.assign(Object.create(null), { sessionManager: manager });
  const runtime: AgentSessionRuntime = Object.assign(Object.create(null), { cwd: dir });
  const view = createView({ sessionEntryToContextMessages, root: { small: undefined, warning(error) { throw error; }, namingDeadlineMs: 1000 }, dir, metrics: false, attached: attachments(dir), name: 'test', cwd: dir, home: dir, agent: () => ({ session, runtime }), compose: () => { throw Error('starting'); }, status() {}, title() {}, closed: () => false, cancelEditor() {}, shutdown() {}, agentsChanged() {}, changed() {} });
  t.after(() => view.close());
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  if (mode !== 'no-chat') view.ensureTopic(A);
  const deliver = (text: string, owned: boolean, at: number) => {
    const message = { role: 'user' as const, content: text, timestamp: at };
    if (owned) view.prompts.started(view.prompts.add(text, [], undefined, A));
    view.hooks.onEvent({ type: 'message_start', message });
    view.hooks.onEvent({ type: 'message_end', message });
    if (mode === 'no-chat' && at === 1) assert.deepEqual(view.topicsState().topics, []);
    manager.appendMessage(message);
    view.hooks.onEvent({ type: 'thinking_level_changed', level: 'off' });
  };
  deliver('First message', mode === 'composer' || mode === 'after-owned', 1);
  if (mode === 'after-owned') deliver('No chat later', false, 2);
  const reply = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Reply' }], stopReason: 'stop' as const, api: 'openai-completions' as const, provider: 'test', model: 'test', timestamp: 3, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  view.hooks.onEvent({ type: 'message_end', message: reply }); manager.appendMessage(reply);
  view.hooks.onEvent({ type: 'thinking_level_changed', level: 'off' });
  assert.deepEqual(view.topicsState(), topicSnapshot(foldTopics(manager.getBranch())));
  assert.deepEqual(view.topicsState().topics.map(row => row.id), mode === 'composer' || mode === 'after-owned' ? [A] : [manager.getBranch()[0].id]);
  if (mode === 'old-made') assert.equal(view.topicsState().topics[0].name, 'First message');
});

test('view event waiters resolve together, cancel and stop with the session', async t => {
  const dir = mkdtempSync('/tmp/koa-view-');
  const session: AgentSession = Object.assign(Object.create(null), { getSessionStats: () => ({ totalMessages: 0 }), sessionManager: { getBranch: () => [] } });
  const runtime: AgentSessionRuntime = Object.assign(Object.create(null), { cwd: dir });
  const view = createView({ sessionEntryToContextMessages, dir, metrics: false, attached: attachments(dir), name: 'test', cwd: dir, home: dir, agent: () => ({ session, runtime }), compose: () => { throw Error('a starting view does not publish'); }, status() {}, title() {}, closed: () => false, cancelEditor() {}, shutdown() {}, agentsChanged() {}, changed() {} });
  t.after(() => view.close());
  const first = view.wait('agent_settled'), second = view.wait('agent_settled'), started = view.wait('agent_start'), cancelled = view.wait('agent_settled');
  let startDone = false, cancelDone = false;
  void started.done.then(() => { startDone = true; }); void cancelled.done.then(() => { cancelDone = true; });
  cancelled.cancel();
  view.hooks.onEvent({ type: 'agent_settled', aborted: false });
  assert.deepEqual(await Promise.all([first.done, second.done]), ['event', 'event']);
  assert.deepEqual([startDone, cancelDone], [false, false]);
  view.resetSession(); assert.deepEqual(await started.done, 'stopped');
  const stopped = view.wait('agent_settled'); view.newSessionScope(); assert.deepEqual(await stopped.done, 'stopped');
  const fresh = view.wait('agent_start'); view.hooks.onEvent({ type: 'agent_start' }); assert.deepEqual(await fresh.done, 'event');
  assert.deepEqual(cancelDone, false);
});
test('saved compaction adds one summary without resetting the live transcript', t => {
  const dir = mkdtempSync('/tmp/koa-view-');
  const entries: SessionEntry[] = [{ type: 'message', id: 'user', parentId: null, timestamp: new Date(1).toISOString(), message: { role: 'user', content: 'before', timestamp: 1 } }];
  const session: AgentSession = Object.assign(Object.create(null), {
    getSessionStats: () => ({ totalMessages: 1 }), sessionId: 'session',
    sessionManager: { getEntries: () => entries, getBranch: () => entries, getLeafId: () => entries.at(-1)?.id ?? null },
  });
  const runtime: AgentSessionRuntime = Object.assign(Object.create(null), { cwd: dir });
  const view = createView({ sessionEntryToContextMessages,
    dir, metrics: false, attached: attachments(dir), name: 'test', cwd: dir, home: dir,
    agent: () => ({ session, runtime }), compose: () => { throw Error('a starting view does not publish'); },
    status() {}, title() {}, closed: () => false, cancelEditor() {}, shutdown() {}, agentsChanged() {}, changed() {},
  });
  t.after(() => view.close());
  view.rebuild();
  const req = new IncomingMessage(new Socket()); req.method = 'GET'; req.url = '/events';
  const res = new ServerResponse(req), records: { type: string; epoch?: string; items?: { seq: number; revision: number }[]; item?: { kind: string; seq: number; revision: number; at: number } }[] = [];
  res.write = chunk => { records.push(JSON.parse(String(chunk).slice(6))); return true; };
  assert.equal(view.feed.handle(req, res, { type: 'selected' }), true);
  const initial = records[0];
  view.hooks.onEvent({ type: 'compaction_start', reason: 'manual' });
  entries.push({ type: 'compaction', id: 'compact', parentId: 'user', timestamp: new Date(3).toISOString(), summary: 'saved', tokensBefore: 100, firstKeptEntryId: 'user' });
  view.hooks.onEvent({ type: 'compaction_end', reason: 'manual', result: { summary: 'saved', tokensBefore: 100, firstKeptEntryId: 'user' }, aborted: false, willRetry: false });
  assert.equal(records.filter(record => record.type === 'reset').length, 1);
  const updates = records.filter(record => record.type === 'item').map(record => record.item);
  assert.deepEqual(updates.map(item => item?.kind), ['command', 'summary']);
  assert.equal(updates[0]?.seq, updates[1]?.seq);
  assert.equal(updates[1]?.revision, (updates[0]?.revision ?? 0) + 1);
  assert.equal(updates[1]?.at, 3);
  assert.equal(records[0], initial);
  assert.ok(!updates.some(item => item?.seq === initial.items?.[0].seq));
  view.hooks.onEvent({ type: 'compaction_start', reason: 'manual' });
  view.state.bash.push({ id: 'bash', command: 'pwd', excludeFromContext: false, started: 4, phase: 'completed', ended: 5, result: { output: { text: dir, cut: 0 }, exit: 0, cancelled: false, truncated: false } });
  entries.push({ type: 'message', id: 'bash', parentId: 'compact', timestamp: new Date(5).toISOString(), message: { role: 'bashExecution', command: 'pwd', output: dir, exitCode: 0, cancelled: false, truncated: false, timestamp: 5 } });
  view.hooks.onEvent({ type: 'compaction_end', reason: 'manual', result: undefined, aborted: true, willRetry: false });
  assert.deepEqual(view.state.bash, []);
  assert.equal(records.filter(record => record.type === 'reset').length, 2);
});

test('a completed command reset arrives before the state that removes its live card', t => {
  const dir=mkdtempSync('/tmp/koa-view-'), entries: SessionEntry[]=[];
  const session: AgentSession=Object.assign(Object.create(null),{sessionId:'session',sessionName:'test',getSessionStats:()=>({totalMessages:entries.length}),getAvailableThinkingLevels:()=>[],sessionManager:{getEntries:()=>entries,getBranch:()=>entries,getLeafId:()=>entries.at(-1)?.id??null}});
  const runtime: AgentSessionRuntime=Object.assign(Object.create(null),{cwd:dir});
  const view=createView({sessionEntryToContextMessages,dir,metrics:false,attached:attachments(dir),name:'test',cwd:dir,home:dir,agent:()=>({session,runtime}),compose:own=>({...own, jobs: [], topics: [], merged: [], agents:[],pathEditor:false,view:{id:'root',path:[],type:'root',selection:{type:'all'}}}),status(){},title(){},closed:()=>false,cancelEditor(){},shutdown(){},agentsChanged(){},changed(){}});
  t.after(()=>view.close());view.refresh();
  const req=new IncomingMessage(new Socket());req.method='GET';req.url='/events';
  const res=new ServerResponse(req),records:{type:string;items?:{kind:string}[];bash?:unknown[]}[]=[];
  res.write=chunk=>{records.push(JSON.parse(String(chunk).slice(6)));return true};
  view.feed.handle(req,res,{type:'selected'});records.length=0;
  view.state.bash.push({id:'command',command:'pwd',excludeFromContext:false,started:4,phase:'completed',ended:5,result:{output:{text:dir,cut:0},exit:0,cancelled:false,truncated:false}});
  entries.push({type:'message',id:'command',parentId:null,timestamp:new Date(5).toISOString(),message:{role:'bashExecution',command:'pwd',output:dir,exitCode:0,cancelled:false,truncated:false,timestamp:5}});
  view.rebuild();
  assert.deepEqual(records.map(record=>record.type),['reset','state']);
  assert.equal(records[0].items?.some(item=>item.kind==='bash'),true);
  assert.deepEqual(records[1].bash,[]);
  view.hooks.onEvent({type:'agent_start'});
  view.state.bash.push({id:'A',command:'pwd',excludeFromContext:false,started:6,phase:'completed',ended:7,result:{output:{text:dir,cut:0},exit:0,cancelled:false,truncated:false}},{id:'B',command:'make',excludeFromContext:false,started:8,phase:'running',output:{text:'running',cut:0}});
  entries.push({type:'message',id:'A',parentId:'command',timestamp:new Date(7).toISOString(),message:{role:'bashExecution',command:'pwd',output:dir,exitCode:0,cancelled:false,truncated:false,timestamp:7}});
  records.length=0;view.hooks.onEvent({type:'agent_settled',aborted:false});
  const reset=records.findIndex(record=>record.type==='reset');
  assert.ok(reset>=0,'settling publishes a completed execution while another command runs');
  assert.equal(records[reset].items?.filter(item=>item.kind==='bash').length,2);
  assert.deepEqual(view.state.bash.map(card=>card.id),['B']);
  assert.deepEqual(records.slice(reset).map(record=>record.type),['reset','state']);
});

test('root status keeps the latest visible message through work, errors and resume', t => {
  const dir = mkdtempSync('/tmp/koa-view-');
  const entries: SessionEntry[] = [];
  const session: AgentSession = Object.assign(Object.create(null), {
    getSessionStats: () => ({ totalMessages: entries.length }), getAvailableThinkingLevels: () => [],
    sessionManager: { getEntries: () => entries, getBranch: () => entries, getLeafId: () => entries.at(-1)?.id ?? null },
  });
  const runtime: AgentSessionRuntime = Object.assign(Object.create(null), { cwd: dir });
  const statuses: [string, string][] = [];
  const view = createView({ sessionEntryToContextMessages,
    dir, metrics: false, attached: attachments(dir), name: 'test', cwd: dir, home: dir,
    agent: () => ({ session, runtime }),
    compose: own => ({ ...own, jobs: [], topics: [], merged: [], agents: [], pathEditor: false, view: { id: 'root', path: [], type: 'root' as const, selection: { type: 'all' as const } } }),
    status: (value, message) => { statuses.push([value, message]); },
    title() {}, closed: () => false, cancelEditor() {}, shutdown() {}, agentsChanged() {}, changed() {},
  });
  t.after(() => view.close());
  const user = (content: string) => {
    const message = { role: 'user' as const, content, timestamp: entries.length };
    entries.push({ type: 'message', id: String(entries.length), parentId: entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(), message });
    view.hooks.onEvent({ type: 'message_end', message });
  };
  user('\n## **User** request\nDetails');
  view.hooks.onEvent({ type: 'agent_start' });
  assert.deepEqual(statuses.at(-1), ['working', 'User request']);
  view.hooks.onEvent({ type: 'compaction_start', reason: 'manual' });
  assert.deepEqual(statuses.at(-1), ['working', 'User request']);
  view.finishCompaction({ type: 'done' });
  for (const [stopReason, errorMessage, expected] of [
    ['toolUse', undefined, ['done', 'User request']],
    ['stop', undefined, ['done', 'Ready with code']],
    ['error', '\n **Provider** `failed`\nDetails', ['error', 'Ready with code']],
  ] as const) {
    view.hooks.onEvent({ type: 'agent_start' });
    view.hooks.onEvent({ type: 'message_end', message: { role: 'assistant', content: stopReason === 'stop' ? [{ type: 'text', text: '\n \n## **Ready** with `code`\nMore' }] : [{ type: 'toolCall', id: 'call', name: 'read', arguments: {} }], stopReason, errorMessage, api: 'anthropic-messages', provider: 'test', model: 'test', timestamp: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } });
    view.hooks.onEvent({ type: 'agent_settled', aborted: false });
    assert.deepEqual(statuses.at(-1), expected);
  }
  view.hooks.onEvent({ type: 'agent_start' });
  assert.deepEqual(statuses.at(-1), ['working', 'Ready with code']);
  view.hooks.onEvent({ type: 'compaction_start', reason: 'manual' });
  view.finishCompaction({ type: 'failed', message: '**Compaction** `failed`\nDetails' });
  assert.deepEqual(statuses.at(-1), ['error', 'Ready with code']);
  user('Next **request**\nMore');
  assert.deepEqual(statuses.at(-1), ['error', 'Next request']);
  user('/command arguments');
  assert.deepEqual(statuses.at(-1), ['error', 'Next request']);
  for (const text of ['/tmp/report.txt', ' \n/tmp/report.txt']) {
    const message = { role: 'user' as const, content: text, timestamp: 0 };
    view.prompts.started(view.prompts.add(text, [{ id: 'file', name: 'report.txt', size: 1, path: '/tmp/report.txt', kind: 'file' }]));
    view.hooks.onEvent({ type: 'message_start', message });
    view.hooks.onEvent({ type: 'message_end', message });
    assert.deepEqual(statuses.at(-1), ['error', 'Next request']);
  }
  view.resetSession();
  view.refresh();
  assert.deepEqual(statuses.at(-1), ['idle', 'Next request']);
  entries.splice(0, entries.length, { type: 'message', id: 'other', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Other **branch**\nDetails', timestamp: 0 } });
  view.hooks.treeNavigated(undefined);
  assert.deepEqual(statuses.at(-1), ['idle', 'Other branch']);
});
