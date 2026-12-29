import assert from "node:assert/strict";
import { followMonitor, type FollowSample } from './testdata/follow-monitor.ts';
import { readFileSync } from "node:fs";
import { marked } from './page/session-match.ts';
import { listKey } from '../webview/ui/list-key.ts';
import { readFile } from "node:fs/promises";
import { sessionOf, type Session, type JobCursor, type RowCursor, type WireItem } from './koa-records.ts';
import { test } from "node:test";
import { scheduler } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { calls } from './koa-calls.ts';
import { attachment, image, stepFile, pathPreview, jobLog } from './koa-files.ts';
import { bytesUrl } from './koa-program-fixture.ts';
import type { Attachment, Drafts } from './koa-records.ts';
import { clearDraft, editDrafts } from './koa-drafts.ts';
import { RpcError, TransportError } from '../webview/app/client.ts';

const rpcFailure = ({ error, message, data }: { error?: string; message?: string; data?: unknown }) => new RpcError(message ?? error ?? 'Request failed', data);
import { createRequire, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { FOLD, markdown, markdownPlain } from "./page/markdown.ts";
import { markdownLine } from "./markdown-line.ts";
import { bashCommand, joinTexts, slashCommand, storedText } from "./prompt.ts";
import { answer, current } from "./page/answers.ts";
import { feedbackFixture, settle, shellReply } from "./testdata/completion-fixture.ts";
import { displayPath, pathToken } from './path-token.ts';
import { keys, setKey } from './seq-index.ts';
import { promptHistory } from './page/history.ts';
import { webcrypto } from 'node:crypto';
import { ATTACHMENT_LIMITS, pathArg, toolArgs, through, type FullItem } from "./koa-records.ts";
import { stepsForItem } from './steps.ts';
import { jobEndText, sameRootSelection, newTopicId, parseTopicId, parseRootSelection, relationWords, type TopicId, topicTitle, unreadLabel } from "./records.ts";
import type { PromptMode } from "./koa-records.ts";
import { singleTopicTypedFixture, fixtureTopic } from './testdata/single-topic.ts';
import { fakeApp } from './testdata/app-bridge.ts';
import { createTopicHost } from './testdata/topic-host.ts';
import { createNotices, type NoticesActions, type NoticesModel } from './page/notice-state.ts';
type Notices = ReturnType<typeof createNotices>;
import type { NoticesRecord } from './koa-records.ts';
import type { TestContext } from 'node:test';
import { createRowHarness, itemAnswer, itemRequest, type FixtureRecord } from './testdata/row-harness.ts';
type PageRecord = FixtureRecord;
import { applyPage, applyRows, beginPage, cancelPage, createRowModel, threadRows, workOf } from './row-client.ts';
import { decoration, keyForSend, liveKey, refKey, replyKey, rowScopeKey, runFold, runKey, sourceKey, userKey } from './row-wire.ts';
import { postTopic } from './runs.ts';
import { sorted } from './row-store.ts';
import { decodeSeenTimes } from './koa-seen.ts';
import { createTopics, resolveSelection, topicKids } from './page/topics.ts';
import { canArchive, createTopicOrder, dateLabel, localDay } from '../webview/ui/topic-row.ts';
import { dateAttributes } from '../webview/ui/date-label.ts';
import { scenarios, A, B, session } from './testdata/scenarios/topics.ts';
import { trailingRows, trailingDemo } from './testdata/trailing.ts';

test('tail-only work has its own folded row before a plain reply, live and on reload', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords(), trailing: trailingRows('only') });
  evaluate("for(const record of records)apply(record);apply({type:'reset',epoch:'live',more:false,items:trailing.slice(0,2)});showTopic('aaaaaaaa');renderDirty()");
  evaluate(`apply({...state,turn:{since:1000,from:0,topics:[]}});
    apply({type:'item',item:{...trailing[2],final:false,stop:'',ended:undefined,blocks:[{...trailing[2].blocks[0],ended:undefined}]}});renderDirty()`);
  assert.equal(evaluate("workHost.hidden"), false);
  assert.equal(evaluate("window.workShown.steps[0]?.name"), 'output');
  assert.equal(evaluate("rows().some(entry=>entry.querySelector('.transcript-run'))"), false);
  for (const update of ["apply({type:'item',item:{...trailing[2],revision:1}});apply({...state,turn:undefined})", "apply({type:'reset',epoch:'reload',more:false,items:trailing})"]) {
    evaluate(update + ';renderDirty()');
    assert.equal(evaluate("workHost.hidden"), true);
    assert.equal(evaluate("rows().filter(entry=>entry.querySelector('.transcript-run')).length"), 1);
    assert.equal(evaluate("harness.view({type:'topic',topic:A}).rows.find(row=>row.kind==='run').steps.map(step=>step.seq).join()"), '2');
    const run = "rows().find(entry=>entry.querySelector('.transcript-run'))";
    const message = `${run}.nextElementSibling.querySelector('.msg')`;
    assert.equal(evaluate(`${run}.nextElementSibling === rowsOf(1).at(-1) && !!${message}`), true);
    assert.equal(evaluate(`${run}.querySelector('.ko-run-line').getAttribute('aria-expanded')`), 'false');
    assert.equal(evaluate(`!!${message}.querySelector('.ko-run-mark')`), false);
    assert.equal(evaluate(`runMarks.get(openRun(${run}.querySelector('.transcript-run'))).steps.length`), 1);
  }
});
test('the restart post keeps one folded work row on a live page and on reload', async () => {
  const [user, work, post, tail] = trailingRows('tool');
  assert.ok(user.kind === 'user' && work.kind === 'assistant' && post.kind === 'assistant' && tail.kind === 'assistant');
  const tool = tail.blocks[0];
  assert.ok(tool.type === 'tool');
  const call = { ...tool, id: 'post-a', name: 'post_message', post: { type: 'topic' as const, topic: A } };
  const pending = { ...call, args: { text: '{}', cut: 0 }, state: { type: 'pending' as const } };
  const start = { ...work, final: false, blocks: [...work.blocks, pending] };
  const partial = { ...start, revision: 1, blocks: [...work.blocks, { ...pending, args: { text: '{"topic":"aaaaaaaa"}', cut: 0 } }] };
  const full = { ...work, revision: 2, blocks: [...work.blocks, call] };
  const notices: WireItem[] = [4, 5].map(seq => ({ ...tail, seq, at: seq * 1000, stop: 'stop',
    blocks: [{ type: 'output', text: 'Noted that the topic is archived.', started: seq * 1000, ended: seq * 1000 + 500 }] }));
  const state = idleTopicRecords().find(record => record.type === 'state');
  assert.ok(state?.view.type === 'root' && 'topics' in state);
  const general = { ...state, topics: state.topics.map(topic => topic.id === A ? { ...topic, name: 'General' } : { ...topic, archived: true }) };
  const running = { ...general, turn: { since: user.at, from: user.seq, topics: [A] } };
  const stored = { scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] };
  const item = (value: WireItem): FixtureRecord => ({ type: 'item', item: value });
  const args = [item(partial), item(full)], replies = notices.map(item);
  for (const lateArgs of [false, true]) for (const lateNotices of [false, true]) {
    const app = await page(stored, 'raw'), evaluate = app.repl();
    Object.assign(app.context, { general });
    evaluate("apply(general);apply({type:'reset',epoch:'restart',more:false,items:[]});renderDirty()");
    const events = [running, item({ ...user, text: 'had to restart again, please resume' }), item(start),
      ...(lateArgs ? [] : args), item({ ...post, blocks: [{ type: 'text', text: "I'm back. The restart interrupted two units." }] }), item(tail),
      ...(lateNotices ? [] : replies), general, ...(lateArgs ? args : []), ...(lateNotices ? replies : [])];
    for (const [index, event] of events.entries()) {
      Object.assign(app.context, { event });
      evaluate('apply(event);renderDirty()');
      assert.equal(evaluate('activeTopic()'), A);
      assert.equal(evaluate('transcript.scroll.mode.kind'), 'following');
      await assertReloadedRows(stored, evaluate, `late args: ${lateArgs}, late notices: ${lateNotices}, event: ${index} (${event.type})`);
    }
    assert.deepEqual(renderedTranscript(evaluate), [['u0', null], ['r1', 'Worked for 5s'], ['t2.0', null]]);
  }
});
test('empty trailing output has no work row', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords(), trailing: trailingRows('only').map(item => item.seq === 2 && item.kind === 'assistant' ? { ...item, blocks: [{ type: 'output', text: '' }] } : item) });
  evaluate("for(const record of records)apply(record);apply({type:'reset',epoch:'empty-trailing',more:false,items:trailing});showTopic('aaaaaaaa');renderDirty()");
  assert.equal(evaluate("rows().some(entry=>entry.querySelector('.transcript-run'))"), false);
});
test('demo-shaped trailing rows leave one visible work row per working turn', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords(), trailing: trailingDemo });
  evaluate("for(const record of records)apply(record);apply({type:'reset',epoch:'trailing',more:false,items:trailing});showTopic('aaaaaaaa');renderDirty()");
  assert.equal(evaluate("rows().filter(entry=>entry.querySelector('.transcript-run')).length"), 7);
});
test('a running trailing row joins above the post at completion, and a trailing error is never hidden', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords(), trailing: trailingRows('running'), trailingFailure: trailingRows('error') });
  evaluate("for(const record of records)apply(record);apply({type:'reset',epoch:'trailing',more:false,items:trailing});showTopic('aaaaaaaa');renderDirty()");
  assert.equal(evaluate("!!rowOf(3).querySelector('.transcript-run')"), true);
  evaluate("apply({type:'item',item:{...harness.store.items.get(3),revision:1,final:true,stop:'stop',ended:5000,blocks:[{...harness.store.items.get(3).blocks[0],ended:5000}]}});renderDirty()");
  assert.equal(evaluate("rows().filter(entry=>entry.querySelector('.transcript-run')).length"), 1);
  assert.equal(evaluate("harness.view({type:'topic',topic:A}).rows.find(row=>row.kind==='run'&&row.seq===1).steps.map(step=>harness.store.items.get(step.seq).blocks[step.index].type).at(-1)"), 'output');
  assert.equal(evaluate("runMarks.get(openRun(runAt(1))).steps.at(-1).child.querySelector('.ko-run-name')?.textContent"), 'output');
  evaluate("apply({type:'reset',epoch:'failure',more:false,items:trailingFailure});renderDirty()");
  assert.equal(evaluate("!!rowOf(1).querySelector('.ko-run-error')"), true);
});
test('review C1 delayed sends clear another editor displaying the same revision', async () => {
  for(const origin of ['inline','bottom']){
    const app=await page(undefined,'raw'),evaluate=app.repl();Object.assign(app.context,{records:idleTopicRecords()});
    let release:((value:object)=>void)|undefined;
    app.context.rpc=async()=>new Promise(resolve=>{release=resolve});
    evaluate("for(const record of records)apply(record);renderDirty()");
    if(origin==='inline')evaluate("focusReply(A);activeBinding().editor.setText('sent');globalThis.version=activeBinding().draft.revision;globalThis.allowed=canSend(activeBinding());globalThis.sentRequest=send(activeBinding());focusReply(A)");
    else evaluate("showTopic('aaaaaaaa');editor.setText('sent');globalThis.version=activeBinding().draft.revision;globalThis.allowed=canSend(activeBinding());globalThis.sentRequest=send(activeBinding());showTopic('bbbbbbbb');showTopic('aaaaaaaa')");
    assert.equal(evaluate('allowed'),true,origin+' allowed');
    assert.equal(evaluate("draftRecord(draftKey({type:'topic',topic:'aaaaaaaa'})).revision"),evaluate('version'),origin+' revision');
    assert.ok(release);release({disposition:'started'});await evaluate('globalThis.sentRequest');
    assert.equal(evaluate('activeBinding().editor.text()'),'',origin);
    evaluate('bottomEditor.focus()');assert.equal(evaluate("draftText(draftKey({type:'topic',topic:'aaaaaaaa'}))"),'');
  }
});
test('an editor replaces only its draft through a merge or drop', async () => {
  for (const [editedTopic, merge, expected] of [[A, true, 'B draft\n\nReturned'], [B, true, 'Returned\n\nA draft'], [A, false, 'All draft\n\nReturned']] as const) {
    const app = await page(undefined, 'raw'), evaluate = app.repl();
    Object.assign(app.context, { records: idleTopicRecords(), editedTopic, merge });
    let opener: string | undefined;
    app.context.rpc = async (path?: string, init?: { body: string }) => {
      if (path === '/editorOpen') opener = JSON.parse(init?.body ?? '').opener;
      return { pane: 'editor' };
    };
    evaluate(`for (const record of records) apply(record);editor.setText('All draft');
      showTopic('aaaaaaaa');editor.setText('A draft');showTopic('bbbbbbbb');editor.setText('B draft');showTopic(editedTopic)`);
    await evaluate('openEditor()'); assert.ok(opener);
    Object.assign(app.context, { opener });
    evaluate(`apply({...state,topics:state.topics.filter(topic=>topic.id!=='aaaaaaaa'),merged:merge?[['aaaaaaaa','bbbbbbbb']]:[],editor:{id:'returned',text:'Returned',opener}})`);
    assert.equal(evaluate(`draftText(draftKey(merge?{type:'topic',topic:'bbbbbbbb'}:{type:'new'}))`), expected);
    assert.equal(evaluate("drafts.has(draftKey({type:'topic',topic:'aaaaaaaa'}))"), false);
  }
});
test('a chat mark owns keys until the composer or another topic takes focus', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl(), requests: string[] = [];
  Object.assign(app.context, { records: idleTopicRecords(), rpc: async (path: string) => { requests.push(path); return path === '/queueClear' ? { steering: [], followUp: [] } : {}; } });
  evaluate("for(const record of records)apply(record);showTopic(A);apply({...state,turn:{since:1700000011000,from:1,topics:[]}});renderDirty();bottomEditor.focus()");
  const key = (key: string, ctrlKey = false) => {
    let prevented = false;
    app.listeners.get('keydown')?.({ key, ctrlKey, target: app.context.document.activeElement, preventDefault() { prevented = true; } });
    evaluate('renderDirty()');
    return prevented;
  };
  const enter = () => { assert.equal(app.handlers()?.leave?.(), true); key('ArrowUp'); };
  const beforeCopy = () => {
    let cancelled = false;
    app.listeners.get('beforecopy')?.({ preventDefault() { cancelled = true; } });
    return cancelled;
  };
  assert.equal(beforeCopy(), false);
  enter();
  assert.equal(beforeCopy(), true);
  assert.equal(evaluate('document.activeElement===element("items")'), true);
  const shown = () => evaluate("rows().some(row=>row.classList.contains('ko-transcript-marked')&&row.id===element('items').getAttribute('aria-activedescendant'))");
  assert.equal(shown(), true);
  let focused = false; app.context.document.hasFocus = () => focused;
  app.context.document.activeElement = undefined; app.windowListeners.get('blur')?.();
  assert.equal(shown(), false);
  assert.equal(evaluate("element('items').getAttribute('tabindex')"), '-1');
  focused = true; app.windowListeners.get('focus')?.(); evaluate('renderDirty()');
  assert.equal(evaluate('document.activeElement===element("items")'), true);
  assert.equal(shown(), true);
  assert.equal(key('x'), true); assert.equal(key('Enter'), true);
  assert.equal(app.text(), ''); assert.deepEqual(requests.filter(path => ['/history', '/prompt', '/abort'].includes(path)), []);
  key('Escape'); assert.equal(evaluate('bottomEditor.hasFocus()'), true); assert.equal(requests.includes('/abort'), false);
  enter(); key('c', true); await settle();
  assert.equal(requests.filter(path => path === '/abort').length, 1);
  key('Home');
  evaluate("renderDirty(); markedRow().append(node('p','Marked message')); window.__koQuoteSelection()");
  assert.equal(app.text(), '> Marked message\n\n'); assert.equal(evaluate('bottomEditor.hasFocus()'), true);
  assert.equal(app.handlers()?.leave?.(), true);
  assert.equal(evaluate("document.activeElement===fieldHost&&fieldHost.getAttribute('aria-label')==='Message koa, Return edits'"), true);
  key('Enter'); assert.equal(evaluate('bottomEditor.hasFocus()'), true);
  assert.equal(app.text(), '> Marked message\n\n');
  enter(); key('Tab', true); assert.notEqual(evaluate('activeTopic()'), A); assert.equal(evaluate('bottomEditor.hasFocus()'), true);
  assert.equal(evaluate("element('items').getAttribute('aria-activedescendant')"), null);
  evaluate('showTopic(A);renderDirty();bottomEditor.focus()'); enter();
  assert.equal(evaluate("element('items').getAttribute('tabindex')"), '-1');
  const pointer = () => app.elements.get('scroll')?.handlers.get('pointerdown')?.({});
  pointer();
  assert.equal(evaluate("element('items').getAttribute('tabindex')"), null);
  assert.equal(evaluate("element('items').getAttribute('aria-activedescendant')"), null);
  assert.equal(evaluate("rows().some(row=>row.classList.contains('ko-transcript-marked'))"), false);
  evaluate('document.body.focus();bottomEditor.setText(\'\')'); pointer();
  assert.equal(evaluate('document.activeElement===document.body'), true);
  assert.equal(key('x'), true); assert.equal(app.text(), 'x');
  evaluate("bottomEditor.setText('x');document.body.focus()");
  app.listeners.get('paste')?.({ clipboardData: { files: [], getData: () => ' pasted' }, preventDefault() {} });
  assert.equal(app.text(), 'x pasted');
});

test('review C3 selection actions retain destination composer focus', async () => {
  const app=await page(undefined,'raw'),evaluate=app.repl();Object.assign(app.context,{records:idleTopicRecords()});evaluate('for(const record of records)apply(record);renderDirty();focusReply(A)');
  const tab=()=>app.listeners.get('keydown')?.({key:'Tab',ctrlKey:true,target:app.context.document.activeElement,preventDefault(){}});
  tab();assert.equal(evaluate('bottomEditor.hasFocus()'),true);const first=evaluate('activeTopic()');tab();assert.notEqual(evaluate('activeTopic()'),first);
  evaluate("showTopic('all');renderDirty();element('messages').focus();transcript.rowEl('title:aaaaaaaa').querySelector('.ko-thread-name').parentElement.onclick()");assert.equal(evaluate('bottomEditor.hasFocus()'),true);
  evaluate("showTopic('all');renderDirty();focusReply(A);window.topicsShown.onShow('bbbbbbbb')");assert.equal(evaluate('bottomEditor.hasFocus()'),true);
});
test('review C4 assistant visibility excludes the reply decoration', async () => {
  const app=await page(undefined,'raw'),evaluate=app.repl();Object.assign(app.context,{records:idleTopicRecords()});
  evaluate("for(const record of records)apply(record);apply({type:'item',item:{...harness.store.items.get(1),seq:8,revision:0,topic:'aaaaaaaa',post:{call:'alpha'}}});renderDirty()");
  assert.equal(evaluate("JSON.stringify(harness.view({type:'topic',topic:A}).messages.get(8))"),'["t8.0"]');
  assert.equal(evaluate("transcript.view.rows.filter(row=>row.kind==='text'&&row.key.startsWith('t8.')).map(row=>row.key).join()"), 't8.0');
  assert.equal(evaluate("transcript.view.rows[transcript.view.index.get('reply:aaaaaaaa')].kind"),'reply');
});
test('review P1 archived selections restore and remain selectable and sendable', async () => {
  const app=await page({scroll:{positions:[]},topics:[[session,{type:'topic',topic:A}]]},'raw'),evaluate=app.repl();Object.assign(app.context,{records:idleTopicRecords()});
  evaluate("for(const record of records)apply(record);apply({...state,topics:state.topics.map(topic=>topic.id==='aaaaaaaa'?{...topic,archived:true}:topic)})");assert.equal(evaluate('activeTopic()'),A);
  evaluate("showTopic('all');showTopic('aaaaaaaa');editor.setText('Archived prompt')");assert.equal(evaluate('activeTopic()'),A);assert.equal(evaluate("canSend(activeBinding())"),true);
  const model=createTopics({changed(){}});model.state('s',[{id:A,archived:true,colour:0,at:1}],[]);model.show({type:'topic',topic:A});assert.deepEqual(model.shown(),{type:'topic',topic:A});
});
test('review E1 text-only streaming preserves projection and unrelated extent caches', async () => {
  const app=await page(undefined,'raw'),evaluate=app.repl();Object.assign(app.context,{records:idleTopicRecords()});
  evaluate("for(const record of records)apply(record);showTopic('aaaaaaaa');renderDirty();globalThis.savedView=transcript.view;globalThis.savedShape=harness.store.shape;harness.store.changed.clear();globalThis.savedHeight=transcript.heights.get('u0');accept({...harness.store.items.get(1),revision:2,blocks:[{type:'text',text:'Streaming Alpha text'}]})");
  assert.equal(evaluate('harness.store.shape===savedShape'),true);
  assert.equal(evaluate('harness.store.changed.has(3)'),false);
  evaluate('renderDirty()');
  assert.equal(evaluate('transcript.view===savedView'),true);
  assert.equal(evaluate("transcript.heights.get('u0')===savedHeight"),true);
  assert.equal(evaluate("transcript.view.rows.find(row=>row.key==='t1.0').text"),'Streaming Alpha text');
});
test('ordinary sends from All topics mint distinct topics', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl(), requests: { topic: string }[] = [];
  Object.assign(app.context, { records: idleTopicRecords() });
  app.context.rpc = async (path?: string, init?: { body?: string }) => {
    if (path === '/prompt') requests.push(JSON.parse(init?.body ?? '{}'));
    return { disposition: 'started' };
  };
  evaluate("for(const record of records)apply(record);renderDirty();editor.setText('First')");
  await evaluate('send(activeBinding())'); evaluate("renderDirty();showTopic('all');editor.setText('Second')"); await evaluate('send(activeBinding())');
  assert.equal(requests.length, 2);
  assert.ok(requests[0].topic);
  assert.notEqual(requests[0].topic, requests[1].topic);
  assert.equal(evaluate('activeTopic()'), requests[1].topic);
});
test('a new ! command selects its topic only after the send answer and first row', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  let release: ((response: object) => void) | undefined, topic = '', sendId = '';
  app.context.rpc = async (path?: string, init?: { body?: string }) => {
    assert.equal(path, '/prompt'); ({ topic, sendId } = JSON.parse(init?.body ?? '{}'));
    return new Promise(resolve => { release = resolve; });
  };
  evaluate("for(const record of records)apply(record);renderDirty();editor.setText('! pwd')");
  const sent = evaluate('send(activeBinding())');
  Object.assign(app.context, { mintedTopic: topic, mintedSendId: sendId });
  evaluate(`apply({...state,topics:[...state.topics,{id:mintedTopic,colour:2,archived:false,at:9}]});
    apply({type:'item',item:{seq:9,revision:0,at:9,final:true,kind:'bash',topic:mintedTopic,sendId:mintedSendId,
      command:'pwd',excludeFromContext:false,result:{output:{text:'/tmp',cut:0},cancelled:false,truncated:false}}});renderDirty()`);
  assert.equal(evaluate('topics.shown().type'), 'all');
  assert.equal(evaluate("transcript.rowEl('s'+mintedSendId)"), undefined);
  assert.equal(evaluate('bottomEditor.text()'), '! pwd');
  assert.ok(release); release({ disposition: 'handled', row: true, action: { type: 'none' } }); await sent;
  evaluate('renderDirty()');
  assert.equal(evaluate('activeTopic()'), topic);
  assert.equal(evaluate('transcript.scroll.mode.anchor?.seq'), 9);
  assert.equal(evaluate('bottomEditor.hasFocus()'), true);
  assert.equal(evaluate("draftText(draftKey({type:'new'}))"), '');
});
for (const mode of ['prompt', 'follow_up']) test('a new topic keeps its local waiting row when reported (' + mode + ')', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl(), text = 'Queued new question';
  Object.assign(app.context, { records: idleTopicRecords(), text, mode });
  let topic = '', id = '';
  app.context.rpc = async (path?: string, init?: { body?: string }) => {
    assert.equal(path, '/prompt');
    const body = JSON.parse(init?.body ?? '{}'); ({ topic, sendId: id } = body);
    assert.equal(body.mode, mode);
    return { disposition: 'queued' };
  };
  evaluate("for(const record of records)apply(record);apply({...state,turn:{since:1,from:6,topics:[]}});renderDirty();editor.setText(text)");
  await evaluate('send(activeBinding(),mode)');
  const prompt = { id, topic, text, attachments: [] };
  const queue = { steering: mode === 'prompt' ? [prompt] : [], followUp: mode === 'prompt' ? [] : [prompt] };
  Object.assign(app.context, { mintedTopic: topic, mintedSendId: id, queue });
  evaluate("renderDirty();window.localRow=transcript.rowEl('s'+mintedSendId)");
  assert.equal(evaluate('activeTopic()'), topic);
  assert.equal(evaluate("element('transcript').dataset.topicColour"), 'new');
  assert.equal(evaluate('window.localRow?.classList.contains("waiting")'), true);
  assert.equal(evaluate('bottomEditor.text()'), '');
  assert.equal(evaluate('window.topicsShown.rows[0]?.id'), topic, 'the unlisted topic is first in the widget');
  assert.equal(evaluate('window.topicsShown.rows[0]?.type'), 'provisional');
  const order = evaluate('JSON.stringify(window.topicsShown.rows.map(row => row.id))');
  evaluate("apply({...state,topics:[...state.topics,{id:mintedTopic,colour:2,archived:false,at:Date.now()}],queue});renderDirty()");
  assert.equal(evaluate('JSON.stringify(window.topicsShown.rows.map(row => row.id))'), order);
  assert.equal(evaluate('window.topicsShown.rows[0]?.colour'), 2);
  assert.equal(evaluate("element('transcript').dataset.topicColour"), '2');
  assert.equal(evaluate("transcript.rowEl('s'+mintedSendId)===window.localRow"), true);
  assert.equal(evaluate("transcript.view.rows.find(row=>row.kind==='waiting').mode"), mode === 'prompt' ? 'steer' : 'follow-up');
  app.context.rpc = async (path?: string, init?: { body?: string }) => {
    assert.equal(path, '/queueClear'); assert.equal(JSON.parse(init?.body ?? '{}').topic, topic);
    evaluate("apply({...state,topics:state.topics.filter(row=>row.id!==mintedTopic),queue:{steering:[],followUp:[]}});renderDirty()");
    return queue;
  };
  await evaluate('takeBack()'); evaluate('renderDirty()');
  assert.equal(evaluate('topics.shown().type'), 'all');
  assert.equal(evaluate("transcript.rowEl('s'+mintedSendId)"), undefined);
  assert.equal(evaluate('bottomEditor.text()'), text);
});
test('a minted topic draft follows an alias in its first state', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for (const record of records) apply(record);renderDirty();
    callApi=async()=>({disposition:'started'});bottomEditor.setText('new prompt')`);
  await evaluate('send(activeBinding())');
  evaluate(`renderDirty();const minted=activeTopic(), target=state.topics[0].id;
    bottomEditor.setText('draft for the merged topic');
    apply({...state,merged:[[minted,target]]});renderDirty()`);
  assert.equal(evaluate('activeTopic()===state.topics[0].id'), true);
  assert.equal(evaluate('bottomEditor.text()'), 'draft for the merged topic');
});
test('the first feed row does not switch back to a new topic after a manual selection', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl(), text = 'New question';
  Object.assign(app.context, { records: idleTopicRecords(), text });
  let release: (() => void) | undefined, topic = '', id = '';
  app.context.rpc = async (path?: string, init?: { body?: string }) => {
    assert.equal(path, '/prompt'); ({ topic, sendId: id } = JSON.parse(init?.body ?? '{}'));
    await new Promise<void>(resolve => { release = resolve; });
    return { disposition: 'started' };
  };
  evaluate("for(const record of records)apply(record);renderDirty();editor.setText(text)");
  const send = evaluate('send(activeBinding())');
  Object.assign(app.context, { mintedTopic: topic, mintedSendId: id });
  evaluate("renderDirty();showTopic('bbbbbbbb');renderDirty()");
  evaluate(`apply({...state,topics:[...state.topics,{id:mintedTopic,colour:2,archived:false,at:9}]});
    apply({type:'item',item:{seq:9,revision:0,at:9,final:true,kind:'user',text,sendId:mintedSendId,topic:mintedTopic,images:[],attachments:[]}});renderDirty()`);
  assert.ok(release); release(); await send;
  assert.equal(evaluate('activeTopic()'), B);
  evaluate('showTopic(mintedTopic);renderDirty()');
  assert.equal(evaluate("transcript.rowEl('s'+mintedSendId)?.dataset.seq"), '9');
});

test('a refused new topic keeps the newer draft and restores the sent text and attachment', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  const file = { id: 'sent-file', name: 'note.txt', path: '/tmp/note.txt', kind: 'file', size: 2 };
  Object.assign(app.context, { records: idleTopicRecords(), file });
  let release: (() => void) | undefined, topic = '', id = '';
  app.context.rpc = async (path?: string, init?: { body?: string }) => {
    assert.equal(path, '/prompt'); const prompt = JSON.parse(init?.body ?? '{}');
    ({ topic, sendId: id } = prompt); assert.deepEqual(prompt.attachments, [file.id]);
    await new Promise<void>(resolve => { release = resolve; });
    return rpcFailure({ error: 'Test refusal' });
  };
  evaluate("for(const record of records)apply(record);renderDirty();editor.setText('Send this');draft.restore([file])");
  const sent = evaluate('send(activeBinding())');
  Object.assign(app.context, { id, mintedTopic: topic });
  evaluate('renderDirty()');
  assert.equal(evaluate('activeTopic()'), topic);
  assert.equal(evaluate('editor.text()'), '');
  assert.equal(evaluate('draft.count'), 0);
  assert.equal(evaluate("transcript.rowEl('s'+id).querySelector('.paths')?.querySelectorAll('div>code')[0]?.textContent"), file.path);
  assert.match(String(await evaluate('finder.text()')), /Send this/);
  evaluate("editor.setText('Keep this first')");
  assert.ok(release); release(); await sent;
  evaluate('renderDirty()');
  assert.equal(evaluate('activeTopic()'), topic);
  assert.equal(evaluate('editor.text()'), 'Keep this first\n\nSend this');
  assert.equal(evaluate('draft.files[0]?.id'), file.id);
  assert.equal(evaluate("transcript.rowEl('s'+id)"), undefined);
  assert.match(String(evaluate('window.dockShown.alert')), /Test refusal/);
  evaluate("showTopic('all');renderDirty()");
  assert.equal(evaluate('topics.resolveTopic(state.sessionId,mintedTopic)'), undefined);
  assert.equal(evaluate('editor.text()'), 'Keep this first\n\nSend this');
  assert.equal(evaluate('draft.files[0]?.id'), file.id);
});
for (const working of [false, true]) test(`an unknown slash prompt from all topics retries once (${working ? 'working' : 'idle'})`, async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords(), working });
  const bodies: { text: string; topic?: string; sendId?: string }[] = [];
  app.context.rpc = async (path?: string, init?: { body?: string }) => {
    assert.equal(path, '/prompt');
    const body = JSON.parse(init?.body ?? '{}');
    bodies.push(body);
    if (!body.topic) return rpcFailure({ message: 'A topic is required', data: { kind: 'topic_required' } });
    return { disposition: working ? 'queued' : 'started' };
  };
  evaluate("for(const record of records)apply(record);if(working)state={...state,turn:{since:1,from:3,topics:[]}};editor.setText('/x')");
  await evaluate('send(activeBinding())');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].topic, undefined);
  assert.equal(bodies[1].text, '/x');
  assert.ok(bodies[1].topic);
  assert.match(bodies[0].sendId ?? '', /^[\da-f-]{36}$/);
  assert.equal(bodies[1].sendId, bodies[0].sendId);
  if (working) {
    assert.match(bodies[1].sendId ?? '', /^[\da-f-]{36}$/);
    evaluate('renderDirty()');
    assert.equal(evaluate(`transcript.mounted.has('s'+${JSON.stringify(bodies[1].sendId)})`), false);
  }
});
test('a new topic send skips listed, archived and merged topic IDs', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  const alias = 'deadbeef', fresh = '1234abcd', ids = [A, B, alias, fresh];
  Object.assign(app.context, { records: idleTopicRecords(), alias, newTopicId: () => {
    const id = ids.shift(); assert.ok(id); return id;
  } });
  let sent: string | undefined;
  app.context.rpc = async (path?: string, init?: { body?: string }) => {
    assert.equal(path, '/prompt');
    sent = JSON.parse(init?.body ?? '{}').topic;
    return { disposition: 'started' };
  };
  evaluate(`for (const record of records) apply(record);
    apply({...state, topics: state.topics.map(row => ({...row, archived: row.id === '${B}'})), merged: [[alias, '${A}']]});
    renderDirty(); editor.setText('New topic')`);
  await evaluate('send(activeBinding())');
  assert.equal(sent, fresh);
});
test('a built-in from all topics neither mints nor selects a topic', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  let body: { topic?: string } | undefined;
  app.context.rpc = async (_path?: string, init?: { body?: string }) => { body = JSON.parse(init?.body ?? '{}'); return { disposition: 'handled', row: false, action: { type: 'none' } }; };
  evaluate("for(const record of records)apply(record);editor.setText('/help')");
  await evaluate('send(activeBinding())');
  assert.equal(body?.topic, undefined);
  assert.equal(evaluate('topics.shown().type'), 'all');
});
test('Inbox offers show more for every cut preview without reading or switching topics', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate("for(const record of records)apply(record);renderDirty();window.requests=[];callApi=async path=>{window.requests.push(path);return {}}");
  const result = evaluate(`JSON.stringify(['user','read','unread'].map(type => {
    const row = node('div'), body = node('div'), text = node('span');
    const data = {key:'preview:'+type,preview:{topic:'aaaaaaaa',type}};
    const preview = inboxRow({...transcript.ctx, expandPreview:key=>{transcript.expandPreview(key);preview.paint(data,body)}}, row);
    const more = () => row.children.find(child=>child.classList.contains('ko-inbox-more'));
    const lines = type==='unread'?6:3;
    body.getBoundingClientRect = () => ({top:0}); Object.defineProperty(text,'nodeType',{value:3});
    row.append(body); body.append(text); body.scrollHeight = lines * 20;
    preview.paint(data,body); preview.measure()?.();
    const fits = [body.style.height,more()?.textContent ?? null];
    body.scrollHeight += 20;
    text.rects = Array.from({length:lines+1},(_,i)=>({top:20*i,bottom:20*i+14,height:14}));
    preview.measure()?.();
    const cut = [body.style.height,more()?.textContent ?? null];
    let stopped = false;
    more()?.onclick({stopPropagation:()=>{stopped=true}});
    renderDirty();
    return [fits,cut,[body.style.height,more()?.textContent ?? null,stopped]];
  }))`);
  assert.deepEqual(JSON.parse(String(result)), [
    [['', null], ['54px', 'show more'], ['', null, true]],
    [['', null], ['54px', 'show more'], ['', null, true]],
    [['', null], ['114px', 'show more'], ['', null, true]],
  ]);
  assert.equal(evaluate("topics.shown().type"), 'all');
  assert.equal(evaluate("JSON.stringify(window.requests)"), '[]');
});

test('Inbox renders one stable thread per live topic and opens a thread on click', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate('for (const record of records) apply(record); renderDirty()');
  assert.equal(evaluate("transcript.view.rows.filter(row=>row.kind==='title').map(row=>row.topic).sort().join()"), 'aaaaaaaa,bbbbbbbb,cccccccc');
  assert.equal(evaluate("transcript.view.rows.filter(row=>row.kind==='reply').map(row=>row.topic).sort().join()"), 'aaaaaaaa,bbbbbbbb,cccccccc');
  assert.equal(evaluate("element('dock').parentElement === element('transcript')"), true);
  evaluate("window.order=transcript.view.rows.filter(row=>row.kind==='title').map(row=>row.key);apply({...state,topics:state.topics.map(topic=>topic.id==='aaaaaaaa'?{...topic,name:'Renamed Alpha',colour:2,at:Date.now()}:topic)});renderDirty()");
  assert.equal(evaluate("transcript.view.rows.filter(row=>row.kind==='title').map(row=>row.key).join()===['title:aaaaaaaa',...window.order.filter(key=>key!=='title:aaaaaaaa')].join()"), true, 'The newest thread comes first');
  assert.equal(evaluate("transcript.rowEl('title:aaaaaaaa').querySelector('.ko-thread-name').textContent"), 'Renamed Alpha');
  assert.equal(evaluate("replyEl('aaaaaaaa').parentElement.dataset.topicColour"), '2');
  evaluate("transcript.rowEl('title:aaaaaaaa').querySelector('.ko-thread-name').parentElement.onclick();renderDirty()");
  assert.equal(evaluate('activeTopic()'), A);
});

test('a picker opened from a reply field holds the Inbox order until it closes', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate("window.koaFocused=true;for(const record of records)apply(record);apply({...state,levels:['low','high']});renderDirty()");
  const first = () => evaluate("transcript.view.rows.find(row=>row.kind==='title').topic+' '+window.topicsShown.rows[0].id");
  const activity = (topic: string) => { Object.assign(app.context, { moved: topic }); evaluate("apply({...state,topics:state.topics.map(topic=>({...topic,at:topic.id===moved?Date.now():topic.at-1}))});renderDirty()"); };
  activity(A);
  assert.equal(first(), A + ' ' + A);
  for (const opener of ['reply', 'composer']) {
    evaluate(opener === 'reply' ? "activateInput({key:'reply:'+B,topic:B});void picker('thinking');activateInput();renderDirty()" : "void picker('thinking');renderDirty()");
    assert.equal(evaluate('pickerModel?.kind+" "+focusedReply'), 'thinking undefined');
    activity(B);
    assert.equal(first(), opener === 'reply' ? A + ' ' + A : B + ' ' + B);
    evaluate('closePicker();renderDirty();renderDirty()');
    assert.equal(first(), B + ' ' + B);
    activity(A);
    assert.equal(first(), A + ' ' + A);
  }
});

test('Inbox queues a separate waiting row before Reply and keeps the previous message until the next visit', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for (const record of records) apply(record); renderDirty();
    apply({...state,queue:{steering:[{id:'later',text:'Also check the logs',topic:A,attachments:[]}],followUp:[]}});renderDirty()`);
  const keys = () => evaluate("transcript.view.rows.filter(row=>row.preview?.topic===A || row.topic===A).map(row=>row.key).join()");
  assert.equal(keys(), 'title:aaaaaaaa,u6,slater,reply:aaaaaaaa');
  assert.equal(evaluate("transcript.view.rows.find(row=>row.kind==='waiting').prompt.text"), 'Also check the logs');
  evaluate(`apply({type:'item',item:{kind:'user',seq:9,revision:0,at:9,final:true,topic:A,text:'Also check the logs',images:[],attachments:[],sendId:'later'}});renderDirty()`);
  assert.equal(keys(), 'title:aaaaaaaa,u6,reply:aaaaaaaa');
  evaluate("showTopic(B);renderDirty();showTopic('all');renderDirty()");
  assert.equal(keys(), 'title:aaaaaaaa,slater,reply:aaaaaaaa');
});
test('a send while working lands without reading other topics', async () => {
  const text = 'Check the result';
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords(), topic: B, text });
  let minted = '';
  app.context.rpc = async (_path?: string, init?: { body?: string }) => {
    minted = JSON.parse(init?.body ?? '{}').topic;
    return minted ? ({ disposition: 'queued' })
      : rpcFailure({ message: 'A topic is required', data: { kind: 'topic_required' } });
  };
  evaluate(`for(const record of records)apply(record);apply({...state,turn:{since:1,from:0,topics:[]}});renderDirty();
    window.koaFocused=false;apply({type:'item',item:{seq:8,revision:0,at:8,final:true,kind:'assistant',topic,post:{call:'p8'},blocks:[{type:'text',text:'Unread'}],stop:'stop',error:''}});apply({type:'unread',epoch:harness.store.epoch,topics:[{topic,at:0,count:1,first:8,newest:8}]});renderDirty()`);
  assert.equal(evaluate("unreadRow(8)"), true);
  evaluate('window.koaFocused=true;bottomEditor.setText(text)');
  await evaluate('send(activeBinding())');
  assert.match(minted, /^[0-9a-f]{8}$/);
  Object.assign(app.context, { minted });
  evaluate("apply({...state,topics:[...state.topics,{id:minted,colour:2,archived:false,at:9}]});renderDirty();renderDirty()");
  assert.equal(evaluate('activeTopic()'), minted);
  assert.equal(evaluate("transcript.view.rows.find(row=>row.kind==='waiting')?.prompt.text"), text);
  assert.equal(evaluate("transcript.scroll.mode.anchor?.key.startsWith('s')"), true, 'the waiting row lands in its own topic');
  assert.equal(evaluate("unreadRow(8)"), true);
});
test('unit3 focused IME field survives extension and virtualisation of its group', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate("for(const record of records)apply(record);renderDirty();transcript.input({type:'input',direction:'up'});focusReply(A);inline.setText('composing');inline.composing=()=>true;apply({type:'item',item:{kind:'assistant',seq:8,at:8,revision:0,final:true,stop:'stop',error:'',topic:'aaaaaaaa',post:{call:'more'},blocks:[{type:'text',text:'More Alpha'}]}});element('scroll').scrollTop=0;renderDirty()");
  assert.equal(evaluate('replyEl(A).contains(inlineHost)'), true, 'the focused field stays mounted while out of view');
  assert.equal(evaluate('inline.hasFocus() && inline.composing()'), true);
  assert.equal(evaluate('inline.text()'), 'composing');
  assert.equal(evaluate("transcript.view.index.has('t8.0')"), true);
  evaluate("inline.composing=()=>false;renderDirty()");
  assert.equal(evaluate('replyEl(A).contains(inlineHost) && inline.hasFocus()'), true);
  evaluate('bottomEditor.focus();renderDirty()');
  assert.equal(evaluate('replyText(A)'), 'composing');
});
test('a late Inbox reply preserves new source revision and other topic attachments', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  let release: ((response: object) => void) | undefined;
  app.context.rpc = async (path?: string, init?: { body?: string }) => {
    assert.equal(path, '/prompt'); Object.assign(app.context, { sendKey: JSON.parse(init?.body ?? '{}').sendId });
    return new Promise(resolve => { release = resolve; });
  };
  evaluate("for(const record of records)apply(record);renderDirty();focusReply(A);activeBinding().editor.setText('sent Alpha');draft.restore([{id:'a',name:'a.txt',path:'/tmp/a',kind:'file',size:1}]);globalThis.sent=send(activeBinding());activeBinding().editor.setText('new Alpha');draft.restore([{id:'c',name:'c.txt',path:'/tmp/c',kind:'file',size:1}]);showTopic(B);activeBinding().editor.setText('Beta draft');draft.restore([{id:'b',name:'b.txt',path:'/tmp/b',kind:'file',size:1}])");
  evaluate("apply({type:'item',item:{seq:9,revision:0,at:9,final:true,kind:'user',topic:'aaaaaaaa',sendId:sendKey,text:'sent Alpha',images:[],attachments:[]}});renderDirty()");
  assert.equal(evaluate("draftText(draftKey({type:'topic',topic:A}))"), 'new Alpha');
  assert.ok(release); release({disposition:'started'}); await evaluate('sent');
  assert.equal(evaluate('activeBinding().editor.text()'), 'Beta draft');
  assert.equal(evaluate('draft.files.map(file=>file.id).join()'), 'b');
  evaluate('showTopic(A)');
  assert.equal(evaluate('activeBinding().editor.text()'), 'new Alpha');
  assert.equal(evaluate('draft.files.map(file=>file.id).join()'), 'c');
});
test('upload timers start at the head of the queue and reset on progress', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = await page(), evaluate = app.repl();
  evaluate("state={...state,life:{type:'ready'}};refreshComposer()");
  const started: string[] = [], progress = new WeakMap<File, () => void>();
  Object.assign(app.context, { onProgress: (file: File, sent: () => void) => progress.set(file, sent) });
  app.upload.add = (file, signal) => {
    started.push(file.name);
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  const first = new File(['x'], 'first'), waiting = new File(['x'], 'waiting');
  app.listeners.get('drop')?.({ dataTransfer: { files: [first, waiting], items: [] }, preventDefault() {} });
  await Promise.resolve();
  assert.deepEqual(started, ['first']);
  t.mock.timers.tick(25000);
  progress.get(first)?.();
  t.mock.timers.tick(10000);
  await Promise.resolve();
  assert.equal(evaluate('draft.busy'), true);
  evaluate('window.chipsShown.find(chip=>chip.name==="waiting").remove()');
  t.mock.timers.tick(20000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['first']);
  assert.equal(evaluate('draft.busy'), false);
  assert.equal(evaluate('window.chipsShown[0].detail'), 'upload timed out');
});

test('unit3 same-topic field focus preserves a pending attachment upload', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate('for(const record of records)apply(record);renderDirty();focusReply(A)');
  let release: ((response: Attachment) => void) | undefined, uploadSignal: AbortSignal | undefined;
  const deleted: string[] = [];
  app.upload.add = (_file, signal) => { uploadSignal = signal; return new Promise(resolve => { release = resolve; }); };
  app.upload.remove = async id => { deleted.push(id); };
  app.listeners.get('drop')?.({defaultPrevented:false,dataTransfer:{files:[new File(['a'],'a.txt')],items:[]},preventDefault(){}});
  assert.equal(evaluate('draft.busy'),true);
  evaluate('focusReply(A)'); assert.equal(evaluate('draft.busy'),true);
  assert.equal(uploadSignal?.aborted, false);
  assert.ok(release); release({ id: 'upload', name: 'a.txt', path: '/tmp/a', kind: 'file', size: 1 });await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(evaluate('draft.busy'),false);assert.equal(evaluate('draft.files[0].id'),'upload');
  app.listeners.get('drop')?.({dataTransfer:{files:[new File(['b'],'b.txt')],items:[]},preventDefault(){}});
  assert.equal(evaluate('draft.busy'),true);
  evaluate('focusReply(B)');
  assert.equal(uploadSignal?.aborted, true);
  assert.ok(release); release({ id: 'late', name: 'b.txt', path: '/tmp/b', kind: 'file', size: 1 });await new Promise<void>(resolve=>setImmediate(resolve));
  assert.deepEqual(deleted, ['late']);
  assert.equal(evaluate('draft.files.length'), 0);
});
test('all topics routes inline attachments by the paste field and the drop row', async () => {
  const storage = new Map<string, string>();
  const records = idleTopicRecords(), app = await page(undefined, 'raw', true, storage), evaluate = app.repl();
  Object.assign(app.context, { records });
  let submitted: unknown;
  app.upload.add = async file => ({ id: file.name, name: file.name, path: '/tmp/' + file.name, kind: 'file', size: file.size });
  app.context.rpc = async (path?: string, init?: { body?: string }) => {
    assert.equal(path, '/prompt');
    submitted = JSON.parse(init?.body ?? '{}');
    return { disposition: 'started' };
  };
  const files = (name: string) => ({ files: [new File(['x'], name + '.txt')], types: ['Files'], items: [] });
  const transfer = async (kind: 'paste' | 'drop', name: string, target: string) => {
    let prevented = false;
    app.listeners.get(kind)?.({ target: evaluate(target), clipboardData: files(name), dataTransfer: files(name), preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  const names = (host: string) => `(${host}).chipsShown.map(chip=>chip.name).join()`;
  const alpha = "replyEl(A).querySelector('.chips')", beta = "replyEl(B).querySelector('.chips')";
  evaluate('for(const record of records)apply(record);renderDirty();focusReply(A)');
  await transfer('paste', 'alpha', 'inlineHost');
  assert.equal(evaluate(names(alpha)), 'alpha.txt');
  assert.equal(evaluate('attachmentHost.hidden'), true);

  const over = (target: string) => app.listeners.get('dragover')?.({ target: evaluate(target), dataTransfer: files('beta'), preventDefault() {} });
  over("element('dock')");
  assert.equal(evaluate('window.dockShown.drop'), true);
  over('replyEl(B)');
  assert.equal(evaluate('window.dockShown.drop'), false);
  assert.equal(evaluate('window.dockShown.bar'), 'none');
  assert.equal(evaluate('replyEl(A).contains(inlineHost) && inline.hasFocus()'), true);
  assert.equal(evaluate("replyEl(B).classList.contains('ko-reply-drop') && !replyEl(A).classList.contains('ko-reply-drop')"), true);
  over('document.body');
  assert.equal(evaluate("!replyEl(B).classList.contains('ko-reply-drop') && replyEl(A).classList.contains('ko-reply-drop')"), true);
  await transfer('drop', 'beta', 'replyEl(B)');
  assert.equal(evaluate('replyEl(B).contains(inlineHost) && inline.hasFocus()'), true);
  assert.equal(evaluate(names(beta)), 'beta.txt');
  assert.equal(evaluate(names(alpha)), 'alpha.txt');
  assert.equal(evaluate('attachmentHost.hidden'), true);
  evaluate("inline.setText('! pwd')");
  assert.equal(evaluate(`(${beta}).chipNotice`), 'a command takes no attachments');
  evaluate("inline.setText('Reply to Beta')");
  await transfer('drop', 'new', "element('dock')");
  assert.equal(evaluate('!focusedReply && bottomEditor.hasFocus()'), true);
  evaluate('focusReply(A)');
  assert.equal(evaluate(names('attachmentHost')), 'new.txt');
  assert.equal(evaluate(names(beta)), 'beta.txt');

  app.windowListeners.get('pagehide')?.();
  const restored = await page(app.context.history.state, 'raw', true, storage), read = restored.repl();
  Object.assign(restored.context, { records });
  read('for(const record of records)apply(record);renderDirty()');
  await settle(); read('renderDirty()');
  assert.equal(read(names(alpha)), 'alpha.txt');
  assert.equal(read(names(beta)), 'beta.txt');
  assert.equal(read(names('attachmentHost')), 'new.txt');
  evaluate('focusReply(B)');
  evaluate(`(${alpha}).chipsShown[0].remove()`);
  assert.equal(evaluate(`(${alpha}).hidden`), true);
  assert.equal(evaluate('focusedReply.key'), 'reply:bbbbbbbb');
  await evaluate('send(activeBinding())');
  assert.partialDeepStrictEqual(submitted, { topic: B, text: 'Reply to Beta', attachments: ['beta.txt'] });
  assert.equal(evaluate(names('attachmentHost')), 'new.txt');
});
test('moving an old turn leaves the focused Inbox draft with its topic', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for (const record of records) apply(record); renderDirty(); focusReply(A); inline.setText('Alpha draft');
    window.originalReply=replyEl(A);
    apply({type:'item',item:{kind:'retopic',seq:20,revision:0,at:1,final:true,ranges:[[0,1]],topic:'bbbbbbbb'}});renderDirty()`);
  assert.equal(evaluate('replyEl(A) === window.originalReply && inline.hasFocus()'), true);
  assert.equal(evaluate('focusedReply.topic'), A);
  assert.equal(evaluate('inline.text()'), 'Alpha draft');
});
test('leaving the page clears a file drag mark after the dock drop row disappears', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate('for (const record of records) apply(record); renderDirty()');
  const dataTransfer = { types: ['Files'] }, dock = evaluate("element('dock')"), reply = evaluate('replyEl(B)');
  app.listeners.get('dragenter')?.({ target: dock, dataTransfer });
  assert.equal(evaluate('window.dockShown.drop'), true);
  app.listeners.get('dragenter')?.({ target: reply, relatedTarget: dock, dataTransfer });
  assert.equal(evaluate('window.dockShown.drop'), false);
  assert.equal(evaluate("replyEl(B).classList.contains('ko-reply-drop')"), true);
  app.listeners.get('dragleave')?.({ target: reply, relatedTarget: null, dataTransfer });
  assert.equal(evaluate('window.dockShown.drop'), false);
  assert.equal(evaluate("replyEl(B).classList.contains('ko-reply-drop')"), false);
});
test('all topics files a waiting row at the end and removes it by id', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl(), requests: unknown[] = [];
  Object.assign(app.context, { records: idleTopicRecords() });
  app.context.rpc = async (path?: string, init?: { body?: string }) => { requests.push([path, JSON.parse(init?.body ?? '{}')]); return {}; };
  evaluate("for(const record of records)apply(record);applyState({...state,queue:{steering:[{id:'beta',text:'Beta queued',topic:'bbbbbbbb',attachments:[]}],followUp:[]}});renderDirty()");
  assert.equal(evaluate("transcript.view.rows[transcript.view.index.get('reply:bbbbbbbb')-1].key"), 'sbeta');
  evaluate("transcript.mounted.get('sbeta').view.el.querySelector('.waiting-remove').onclick()");
  assert.deepEqual(requests.at(-1), ['/queueRemove', { sessionId: session, id: 'beta', topic: B }]);
});
for (const stateFirst of [true, false]) test(`a dropped shown topic shows all topics with its text in the neutral composer (state ${stateFirst ? 'first' : 'last'})`, async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  const prompt = { id: 'only', topic: B, text: 'Taken back', attachments: [] };
  Object.assign(app.context, { records: idleTopicRecords(), prompt });
  const reply = Promise.withResolvers<object>();
  app.context.rpc = async (path?: string) => {
    assert.equal(path, '/queueClear');
    return reply.promise;
  };
  evaluate(`for(const record of records)apply(record);apply({...state,queue:{steering:[prompt],followUp:[]}});
    showTopic('bbbbbbbb');bottomEditor.setText('Draft')`);
  assert.equal(evaluate('activeTopic()'), B);
  const taken = evaluate('takeBack()');
  const drop = () => evaluate("apply({...state,topics:state.topics.filter(row=>row.id!=='bbbbbbbb'),queue:{steering:[],followUp:[]}})");
  if (stateFirst) drop();
  reply.resolve({ steering: [prompt], followUp: [] });
  await taken;
  if (!stateFirst) drop();
  assert.equal(evaluate('topics.shown().type'), 'all');
  assert.equal(evaluate('bottomEditor.text()'), 'Draft\n\nTaken back');
});

test('a waiting remove control stays disabled across a queue update', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  let release: ((response: object) => void) | undefined;
  app.context.rpc = async (path?: string) => {
    assert.equal(path, '/queueRemove');
    return new Promise(resolve => { release = resolve; });
  };
  evaluate("for(const record of records)apply(record);applyState({...state,queue:{steering:[{id:'one',text:'Original',topic:'aaaaaaaa',attachments:[]}],followUp:[]}});renderDirty()");
  const remove = "transcript.mounted.get('sone').view.el.querySelector('.waiting-remove')";
  evaluate(remove + '.onclick()');
  assert.equal(evaluate(remove + '.disabled'), true);
  evaluate("applyState({...state,queue:{steering:[{id:'one',text:'Updated',topic:'aaaaaaaa',attachments:[]}],followUp:[]}});renderDirty()");
  assert.equal(evaluate(remove + '.disabled'), true);
  assert.ok(release);
  release({});
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(evaluate(remove + '.disabled'), false);
});

test('dock model carries the alert and editor state without a status cell', async () => {
  const app = await page(), evaluate = app.repl();
  evaluate("state={...state,life:{type:'ready'},model:{id:'model'},thinking:'high',context:{tokens:88000,window:200000,percent:76},cwd:'/home/test/project',home:'/home/test',statuses:{tests:'ok'},queue:{steering:[],followUp:[]}};refreshComposer();setAlert('Problem')");
  const model = JSON.parse(String(evaluate('JSON.stringify(window.dockShown)')));
  assert.equal(model.bar, 'none');
  assert.equal(model.alert, 'Problem');
  assert.equal('queue' in model, false);
  assert.deepEqual(model.foot, {model:'model',thinking:'high',tokens:'88k / 200k',percent:'76%',part:.76,high:true,extras:[['tests','ok']]});
  assert.deepEqual(model.cwd, ['~/','project']);
  evaluate("state={...state,edit:{editor:'nano',pane:'p'}};refreshComposer()");
  assert.equal(evaluate('window.dockShown.editing'), 'nano');
  assert.equal(evaluate('window.dockShown.bar'), 'none');
  evaluate("state={...state,edit:undefined};refreshComposer()");
  app.listeners.get('dragenter')?.({ dataTransfer: { types: ['Files'] } });
  assert.equal(evaluate('window.dockShown.drop'), true);
  assert.equal(evaluate('window.dockShown.bar'), 'none');
});

test('dock bar gives questions and failures priority and stays off for jobs and editing', async () => {
  const app = await page(), evaluate = app.repl();
  const bar = (change: string) => evaluate("state={...state," + change + "};refreshComposer();window.dockShown.bar");
  assert.equal(bar("life:{type:'ready'},dialogs:[{id:'q',method:'confirm',title:'Question'}]"), 'warning');
  assert.equal(bar("life:{type:'failed',at:1,message:'Failed'}"), 'error');
  assert.equal(bar("edit:{editor:'nano',pane:'p'}"), 'none');
  assert.equal(bar("edit:undefined,view:{type:'job',id:'job'}"), 'none');
});


test('completion variants retain selection and suppress empty/pending menus', async t => {
  const f = await feedbackFixture(t, true);
  f.key('Tab');
  t.mock.timers.tick(150);
  assert.equal(f.layer?.querySelector('.koa-complete > ul'), undefined);
  assert.equal(f.widgets().length, 1);
  f.key('Escape');
  f.replies[0](shellReply([{ label: 'late', insert: 'late' }]));
  await settle();
  assert.deepEqual(f.widgets(), []);
  assert.equal(f.layer?.querySelector('.koa-complete > ul'), undefined);
  assert.equal(f.state().doc.toString(), '!ls');
  f.key('Tab');
  f.replies[1]({ ...shellReply([{ label: 'one', insert: 'one' }, { label: 'two', insert: 'two' }]), more: 37 });
  await settle();
  t.mock.timers.tick(50);
  await settle();
  const list = f.layer?.querySelector('.koa-complete > ul');
  assert.ok(list);
  assert.equal(list.children.at(-1)?.textContent, '… 37 more, type to narrow');
  f.key('ArrowDown');
  assert.equal(f.selected(), 'two');
  const selected = list.children.find(row => row.hasAttribute('aria-selected'));
  assert.ok(selected);
  f.dispatch({});
  assert.equal(f.selected(), 'two');
  assert.equal(list.children.find(row => row.hasAttribute('aria-selected')), selected);
  f.dispatch({ changes: { from: 0, to: 3, insert: 'read @fi tail' }, selection: { anchor: 8 } });
  f.start();
  t.mock.timers.tick(50);
  f.replies[2]({ type: 'prompt', from: 5, to: 8, options: [{ kind: 'file', label: 'file.ts', insert: '@file.ts ', cursor: 9 }] });
  await settle();
  assert.equal(f.selected(), 'file.ts');
  f.key('Tab');
  assert.equal(f.state().doc.toString(), 'read @file.ts  tail');
  assert.equal(f.state().selection.main.head, 14);
  f.dispatch({ changes: { from: 0, to: f.state().doc.length, insert: '@missing' }, selection: { anchor: 8 } });
  f.start();
  t.mock.timers.tick(50);
  f.replies[3]({ type: 'prompt', from: 0, to: 8, options: [] });
  await settle();
  assert.equal(f.layer?.querySelector('.koa-complete > ul'), undefined);
});

test('question answers replace quotes and preserve selected options', async () => {
  const app = await page();
  const question = '😀 Pick one or two?';
  let draft = answer('', question, 'one', false);
  draft = answer(draft, 'Push now?', 'No', false);
  draft = answer(draft, question, 'two', false);
  assert.equal(draft, '> 😀 Pick one or two?\n\ntwo\n\n> Push now?\n\nNo');
  assert.equal(current(draft, question), 'two');
  assert.equal(answer(draft, question, '', false), draft);
  assert.equal(answer(draft, question, '', true), '> 😀 Pick one or two?\n\n\n\n> Push now?\n\nNo');
  const options = ['one', 'two'].map(value => {
    const node = app.context.document.createElement('span');
    Object.assign(node.dataset, { quote: question, answer: value }); return node;
  });
  app.context.document.querySelectorAll = () => options;
  Reflect.get(app.context, 'update')(() => draft);
  assert.deepEqual(options.map(node => node.getAttribute('aria-pressed') === 'true'), [false, true]);
  Reflect.get(app.context, 'update')(() => answer(draft, 'Push now?', 'Yes', false));
  assert.deepEqual(options.map(node => node.getAttribute('aria-pressed') === 'true'), [false, true]);
});

async function allTopicsQuestions(clock?: () => number) {
  const app = await page(undefined, 'raw');
  if (clock) {
    const now = clock;
    Reflect.set(app.context, 'Date', class extends Date {
      constructor(value: number | string = now()) { super(value); }
      static now() { return now(); }
    });
  }
  const evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(String.raw`
    globalThis.Text=class extends Node {
      get data() { return this.textContent; }
      splitText(at) {
        const rest=document.createTextNode(this.data.slice(at)); Object.setPrototypeOf(rest, Text.prototype);
        this.textContent=this.data.slice(0,at); this.parentNode.insertBefore(rest,this.nextSibling); return rest;
      }
    };
    Object.defineProperty(template,'innerHTML',{set(html){
      const fragment=document.createDocumentFragment(), match=html.match(/<p>([^<]*\uE012[^<]*)<\/p>/);
      if(match){const text=document.createTextNode(match[1]);Object.setPrototypeOf(text,Text.prototype);fragment.append(text);}
      this.content=fragment;
    }});
    document.createTreeWalker=root=>{const nodes=root.childNodes;let index=0;return{nextNode(){this.currentNode=nodes[index++];return !!this.currentNode}}};
    document.querySelectorAll=selector=>element('items').querySelectorAll(selector);
    apply(records.find(record=>record.type==='state'));
    const start=Date.now();
    const items=['bbbbbbbb','aaaaaaaa','bbbbbbbb'].map((topic,seq)=>({kind:'assistant',seq,topic,post:{call:String(seq)},at:start+seq,revision:0,final:true,stop:'stop',error:'',blocks:[{type:'text',text:'Continue?'}]}));
    const annotations=items.slice(0,2).map(({seq})=>({kind:'annotations',seq:seq+3,at:seq+3,revision:0,final:true,reply:{seq,block:0},annotations:[{type:'question',range:[0,9],kind:'yes_no',options:[]}]}));
    apply({type:'unread',epoch:'questions',topics:[{topic:'bbbbbbbb',first:0,at:start-1,count:2,newest:start+2}]});
    apply({type:'reset',epoch:'questions',items:[...items,...annotations],more:false});renderDirty();
  `);
  return { app, evaluate };
}

test('question controls in Inbox use the draft of their own topic', async () => {
  const { app, evaluate } = await allTopicsQuestions();
  evaluate("window.optionRequests=[];callApi=async(path)=>{window.optionRequests.push(path);return {}};transcript.rowEl('t0.0').querySelector('.ko-option').onclick()");
  assert.equal(evaluate("topics.shown().type"), 'all');
  assert.equal(evaluate("window.optionRequests.includes('/prompt')"), false);
  assert.equal(app.text(), '', 'the new topic draft stays empty');
  assert.equal(evaluate("replyText('bbbbbbbb')"), '> Continue?\n\nYes');
  assert.equal(evaluate("inline.hasFocus() && replyEl('bbbbbbbb').contains(inlineHost)"), true);
  assert.equal(evaluate("transcript.rowEl('t1.0').querySelector('.ko-option').getAttribute('aria-pressed')"), 'false');
  evaluate('activateInput();');
  assert.equal(evaluate("transcript.rowEl('t0.0').querySelector('.ko-option').getAttribute('aria-pressed')"), 'true');
  evaluate("apply({...state,type:'state',dialogs:[{method:'confirm',id:'confirm',title:'Continue?',message:'Confirm'}]});renderDirty()");
  const draftsBefore = evaluate('localStorage.getItem("koa.drafts."+state.sessionId)');
  evaluate("transcript.rowEl('t1.0').querySelector('.ko-option').onclick()");
  assert.ok(draftsBefore);
  assert.equal(evaluate('localStorage.getItem("koa.drafts."+state.sessionId)'), draftsBefore);
  assert.equal(app.text(), '');
});

test('Inbox message times include the time on older dates', async () => {
  const { evaluate } = await allTopicsQuestions();
  assert.equal(evaluate(`(() => {
    const today = new Date('2026-12-19T12:00:00');
    return ['2026-12-17T14:32:00', '2026-12-19T14:32:00'].map(at => timestamp(Date.parse(at), today, 'thread')).join('|');
  })()`), '17 Dec 14:32|14:32');
});

for (const scope of ['Inbox', 'topic']) {
  test(`the page clock advances a mounted ${scope} message time past midnight`, async () => {
    let now = new Date(2026, 11, 20, 23, 59).getTime();
    const { evaluate } = await allTopicsQuestions(() => now);
    if (scope === 'topic') evaluate("showTopic('bbbbbbbb');renderDirty()");
    const label = "transcript.rowEl('t0.0').querySelector('.message-time').firstElementChild.textContent";
    const time = String(evaluate(label));
    assert.match(time, /^\d{2}:\d{2}$/);
    const date = scope === 'Inbox' ? 'Yesterday' : new Date(now).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const tomorrow = new Date(now);
    now = tomorrow.setDate(tomorrow.getDate() + 1);
    evaluate('clock(); transcript.frame()');
    assert.equal(evaluate(label), `${date} ${time}`);
  });
}

test('the page clock advances timestamps on cached steps in an expanded run', async () => {
  let now = new Date(2026, 11, 20, 23, 59).getTime();
  const { evaluate } = await allTopicsQuestions(() => now);
  evaluate(`showTopic('bbbbbbbb');renderDirty();
    put({seq:10,at:Date.now(),revision:0,final:true,kind:'agent',topic:'bbbbbbbb',direction:'in',from:{name:'worker'},text:{text:'Report',cut:0},inbound:{form:'report'}});
    window.stepTime=openStep('10:item').querySelector('.ko-time');renderDirty()`);
  assert.equal(evaluate('window.stepTime.textContent'), '23:59');
  now = new Date(2026, 11, 21, 0, 1).getTime();
  evaluate('clock(); transcript.frame()');
  assert.equal(evaluate('window.stepTime.textContent'), 'Dec 20 23:59');
});

test('the page clock advances open session and failure labels past midnight', async () => {
  let now = new Date(2026, 11, 20, 23, 59).getTime();
  const { evaluate } = await allTopicsQuestions(() => now);
  await evaluate(`callApi=async()=>({rows:['one','two'].map(id=>({id,path:'/'+id,cwd:'/work',firstMessage:id,modified:Date.now(),messageCount:1}))});openSessions()`);
  evaluate('markSession(1)');
  const session = '[window.sessionsShown.rows[1].time,window.sessionsShown.marked].join()';
  assert.equal(evaluate(session), '23:59,1');
  now = new Date(2026, 11, 21, 23, 59).getTime();
  evaluate('clock()');
  assert.equal(evaluate(session), 'Dec 20,1');
  evaluate("closeSessions();apply({...state,type:'state',life:{type:'failed',at:Date.now(),message:'Failed'}});renderDirty()");
  assert.equal(evaluate('window.exitShown.label'), '23:59');
  now = new Date(2026, 11, 22, 0, 1).getTime();
  evaluate('clock()');
  assert.equal(evaluate('window.exitShown.label'), 'Dec 21 23:59');
});

test('Inbox drops an archived thread and keeps its draft for the topic chat', async () => {
  const { evaluate } = await allTopicsQuestions();
  evaluate(`
    bottomEditor.setText('New topic draft');
    transcript.rowEl('t0.0').querySelector('.ko-option').onclick();
    apply({...state,type:'state',topics:state.topics.map(topic=>topic.id==='bbbbbbbb'?{...topic,archived:true}:topic)});
    renderDirty();
  `);
  assert.equal(evaluate("transcript.view.index.has('reply:bbbbbbbb')"), false);
  assert.equal(evaluate('bottomEditor.text()'), 'New topic draft');
  evaluate("showTopic('bbbbbbbb');renderDirty()");
  assert.equal(evaluate('bottomEditor.text()'), '> Continue?\n\nYes');
});

test('attachment queue restores chips and separates sent paths', async () => {
  const app = await page(), evaluate = app.repl(), requests: { path: string; body: unknown }[] = [];
  const file = { id: 'note', name: 'notes.md', path: '/tmp/uploads/my notes.md', kind: 'file', size: 12 };
  app.context.rpc = async (path = '', options?: { body?: string }) => {
    requests.push({ path, body: options?.body ? JSON.parse(options.body) : undefined });
    return path === '/queueClear' ? { steering: [{ text: 'Review', topic: fixtureTopic, attachments: [file] }], followUp: [] } : { disposition: 'started' };
  };
  evaluate('apply({...state,type:"state",view:{type:"root",id:"root",path:[]},sessionId:"s",life:{type:"ready"},queue:{steering:[{id:"review",text:"Review",attachments:[' + JSON.stringify(file) + ']}],followUp:[]}});refreshComposer()');
  evaluate("renderDirty()");
  assert.equal(evaluate("transcript.view.rows.find(row=>row.kind==='waiting')?.prompt.attachments.length"), 1);
  await evaluate('takeBack()');
  assert.equal(app.text(), 'Review');
  assert.equal(evaluate("draft.count"), 1);
  assert.equal(evaluate("window.chipsShown[0].name"), 'notes.md');
  await evaluate('send(activeBinding())');
  assert.partialDeepStrictEqual(requests.at(-1), { path: '/prompt', body: { sessionId: 's', text: 'Review', mode: 'prompt', attachments: ['note'], topic: fixtureTopic } });
  assert.equal(evaluate('draft.count'), 0);
  evaluate('put({kind:"user",seq:0,at:1,revision:0,final:true,text:"Review",images:[],attachments:[' + JSON.stringify(file) + ']})');
  assert.equal(evaluate("rowOf(0).querySelector('.attach-chip')===undefined"), true);
  const path = "rowOf(0).querySelector('.paths').querySelectorAll('div>code')[0]";
  assert.equal(evaluate(path + '.textContent'), '/tmp/uploads/my notes.md');
  assert.equal(evaluate(path + '.onclick'), undefined);
  evaluate('state={...state,pathEditor:true};put({...harness.store.items.get(0),revision:1})');
  assert.equal(evaluate(path + ".classList.contains('ko-path-open')"), true);
  await evaluate(`(async()=>{const code=${path};code.closest=()=>rowOf(0);const event={button:0,clientX:0,clientY:0,preventDefault(){},stopPropagation(){}};code.onmousedown(event);await code.onclick(event)})()`);
  assert.deepEqual(requests.at(-1), { path: '/editorPath', body: { sessionId: 's', view: 'root', type: 'attachment', attachment: { seq: 0, index: 0 } } });
});

const pageSources = new Map<string, string>();
function pageSource(name: string): string {
  let source = pageSources.get(name);
  if (source === undefined) {
    source = stripTypeScriptTypes(readFileSync(new URL(name, import.meta.url), 'utf8'));
    pageSources.set(name, source);
  }
  return source;
}

// What koa keeps, for all pages that share a storage.
const draftsOfKoa = new WeakMap<object, ReturnType<typeof createKoaDrafts>>();
function koaDrafts(storage: object) {
  let koa = draftsOfKoa.get(storage);
  if (!koa) draftsOfKoa.set(storage, koa = createKoaDrafts());
  return koa;
}
function createKoaDrafts() {
  type Save = Parameters<typeof calls.draftsSave>[0];
  let reads = 0;
  const sessions = new Map<string, Drafts>(), saves: Save[] = [];
  let lost: 'before' | 'after' | undefined;
  const gone = new Set<string>();
  const of = (session = '') => { const found = sessions.get(session) ?? {}; sessions.set(session, found); return found; };
  return {
    saves, of, gone, lose(next: typeof lost) { lost = next; },
    reads: () => reads,
    drafts: async ({ sessionId }: Session) => { reads++; return structuredClone({ drafts: of(sessionId), missing: [] }); },
    async save(body: Save) {
      saves.push(structuredClone(body));
      if (lost === 'before') throw new TransportError('the answer is lost');
      const others = editDrafts(of(body.sessionId), body, Object.entries(body.drafts).map(([key, { draft, base }]) => ({ key, base, draft: draft && structuredClone({ ...draft, attachments: draft.attachments.filter(id => !gone.has(id)).map(id => ({ id, name: id, path: '/tmp/' + id, kind: 'file' as const, size: 1 })) }) })));
      if (lost === 'after') throw new TransportError('the answer is lost');
      return { others };
    },
    sent({ sessionId, draft }: Parameters<typeof calls.prompt>[0]) { if (draft) clearDraft(of(sessionId), draft); },
  };
}

async function page(stored: unknown = null, mode: 'single' | 'raw' = 'single', fontsReady = true, storage = new Map<string, string>(), hostProcess: string | null = 'koa', seed?: string) {
  const koa = koaDrafts(storage);
  const localStorage = { get length() { return storage.size; }, key: (index: number) => [...storage.keys()][index] ?? null, getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) };
  const source = pageSource('page/page.ts').replace("const fieldHost = node('div', undefined, 'ko-draft')", "const fieldHost = element('field')").replace("const promptHost = node('div')", "const promptHost = element('prompt')").replace("const attachmentHost = node('div', undefined, 'chips')", "const attachmentHost = element('attachments')");
  class Node {
    private nodeId = ""; get id() { return this.nodeId; } set id(value: string) { this.nodeId = value; elements.set(value, this); }
    value = ""; private text = ""; style: Record<string, unknown> = { setProperty: (name: string, value: string) => { this.style[name] = value; }, getPropertyValue: (name: string) => this.style[name] ?? '', removeProperty: (name: string) => { delete this.style[name]; } }; innerHTML = ''; clientWidth = 320; scrollTop = 0; scrollWidth = 0; clientHeight = 100; offsetHeight = 20; disabled = false; placeholder = ""; scrollHeight = 20; children: Node[] = []; dataset: Record<string, string> = {}; rects: { top: number; bottom: number }[] = [];
    get textContent() { return this.text; }
    set textContent(value: unknown) { this.text = String(value); this.children = []; }
    private classes = new Set<string>();
    get className() { return [...this.classes].join(' '); }
    set className(value: string) { this.classes = new Set(value.split(/\s+/).filter(Boolean)); }
    classList = { toggle: (name: string, force = !this.classes.has(name)) => { if (force) this.classes.add(name); else this.classes.delete(name); }, remove: (...names: string[]) => { names.forEach(name => this.classes.delete(name)); }, add: (...names: string[]) => { names.forEach(name => this.classes.add(name)); }, contains: (name: string) => this.classes.has(name) };
    parent?: Node;
    get parentElement() { return this.parent; }
    inert = false;
    contains(node: Node | undefined): boolean { return !!node && (node === this || this.contains(node.parent)); }
    append(...children: Node[]) { children = children.flatMap(child => child instanceof Node && child.tagName === '#fragment' ? [...child.children] : [child]); children.forEach(child => { if (child instanceof Node) { child.remove(); child.parent = this; } }); this.children.push(...children); }
    prepend(...children: Node[]) { children.forEach(child => { if (child instanceof Node) { child.remove(); child.parent = this; } }); this.children.unshift(...children); }
    before(...children: Node[]) { const parent = this.parent; if (!parent) return; children.forEach(child => { if (child instanceof Node) { child.remove(); child.parent = parent; } }); parent.children.splice(parent.children.indexOf(this), 0, ...children); }
    remove() { if (this.contains(document.activeElement)) document.activeElement = undefined; if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.parent = undefined; }
    select() { this.selectionStart = 0; this.selectionEnd = this.value.length; }
    replaceWith(next: Node) { this.before(next); this.remove(); }
    replaceChildren(...children: Node[]) { this.children.forEach(child => { if (child instanceof Node) child.parent = undefined; }); this.children = []; this.append(...children); }
    content: { childNodes: Node[]; querySelectorAll(): Node[] } = { childNodes: [], querySelectorAll: () => [] };
    tagName = 'DIV'; isContentEditable = false; readOnly = false; selectionStart = 0; selectionEnd = 0; hidden = true;
    oninput?: () => void;
    onscroll?: () => void;
    onclick?: () => void;
    onkeydown?: (event: unknown) => void;
    animations: { currentTime: number; playState: string; pause(): void }[] = [];
    getAnimations() { return this.animations; }
    shadowRoot?: Node;
    attachShadow() { return this.shadowRoot = new Node(); }
    cloneNode(deep = false): Node {
      const clone = new Node(); clone.tagName = this.tagName; clone.hidden = this.hidden; clone.textContent = this.textContent;
      clone.attributes = new Map(this.attributes); clone.classes = new Set(this.classes); clone.dataset = { ...this.dataset };
      clone.animations = this.animations.map(() => ({ currentTime: 0, playState: 'running', pause() { this.playState = 'paused'; } }));
      if (deep) clone.append(...this.childNodes.map(child => child.cloneNode(true)));
      return clone;
    }
    attributes = new Map<string, string>();
    setAttribute(name: string, value: string) { this.attributes.set(name, value); } getAttribute(name: string) { return this.attributes.get(name) ?? null; } removeAttribute(name: string) { this.attributes.delete(name); } focus() { for (let node: Node | undefined = this; node; node = node.parent) if (node.inert) return; document.activeElement = this; } blur() { if (document.activeElement === this) document.activeElement = undefined; } setSelectionRange() {} handlers = new Map<string, (event?: unknown) => void>(); addEventListener(type: string, handler: (event?: unknown) => void) { this.handlers.set(type, handler); } scrollIntoView() {} getBoundingClientRect(): { left?: number; top: number; bottom?: number; height?: number; width?: number } { return { left: 0, top: this.offsetTop, bottom: this.offsetTop + this.offsetHeight, height: this.offsetHeight, width: undefined }; } getClientRects() { return this.rects; }
    closest(selector: string): Node | null { const data = /^\[data-([\w-]+)\]$/.exec(selector); if (data) { const key = data[1].replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase()); return this.dataset[key] === undefined ? this.parent?.closest(selector) ?? null : this; } if (selector === '.ko-reply') return this.classes.has('ko-reply') ? this : this.parent?.closest(selector) ?? null; if (selector === 'a') return this.tagName === 'A' ? this : this.parent?.closest(selector) ?? null; return ['INPUT', 'TEXTAREA', 'SELECT', ...(selector.includes('button') ? ['BUTTON'] : [])].includes(this.tagName) || (this.attributes.has('role') && selector.includes(`[role=${this.attributes.get('role')}]`)) ? this : null; }
    setRangeText(text: string) { this.value = this.value.slice(0, this.selectionStart) + text + this.value.slice(this.selectionEnd); }
    dispatchEvent() { this.oninput?.(); }
    querySelector(selector: string): Node | undefined { if (selector.startsWith(':scope>')) return this.querySelectorAll(selector)[0]; const match = selector.match(/^\.([\w-]+)(?::not\(\.([\w-]+)\))?$/); if (!match) return undefined; const find = (node: Node): Node | undefined => { for (const child of node.children) { if (!(child instanceof Node)) continue; if (child.classes.has(match[1]) && !(match[2] && child.classes.has(match[2]))) return child; const found = find(child); if (found) return found; } }; return find(this); }
    matches(selector: string) { return [...selector.matchAll(/([.#])([\w-]+)/g)].some(([, kind, name]) => kind === '#' ? this.id === name : this.classes.has(name)); }
    querySelectorAll(selector = ''): Node[] {
      if (this.tagName === '#fragment' && selector === 'code') return this.children.flatMap(child => child.querySelectorAll('code'));
      if (selector === '*') return this.children.flatMap(child => child instanceof Node ? [child, ...child.querySelectorAll('*')] : []);
      const parts = selector.split(/,(?![^(]*\))/);
      if (parts.length > 1) return [...new Set(parts.flatMap(part => this.querySelectorAll(part.trim())))];
      if (/^\.[\w-]+$/.test(selector)) return this.querySelectorAll('*').filter(node => node.classes.has(selector.slice(1)));
      return selector.split(/,(?![^(]*\))/).flatMap(part => part.replace(':scope>', '').split('>').reduce<Node[]>((nodes, step) => nodes.flatMap(node => node.children.filter((child): child is Node => child instanceof Node && (/^[a-z][\w-]*$/.test(step) ? child.tagName === step.toUpperCase() : [...step.matchAll(/\.([\w-]+)/g)].some(match => child.classes.has(match[1]))))), [this]));
    }
    get isConnected(): boolean { return this === document.body || this === document.documentElement || [...elements.values()].includes(this) || this.parent?.isConnected === true; }
    get childNodes(): Node[] { return this.children.map(child => typeof child === 'string' ? Object.assign(new Node(), { tagName: '#text', textContent: child }) : child); }
    removeChild(child: Node) { this.children = this.children.filter(other => other !== child); if (child instanceof Node) child.parent = undefined; return child; }
    hasAttribute(name: string) { return this.attributes.has(name); }
    toggleAttribute(name: string, value = !this.hasAttribute(name)) {
      if (value) this.setAttribute(name, ''); else this.removeAttribute(name);
      return value;
    }
    getAttributeNames() { return [...this.attributes.keys()]; }
    insertBefore(child: Node, next: Node | null) { if (child === next) return; if (child instanceof Node) child.remove(); const index = next ? this.children.indexOf(next) : this.children.length; this.children.splice(index < 0 ? this.children.length : index, 0, child); if (child instanceof Node) child.parent = this; }
    get offsetTop() { return (this.parent?.children.indexOf(this) ?? 0) * 100; }
    get firstElementChild() { return this.children[0]; }
    get nextElementSibling(): Node | undefined { const index = this.parent?.children.indexOf(this) ?? -1; return index >= 0 ? this.parent?.children[index + 1] : undefined; }
    get previousElementSibling(): Node | undefined { const index = this.parent?.children.indexOf(this) ?? -1; return index > 0 ? this.parent?.children[index - 1] : undefined; }
    get lastElementChild() { return this.children.at(-1); }
    get lastChild() { return this.children.at(-1); }
    sizeOf?: () => number; seen?: number;
    get depth(): number { return this.parent ? this.parent.depth + 1 : 0; }
    get firstChild() { return this.children[0] ?? null; }
    get parentNode(): Node | null { return this.parent ?? null; }
    get nextSibling(): Node | null { return this.parent?.children[this.parent.children.indexOf(this) + 1] ?? null; }
  }
  const elements = new Map<string, Node>();
  const observers: { callback: (entries: unknown[]) => void; targets: Set<Node>; fresh: Set<Node> }[] = [];
  class ResizeObserver { private state: (typeof observers)[number]; constructor(callback: (entries: unknown[]) => void) { this.state = { callback, targets: new Set(), fresh: new Set() }; observers.push(this.state); } observe(target: Node) { if (!this.state.targets.has(target)) { this.state.targets.add(target); this.state.fresh.add(target); } } unobserve(target: Node) { this.state.targets.delete(target); this.state.fresh.delete(target); } }
  const listeners = new Map<string, (event: unknown) => void>(), captures = new Map<string, (event: unknown) => void>();
  const windowListeners = new Map<string, (event?: unknown) => void>();
  let activeElement: Node | undefined;
  const document = { timeline: { currentTime: 100000 }, hidden: false, visibilityState: 'visible', documentElement: new Node(), body: new Node(), hasFocus: () => true, get activeElement() { return activeElement; }, set activeElement(node: Node | undefined) { if (activeElement === node) return; const previous = activeElement; activeElement = node; if (previous) listeners.get('focusout')?.({ target: previous }); if (node) listeners.get('focusin')?.({ target: node }); }, querySelector: (selector?: string) => selector === '.cm-content' ? document.getElementById('prompt').children[0] ?? null : selector === '.lightbox' ? document.body.children.find(node => node.classList.contains('lightbox')) ?? null : null, getElementById(id: string) { let node = elements.get(id); if (!node) { node = new Node(); elements.set(id, node); if (id === 'prompt') document.getElementById('field').append(node); if (id === 'composer') node.hidden = false; } return node; }, createElement: (tag: string) => { const node = new Node(); node.hidden = false; node.tagName = tag.toUpperCase(); return node; }, createDocumentFragment: () => { const node = new Node(); node.tagName = '#fragment'; return node; }, createElementNS: () => new Node(), createTextNode: (text: string) => { const node = new Node(); node.tagName = '#text'; node.textContent = text; return node; }, addEventListener(type: string, handler: (event: unknown) => void, options?: { capture?: boolean }) { (options?.capture ? captures : listeners).set(type, handler); }, removeEventListener(type: string, handler: (event: unknown) => void, options?: { capture?: boolean }) { const map = options?.capture ? captures : listeners; if (map.get(type) === handler) map.delete(type); }, querySelectorAll: (): Node[] => [] };
  type Handlers = { input(): void; send(mode: PromptMode): void; loadHistory(): Promise<string[]>; leave?(): boolean; tab?(): boolean; drop(event: unknown): boolean; dragover?(event: unknown): boolean; focus?(): void; blur?(): void };
  let handlers: Handlers | undefined, replyHandlers: Handlers | undefined;
  let text = () => '';
  let prompt: Node | undefined;
  let completionResets = 0;
  const composer = (host: Node, callbacks: Handlers) => {
    if (host.id === 'prompt') handlers = callbacks; else replyHandlers = callbacks;
    const content = host.children[0] ?? new Node(); content.isContentEditable = true; if (!host.children.length) host.append(content);
    if (host.id === 'prompt') { prompt = content; text = () => content.value; }
    let running = false, plain = false;
    const prompts = promptHistory(callbacks.loadHistory);
    const refresh = () => host.parent?.classList.toggle('ko-draft-code', !plain && !!bashCommand(content.value) || running && !content.value.length);
    return {
      text: () => content.value,
      selection: () => ({ anchor: content.selectionStart, head: content.selectionEnd }),
      destroy() { content.remove(); },
      empty: () => content.value.length === 0,
      resetCompletion() { completionResets++; },
      bash: () => plain ? undefined : bashCommand(content.value),
      plain(value: boolean) { plain = value; refresh(); },
      running(value: boolean) { running = value; refresh(); },
      setText(text: string, selection = { anchor: text.length, head: text.length }) { prompts.reset(); content.value = text; content.selectionStart = selection.anchor; content.selectionEnd = selection.head; refresh(); callbacks.input(); },
      insert(text: string) { content.setRangeText(text); refresh(); callbacks.input(); },
      readonly(value: boolean) { content.readOnly = value; },
      resetHistory: prompts.reset,
      history(direction: -1 | 1) {
        if (plain || direction === 1 && !prompts.active) return false;
        void prompts.move(direction, { text: content.value, anchor: content.selectionStart, head: content.selectionEnd }).then(value => {
          if (value) { content.value = value.text; content.selectionStart = value.anchor; content.selectionEnd = value.head; refresh(); callbacks.input(); }
        });
        return true;
      },
      focus: () => { content.focus(); callbacks.focus?.(); },
      keepScroll() {},
      hasFocus: () => document.activeElement === content,
      composing: () => false,
      placeholder(text: string) { content.placeholder = text; },
    };
  };
  const location = new URL('http://koa/');
  let historyCalls: number[] = [];
  const history: { state: unknown; replaceState(state: unknown, title?: string, url?: string): void } = { state: stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored, ...(mode === 'single' && !('topics' in stored) ? { topics: [] } : {}), ...(!('since' in stored) ? { since: [] } : {}) } : stored, replaceState(state, _title, url) { const now = context.performance.now(); historyCalls = historyCalls.filter(at => now - at < 10000); historyCalls.push(now); if (historyCalls.length > 100) throw Error('SecurityError: too many history writes'); this.state = state; if (url) location.href = new URL(url, location).href; } };
  const mountWork = (host: { hidden: boolean }) => { host.hidden = true; return { render(work: { steps(): unknown } | undefined) { host.hidden = !work; Reflect.set(context.window, 'workShown', work && { ...work, steps: work.steps() }); }, tick() {}, close: () => false, isOpen: () => false }; };
  const mountNotices = (host: unknown, actions: NoticesActions) => { const notices = createNotices(actions, model => { Reflect.set(context.window, 'noticesShown', model); }); Object.assign(context.window, { notices, noticesHost: host }); return notices; };
  const mountDock = (_host: unknown, _slots: unknown, actions: unknown) => { Reflect.set(context.window, 'dockActions', actions); return Object.assign((dock: unknown) => { Reflect.set(context.window, 'dockShown', dock); }, { job: (job: unknown) => { Reflect.get(context.window, 'dockShown').job = job; } }); };
  const mountPicker = (_host: unknown, choose: unknown, close: unknown) => { Object.assign(context.window, { pickerChoose: choose, pickerClose: close }); return (picker: unknown) => { Reflect.set(context.window, 'pickerShown', picker); }; };
  const mountSessions = (_host: unknown, actions: unknown) => { Reflect.set(context.window, 'sessionActions', actions); return (sessions: unknown, name?: string) => { Object.assign(context.window, { sessionsShown: sessions, sessionHead: name }); }; };
  const mountQuestion = (_host: unknown, actions: unknown) => { Object.assign(context.window, { questionActions: actions }); return (question: unknown) => { Object.assign(context.window, { questionShown: question }); }; };
  const mountExit = (_host: unknown, start: unknown) => { Reflect.set(context.window, 'exitStart', start); return (exit: unknown) => { Reflect.set(context.window, 'exitShown', exit); }; };
  const mountChips = (host: Node) => (chips: unknown, notice: unknown) => { const model = { chipsShown: chips, chipNotice: notice }; Object.assign(host, model); if (host.id === 'attachments') Object.assign(context.window, model); };
  const mountPreview = (_host: unknown, url: string, name: string, close: unknown, bytes?: number) => { Object.assign(context.window, { previewShown: {url,name,bytes}, previewClose: close }); return () => { Reflect.set(context.window, 'previewShown', undefined); }; };
  const mountPath = (_host: unknown) => ({ render: (path: unknown) => { Reflect.set(context.window, 'pathShown', path); }, closeMenu: () => false });
  let topicOrder: string[] = [];
  const mountTopics = (_host: unknown, _slot: unknown, _inbox: unknown, order: ReturnType<typeof createTopicOrder>) => ({ openInbox() {}, placeInboxMarks() {}, row() {}, archive() {}, focusList() { if (!Reflect.get(context.window, 'topicsShown')) return false; const list = document.getElementById('test-topic-list'); document.getElementById('topics').append(list); list.setAttribute('role', 'listbox'); list.focus(); return true; }, order: () => topicOrder, current: () => Reflect.get(context.window, 'topicsShown')?.current, render: (model: { focus(): void; [key: string]: unknown } | undefined) => { if (model && Array.isArray(model.rows)) { order.setArchiveOpen(true); model.rows = order.rows(model.rows, undefined, undefined, undefined, model.now instanceof Date ? model.now : undefined).shown.map(({ row }) => row); topicOrder = ['all', ...order.ids()]; } Reflect.set(context.window, 'topicsShown', model ? { ...model, ...Object.fromEntries(['onShow','onName','onArchive','onMerge','onDrag'].map(key=>[key,(...args: unknown[])=>{const callback=model[key];assert.equal(typeof callback,'function');if(typeof callback==='function')callback(...args);if(key!=='onDrag'||args[0]===undefined)model.focus()}])) } : undefined); }, closeMenu: () => false });
  const context = { A, B, canArchive, dateAttributes, dateLabel, localDay, createTopicOrder, location, localStorage, URLSearchParams, relationWords, mountTopics, singleTopicTypedFixture, fixtureTopic, createTopics, resolveSelection, topicKids, createTopicHost, decodeSeenTimes, fixtureMode: mode, crypto: webcrypto, newTopicId, parseTopicId, parseRootSelection, sameRootSelection, mountPath, mountPreview, mountChips, mountExit, mountQuestion, mountSessions, marked, listKey, mountPicker, mountDock, mountWork, mountNotices, history, ResizeObserver, matchMedia: (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)', addEventListener() {} }), Date: class extends Date { constructor(value: string | number = 1700000012000) { super(value); } static now() { return 1700000012000; } }, getComputedStyle: (node?: { tagName?: string }, pseudo?: string) => ({ top: pseudo === '::after' ? '-7.5px' : 'auto', [Symbol.iterator]: function* () {}, display: 'block', paddingTop: '14px', paddingBottom: '0px', lineHeight: '20px', fontFamily: 'sans-serif', fontSize: '13px', getPropertyValue: () => '', marginBottom: node?.tagName === 'P' ? '10px' : '0px' }), composer, bashCommand, joinTexts, slashCommand, storedText, displayPath, pathToken, ATTACHMENT_LIMITS, pathArg, toolArgs, jobEndText, AbortController, AbortSignal, CustomEvent: class { type: string; detail?: unknown; constructor(type: string, options?: { detail?: unknown }) { this.type = type; this.detail = options?.detail; } }, Node, Element: Node, HTMLElement: class { static [Symbol.hasInstance](value: unknown) { return value instanceof Node && value.tagName !== '#text'; } }, HTMLButtonElement: Node, HTMLImageElement: Node, HTMLInputElement: class {}, HTMLTextAreaElement: class {}, markdown, markdownLine, document, window: { ko: {}, getSelection: () => null, addEventListener(type: string, handler: (event?: unknown) => void) { windowListeners.set(type, handler); } }, innerWidth: 980, innerHeight: 560, Event: class { type: string; constructor(type: string) { this.type = type; } }, console, setInterval() {}, clearInterval() {}, setTimeout(callback: () => void, delay: number) { if (callback.name !== 'clock') return setTimeout(callback, delay); }, clearTimeout, requestAnimationFrame() {}, cancelAnimationFrame() {}, performance: { now: () => 0 }, rpc: async (path?: string): Promise<unknown> => path === '/history' ? { entries: [] } : {} };
  const native = fakeApp(Object.assign(context.window, { reportError: (error: unknown) => { throw error; } }), seed);
  Object.assign(context, { ko: context.window.ko, pick: native.pick, topicTitle, unreadLabel });

  const upload = { add: async (_file: File, _signal: AbortSignal): Promise<Attachment> => { throw Error('Unexpected upload'); }, remove: async (_id: string): Promise<void> => {} };
  Object.assign(context, {
    attach: (file: File, signal: AbortSignal) => upload.add(file, signal),
    detach: ({ id }: { id: string }) => upload.remove(id),
    attachment, image, stepFile, pathPreview, jobLog, onProgress() {},
    url: (fn: { name: string }, ...args: unknown[]) => bytesUrl('/', fn.name, ...args),
  });
  const feeds: { view: string | null; cursor: JobCursor | RowCursor | null; readonly closed: boolean; source: { take(record: object): boolean; end(): void } }[] = [];
  const invoke = async (path: string, body: Parameters<typeof calls.prompt>[0], signal?: AbortSignal) => {
    const result = await Reflect.apply(context.rpc, context, [path, { body: JSON.stringify(body), signal }]);
    if (result instanceof RpcError) throw result;
    if (path === '/prompt' && result?.disposition !== 'handled') koa.sent(body);
    return result;
  };
  Object.assign(context, { feeds, koaDrafts: koa, callNames: Object.keys(calls), Error, RpcError, TransportError, sessionOf, invoke, createRowHarness, itemAnswer, itemRequest, applyPage, applyRows, beginPage, cancelPage, createRowModel, threadRows, workOf, liveKey, rowScopeKey, rawPostTopic: postTopic, decoration, keyForSend, refKey, replyKey, runFold, runKey, sourceKey, userKey, sorted, assertFixtureRows: (shown: string, expected: string) => assert.equal(shown, expected) });
  const answersSource = pageSource('page/answers.ts').replace(/^export /gm, '');
  const annotationsSource = pageSource('page/annotations.ts').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  Object.assign(context, runInNewContext(answersSource + '\n' + annotationsSource + '\n({annotations,update,head,quote})', context));
  document.getElementById('scroll').clientHeight = 100000;
  document.getElementById('items').hidden = false;
  Object.assign(document, { createTreeWalker: () => ({ nextNode: () => false }), createRange: () => { let target: Node | undefined; return { selectNodeContents(node: Node) { target = node; }, setStartAfter(node: Node) { assert.equal(node.parentNode, target); }, getClientRects: () => target?.rects ?? [] }; } });
  Object.assign(context, { NodeFilter: { SHOW_TEXT: 4 }, getSelection: () => context.window.getSelection() });
  const attachSource = pageSource('page/attach.ts').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  const callSource = pageSource('page/call.ts').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  const previewSource = pageSource('page/preview.ts').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  Object.assign(context, runInNewContext(previewSource + '\n({preview,previewKey,closeLightbox})', context));
  Object.assign(context, { ...runInNewContext(callSource + '\n({callSignal,refusal})', context), ...runInNewContext(attachSource + '\n({mountAttachments,attachmentState,attachmentFiles,attachmentBusy,isAttachmentFiles})', context) });
  const draftSource = ['drafts.ts', 'page/drafts.ts'].map(name => pageSource(name).replace(/^import .*;\n/gm, '').replace(/^export /gm, '')).join('\n');
  Object.assign(context, { beforeStop: (callback: () => Promise<void>) => { Reflect.set(context.window, 'beforeStop', callback); } }, runInNewContext('(() => {' + draftSource + '\nreturn {createDraftStore,isRecord,joinDrafts};})()', context));
  const jobSource = ['page/job-output.ts', 'page/job.ts'].map(name => pageSource(name).replace(/^import .*;\n/gm, '').replace(/^export /gm, '')).join('\n');
  Object.assign(context, runInNewContext(jobSource + '\n({createJobPage})', { ...context, atob, TextDecoder, Uint8Array }));
  const revealSource = pageSource('page/reveal.ts').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  Object.assign(context, runInNewContext(revealSource + '\n({unitsOf})', context));
  const runSource = pageSource('runs.ts').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  Object.assign(context, runInNewContext(runSource + '\n({selectTopicRows,segmentTopics,fileSegments,filingRole,isInput,placeInTopic,firstRunPart,runParts,runs,visibleText,countedMessage,shownInTopic,openWork,summarize,failedBlock,failedJob,hasRunStep,liveSource,mergePostBuckets})', context));
  const stepsSource = pageSource('steps.ts').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  Object.assign(context, runInNewContext(stepsSource + '\n({stepsOf,noticeOf,noticeText,sessionFields})', context));
  const findSource = pageSource('page/find.ts').replace(/^import .*;\n/gm, '').replace(/^export \{[^}]*\} from .*;\n/gm, '').replace(/^export /gm, '');
  Object.assign(context, { FOLD, markdownPlain, through, queueMicrotask, keys, setKey });
  const workingSource = pageSource('page/working.ts').replace(/^export /gm, '');
  Object.assign(context, runInNewContext(workingSource + '\n({dots,phase})', context));
  Object.assign(document, { fonts: { ready: { then(resolve: () => void) { if (fontsReady) resolve(); } } } });
  const fixtureSource = `
function rowsOf(seq) { return [...element('items').children].filter(row => row.dataset.seq === String(seq)); }
function rowOf(seq) {
  const rows = rowsOf(seq);
  if (rows.length === 1) return rows[0];
  if (!rows.length && !transcript.view.rows.some(row => sourceSeq(row) === seq)) {
    const fixture = harness.view(rowScope());
    if (!fixture.items.has(seq) || fixture.rows.some(row => row.seq === seq)) return;
  }
  const group = new Node(); group.children = rows; group.dataset = { seq: String(seq) }; return group;
}
function runAt(seq) { const row = transcript.view.rows.find(row => row.kind === 'run' && row.seq === seq); return row && transcript.rowEl(row.key)?.firstElementChild; }
function openRun(view) { const line = view.firstElementChild; if (line.getAttribute('aria-expanded') !== 'true') line.onclick(); return view; }
function openStep(key) { const owner=runOwnerOfKey(key); if(owner) openRun(transcript.ctx.openers.get(runFold(runKey(owner))).view); return transcript.ctx.openers.get(key)?.view; }
function renderDirty() { frame(); }
function rows() { return [...element('items').children]; }
function markedRow() { const id=element('items').getAttribute('aria-activedescendant');return id ? rows().find(row=>row.id===id) : undefined; }
function syncFixtureRows() {
  const input = fixtureState({ ...state, type: 'state' });
  const prior = harness.state;
  if (prior?.view.type === input.view.type && JSON.stringify(input) !== JSON.stringify(prior)) {
    transcript.refresh();
    for (const row of harness.apply(input)) applyRecord(row);
  }
}
function beforeFixtureFrame() {
  syncFixtureRows();
  const model = transcript.model, scope = rowScope(), entry = model.scopes.get(rowScopeKey(scope));
  if (entry && entry.pending?.request.type !== 'page' && (entry.stale || entry.list.from === entry.owned)) {
    const answer = harness.readyTop(scope, entry.stale);
    if (answer) applyPage(model, entry.pending?.id ?? beginPage(model, { type: 'top', scope }), answer);
  }
}
function frame() { beforeFixtureFrame(); transcript.frame(); }
function tick() { frame(); }
function shownTop(seq) { const key=transcript.view.messages.get(seq).find(key=>key!=='new'); return transcript.layout.tops[transcript.view.index.get(key)]+transcript.last.origin-transcript.last.top; }
function ahead(a,b) { return transcript.view.index.get(a)<transcript.view.index.get(b); }
function keysOf(seq) { return transcript.view.rows.filter(row=>sourceSeq(row)===seq).map(row=>row.key); }
function sameRowKeys(scope) { const keys = view => view.rows.filter(row=>!['unread','waiting','local-user','card','ending'].includes(row.kind)).map(row=>row.key).join(); const shown=keys(transcript.view), expected=keys(harness.view(scope)); assertFixtureRows(shown,expected);return shown===expected; }
function rowText(node) { return !node ? '' : typeof node === 'string' ? node : [node.textContent,node.innerHTML,...node.children.map(rowText)].join(' '); }
function runOwnerOfKey(key) { return runOwnerIn(harness.view(rowScope()),key); }
function runOwnerIn(view, key) { return view.rows.find(row=>row.kind==='run'&&row.steps.some(step=>sourceKey(step)===key))?.owner; }
function runOwnerOf(source) { return runOwnerOfKey(sourceKey(source)) ?? null; }
function unreadRow(seq) {
  for (const rows of [...[...transcript.model.scopes.values()].map(({ list }) => list.rows), ...[...transcript.model.threads.values()].map(thread => thread.rows)]) {
    const row = rows.find(row => row.kind === 'text' && row.item === seq);
    if (row) return isUnread(transcript.ledger, transcript.epoch, row);
  }
  return false;
}
function rowScope() { return state.view.type === 'root' && activeTopic() ? {type:'topic',topic:activeTopic()} : {type:'agent'}; }
function tailSlot() { const slot = transcript.rowEl('end'); return slot && rows().includes(slot) ? slot : { hidden: true, lastChild: undefined, children: [], contains: () => false, querySelector: () => undefined }; }
const runMarks = { get(run) {
  if (!run?.classList?.contains('transcript-run')) return undefined;
  const summary = run.children[0].children[1], known = new Map();
  const step = child => { const line = child.children[0], sum = line.children[1]; if (!known.has(child)) known.set(child, { child, sum, detail: child.children[1], time: line.children[2]?.children[1], get live() { return sum.children.some(isDots); }, get label() { return sum.children.find(node => typeof node === 'object' && /notice|agent-name|ko-run-(command|path|name)|post/.test(node.className ?? '')); } }); return known.get(child); };
  return { summary, names: summary.querySelector('.names'), get dots() { return summary.children.find(isDots); }, get steps() { return (run.children[1]?.children ?? []).filter(child => child.classList?.contains('step')).map(step); } };
} };
function lastRun() { return transcript.view.rows.filter(row => row.kind === 'run').at(-1)?.key; }
const isDots = node => node?.className === 'ko-dots';
function orderOf() { return [...harness.view(rowScope()).items.keys()]; }
function fixtureSegments(seq) {
  const context={fold:FOLD,cwd:displayPath(state.cwd,state.home),topicName};
  return transcript.view.rows.flatMap(row=>row.kind==='run'
    ?runSteps(row,transcript.ctx.details).filter(step=>step.source.seq===seq).flatMap(step=>stepSegments(step,context,'find',runFold(row.key)))
    :'item' in row&&row.item===seq?rowSegments(row,context):[]);
}
function setFixtureHistory(from, more) {
  const scope=rowScope(), key=rowScopeKey(scope), found=transcript.model.scopes.get(key);
  transcript.model.scopes.set(key,{...found,owned:from,stale:false,list:{...found?.list,scope,rows:found?.list.rows??[],from,more}});
  harness.cover(scope,from);
}
function replyEl(topic) { return transcript.rowEl('reply:' + topic)?.firstElementChild; }
function focusReply(first) { replyEl(first).onmousedown({ preventDefault() {} }); }
function replyText(first) { const field = replyEl(first); if (!field) return undefined; if (field.contains(inlineHost)) return inline.text(); const rest = field.querySelector('.ko-reply-rest'); return !rest || rest.classList.contains('ko-reply-empty') ? '' : rest.textContent; }
function fixtureStep(step) {
  const item = step.kind === 'block' ? {...step.item, kind:'assistant', blocks:[step.block]} : step.item;
  const source = step.kind === 'block' ? {kind:'block',seq:item.seq,index:0} : {kind:'item',seq:item.seq};
  const [detail] = stepsOf(() => item, [source], step.index);
  return {...detail, key:step.key ?? detail.key};
}
function run(steps, open = true) { const key = 'run:' + steps[0].key; const sources = steps.map(step => step.kind==='block'?{kind:'block',seq:step.item.seq,index:step.index}:{kind:'item',seq:step.item.seq});const rows=new Map(steps.map(step=>[step.item.seq,step.kind==='block'?{...step.item,kind:'assistant'}:step.item]));const {span,failed,aborted}=summarize(seq=>rows.get(seq),sources);const summary={failed,aborted,time:span&&{type:'span',...span}};const patch=()=>made.patch(summary,()=>steps.map(fixtureStep),false);transcript.ctx.folds.set(key,open);const made=runView(transcript.ctx,key,patch,()=>[]);patch();return made.view; }
const editor=bottomEditor;
const topicHost=createTopicHost();
let harness = createRowHarness(), bound;
const bindings = new Map(), streams = new WeakMap(), historyReads = new Map();
function projectRecord(target, record, stream, threads) {
  const pending = historyReads.get(target);
  if (record.type === 'patch' && pending && !pending.signal.aborted && record.seq < pending.before && !target.store.items.has(record.seq)) {
    pending.patches.push(record); return [];
  }
  if (record.type === 'item' && !target.hasReset && target === harness && (!switching || switching.stream !== stream)) {
    for (const row of target.apply({ type: 'reset', epoch: '', more: false, items: [] })) applyRows(transcript.model, row);
  }
  return target.apply(record, threads, () => restart(stream, true));
}
function harnessFor(view, sessionId, incoming) {
  const key = JSON.stringify([view,sessionId]);
  if (!bindings.has(key)) bindings.set(key, incoming ?? (bound?.view ? createRowHarness() : harness));
  return bindings.get(key);
}
const scopeRecord = transcript.scope;
transcript.scope = next => {
  harness = harnessFor(next.view,next.sessionId);
  bound = next;
  scopeRecord(next);
};
const stateRecord=applyState;applyState=(record,...args)=>{
  if(record.view.type==='root')topicHost.accept({...record,type:'state'});
  const target=harnessFor(record.view.id,record.sessionId), input=fixtureState({...record,type:'state'});
  const projected=JSON.stringify(target.state)===JSON.stringify(input)?[]:target.apply(input);
  stateRecord(record,...args);
  for(const row of projected)applyRecord(row);
};
let callApi = (path, body, signal) => {
  const reply=topicHost.request(path,body);
  if(!reply)return invoke(path,body,signal);
  if(reply.status!==200)return Promise.reject(new RpcError('pi session changed',{kind:'stale'}));
  for(const record of reply.records)apply(record);
  return Promise.resolve({});
};

const calls = Object.fromEntries(callNames.map(name => [name, (body, signal) => callApi('/'+name, body, signal)]));
  calls.drafts = koaDrafts.drafts; calls.draftsSave = koaDrafts.save;
  calls.rows = async ({view,sessionId,...request}, signal) => {
    const target = harnessFor(view??state.view.id,sessionId??state.sessionId);
    if (request.type === 'top') return target.rows(request);
    const stream = (view ?? state.view.id) === (widgetRoot?.view.id ?? (state.view.type === 'root' && state.view.id)) ? rootStream : childStream;
    const pending = { before: request.before, signal, patches: [] };
    historyReads.set(target, pending);
    try {
      const result = await callApi('/items',{view,sessionId,...itemRequest(request)},signal);
      const fixture = itemAnswer(result) ? (target.state?.view.type === 'root' ? normalizeItems(result) : result) : { epoch: target.store.epoch, from: 0, more: false, items: [] };
      if (signal.aborted) throw signal.reason;
      if (fixture.epoch !== target.store.epoch) return target.rows(request, fixture);
      const answer = target.rows(request, fixture, pending.patches, () => restart(stream, true));
      target.history(fixture,request.scope);
      return answer;
    } finally { if (historyReads.get(target) === pending) historyReads.delete(target); }
  };
  calls.runs = async (request,signal) => {
    const target = harnessFor(request.view ?? state.view.id, request.sessionId ?? state.sessionId);
    if (request.type === 'details') {
      const known = request.refs.map(ref => fixtureDetails(target, request.topic, ref));
      const missing = request.refs.filter((_, index) => !known[index]);
      if (missing.length && missing.length < request.refs.length) {
        const answer = await callApi('/runs', { ...request, refs: missing }, signal);
        if (answer?.type === 'details' && answer.groups.length === missing.length) {
          let index = 0;
          return { ...answer, groups: request.refs.map((ref, at) => known[at] ? { ref, steps: known[at] } : answer.groups[index++]) };
        }
        return answer;
      }
    }
    const answer = await callApi('/runs',request,signal);
    return answer?.type ? answer : target.runs(request);
  };
const fixture = fixtureMode === 'single' ? singleTopicTypedFixture([{...state,type:'state'}]) : undefined;
function fixtureMemory(record) {
  if (record.type!=='state' || record.view.type!=='root' || !record.view.id || record.topics?.length!==1 || record.topics[0].id!==fixtureTopic) return;
  if(memory)memory.scroll.positions=memory.scroll.positions.map(saved=>saved.scope.view===record.view.id?{...saved,scope:{...saved.scope,type:'root',selection:{type:'topic',topic:fixtureTopic}}}:saved);
}
let fixtureSession=state.sessionId;
function fixtureSync(){if(!fixture)return;state=fixtureState({...state,type:'state'});fixtureMemory(state);if(state.view.type==='root'&&state.sessionId!==fixtureSession){fixtureSession=state.sessionId;topics.state(state.sessionId,state.topics,state.merged);topics.show({type:'topic',topic:fixtureTopic});draft.view(draftKey(inputTarget()))}}
function fixtureUI(run){return(...args)=>{fixtureSync();return run(...args)}}
function normalizeItems(answer) { return fixture?.response({window:answer}).window ?? answer; }
function fixtureState(record) {
  if (record.type !== 'state') return record;
  if (record.view.type === 'root') return fixture?.records([{ topics: [], merged: [], ...record }])[0] ?? record;
  const { topics, merged, first, children, ...child } = record;
  return fixture?.records([child])[0] ?? child;
}
function fixtureRecord(record) {
  if (!fixture) return fixtureState(record);
  fixtureSync();
  const next=record.type==='state'?fixtureState(record):fixture.records([record])[0];fixtureMemory(next);return next;
}
if(fixture){state=fixture.records([{...state,type:'state'}])[0];topics.state(state.sessionId,state.topics,state.merged);topics.show({type:'topic',topic:fixtureTopic});const fieldInert=element('field').inert;draft.view(draftKey(inputTarget()));element('field').inert=fieldInert;transcript.scope(currentScope());for(const row of harness.apply(state))transcript.rows(row)}
let feeding=false;
const applyRecord=apply;apply=(record,...args)=>{if(feeding||'version' in record)return applyRecord(record,...args);record=fixtureRecord(record);if(record.type!=='state'&&state.view.type==='root')topicHost.accept(record);
  const target = record.type === 'state' ? harnessFor(record.view.id,record.sessionId) : harness;
  if (record.type !== 'state') syncFixtureRows();
  const projected = projectRecord(target,record,state.view.type==='root'?rootStream:childStream,args[0]);
  const itemRecord = record.type==='reset'||record.type==='item'||record.type==='patch'||record.type==='resume';
  if (!itemRecord) applyRecord(record,...args);
  for (const row of projected) applyRecord(row,...args);
  if(fixture&&record.type==='state'&&state.view.type==='root'&&activeTopic()!==fixtureTopic){topics.show({type:'topic',topic:fixtureTopic});draft.view(draftKey(inputTarget()));editor.setText(draftText(draftKey(inputTarget()))??'');rescope()}renderTopics()};
const dispatch = receive;
receive = (stream, record) => {
  if ('version' in record || record.type === 'notices') { dispatch(stream,record); return; }
  if (!streams.has(stream)) streams.set(stream,{harness:stream === rootStream ? (widgetRoot ? harnessFor(widgetRoot.view.id,widgetRoot.sessionId) : harness) : createRowHarness(), fixture:fixture && singleTopicTypedFixture()});
  const source = streams.get(stream);
  const normalized = source.fixture?.records([record])[0] ?? record;
  const incoming = normalized.type === 'state' && normalized.view.type !== 'root' ? fixtureState(normalized) : normalized;
  if (incoming.type === 'state') {
    source.harness = harnessFor(incoming.view.id,incoming.sessionId,source.bound ? undefined : source.harness);
    source.bound = true;
  }
  if (stream===rootStream && (incoming.type!=='state' || state.view.type!=='root')) topicHost.accept(incoming);
  if (source.harness === harness && incoming.type !== 'state') syncFixtureRows();
  const converted = projectRecord(source.harness,incoming,stream);
  feeding=true;
  try {
    if (!['reset','item','patch','resume'].includes(incoming.type)) dispatch(stream,incoming);
    for (const row of converted) dispatch(stream,row);
  } finally { feeding=false; }
};
function feed(...args) { return events(...args); }
function events(view, cursor, signal) {
  const source = (view === null ? rootStream : childStream).source;
  if (!source) throw Error('A feed must have a source');
  feeds.push({ view, cursor, source, get closed() { return signal.aborted; } });
  return (async function* () {
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  })();
}
function openView(record) { if (!rootStream.source) connect(); viewTo(record.view.id); receive(childStream, record); }
function viewRecord(record) { receive(childStream ?? rootStream, record); }
if(fixture){dockModel=fixtureUI(dockModel);stop=fixtureUI(stop);refreshComposer=fixtureUI(refreshComposer);renderDirty=fixtureUI(renderDirty)}
const accept=item=>apply({type:'item',item:{revision:0,at:0,final:true,...item}});
const acceptHistory=items=>{for(const item of items)accept(item)};
const activeCursor=()=>state.view.type==='job'?job.cursor():harness.store;
function fixtureDetails(target, topic, ref) {
  const item = target.store.items.get(ref.seq);
  if (!item || item.kind === 'work' || item.kind === 'digest' || item.revision !== ref.revision) return;
  return target.runs({ type: 'details', epoch: target.store.epoch, topic, refs: [ref] }).groups[0].steps;
}
const cachedDetails=transcript.ctx.details;
transcript.ctx.details=ref=> cachedDetails(ref) ?? fixtureDetails(harness, activeTopic() ?? 'all', ref);

`;
  const modules = ['page/transcript-history.ts', ...['view', 'dom', 'layout', 'scroll', 'mark', 'unread', 'row-text', 'row-run', 'row-plain', 'find', 'copy', 'engine'].map(name => 'page/transcript/' + name + '.ts')].map(name => pageSource(name).replace(/^import [^;]*;\n/gm, '').replace(/^export \{[^}]*\};?\n/gm, '').replace(/^export /gm, '')).join('\n')
    + '\n' + findSource + '\nconst WheelEvent = { DOM_DELTA_PIXEL: 0 };\n' + pageSource('page/topic-swipe.ts').replace(/^export /gm, '');
  const body = modules + source.replace(/^import [^;]*;\n/gm, "").replace('refreshComposer(); focusComposer(); void connect();', '') + fixtureSource + "\nfunction put(item) { item=fixtureRecord({type:'item',item}).item; const old=harness.store.items.get(item.seq); if(old && (item.revision===undefined || old.revision===item.revision)) item={...item,revision:old.revision+1}; accept(item); renderDirty(); return rowOf(item.seq); }\nlet agentTestSeq=10000;function agentStep(card,at,key,slots=new Map()){let seq=slots.get(key);if(seq===undefined){seq=agentTestSeq++;slots.set(key,seq)}const base={seq,revision:(harness.store.items.get(seq)?.revision??-1)+1,at,final:true};accept(card.direction==='in'?{...base,kind:'agent',...card}:{...base,kind:'assistant',stop:'stop',error:'',blocks:[{type:'tool',id:key,name:'spawn_agent',args:{text:'{}'},state:{type:'done',error:false,result:{text:'',images:[]}},agent:card}]});renderDirty();const step=sourceKey(card.direction==='in'?{kind:'item',seq}:{kind:'block',seq,index:0});openRun(transcript.ctx.openers.get(runFold(runKey(runOwnerOfKey(step)))).view);return transcript.ctx.openers.get(step).view;}";
  const hello = hostProcess === null ? '' : "\nreceive(rootStream,{type:'hello',process:" + JSON.stringify(hostProcess) + "});\n";
  return { koa, native, upload, feeds, observers, repl: (): ((code: string) => unknown) => runInNewContext("(() => {\n" + body + hello + "\nreturn code => { renderTopics(); const result=eval(code); renderTopics(); return result; };\n})()", context), context, elements, listeners, captures, windowListeners, completionResets: () => completionResets, handlers: () => handlers, replyHandlers: () => replyHandlers, prompt: () => prompt, text: () => text(), run: (code: string) => runInNewContext("{\n" + body + hello + "\n" + code + "\n}", context) };
}


function renderedTranscript(evaluate: (code: string) => unknown): unknown {
  return JSON.parse(String(evaluate(`JSON.stringify(rows().filter(row => row.dataset.seq !== undefined).map(row => {
    const worked = row.querySelector('.worked');
    return [row.dataset.key, worked ? rowText(worked).trim().replace(/ +/g, ' ') : null];
  }))`)));
}

async function assertReloadedRows(stored: unknown, live: (code: string) => unknown, label: string) {
  const fresh = await page(stored, 'raw'), evaluate = fresh.repl();
  const records = live("[{...state,type:'state'},{type:'reset',epoch:harness.store.epoch,more:false,items:sorted(harness.store)}]");
  Object.assign(fresh.context, { records });
  evaluate('for (const record of records) apply(record);renderDirty()');
  assert.deepEqual(renderedTranscript(live), renderedTranscript(evaluate), label);
}

for (const start of ['horizontal', 'short', 'vertical', 'scroller', 'zero over scroller', 'composer', 'attachment', 'pinch', 'zero with Ctrl', 'Inbox', 'child', 'topic switch'] as const) {
  test(`topic swipe: ${start}`, async () => {
    const app = await page(undefined, 'raw'), evaluate = app.repl();
    Object.assign(app.context, { records: idleTopicRecords(), swipe: { inboxActions: 0 } });
    evaluate(`for (const record of records) apply(record); showTopic(A);
      swipe.root = state; swipe.select = showTopic;
      showTopic = id => { if (id === 'all') swipe.inboxActions++; swipe.select(id); };`);
    const scroller = start === 'scroller' || start === 'zero over scroller';
    const leaf = app.context.document.createElement('span');
    const ancestor = app.context.document.createElement(scroller ? 'pre' : 'div');
    ancestor.append(leaf);
    if (scroller) {
      ancestor.scrollWidth = 640;
      ancestor.clientWidth = 320;
      const style = app.context.getComputedStyle;
      Object.assign(app.context, { getComputedStyle: (node: typeof ancestor) => ({ ...style(node), overflowX: node === ancestor ? 'auto' : 'visible' }) });
    }
    if (start === 'composer') ancestor.classList.add('ko-draft');
    if (start === 'attachment') { ancestor.id = 'composer'; leaf.classList.add('attach-chip'); }
    const wheel = (timeStamp: number, x: number, y = 0, path: unknown[] = [], ctrlKey = false) =>
      app.windowListeners.get('wheel')?.({ deltaMode: 0, deltaX: x, deltaY: y, timeStamp, ctrlKey, composedPath: () => path });
    if (start === 'Inbox') evaluate("swipe.select('all')");
    if (start === 'child') evaluate("state = {...state, view: {type: 'subagent', id: 'child', path: []}}");
    if (start === 'horizontal') {
      wheel(0, -42, 4);
      assert.equal(evaluate('activeTopic()'), A);
      wheel(10, -42, 4);
      assert.equal(evaluate('topics.shown().type'), 'all', 'the swipe opens the Inbox');
      evaluate('swipe.select(A)');
      wheel(20, -100);
      assert.equal(evaluate('activeTopic()'), A, 'the same burst cannot act again');
      assert.equal(evaluate('swipe.inboxActions'), 1);
    } else {
      wheel(0, start.startsWith('zero') ? 0 : start === 'vertical' ? -5 : -35, start === 'vertical' ? 45 : 0,
        scroller || start === 'composer' || start === 'attachment' ? [leaf, ancestor] : [], start === 'pinch' || start === 'zero with Ctrl');
      if (start === 'topic switch') {
        assert.equal(evaluate('swipe.select(B); activeTopic()'), B);
        assert.equal(evaluate('swipe.select(A); activeTopic()'), A);
      }
      wheel(20, start === 'short' ? -44 : -100);
      assert.equal(evaluate('swipe.inboxActions'), 0, `${start} does not open the Inbox`);
      assert.equal(evaluate('state.view.type'), start === 'child' ? 'subagent' : 'root');
      assert.equal(evaluate('topics.shown().type'), start === 'Inbox' ? 'all' : 'topic');
      evaluate('state = swipe.root; swipe.select(A)');
    }
    wheel(220, -90);
    assert.equal(evaluate('topics.shown().type'), 'all', 'a new swipe after a 200 ms gap opens the Inbox');
    assert.equal(evaluate('swipe.inboxActions'), start === 'horizontal' ? 2 : 1);
  });
}

const childState = `const {topics, merged, ...common} = records[0];
  const child = {...common, sessionId:'child', view:{id:'agent',type:'subagent',path:[...common.view.path,{id:'agent',type:'agent',name:'child'}]}}`;
const lastSelect = (app: Awaited<ReturnType<typeof page>>) => app.native.selects.at(-1);
const shownRecord = (records: FixtureRecord[], id: TopicId) => {
  const root = records[0];
  assert.ok(root?.type === 'state' && 'topics' in root);
  const topic = root.topics.find(row => row.id === id);
  assert.ok(topic);
  return { id: 'topic/' + id, title: topicTitle(topic.name), colour: topic.colour };
};

test('each view calls select with its record and writes no record=', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl(), records = addressedTopicRecords();
  Object.assign(app.context, { records });
  evaluate(`const [root, reset] = records; apply({...root, sessionFile:'/saved'}); apply(reset); renderDirty()`);
  assert.deepEqual(lastSelect(app), { id: '' });
  evaluate("showTopic('bbbbbbbb'); renderDirty()");
  assert.deepEqual(lastSelect(app), shownRecord(records, B));
  assert.equal(app.context.location.searchParams.get('record'), null);
  evaluate(childState + `; viewTo('agent'); childStream.source.take(child); childStream.source.take({type:'reset',epoch:'child',items:[],more:false}); renderDirty()`);
  assert.deepEqual(lastSelect(app), { id: 'topic/bbbbbbbb/a/child' });
  assert.equal(app.context.location.searchParams.get('view'), 'agent');
  evaluate(`hiddenRoot({...records[0], sessionFile:'/saved', children: []}); renderDirty()`);
  assert.equal(lastSelect(app), undefined);
  assert.equal(app.native.selects.length, 4);
  evaluate(`const {topics, merged, ...common} = records[0];
    applyState({...common, view:{id:'job',type:'job',record:'job-record',path:records[0].view.path,job:{id:'job',name:'build',command:'make',service:false,startedAt:1,place:{type:'mac'},log:'/tmp/job',state:{type:'running'}}}}); renderDirty()`);
  assert.deepEqual(lastSelect(app), { id: 'job-record' });
  assert.equal(app.context.location.searchParams.get('view'), 'job');
  assert.equal(app.context.location.searchParams.get('record'), null);
});

test('a shown archived topic is selected with its id, title, colour and unread label, and a new post changes the label', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl(), records = addressedTopicRecords();
  const archived = records.map(record => record.type === 'state' && 'topics' in record
    ? { ...record, sessionFile: '/saved', topics: record.topics.map(row => row.id === B ? { ...row, archived: true } : row) } : record);
  Object.assign(app.context, { records: archived });
  evaluate(`for (const record of records) apply(record);
    apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'bbbbbbbb',at:0,count:2,first:3,newest:3}]});
    showTopic('bbbbbbbb'); renderDirty()`);
  assert.deepEqual(lastSelect(app), { ...shownRecord(records, B), label: '2' });
  evaluate(`apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'bbbbbbbb',at:0,count:3,first:3,newest:4}]}); renderDirty()`);
  assert.deepEqual(lastSelect(app), { ...shownRecord(records, B), label: '3' });
});

test('a topic name with a control character is selected with its clean title', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  const records = addressedTopicRecords().map(record => record.type === 'state' && 'topics' in record
    ? { ...record, topics: record.topics.map(row => row.id === B ? { ...row, name: 'fix\tx\r' } : row) } : record);
  Object.assign(app.context, { records });
  evaluate("apply(records[0]); apply(records[1]); showTopic('bbbbbbbb'); renderDirty()");
  assert.equal(lastSelect(app)?.title, 'fix x');
});

test('a pick in a failed session selects and settles', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl(), records = addressedTopicRecords();
  Object.assign(app.context, { records });
  evaluate("apply(records[0]); apply(records[1]); showTopic(A); renderDirty(); apply({...records[0], life:{type:'failed',at:1,message:'x'}}); renderDirty()");
  let settled = false;
  void app.native.pick('topic/bbbbbbbb').then(() => { settled = true; });
  evaluate('renderDirty()');
  await scheduler.yield();
  assert.deepEqual(lastSelect(app), shownRecord(records, B));
  assert.equal(settled, true);
});

test('a session switch selects undefined while the new session starts', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl(), records = addressedTopicRecords();
  Object.assign(app.context, { records });
  evaluate(`connect(); window.ready = {...records[0], sessionFile:undefined}; rootStream.source.take(window.ready);
    rootStream.source.take(records[1]); showTopic(A); renderDirty()`);
  assert.deepEqual(lastSelect(app), shownRecord(records, A));
  evaluate("rootStream.source.take({...window.ready, sessionId:'next-session', life:{type:'starting'}, topics:[], children:[]}); rootStream.source.take({type:'reset', epoch:'next', items:[], more:false}); renderDirty()");
  assert.equal(evaluate('state.sessionId'), 'next-session');
  assert.equal(lastSelect(app), undefined);
});

test('a return from a child selects the topic only when its older rows show, also in a hidden document', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  const records = addressedTopicRecords().map(record => record.type === 'reset' ? { ...record, more: true, items: record.items.map(item => ({ ...item, seq: item.seq + 200, ...(item.kind === 'work' && { through: item.through + 200 }) })) } : record);
  let release: ((value: object) => void) | undefined;
  Object.assign(app.context, { records });
  app.context.rpc = (path?: string) => path === '/items' ? new Promise(resolve => { release = resolve; }) : Promise.resolve({});
  evaluate("apply(records[0]); apply(records[1]); showTopic(A); renderDirty(); pick('topic/bbbbbbbb/a/child')");
  evaluate(childState + `; childStream.source.take(child); childStream.source.take({type:'reset',epoch:'child',items:[],more:false}); renderDirty();
    transcript.restore({scope:{view:records[0].view.id, sessionId:records[0].sessionId, type:'root', selection:{type:'topic',topic:B}}, anchor:{key:'u100',seq:100,offset:0}})`);
  assert.equal(evaluate('state.view.id'), 'agent');
  const count = app.native.selects.length;
  let settled = false;
  const picked = app.native.pick('topic/bbbbbbbb').then(record => { settled = true; return record; });
  app.context.document.hidden = true;
  evaluate('renderDirty()');
  await scheduler.yield();
  assert.equal(evaluate("element('transcript').style.visibility"), 'hidden');
  assert.equal(app.native.selects.length, count);
  assert.equal(settled, false);
  assert.ok(release);
  release({ epoch: evaluate('transcript.epoch'), from: 0, more: false, items: [{ kind: 'user', seq: 100, revision: 0, at: 1, final: true, topic: B, text: 'Old', images: [], attachments: [] }] });
  assert.deepEqual(await picked, shownRecord(records, B));
  assert.equal(evaluate("element('transcript').style.visibility"), '');
});

test('a pick switches root topics locally and subscribes only to the child view', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  const result = evaluate(`stateRecord(records[0]);const requests=[];
    callApi=async(path,body)=>{requests.push([path,body]);return {}};
    pick('topic/bbbbbbbb');const picked=activeTopic();
    pick('');const cleared=topics.shown().type;
    pick('topic/bbbbbbbb/a/child');
    JSON.stringify({picked,cleared,requests,views:feeds.map(source=>source.view)})`);
  assert.deepEqual(JSON.parse(String(result)), {
    picked: B, cleared: 'all', requests: [], views: ['agent'],
  });
});

test('a live root switch keeps the previous record until the next view commits', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl(), records = addressedTopicRecords();
  Object.assign(app.context, { records });
  evaluate(`connect(); window.ready = {...records[0], sessionFile:undefined}; rootStream.source.take(window.ready);
    rootStream.source.take(records[1]); pick('topic/bbbbbbbb'); renderDirty()`);
  assert.deepEqual(lastSelect(app), shownRecord(records, B));
  const count = app.native.selects.length;
  evaluate("rootStream.source.take({...window.ready, life:{type:'switching'}}); renderDirty()");
  assert.equal(app.native.selects.length, count);
  evaluate("rootStream.source.take({...window.ready, sessionId:'next-session'}); rootStream.source.take({type:'reset', epoch:'next', items:[], more:false}); renderDirty()");
  assert.deepEqual(lastSelect(app), { id: '' });
});

test('a pick switches the view and its promise settles when the view shows', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl(), records = addressedTopicRecords();
  Object.assign(app.context, { records });
  evaluate("for (const record of records) apply(record); showTopic(A); renderDirty()");
  const painted = () => ({ record: lastSelect(app)?.id,
    alpha: evaluate("!!transcript.rowEl('u6')?.isConnected"), beta: evaluate("!!transcript.rowEl('u3')?.isConnected") });
  assert.deepEqual(painted(), { record: 'topic/aaaaaaaa', alpha: true, beta: false });
  let settled = false;
  const picked = app.native.pick('topic/bbbbbbbb').then(record => { settled = true; return record; });
  await scheduler.yield();
  assert.deepEqual(painted(), { record: 'topic/aaaaaaaa', alpha: true, beta: false });
  assert.equal(settled, false);
  evaluate('renderDirty()');
  assert.deepEqual(painted(), { record: 'topic/bbbbbbbb', alpha: false, beta: true });
  assert.deepEqual(await picked, shownRecord(records, B));
});

test('a topic frame reports its record while history keeps the anchor landing', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl(), records = addressedTopicRecords();
  Object.assign(app.context, { records });
  evaluate(`apply({...records[0],sessionFile:'/saved'}); apply(records[1]); showTopic(A); renderDirty()`);
  let requested: string | null = null;
  Object.assign(app.context, {
    rpc(_path: string, init?: { body?: string }) {
      requested = JSON.parse(init?.body ?? '{}').topic;
      return new Promise(() => {});
    },
  });
  evaluate(`element('scroll').scrollTop=0;
    const beta=transcript.model.scopes.get(B);
    beta.list={...beta.list,more:true};
    pick('topic/bbbbbbbb'); renderDirty()`);
  assert.equal(requested, B);
  assert.equal(evaluate('transcript.scroll.mode.kind'), 'landing');
  assert.equal(evaluate("element('transcript').style.visibility"), '');
  assert.equal(evaluate("!!transcript.rowEl('u3')?.isConnected"), true);
  assert.deepEqual(lastSelect(app), shownRecord(records, B));
});

test('a topic switch writes topic= before its select, with no wait', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  const { setTimeout } = app.context;
  app.context.setTimeout = (callback, delay) => callback.name === 'flushLocation' ? undefined : setTimeout(callback, delay);
  evaluate(`apply({...records[0],sessionFile:'/saved'}); apply(records[1]); renderDirty()`);
  const written: (string | null)[] = [], push = app.native.selects.push.bind(app.native.selects);
  app.native.selects.push = (...records) => { written.push(app.context.location.searchParams.get('topic')); return push(...records); };
  evaluate("showTopic('bbbbbbbb'); renderDirty()");
  evaluate("showTopic('all'); renderDirty()");
  assert.deepEqual(written, [B, 'all']);
});

test('topic changes write the location in their frame but anchor changes wait', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  evaluate(`const root = {...records[0], sessionFile:'/saved'}; apply(root); apply(records[1]);
    pick('topic/bbbbbbbb'); renderDirty()`);
  assert.equal(app.context.location.searchParams.get('topic'), B, 'the pick reaches the URL before the timer');
  evaluate("showTopic('all'); renderDirty()");
  assert.equal(app.context.location.searchParams.get('topic'), 'all');

  let pending: (() => void) | undefined;
  const setTimeout = app.context.setTimeout;
  app.context.setTimeout = (callback, delay) => {
    if (callback.name !== 'flushLocation') return setTimeout(callback, delay);
    assert.equal(delay, 500);
    pending = callback;
  };
  evaluate(`const saved = new URLSearchParams(location.search);
    saved.set('at', JSON.stringify({key:'u1',seq:1,offset:8}));
    history.replaceState(history.state,'','/?'+saved);
    writeLocation(true);`);
  assert.equal(app.context.location.searchParams.get('at'), '{"key":"u1","seq":1,"offset":8}');
  assert.ok(pending);
  pending();
  assert.equal(app.context.location.searchParams.get('at'), '{"key":"title:aaaaaaaa","offset":0}');
});

test('the held early pick wins over the saved selection at the first ready state', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw');
  const evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  const result = evaluate(`const ready=records[0];const requests=[];
    callApi=async(path,body)=>{requests.push([path,body]);return {}};
    pick('topic/aaaaaaaa');pick('topic/bbbbbbbb');
    const early=requests.splice(0);
    stateRecord({...ready,life:{type:'starting'}});
    const starting=requests.splice(0);
    stateRecord(ready);frame();const first=activeTopic();
    stateRecord(ready);frame();
    JSON.stringify({early,starting,ready:requests,first,next:activeTopic()})`);
  assert.deepEqual(JSON.parse(String(result)), { early: [], starting: [], ready: [], first: B, next: B });
  assert.deepEqual(app.feeds.map(feed => feed.view), []);
});

test('an early pick survives a ready state that does not list it yet', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl(), records = addressedTopicRecords();
  Object.assign(app.context, { records });
  evaluate(`const ready = {...records[0], sessionFile:'/saved'};
    pick('topic/bbbbbbbb');
    apply({...ready, topics:ready.topics.filter(row => row.id !== 'bbbbbbbb'), children:[]}); renderDirty()`);
  assert.deepEqual(app.native.selects, []);
  evaluate(`apply({...records[0], sessionFile:'/saved'}); renderDirty()`);
  assert.deepEqual(app.native.selects, [shownRecord(records, B)]);
});

test('a seeded page does not select a saved topic while it waits for its listing', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw', true, undefined, undefined, 'topic/bbbbbbbb');
  const records = addressedTopicRecords(), [root] = records;
  Object.assign(app.context, { ready: { ...root, sessionFile: '/saved' } });
  const evaluate = app.repl();
  evaluate("apply({...ready, life:{type:'starting'}}); renderDirty()");
  assert.deepEqual(app.native.selects, []);
  evaluate(`apply({...ready, topics:ready.topics.filter(row => row.id !== 'bbbbbbbb'), children:[]}); renderDirty()`);
  assert.deepEqual(app.native.selects, []);
  evaluate('apply(ready); renderDirty()');
  assert.deepEqual(app.native.selects, [shownRecord(records, B)]);
});

test('the page starts in ko.selected', async () => {
  const app = await page(null, 'raw', true, undefined, undefined, 'topic/bbbbbbbb'), records = addressedTopicRecords();
  Object.assign(app.context, { records });
  const evaluate = app.repl();
  evaluate('apply(records[0]); renderDirty()');
  assert.equal(evaluate('activeTopic()'), B);
  assert.deepEqual(app.native.selects, [shownRecord(records, B)]);
});

test('an unlisted seed selects nothing', async () => {
  const app = await page(null, 'raw', true, undefined, undefined, 'topic/unlisted');
  Object.assign(app.context, { records: addressedTopicRecords() });
  const evaluate = app.repl();
  evaluate('apply(records[0]); apply(records[1]); renderDirty()');
  assert.equal(evaluate('topics.shown().type'), 'all');
  assert.deepEqual(app.native.selects, []);
  evaluate("showTopic('all'); renderDirty()");
  assert.deepEqual(app.native.selects, [{ id: '' }]);
});

test('a pending pick applies when the hidden root lists it', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl(), records = addressedTopicRecords();
  Object.assign(app.context, { records });
  evaluate(`const [root, reset] = records, {topics, merged, ...common} = root;
    connect(); const source = rootStream.source;
    const deliver = (source, record) => source.take(record);
    deliver(source, {...root, topics:topics.filter(row => row.id !== 'aaaaaaaa')});
    deliver(source, reset);
    pick('topic/bbbbbbbb/a/child');
    const child = {...common, sessionId:'child', view:{id:'agent',type:'subagent',path:[...root.view.path,{id:'agent',type:'agent',name:'child'}]}};
    deliver(childStream.source, child);
    deliver(childStream.source, {type:'reset',epoch:'child',items:[],more:false});
    pick('topic/aaaaaaaa');`);
  assert.equal(evaluate('state.view.id'), 'agent');
  evaluate('rootStream.source.take(records[0]); renderDirty()');
  assert.deepEqual(lastSelect(app), shownRecord(records, A));
});

test('a held pick\'s cancel selects the shown view', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  evaluate("apply(records[0]); renderDirty()");
  const before = app.context.location.href;
  evaluate("pick('topic/unlisted'); renderDirty()");
  assert.deepEqual(app.native.selects, [{ id: '' }]);
  evaluate("showTopic('all'); renderDirty()");
  assert.deepEqual(app.native.selects, [{ id: '' }, { id: '' }]);
  assert.equal(app.context.location.href, before);
});

test('the user\'s own topic switch cancels a pending pick', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  const result = evaluate(`const ready = records[0];
    pick('topic/bbbbbbbb');
    apply({...ready, topics:ready.topics.filter(row => row.id !== 'bbbbbbbb'), children:[]});
    showTopic('all'); apply(ready); activeTopic()`);
  assert.notEqual(result, B);
});

test('a title change during a held pick or a pending switch calls no select', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl(), records = addressedTopicRecords();
  Object.assign(app.context, { records });
  evaluate("apply(records[0]); apply(records[1]); showTopic(A); renderDirty()");
  assert.deepEqual(lastSelect(app), shownRecord(records, A));
  const count = app.native.selects.length;
  evaluate(`window.renamed = {...records[0], topics: records[0].topics.map(row => ({...row, name: 'Renamed'}))};
    pick('topic/unlisted'); apply(window.renamed); renderDirty()`);
  assert.equal(app.native.selects.length, count);
  evaluate("pick('topic/bbbbbbbb/a/child'); apply({...window.renamed, dialogs: []}); renderDirty()");
  assert.equal(app.native.selects.length, count);
});

test('a second pick does not select the old view while its child loads', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  evaluate('apply(records[0]); renderDirty()');
  const count = app.native.selects.length;
  evaluate("pick('topic/unlisted')");
  const picked = app.native.pick('topic/bbbbbbbb/a/child');
  evaluate('writeLocation(true); flushLocation(); renderDirty()');
  assert.equal(app.native.selects.length, count, 'the old view must not be selected during the child switch');
  evaluate(childState + `; viewRecord(child); viewRecord({type:'reset',epoch:'child',items:[],more:false}); renderDirty()`);
  assert.deepEqual(await picked, { id: 'topic/bbbbbbbb/a/child' });
  assert.equal(app.context.location.searchParams.get('view'), 'agent');
});

test('ending a hold selects after writing the new topic to the URL', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl(), records = addressedTopicRecords();
  Object.assign(app.context, { records });
  evaluate("apply({...records[0],sessionFile:'/saved'}); renderDirty()");
  const written: (string | null)[] = [], push = app.native.selects.push.bind(app.native.selects);
  app.native.selects.push = (...selects) => { written.push(app.context.location.searchParams.get('topic')); return push(...selects); };
  evaluate("apply(records[1]); pick('topic/unlisted'); showTopic('aaaaaaaa'); renderDirty()");
  assert.deepEqual(lastSelect(app), shownRecord(records, A));
  assert.deepEqual(written, [A]);
});

test('a child visit that supersedes a seed does not restore the saved topic on return', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw', true, undefined, undefined, 'topic/unlisted');
  const evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  evaluate(`const [root] = records;
    apply(root); viewTo('agent');
    const {topics, merged, ...common} = root;
    applyState({...common, sessionId:'child', view:{id:'agent',type:'subagent',path:[...root.view.path,{id:'agent',type:'agent',name:'child'}]}});
    returnToRoot();`);
  assert.equal(evaluate('topics.shown().type'), 'all');
});

test('the hidden root canceling a pick selects the visible job', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  evaluate(`const [root] = records;
    apply(root); renderDirty(); pick('topic/unlisted');
    const {topics, merged, ...common} = root;
    applyState({...common, view:{id:'job',type:'job',record:'job-record',path:root.view.path,job:{id:'job',name:'build',command:'make',service:false,startedAt:1,place:{type:'mac'},log:'/tmp/job',state:{type:'running'}}}}); renderDirty()`);
  assert.deepEqual(app.native.selects, [{ id: '' }]);
  assert.equal(app.context.location.searchParams.get('view'), null);
  evaluate("hiddenRoot({...records[0],sessionId:'new-session'}); flushLocation(); renderDirty()");
  assert.deepEqual(lastSelect(app), { id: 'job-record' });
  assert.equal(app.context.location.searchParams.get('view'), 'job');
});

test('a canceled pick cannot open a child in a new root session', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  evaluate(`const [root] = records;
    pick('topic/bbbbbbbb/a/child');
    apply({...root,children:[]}); apply({...root,sessionId:'new-session'});`);
  assert.deepEqual(app.feeds.map(source => source.view), []);
});

test('the last early pick wins over a saved child and runs once', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw');
  app.context.location.search = '?view=stale';
  Object.assign(app.context, { records: addressedTopicRecords() });
  const evaluate = app.repl();
  evaluate(`pick('');pick('topic/bbbbbbbb/a/child');
    const [root, reset]=records;
    connect(); const source=rootStream.source;
    source.take({...root,life:{type:'starting'}});
    if(feeds.length!==1)throw Error('Opening before ready');
    source.take(root);source.take(reset);
    source.take(root);`);
  assert.deepEqual(app.feeds.map(source => source.view), [null, 'agent']);
  assert.equal(evaluate('topics.shown().type'), 'all');
});

test('a pending pick wins over a view= child', async () => {
  const app = await page(null, 'raw');
  app.context.location.search = '?view=agent';
  Object.assign(app.context, { records: addressedTopicRecords() });
  const evaluate = app.repl();
  evaluate(`const ready = records[0];
    pick('topic/bbbbbbbb');
    apply({...ready, topics:ready.topics.filter(row => row.id !== 'bbbbbbbb')}); apply(ready)`);
  assert.equal(evaluate('activeTopic()'), B);
});

test('a pick of the shown topic cancels a switch to a child', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl(), records = addressedTopicRecords();
  Object.assign(app.context, { records });
  evaluate(`apply(records[0]);apply(records[1]);pick('topic/bbbbbbbb');renderDirty();
    pick('topic/bbbbbbbb/a/child');`);
  const picked = app.native.pick('topic/bbbbbbbb');
  evaluate('renderDirty()');
  assert.deepEqual(app.feeds.map(source => source.closed), [true]);
  assert.equal(evaluate('switching'), undefined);
  assert.equal(evaluate('activeTopic()'), B);
  assert.deepEqual(await picked, shownRecord(records, B));
});

for (const saved of [true, false] as const) test(`a child view restores from view= with memory=${saved}`, async () => {
  const app = await page(saved ? { scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] } : null, 'raw'), records = addressedTopicRecords();
  app.context.location.search = '?view=agent';
  Object.assign(app.context, { records });
  const evaluate = app.repl();
  evaluate(`const [root, reset]=records;apply({...root,sessionFile:'/saved'});apply(reset);frame();flushLocation();renderDirty();`);
  assert.equal(app.context.location.searchParams.get('view'), 'agent');
  assert.deepEqual(app.native.selects, []);
  evaluate(childState + `; childStream.source.take(child);
    childStream.source.take({type:'reset',epoch:'child',items:[],more:false});
    flushLocation(); renderDirty();`);
  assert.equal(evaluate('state.view.id'), 'agent');
  assert.equal(app.context.location.searchParams.get('view'), 'agent');
  assert.deepEqual(app.native.selects, [{ id: 'topic/bbbbbbbb/a/child' }]);
  evaluate('returnToRoot();flushLocation();renderDirty()');
  assert.equal(app.context.location.searchParams.get('view'), null);
  assert.deepEqual(lastSelect(app), saved ? shownRecord(records, B) : { id: '' });
});

test('an unknown saved view starts on All', async () => {
  const app = await page(null, 'raw');
  app.context.location.search = '?view=missing';
  Object.assign(app.context, { records: addressedTopicRecords() });
  const evaluate = app.repl();
  evaluate(`apply({...records[0],sessionFile:'/saved'});flushLocation();renderDirty()`);
  assert.equal(app.feeds.length, 0);
  assert.equal(evaluate('topics.shown().type'), 'all');
  assert.equal(app.context.location.searchParams.get('view'), null);
  assert.deepEqual(app.native.selects, [{ id: '' }]);
});

test('root session and shown topic are written to the location without replacing memory', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate('for(const record of records)apply(record.type === "state" ? {...record,sessionFile:"/saved/session.jsonl"} : record);renderDirty();flushLocation()');
  assert.equal(app.context.location.searchParams.get('session'), '/saved/session.jsonl');
  evaluate('window.topicsShown.onShow("bbbbbbbb");renderDirty();flushLocation()');
  assert.equal(app.context.location.searchParams.get('topic'), B);
  assert.equal(app.context.history.state, null);
});

test('query restoration selects the shown topic and retains an unloaded message anchor', async () => {
  const app = await page(null, 'raw');
  const anchor = { key: 't100.0', seq: 100, offset: -23 };
  app.context.location.search = new URLSearchParams({ session: '/saved', topic: B, at: JSON.stringify(anchor) }).toString();
  const requests: { before?: number; topic?: string }[] = [];
  const evaluate = app.repl(); Object.assign(app.context, { records: idleTopicRecords().map(record => record.type === 'reset' ? { ...record, more: true, items: record.items.map(item => ({ ...item, seq: item.seq + 200, ...(item.kind === 'work' && { through: item.through + 200 }) })) } : record), rpc: (_path: string, init?: { body?: string }) => { requests.push(JSON.parse(init?.body ?? '{}')); return new Promise(() => {}); } });
  evaluate('const root=records.find(record=>record.type==="state");apply({...root,sessionFile:"/saved",life:{type:"starting"},topics:[]});for(const record of records)apply(record.type === "state" ? {...record,sessionFile:"/saved"} : record);renderDirty()');
  assert.equal(evaluate('activeTopic()'), B);
  assert.equal(evaluate("JSON.stringify(transcript.memory().positions.find(saved=>saved.scope.type==='root'&&saved.scope.selection.type==='topic'&&saved.scope.selection.topic===activeTopic())?.anchor)"), JSON.stringify(anchor), 'the shown topic keeps the unloaded anchor');
  assert.equal(evaluate("transcript.scroll.mode.kind"), 'landing');
  assert.ok(requests.some(request => request.before !== undefined && request.topic === B), 'the landing loads the history of its anchor: ' + JSON.stringify(requests));
});

test('history topic selection takes precedence over query restoration', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw');
  app.context.location.search = new URLSearchParams({ session: '/saved', topic: B, at: 'following' }).toString();
  const evaluate = app.repl(); Object.assign(app.context, { records: idleTopicRecords() });
  evaluate('for(const record of records)apply(record.type === "state" ? {...record,sessionFile:"/saved"} : record);renderDirty()');
  assert.equal(evaluate('activeTopic()'), A);
});

test('topic menus use the native event only on listed topics and individual children in both lists', async () => {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const compiled = await build({
    stdin: { contents: "export {mountTopics} from './page/topics.tsx';export {flushSync} from 'react-dom'", resolveDir: root },
    bundle: true, write: false, format: 'iife', globalName: 'widget', jsx: 'automatic',
    alias: { react: root + '../webview/ui/node_modules/react', 'react-dom': root + '../webview/ui/node_modules/react-dom' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const app = await page(null, 'raw'), { document, Node, window } = app.context;
  Object.assign(app.context, { queueMicrotask, navigator: { userAgent: '' } });
  Object.assign(window, { document, HTMLIFrameElement: class {} });
  Object.assign(app.context.ResizeObserver.prototype, { disconnect() {} });
  const proto = Node.prototype, set = proto.setAttribute;
  Object.assign(proto, {
    nodeType: 1, ownerDocument: document, appendChild: proto.append, removeEventListener() {}, getContext() { return null; },
    setAttribute(this: InstanceType<typeof Node>, name: string, value: string) {
      if (name === 'class') this.className = value;
      set.call(this, name, value);
    },
    closest(this: InstanceType<typeof Node>, selector: string) {
      for (let node: InstanceType<typeof Node> | undefined = this; node; node = node.parent) {
        for (const part of selector.split(',')) {
          const simple = part.trim();
          if (simple.startsWith('.') ? node.classList.contains(simple.slice(1)) : node.tagName === simple.toUpperCase()) return node;
        }
      }
      return null;
    },
  });
  runInNewContext(compiled.outputFiles[0].text, app.context);
  for (const form of ['wide', 'narrow']) {
    const host = new Node(), events = new EventTarget(), seen: unknown[] = [];
    Object.assign(host, { addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
    const topics = runInNewContext('widget.mountTopics(host,new Node(),new Node(),createTopicOrder())', Object.assign(app.context, { host }));
    const kids = Array.from({ length: 7 }, (_, i) => ({ id: 'kid' + i, status: i ? 'ended' : 'works', name: 'child', depth: 0, time: '' }));
    const row = { type: 'listed', id: A, name: 'Alpha', colour: 0, archived: false, kids };
    topics.render({ form, agent: 'koa', rows: [row, { ...row, id: B, name: 'Beta' }, { type: 'provisional', id: 'cccccccc' }], current: A, now: new Date(),
      focus() {}, onShow() { assert.fail('navigation'); }, onChild() { assert.fail('navigation'); },
      onTopicContextMenu(event: Event, topic: unknown) { seen.push(event, topic); },
      onChildContextMenu(event: Event, id: string) { seen.push(event, id); },
    });
    const dispatch = (target: InstanceType<typeof Node> | undefined, type = 'contextmenu') => {
      assert.ok(target, type);
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'target', { value: target });
      runInNewContext('widget.flushSync(sendEvent)', Object.assign(app.context, { sendEvent: () => events.dispatchEvent(event) }));
      return event;
    };
    if (form === 'narrow') dispatch(host.querySelector('.ko-topics-line-open'), 'click');
    const names = host.querySelectorAll('.ko-topic-name');
    const alpha = names.find(node => node.textContent === 'Alpha'); assert.ok(alpha);
    const topic = dispatch(alpha), kid = dispatch(host.querySelector('.ko-topic-kid-name'));
    assert.strictEqual(seen[0], topic);
    assert.strictEqual(seen[1], row);
    assert.strictEqual(seen[2], kid);
    assert.equal(seen[3], 'kid0');
    dispatch(host.querySelector('.ko-topic-all'));
    dispatch(names.find(node => node.textContent === 'New topic'));
    dispatch(host.querySelector('.ko-topic-dots')?.firstElementChild);
    dispatch(alpha.parent?.querySelector('.ko-topic-act'));
    dispatch(host.querySelector('.ko-topic-kid-more'));
    dispatch(alpha, 'dblclick');
    dispatch(host.querySelector('.ko-topic-edit'));
    assert.equal(seen.length, 4);
    topics.render(undefined);
  }
});

test('native topic menus bind actions to the root and discard stale choices', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl(), records = addressedTopicRecords();
  const root = records[0]; assert.ok(root.type === 'state' && 'topics' in root);
  const binding = { view: root.view.id, sessionId: root.sessionId };
  const requests: unknown[] = [];
  Object.assign(app.context, { records, rpc: async (path: string, options: { body: string }) => {
    if (path === '/topicsArchive' || path === '/childClose') requests.push([path, JSON.parse(options.body)]);
    return {};
  } });
  evaluate(`for(const record of records)apply(record);renderDirty();${childState};
    viewTo('agent');childStream.source.take(child);childStream.source.take({type:'reset',epoch:'child',items:[],more:false});renderDirty();
    window.openTopic=()=>window.topicsShown.onTopicContextMenu(click,window.topicsShown.rows.find(row=>row.id===A));
    window.openKid=()=>window.topicsShown.onChildContextMenu(click,'agent')`);
  assert.equal(evaluate('state.sessionId'), 'child');
  const open = (action: string, title?: string) => {
    const click = new Event('contextmenu', { cancelable: true }), choice = Promise.withResolvers<string | null>();
    Object.assign(app.context, { click });
    let selected: string | undefined;
    if (title) Object.assign(app.context.window.ko, { contextMenu(event: Event, items: { id: string; title: string }[]) {
      assert.equal(event, click); assert.ok(event.defaultPrevented);
      selected = items[0].id;
      assert.deepEqual(JSON.parse(JSON.stringify(items)), [{ id: selected, title }]);
      return choice.promise;
    } });
    const done = evaluate(action);
    assert.equal(click.defaultPrevented, !!title);
    assert.equal(!!selected, !!title);
    return async (answer: string | null = selected ?? null) => { choice.resolve(answer); await done; };
  };
  const topic = 'window.openTopic()', kid = 'window.openKid()';
  open(topic); open(kid);
  await open(topic, 'Archive Topic')(null);
  await open(kid, 'Close')('archive');
  assert.deepEqual(requests, []);
  await open(topic, 'Archive Topic')();
  await open(kid, 'Close')();
  assert.deepEqual(requests.splice(0), [
    ['/topicsArchive', { ...binding, topic: A, archived: true, exact: true }],
    ['/childClose', { ...binding, record: 'topic/bbbbbbbb/a/child', child: 'agent' }],
  ]);
  const restore = () => evaluate('hiddenRoot(records[0]);renderDirty()');
  evaluate("hiddenRoot({...records[0],children:[{id:'job-record',view:'job',kind:'job',name:'test',state:'working',topic:A}]});renderDirty()");
  await open("window.topicsShown.onChildContextMenu(click,'job')", 'Close')();
  assert.deepEqual(requests.splice(0), [['/childClose', { ...binding, record: 'job-record', child: 'job' }]]);
  restore();
  const archive = open(topic, 'Archive Topic');
  evaluate('hiddenRoot({...records[0],topics:records[0].topics.map(row=>({...row,archived:row.id===A}))});renderDirty()');
  await archive();
  await open(topic, 'Unarchive Topic')();
  assert.deepEqual(requests.splice(0), [['/topicsArchive', { ...binding, topic: A, archived: false, exact: true }]]);
  restore();
  for (const change of ["sessionId:'other'", "view:{...widgetRoot.view,id:'other'}", "life:{type:'starting'}", "topics:widgetRoot.topics.filter(row=>row.id!==A),merged:[[A,B]]"]) {
    const choose = open(topic, 'Archive Topic');
    evaluate('setWidgetRoot({...widgetRoot,' + change + '})');
    open(topic);
    await choose(); restore();
  }
  for (const change of ["id:'elsewhere'", "view:'another'", "kind:'job'", 'topic:A']) {
    const choose = open(kid, 'Close');
    evaluate('setWidgetRoot({...widgetRoot,children:[{...widgetRoot.children[0],' + change + '}]})');
    open(kid);
    await choose(); restore();
  }
  assert.deepEqual(requests, []);
  assert.equal(evaluate('state.sessionId'), 'child');
  for (const kind of ['stale', 'view_gone']) {
    app.context.rpc = async () => rpcFailure({ message: 'Old root', data: { kind } });
    await open(kid, 'Close')();
    assert.equal(evaluate('alertText'), '');
  }
  app.context.rpc = async () => { throw Error('Cannot archive'); };
  await open(topic, 'Archive Topic')();
  assert.equal(evaluate('alertText'), 'Cannot archive');
  const late = Promise.withResolvers<never>();
  app.context.rpc = () => {
    evaluate("setWidgetRoot({...widgetRoot,sessionId:'other'});setAlert('New root')");
    return late.promise;
  };
  const done = open(kid, 'Close')();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(evaluate('alertText'), 'New root');
  late.reject(Error('Cannot close'));
  await done;
  assert.equal(evaluate('alertText'), 'New root');
});

test('the topics widget switches drafts and wires rename archive and merge routes', async () => {
  const app=await page({scroll:{positions:[]},topics: [[session, { type: 'topic', topic: A }]]},'raw'),evaluate=app.repl();
  Object.assign(app.context,{records:idleTopicRecords()});evaluate('for(const record of records)apply(record);renderDirty();editor.setText("Alpha draft");window.topicsShown.onShow("bbbbbbbb");renderDirty()');
  assert.equal(evaluate('activeTopic()'),B);assert.equal(evaluate('editor.text()'),'');
  assert.equal(evaluate('document.getElementById("dock").dataset.topicColour'),'1');
  evaluate('editor.setText("Beta draft");window.topicsShown.onShow("aaaaaaaa");renderDirty()');
  assert.equal(evaluate('editor.text()'),'Alpha draft');
  const calls: unknown[]=[];Object.assign(app.context,{rpc:async(path:string,options:{body:string})=>{calls.push([path,JSON.parse(options.body)]);return{}}});
  evaluate('window.topicsShown.onName("aaaaaaaa","Renamed");window.topicsShown.onArchive("bbbbbbbb",true);window.topicsShown.onMerge("bbbbbbbb","aaaaaaaa")');
  assert.deepEqual(calls,[['/topicsName',{view:'00000000-0000-7000-8000-000000000001',sessionId:session,topic:A,name:'Renamed'}],['/topicsArchive',{view:'00000000-0000-7000-8000-000000000001',sessionId:session,topic:B,archived:true,exact:true}],['/topicsMerge',{view:'00000000-0000-7000-8000-000000000001',sessionId:session,from:B,into:A}]]);
  assert.equal(evaluate('editor.hasFocus()'),true);
});
test('topic titles link to Inbox and the Inbox title names the agent', async () => {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const compiled = await build({
    stdin: { contents: `
      import {mountTopics} from './page/topics.tsx';import {createTopicOrder} from '../webview/ui/topic-row.ts';
      const host={ownerDocument:{createElement:()=>({})}},inbox={},topics=mountTopics(host,{},inbox,createTopicOrder()),row={type:'listed',id:'aaaaaaaa',name:'Alpha',colour:0,archived:false,unread:2,turn:{since:0,from:0},waiting:false,queued:false,kids:[]};
      const all='all',model={rows:[row],current:row.id,inboxHref:'?topic=all',agent:'Build review',form:'wide',focus(){},onShow(){},onName(){},onArchive(){},onMerge(){},onDrag(){}};
      topics.render(model);const wide=host.html;
      topics.render({...model,rows:[{type:'provisional',id:row.id}]});const provisional=host.html;
      topics.render({...model,current:all});const fresh=host.html,agent=inbox.html;
      topics.render({...model,current:all,form:'narrow'});const narrow=host.html;
      topics.render(undefined);globalThis.markup={wide,provisional,fresh,agent,narrow,absent:host.html};
    `, resolveDir: root },
    bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
    alias: { react: root + '../webview/ui/node_modules/react', 'react-dom': root + '../webview/ui/node_modules/react-dom' },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'static-roots', setup(builder) {
      builder.onLoad({ filter: /react-dom\/client\.js$/ }, () => ({
        contents: "import {renderToStaticMarkup} from 'react-dom/server';export const createRoot=host=>({render:tree=>{host.html=renderToStaticMarkup(tree)}})", resolveDir: root,
      }));
      builder.onResolve({ filter: /^(?:.*\/)?react-dom$/ },  args => args.importer.endsWith('/page/topics.tsx') ? { path: args.path, namespace: 'static-portals' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'static-portals' }, () => ({
        contents: "import {renderToStaticMarkup} from 'react-dom/server';export const flushSync=work=>work();export const createPortal=(tree,host)=>{host.html=renderToStaticMarkup(tree);return null}", resolveDir: root,
      }));
    } }],
  });
  const markup = runInNewContext(compiled.outputFiles[0].text + ';markup', { require: createRequire(import.meta.url), process, TextEncoder, TextDecoder, queueMicrotask, setImmediate, clearImmediate, setTimeout, clearTimeout, Buffer });
  assert.match(markup.wide, /class="ko-topics-line ko-topic-title" data-topic-colour="0"/);
  assert.match(markup.wide, /aria-label="Inbox" title="Inbox".*class="ko-topic-chevron".*Build review.*<span class="ko-topics-line-name" title="Alpha">Alpha<\/span>/);
  assert.doesNotMatch(markup.wide, /<button[^>]*class="ko-topics-line/);
  assert.match(markup.provisional, /aria-label="Inbox".*<span class="ko-topics-line-name" title="New topic">New topic<\/span>/);
  assert.doesNotMatch(markup.fresh, /ko-topics-line/);
  assert.match(markup.agent, /class="ko-topics-line ko-agent-title".*title="@Build review">@Build review/);
  assert.equal(markup.narrow, '');
  assert.doesNotMatch(markup.narrow, /<a /);
  assert.equal(markup.absent, '');
});
test('a turn that ends before the next frame hides the work line instead of showing the stale open steps', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  const records = scenarios.topics('/tmp/topics-fixture').open.map(record => record.type === 'state' ? { ...record, dialogs: [] } : record);
  Object.assign(app.context, { records });
  evaluate('for(const record of records)apply(record);renderDirty();renderDirty()');
  assert.equal(evaluate('workHost.hidden'), false);
  evaluate("apply({...state,type:'state',turn:undefined})");
  assert.equal(evaluate('workHost.hidden'), true);
});
test('C4 a switch from a working agent to a job view clears the work line', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  const records = scenarios.topics('/tmp/topics-fixture').open.map(record => record.type === 'state' ? { ...record, dialogs: [] } : record);
  Object.assign(app.context, { records });
  evaluate('for(const record of records)apply(record);renderDirty();renderDirty()');
  assert.equal(evaluate('workHost.hidden'), false);
  evaluate("apply({...state,type:'state',view:{id:'job',type:'job',path:[],record:'r',job:{id:'job',name:'build',command:'make',service:false,startedAt:1,place:{type:'mac'},log:'/tmp/job',state:{type:'running'}}}});apply({type:'job-reset',view:'job',epoch:'ejob',start:0,end:0,data:''})");
  assert.equal(evaluate('state.view.type'), 'job');
  assert.equal(evaluate('workHost.hidden'), true);
});
test('a child opens its own stream; root stays live and return is local', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  evaluate(`const [root,reset]=records;connect();
    const deliver=(stream,record)=>stream.source.take(record);
    deliver(rootStream,root);deliver(rootStream,reset);viewTo('agent');
    const {topics,merged,...common}=root;
    const child={...common,sessionId:'child',view:{id:'agent',type:'subagent',path:[...root.view.path,{id:'agent',name:'agent',type:'agent'}]}};
    deliver(childStream,child);deliver(rootStream,{...root,name:'Updated root'});
    Object.assign(window,{deliver,child});`);
  assert.deepEqual([evaluate('state.name'), evaluate("element('items').inert")], ['Updated root', true]);
  evaluate(`const {deliver}=window;
    deliver(childStream,{type:'reset',epoch:'child',more:false,items:[]});
    deliver(rootStream,{type:'item',item:{seq:100,revision:0,kind:'assistant',at:10,final:false,topic:'bbbbbbbb',stop:'',error:'',blocks:[]}});
    deliver(rootStream,{type:'patch',seq:100,baseRevision:0,revision:1,final:true,stop:'stop',error:'',blocks:[{index:0,block:{type:'text',text:'Root reply'}}]});
    deliver(rootStream,{type:'unread',epoch:records[1].epoch,topics:[{topic:'bbbbbbbb',at:0,count:1,first:100,newest:10}]});`);
  assert.equal(evaluate('state.view.id'), 'agent');
  assert.equal(evaluate("element('items').inert"), false);
  assert.equal(evaluate("topicUnread().get('bbbbbbbb')"), 1);
  assert.equal(evaluate('harness.store.items.has(100)'), false);
  assert.equal(evaluate("renderDirty();keysOf(100).join()"), '');
  evaluate('returnToRoot()');
  assert.equal(evaluate('harness.store.items.get(100)?.revision'), 1);
  assert.equal(evaluate("showTopic(B);renderDirty();keysOf(100).join()"), 't100.0');
  assert.deepEqual(app.feeds.map(source => source.closed), [false, true]);
});

test('unrelated chrome cannot reopen a displayed child during a switch', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  evaluate(`const [root,reset]=records;apply(root);apply(reset);
    openView({...root,sessionId:'a',view:{type:'subagent',id:'a',path:root.view.path}});viewRecord({...reset,epoch:'a'});
    viewTo('b');viewRecord({...root,sessionId:'b',view:{type:'subagent',id:'b',path:root.view.path}});`);
  const before = app.feeds.length;
  app.captures.get('click')?.({ composedPath: () => [app.context.document.body], preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(app.feeds.length, before);
  assert.equal(evaluate('switching.stream.view'), 'b');
});

test('a superseded or ended child cannot change the next view', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  evaluate(`apply(records[0]);apply(records[1]);connect();viewTo('a');`);
  const first = app.feeds[1], late = first.source.take, error = first.source.end;
  evaluate("viewTo('b')");
  assert.equal(late?.({ type: 'reset', epoch: 'a', items: [] }), false); error?.();
  assert.equal(first.closed, true);
  assert.equal(evaluate('switching.stream.view'), 'b');
  app.feeds[2].source.take({ type: 'view_gone', view: 'b', parent: 'root' });
  assert.deepEqual(app.feeds.map(source => source.closed), [false, true, true]);
  assert.equal(evaluate('switching'), undefined);
  assert.equal(evaluate('state.view.type'), 'root');
});
for (const outcome of ['handled', 'failed'] as const) test(`a parked root clears its waiting row when a send is ${outcome}`, async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  let release: ((response: object) => void) | undefined;
  app.context.rpc = async (path?: string) => {
    assert.equal(path, '/prompt');
    return new Promise(resolve => { release = resolve; });
  };
  evaluate(`const [root, reset]=records;
    for (const record of records) apply(record); apply({...state, turn:{since:1,from:0,topics:[]}});renderDirty();
    focusReply(A);inline.setText('pending');window.sent=send(activeBinding());renderDirty();
    window.leave=()=>{ openView({...root,sessionId:'child',view:{id:'agent',type:'subagent',path:[...root.view.path,{id:'agent',name:'agent',type:'agent'}]}});viewRecord({type:'reset',epoch:'child',items:[],more:false}); };
    window.back=()=>{returnToRoot();renderDirty();}`);
  assert.equal(evaluate("transcript.view.rows.some(row=>row.kind==='waiting')"), true);
  evaluate('window.leave()');
  assert.ok(release);
  release((outcome === 'handled' ? ({ disposition: 'handled', row: false, action: { type: 'none' } }) : rpcFailure({})));
  await evaluate('window.sent');
  evaluate('window.back()');
  assert.equal(evaluate('state.view.type'), 'root');
  assert.equal(evaluate("transcript.view.rows.some(row=>row.kind==='waiting')"), false);
});
test('removing a queued prompt while parked clears its root request', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  let requests = 0, release: ((response: object) => void) | undefined;
  app.context.rpc = async (path?: string) => {
    assert.equal(path, '/queueRemove');
    requests++;
    return new Promise(resolve => { release = resolve; });
  };
  evaluate(`const [initial,reset]=records, root={...initial,queue:{steering:[{id:'one',text:'Original',topic:'aaaaaaaa',attachments:[]}],followUp:[]}};
    for(const record of records)apply(record);apply(root);renderDirty();
    window.remove=()=>transcript.mounted.get('sone').view.el.querySelector('.waiting-remove');window.remove().onclick();
    openView({...initial,sessionId:'child',view:{id:'agent',type:'subagent',path:[...root.view.path,{id:'agent',name:'agent',type:'agent'}]}});
    viewRecord({type:'reset',epoch:'child',items:[],more:false});
    window.back=()=>{returnToRoot();renderDirty();}`);
  assert.equal(requests, 1);
  assert.ok(release); release({});
  await new Promise<void>(resolve => setImmediate(resolve));
  evaluate('window.back();window.remove().onclick()');
  assert.equal(requests, 2);
  release({});
});
test('removing a local queued prompt before its queue report clears it while parked', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  let requests = 0, release: ((response: object) => void) | undefined;
  app.context.rpc = async (path?: string) => {
    if (path === '/prompt') return { disposition: 'queued' };
    assert.equal(path, '/queueRemove');
    requests++;
    return new Promise(resolve => { release = resolve; });
  };
  await evaluate(`const [initial]=records, root={...initial,turn:{since:1,from:0,topics:[]}};
    for(const record of records)apply(record);apply(root);renderDirty();
    pick('aaaaaaaa');bottomEditor.setText('discard this');send(activeBinding())`);
  evaluate(`renderDirty();element('items').querySelector('.waiting-remove').onclick();
    window.removed=[...transcript.ctx.removals.values()][0];
    openView({...state,sessionId:'child',view:{id:'agent',type:'subagent',path:[...state.view.path,{id:'agent',name:'agent',type:'agent'}]}});
    viewRecord({type:'reset',epoch:'child',items:[],more:false});
    window.back=()=>{returnToRoot();renderDirty();}`);
  assert.equal(requests, 1);
  assert.ok(release); release({});
  await evaluate('window.removed');
  evaluate('window.back()');
  assert.equal(evaluate("transcript.view.rows.some(row=>row.kind==='waiting')"), false);
  assert.equal(evaluate('bottomEditor.text()'), '');
});
test('returning from a finished job hides the Open link in a retained row', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`const [initial,reset]=records, root={...initial,jobs:['j']};
    for(const record of records)apply(record);apply(root);renderDirty();
    const link=jobOpen(transcript.ctx,{id:'j',name:'build',log:'/tmp/log',service:false});window.link=link;
    element('items').querySelector('.row').append(link);
    document.querySelectorAll=selector=>selector==='[data-job]'?element('items').querySelectorAll('*').filter(node=>node.dataset.job!==undefined):[];
    openView({...initial,view:{type:'job',id:'j',record:'r',path:[...root.view.path,{id:'j',name:'build',type:'job'}],job:{id:'j',name:'build',command:'make',service:false,startedAt:1,place:{type:'mac'},log:'/tmp/log',state:{type:'running'}}}});
    viewRecord({type:'job-reset',view:'j',epoch:'job',start:0,end:0,data:''});
    hiddenRoot({...root,jobs:[]});returnToRoot();renderDirty();`);
  assert.equal(evaluate('element("items").contains(window.link)'), true);
  assert.equal(evaluate('window.link.hidden'), true);
});
test('each stream reconnects with its own cursor and a pending child reconnects cold', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  const retries: (() => void)[] = [], timeout = app.context.setTimeout;
  app.context.setTimeout = (callback, delay) => { if (delay === 200) { retries.push(callback); return; } return timeout(callback, delay); };
  evaluate(`const [root,reset]=records, {topics,merged,...common}=root;
    const deliver=(stream,record)=>stream.source.take(record);
    const child={...common,sessionId:'child',view:{id:'agent',type:'subagent',path:[...root.view.path,{id:'agent',name:'agent',type:'agent'}]}};
    Object.assign(window,{deliver,child});connect();deliver(rootStream,root);deliver(rootStream,reset);
    viewTo('agent');deliver(childStream,child);childStream.source.end();`);
  retries.shift()?.();
  const source = (index: number) => app.feeds[index];
  assert.equal(source(2).cursor, null);
  evaluate(`const {deliver,child}=window;deliver(childStream,child);
    deliver(childStream,{type:'reset',epoch:'agent-epoch',more:false,items:[{...records[1].items[0],seq:0,final:false}]});
    window.versions=[transcript.root.model.version,transcript.model.version];
    rootStream.source.end();childStream.source.end();`);
  retries.shift()?.(); retries.shift()?.();
  const versions: number[] = JSON.parse(String(evaluate('JSON.stringify(window.versions)')));
  assert.deepEqual([source(3).view, { ...source(3).cursor }], [null, { epoch: 'topics', version: versions[0] }]);
  assert.deepEqual([source(4).view, { ...source(4).cursor }], ['agent', { epoch: 'agent-epoch', version: versions[1] }]);
  evaluate(`window.deliver(childStream,{type:'resume',epoch:'agent-epoch',version:window.versions[1]})`);
  assert.equal(evaluate('transcript.model.version'), versions[1]);
  evaluate(`const {child,deliver}=window;viewTo('job');
    const job= {name:'tail',command:'true',service:false,startedAt:1,place:{type:'mac'},log:'/tmp/log'};
    deliver(childStream,{...child,view:{id:'job',type:'job',record:'job-record',path:[...child.view.path,{id:'job',name:'tail',type:'job'}],job}});
    deliver(childStream,{type:'job-reset',view:'job',epoch:'bytes',start:100,end:104,data:'b2sKWA=='});
    childStream.source.end();`);
  retries.shift()?.();
  assert.deepEqual([source(6).view, { ...source(6).cursor }], ['job', { epoch: 'bytes', after: 104 }]);
});
test('topic actions return focus after a pointer gesture or a show, not a keyboard archive', () => {
  const source = readFileSync(new URL('./page/topics.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('type Model ='), source.indexOf('  const list =')) + '\nreturn callbacks; }';
  for (const ending of ['pointerup', 'pointercancel', 'click', 'dragend', 'drop']) {
    const hostEvents = new Map<string, (event?: unknown) => void>(), documentEvents = new Map<string, () => void>();
    let focused = 0;
    const effects: (() => unknown)[] = [];
    const context = { useState: () => [undefined, () => {}], useRef: (current: unknown) => ({ current }), useLayoutEffect: (effect: () => unknown) => effects.push(effect), document: { addEventListener: (type: string, handler: () => void) => documentEvents.set(type, handler) } };
    const callbacks = runInNewContext(stripTypeScriptTypes(body) + '\nTopicsView', context)({ model: { rows: [], focus: () => focused++, onShow() {}, onArchive() {} }, host: { addEventListener: (type: string, handler: (event?: unknown) => void) => hostEvents.set(type, handler) }, slot: { addEventListener() {} }, register() {}, order: { hold() {} } });
    for (const effect of effects) effect();
    callbacks.onArchive('topic', true, 'keyboard'); assert.equal(focused, 0, 'Keyboard archive keeps focus');
    const start = hostEvents.get('pointerdown'); assert.ok(start); start();
    callbacks.onArchive('topic', false); assert.equal(focused, 0, 'A pointer action waits for the gesture to end');
    const end = documentEvents.get(ending); assert.ok(end); end(); assert.equal(focused, 1, ending + ' returns focus');
    callbacks.onShow('topic'); assert.equal(focused, 2, 'Showing a topic returns focus');
    callbacks.onCloseName(); assert.equal(focused, 3, 'Cancelling a pointer rename returns focus');
  }
});
test('the widget hands focused controls back to the composer',async()=>{
  const app=await page({scroll:{positions:[]},topics: [[session, { type: 'topic', topic: A }]]},'raw'),evaluate=app.repl();Object.assign(app.context,{records:idleTopicRecords()});evaluate(`for(const record of records)apply(record);window.control=document.createElement('button');window.control.focus();window.topicsShown.onShow('bbbbbbbb')`);assert.equal(evaluate('editor.hasFocus()'),true);
});
test('a pending Alpha send cannot move Beta after a widget switch and another send',async()=>{
  const app=await page({scroll:{positions:[]},topics: [[session, { type: 'topic', topic: A }]]},'raw'),evaluate=app.repl();Object.assign(app.context,{records:idleTopicRecords()});evaluate('rendered=()=>Promise.resolve();for(const record of records)apply(record);renderDirty();editor.setText("Alpha pending")');
  const calls:string[]=[],answers:((value:object)=>void)[]=[];Object.assign(app.context,{rpc:async(path:string,options:{body:string})=>{assert.equal(path,'/prompt');calls.push(JSON.parse(options.body).topic);return new Promise(resolve=>answers.push(resolve))}});
  const alpha=evaluate('send(activeBinding())');evaluate('window.topicsShown.onShow("bbbbbbbb");editor.setText("Beta pending")');const beta=evaluate('send(activeBinding())');
  assert.deepEqual(calls,[A,B]);evaluate('renderDirty();window.betaMode=JSON.stringify(transcript.scroll.mode)');
  answers[0]({disposition:'started'});await alpha;
  assert.equal(evaluate('activeTopic()'),B);assert.equal(evaluate('editor.text()'),'');evaluate('renderDirty()');assert.equal(evaluate('JSON.stringify(transcript.scroll.mode)===window.betaMode'),true);
  answers[1]({disposition:'queued'});await beta;
});
test('Control Tab cycles live topics and new topic without opening or focusing the widget',async()=>{
  const app=await page({scroll:{positions:[]},topics: [[session, { type: 'topic', topic: A }]]},'raw'),evaluate=app.repl();Object.assign(app.context,{records:idleTopicRecords()});evaluate('for(const record of records)apply(record);applyState({...state,topics:state.topics.map(row=>({...row,archived:row.id==="cccccccc"}))});editor.focus()');
  const key=app.listeners.get('keydown');assert.ok(key);
  const press=(shiftKey=false)=>key({key:'Tab',ctrlKey:true,shiftKey,preventDefault(){},target:app.prompt()});
  const ids:string[]=JSON.parse(String(evaluate('JSON.stringify(window.topicsShown.rows.filter(row=>!row.archived).map(row=>row.id))'))),from=ids.indexOf(A);
  press();assert.equal(evaluate('activeTopic()'),ids[from+1]??undefined);
  press();assert.equal(evaluate('activeTopic()'),undefined);press();assert.equal(evaluate('activeTopic()'),A);
  press(true);assert.equal(evaluate('activeTopic()'),undefined);press(true);assert.equal(evaluate('activeTopic()'),B);assert.equal(evaluate('editor.hasFocus()'),true);
});
test('Command-Shift-N goes to the new-topic composer from every view, keeps drafts and respects the guards', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  evaluate(`for(const record of records)apply(record);renderDirty();editor.focus();editor.setText('Alpha draft')`);
  const press = (event: Record<string, unknown> = {}) => {
    let prevented = false;
    app.listeners.get('keydown')?.({ key: 'N', code: 'KeyN', metaKey: true, shiftKey: true, target: app.context.document.activeElement, preventDefault() { prevented = true; }, ...event });
    evaluate('renderDirty()');
    return prevented;
  };
  const inNewTopic = () => evaluate("state.view.type==='root'&&allTopics()&&bottomEditor.hasFocus()&&!topicWalking");
  assert.equal(press({ key: 'n', shiftKey: false, ctrlKey: true, metaKey: false }), false, 'Control-N stays the editor line move');
  assert.equal(evaluate('activeTopic()'), A);
  for (const modifiers of [{ ctrlKey: true }, { altKey: true }, { shiftKey: false }, { isComposing: true }, { key: 'j', code: 'KeyN' }]) {
    assert.equal(press(modifiers), false); assert.equal(evaluate('activeTopic()'), A);
  }
  assert.equal(press(), true); assert.equal(inNewTopic(), true);
  assert.equal(evaluate('editor.text()'), '', 'the new-topic composer shows its own draft');
  evaluate("editor.setText('New draft');showTopic(A)"); assert.equal(evaluate('editor.text()'), 'Alpha draft');
  assert.equal(press({ key: 'Т' }), true, 'a non-ASCII layout matches by code'); assert.equal(evaluate('editor.text()'), 'New draft');
  evaluate("document.body.focus();window.mode=JSON.stringify(transcript.scroll.mode);window.shows=0;const show=topics.show;topics.show=(...args)=>{window.shows++;return show(...args)}");
  assert.equal(press(), true); assert.equal(inNewTopic(), true);
  assert.equal(evaluate('window.shows===0&&JSON.stringify(transcript.scroll.mode)===window.mode'), true, 'an Inbox already shown only takes the focus');
  evaluate("fieldHost.focus()"); assert.equal(evaluate('mainMarked()'), true);
  assert.equal(press(), true); assert.equal(inNewTopic(), true); assert.equal(evaluate('mainMarked()'), false, 'the main mark goes');
  evaluate("element('items').focus()"); assert.equal(evaluate('rowsActive()'), true);
  assert.equal(press(), true); assert.equal(inNewTopic(), true); assert.equal(evaluate('rowMode()'), false, 'the rows give the focus back');
  evaluate("showTopic(A);renderDirty();element('items').focus()"); assert.equal(press(), true); assert.equal(inNewTopic(), true);
  evaluate(`showTopic(A);{const [root]=records;const {topics:_t,merged:_m,...common}=root;viewTo('agent');applyState({...common,sessionId:'child',view:{id:'agent',type:'subagent',path:[...root.view.path,{id:'agent',type:'agent',name:'child'}]}})}`);
  assert.equal(evaluate('state.view.type'), 'subagent');
  assert.equal(press(), true); assert.equal(inNewTopic(), true);
  evaluate(`showTopic(A);{const [root]=records;const {topics:_t,merged:_m,...common}=root;applyState({...common,view:{id:'job',type:'job',record:'job-record',path:root.view.path,job:{id:'job',name:'build',command:'make',service:false,startedAt:1,place:{type:'mac'},log:'/tmp/job',state:{type:'running'}}}})}document.body.focus()`);
  assert.equal(evaluate('state.view.type'), 'job');
  assert.equal(press(), true); assert.equal(inNewTopic(), true);
  for (const [guard, undo] of [["state={...state,dialogs:[{id:'q',method:'confirm',title:'Go?'}]}", 'state={...state,dialogs:[]}'], ["pickerModel={kind:'thinking',choices:[],current:[],anchor:{left:0,top:0,bottom:0},search:''}", 'pickerModel=undefined'], ["sessionPicker='list'", "sessionPicker='closed'"], ["state={...state,edit:{editor:'nano',pane:'p'}}", 'state={...state,edit:undefined}'], ["document.body.append(node('div',undefined,'lightbox'))", "document.querySelector('.lightbox').remove()"]]) {
    evaluate(`showTopic(A);${guard}`);
    assert.equal(press(), true); assert.equal(evaluate('activeTopic()'), A, guard);
    evaluate(undo);
  }
});
test('topic drops cannot insert text in the composer but external text can', async () => {
  const app = await page({scroll:{positions:[]},topics: [[session, { type: 'topic', topic: A }]]}, 'raw'), evaluate = app.repl();
  Object.assign(app.context, {records: idleTopicRecords()});
  evaluate(`for(const record of records)apply(record);renderDirty();editor.setText('draft');window.topicsShown.onDrag('bbbbbbbb')`);
  const event = { dataTransfer: { files: [], items: [], types: ['text/plain'], getData: () => B, dropEffect: 'copy' }, preventDefault() { prevented = true; } };
  let prevented = false;
  const drop = () => { if (!app.handlers()?.drop(event)) evaluate(`editor.insert('bbbbbbbb')`); };
  drop();
  assert.equal(app.text(), 'draft');
  assert.equal(prevented, true);
  assert.equal(event.dataTransfer.dropEffect, 'none');
  prevented = false; event.dataTransfer.dropEffect = 'copy';
  assert.equal(app.handlers()?.dragover?.(event), true);
  assert.equal(prevented, true);
  assert.equal(event.dataTransfer.dropEffect, 'none');
  evaluate(`element('items').ondrop({target:element('items'),preventDefault(){throw Error('blank space must not take drop')}});window.topicsShown.onDrag(undefined)`);
  drop();
  assert.equal(app.text(), 'draftbbbbbbbb');
});
test('widget derivation is deferred and does not run for typing or unchanged frames',async()=>{
  const app=await page({scroll:{positions:[]},topics: [[session, { type: 'topic', topic: A }]]},'raw'),evaluate=app.repl();Object.assign(app.context,{records:idleTopicRecords()});evaluate(`for(const record of records)apply(record);frame();frame();renderTopics();window.derived=0;const ordered=topics.ordered;topics.ordered=(...args)=>{window.derived++;return ordered(...args)};editor.setText('typing');editor.setText('typing more');frame();frame()`);assert.equal(evaluate('window.derived'),0);
});
function addressedTopicRecords(): FixtureRecord[] {
  return idleTopicRecords().map(record => record.type === 'state' && 'topics' in record
    ? { ...record, topics: record.topics.map(row => ({ ...row, record: 'topic/' + row.id })), children: [{ id: 'topic/bbbbbbbb/a/child', view: 'agent', kind: 'agent', name: 'child', state: 'idle', topic: B }] } : record);
}
function idleTopicRecords(): FixtureRecord[] {
  return scenarios.topics('/tmp/topics-fixture').open.map(record => record.type === 'state'
    ? { ...record, turn: undefined, dialogs: [], queue: { steering: [], followUp: [] } }
    : record.type === 'reset' ? { ...record, items: record.items.map((item): WireItem => item.kind === 'assistant' && !item.final
      ? { kind: 'work', seq: item.seq, through: item.seq, id: 2, at: item.at, revision: item.revision + 1, final: true, role: 'terminal',
        summary: { failed: false, aborted: false } } : item) } : record);
}
test('the working chip names its topic in both chats', async () => {
  for (const topic of [A, B]) {
    const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: topic }]] }, 'raw'), evaluate = app.repl();
    const records = scenarios.topics('/tmp/topics-fixture').open.map(record => record.type === 'state' ? { ...record, dialogs: [] } : record);
    Object.assign(app.context, { records });
    evaluate('for(const record of records)apply(record);renderDirty();renderDirty()');
    assert.equal(evaluate('workHost.hidden'), false);
    const work = String(evaluate('state.turn.topics[0]'));
    const waiting = String(evaluate(`harness.view({type:'topic',topic:${JSON.stringify(topic)}}).work.topic`));
    assert.equal(evaluate("window.workShown.topics[0].id"), work);
    assert.equal(evaluate("window.workShown.topics[0].name"), evaluate(`topicName('${work}')`));
    assert.equal(evaluate("window.workShown.topics[0].colour"), evaluate(`topicColour('${work}')`));
    evaluate("apply({...state,dialogs:[{id:'00000000-0000-4000-8000-000000000009',title:'Go?',method:'confirm'}]});renderDirty()");
    assert.equal(evaluate('workHost.hidden'), true, 'a waiting question hides the line');
    if (topic === A) {
      evaluate(`openView({...state,type:'state',sessionId:'child',turn:undefined,dialogs:[],view:{id:'child',type:'subagent',path:[{id:state.view.id,name:'root',type:'agent'},{id:'child',name:'child',type:'agent'}]}});
        viewRecord({type:'reset',epoch:'child',items:[],more:false});renderDirty()`);
      assert.equal(evaluate("state.view.type"), 'subagent');
      assert.equal(evaluate('window.topicsShown.rows.filter(row=>row.waiting).map(row=>row.id).join()'), waiting);
    }
  }
});
test('the working chip keeps host order through a partial reset and a state-only update', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`const root = records.find(record=>record.type==='state'), C = 'cccccccc';
    const turn = { since: 1, from: 0, topics: [A, B, C] };
    apply({...root,turn,topics:[...root.topics.filter(row=>row.id!==C),{id:C,name:'Gamma',colour:2,archived:true,at:1}]});
    apply({type:'reset',epoch:'mid-turn',more:true,items:[{kind:'assistant',seq:101,revision:0,at:101,topic:A,final:false,stop:'',error:'',blocks:[{type:'thinking',text:'Still working'}]}]});
    renderDirty();renderDirty()`);
  const names = () => JSON.parse(String(evaluate('JSON.stringify(window.workShown.topics.map(topic=>topic.name))')));
  assert.deepEqual(names(), ['Alpha', 'Beta', 'Gamma']);
  evaluate("apply({...state,turn:{...state.turn,topics:['cccccccc',A,B,'dddddddd']}});renderDirty()");
  assert.deepEqual(names(), ['Gamma', 'Alpha', 'Beta', 'New topic']);
  assert.equal(evaluate("window.workShown.topics.at(-1).colour"), 'new');
});
test('the work line names the target of a post through a topic alias', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  const records = scenarios.topics('/tmp/topics-fixture').open.map(record => record.type === 'state' ? { ...record, dialogs: [] } : record);
  Object.assign(app.context, { records, target: A, into: B });
  evaluate(`for(const record of records)apply(record);renderDirty();renderDirty();apply({...state,merged:[[target,into]],topics:state.topics.filter(topic=>topic.id!==target)});apply({type:'item',item:{kind:'assistant',seq:8,at:state.turn.since+1,revision:0,final:false,stop:'',error:'',blocks:[{type:'tool',id:'post',name:'post_message',args:{text:JSON.stringify({topic:target}),cut:0},post:{type:'name',name:target},state:{type:'running'}}]}});renderDirty();renderDirty()`);
  assert.equal(evaluate("window.workShown.steps.find(step=>step.name==='post')?.summary"), 'Beta');
});
test('retopic changes the loaded projection and a merge switches', async () => {
  const scenario = scenarios.topics('/tmp/topics-fixture'), app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { topicRecords: scenario.open, topicMove: scenario.steps[0], topicMerge: scenario.steps[1] });
  evaluate('for(const record of topicRecords)apply(record);renderDirty()');
  assert.deepEqual(JSON.parse(String(evaluate(`JSON.stringify([...harness.view({type:'topic',topic:A}).items.keys()])`))), [0, 1, 2, 6, 7]);
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:A})"), true);
  await evaluate('rendered=()=>Promise.resolve();for(const record of topicMove.records)apply(record);transcriptHistory.earlier()');
  evaluate('renderDirty()');
  assert.deepEqual(JSON.parse(String(evaluate(`JSON.stringify([...harness.view({type:'topic',topic:A}).items.keys()])`))), [2, 6, 7]);
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:A})"), true);
  assert.deepEqual(evaluate('harness.store.items.get(0).topic'), B);
  evaluate('for(const record of topicMerge.records)apply(record);renderDirty()');
  assert.deepEqual(evaluate('activeTopic()'), B);
  assert.deepEqual(JSON.parse(String(evaluate(`JSON.stringify([...harness.view({type:'topic',topic:B}).items.keys()])`))), [0, 1, 2, 3, 4, 6, 7]);
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:B})"), true);
});
test('topic titles track scrolling and restored topic positions', async () => {
  const fixture = await flowPage(), { app, evaluate } = fixture;
  fixture.monitor.enabled = false;
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate("for(const record of records)apply(record);showTopic('aaaaaaaa')"); fixture.settle();
  const scrolled = () => evaluate("element('topics').classList.contains('ko-topics-scrolled')");
  fixture.reader(0);
  assert.equal(scrolled(), false);
  fixture.reader(50);
  assert.equal(scrolled(), true);
  fixture.reader(0);
  assert.equal(scrolled(), false);
  fixture.reader(50);
  evaluate("showTopic('bbbbbbbb')"); fixture.settle(); fixture.reader(0);
  for (const [topic, top] of [[A, 50], [B, 0]] as const) {
    evaluate(`showTopic('${topic}');frame();frame()`);
    assert.equal(fixture.top(), top);
    assert.equal(scrolled(), top > 0, 'The restored position updates before a browser scroll event');
  }
});
test('an emptied topic switches with its draft and lands on the moved turn', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for(const record of records)apply(record);renderDirty();window.originalOrder=window.topicsShown.rows.map(row=>row.id);editor.setText('Alpha draft');apply({type:'item',item:{kind:'retopic',seq:20,revision:0,at:1,final:true,ranges:[[0,1],[4,5]],topic:'bbbbbbbb'}});applyState({...state,topics:state.topics.filter(row=>row.id!=='aaaaaaaa'),merged:[['aaaaaaaa','bbbbbbbb']]})`);
  assert.equal(evaluate('activeTopic()'), B);
  assert.equal(evaluate('editor.text()'), 'Alpha draft');
  evaluate('renderDirty()');
  const mode = JSON.parse(String(evaluate('JSON.stringify(transcript.scroll.mode)')));
  assert.equal(mode.kind === 'reader' ? mode.anchor.key : mode.target.anchor?.key, 'u0', JSON.stringify(mode));
  assert.equal(evaluate("transcript.last.top"), evaluate("Math.max(0,Math.min(transcript.last.max,transcript.layout.tops[transcript.view.index.get('u0')]+transcript.last.origin-transcript.last.lead))"), 'the moved turn lands at the lead');
  evaluate('renderTopics()');
  assert.equal(evaluate('window.topicsShown.rows.some(row=>row.id==="aaaaaaaa")'), false);
  const key = app.listeners.get('keydown'); assert.ok(key);
  const seen: unknown[] = [];
  for (let i = 0; i < 3; i++) { key({ key: 'Tab', ctrlKey: true, preventDefault() {}, target: app.prompt() }); seen.push(evaluate('activeTopic()')); }
  assert.equal(seen.includes(A), false);
  app.listeners.get('keyup')?.({ key: 'Control' });
  evaluate('applyState({...state,topics:records[0].topics,merged:[]});renderDirty()');
  assert.deepEqual(JSON.parse(String(evaluate('JSON.stringify(window.topicsShown.rows.map(row=>row.id))'))), JSON.parse(String(evaluate('JSON.stringify(window.originalOrder)'))));
});
test('a move back restores its rows while the receiver keeps another turn', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for(const record of records)apply(record);apply({type:'item',item:{kind:'retopic',seq:20,revision:0,at:1,final:true,ranges:[[0,1]],topic:'bbbbbbbb'}});applyState({...state,topics:state.topics.filter(row=>row.id!=='aaaaaaaa'),merged:[['aaaaaaaa','bbbbbbbb']]});apply({type:'item',item:{kind:'retopic',seq:21,revision:0,at:2,final:true,ranges:[[0,1]],topic:'aaaaaaaa'}});applyState({...state,topics:records[0].topics,merged:[]});window.topicsShown.onShow('aaaaaaaa');renderDirty()`);
  assert.equal(evaluate('harness.store.items.get(0).topic'), A);
  assert.equal(evaluate('harness.store.items.get(1).topic'), A);
  assert.equal(evaluate('harness.store.items.get(3).topic'), B);
  assert.equal(evaluate(`harness.view({type:'topic',topic:A}).items.has(0)&&harness.view({type:'topic',topic:A}).items.has(1)&&!harness.view({type:'topic',topic:A}).items.has(3)`), true);
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:A})"), true);
});
test('reset rows are authoritative before a rollback state replaces aliases', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: 'cccccccc' }]] }, 'raw'), evaluate = app.repl();
  const records = scenarios.topics('/tmp/topics-fixture').open;
  Object.assign(app.context, { topicRecords: records });
  evaluate(`const initial=topicRecords[0];apply({...initial,topics:initial.topics.filter(row=>row.id!=='aaaaaaaa'),merged:[['aaaaaaaa','bbbbbbbb']],turn:{since:1,from:0,topics:['bbbbbbbb']}});apply({...topicRecords[1],items:topicRecords[1].items.map(item=>item.topic==='aaaaaaaa'?{...item,topic:'bbbbbbbb'}:item)});renderDirty();`);
  evaluate(`apply({type:'reset',epoch:'rollback',more:false,items:[{kind:'user',seq:0,revision:0,at:1,final:true,topic:'aaaaaaaa',text:'Restored Alpha',images:[],attachments:[]}]});apply({...topicRecords[0],merged:[]});renderDirty();`);
  assert.deepEqual(evaluate('harness.store.items.get(0).topic'), A);
  evaluate(`apply({...topicRecords[0],topics:topicRecords[0].topics.filter(row=>row.id!=='cccccccc'),merged:[['cccccccc','aaaaaaaa']]});renderDirty();`);
  assert.deepEqual(evaluate('activeTopic()'), A);
  assert.deepEqual(JSON.parse(String(evaluate(`JSON.stringify([...harness.view({type:'topic',topic:A}).items.keys()])`))), [0]);
  assert.deepEqual(evaluate('harness.store.items.get(0).text'), 'Restored Alpha');
  assert.equal(evaluate("keysOf(0).join()"), 'u0');
});
test('incoming history and live rows resolve the current merged aliases', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { topicRecords: scenarios.topics('/tmp/topics-fixture').open, rpc: async (path: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? '{}'); assert.deepEqual(path, '/items'); assert.deepEqual(body.topic, B); assert.deepEqual(body.before, 10);
    return { epoch: 'topics', from: 7, more: false, items: [{ kind: 'user', seq: 7, revision: 0, at: 1, final: true, topic: A, text: 'Historical Alpha', images: [], attachments: [] }] };
  } });
  evaluate(`rendered=()=>Promise.resolve();for(const record of topicRecords)apply(record.type==='reset'?{...record,more:true,items:record.items.map(item=>({...item,seq:item.seq+10}))}:record);apply({...topicRecords[0],topics:topicRecords[0].topics.filter(row=>row.id!=='aaaaaaaa'),merged:[['aaaaaaaa','bbbbbbbb']],turn:{since:1,from:0,topics:['bbbbbbbb']}});
    const user=(seq,text)=>({kind:'user',seq,revision:0,at:1,final:true,topic:'aaaaaaaa',text,images:[],attachments:[]});apply({type:'item',item:user(18,'Live Alpha')});renderDirty();`);
  await evaluate('transcriptHistory.earlier()'); evaluate('renderDirty()');
  assert.deepEqual(JSON.parse(String(evaluate('JSON.stringify([harness.store.items.get(7).topic,harness.store.items.get(18).topic])'))), [B, B]);
  assert.deepEqual(JSON.parse(String(evaluate(`JSON.stringify([...harness.view({type:'topic',topic:B}).items.keys()])`))), [7, 10, 11, 12, 13, 14, 16, 17, 18]);
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:B})"), true);
});
for (const fails of [false, true]) test(`a pending send stays owned through a merge (${fails})`, async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  const records = idleTopicRecords();
  Object.assign(app.context, { topicRecords: records });
  evaluate('rendered=()=>Promise.resolve();for(const record of topicRecords)apply(record);renderDirty();editor.setText("Beta pending")');
  const requests: string[] = []; let release: ((response: object) => void) | undefined;
  Object.assign(app.context, { rpc: async (path: string, options?: { body?: string }) => {
    if (path === '/items') { assert.deepEqual(JSON.parse(options?.body ?? '{}').topic, 'cccccccc'); return { epoch: 'topics', from: 0, more: false, items: [] }; }
    assert.deepEqual(path, '/prompt'); const body = JSON.parse(options?.body ?? '{}'); requests.push(body.topic);
    if (requests.length === 1) return new Promise(resolve => { release = resolve; });
    return { disposition: 'queued' };
  } });
  const first = evaluate('send(activeBinding())');
  await evaluate('send(activeBinding())'); assert.deepEqual(requests, [B]);
  evaluate(`applyState({...state,topics:state.topics.filter(row=>row.id!=='bbbbbbbb'),merged:[['bbbbbbbb','cccccccc']],turn:{since:1,from:0,topics:['cccccccc']}});renderDirty();editor.setText('Gamma draft')`);
  try { await evaluate('send(activeBinding())'); assert.deepEqual(requests, [B]); }
  finally { assert.ok(release); release((fails ? rpcFailure({ error: 'Beta send failed' }) : { disposition: 'queued' })); await first; }
  assert.deepEqual(evaluate('activeTopic()'), 'cccccccc');
  assert.deepEqual(evaluate('editor.text()'), fails ? 'Gamma draft\n\nBeta pending' : 'Gamma draft');
});
test('a root send stays pending across a child view and the child can send', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { rootRecords: idleTopicRecords() }); evaluate('for(const record of rootRecords)apply(record);editor.setText("Root pending")');
  const requests: string[] = []; let release: ((response: object) => void) | undefined;
  Object.assign(app.context, { rpc: async (path: string, options?: { body?: string }) => {
    assert.deepEqual(path, '/prompt'); const body = JSON.parse(options?.body ?? '{}'); requests.push(body.sessionId);
    if (body.sessionId === session) { assert.deepEqual(body.topic, B); return new Promise(resolve => { release = resolve; }); }
    assert.deepEqual(body.sessionId, 'child-session'); assert.equal('topic' in body, false); return { disposition: 'queued' };
  } });
  const root = evaluate('send(activeBinding())');
  try {
    evaluate(`const {topics,merged,held,turn,...shared}=rootRecords[0];openView({...shared,sessionId:'child-session',view:{id:'00000000-0000-7000-8000-000000000002',type:'subagent',path:[...shared.view.path,{id:'00000000-0000-7000-8000-000000000002',name:'Child',type:'agent'}]}});viewRecord({type:'reset',epoch:'child',items:[],more:false});editor.setText('Child ready')`);
    await evaluate('send(activeBinding())'); assert.deepEqual(requests, [session, 'child-session']);
    evaluate('for(const record of rootRecords)apply(record)'); await evaluate('send(activeBinding())');
    assert.deepEqual(requests, [session, 'child-session']);
  } finally { assert.ok(release); release({ disposition: 'queued' }); await root; }
  assert.deepEqual(evaluate('isSubmitting()'), false);
});
test('an old session response cannot clear the new session submission', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, {type:'topic',topic:B}], ['next-session', {type:'topic',topic:B}]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { rootRecords: idleTopicRecords() }); evaluate('for(const record of rootRecords)apply(record);editor.setText("Old session")');
  const replies: ((response: object) => void)[] = [], requests: string[] = [];
  Object.assign(app.context, { rpc: async (path: string, options?: { body?: string }) => {
    assert.deepEqual(path, '/prompt'); const body = JSON.parse(options?.body ?? '{}'); assert.deepEqual(body.topic, B); requests.push(body.sessionId);
    return new Promise(resolve => { replies.push(resolve); });
  } });
  const old = evaluate('send(activeBinding())');
  evaluate(`for(const record of rootRecords)receive(rootStream,record.type==='state'?{...record,sessionId:'next-session'}:{...record,epoch:'next'});editor.setText('New session')`);
  const current = evaluate('send(activeBinding())');
  try {
    assert.deepEqual(requests, [session, 'next-session']); replies[0]({ disposition: 'queued' }); await old;
    await evaluate('send(activeBinding())'); assert.deepEqual(requests, [session, 'next-session']); assert.deepEqual(evaluate('editor.text()'), 'New session');
  } finally { for (const reply of replies) reply({ disposition: 'queued' }); await current; }
});
const nextSession = `for(const record of rootRecords)receive(rootStream,record.type==='state'?{...record,view:{...record.view,id:'next-session'},sessionId:'next-session'}:{...record,epoch:'next'})`;
const lateFile = `{id:'late',name:'late.txt',path:'/tmp/late.txt',kind:'file',size:1}`;
for (const command of ['/new', '/resume']) test(`text and files added right after ${command} move to the next session`, async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }], ['next-session', { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  const answer = Promise.withResolvers<object>(), calls: string[] = [];
  Object.assign(app.context, { rootRecords: idleTopicRecords(), rpc: async (path: string) => {
    calls.push(path);
    return path === '/prompt' ? answer.promise : path === '/sessionsList' ? { rows: [{ id: 'next-session', path: '/next', cwd: '/work', firstMessage: 'next', modified: 1, messageCount: 1 }] } : {};
  } });
  evaluate(`for(const record of rootRecords)apply(record);draft.restore([${lateFile.replaceAll('late', 'early')}]);editor.setText('${command}')`);
  const sent = evaluate('send(activeBinding())');
  assert.equal(evaluate('editor.text()'), '');
  evaluate(`editor.setText(editor.text()+'straight after');draft.restore([${lateFile}])`);
  await evaluate('send(activeBinding())');
  answer.resolve({ disposition: 'handled', action: { type: 'session', kind: command.slice(1) }, row: false }); await sent;
  if (command === '/resume') await evaluate(`chooseSession({type:'switch',path:'/next'})`);
  assert.deepEqual(calls, command === '/new' ? ['/prompt', '/sessionsNew'] : ['/prompt', '/sessionsList', '/sessionsSwitch']);
  evaluate(nextSession);
  assert.equal(evaluate('JSON.stringify([state.sessionId,editor.text(),draft.files.map(file=>file.id)])'), JSON.stringify(['next-session', 'straight after', ['late']]));
  evaluate(`for(const record of rootRecords)receive(rootStream,record)`);
  assert.equal(evaluate('JSON.stringify([editor.text(),draft.files.map(file=>file.id)])'), JSON.stringify(['', ['early']]));
});
for (const [outcome, text, files] of [['refused', 'Late prompt', ['late']], ['taken', '', []]] as const) test(`a prompt that the old session ${outcome} during a switch is in the field ${files.length} times`, async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }], ['next-session', { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  const answer = Promise.withResolvers<object>();
  Object.assign(app.context, { rootRecords: idleTopicRecords(), rpc: () => answer.promise });
  evaluate(`for(const record of rootRecords)apply(record);editor.setText('Late prompt');draft.restore([${lateFile}])`);
  const sent = evaluate('send(activeBinding())');
  evaluate(nextSession);
  answer.resolve(outcome === 'taken' ? { disposition: 'started' } : rpcFailure({ message: 'the session changed', data: { kind: 'stale' } })); await sent;
  assert.equal(evaluate('JSON.stringify([editor.text(),draft.files.map(file=>file.id)])'), JSON.stringify([text, files]));
  evaluate(`for(const record of rootRecords)receive(rootStream,record)`);
  assert.equal(evaluate('JSON.stringify([editor.text(),draft.count])'), JSON.stringify(['', 0]));
});
test('a field takes text and files while the session changes, and refuses the send', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl(), calls: string[] = [];
  Object.assign(app.context, { rootRecords: idleTopicRecords(), rpc: async (path: string) => { calls.push(path); return path === '/prompt' ? { disposition: 'handled', action: { type: 'session', kind: 'new' }, row: false } : {}; } });
  evaluate(`for(const record of rootRecords)apply(record);editor.setText('/new')`);
  await evaluate('send(activeBinding())');
  evaluate(`receive(rootStream,{...state,type:'state',life:{type:'switching'}});refreshComposer()`);
  assert.equal(evaluate(`element('field').inert`), false);
  app.upload.add = async file => ({ id: 'late', name: file.name, path: '/tmp/late.txt', kind: 'file', size: 1 });
  Object.assign(app.context, { pasted: { clipboardData: { files: [new File(['x'], 'late.txt')] }, preventDefault() {} } });
  evaluate(`editor.setText('straight after');draft.paste(pasted)`); await evaluate('send(activeBinding())');
  assert.deepEqual(calls, ['/prompt', '/sessionsNew']);
  evaluate(nextSession);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(evaluate('JSON.stringify([editor.text(),draft.files.map(file=>file.id)])'), JSON.stringify(['straight after', ['late']]));
});
for (const place of ['a topic', 'a new topic'] as const) test(`a second try of a prompt without an answer keeps its id in ${place}, also in a new document, and an edit or a refusal gives a new one`, async () => {
  const storage = new Map<string, string>(), sent: { sendId: string; topic: string; text: string }[] = [];
  let failure: Error | undefined = new TransportError('RPC request failed');
  const open = async () => {
    const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw', true, storage), evaluate = app.repl();
    Object.assign(app.context, { rootRecords: idleTopicRecords(), rpc: async (path: string, options?: { body?: string }) => { if (path !== '/prompt') return {}; sent.push(JSON.parse(options?.body ?? '{}')); if (failure) throw failure; return { disposition: 'started' }; } });
    evaluate('for(const record of rootRecords)apply(record)');
    if (place === 'a new topic') evaluate("showTopic('new')");
    return { text: () => evaluate('editor.text()'), send: async (text?: string) => { if (text !== undefined) evaluate(`editor.setText(${JSON.stringify(text)})`); await evaluate('send(activeBinding())'); } };
  };
  const first = await open();
  await first.send('go on'); assert.equal(first.text(), 'go on');
  await first.send();
  const second = await open();
  if (place === 'a topic') assert.equal(second.text(), 'go on');
  await second.send();
  assert.match(sent[0].sendId, /^[\da-f-]{36}$/);
  assert.deepEqual([sent.length, new Set(sent.map(({ sendId, topic }) => sendId + topic)).size], [3, 1], 'one prompt');
  await second.send('go on now');
  failure = rpcFailure({ message: 'The view changed', data: { kind: 'stale' } });
  await second.send();
  assert.deepEqual(sent.slice(-2).map(({ sendId }) => sendId === sent[0].sendId), [false, false]);
  assert.equal(sent.at(-1)?.sendId, sent.at(-2)?.sendId);
  await second.send(); failure = undefined; await second.send();
  assert.equal(new Set(sent.slice(-3).map(({ sendId }) => sendId)).size, 3, 'a refused prompt gets a new id');
  await second.send('go on now');
  assert.notEqual(sent.at(-1)?.sendId, sent.at(-2)?.sendId, 'the same text after a sent prompt is a new prompt');
});
for (const [koa, shown] of [['comes back', ''], ['stays away', 'Connection lost. Reconnecting…'], ['did not get the command', 'RPC request failed']] as const) test(`a cut answer to /reload keeps the later text, and says what is wrong when koa ${koa}`, async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  const timers: { callback: () => void; delay: number }[] = [], answer = Promise.withResolvers<object>(), alert = () => evaluate('alertText');
  app.context.setTimeout = (callback, delay) => { timers.push({ callback, delay }); return undefined; };
  const fire = (delay: number) => { for (const timer of timers.splice(0)) if (timer.delay === delay) timer.callback(); };
  Object.assign(app.context, { rootRecords: idleTopicRecords(), rpc: () => answer.promise });
  evaluate(`connect();for(const record of rootRecords)rootStream.source.take(record);editor.setText('/reload')`);
  const sent = evaluate('send(activeBinding())');
  evaluate(`editor.setText('typed since')`);
  if (koa !== 'did not get the command') evaluate('rootStream.source.end()');
  answer.resolve(Promise.reject(new TransportError('RPC request failed'))); await sent;
  assert.notEqual(alert(), 'RPC request failed');
  if (koa === 'comes back') { fire(200); evaluate('for(const record of rootRecords)rootStream.source.take(record)'); }
  fire(3000);
  assert.deepEqual([alert(), evaluate('editor.text()')], [shown, 'typed since']);
});
for (const way of ['the queue row', 'Option-Up', 'the refusal of koa'] as const) test(`a prompt without an answer that ${way} took back gets a new id and keeps its text`, async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl(), sent: string[] = [];
  let failure: Error | undefined = new TransportError('RPC request failed');
  const waiting = () => ({ id: sent[0], text: 'go on', topic: B, attachments: [] });
  Object.assign(app.context, { rootRecords: idleTopicRecords(), rpc: async (path: string, options?: { body?: string }) => {
    if (path === '/queueClear') return { steering: [waiting()], followUp: [] };
    if (path !== '/prompt') return {};
    sent.push(JSON.parse(options?.body ?? '{}').sendId);
    if (failure) throw failure;
    return { disposition: 'started' };
  } });
  evaluate(`for(const record of rootRecords)apply(record);editor.setText('go on')`);
  await evaluate('send(activeBinding())');
  if (way === 'the queue row') await evaluate(`unqueue('${sent[0]}','${B}')`);
  else if (way === 'Option-Up') await evaluate('takeBack()');
  else { failure = rpcFailure({ message: 'This prompt was taken out of the queue. Send it again.', data: { kind: 'stale' } }); await evaluate('send(activeBinding())'); assert.equal(sent[1], sent[0]); }
  assert.match(String(evaluate('editor.text()')), /^go on/);
  failure = undefined;
  await evaluate('send(activeBinding())');
  assert.notEqual(sent.at(-1), sent[0]);
  assert.equal(evaluate('editor.text()'), '');
});
test('a draft written after a /new that ended in a failed start stays with its session', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }], ['next-session', { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { rootRecords: idleTopicRecords(), rpc: async (path: string) => {
    if (path !== '/sessionsNew') return { disposition: 'handled', action: { type: 'session', kind: 'new' }, row: false };
    evaluate(`apply({...state,life:{type:'failed',at:1,message:'no disk'}})`);
    return rpcFailure({ message: 'no disk' });
  } });
  evaluate(`for(const record of rootRecords)apply(record);editor.setText('/new')`);
  await evaluate('send(activeBinding())');
  evaluate(`apply({...state,life:{type:'ready'}});editor.setText('for later')`);
  evaluate(nextSession);
  assert.equal(evaluate('editor.text()'), '');
  evaluate(`for(const record of rootRecords)receive(rootStream,record)`);
  assert.equal(evaluate('editor.text()'), 'for later');
});
for (const command of ['/reload', '/new']) test(`a draft written after ${command === '/new' ? 'a refused /new' : command} stays with its session when the session changes later`, async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }], ['next-session', { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { rootRecords: idleTopicRecords(), rpc: async (path: string) => path === '/sessionsNew' ? rpcFailure({ message: 'koa is not ready' }) : { disposition: 'handled', action: command === '/new' ? { type: 'session', kind: 'new' } : { type: 'none' }, row: false } });
  evaluate(`for(const record of rootRecords)apply(record);editor.setText('${command}')`);
  await evaluate('send(activeBinding())');
  evaluate(`editor.setText('for later')`);
  evaluate(nextSession);
  assert.equal(evaluate('editor.text()'), '');
  evaluate(`for(const record of rootRecords)receive(rootStream,record)`);
  assert.equal(evaluate('editor.text()'), 'for later');
});
for (const typed of ['', 'straight after']) test(`a refused /new ${typed ? 'does not join later text' : 'comes back to an empty field'}`, async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl(), answer = Promise.withResolvers<object>();
  Object.assign(app.context, { rootRecords: idleTopicRecords(), rpc: () => answer.promise });
  evaluate(`for(const record of rootRecords)apply(record);editor.setText('/new')`);
  const sent = evaluate('send(activeBinding())');
  evaluate(`editor.setText('${typed}')`);
  answer.resolve(rpcFailure({ message: 'koa is not ready' })); await sent;
  assert.equal(evaluate('editor.text()'), typed || '/new');
});
test('text typed right after /reload stays in the field without the command', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  const answer = Promise.withResolvers<object>();
  Object.assign(app.context, { rootRecords: idleTopicRecords(), rpc: () => answer.promise });
  evaluate(`for(const record of rootRecords)apply(record);editor.setText('/reload')`);
  const sent = evaluate('send(activeBinding())');
  evaluate(`editor.setText(editor.text()+'straight after')`);
  answer.resolve({ disposition: 'handled', action: { type: 'none' }, row: false }); await sent;
  assert.equal(evaluate('editor.text()'), 'straight after');
});
test('a hidden merged draft appends its text and attachments to the shown draft', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { rootRecords: idleTopicRecords() });
  evaluate(`for(const record of rootRecords)apply(record);editor.setText('Beta draft');writeDraft(draftKey({type:'topic',topic:'aaaaaaaa'}),'Alpha draft');draft.restore([{id:'b',name:'b.txt',path:'/tmp/b.txt',kind:'file',mimeType:'text/plain',size:1}]);draft.restore([{id:'a',name:'a.txt',path:'/tmp/a.txt',kind:'file',mimeType:'text/plain',size:1}],draftKey({type:'topic',topic:'aaaaaaaa'}));apply({...state,topics:state.topics.filter(row=>row.id!=='aaaaaaaa'),merged:[['aaaaaaaa','bbbbbbbb']]})`);
  assert.deepEqual(evaluate('activeTopic()'), B); assert.deepEqual(evaluate('editor.text()'), 'Beta draft\n\nAlpha draft');
  assert.deepEqual(JSON.parse(String(evaluate('JSON.stringify(draft.files.map(file=>file.id))'))), ['b', 'a']);
});
test('a hidden dropped draft moves into the new draft without selecting it', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { rootRecords: idleTopicRecords() });
  evaluate(`for(const record of rootRecords)apply(record);editor.setText('Beta draft');writeDraft(draftKey({type:'topic',topic:'cccccccc'}),'Gamma draft');draft.restore([{id:'c',name:'c.txt',path:'/tmp/c.txt',kind:'file',mimeType:'text/plain',size:1}],draftKey({type:'topic',topic:'cccccccc'}));apply({...state,topics:state.topics.filter(row=>row.id!=='cccccccc')})`);
  assert.deepEqual(evaluate('activeTopic()'), B); assert.deepEqual(evaluate('editor.text()'), 'Beta draft');
  assert.deepEqual(evaluate("draftText(draftKey({type:'new'}))"), 'Gamma draft');
  assert.deepEqual(JSON.parse(String(evaluate("draft.view(draftKey({type:'new'}));JSON.stringify(draft.files.map(file=>file.id))"))), ['c']);
});
test('an editor restoration names its hidden topic and does not change the shown draft', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { rootRecords: idleTopicRecords() }); evaluate(`for(const record of rootRecords)apply(record);editor.setText('Beta draft');writeDraft(draftKey({type:'topic',topic:'aaaaaaaa'}),'Alpha draft')`);
  let acknowledgements = 0;
  Object.assign(app.context, { rpc: async (path: string) => { assert.deepEqual(path, '/editorAck'); acknowledgements++; return {}; } });
  evaluate(`apply({...state,editor:{id:'restore-alpha',topic:'aaaaaaaa',text:'Failed Alpha',attachments:[]}})`);
  assert.deepEqual(evaluate('editor.text()'), 'Beta draft'); assert.deepEqual(evaluate('activeTopic()'), B);
  assert.deepEqual(evaluate("draftText(draftKey({type:'topic',topic:'aaaaaaaa'}))"), 'Alpha draft\n\nFailed Alpha'); assert.deepEqual(acknowledgements, 1);
});
test('only completed uploads survive a new document and can be read, detached and sent', { timeout: 5000 }, async () => {
  // The document before is dead: a new one shares no storage with it.
  const open = async (before?: Map<string, string>) => {
    const storage = new Map(before), app = await page(null, 'raw', true, storage);
    Object.assign(app.context, { records: idleTopicRecords() });
    const evaluate = app.repl();
    evaluate(`rendered=()=>Promise.resolve();for(const record of records)apply(record);window.topicsShown.onShow('${B}')`);
    await settle();
    return { app, evaluate, storage };
  };
  const first = await open();
  first.evaluate('calls.draftsSave=()=>new Promise(()=>{})');
  const gate = Promise.withResolvers<void>();
  first.app.upload.add = async file => {
    await gate.promise;
    return { id: file.name, name: file.name, path: '/tmp/' + file.name, kind: 'image', mimeType: 'image/png', size: file.size };
  };
  first.evaluate("editor.setText('Beta draft',{anchor:2,head:5})");
  first.app.listeners.get('drop')?.({ defaultPrevented: false, dataTransfer: { files: ['one.png', 'two.png'].map(name => new File(['x'], name, { type: 'image/png' })), items: [] }, preventDefault() {} });
  assert.equal(first.evaluate('draft.busy'), true);
  assert.equal((await open(first.storage)).evaluate('draft.count'), 0);
  gate.resolve(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.evaluate('draft.count'), 2);
  const restored = await open(first.storage);
  assert.equal(restored.evaluate('editor.text()'), 'Beta draft');
  assert.equal(restored.evaluate('JSON.stringify(editor.selection())'), '{"anchor":2,"head":5}');
  restored.evaluate("window.testChips = document.createElement('div'); draft.layout(window.testChips, activeBinding().draft.attachments, false)");
  assert.equal(restored.evaluate('window.testChips.chipsShown[0].icon.image'), bytesUrl('/', 'attachment', { id: 'one.png' }));
  const detached: string[] = [];
  restored.app.upload.remove = async id => { detached.push(id); };
  restored.evaluate('window.testChips.chipsShown[0].remove()');
  assert.deepEqual(detached, ['one.png']);
  const reopened = await open(restored.storage);
  assert.equal(reopened.evaluate('JSON.stringify(draft.files.map(file=>file.id))'), '["two.png"]');
  const requests: unknown[] = [];
  Object.assign(reopened.app.context, { rpc: async (path: string, options: { body: string }) => {
    assert.equal(path, '/prompt'); requests.push(JSON.parse(options.body).attachments); return { disposition: 'started' };
  } });
  await reopened.evaluate('send(activeBinding())');
  assert.deepEqual(requests, [['two.png']]);
  assert.equal(reopened.storage.has('koa.drafts.' + session), false);
});
test('hello of another process loads the page again', async () => {
  const app = await page(), evaluate = app.repl();
  let reloads = 0;
  Object.assign(app.context.location, { reload() { reloads++; } });
  evaluate("receive(rootStream,{type:'hello',process:'koa'})"); assert.equal(reloads, 0);
  evaluate("receive(rootStream,{type:'hello',process:'replacement'})"); assert.equal(reloads, 1);
});

type DraftPage = Awaited<ReturnType<typeof draftPage>>;
async function draftPage(storage: Map<string, string>, koa = koaDrafts(storage), topic: string = B, state: object = {}) {
  draftsOfKoa.set(storage, koa);
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic }]] }, 'raw', true, storage), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords().map(record => record.type === 'state' ? { ...record, ...state } : record) });
  evaluate('rendered=()=>Promise.resolve();for(const record of records)apply(record)');
  const settled = async () => { for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve)); };
  await settled();
  return { app, koa, evaluate, settled, storage, text: () => String(evaluate('editor.text()')), type: (text: string) => evaluate(`editor.setText(${JSON.stringify(text)})`), save: async () => { await evaluate('draftStore.flush()'); await settled(); } };
}
const outboxOf = ({ storage }: DraftPage) => storage.has('koa.drafts.' + session);

test('a new pane gets the draft from koa, and Enter on it names the save of the page before', async () => {
  const first = await draftPage(new Map()), koa = first.koa;
  first.evaluate("draft.restore([{id:'file',name:'file',path:'/tmp/file',kind:'file',size:1}]);editor.setText('Beta draft',{anchor:2,head:5})");
  assert.ok(outboxOf(first));
  await first.save();
  assert.equal(outboxOf(first), false, 'koa has it');
  const second = await draftPage(new Map(), koa);
  assert.deepEqual([second.text(), second.evaluate('JSON.stringify(editor.selection())'), second.evaluate('draft.files[0]?.id')], ['Beta draft', '{"anchor":2,"head":5}', 'file']);
  const { page: writer, revision } = koa.of(session)[B], prompts: unknown[] = [];
  Object.assign(second.app.context, { rpc: async (_path: string, options: { body: string }) => { prompts.push(JSON.parse(options.body).draft); return { disposition: 'started' }; } });
  await second.evaluate('send(activeBinding())');
  assert.deepEqual([prompts, koa.of(session)], [[{ key: B, page: writer, revision }], {}]);
  await second.settled();
  assert.equal(outboxOf(second), false);
  assert.equal((await draftPage(new Map(), koa)).text(), '');
});

for (const lost of ['before', 'after'] as const) for (const end of ['', ' more', 'x'] as const) test(`a new document keeps its own text after a save whose answer was lost ${lost} koa stored it, ${end === '' ? 'with no more letters' : end === 'x' ? 'with fewer letters' : 'with more letters'}`, async () => {
  const first = await draftPage(new Map()), text = end === 'x' ? 'one' : 'one two' + end;
  first.type('one'); await first.save();
  first.koa.lose(lost);
  first.type('one two'); await first.save();
  first.type(text);
  const stored = first.koa.of(session)[B];
  assert.equal(stored.text, lost === 'after' ? 'one two' : 'one');
  first.koa.lose(undefined);
  const again = await draftPage(first.storage, first.koa);
  assert.equal(again.text(), text);
  await again.save();
  assert.deepEqual([first.koa.of(session)[B].text, outboxOf(again)], [text, false]);
});

for (const command of ['/quit', '/new', '/resume', '/reload', '/restart']) for (const topic of ['', B]) test(`${command} from ${topic ? 'a topic' : 'the field of a new topic'} goes out after the save of the emptied field`, async () => {
  const app = await draftPage(new Map(), undefined, topic), stored: unknown[] = [];
  app.type('half a prompt'); await app.save();
  assert.equal(Object.keys(app.koa.of(session)).length, 1);
  Object.assign(app.app.context, { rpc: async (path: string) => { if (path === '/prompt') stored.push(Object.keys(app.koa.of(session))); return { disposition: 'handled', action: { type: 'none' }, row: false }; } });
  app.type(command); await app.evaluate('send(activeBinding())');
  assert.deepEqual(stored, [[]]);
});

test('beforeStop waits for the answer of a prompt, so only the text after it stays', async () => {
  const app = await draftPage(new Map()); let answer: (value: object) => void = () => {};
  Object.assign(app.app.context, { rpc: async (path: string, options: { body: string }) => path === '/prompt' ? new Promise(resolve => { answer = value => { app.koa.sent(JSON.parse(options.body)); resolve(value); }; }) : {} });
  app.type('Send me'); void app.evaluate('send(activeBinding())');
  app.type('next');
  const stop = app.evaluate('window.beforeStop()');
  setTimeout(() => answer({ disposition: 'started' }), 50);
  await stop;
  assert.deepEqual(Object.values(app.koa.of(session)).map(({ text, resend }) => [text, resend]), [['next', undefined]]);
});

test('a save before a stop reads first when a feed just opened, and the feed of another view changes nothing', async () => {
  const app = await draftPage(new Map());
  app.type('typed'); app.evaluate('draftStore.reconnected()');
  await app.evaluate('window.beforeStop()');
  assert.equal(app.koa.of(session)[B]?.text, 'typed');
  const reads = app.koa.reads();
  app.evaluate("draftStore.reconnected('a job')"); app.type('typed more'); await app.save();
  assert.deepEqual([app.koa.of(session)[B].text, app.koa.reads()], ['typed more', reads]);
});

test('a file of the outbox that koa does not have leaves the draft with a notice', async () => {
  const first = await draftPage(new Map());
  first.koa.lose('before');
  first.evaluate("draft.restore([{id:'here',name:'here.txt',path:'/tmp/here',kind:'file',size:1},{id:'gone',name:'gone.txt',path:'/tmp/gone',kind:'file',size:1}]);editor.setText('two files')");
  await first.save();
  first.koa.lose(undefined); first.koa.gone.add('gone');
  const again = await draftPage(first.storage, first.koa);
  await again.save(); await again.settled();
  assert.deepEqual([again.text(), again.evaluate("draft.files.map(file=>file.id).join()"), again.evaluate('alertText'), outboxOf(again)], ['two files', 'here', 'A file of a draft is gone: gone.txt', false]);
});

test('the drafts that an older koa kept in the page go away', async () => {
  const app = await draftPage(new Map([['koa.drafts.old', '{"at":1,"drafts":{}}'], ['other', '{}']]));
  assert.deepEqual([app.storage.has('koa.drafts.old'), app.storage.has('other')], [false, true]);
});

test('two prompts from the field of a new topic without an answer stay both, and each answer takes its own', async () => {
  const app = await draftPage(new Map(), undefined, ''), answers: (() => void)[] = [];
  Object.assign(app.app.context, { rpc: async (path: string, options: { body: string }) => path === '/prompt' ? new Promise(resolve => { answers.push(() => { app.koa.sent(JSON.parse(options.body)); resolve({ disposition: 'started' }); }); }) : {} });
  for (const text of ['one', 'two']) { app.evaluate("showTopic('all')"); app.type(text); void app.evaluate('send(activeBinding())'); await app.settled(); }
  assert.equal(answers.length, 2);
  await app.save();
  assert.equal(app.koa.of(session).new?.text, 'one\n\ntwo');
  answers[1](); await app.settled(); await app.save();
  assert.equal(app.koa.of(session).new?.text, 'one');
  answers[0](); await app.settled(); await app.save();
  assert.deepEqual(app.koa.of(session), {});
});

test('a text of another page waits for the end of a composition', async () => {
  const one = await draftPage(new Map()), two = await draftPage(new Map(), one.koa);
  one.type('from one'); await one.save();
  two.evaluate("bottomEditor.composing=()=>true;draftStore.reconnected();apply({...state,type:'state'})"); await two.settled();
  assert.equal(two.text(), '');
  two.type('from two'); two.evaluate('bottomEditor.composing=()=>false');
  await new Promise(resolve => setTimeout(resolve, 150)); await two.save(); await two.save();
  assert.deepEqual([two.text(), one.koa.of(session)[B].text], ['from one\n\nfrom two', 'from one\n\nfrom two']);
});

test('two pages join different texts once, and a later state of the same text wins', async () => {
  const one = await draftPage(new Map()), two = await draftPage(new Map(), one.koa);
  one.type('from one'); await one.save();
  two.type('from two'); await two.save(); await two.save();
  assert.deepEqual([two.text(), one.koa.of(session)[B].text], ['from one\n\nfrom two', 'from one\n\nfrom two']);
  one.type('from one\n\nfrom two!'); await one.save(); await one.save();
  assert.equal(one.koa.of(session)[B].text, 'from one\n\nfrom two!');
});

test('a topic merge in two pages joins the drafts once', async () => {
  const one = await draftPage(new Map());
  one.type('Beta'); one.evaluate(`writeDraft(draftKey({type:'topic',topic:'${A}'}),'Alpha')`); await one.save();
  const two = await draftPage(new Map(), one.koa);
  const merge = `apply({...state,topics:state.topics.filter(row=>row.id!=='${A}'),merged:[['${A}','${B}']]})`;
  for (const each of [one, two]) { each.evaluate(merge); await each.save(); await each.save(); }
  assert.deepEqual([one.text(), two.text(), Object.keys(one.koa.of(session)), one.koa.of(session)[B].text], ['Beta\n\nAlpha', 'Beta\n\nAlpha', [B], 'Beta\n\nAlpha']);
  one.koa.of(session)[A] = { ...one.koa.of(session)[B], text: 'Later' };
  const three = await draftPage(new Map(), one.koa, B, { topics: idleTopicRecords().flatMap(record => record.type === 'state' && 'topics' in record ? record.topics.filter(row => row.id !== A) : []), merged: [[A, B]] });
  assert.equal(three.text(), 'Beta\n\nAlpha\n\nLater', 'a merge that no page saw');
});

test('an empty field with the focus takes the text of koa at a reconnect', async () => {
  const one = await draftPage(new Map()), two = await draftPage(new Map(), one.koa);
  two.evaluate('editor.focus()');
  one.type('from one'); await one.save();
  two.evaluate("draftStore.reconnected();apply({...state,type:'state'})"); await two.settled();
  assert.deepEqual([two.text(), two.evaluate('editor.hasFocus()')], ['from one', true]);
});

test('a prompt without an answer keeps its id in the draft over a stop and a new pane', async () => {
  const first = await draftPage(new Map()), koa = first.koa, sent: { sendId: string; topic: string }[] = [];
  first.type('Send me'); await first.save();
  const rpc = (answer: () => Promise<object>) => async (path: string, options: { body: string }) => { if (path === '/prompt') sent.push(JSON.parse(options.body)); return answer(); };
  Object.assign(first.app.context, { rpc: rpc(() => new Promise(() => {})) });
  first.evaluate('void send(activeBinding())');
  await first.evaluate('window.beforeStop()');
  const second = await draftPage(new Map(), koa);
  assert.equal(second.text(), 'Send me');
  Object.assign(second.app.context, { rpc: rpc(async () => ({ disposition: 'started' })) });
  await second.evaluate('send(activeBinding())'); await second.settled();
  assert.deepEqual([sent.length, sent[1].sendId, sent[1].topic, koa.of(session)], [2, sent[0].sendId, sent[0].topic, {}]);
});

test('a topic merge leaves session search in place and restores the current draft on close', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  await evaluate(`for (const record of records) apply(record);editor.setText('Alpha draft');writeDraft(draftKey({type:'topic',topic:'${B}'}),'Beta draft');rpc=async()=>({rows:[]});openSessions()`);
  evaluate(`editor.setText('search');apply({...state,topics:state.topics.filter(row=>row.id!=='${A}'),merged:[['${A}','${B}']]})`);
  assert.equal(evaluate('editor.text()'), 'search');
  evaluate('closeSessions()');
  assert.equal(evaluate('editor.text()'), 'Beta draft\n\nAlpha draft');
});
test('reload keeps each target draft and restores the topic selection', async () => {
  const storage = new Map<string, string>();
  const records = idleTopicRecords(), app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw', true, storage), evaluate = app.repl();
  Object.assign(app.context, { rootRecords: records });
  evaluate(`for(const record of rootRecords)apply(record);editor.setText('Beta draft');writeDraft(draftKey({type:'topic',topic:'aaaaaaaa'}),'Alpha draft');writeDraft(draftKey({type:'new'}),'New draft')`);
  app.windowListeners.get('pagehide')?.();
  const saved = app.context.history.state, loaded = await page(saved, 'raw', true, storage), again = loaded.repl(); Object.assign(loaded.context, { rootRecords: records });
  again('for(const record of rootRecords)apply(record)');
  assert.deepEqual(again('editor.text()'), 'Beta draft'); assert.deepEqual(again("draftText(draftKey({type:'topic',topic:'aaaaaaaa'}))"), 'Alpha draft');
  assert.deepEqual(again("draftText(draftKey({type:'new'}))"), 'New draft');
});
test('a stored draft of an unknown topic goes to the field of a new topic', async () => {
  const koa = createKoaDrafts();
  koa.of(session).dddddddd = { text: 'Gamma', selection: { anchor: 5, head: 5 }, attachments: [], page: 'before', revision: 1 };
  const one = await draftPage(new Map(), koa);
  one.evaluate('showTopic()'); assert.equal(one.evaluate("draftText(draftKey({type:'new'}))"), 'Gamma');
  await one.save(); assert.deepEqual(Object.keys(koa.of(session)), ['new']);
});
test('an empty shown projection requests its older topic history before layout', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: 'cccccccc' }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { rootRecords: idleTopicRecords() }); const requests: number[] = [];
  Object.assign(app.context, { rpc: async (path: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? '{}'); assert.deepEqual(path, '/items'); assert.deepEqual(body.topic, 'cccccccc'); requests.push(body.before);
    return { epoch: 'topics', from: 1, more: false, items: [{ kind: 'user', seq: 1, revision: 1, at: 0, final: true, topic: 'cccccccc', text: 'Earlier Gamma', images: [], attachments: [] }] };
  } });
  evaluate(`rendered=()=>Promise.resolve();for(const record of rootRecords)apply(record.type==='reset'?{...record,more:true,items:record.items.map(item=>({...item,seq:item.seq+20,...(item.kind==='work'&&{through:item.through+20})}))}:record)`);
  await evaluate('transcriptHistory.earlier()');
  assert.deepEqual(requests, [evaluate("harness.reset().lists.find(list=>list.scope.topic==='cccccccc').from")]);
  assert.deepEqual(evaluate('harness.store.items.get(1).text'), 'Earlier Gamma'); assert.deepEqual(evaluate('transcriptHistory.covered'), 1);
  assert.equal(evaluate("renderDirty();keysOf(1).join()"), 'u1');
  assert.deepEqual(evaluate('activeCursor()?.after'), 27);
});
for (const parked of [false, true]) test(`late bash ownership reopens ${parked ? 'parked' : 'visible'} topic history`, async () => {
  const topic = 'cccccccc';
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic }]] }, 'raw'), evaluate = app.repl();
  const requests: string[] = [];
  let cursor: number | undefined;
  const item = { kind: 'bash', seq: 1, revision: 1, at: 1, final: true, topic, command: 'true', excludeFromContext: false, result: { output: { text: '', cut: 0 }, exit: 0, cancelled: false, truncated: false } };
  Object.assign(app.context, { rootRecords: idleTopicRecords(), rpc: async (path: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? '{}');
    cursor ??= body.before;
    assert.deepEqual([path, body.topic, body.before], ['/items', topic, cursor]);
    requests.push(path);
    return { epoch: 'topics', from: requests.length === 1 ? body.before : 1, more: false, items: requests.length === 1 ? [] : [item] };
  } });
  evaluate(`rendered=()=>Promise.resolve();for(const record of rootRecords)apply(record.type==='reset'?{...record,more:true,items:record.items.map(item=>({...item,seq:item.seq+20}))}:record)`);
  await evaluate('transcriptHistory.earlier()');
  assert.equal(evaluate('transcriptHistory.more'), false);
  if (parked) {
    evaluate(`window.rootBefore={...state,type:'state'};
      const {topics,merged,held,turn,...shared}=window.rootBefore;
      openView({...shared,sessionId:'child-session',view:{id:'00000000-0000-7000-8000-000000000002',type:'subagent',path:[...shared.view.path,{id:'00000000-0000-7000-8000-000000000002',name:'Child',type:'agent'}]}});
      viewRecord({type:'reset',epoch:'child',items:[],more:false});receive(rootStream,window.rootBefore)`);
    evaluate(`receive(rootStream,{type:'item',item:${JSON.stringify(item)}})`);
    assert.equal(evaluate(`transcript.root.model.scopes.get('${topic}').list.more`), true);
  } else {
    evaluate(`apply({type:'item',item:${JSON.stringify(item)}})`);
    await evaluate('transcriptHistory.earlier()');
    assert.equal(requests.length, 2);
    assert.equal(evaluate('harness.store.items.get(1)?.command'), 'true');
    assert.equal(evaluate("renderDirty();transcript.view.rows.some(row=>row.key==='b1'&&row.kind==='bash')"), true);
  }
});
test('an upload in progress finishes in the merged draft', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { rootRecords: idleTopicRecords() }); evaluate('rendered=()=>Promise.resolve();for(const record of rootRecords)apply(record)');
  let release: ((response: Attachment) => void) | undefined, finish: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  const done = new Promise<void>((resolve, reject) => { finish = resolve; timer = setTimeout(() => reject(Error('The merged upload did not finish')), 5000); });
  Object.defineProperty(app.context.window, 'chipsShown', { configurable: true, set(values: { name: string; pending: boolean }[]) { if (values.some(value => value.name === 'note.txt' && !value.pending)) finish?.(); } });
  app.upload.add = (file, signal) => {
    assert.equal(file.name, 'note.txt'); assert.equal(file.type, 'text/plain'); assert.equal(file.size, 1);
    assert.equal(signal.aborted, false);
    return new Promise(resolve => { release = resolve; });
  };
  Object.assign(app.context, { rpc: async (path: string) => {
    if (path === '/items') return { epoch: 'topics', from: 0, more: false, items: [] };
    throw Error('Unexpected call: ' + path);
  } });
  try {
    app.listeners.get('drop')?.({ defaultPrevented: false, dataTransfer: { files: [new File(['x'], 'note.txt', { type: 'text/plain' })], items: [] }, preventDefault() {} });
    assert.deepEqual(evaluate('draft.busy'), true);
    evaluate(`apply({...state,topics:state.topics.filter(row=>row.id!=='bbbbbbbb'),merged:[['bbbbbbbb','cccccccc']]})`);
    assert.ok(release); release({ id: 'upload', name: 'note.txt', path: '/tmp/note.txt', kind: 'file', size: 1 }); await done;
    assert.deepEqual(evaluate('activeTopic()'), 'cccccccc'); assert.deepEqual(evaluate('draft.busy'), false);
    assert.deepEqual(JSON.parse(String(evaluate('JSON.stringify(draft.files.map(file=>file.id))'))), ['upload']);
  } finally { clearTimeout(timer); }
});
test('first topic and its merged target show startup wide rows while later topics do not',async()=>{
  for(const [selected,empty] of [[A,false],[B,false]] as const){
    const app=await page({scroll:{positions:[]},topics:[[session,{type:'topic',topic:selected}]]},'raw'),evaluate=app.repl();Object.assign(app.context,{rootRecords:idleTopicRecords()});
    evaluate(`apply({...rootRecords[0],topics:${empty?'[]':"rootRecords[0].topics"},first:${empty?'undefined':"'aaaaaaaa'"}});apply({type:'reset',epoch:'topics',more:false,items:[{kind: 'command', seq:0,revision:0,at:1,final:true,result: { type: 'text', level: 'info', text: {text:'Startup',cut:0} }},...${empty?'[]':"['aaaaaaaa','bbbbbbbb'].map((topic,index)=>({kind:'user',topic,seq:index+1,revision:0,at:2,final:true,text:'Question',images:[],attachments:[]}))"}]});renderDirty()`);
    assert.equal(evaluate(`harness.view({type:'topic',topic:${JSON.stringify(selected)}}).items.has(0)`),empty||selected===A);
    await evaluate('rendered=()=>Promise.resolve();transcriptHistory.earlier()');
    evaluate('renderDirty()');
    assert.equal(evaluate(`sameRowKeys({type:'topic',topic:${JSON.stringify(selected)}})`), true);
    if(!empty){evaluate(`apply({...state,topics:state.topics.filter(row=>row.id!=='aaaaaaaa'),first:'bbbbbbbb',merged:${selected===A?"[['aaaaaaaa','bbbbbbbb']]":"[]"}});renderDirty();renderDirty()`);assert.equal(evaluate(`harness.view({type:'topic',topic:B}).items.has(0)`),true)}
    if (!empty) {
      await evaluate('transcriptHistory.earlier()'); evaluate('renderDirty()');
      assert.equal(evaluate("sameRowKeys({type:'topic',topic:B})"), true);
    }
  }
});
test('a live subagent notice enters its unfiltered projection', async () => {
  const app=await page(),evaluate=app.repl();evaluate(`apply({...state,type:'state',view:{id:'child',type:'subagent',path:[]},sessionId:'child',life:{type:'ready'}});apply({type:'reset',epoch:'child',more:false,items:[]});apply({type:'item',item:{kind: 'command', seq:0,revision:0,at:1,final:true,result: { type: 'text', level: 'warning', text: {text:'Only in root',cut:0} }}})`);
  assert.equal(evaluate('harness.store.items.get(0)?.kind'),'command');
  evaluate('renderDirty()');
  assert.equal(evaluate('harness.view(rowScope()).items.has(0) && !!rowOf(0)'),true);
});
test('measured notice disclosure keeps its empty mark slot and follows width changes',async()=>{
  const app=await page(),evaluate=app.repl();evaluate(`apply({type:'reset',epoch:'e',more:false,items:[{kind:'assistant',seq:0,revision:0,at:1,final:true,stop:'stop',error:'',blocks:[{type:'thinking',text:'Work'}]},{kind:'notice',seq:1,revision:0,at:2,final:true,customType:'note',from:'worker',text:'Short note'}]});renderDirty()`);
  evaluate(`window.noticeMark=runMarks.get(openRun(runAt(0))).steps.at(-1);window.noticeMark.detail.textContent='Short note';window.noticeMark.sum.scrollWidth=80;window.noticeMark.sum.clientWidth=100;element('items').clientWidth++;renderDirty()`);
  assert.equal(evaluate("window.noticeMark.child.classList.contains('no-detail')"),true);
  evaluate("window.noticeMark.sum.clientWidth=40;element('items').clientWidth++;renderDirty()");assert.equal(evaluate("window.noticeMark.child.classList.contains('no-detail')"),false);
  evaluate("window.noticeMark.sum.clientWidth=100;element('items').clientWidth++;renderDirty()");assert.equal(evaluate("window.noticeMark.child.classList.contains('no-detail')"),true);
  assert.equal(evaluate("window.noticeMark.child.firstElementChild.querySelector('.ko-run-mark')!==undefined"),true);
});
test('a successful merged send removes only its submitted draft text', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { rootRecords: idleTopicRecords() }); evaluate(`rendered=()=>Promise.resolve();for(const record of rootRecords)apply(record);editor.setText('Beta sent');writeDraft(draftKey({type:'topic',topic:'cccccccc'}),'Gamma earlier')`);
  let release: ((response: object) => void) | undefined;
  Object.assign(app.context, { rpc: async (path: string) => path === '/items' ? ({ epoch:'topics',from:0,more:false,items:[] }) : new Promise(resolve => { assert.equal(path,'/prompt');release=resolve; }) });
  const sent = evaluate('send(activeBinding())'); evaluate(`apply({...state,topics:state.topics.filter(row=>row.id!=='bbbbbbbb'),merged:[['bbbbbbbb','cccccccc']]})`);
  assert.ok(release); release({disposition:'queued'}); await sent;
  assert.deepEqual(evaluate('editor.text()'), 'Gamma earlier');
});
test('stored live notice coverage waits for the matching initial snapshot epoch', async () => {
  const app=await page({scroll:{positions:[]},topics: [[session, { type: 'topic', topic: A }]],since:[[A,'topics',0]]},'raw'),evaluate=app.repl();Object.assign(app.context,{rootRecords:idleTopicRecords()});
  evaluate(`apply(rootRecords[0]);apply({type:'reset',epoch:'topics',more:false,items:[{kind: 'command', seq:0,revision:0,at:1,final:true,result: { type: 'text', level: 'info', text: {text:'Before first send',cut:0} }},{kind:'user',topic:'aaaaaaaa',seq:1,revision:0,at:2,final:true,text:'First send',images:[],attachments:[]}]});renderDirty()`);
  assert.deepEqual(JSON.parse(String(evaluate(`JSON.stringify([...harness.view({type:'topic',topic:A}).items.keys()])`))),[0,1]);
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:A})"), true);
});
test('a live notice outside a reload snapshot is not recovered by topic history', async () => {
  const app=await page({scroll:{positions:[]},topics: [[session, { type: 'topic', topic: A }]],since:[[A,'topics',0]]},'raw'),evaluate=app.repl();
  Object.assign(app.context,{rootRecords:idleTopicRecords(),rpc:async(path:string, init?: { body?: string })=>{const body=JSON.parse(init?.body ?? '{}');assert.equal(path,'/items');assert.equal(body.before,1);return{epoch:'topics',from:1,more:false,items:[]}}});
  evaluate(`rendered=()=>Promise.resolve();apply(rootRecords[0]);editor.setText('Unsent Alpha');apply({type:'reset',epoch:'topics',more:true,items:[{kind:'user',topic:'aaaaaaaa',seq:1,revision:0,at:2,final:true,text:'First send',images:[],attachments:[]}]})`);await evaluate('transcriptHistory.earlier()');evaluate('renderDirty()');
  assert.deepEqual(JSON.parse(String(evaluate(`JSON.stringify([...harness.view({type:'topic',topic:A}).items.keys()])`))),[1]);assert.deepEqual(evaluate('activeTopic()'),A);assert.deepEqual(evaluate('editor.text()'),'Unsent Alpha');
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:A})"), true);
});
test('two deferred draft keys finish independently at their merged destination', async () => {
  const app=await page({scroll:{positions:[]},topics: [[session, { type: 'topic', topic: 'cccccccc' }]]},'raw'),evaluate=app.repl();Object.assign(app.context,{rootRecords:idleTopicRecords()});evaluate(`for(const record of rootRecords)apply(record);editor.setText('Gamma draft');writeDraft(draftKey({type:'topic',topic:'aaaaaaaa'}),'');writeDraft(draftKey({type:'topic',topic:'bbbbbbbb'}),'Failed Beta');pendingSubmissions().submitting.add(draftKey({type:'topic',topic:'aaaaaaaa'}));pendingSubmissions().submitting.add(draftKey({type:'topic',topic:'bbbbbbbb'}));apply({...state,topics:state.topics.filter(row=>row.id==='cccccccc'),merged:[['aaaaaaaa','cccccccc'],['bbbbbbbb','cccccccc']]})`);
  assert.deepEqual(evaluate('pendingSubmissions().deferred.size'),2);
  evaluate(`finishSubmission(state.view.id,draftKey({type:'topic',topic:'aaaaaaaa'}),pendingSubmissions())`);assert.deepEqual(evaluate('editor.text()'),'Gamma draft');assert.deepEqual(evaluate('pendingSubmissions().deferred.size'),1);
  evaluate(`finishSubmission(state.view.id,draftKey({type:'topic',topic:'bbbbbbbb'}),pendingSubmissions())`);assert.deepEqual(evaluate('editor.text()'),'Gamma draft\n\nFailed Beta');assert.deepEqual(evaluate('pendingSubmissions().deferred.size'),0);
});
test('attachment drafts move into an active or hidden destination', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  const result = evaluate(`const from=draftKey({type:'agent',view:'from'}),to=draftKey({type:'agent',view:'to'}),hidden=draftKey({type:'agent',view:'hidden'});draft.view(from);draft.restore([{id:'a',name:'a.txt',path:'/tmp/a.txt',kind:'file',mimeType:'text/plain',size:1}]);draft.view(to);draft.restore([{id:'b',name:'b.txt',path:'/tmp/b.txt',kind:'file',mimeType:'text/plain',size:1}]);draft.move(from,to);const joined=draft.files.map(file=>file.id);draft.move(to,hidden);draft.view(hidden);const moved=draft.files.map(file=>file.id);draft.view(to);JSON.stringify([joined,moved,draft.files])`);
  assert.deepEqual(JSON.parse(String(result)), [['b', 'a'], ['b', 'a'], []]);
});
test('row identities keep block order and distinguish item sources', async () => {
  const app = await page(), evaluate = app.repl();
  evaluate(`accept({kind:'assistant',seq:0,blocks:[{type:'thinking',text:'work'},{type:'text',text:'answer'},{type:'thinking',text:'more'}]});
    accept({kind:'agent',seq:1,revision:0,at:1,final:true,direction:'in',from:{name:'worker'},inbound:{form:'message'},text:{text:'hi',cut:0}});rescope();renderDirty();`);
  assert.equal(evaluate(`JSON.stringify(keysOf(0))`), JSON.stringify(['r0', 't0.1', 'r0.2']));
  assert.equal(evaluate(`JSON.stringify(keysOf(1))`), '[]');
  evaluate(`accept({kind:'user',seq:2,text:'',images:[],attachments:[]});accept({kind:'agent',seq:3,revision:0,at:1,final:true,direction:'in',from:{name:'worker'},inbound:{form:'message'},text:{text:'hi',cut:0}});rescope();renderDirty();`);
  assert.equal(evaluate(`JSON.stringify(keysOf(3))`), JSON.stringify(['r3']));
});

test('unfiltered row ownership reads grow linearly across a tool-only run', async () => {
  const app = await page(), evaluate = app.repl();
  const reads = evaluate(`
    for(let seq=0;seq<200;seq++) accept({kind:'assistant',seq,revision:0,at:0,final:true,stop:'stop',error:'',blocks:[{type:'thinking',text:'work'}]});
    let reads=0; const get=harness.store.items.get.bind(harness.store.items); harness.store.items.get=seq=>{reads++;return get(seq)};
    rescope();renderDirty();
    reads;
  `);
  assert.equal(typeof reads, 'number');
  assert.ok(typeof reads === 'number' && reads <= 200 * 8, `expected at most 1600 item reads, got ${reads}`);
});

test('selected transcript fragments retain Markdown and omit question controls', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const fragment=node('div');
    const p=node('p');p.append('A ',node('strong','bold'),' and ',node('code','code'));fragment.append(p);
    const pre=node('pre'),code=node('code','const x = 1;\\n');code.className='language-ts';pre.append(code);fragment.append(pre);
    const list=node('ul'),li=node('li','item');list.append(li);fragment.append(list);
    const question=node('p'),controls=node('span',undefined,'ko-option-set');controls.append(node('button','Yes'),node('button','No'),node('button','Other'));question.append('Continue?',controls);fragment.append(question);
    window.getSelection=()=>({anchorNode:element('items'),focusNode:element('items'),isCollapsed:false,rangeCount:1,getRangeAt:()=>({cloneContents:()=>fragment.cloneNode(true)}),removeAllRanges(){}});
    return selectionMarkdown(node('p','inside'));
  })()`);
  const expected = 'A **bold** and `code`\n\n```ts\nconst x = 1;\n```\n\n- item\n\nContinue?';
  assert.equal(result, 'inside');
  const written: Record<string, string> = {};
  app.listeners.get('copy')?.({ preventDefault() {}, clipboardData: { setData(type: string, value: string) { written[type] = value; } } });
  assert.equal(written['text/plain'], expected);
  assert.equal(typeof written['text/html'], 'string');
  app.run('quoteSelection()');
  assert.equal(app.text(), expected.split('\n').map(line => line ? '> ' + line : '>').join('\n') + '\n\n');
  assert.ok(app.text().startsWith('> A **bold** and `code`\n>\n> ```ts'));
});

test('quoteSelection appends transcript quotes, preserves composer selections and follows the view', async () => {
  const app = await page(), evaluate = app.repl();
  evaluate(`state={...state,life:{type:'ready'}};
    window.getSelection=()=>({anchorNode:element('items'),focusNode:element('items'),isCollapsed:false,getRangeAt:()=>({cloneContents:()=>node('p','**First** line\\n\\n[Second](url)')}),removeAllRanges(){window.cleared=true}});`);
  evaluate('window.__koComposer=value=>{window.composerState=value};reportComposer()');
  assert.equal(evaluate('window.composerState.type'), 'quote');
  evaluate('window.__koQuoteSelection()');
  assert.equal(app.text(), '> **First** line\n>\n> [Second](url)\n\n');
  assert.equal(evaluate('window.cleared'), true);
  assert.equal(app.context.document.activeElement, app.prompt());
  for (const ending of ['Answer', 'Answer\n', 'Answer\n\n']) {
    evaluate(`editor.setText(${JSON.stringify(ending)});quoteSelection()`);
    assert.equal(app.text(), 'Answer\n\n> **First** line\n>\n> [Second](url)\n\n');
    assert.equal(app.prompt()?.selectionStart, app.text().length);
  }
  evaluate("window.getSelection=()=>null;document.body.focus();quoteSelection();reportComposer()");
  assert.equal(evaluate('window.composerState.type'), 'focus');
  assert.equal(app.context.document.activeElement, app.prompt());
  const before = app.text();
  evaluate("window.getSelection=()=>({anchorNode:element('prompt'),focusNode:element('prompt'),isCollapsed:false,toString:()=> 'selected draft'});quoteSelection()");
  assert.equal(app.text(), before);
  evaluate("state={...state,view:{type:'job',id:'job',path:[]}};document.activeElement=element('items');quoteSelection();reportComposer()");
  assert.equal(evaluate('window.composerState.type'), 'prompt');
  assert.equal(app.text(), before);
  assert.notEqual(app.context.document.activeElement, app.prompt());
  evaluate("apply({...state,type:'state',view:{type:'subagent',id:'child',path:[]}});apply({type:'reset',epoch:'child',items:[],more:false});for(let i=0;i<8;i++)frame();editor.setText('Child draft');window.getSelection=()=>({anchorNode:element('items'),focusNode:element('items'),isCollapsed:false,getRangeAt:()=>({cloneContents:()=>node('p','Child quote')}),removeAllRanges(){}});quoteSelection()");
  assert.equal(app.text(), 'Child draft\n\n> Child quote\n\n');
  evaluate("apply({...state,type:'state',view:{type:'root',id:'root',path:[]}});apply({type:'reset',epoch:'root',items:[],more:false});for(let i=0;i<8;i++)frame();editor.setText('Root draft');apply({...state,type:'state',view:{type:'subagent',id:'child',path:[]}});apply({type:'reset',epoch:'child',items:[],more:false});for(let i=0;i<8;i++)frame()");
  assert.equal(app.text(), 'Child draft\n\n> Child quote\n\n');
  evaluate("apply({...state,type:'state',view:{type:'root',id:'root',path:[]}});apply({type:'reset',epoch:'root',items:[],more:false});for(let i=0;i<8;i++)frame()");
  assert.equal(app.text(), 'Root draft');
});

test('job quoteSelection reports its record and returns the raw selection for the palette', async () => {
  const app = await page(), evaluate = app.repl();
  evaluate("state={...state,view:{type:'job',id:'j1',record:'agents/reviewer/jobs/j1',path:[]}};window.__koComposer=value=>{window.composerState=value};window.getSelection=()=>null;reportComposer()");
  assert.equal(evaluate('JSON.stringify(window.composerState)'), '{"type":"prompt","record":"agents/reviewer/jobs/j1"}');
  assert.equal(evaluate('JSON.stringify(window.__koQuoteSelection())'), '{"record":"agents/reviewer/jobs/j1"}');
  evaluate("window.getSelection=()=>({anchorNode:element('jobv'),focusNode:element('jobv'),isCollapsed:false,toString:()=> '  error: **raw**\\nnext line'});reportComposer()");
  assert.equal(evaluate('window.composerState.type'), 'prompt_quote');
  assert.equal(evaluate('window.__koQuoteSelection().quote'), '  error: **raw**\nnext line');
  evaluate('window.ko=undefined');
  assert.equal(evaluate('quoteSelection()'), undefined);
  assert.equal(app.text(), '');
});

test('quoteSelection restores composer focus from a collapsed composer caret', async () => {
  const app = await page(), evaluate = app.repl();
  evaluate("state={...state,life:{type:'ready'}};editor.setText('Keep the draft');window.getSelection=()=>({anchorNode:element('prompt'),focusNode:element('prompt'),isCollapsed:true});document.activeElement=element('model');quoteSelection()");
  assert.equal(app.context.document.activeElement, app.prompt());
  assert.equal(app.text(), 'Keep the draft');
});

test('browser quote shortcut prevents the default on each modifier platform', async () => {
  for (const platform of ['MacIntel', 'Linux x86_64']) {
    const app = await page();
    Object.assign(app.context, { navigator: { platform } });
    const evaluate = app.repl();
    evaluate("window.ko=undefined;window.getSelection=()=>null;state={...state,life:{type:'ready'}}");
    let prevented = false;
    app.listeners.get('keydown')?.({ key: 'o', metaKey: platform === 'MacIntel', ctrlKey: platform !== 'MacIntel', preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(app.context.document.activeElement, app.prompt());
  }
});

test('an open picker is anchored to its word after the dock resizes', async () => {
  const app = await page(), evaluate = app.repl();
  evaluate("state={...state,life:{type:'ready'},levels:['off','low']};element('thinking').getBoundingClientRect=()=>({left:20,top:300,bottom:318})");
  await evaluate("picker('thinking')");
  assert.equal(evaluate("JSON.stringify(window.pickerShown.anchor)"), JSON.stringify({ left: 20, top: 300, bottom: 318 }));
  evaluate("element('thinking').getBoundingClientRect=()=>({left:30,top:400,bottom:418});resized([{target:element('dock'),borderBoxSize:[{blockSize:160}]}])");
  assert.equal(evaluate("JSON.stringify(window.pickerShown.anchor)"), JSON.stringify({ left: 20, top: 300, bottom: 318 }));
  evaluate("transcript.frame()");
  assert.equal(evaluate("JSON.stringify(window.pickerShown.anchor)"), JSON.stringify({ left: 30, top: 400, bottom: 418 }));
});

test('entry waits for the destination topic frame', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate('for (const record of records) apply(record); showTopic(A); renderDirty()');
  evaluate('showTopic(B)');
  assert.equal(evaluate('transcript.setMark(-1)'), false);
  evaluate('renderDirty()');
  assert.equal(evaluate('transcript.setMark(-1)'), true);
});

test('Inbox keyboard returns reveal a clipped composer', async () => {
  for (const action of ['quote', 'show Inbox', 'lost mark']) {
    const app = await page(undefined, 'raw'), evaluate = app.repl();
    Object.assign(app.context, { records: idleTopicRecords() });
    evaluate(`for (const record of records) apply(record); showTopic('all');
      element('scroll').clientHeight=400;renderDirty();bottomEditor.focus()`);
    assert.equal(evaluate('transcript.setMark(1)'), true);
    evaluate(`renderDirty();element('scroll').scrollTop=200;
      globalThis.landed=false;const applyInput=transcript.input;transcript.input=event=>{if(event.type==='land-end')landed=true;applyInput(event)};`);
    if (action === 'quote') evaluate("renderDirty(); markedRow().append(node('p','Marked message')); window.__koQuoteSelection()");
    else if (action === 'show Inbox') evaluate("showTopic('all')");
    else evaluate("apply({type:'reset',epoch:'mark-lost',more:false,items:[]})");
    assert.equal(evaluate('bottomEditor.hasFocus()'), true, action);
    assert.equal(evaluate('landed'), true, action);
  }
});

test('Space and a letter on an Inbox mark do not edit a draft', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for (const record of records) apply(record); showTopic('all');
    element('scroll').clientHeight=400;renderDirty();bottomEditor.focus();bottomEditor.setText('new draft')`);
  assert.equal(evaluate('transcript.setMark(1)'), true);
  evaluate('renderDirty()');
  const checkKeys = (target: string) => {
    const draftTexts = () => evaluate('JSON.stringify([bottomEditor.text(),inline.text(),[...drafts.values()].map(draft=>draft.text)])');
    const before = draftTexts();
    for (const key of [' ', 'x']) {
      assert.equal(evaluate(`document.activeElement===${target}`), true);
      let prevented = false;
      app.listeners.get('keydown')?.({ key, target: app.context.document.activeElement, preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
      assert.equal(evaluate(`document.activeElement===${target}`), true);
      assert.equal(draftTexts(), before);
    }
  };
  checkKeys('element("items")');
  evaluate('bottomEditor.focus()'); assert.equal(app.handlers()?.leave?.(), true);
  assert.equal(evaluate("fieldHost.getAttribute('aria-label')"), 'New topic, Return edits');
  checkKeys('fieldHost');
  evaluate('focusReply(A);inline.setText("reply draft")'); assert.equal(app.replyHandlers()?.leave?.(), true);
  evaluate('renderDirty()');
  assert.equal(evaluate('markedRow()?.dataset.key'), 'reply:' + A);
  checkKeys('element("items")');
});

test('Inbox body arrows use history and Escape marks the main composer', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl(), requests: string[] = [];
  Object.assign(app.context, { records: idleTopicRecords(), rpc: async (path: string) => { requests.push(path); return { entries: ['prior'] }; } });
  evaluate(`for (const record of records) apply(record); showTopic('all');
    element('scroll').clientHeight=400;renderDirty();document.body.focus();
    globalThis.readerInputs=[];const input=transcript.input;transcript.input=event=>{readerInputs.push(event.type);input(event)}`);
  const key = (key: string, ctrlKey = false) => app.listeners.get('keydown')?.({ key, ctrlKey, target: app.context.document.activeElement, preventDefault() {} });
  key('ArrowUp'); await settle();
  assert.equal(evaluate('readerInputs.length'), 0);
  assert.ok(requests.includes('/history'));
  assert.equal(app.text(), 'prior');
  evaluate('document.body.focus()'); key('ArrowDown'); await settle(); assert.equal(app.text(), '');
  key('p', true); assert.equal(requests.filter(path=>path==='/history').length, 1);
  evaluate('document.body.focus()'); key('Escape'); assert.equal(evaluate('document.activeElement===fieldHost'), true);
  key('ArrowDown'); evaluate('renderDirty()'); assert.equal(evaluate('document.activeElement===element("items")'), true);
});

test('prompt history follows the topic of each composer', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl(), scopes: string[] = [];
  const loads = new Map([[A, ['Alpha prompt']], [B, ['Beta prompt']], ['all', ['Beta prompt', 'Alpha prompt']]]);
  Object.assign(app.context, { records: idleTopicRecords(), rpc: async (path: string, init: { body: string }) => {
    if (path !== '/history') return {};
    const { topic } = JSON.parse(init.body);
    scopes.push(topic);
    return { entries: loads.get(topic) ?? [] };
  } });
  evaluate("for (const record of records) apply(record); showTopic(A); renderDirty()");
  assert.deepEqual(scopes, []);
  for (const [setup, editor, expected] of [
    ['', 'bottomEditor', 'Alpha prompt'],
    ['showTopic(B); renderDirty();', 'bottomEditor', 'Beta prompt'],
    ["showTopic('all'); renderDirty(); focusReply(A);", 'inline', 'Alpha prompt'],
    ['activateInput();', 'bottomEditor', 'Beta prompt'],
    ['', 'bottomEditor', 'Alpha prompt'],
  ]) {
    evaluate(`${setup}${editor}.history(-1)`);
    await settle();
    assert.equal(evaluate(`${editor}.text()`), expected);
  }
  evaluate("showTopic('dddddddd', 'minted'); renderDirty(); bottomEditor.history(-1)");
  await settle();
  assert.equal(app.text(), 'Beta prompt');
  evaluate("apply({...state, topics:[...state.topics, {...state.topics[0], id:'dddddddd'}]}); bottomEditor.history(-1)");
  await settle();
  assert.deepEqual(scopes, [A, B, A, 'all', 'all', 'dddddddd']);
});

test('Inbox Return leaves an offscreen composer marked', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate("for(const record of records)apply(record);showTopic('all');renderDirty();bottomEditor.focus()");
  assert.equal(app.handlers()?.leave?.(), true);
  evaluate("element('scroll').scrollTop=800;renderDirty()");
  assert.equal(evaluate('transcript.inboxComposerWhole()'), false);
  app.listeners.get('keydown')?.({ key: 'Enter', target: app.context.document.activeElement, preventDefault() {} });
  assert.equal(evaluate('document.activeElement===fieldHost'), true);
});

test('Scope and epoch changes clear the marked composer', async () => {
  for (const change of ["apply({type:'reset',epoch:'replacement',more:false,items:[]})",
    'apply({...state,topics:state.topics.filter(row=>row.id!==A),merged:[[A,B]]})']) {
    const app = await page(undefined, 'raw'), evaluate = app.repl();
    Object.assign(app.context, { records: idleTopicRecords() });
    evaluate('for(const record of records)apply(record);showTopic(A);renderDirty();bottomEditor.focus()');
    assert.equal(app.handlers()?.leave?.(), true);
    evaluate(change + ';renderDirty()');
    assert.equal(evaluate("fieldHost.hasAttribute('tabindex') || fieldHost.hasAttribute('role')"), false, change);
  }
});

test('Inbox body input reveals the composer', async () => {
  for (const key of ['ArrowUp', 'ArrowDown', 'x', 'paste']) {
    const app = await page(undefined, 'raw'), evaluate = app.repl();
    Object.assign(app.context, { records: idleTopicRecords() });
    evaluate(`for(const record of records)apply(record);showTopic('all');
      Object.assign(element('scroll'),{clientHeight:400,scrollHeight:1400});renderDirty();document.body.focus();
      element('scroll').scrollTop=800;renderDirty()`);
    assert.equal(evaluate('transcript.inboxComposerWhole()'), false);
    const event = { key, target: app.context.document.body, clipboardData: { files: [], items: [], getData: () => 'pasted' }, preventDefault() {} };
    app.listeners.get(key === 'paste' ? 'paste' : 'keydown')?.(event);
    evaluate('renderDirty()');
    const geometry = evaluate("JSON.stringify([element('scroll').scrollTop,transcript.last.head,transcript.last.lead,transcript.scroll.mode.kind])");
    assert.equal(evaluate('transcript.inboxComposerWhole()'), true, `${key}: ${geometry}`);
  }
});


test('Inbox arrows mark messages across threads, then Return shows their topic', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for (const record of records) apply(record); showTopic('all');
    const user = (seq, topic) => ({ kind:'user', seq, topic, revision:0, at:0, final:true, text:'Message '+seq, images:[], attachments:[] });
    apply({type:'reset',epoch:'inbox-keys',more:false,items:[user(1,A),user(2,B)]});
    element('scroll').clientHeight=400;renderDirty();bottomEditor.focus()`);
  const key = (key: string) => {
    let prevented = false;
    app.listeners.get('keydown')?.({ key, target: app.context.document.activeElement, preventDefault() { prevented = true; } });
    evaluate('renderDirty()');
    assert.equal(prevented, true);
  };
  const mark = () => evaluate('markedRow()?.dataset.key');
  const first = evaluate('transcript.view.rows.find(row=>row.kind==="user").key');
  const second = evaluate('transcript.view.rows.filter(row=>row.kind==="user")[1].key');
  const enter = () => { assert.equal(app.handlers()?.leave?.(), true); key('ArrowDown'); };
  enter(); assert.equal(mark(), first);
  key('ArrowUp'); assert.equal(evaluate('document.activeElement===fieldHost'), true); key('Enter');
  assert.equal(evaluate('bottomEditor.hasFocus()'), true);
  enter();
  const topic = first === 'u1' ? A : B;
  key('ArrowDown'); assert.equal(mark(), 'reply:' + topic);
  key('Enter'); assert.equal(evaluate('inline.hasFocus()&&focusedReply.topic'), topic);
  evaluate('inline.setText("reply draft")'); assert.equal(app.replyHandlers()?.leave?.(), true); evaluate('renderDirty()');
  assert.equal(mark(), 'reply:' + topic);
  assert.equal(evaluate('document.activeElement===element("items")'), true);
  key('Escape'); assert.equal(evaluate('bottomEditor.hasFocus()'), true);
  assert.equal(evaluate(`draftText(draftKey({type:'topic',topic:${JSON.stringify(topic)}}))`), 'reply draft');
  enter(); key('ArrowDown'); key('ArrowDown'); assert.equal(mark(), second);
  key('Escape'); assert.equal(evaluate('allTopics()&&bottomEditor.hasFocus()'), true); assert.equal(mark(), undefined);
  enter(); key('ArrowDown'); key('ArrowDown'); key('Enter');
  assert.equal(evaluate('allTopics()'), false); assert.equal(evaluate('bottomEditor.hasFocus()'), true);
  assert.equal(evaluate('activeTopic()'), second === 'u1' ? A : B);
});

test('Tab and Shift-Tab switch between a chat and topics', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate('for(const record of records)apply(record);showTopic(A);renderDirty();bottomEditor.focus()');
  const key = (key: string, shiftKey = false) => {
    let prevented = false;
    app.listeners.get('keydown')?.({ key, shiftKey, target: app.context.document.activeElement, preventDefault() { prevented = true; } });
    return prevented;
  };
  assert.equal(app.handlers()?.tab?.(), true);
  assert.equal(evaluate('document.activeElement===element("test-topic-list")'), true);
  assert.equal(key('q'), true); assert.equal(app.text(), '');
  assert.equal(key('Tab', true), true);
  assert.equal(evaluate('bottomEditor.hasFocus()'), true);
  assert.equal(app.handlers()?.leave?.(), true);
  assert.equal(evaluate('document.activeElement===fieldHost'), true);
  assert.equal(key('Tab'), true);
  assert.equal(evaluate('document.activeElement===element("test-topic-list")'), true);
  assert.equal(evaluate('element("items").getAttribute("aria-activedescendant")'), null);
  assert.equal(key('Escape'), true);
  assert.equal(evaluate('bottomEditor.hasFocus()'), true);
  evaluate(`const job={name:'build',command:'make',service:false,startedAt:1,place:{type:'mac'},log:'/tmp/log'};
    openView({...state,view:{type:'job',id:'job',record:'job-record',path:[...state.view.path,{id:'job',name:'build',type:'job'}],job}});
    viewRecord({type:'job-reset',view:'job',epoch:'bytes',start:0,end:0,data:''});renderDirty();document.body.focus()`);
  assert.equal(evaluate('state.view.type'), 'job');
  assert.equal(key('Tab'), true);
  assert.equal(evaluate('document.activeElement===element("test-topic-list")'), true);
  assert.equal(key('Tab'), true);
  assert.equal(evaluate('bodyActive()'), true);
  assert.equal(evaluate('markedRow()'), undefined);
});

test('Tab outside the composer returns focus without changing dialog keys', async () => {
  const app = await page();
  app.run("state={...state,life:{type:'ready'}};document.body.focus()");
  for (const shiftKey of [false, true]) {
    let prevented = false;
    app.listeners.get('keydown')?.({ key: 'Tab', shiftKey, target: app.context.document.body, preventDefault() { prevented = true; } });
    assert.equal(prevented, true, 'page Tab must prevent focus navigation');
    assert.equal(app.context.document.activeElement, app.prompt());
  }
  app.run("state={...state,dialogs:[{id:'q',method:'input',title:'Question'}]};dialogs();node('input').focus()");
  const input = app.context.document.activeElement;
  let prevented = false;
  app.listeners.get('keydown')?.({ key: 'Tab', target: input, preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(app.context.document.activeElement, input);
});

test('a transcript epoch reset closes completion from the prior session', async () => {
  const fixture = await page();
  fixture.run("apply({type:'reset',epoch:1,items:[],more:false})");
  assert.equal(fixture.completionResets(), 1);
});

test('user messages separate quote answers without changing assistant Markdown', async () => {
  const fixture = await page(), rendered: string[] = [];
  fixture.context.markdown = (user = false) => {
    const render = markdown(user);
    return (...args: Parameters<typeof render>) => {
      const blocks = render(...args);
      rendered.push(blocks.map(block => block.html).join(''));
      return blocks;
    };
  };
  fixture.run(`
    put({kind:'user',seq:0,at:1,text:'> q\\nanswer',images:[],attachments:[]});
    put({kind:'assistant',seq:1,at:2,final:true,stop:'stop',error:'',blocks:[{type:'text',text:'> q\\nanswer'}]});
  `);
  assert.deepEqual(rendered, ['<blockquote>\n<p>q</p>\n</blockquote>\n<p>answer</p>\n', '<blockquote>\n<p>q\nanswer</p>\n</blockquote>\n']);
});

test('bang composer mode and live command render without blocking agent controls', async () => {
  const fixture = await page();
  const shown = fixture.run(`
    state={...state,life:{type:'ready'}};
    editor.setText('!!echo hi');
    if (!element('field').classList.contains('ko-draft-code')) throw Error('missing bang font');
    state.bash=[{id:'ko-run',phase:'running',command:'echo hi',excludeFromContext:true,started:1000,output:{text:'live',cut:0}}];
    editor.setText(''); renderDirty(); refreshComposer(); renderWork();
    if (element('prompt').children[0].placeholder !== 'running… ⌃C cancels') throw Error('missing running placeholder');
    if (transcript.rowEl('cko-run')) throw Error('a running command is in the chat');
    editor.setText('!next');
    if (canSend(activeBinding())) throw Error('second command accepted');
    const line=window.workShown;
    state.bash=[{...state.bash[0],phase:'completed',ended:2000,result:{output:{text:'live',cut:0},cancelled:false,truncated:false,exit:0}}]; renderDirty(); renderWork();
    [line,workHost.hidden,!!transcript.rowEl('cko-run')];
  `);
  assert.deepEqual(JSON.parse(JSON.stringify(shown[0])), { type: 'command', topics: [{ id: fixtureTopic, name: 'New topic', colour: '0' }], since: 1000, steps: [{ key: 'bash:ko-run', start: 1000, name: '!', summary: 'echo hi', state: { type: 'live' } }] });
  assert.deepEqual(JSON.parse(JSON.stringify(shown.slice(1))), [true, true], 'the finished command enters the chat and the line goes');
  assert.equal(fixture.elements.has('status'), false);
  assert.equal(fixture.elements.has('dot'), false);
});

test('bang attachments stay in the draft, turn red with a notice and new file drops are refused', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = await page();
  const notice = 'a command takes no attachments';
  const leave = app.run(`
    state={...state,life:{type:'ready'}};
    draft.restore([{id:'keep',name:'notes.md',path:'/tmp/notes.md',kind:'file',mimeType:'text/markdown',size:1}]);
    if (window.chipsShown[0].tone==='error') throw Error('chip refused outside a command');
    editor.setText('!echo hi');
    if (canSend(activeBinding()) || draft.count!==1) throw Error('attachment was sent or removed');
    if (window.chipsShown[0].tone!=='error') throw Error('chip not refused');
    if (window.chipNotice!=='${notice}') throw Error('missing notice: '+window.chipNotice);
    (()=>{editor.setText('normal');return [window.chipsShown[0].tone==='error',!window.chipNotice]});
  `);
  let prevented = false;
  app.listeners.get('drop')?.({ defaultPrevented: false, dataTransfer: { files: [{}], items: [] }, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(Reflect.get(app.context.window, 'dockShown').alert ?? '', '');
  assert.deepEqual(JSON.parse(JSON.stringify(leave())), [false, true]);
  assert.equal(Reflect.get(app.context.window, 'dockShown').alert ?? '', '');
});

test('Control-C stops a concurrent command before the turn', async () => {
  const app = await page(), requests: string[] = [];
  app.context.rpc = async (path?: string, init?: { body?: string }) => {
    requests.push(path === '/abort' ? `${path}:${JSON.parse(init?.body ?? '{}').target}` : path ?? '');
    return { steering: [], followUp: [] };
  };
  const cancelling = app.run(`state={...state,life:{type:'ready'},turn:{since:0,from:0,topics:[]},bash:[{id:'run',phase:'running',command:'echo',excludeFromContext:false,started:1,output:{text:'',cut:0}}]};(()=>{state.bash[0].phase='cancelling'})`);
  const stop = () => app.listeners.get('keydown')?.({ key: 'c', ctrlKey: true, target: app.prompt(), preventDefault() {} });
  stop(); await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(requests, ['/abort:command']);
  cancelling();
  stop(); await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(requests, ['/abort:command', '/queueClear', '/abort:turn']);
});

test('two Escapes keep the draft before and after Control-C stops a turn', async () => {
  const app = await page(), evaluate = app.repl(), requests: string[] = [];
  app.context.rpc = async (path?: string, init?: { body?: string }) => {
    requests.push(path === '/abort' ? `${path}:${JSON.parse(init?.body ?? '{}').target}` : path ?? '');
    if (path === '/abort') evaluate('state={...state,turn:undefined}');
    return { steering: [], followUp: [] };
  };
  evaluate("state={...state,life:{type:'ready'},turn:{since:0,from:0,topics:[]}};editor.setText('draft')");
  const press = (key: string, ctrlKey = false) => {
    let prevented = false;
    app.listeners.get('keydown')?.({ key, ctrlKey, target: app.prompt(), preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
  };
  press('Escape'); press('Escape');
  assert.equal(app.text(), 'draft');
  assert.deepEqual(requests, []);
  press('c', true); await new Promise<void>(resolve => setImmediate(resolve));
  press('Escape'); press('Escape');
  assert.equal(app.text(), 'draft');
  assert.deepEqual(requests, ['/queueClear', '/abort:turn']);
});

test('Stop takes back the prompts of its topic before the abort, and sends no abort when the turn ended meanwhile', async () => {
  for (const ended of [false, true]) {
    const app = await page(), evaluate = app.repl(), requests: string[] = [];
    app.context.rpc = async (path?: string) => {
      requests.push(path ?? '');
      if (path === '/queueClear' && ended) evaluate('state={...state,turn:undefined}');
      return path === '/queueClear' ? { steering: [{ id: 'taken', topic: fixtureTopic, text: 'queued prompt', attachments: [] }], followUp: [] } : {};
    };
    const draft = await evaluate("state={...state,life:{type:'ready'},turn:{since:0,from:0,topics:[]}};editor.setText('');stop().then(()=>editor.text())");
    assert.deepEqual(requests, ended ? ['/queueClear'] : ['/queueClear', '/abort']);
    assert.equal(draft, 'queued prompt');
  }
});

test('Stop still aborts the turn when the take-back fails', async () => {
  const app = await page(), requests: string[] = [];
  app.context.rpc = async (path?: string) => { requests.push(path ?? ''); if (path === '/queueClear') throw new Error('no answer'); return {}; };
  await app.run("state={...state,life:{type:'ready'},turn:{since:0,from:0,topics:[]}};stop()");
  assert.deepEqual(requests, ['/queueClear', '/abort']);
});

test('prompt history restores the draft selection and exits after an edit', async () => {
  let loads = 0;
  const history = promptHistory(async () => { loads++; return ['newest', 'older']; });
  const draft = { text: 'unfinished draft', anchor: 2, head: 6 };
  assert.deepEqual(await history.move(-1, draft), { text: 'newest', anchor: 0, head: 0 });
  assert.deepEqual(await history.move(-1, draft), { text: 'older', anchor: 0, head: 0 });
  assert.deepEqual(await history.move(1, draft), { text: 'newest', anchor: 6, head: 6 });
  assert.deepEqual(await history.move(1, draft), draft);
  await history.move(-1, draft); history.reset();
  assert.equal(await history.move(1, draft), undefined);
  assert.equal(loads, 2);
});

test('prompt history can load a new scope before the old request returns', async () => {
  const old = Promise.withResolvers<string[]>();
  let load = old.promise;
  const history = promptHistory(() => load), draft = { text: '', anchor: 0, head: 0 };
  const pending = history.move(-1, draft);
  history.reset();
  load = Promise.resolve(['current']);
  assert.deepEqual(await history.move(-1, draft), { text: 'current', anchor: 0, head: 0 });
  old.resolve(['old']);
  assert.equal(await pending, undefined);
});

test('/copy starts a promised clipboard write in the submit handler and keeps its result in the originating view', async () => {
  for (const switched of [false, true]) {
    const app = await page();
    let write: Promise<Blob> | undefined;
    let finish: (() => void) | undefined;
    Object.assign(app.context, { Blob, ClipboardItem: class { data: { 'text/plain': Promise<Blob> }; constructor(data: { 'text/plain': Promise<Blob> }) { this.data = data; } }, navigator: { clipboard: {
      write(items: { data: { 'text/plain': Promise<Blob> } }[]) { write = items[0].data['text/plain']; return new Promise<void>(resolve => { finish = resolve; }); },
    } } });
    const run = app.repl();
    const pending = run(`
      state={...state,life:{type:'ready'}};editor.setText('/copy');
      let answer;callApi=()=>new Promise(resolve=>{answer=resolve});
      const sent=send(activeBinding());
      ({sent,reply:()=>answer({disposition:'handled',action:{type:'copy',text:'**raw** tail'}})});
    `);
    assert.ok(pending && typeof pending === 'object' && 'reply' in pending && typeof pending.reply === 'function' && 'sent' in pending);
    assert.ok(write, 'the write starts before the command answers');
    assert.equal(run("window.dockShown.alert"), '');
    pending.reply();
    assert.equal(await (await write).text(), '**raw** tail');
    if (switched) run("state={...state,view:{...state.view,id:'another-view'}};window.dockShown.alert='new view notice'");
    assert.ok(finish); finish(); await pending.sent;
    assert.equal(run("window.dockShown.alert"), switched ? 'new view notice' : 'Copied 12 characters');
  }
});

test('/copy warns when the clipboard refuses a write', async () => {
  const app = await page();
  Object.assign(app.context, { Error, Blob, ClipboardItem: class {}, navigator: { clipboard: { write: () => Promise.reject(new Error('denied')) } } });
  const result = await app.run(`
    state={...state,life:{type:'ready'}};editor.setText('/copy');
    callApi=async()=>({disposition:'handled',action:{type:'copy',text:'raw'}});
    send(activeBinding()).then(()=>window.dockShown.alert);
  `);
  assert.equal(result, 'Copy failed: denied');
});

test('/copy keeps an empty response warning local and does not clear the clipboard', async () => {
  const app = await page();
  let writes = 0;
  Object.assign(app.context, { Blob, ClipboardItem: class { data: { 'text/plain': Promise<Blob> }; constructor(data: { 'text/plain': Promise<Blob> }) { this.data = data; } }, navigator: { clipboard: { write: async (items: { data: { 'text/plain': Promise<Blob> } }[]) => { await items[0].data['text/plain']; writes++; } } } });
  const result = await app.run(`
    state={...state,life:{type:'ready'}};editor.setText('/copy');
    callApi=async()=>({disposition:'handled',action:{type:'warning',text:'No assistant response to copy.'}});
    send(activeBinding()).then(()=>window.dockShown.alert);
  `);
  assert.equal(writes, 0);
  assert.equal(result, 'No assistant response to copy.');
});

test('questions project method, detail, expiry and queued requests and send scoped answers', async () => {
  const app = await page(), evaluate = app.repl(), requests: unknown[] = [];
  app.context.rpc = async (path?: string, init?: { body?: string }) => { requests.push([path, JSON.parse(init?.body ?? '{}')]); return {}; };
  evaluate("state={...state,sessionId:'s',dialogs:[{id:'q',method:'input',title:'Question',message:'Detail',placeholder:'Answer',timeout:5000,expires:1700000017000},{id:'next',title:'Next'}]};dialogs()");
  const question = JSON.parse(String(evaluate('JSON.stringify(window.questionShown)')));
  assert.equal(question.method, 'input');
  assert.equal(question.detail, 'Detail');
  assert.equal(question.placeholder, 'Answer');
  assert.equal(question.expires, 1700000017000);
  assert.deepEqual(question.queued, {count:1,next:'Next'});
  assert.equal(await evaluate("window.questionActions.answer('q',{type:'value',value:'typed'})"), true);
  assert.deepEqual(requests, [['/dialog',{sessionId:'s',id:'q',type:'value',value:'typed'}]]);
});

test('the question of a login gets its page, and no other text than its own', async () => {
  const app = await page(), evaluate = app.repl();
  const shown = (dialog: object) => { Object.assign(app.context, { dialog }); evaluate("state={...state,sessionId:'s',dialogs:[{id:'q',title:'Log in to Fake',...dialog}]};dialogs()"); return JSON.parse(String(evaluate('JSON.stringify(window.questionShown)'))); };
  const common = { id: 'q', title: 'Log in to Fake', whilePending: 'locked' };
  assert.deepEqual(shown({ method: 'secret', placeholder: 'sk-…' }), { ...common, method: 'secret', placeholder: 'sk-…' });
  assert.deepEqual(shown({ method: 'search', options: ['A · a'] }), { ...common, method: 'search', options: ['A · a'] });
  for (const dialog of [{ method: 'browser', url: 'https://a.test/', message: 'Finish there', code: 'AB-12' }, { method: 'paste', url: 'https://a.test/', message: 'Paste the code' }, { method: 'wait', message: 'Waiting for Fake…' }]) assert.deepEqual(shown(dialog), { ...common, ...dialog, detail: dialog.message });
});

type Element = { type: unknown; props: Record<string, unknown> };
const isElement = (value: unknown): value is Element => typeof value === 'object' && value !== null && 'type' in value && 'props' in value;
// The component with hooks of its own, because Node has no DOM.
async function questions() {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const compiled = await build({
    stdin: { contents: "import {mountQuestion} from './page/question.tsx';globalThis.mountQuestion=mountQuestion;", resolveDir: root },
    bundle: true, write: false, platform: 'node', format: 'iife', jsx: 'automatic',
    plugins: [{ name: 'hooks', setup(builder) {
      builder.onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, ({ path }) => ({ path, namespace: 'hooks' }));
      builder.onLoad({ filter: /.*/, namespace: 'hooks' }, () => ({ contents: `
        const cells=globalThis.cells??={at:0,list:[]},cell=make=>cells.list[cells.at++]??=make();
        exports.useState=first=>{const own=cell(()=>({value:typeof first==='function'?first():first}));return[own.value,next=>{own.value=typeof next==='function'?next(own.value):next}]};
        exports.useRef=value=>cell(()=>({current:value}));exports.useId=()=>'id';exports.useEffect=exports.useLayoutEffect=()=>{};
        exports.flushSync=run=>run();exports.createRoot=()=>({render(tree){globalThis.shown=tree}});
        exports.Fragment='fragment';exports.jsx=exports.jsxs=(type,props)=>({type,props});` }));
    } }],
  });
  const answers: unknown[] = [], copies: string[] = [], selected: unknown[] = [];
  class Button {}
  class Anchor {}
  const context: Record<string, unknown> & { shown?: { type(props: unknown): Element; props: unknown } } = { HTMLButtonElement: Button, HTMLAnchorElement: Anchor, window: { getSelection: () => ({ selectAllChildren(node: unknown) { selected.push(node); } }) }, navigator: { clipboard: { writeText: async (text: string) => { copies.push(text); } } } };
  runInNewContext(compiled.outputFiles[0].text, context);
  const show = context.mountQuestion;
  assert.ok(typeof show === 'function');
  const open = (question: object) => {
    context.cells = Object.assign(context.cells ?? {}, { at: 0, list: [] });
    answers.length = 0;
    show(null, { answer: async (_id: string, value: object) => { answers.push({ ...value }); return true; } })({ id: 'q', title: 'Title', whilePending: 'locked', ...question });
    const tree = (): Element[] => {
      Object.assign(context.cells ?? {}, { at: 0 });
      const walk = (node: unknown): Element[] => Array.isArray(node) ? node.flatMap(walk) : isElement(node) ? [node, ...walk(node.props.children)] : [];
      assert.ok(context.shown);
      return walk(context.shown.type(context.shown.props));
    };
    const call = (element: Element | undefined, name: string, value?: unknown) => { const run = element?.props[name]; assert.ok(typeof run === 'function', name); run(value); };
    const field = () => tree().find(({ props }) => 'state' in props && 'onChange' in props), main = () => tree().find(({ props }) => props.kind === 'main'), list = () => tree().find(({ props }) => 'rows' in props);
    return {
      tree, field, main, type: (text: string) => { call(field(), 'onChange', text); }, press: () => { call(main(), 'onClick'); },
      rows: () => { const rows: unknown = list()?.props.rows; assert.ok(Array.isArray(rows)); return rows.map(({ text }) => text); }, marked: () => list()?.props.marked,
      key(key: string, target: object = {}) {
        let taken = false;
        call(tree()[0], 'onKeyDownCapture', { key, target, nativeEvent: {}, preventDefault() { taken = true; }, stopPropagation() {} });
        return taken;
      },
    };
  };
  return { open, answers, copies, selected, context, Anchor };
}

test('the provider list filters by name and id, keeps digits in its field and answers with the marked row', async () => {
  const { open, answers } = await questions(), options = ['Anthropic · anthropic ✓', 'OpenAI · openai', 'ChatGPT · openai-codex', 'Z.AI 4 · zai'];
  const list = open({ method: 'search', options });
  assert.deepEqual([list.rows(), list.field()?.props.value], [options, '']);
  assert.equal(list.key('ArrowDown'), true); assert.equal(list.marked(), 1);
  list.type('CHATgpt'); assert.deepEqual([list.rows(), list.marked()], [['ChatGPT · openai-codex'], 0]);
  list.type('openai'); assert.deepEqual(list.rows(), options.slice(1, 3));
  for (const key of ['4', 'Home', 'End', 'ArrowLeft', 'a']) assert.equal(list.key(key), false, `${key} stays in the field`);
  assert.equal(list.key('ArrowDown'), true); assert.equal(list.marked(), 1);
  list.type('sk-pasted-by-mistake');
  assert.deepEqual([list.rows(), list.main()?.props.disabled], [[], true]);
  assert.ok(list.tree().some(({ props }) => props.children === 'no matches'));
  list.key('Enter'); list.press();
  assert.deepEqual(answers, []);
  list.type('openai'); list.key('ArrowDown'); list.key('Enter');
  assert.deepEqual(answers, [{ type: 'value', value: 'ChatGPT · openai-codex' }]);
  const escaped = open({ method: 'search', options });
  escaped.type('sk-pasted-by-mistake'); escaped.key('Escape');
  assert.deepEqual(answers, [{ type: 'cancelled' }]);
  const select = open({ method: 'select', options });
  assert.equal(select.key('3'), true); assert.equal(select.marked(), 2);
});

test('a key field saves only a key, and the page of a login gives a link and a code to copy', async () => {
  const { open, answers, copies, selected, context, Anchor } = await questions();
  const secret = open({ method: 'secret' });
  assert.equal(secret.field()?.props.kind, 'secret');
  for (const empty of ['', '  ']) { secret.type(empty); assert.equal(secret.main()?.props.disabled, true); secret.key('Enter'); }
  assert.deepEqual(answers, []);
  secret.type('sk-1'); assert.equal(secret.main()?.props.disabled, false); secret.key('Enter');
  assert.deepEqual(answers, [{ type: 'value', value: 'sk-1' }]);
  const url = 'https://a.test/login';
  const link = (dialog: ReturnType<typeof open>) => { const props = dialog.tree().find(({ type }) => type === 'a')?.props; return [props?.href, props?.target, props?.rel]; };
  const device = open({ method: 'browser', url, code: 'AB-12' });
  assert.deepEqual(link(device), [url, '_blank', 'noopener noreferrer']);
  assert.equal(device.key('Enter', new Anchor()), false, 'Enter on the link opens it');
  device.key('Enter'); device.press();
  assert.deepEqual([copies, answers], [['AB-12', 'AB-12'], []]);
  const browser = open({ method: 'browser', url });
  browser.key('Enter');
  assert.deepEqual([browser.main(), answers], [undefined, []]);
  browser.key('Escape'); assert.deepEqual(answers, [{ type: 'cancelled' }]);
  const wait = open({ method: 'wait', detail: 'Waiting for Fake…' });
  wait.key('Enter'); assert.deepEqual([wait.main(), answers], [undefined, []]);
  wait.key('Escape'); assert.deepEqual(answers, [{ type: 'cancelled' }]);
  for (const clipboard of [undefined, { writeText: async () => { throw Error('refused'); } }]) {
    Object.assign(context, { navigator: { clipboard } });
    const refused = open({ method: 'browser', url, code: 'AB-12' }), code = {}, count = selected.length;
    const ref = refused.tree().find(({ props }) => props.className === 'koa-question-code')?.props.ref;
    assert.ok(typeof ref === 'object' && ref !== null); Object.assign(ref, { current: code });
    refused.key('Enter');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([selected.slice(count).map(node => node === code), refused.tree().some(({ props }) => Array.isArray(props.children) && props.children[0] === 'Copied')], [[true], false]);
  }
  const paste = open({ method: 'paste', url });
  assert.deepEqual([link(paste)[0], paste.field()?.props.kind], [url, 'exact']);
  paste.type('the-code'); paste.key('Enter');
  assert.deepEqual(answers, [{ type: 'value', value: 'the-code' }]);
});

test('a key after /login reaches neither the page storage nor the drafts of koa', async () => {
  const app = await draftPage(new Map()), secret = 'sk-very-secret';
  const stored = () => JSON.stringify([[...app.storage], app.koa.saves]);
  for (const text of [`/login openai ${secret}`, `\n  /login ${secret}`, `/logout ${secret}`]) {
    app.koa.lose('before'); app.type(text); assert.ok(outboxOf(app)); await app.save(); assert.doesNotMatch(stored(), /very-secret/);
    app.koa.lose(undefined); await app.save(); assert.doesNotMatch(stored(), /very-secret/);
    const { text: kept, selection } = app.koa.of(session)[B];
    assert.deepEqual([kept, selection], [text.includes('logout') ? '/logout ' : '/login ', { anchor: kept.length, head: kept.length }]);
    app.evaluate('draftStore.reconnected();draftStore.open({session:state.sessionId,view:state.view.id})'); await app.settled();
    assert.equal(app.text(), text, 'the field keeps what the user types');
  }
  const prompts: object[] = [];
  Object.assign(app.app.context, { rpc: async (path: string, options: { body: string }) => { if (path !== '/prompt') return {}; prompts.push(JSON.parse(options.body)); throw rpcFailure({ message: 'koa is not ready' }); } });
  app.type(`/login openai ${secret}`);
  await app.evaluate('send(activeBinding())'); await app.save();
  assert.equal(prompts.length, 1);
  assert.equal(app.text(), `/login openai ${secret}`);
  assert.doesNotMatch(stored(), /very-secret/);
  app.type('/login'); await app.save(); assert.equal(app.koa.of(session)[B].text, '/login');
});

test('a /login draft that meets another text is left out: no key is stored and no prompt is lost', async () => {
  const secret = 'sk-very-secret', typed = `/login openai ${secret}`;
  const open = async () => {
    const app = await draftPage(new Map()), bodies: [string, string][] = [];
    let answer: (path: string) => unknown = () => ({});
    app.app.context.rpc = async (path = '', init?: { body?: string }) => { bodies.push([path, init?.body ?? '']); return answer(path); };
    const clean = async (texts: Record<string, string>, but: string[] = []) => {
      for (const lost of ['before', undefined] as const) {
        app.koa.lose(lost); app.evaluate('draftChanged(draftKey(inputTarget()))'); await app.save();
        assert.doesNotMatch(JSON.stringify([[...app.storage], app.koa.saves, bodies.filter(([path]) => !but.includes(path))]), /very-secret/);
      }
      assert.deepEqual(Object.fromEntries(Object.entries(app.koa.of(session)).map(([name, { text }]) => [name, text])), texts);
    };
    return { ...app, bodies, clean, answers: (next: typeof answer) => { answer = next; } };
  };
  const failed = await open(), refusal = Promise.withResolvers<never>();
  failed.answers(path => path === '/prompt' ? refusal.promise : {});
  failed.type(typed); const sent = failed.evaluate('send(activeBinding())');
  failed.type('a prompt'); refusal.reject(rpcFailure({ message: 'koa is not ready' })); await sent;
  assert.equal(failed.text(), 'a prompt');
  await failed.clean({ [B]: 'a prompt' }, ['/prompt']);

  for (const [inA, inB] of [[typed, 'a prompt'], ['a prompt', typed]]) {
    const merged = await open();
    merged.evaluate(`showTopic('${A}')`); merged.type(inA); merged.evaluate(`showTopic('${B}')`); merged.type(inB);
    merged.evaluate("apply({...state,topics:state.topics.filter(topic=>topic.id!==A),merged:[[A,B]]})");
    assert.equal(merged.text(), 'a prompt');
    await merged.clean({ [B]: 'a prompt' });
  }

  const back = await open();
  back.answers(path => path === '/queueClear' ? { steering: [{ id: 'one', text: 'a prompt', topic: B, attachments: [] }], followUp: [] } : {});
  back.type('/login '); await back.evaluate('takeBack()');
  assert.equal(back.text(), 'a prompt');
  await back.clean({ [B]: 'a prompt' });

  for (const edited of [A, B]) {
    const editor = await open(), other = edited === A ? B : A;
    editor.answers(path => path === '/editorOpen' ? { pane: 'pane_10' } : {});
    editor.evaluate(`showTopic('${other}')`); editor.type('a prompt'); editor.evaluate(`showTopic('${edited}')`); editor.type(typed);
    await editor.evaluate('openEditor()');
    assert.equal(editor.text(), '/login ', 'the field shows what the editor has');
    const { opener, text } = JSON.parse(editor.bodies.find(([path]) => path === '/editorOpen')?.[1] ?? '{}');
    assert.equal(text, '/login ');
    editor.evaluate(`apply({...state,topics:state.topics.filter(topic=>topic.id!==A),merged:[[A,B]],editor:{id:'done',opener:'${opener}',text:'/login '}})`);
    assert.equal(editor.evaluate(`draftText(draftKey({type:'topic',topic:B}))`), 'a prompt');
    await editor.clean({ [B]: 'a prompt' });
  }
});

test('built-in results keep attachments and open the requested picker', async () => {
  const f = await page();
  const result = await f.run(`
    state={...state,life:{type:'ready'},levels:['low','high']};
    draft.restore([{id:'file',name:'notes',path:'/tmp/notes',size:2,kind:'file'}]);
    editor.setText('/thinking');
    callApi=async()=>({disposition:'handled',action:{type:'picker',kind:'thinking',search:''}});
    send(activeBinding()).then(()=>[draft.count,editor.text(),element('picker').hidden]);
  `);
  assert.deepEqual(Array.from(result), [1, '', false]);
});

test('a reload record reloads the page', async () => {
  const f = await page();
  const reloads: number[] = [];
  Object.assign(f.context, { location: { reload: () => reloads.push(1) } });
  f.run("connect();rootStream.source.take({type:'reload'})");
  assert.deepEqual(reloads, [1]);
});

test('take-back shortcut shares one in-flight request and never aborts', async () => {
  const f = await page();
  const result = await f.run(`
    state={...state,life:{type:'ready'}}; editor.setText('draft');
    const paths=[];let release;
    callApi=path=>{paths.push(path);return new Promise(resolve=>{release=resolve})};
    const requestOne=takeBack(),requestTwo=takeBack();
    release({steering:[{text:'steer',topic:fixtureTopic,attachments:[]}],followUp:[{text:'later',topic:fixtureTopic,attachments:[]}]});
    Promise.all([requestOne,requestTwo]).then(()=>[paths.join(','),editor.text()]);
  `);
  assert.deepEqual(Array.from(result), ['/queueClear', 'draft\n\nsteer\n\nlater']);
});

test('an extension-handled prompt retains its attachments with a none action', async () => {
  const f = await page();
  const result = await f.run(`
    state={...state,life:{type:'ready'}};
    draft.restore([{id:'file',name:'notes',path:'/tmp/notes',size:2,kind:'file'}]);
    editor.setText('/custom');callApi=async()=>({disposition:'handled',action:{type:'none'}});
    send(activeBinding()).then(()=>[draft.count,editor.text(),window.dockShown.alert]);
  `);
  assert.deepEqual(Array.from(result), [1, '', '']);
});

for (const frameFirst of [true, false]) test(`a handled ordinary prompt clears attachments (frame first: ${frameFirst})`, async () => {
  const f = await page(), evaluate = f.repl();
  evaluate(`state={...state,life:{type:'ready'}};
    draft.restore([{id:'file',name:'notes',path:'/tmp/notes',size:2,kind:'file'}]);
    editor.setText('consumed prompt');
    callApi=()=>new Promise(resolve=>{window.answer=resolve});window.sent=send(activeBinding())`);
  if (frameFirst) evaluate('renderDirty()');
  await evaluate(`window.answer({disposition:'handled',row:false,action:{type:'none'}});window.sent`);
  evaluate('renderDirty()');
  assert.equal(evaluate('editor.text()'), '');
  assert.equal(evaluate('draft.count'), 0);
});

test('Return during compaction keeps the draft and attachments without a request', async () => {
  const f = await page();
  const result = await f.run(`
    state={...state,life:{type:'ready'},turn:{since:0,from:0,topics:[]},compaction:'running'};
    draft.restore([{id:'file',name:'notes',path:'/tmp/notes',size:2,kind:'file'}]);
    editor.setText('keep this draft'); let requests=0;callApi=async()=>{requests++;return {}};
    refreshComposer();send(activeBinding()).then(()=>[requests,editor.text(),draft.count]);
  `);
  assert.deepEqual(Array.from(result), [0, 'keep this draft', 1]);
  assert.equal(f.prompt()?.placeholder, 'Message koa…');
});

test('Stop aborts compaction after the slash command has returned', async () => {
  const f = await page();
  const result = await f.run(`
    state={...state,life:{type:'ready'}};editor.setText('/compact');const requests=[];
    callApi=async path=>{requests.push(path);return path==='/prompt'?{disposition:'handled',action:{type:'none'}}:path==='/queueClear'?{steering:[],followUp:[]}:{}};
    send(activeBinding()).then(async()=>{state={...state,turn:{since:0,from:0,topics:[]},compaction:'running'};await stop();return requests.join(',')});
  `);
  assert.equal(result, '/prompt,/queueClear,/abort');
});

test('command results show session facts without a fold', async () => {
  const f = await page();
  const result = f.run(`
    put({kind:'command',seq:2,at:1,final:true,result:{type:'session',name:'session',stats:{sessionId:'id',totalMessages:212,tokens:{input:1,output:2,cacheRead:3,cacheWrite:4},cost:1.42}}});
    const info=rowOf(2).children[0];
    [info.className];
  `);
  assert.deepEqual(Array.from(result), ['nrow']);
});

test('the foot picker owns keys over Sessions', async () => {
  const app = await page(), run = app.repl();
  await run("state={...state,life:{type:'ready'}};callApi=async()=>({rows:[]});openSessions()");
  run("pickerModel={kind:'thinking',choices:[],current:[],anchor:{left:0,top:0,bottom:0},search:''}");
  let stopped = false;
  app.captures.get('keydown')?.({ key: 'Escape', preventDefault() { stopped = true; }, stopImmediatePropagation() {} });
  assert.equal(stopped, false);
  assert.equal(run('sessionsOpen()'), true);
});

test('typing from the page body filters Sessions without sending or scrolling', async () => {
  const app = await page(), run = app.repl();
  await run("state={...state,life:{type:'ready'}};callApi=async()=>({rows:[]});openSessions()");
  run("document.activeElement=document.body;globalThis.before=JSON.stringify(transcript.scroll)");
  app.listeners.get('keydown')?.({ key: 's', target: app.context.document.body, preventDefault() {} });
  assert.equal(app.text(), 's');
  assert.equal(run('JSON.stringify(transcript.scroll)===before'), true);
});

test('session search clears before it closes and Return opens the marked session', async () => {
  const app = await page(), run = app.repl();
  await run("state={...state,life:{type:'ready'},sessionId:'old'};callApi=async()=>({rows:[{id:'one',path:'/one',cwd:'/work',firstMessage:'hello',modified:1,messageCount:2}]});openSessions()");
  assert.equal(app.context.document.activeElement, app.prompt());
  run("editor.setText('hello')");
  app.captures.get('keydown')?.({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(app.text(), '');
  assert.equal(run('sessionsModel().kind'), 'list');
  app.captures.get('keydown')?.({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(run('sessionPicker'), 'closed');
  assert.equal(app.context.document.activeElement, app.prompt());
  await run("openSessions()");
  run("globalThis.chosen=undefined;chooseSession=async choice=>chosen=choice");
  app.captures.get('keydown')?.({ key: 'Enter', preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(run('chosen.path'), '/one');
});

test('Escape from the startup picker starts a new session', async () => {
  const app = await page(), run = app.repl();
  run(`globalThis.requests=[];
    callApi=async path=>{requests.push(path);return path==='/sessionsList'?new Promise(()=>{}):{cancelled:false}};
    applyState({...state,life:{type:'picking'}});`);
  assert.equal(run('sessionsOpen()'), true);
  assert.equal(run('sessionsModel().kind'), 'loading');
  run('renderTopics()');
  assert.equal(run('window.sessionHead'), undefined);
  assert.equal(run("element('topics').hidden"), true);
  assert.equal(run('window.topicsShown'), undefined);
  assert.equal(run('window.dockShown.foot'), undefined);
  assert.equal(run('window.dockShown.bar'), 'neutral');
  run("editor.setText('unmatched search')");
  app.captures.get('keydown')?.({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(run('requests.join(",")'), '/sessionsList,/sessionsNew');
});

test('the startup picker treats /restart as search', async () => {
  const app = await page(), run = app.repl();
  await run(`globalThis.requests=[];
    callApi=async path=>{requests.push(path);return {rows:[]}};
    applyState({...state,life:{type:'picking'}});
    editor.setText('/restart');`);
  app.captures.get('keydown')?.({ key: 'Enter', preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(app.text(), '/restart');
  assert.equal(run('sessionsOpen()'), true);
  assert.equal(run('requests.join(",")'), '/sessionsList');
});

test('a late startup choice refusal does not reopen Sessions over the winner', async () => {
  const app = await page(), run = app.repl();
  await run(`globalThis.requests=[];
    callApi=async path=>{
      requests.push(path);
      if(path==='/sessionsSwitch')return new Promise((_resolve,reject)=>globalThis.lose=reject);
      return {rows:[{id:'one',path:'/one',cwd:'/work',firstMessage:'hello',modified:1,messageCount:2}]};
    };
    applyState({...state,life:{type:'picking'}});`);
  const choosing = run("chooseSession({type:'switch',path:'/one'})");
  run("applyState({...state,life:{type:'ready'},sessionId:'winner'});lose(Error('pi session changed'))");
  await choosing;
  assert.equal(run('requests.join(",")'), '/sessionsList,/sessionsSwitch');
  assert.equal(run('sessionsOpen()'), false);
});

for (const cut of [false, true]) test(`a ${cut ? 'cut answer' : 'refusal'} of a session choice that comes before the end of the switch ${cut ? 'stays silent' : 'shows, also after the switch ends'}`, async () => {
  const app = await page(), run = app.repl();
  await run(`globalThis.requests=[];
    callApi=async path=>{
      requests.push(path);
      if(path==='/sessionsSwitch')return new Promise((_resolve,reject)=>globalThis.lose=reject);
      return {rows:[{id:'one',path:'/one',cwd:'/work',firstMessage:'hello',modified:1,messageCount:2}]};
    };
    applyState({...state,life:{type:'ready'},sessionId:'old'});openSessions()`);
  const choosing = run("chooseSession({type:'switch',path:'/one'})");
  run(`applyState({...state,life:{type:'switching'}});lose(${cut ? "new TransportError('RPC request failed')" : "Error('the directory is gone')"})`);
  await choosing;
  run("applyState({...state,life:{type:'ready'}})");
  assert.deepEqual([run('alertText'), run('sessionsOpen()')], cut ? ['', false] : ['the directory is gone', true]);
});

test('Escape from session confirmation returns focus to the composer and Enter acts', async () => {
  const app = await page(), evaluate = app.repl();
  await evaluate("state={...state,life:{type:'ready'},sessionId:'old',turn:{since:0,from:0,topics:[]}};sessionCommand('resume')");
  await evaluate("window.questionActions.answer('switch',{type:'cancelled'})");
  assert.equal(evaluate('window.questionShown'), undefined);
  assert.equal(app.context.document.activeElement, app.prompt());
  evaluate("globalThis.sent=[];send=async (binding,mode)=>sent.push(mode)");
  app.listeners.get('keydown')?.({ key: 'Enter', target: app.context.document.activeElement, preventDefault() {} });
  assert.equal(evaluate('JSON.stringify(sent)'), '["prompt"]');
});

test('session search matches letters in order, keeps newest first, and restores the draft on a switch', async () => {
  const app = await page(undefined,'raw');
  const result = await app.run(`(async()=>{
    apply({...state,type:'state',view:{id:'root',type:'root',path:[]},life:{type:'ready'},sessionId:'old',topics:[{id:'aaaaaaaa',colour:0,archived:false,at:1}]});
    editor.setText('keep my draft');
    const calls=[];
    callApi=async(path,body)=>{calls.push([path,body]);return path==='/sessionsList'?{rows:[
      {id:'old',path:'/old',cwd:'/work',name:'Current',firstMessage:'today',modified:5,messageCount:3},
      {id:'three',path:'/three',cwd:'/side',firstMessage:'directory',modified:4,messageCount:1},
      {id:'two',path:'/two',cwd:'/work',firstMessage:'side note',modified:3,messageCount:1},
      {id:'four',path:'/four',cwd:'/work',name:'slide',firstMessage:'not a substring',modified:2,messageCount:1},
      {id:'one',path:'/one',cwd:'/work',name:'SIDE project',firstMessage:'hello',modified:1,messageCount:2}
    ]}:{};};
    await openSessions();
    const initial=sessionsModel();
    editor.setText('sde');
    const shown=sessionsModel();
    sessionKeys({key:'ArrowUp',preventDefault(){},stopImmediatePropagation(){}});
    sessionKeys({key:'ArrowUp',preventDefault(){},stopImmediatePropagation(){}});
    sessionKeys({key:'ArrowUp',preventDefault(){},stopImmediatePropagation(){}});
    const marked=sessionsModel().marked;
    const sameRows=shown.rows===sessionsModel().rows;
    const sameModel=sessionsModel();markSession(marked);
    const unchanged=sameModel===sessionsModel();
    await chooseSession({type:'switch',path:'/two'});
    apply({type:'state',...state,sessionId:'two',topics:[]});apply({type:'reset',epoch:'two',more:false,items:[]});
    const text=editor.text();apply({...state,type:'state',sessionId:'old',topics:[{id:'aaaaaaaa',colour:0,archived:false,at:1}]});apply({type:'reset',epoch:'old',more:false,items:[]});
    return {initial,shown,marked,sameRows,unchanged,calls,text,returned:editor.text()};
  })()`);
  assert.deepEqual(Array.from(result.initial.rows, (row: {path:string}) => row.path), ['/old','/three','/two','/four','/one']);
  assert.equal(result.initial.marked, 1);
  assert.deepEqual(Array.from(result.shown.rows, (row: {path:string}) => row.path), ['/three','/two','/four','/one']);
  assert.equal(result.shown.marked, 0);
  assert.equal(result.marked, 3);
  assert.equal(result.sameRows, true);
  assert.equal(result.unchanged, true);
  assert.equal(result.text, '');assert.equal(result.returned,'keep my draft');
  assert.equal(result.calls[0][0], '/sessionsList');
  assert.equal(result.calls[1][0], '/sessionsSwitch');
});

test('resume consumes only command text and confirms before opening the picker', async () => {
  const app = await page(), evaluate = app.repl();
  const requests: string[] = [];
  app.context.rpc = async (path?: string) => { requests.push(path ?? ''); return path === '/prompt' ? { disposition: 'handled', row: false, action: { type: 'session', kind: 'resume' } } : path === '/sessionsList' ? { rows: [] } : {}; };
  evaluate("state={...state,life:{type:'ready'},turn:{since:0,from:0,topics:[]}};draft.restore([{id:'draft',name:'note',path:'/tmp/note',size:1,kind:'file'}]);editor.setText('/resume');void send(activeBinding());({files:()=>draft.files})");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(app.text(), '');
  assert.deepEqual(requests, ['/prompt']);
  assert.equal(evaluate('window.questionShown.title'), 'Switch session?');
  assert.equal(app.elements.get('field')?.inert, true);
  void evaluate("window.questionActions.answer('switch',{type:'confirmed',confirmed:true})");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(requests, ['/prompt', '/sessionsList']);
  assert.equal(evaluate('draft.files[0].id'), 'draft');
});

test('session confirmation opens the picker without page-owned aborts', async () => {
  for (const working of [false, true]) {
    const app = await page(), evaluate = app.repl(), requests: string[] = [];
    app.context.rpc = async (path?: string) => { requests.push(path ?? ''); return { rows: [] }; };
    evaluate(`state={...state,life:{type:'ready'},turn:${working ? '{since:0,from:0}' : 'undefined'},bash:[{id:'run',phase:'running',command:'echo hi',excludeFromContext:false,started:1,output:{text:'',cut:0}}]};void sessionCommand('resume')`);
    assert.equal(evaluate('window.questionShown.detail'), working ? 'koa is working on a turn; it will be aborted.' : 'a command is running; it will be cancelled.');
    assert.deepEqual(requests, []);
    void evaluate("window.questionActions.answer('switch',{type:'confirmed',confirmed:true})");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(requests, ['/sessionsList']);
  }
});

test('session scope loading has no stale choices and cached scopes do not rescan', async () => {
  const app = await page();
  const result = await app.run(`(async()=>{
    state={...state,life:{type:'ready'},sessionId:'old'};
    const calls=[];let release;
    callApi=async(path,body)=>{calls.push(path);if(calls.length===1)return {rows:[{id:'one',path:'/one',cwd:'/work',firstMessage:'keep one',modified:2,messageCount:1},{id:'two',path:'/two',cwd:'/work',firstMessage:'keep two',modified:1,messageCount:1}]};return new Promise(resolve=>{release=resolve})};
    await openSessions();
    const loading=openSessions('all');editor.setText('keep');
    sessionKeys({key:'Enter',preventDefault(){},stopImmediatePropagation(){}});
    const hidden=sessionsModel().kind==='loading';
    release({rows:[]});await loading;await openSessions('current');
    return {hidden,calls,rows:sessionsModel().rows.length};
  })()`);
  assert.equal(result.hidden, true);
  assert.equal(result.rows, 2);
  assert.deepEqual(Array.from(result.calls), ['/sessionsList', '/sessionsList']);
});

test('a confirmed switch remains owned by the host after Escape', async () => {
  const app = await page();
  const calls: string[] = [];
  let release: () => void = () => {};
  let signal: AbortSignal | undefined;
  app.context.rpc = async (path?: string, init?: { signal?: AbortSignal }) => {
    signal = init?.signal;
    calls.push(path ?? '');
    return new Promise<object>(resolve => { release = () => resolve({}); });
  };
  const saved = app.run("state={...state,life:{type:'ready'},turn:{since:0,from:0,topics:[]},sessionId:'old'};void sessionCommand('new');({press:key=>window.questionActions.answer('switch',key==='Escape'?{type:'cancelled'}:{type:'confirmed',confirmed:true}),closed:()=>sessionPicker==='closed'})");
  saved.press('Enter'); saved.press('Escape'); release();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['/sessionsNew']); assert.equal(saved.closed(), true);
  assert.equal(signal?.aborted, false);
});


















test('message time precedes the first line or stands next to the first scroll box', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const result=[];
    for(const tags of [['p'],['blockquote','p'],['ul','li'],['pre'],['table']]) {
      const message=node('div',undefined,'msg ko-prose');let block=message;
      for(const tag of tags){const child=node(tag);block.append(child);block=child}
      block.append(document.createTextNode('First line'));
      messageTime(message,Date.now(),today);messageTime(message,Date.now(),today);
      const times=message.querySelectorAll('.message-time'),time=times[0];
      result.push([times.length,time.parentNode.tagName,time.nextSibling?.tagName]);
    }
    return result;
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [[1,'P','#text'],[1,'P','#text'],[1,'LI','#text'],[1,'DIV','PRE'],[1,'DIV','TABLE']]);
});

test('a spoken message has its mark before the time, and copy leaves it out', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const message=node('div',undefined,'msg ko-prose');message.append(node('p','First line'));
    messageTime(message,Date.now(),today,false,true);
    const mark=message.querySelector('.message-time').firstElementChild;
    return [mark.textContent,mark.title,mark.nextElementSibling.classList.contains('ko-time'),selectionExcluded.includes('.message-time')];
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), ['spoken', 'Spoken: this text is a transcript and can have wrong words.', true, true]);
});

test('find and whole-transcript copy follow the projected rows rather than the item map', async () => {
  const app = await page(), evaluate = app.repl();
  evaluate(`put({seq:1,kind:'user',text:'Match first',images:[],attachments:[],at:1,final:true,revision:0});
    put({seq:2,kind:'user',text:'Match second',images:[],attachments:[],at:2,final:true,revision:0});
    apply({...state,queue:{steering:[{id:'p',text:'Waiting',attachments:[]}],followUp:[]}});renderDirty();
    const first=harness.store.items.get(1);harness.store.items.delete(1);harness.store.items.set(1,first);
    transcript.navigate=anchor=>{window.found=anchor.key};transcript.rendered=async()=>{};getSelection=()=>null`);
  assert.equal(evaluate('finder.text()'), 'Match first\n\nMatch second\n\nWaiting');
  await evaluate("finder.find('match',false)");
  assert.equal(evaluate('window.found'), 'u1');
});
test('a hidden anchor inside the covered history does not request older items', async () => {
  const app = await page(), evaluate = app.repl();
  evaluate(`put({seq:9,kind:'user',text:'Shown',images:[],attachments:[],at:9,final:true,revision:0});
    Object.defineProperties(transcriptHistory,{more:{get:()=>true},covered:{get:()=>2}});
    window.loads=[];transcriptHistory.anchor=seq=>window.loads.push(seq);transcriptHistory.fill=()=>{};
    transcript.navigate({key:'u4',seq:4,offset:0});renderDirty()`);
  assert.equal(evaluate('window.loads.length'), 0);
});
test('find ignores message times and export contains only prose', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const at=Date.now(),results=[];
    for(const text of ['one',timestamp(at)]){
      const row=node('div'),paragraph=node('p'),leaf=document.createTextNode(text); paragraph.append(leaf);row.append(paragraph);messageTime(row,at,today);
      const found=locate(row,[{text,lowered:text,folds:[],fences:[]}],{seq:0,segment:0,start:0},text.length);
      results.push(found?.start.node===leaf&&found?.end.node===leaf);
    }
    put({kind:'assistant',seq:0,at,revision:0,final:true,blocks:[{type:'text',text:'Only the reply'}],stop:'stop',error:''});
    return [results,finder.text()];
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [[true,true],'Only the reply']);
});

test('whole transcript selection starts at prose rather than an unselectable message time', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const row=node('div'),first=document.createTextNode('First'),last=document.createTextNode('Last');
    accept({kind:'user',seq:0,revision:0,at:1,final:true,text:'First',images:[],attachments:[]});renderDirty();
    row.append(first,last);messageTime(row,Date.now(),today);element('items').replaceChildren(row);
    getSelection=()=>({rangeCount:1,isCollapsed:false,getRangeAt:()=>({startContainer:first,startOffset:0,endContainer:last,endOffset:4}),containsNode:()=>false});
    return copier.whole();
  })()`);
  assert.equal(result,true);
});






















test('streamed prose in a run follower does not rewrite a later run', async () => {
  const app=await page();
  const result=app.run(`(()=>{element('items').hidden=false;state={...state,life:{type:'ready'},sessionId:'s',view:{id:'root',path:[],type:'root'},};const tool={type:'tool',id:'tool',name:'bash',args:{text:'{}'},state:{type:'done',error:false,result:{text:'',cut:0,images:[]}}};const reply=(seq,blocks,revision=0)=>({seq,revision,at:1,kind:'assistant',final:true,blocks,stop:'stop',error:''});put({seq:0,revision:0,at:1,kind:'agent',final:true,direction:'in',from:{name:'helper'},inbound:{form:'report',relation:'child'},text:{text:'ready',cut:0}});put(reply(1,[tool]));put(reply(2,[{type:'text',text:'hidden boundary'}]));put(reply(3,[tool]));renderDirty();const next=transcript.rowEl(transcript.view.rows.find(row=>row.kind==='run'&&row.parts.some(part=>(part.type==='step'?part.step.source.seq:part.ref.seq)===3)).key),text=next.textContent,nodes=[];const walk=el=>{nodes.push(el);(el.children??[]).forEach(walk)};walk(next);put(reply(1,[tool,{type:'text',text:'Streamed prose'}],1));renderDirty();const after=[];const again=el=>{after.push(el);(el.children??[]).forEach(again)};again(next);return [after.length===nodes.length&&after.every((el,at)=>el===nodes[at]),next.isConnected,next.textContent===text]})()`);
  assert.deepEqual(Array.from(result),[true,true,true]);
});
















test('annotation map attaches a late reply, hides items and re-renders final text only for a new annotation item', async () => {
  const fixture = await page();
  const result = fixture.run(`
    const reply={kind:'assistant',seq:0,at:1,final:true,stop:'stop',error:'',blocks:[{type:'text',text:'Pick one?\\n\\nUntouched.'}]};
    const entry={kind:'annotations',seq:1,at:2,final:true,reply:{seq:0,block:0},annotations:[{type:'question',range:[0,9],kind:'ko-run-open',options:[]}]};
    put(entry); put(reply); renderDirty();
    const memo=transcript.ctx.texts.get('0:0'), kept=memo.blocks.at(-1).block, touched=memo.blocks[0].block;
    const attached=harness.store.annotations.get(0)?.get(0)?.seq===1&&memo.annotations?.length===1&&!rowsOf(1).length;
    put({...entry,seq:2,annotations:[{type:'question',range:[0,9],kind:'yes_no',options:[]}]}); renderDirty();
    const replaced=harness.store.annotations.get(0)?.get(0)?.seq===2&&memo.annotations[0].kind==='yes_no'&&memo.blocks.at(-1).block!==kept&&memo.blocks[0].block!==touched;
    put(entry); renderDirty();
    [attached,replaced,harness.store.annotations.get(0)?.get(0)?.seq===2&&memo.annotations[0].kind==='yes_no'];
  `);
  assert.deepEqual(Array.from(result), [true, true, true]);
});

test('/name keeps draft attachments for the next prompt', async () => {
  const app = await page(), requests: { text: string; attachments: string[] }[] = [];
  app.context.rpc = async (path?: string, options?: { body?: string }) => { assert.equal(path, '/prompt'); requests.push(JSON.parse(options?.body ?? '{}')); return requests.length === 1 ? ({ disposition: 'handled', row: false, action: { type: 'none' } }) : ({ disposition: 'started' }); };
  app.run("state={...state,life:{type:'ready'}};draft.restore([{id:'file',name:'note.txt',path:'/tmp/note.txt',kind:'file',size:4}]);editor.setText('/name saved')");
  app.handlers()?.send('prompt'); await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(Reflect.get(app.context.window, 'chipsShown').length, 1); assert.equal(app.text(), '');
  const prompt = app.prompt(); assert.ok(prompt); prompt.value = 'Review';
  app.handlers()?.send('prompt'); await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(requests.map(request => [request.text, request.attachments]), [['/name saved', ['file']], ['Review', ['file']]]);
  assert.equal(Reflect.get(app.context.window, 'chipsShown').length, 0);
});

test('user messages use the shared Markdown HTML sink and keep plain paragraphs compact', async t => {
  for (const text of ['plain message', 'Use `inline`\n\n- item\n\n```js\nconst x = 1;\n```\n\n<b>raw</b>']) await t.test(text === 'plain message' ? 'plain' : 'Markdown', async () => {
    const app = await page(), html: string[] = [];
    const create = app.context.document.createElement;
    app.context.document.createElement = tag => { const node = create(tag); if (tag === 'template') Object.defineProperty(node, 'innerHTML', { set(value: string) { html.push(value); } }); return node; };
    app.run('put(' + JSON.stringify({ seq: 0, at: 0, kind: 'user', final: true, text, images: [], attachments: [] }) + ')');
    const result = html.join('');
    if (text === 'plain message') assert.equal(result.trim(), '<p>plain message</p>');
    else { assert.match(result, /<code>inline<\/code>/); assert.match(result, /<ul>[\s\S]*<li>item<\/li>/); assert.match(result, /<pre><code class="language-js">const x = 1;/); assert.match(result, /&lt;b&gt;raw&lt;\/b&gt;/); }
  });
});

test("file drops attach bytes without inserting text and send their ids", async () => {
  const app = await page(), evaluate = app.repl();
  evaluate("state={...state,life:{type:'ready'}};refreshComposer();editor.setText('draft')");
  assert.equal(typeof app.listeners.get('drop'), 'function');
  const requests: { path: string; body: unknown }[] = [];
  let uploaded: () => void = () => {};
  const complete = new Promise<void>(resolve => { uploaded = resolve; });
  app.context.rpc = async (path?: string, options?: { body?: unknown }) => {
    const body = typeof options?.body === 'string' ? JSON.parse(options.body) : options?.body;
    requests.push({ path: path ?? '', body });
    assert.equal(path, '/prompt'); return {};
  };
  app.upload.add = async (input, signal) => {
    assert.equal(input.name, 'note.txt'); assert.equal(input.type, 'text/plain');
    assert.equal(await input.text(), 'note'); assert.equal(signal.aborted, false);
    uploaded();
    return { id: 'copy', path: '/tmp/attachments/copy/note.txt', name: 'note.txt', size: 4, kind: 'file' };
  };
  const file = new File(['note'], 'note.txt', { type: 'text/plain' });
  let prevented = false;
  app.listeners.get('drop')?.({ dataTransfer: { files: [file], items: [] }, preventDefault() { prevented = true; } });
  await complete; await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(prevented, true); assert.equal(app.text(), 'draft');
  app.handlers()?.send('prompt'); await new Promise<void>(resolve => setImmediate(resolve));
  assert.partialDeepStrictEqual(requests.at(-1), { path: '/prompt', body: { text: 'draft', mode: 'prompt', attachments: ['copy'], topic: fixtureTopic } });
});

test("composer completion handler sends the selected mode", async () => {
  const app = await page(), evaluate = app.repl();
  const requests: { path: string; body: object }[] = [];
  app.context.rpc = async (path?: string, options?: { body?: string }) => { requests.push({ path: path ?? '', body: JSON.parse(options?.body ?? '{}') }); return {}; };
  evaluate("state={...state,life:{type:'ready'}};refreshComposer();editor.setText('draft')");
  app.handlers()?.send('follow_up');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.partialDeepStrictEqual(requests, [{ path: '/prompt', body: { text: 'draft', mode: 'follow_up', attachments: [], topic: fixtureTopic } }]);
});

async function connectSource(name: string) {
  const source = stripTypeScriptTypes(await readFile(new URL(name, import.meta.url), "utf8"));
  return `let hostProcess; const draftStore={reconnected(){}}; globalThis.feed ??= globalThis.events;\n` + source.slice(source.indexOf('const rootStream'), source.indexOf('let sessionAnswer'));
}

test("starting and switching show a placeholder over an inert field and no status cell", async () => {
  const app = await page();
  const result = app.run(`
    const hint=()=>element('prompt').children[0].placeholder, seen=[];
    state={...state,life:{type:'starting'}};refreshComposer();seen.push([hint(),element('field').inert]);
    state={...state,life:{type:'switching'}};refreshComposer();seen.push([hint(),element('field').inert]);
    state={...state,life:{type:'ready'},turn:{since:0,from:0,topics:[]}};refreshComposer();seen.push([element('field').inert]);
    seen;
  `);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [['Starting pi…', true], ['Loading…', true], [false]]);
  assert.equal(app.elements.has('status'), false);
  assert.equal(app.elements.has('dot'), false);
});

test("printable transcript keys cannot change the draft during startup", async () => {
  const app = await page();
  app.run("refreshComposer()");
  app.listeners.get('keydown')?.({ key: 'z', target: app.context.document.createElement('div'), preventDefault() {} });
  assert.equal(app.text(), '');
});

test("composer gains focus when delayed pi readiness removes inert", async () => {
  const app = await page();
  app.run("state={...state,life:{type:'starting'}};refreshComposer();focusComposer()");
  app.windowListeners.get('load')?.();
  assert.equal(app.context.document.activeElement, undefined);
  app.run("state.life={type:'ready'};refreshComposer()");
  assert.equal(app.context.document.activeElement, app.prompt());
});

test("async send and dialog completion preserve focus while the document lacks focus", async t => {
  for (const action of ['send', 'dialog', 'picker']) await t.test(action, async () => {
    const app = await page();
    app.context.document.hasFocus = () => false;
    let release: () => void = () => {};
    app.context.rpc = async () => { await new Promise<void>(resolve => { release = resolve; }); return {}; };
    const pending = action === 'send' ? app.run("state={...state,life:{type:'ready'}};editor.setText('draft');send(activeBinding())") : undefined;
    if (action === 'send') { release(); await pending; }
    else if (action === 'dialog') app.run("dialogId='done';state.dialogs=[];dialogs()");
    else await app.run("state.life={type:'ready'};picker('thinking');closePicker()");
    assert.equal(app.context.document.activeElement, undefined, action);
  });
});

test("composer waits for document focus at startup and load", async () => {
  const app = await page();
  let focused = false;
  app.context.document.hasFocus = () => focused;
  app.run("state={...state,life:{type:'ready'}};refreshComposer();focusComposer()");
  assert.equal(app.context.document.activeElement, undefined);
  app.windowListeners.get('load')?.();
  assert.equal(app.context.document.activeElement, undefined);
  focused = true;
  app.windowListeners.get('focus')?.();
  assert.equal(app.context.document.activeElement, app.prompt());
});

test("pane focus selects the composer without taking page controls or dialog fields", async () => {
  const app = await page();
  app.run("state={...state,life:{type:'ready'},dialogs:[]};element('model').tagName='BUTTON';editor.focus()");
  app.context.document.activeElement = undefined;
  app.windowListeners.get('focus')?.();
  assert.equal(app.context.document.activeElement, app.prompt());
  for (const tag of ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON']) {
    const control = app.elements.get('model');
    assert.ok(control);
    control.tagName = tag; control.focus();
    app.windowListeners.get('focus')?.();
    assert.equal(app.context.document.activeElement, control);
  }
  const editable = app.elements.get('model');
  assert.ok(editable);
  editable.tagName = 'DIV'; editable.isContentEditable = true; editable.focus();
  app.windowListeners.get('focus')?.();
  assert.equal(app.context.document.activeElement, editable);
  app.run("state.dialogs=[{id:'question'}]");
  app.context.document.activeElement = undefined;
  app.windowListeners.get('focus')?.();
  assert.equal(app.context.document.activeElement, undefined);
});

test('transcript shortcuts send, follow up and take back without composer focus', async () => {
  const app = await page();
  const evaluate = app.repl();
  evaluate("state={...state,life:{type:'ready'},sessionId:'s1'};refreshComposer();element('messages').focus();globalThis.actions=[];send=async (binding,mode)=>actions.push(mode);takeBack=async()=>actions.push('take-back')");
  const key = (key: string, altKey = false) => app.listeners.get('keydown')?.({ key, altKey, target: app.context.document.activeElement, preventDefault() {} });
  key('Enter'); key('Enter', true); key('ArrowUp', true);
  assert.equal(evaluate("JSON.stringify(actions)"), '["prompt","follow_up","take-back"]');
});

test('completion Enter stays handled before page send shortcuts', async t => {
  const f = await feedbackFixture(t, true);
  f.key('Tab');
  f.replies[0](shellReply([{ label: 'completed', insert: 'completed' }, { label: 'other', insert: 'other' }]));
  await settle();
  t.mock.timers.tick(50);
  await settle();
  const app = await page();
  const evaluate = app.repl();
  evaluate("state={...state,life:{type:'ready'}};refreshComposer();editor.focus();globalThis.sent=0;send=async()=>{sent++}");
  assert.equal(f.key('Enter'), true);
  app.listeners.get('keydown')?.({ key: 'Enter', defaultPrevented: true, target: app.prompt(), preventDefault() {} });
  assert.equal(evaluate('sent'), 0);
  assert.ok(f.state().doc.toString().includes('completed'));
});

test('C-g from the transcript opens the editor but not from a dialog', async () => {
  const app = await page();
  const requests: string[] = [];
  app.context.rpc = async (path?: string) => { requests.push(path ?? ''); return { pane: 'pane_10' }; };
  app.run("state={...state,life:{type:'ready'},sessionId:'s1'};refreshComposer();element('messages').focus()");
  let prevented = 0;
  const key = () => app.listeners.get('keydown')?.({ key: 'g', ctrlKey: true, target: app.context.document.activeElement, preventDefault() { prevented++; } });
  key();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, ['/editorOpen']);
  assert.equal(prevented, 1);
  app.run("state.dialogs=[{id:'q',method:'input',title:'Question'}];dialogs()");
  key();
  assert.deepEqual(requests, ['/editorOpen']);
  assert.equal(prevented, 1);
});

test("printable transcript keys reach the composer but native shortcuts and fields keep their keys", async () => {
  const app = await page();
  app.run("state={...state,life:{type:'ready'},dialogs:[]}");
  const target = app.context.document.createElement('div');
  let prevented = 0;
  const key = (extra = {}) => app.listeners.get('keydown')?.({ key: 'z', target, preventDefault() { prevented++; }, ...extra });
  for (const modifier of ['metaKey', 'ctrlKey', 'altKey', 'isComposing']) key({ [modifier]: true });
  const button = app.context.document.createElement('div'); button.tagName = 'BUTTON';
  key({ key: ' ', target: button });
  key({ key: 'Enter', target: button });
  assert.equal(prevented, 0);
  assert.equal(app.text(), '');
  key();
  assert.equal(app.text(), 'z');
  assert.equal(app.context.document.activeElement, app.prompt());
  assert.equal(prevented, 1);
  key({ target: app.prompt() });
  const editable = app.context.document.createElement('div'); editable.isContentEditable = true;
  key({ target: editable });
  assert.equal(prevented, 1);
  assert.equal(app.listeners.has('blur'), false);
  assert.equal(app.windowListeners.has('blur'), true);
  app.context.document.documentElement.classList.add('preview-modifiers');
  app.windowListeners.get('blur')?.();
  assert.equal(app.context.document.documentElement.classList.contains('preview-modifiers'), false);
  assert.equal(app.context.document.activeElement, app.prompt());
});

test("Space on a fold control toggles once without typing or losing focus", async () => {
  const app = await page();
  const { view, line } = app.run("state={...state,life:{type:'ready'},dialogs:[]};const view=node('div'),line=node('div');fold(transcript.ctx,view,'fold',line,node('div'));line.focus();({view,line})");
  const event = { key: ' ', target: line, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  line.onkeydown(event);
  app.listeners.get('keydown')?.(event);
  assert.equal(view.classList.contains('ko-run-open'), true);
  assert.equal(line.attributes.get('aria-expanded'), 'true');
  assert.equal(app.text() ?? '', '');
  assert.equal(app.context.document.activeElement, line);
  app.windowListeners.get('focus')?.();
  assert.equal(app.context.document.activeElement, line);
});

test("an open picker keeps composer keys out and its callbacks choose or close", async () => {
  for (const key of ['Enter', 'Escape']) {
    const app = await page();
    const requests: string[] = [];
    app.context.rpc = async (path?: string) => { requests.push(path ?? ''); return {}; };
    await app.run("state={...state,life:{type:'ready'},dialogs:[],levels:['off','low'],thinking:'off'};picker('thinking')");
    const host = app.elements.get('picker');
    assert.ok(host);
    app.listeners.get('keydown')?.({ key: 'z', target: host, preventDefault() {} });
    assert.equal(app.text() ?? '', '');
    app.windowListeners.get('focus')?.();
    const model = Reflect.get(app.context.window, 'pickerShown');
    assert.equal(model.kind, 'thinking');
    assert.deepEqual(Array.from(model.current), [0]);
    if (key === 'Enter') Reflect.get(app.context.window, 'pickerChoose')(model.choices[0]);
    else Reflect.get(app.context.window, 'pickerClose')();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(requests, key === 'Enter' ? ['/thinking'] : []);
    assert.equal(host.hidden, true);
    assert.equal(app.context.document.activeElement, app.prompt());
  }
});

test("closing a picker or a dialog returns focus to the composer", async () => {
  const app = await page();
  await app.run("state.life={type:'ready'};picker('thinking');element('model').focus();closePicker()");
  assert.equal(app.context.document.activeElement, app.prompt());
  app.run("state.life={type:'ready'};dialogId='question';state.dialogs=[];element('model').focus();dialogs()");
  assert.equal(app.context.document.activeElement, app.prompt());
});

test("the transcript page hands each feed record to apply at intake and reconnects with the applied cursor", async () => {
  const connect = await connectSource("page/page.ts");
  type Record = { type: string; epoch?: string; version?: number };
  const sources: { view: string | null; cursor: RowCursor | null; signal: AbortSignal; input: PromiseWithResolvers<Record | undefined> }[] = [];
  async function* feed(view: string | null, cursor: RowCursor | null, signal: AbortSignal) {
    const feed = { view, cursor, signal, input: Promise.withResolvers<Record | undefined>() };
    sources.push(feed);
    while (!signal.aborted) {
      const record = await feed.input.promise;
      if (!record) return;
      feed.input = Promise.withResolvers<Record | undefined>();
      yield record;
    }
  }
  const received: object[] = [];
  const retries: (() => void)[] = [];
  const retry = () => { const callback = retries.shift(); assert.ok(callback); callback(); };
  let teardown: () => void = () => {};
  let restore: (event: { persisted: boolean }) => void = () => {};
  const error = { textContent: '' };
  const context = { state: { view: { type: 'root' } }, transcript: { root: { model: { epoch: '', version: -1 } } }, transcriptHistory: { cancel() {} }, sessionOf: () => ({}), URLSearchParams, switching: undefined, metrics: undefined, probe: undefined, epoch: "", version: -1, delay: 200, disconnected: false, AbortController, feed, Error, console: { error() {} }, window: { addEventListener(name: string, handler: (event?: { persisted: boolean }) => void) { if (name === "pagehide") teardown = handler; else if (name === "pageshow") restore = handler; } }, apply(record: { type: string; epoch?: string; version?: number }) {
    if (record.type === "bad") throw Error("Apply failed");
    received.push(record);
    if (record.epoch) context.transcript.root.model.epoch = record.epoch;
    if (record.version !== undefined) context.transcript.root.model.version = record.version;
  }, setAlert(text: string) { error.textContent = text; }, element: () => error, schedule() {}, setTimeout(callback: () => void) { retries.push(callback); }, clearTimeout() {} };
  runInNewContext(connect + ";connect()", context);
  sources[0].input.resolve({ type: 'reset', epoch: 'new', version: 3 });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(received.length, 1);
  sources[0].input.resolve(undefined);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(sources[0].signal.aborted, true);
  retry();
  assert.deepEqual({ ...sources[1].cursor }, { epoch: 'new', version: 3 });
  teardown();
  assert.equal(sources[1].signal.aborted, true);
  restore({ persisted: false });
  assert.equal(sources.length, 2);
  restore({ persisted: true });
  assert.deepEqual(sources.map(({ view, cursor }) => [view, cursor && { ...cursor }]), [
    [null, null], [null, { epoch: 'new', version: 3 }], [null, { epoch: 'new', version: 3 }],
  ]);
  restore({ persisted: true });
  assert.equal(sources.length, 3);
  sources[1].input.resolve({ type: 'reset', epoch: 'late', version: 4 });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(received.length, 1, 'a late record must not be applied');
  assert.equal(retries.length, 0, 'a late record must not schedule a reconnect');
  sources[2].input.resolve({ type: 'bad' });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(sources[2].signal.aborted, true);
  assert.equal(error.textContent, "This page cannot show koa's state: Apply failed. Reload the pane.");
  assert.equal(retries.length, 0);
  teardown();
  restore({ persisted: true });
  assert.equal(sources.length, 3);
  assert.equal(error.textContent, "This page cannot show koa's state: Apply failed. Reload the pane.");
});

test("stream metrics use the selected mode in a Kido page", async () => {
  const connect = await connectSource("page/page.ts");
  for (const mode of ["applied", "frame"]) {
    const waiting: (() => void)[] = [], metrics = { mode, bytes: 0, pending: [], samples: [], frames: new Set(), timer: undefined, waiting };
    const sampled = Promise.withResolvers<void>();
    async function* feed() { yield { type: 'flush', id: 7, t: 1000, bytes: 1234 }; sampled.resolve(); }
    runInNewContext(connect + ";connect()", { switching: undefined, metrics, probe: undefined, state: { view: { type: 'root' } }, transcript: {}, sessionOf: () => ({}), URLSearchParams, document: { hidden: false }, AbortController, feed, window: { addEventListener() {} }, epoch: "", after: -1, delay: 200, console, element: () => ({}), schedule() {}, performance: { timeOrigin: 1000, now: () => 12 }, Date: { now: () => 1012 }, sendMetrics() {}, setTimeout() {}, clearTimeout, setAlert() {} });
    await sampled.promise;
    assert.equal(metrics.waiting.length, mode === "frame" ? 1 : 0);
    for (const waiter of metrics.waiting.splice(0)) waiter();
    assert.deepEqual(JSON.parse(JSON.stringify(metrics.samples)), [{ t: 1000, [mode]: 1012, bytes: 1234, clockError: 0, stages: { id: 7, received: 1012, visibility: "visible" } }]);
  }
});

test("finished prose and view change checks retain no extra text strings", async () => {
  const app = await page();
  const retained = app.run("const text='payload '.repeat(10000);put({seq:0,kind:'assistant',final:true,blocks:[{type:'text',text}]});renderDirty();({source:transcript.ctx.texts.get('0:0').source})");
  assert.deepEqual({ source: retained.source?.length ?? 0 }, { source: 0 });
  assert.equal(app.run("const initial={seq:1,revision:0,kind:'assistant',final:false,blocks:[{type:'text',text:'first'}]};put(initial);apply({type:'patch',baseRevision:0,revision:1,seq:1,final:false,blocks:[{index:0,suffix:' last'}]});renderDirty();const updated=harness.store.items.get(1),streaming=transcript.ctx.texts.get('1:0').source==='first last';apply({type:'patch',baseRevision:1,revision:2,seq:1,final:true,stop:'',error:'',blocks:[]});renderDirty();initial!==updated&&initial.blocks!==updated.blocks&&initial.blocks[0]!==updated.blocks[0]&&initial.blocks[0].text==='first'&&streaming&&transcript.ctx.texts.get('1:0').source===undefined&&transcript.view.rows.find(row=>row.key==='t1.0').text===harness.store.items.get(1).blocks[0].text"), true);
  assert.equal(app.run("const finished={seq:0,revision:0,kind:'assistant',final:true,blocks:[{type:'text',text:'same'}]};put(finished);const proseView=transcript.ctx.texts.get('0:0').view;put({...finished,revision:1,blocks:[{type:'text',text:'same'}]});apply({type:'patch',baseRevision:1,revision:2,seq:0,final:true,stop:'stop',ended:42,blocks:[]});renderDirty();transcript.ctx.texts.get('0:0').view===proseView&&harness.store.items.get(0).stop==='stop'&&harness.store.items.get(0).ended===42"), true);
});

test('thinking Markdown renders only on expand and stays current across streaming rebuilds', async () => {
  const app = await page(), rendered: string[] = [];
  let renderers = 0;
  app.context.markdown = (user = false) => {
    assert.equal(user, false);
    renderers++;
    const render = markdown(user);
    return (...args: Parameters<typeof render>) => {
      const blocks = render(...args);
      rendered.push(blocks.map(block => block.html ?? '').join(''));
      return blocks;
    };
  };
  app.run(`
    put({seq:0,revision:0,at:1,kind:'assistant',final:false,blocks:[{type:'thinking',text:'**Plan**\\n\\n- Use \`code\`'}]});
    if (transcript.ctx.texts.has('0:0')) throw Error('Collapsed thinking rendered');
    const item=harness.store.items.get(0);
    if (fixtureStep({kind:'block',index:0,block:item.blocks[0],item}).detail!=='Plan') throw Error('Markdown syntax in summary');
    const view=openRun(runAt(0));
    const step=view.children[1].children[0];
    if (step.children[1].children.length) throw Error('Collapsed details have children');
    step.children[0].onclick();
    if (transcript.ctx.texts.get('0:0').view.className!=='think ko-prose ko-prose-quiet') throw Error('Missing Markdown class');
    apply({type:'patch',baseRevision:0,revision:1,seq:0,final:false,blocks:[{index:0,suffix:' and **more'}]});renderDirty();
    if (transcript.ctx.texts.get('0:0').source!=='**Plan**\\n\\n- Use \`code\` and **more') throw Error('Stale thinking');
    transcript.ctx.folds.set('0:0',false);
    apply({type:'patch',baseRevision:1,revision:2,seq:0,final:false,blocks:[{index:0,suffix:' words**'}]});renderDirty();
    if (transcript.ctx.texts.get('0:0').source!=='**Plan**\\n\\n- Use \`code\` and **more') throw Error('Collapsed thinking updated');
    transcript.ctx.folds.set('0:0',true);apply({type:'patch',baseRevision:2,revision:3,seq:0,final:true,blocks:[]});renderDirty();
  `);
  assert.equal(renderers, 1);
  assert.equal(rendered.length, 3);
  assert.match(rendered[0], /<strong>Plan<\/strong>/);
  assert.match(rendered[0], /<ul>/);
  assert.match(rendered[0], /<code>code<\/code>/);
  assert.match(rendered[1], /<strong>more<\/strong>/);
  assert.match(rendered[2], /<strong>more words<\/strong>/);
});

test('redacted thinking stays plain text when expanded', async () => {
  const app = await page();
  app.context.markdown = () => { throw Error('Redacted thinking rendered Markdown'); };
  assert.equal(app.run(`['', '**secret**'].every(text=>{
    const block={type:'thinking',redacted:true,text},item={final:true,blocks:[block]};
    transcript.ctx.folds.set('0:0',true);
    const view=run([{kind:'block',block,item,index:0,key:'0:0'}]);
    const detail=view.children[1].children[0].children[1].children[0];
    return detail.className==='think redacted'&&detail.textContent===(text||'Redacted thinking')&&detail.children.length===0&&fixtureStep({kind:'block',index:0,block,item}).detail==='redacted';
  })`), true);
});

test("a run joins adjacent assistant items without replacing their text views", async () => {
  const app = await page();
  assert.equal(app.run("accept({seq:0,kind:'assistant',final:true,stop:'toolUse',blocks:[{type:'thinking',text:'check'}]});accept({seq:1,kind:'assistant',final:true,stop:'toolUse',blocks:[{type:'tool',name:'read',args:{text:'{}'},state:{type:'done',error:false,result:{text:'ok',images:[]}}}]});renderDirty();if(runMarks.get(openRun(runAt(0))).steps.length!==2)throw Error('Expected two rendered steps');JSON.stringify(harness.view({type:'topic',topic:fixtureTopic}).rows.filter(row=>row.kind==='run').map(row=>row.steps.length))"), '[2]');
});

test("invalid tool arguments do not stop rendering", async () => {
  const app = await page();
  for (const text of ["null", '{"path":"file","oldText":42,"newText":"text"}', '{"path":{"toString":null},"oldText":42,"newText":"text"}', '{"path":{"toString":null},"oldText":"old","newText":"new"}']) {
    assert.doesNotThrow(() => app.run(`run([{kind:'block',key:'0:0',index:0,item:{final:true,stop:'stop',blocks:[]},block:{type:'tool',name:'edit',args:{text:${JSON.stringify(text)}},state:{type:'done',error:false,result:{text:'done',images:[]}}}}])`));
  }
});

test("a pending tool shows its name until its label arguments arrive", async () => {
  const app = await page();
  const labels = app.run(`
    put({seq:1,revision:0,at:0,kind:'assistant',final:false,blocks:[{type:'tool',id:'call',name:'bash',args:{text:'{}'},state:{type:'pending'}}]});
    const label=()=>{const item=harness.store.items.get(1);return run([{kind:'block',key:'1:0',index:0,item,block:item.blocks[0]}]).children[1].children[0].children[0].children[1].children.map(c=>c.textContent).join('').trim();};
    const renderedLabel=()=>rowText(runMarks.get(openRun(runAt(1))).steps[0].sum);
    const before=label(), beforeRender=renderedLabel();
    apply({type:'patch',baseRevision:0,revision:1,seq:1,final:false,blocks:[{index:0,block:{type:'tool',id:'call',name:'bash',args:{text:JSON.stringify({command:'make verify'})},state:{type:'pending'}}}]});renderDirty();
    [before,label(),beforeRender.includes('bash'),renderedLabel().includes('make verify')];
  `);
  assert.deepEqual(Array.from(labels), ['bashbash', 'bashmake verify', true, true]);
  assert.equal(app.run(`['bash','read','edit','write','custom'].every(name=>{
    const block={type:'tool',name,args:{text:'{}'},state:{type:'pending'}};
    return fixtureStep({kind:'block',index:0,block,item:{final:false}}).label===name;
  })`), true);
  assert.equal(app.run(`['pending','running','done','not_run'].every(type=>{
    const block={type:'tool',name:'bash',args:{text:'{}'},state:{type}};
    return fixtureStep({kind:'block',index:0,block,item:{final:true}}).label==='bash {}';
  })`), true);
});

test("ended thinking is not active while assistant text streams", async () => {
  const app = await page();
  assert.equal(app.run("const block={type:'thinking',text:'done',started:1,ended:2};const item={final:false,blocks:[block,{type:'text',text:'streaming'}]};run([{kind:'block',block,item,index:0,key:'0:0'}]).children[0].children[0].children.some(child=>child?.className==='ko-dots')"), false);
});

test("model picker matches provider and id", async () => {
  const app = await page();
  const selected: object[] = [];
  app.context.rpc = async (path?: string, options?: {body?: string}) => { if (path === '/model' && options?.body) selected.push(JSON.parse(options.body)); return {models:[{id:'same',provider:'one'},{id:'same',provider:'two'}]}; };
  const result = await app.run("state={...state,life:{type:'ready'},model:{id:'same',provider:'two'}};picker('model').then(()=>{const model=window.pickerShown;window.pickerChoose(model.choices[model.current[0]]);return JSON.stringify(model.current)})");
  assert.equal(result, '[1]');
  assert.deepEqual(selected, [{provider:'two',modelId:'same'}]);
});

test('a narrow picker keeps both values in use and passes its initial filter to the view', async () => {
  const app = await page(), evaluate = app.repl();
  app.context.rpc = async () => ({ models: [{ id: 'same', provider: 'one' }, { id: 'same', provider: 'two' }] });
  await evaluate("state={...state,life:{type:'ready'},model:{id:'same',provider:'two'},levels:['off','low'],thinking:'low'};element('thinking').offsetParent=null;element('model').offsetParent=null;element('field').getBoundingClientRect=()=>({left:24,top:200,bottom:240});picker('model','two/same')");
  assert.equal(evaluate('JSON.stringify(window.pickerShown.current)'), '[1,3]');
  assert.equal(evaluate('window.pickerShown.search'), 'two/same');
  assert.equal(evaluate('JSON.stringify(window.pickerShown.choices.map(choice=>choice.kind))'), '["model","model","thinking","thinking"]');
  assert.equal(evaluate('JSON.stringify(window.pickerShown.anchor)'), '{"left":24,"top":200,"bottom":240}');
});


test('Escape keeps the draft after an editor acknowledgment', async () => {
  const app = await page();
  const ack = app.run("state={...state,life:{type:'ready'}};refreshComposer();editor.setText('draft');(()=>apply({...state,type:'state',editor:{id:'one',text:'replacement'}}))");
  const escape = () => app.listeners.get('keydown')?.({ key: 'Escape', target: app.prompt(), preventDefault() {} });
  escape();
  ack();
  escape();
  assert.equal(app.text(), 'replacement');
});

test("a held prompt response prevents duplicate draft submissions", async () => {
  const app = await page();
  let count = 0;
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  app.context.rpc = async () => { count++; await held; return {}; };
  const result = app.run("state={...state,life:{type:'ready'}};editor.setText('one draft'); Promise.all([send(activeBinding()),send(activeBinding())])");
  assert.equal(count, 1);
  release(); await result;
});

test("a startup dialog is visible with an inert composer", async () => {
  const app = await page();
  assert.equal(app.run("apply({type:'state',view:{id:'v',path:[]},bash:[],cwd:'',home:'',life:{type:'starting'},dialogs:[{id:'trust',method:'select',title:'Trust project?',options:['Yes','No']}],queue:{steering:[],followUp:[]}});!element('composer').hidden&&element('field').inert&&window.questionShown.id==='trust'"), true);
});

test('a dock covers the chat: its growth or shrink moves no row, and the next growth lands at the end', async () => {
  const page = await flowPage(), doc = page.app.context.document;
  page.monitor.enabled = false;
  page.layout.height = () => page.origin.value + (parseFloat(String(doc.getElementById('items').style.height)) || 0) + (parseFloat(String(doc.getElementById('transcript').style.paddingBottom)) || 0);
  page.evaluate("element('scroll').clientHeight=400");
  page.open(Array.from({ length: 40 }, (_, seq) => page.text(seq))); page.settle(8);
  assert.equal(page.top(), page.bottom());
  const top = page.top(), row = page.offset(39);
  page.evaluate('dockResized(170)'); page.settle(8);
  assert.deepEqual([page.top(), page.offset(39)], [top, row], 'a grown dock covers the end');
  page.evaluate('dockResized(60)'); page.settle(8);
  assert.deepEqual([page.top(), page.offset(39)], [top, row], 'a shrunk dock leaves room under the end');
  page.deliver({ type: 'item', item: page.text(40) }); page.settle(8);
  assert.equal(page.offset(40) + 100 + 30, 400 - 60, 'growth follows: the new row and the ending slot end at the dock');
  assert.ok(page.bottom() - page.top() < 110 - 60, 'growth while following consumes the 110 px room that the dock shrink left: ' + (page.bottom() - page.top()));
  page.reader(123); page.settle(8);
  const reader = [page.top(), page.offset(10)];
  page.evaluate('dockResized(250)'); page.settle(8);
  assert.deepEqual([page.top(), page.offset(10)], reader, 'a reader keeps its rows');
});

test("unchanged state acknowledges an editor once", async () => {
  const app = await page(), requests: string[] = [];
  app.context.rpc = async (path?: string) => { requests.push(path ?? ''); return {}; };
  app.run("dialogs=()=>{};exited=()=>{};const record={...state,type:'state',life:{type:'starting'},editor:{id:'one',text:'draft'}};apply(record);record.life={type:'ready'};apply(record);apply({...record})");
  assert.deepEqual(requests, ['/editorAck']);
});

test("the failure card names a fresh start only without a saved session", async () => {
  const app = await page();
  assert.equal(app.run("state={...state,life:{type:'failed',at:0,message:'x'}};exited();window.exitShown.fresh"), true);
  assert.equal(app.run("state={...state,sessionFile:'saved.jsonl',life:{type:'failed',at:1,message:'x'}};exited();window.exitShown.fresh"), false);
});

test("thinking and aborted steps use live times without inventing replay times", async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const contents=value=>typeof value==='string'?value:value.textContent+value.children.map(contents).join('');
    const thinking={type:'thinking',text:'which stages',started:10000,ended:14000};
    const bash={type:'tool',name:'bash',args:{text:'{}'},started:14000,state:{type:'not_run'}};
    const item={at:10000,ended:37000,final:true,stop:'aborted',blocks:[thinking,bash]};
    const live=run(item.blocks.map((block,index)=>({kind:'block',block,index,key:'a'+index,item})));
    delete thinking.started;delete thinking.ended;delete bash.started;delete item.ended;
    const replay=run(item.blocks.map((block,index)=>({kind:'block',block,index,key:'b'+index,item})));
    return {live:contents(live),replay:contents(replay)};
  })()`);
  assert.match(result.live, /27s/);
  assert.match(result.live, /4s/);
  assert.match(result.live, /aborted 23s/);
  assert.doesNotMatch(result.replay, /27s|4s|23s/);
});

async function revealPage(clientHeight = 100) {
  const app = await page(), html: string[] = [], bars: InstanceType<typeof app.context.Node>[] = [], pres: InstanceType<typeof app.context.Node>[] = [], queued = new Map<number, () => void>(), timers = new Map<number, { at: number; callback: () => void }>();
  let clock = 0, id = 0;
  const hooks: { read?: (name: string, self: { className?: string }) => void; layout?: () => void; wrote?: () => void; delivered?: () => void; frame?: () => void } = {};
  const create = app.context.document.createElement;
  const rects = (count: number) => Array.from({ length: count }, (_, line) => ({ top: line * 20 + 2, bottom: line * 20 + 18 }));
  app.context.document.createElement = (tag: string) => {
    const node = create(tag);
    node.getBoundingClientRect = () => { hooks.read?.('rect', node); layout.flush(); const position = (node.className.includes('reveal') ? 0 : node.offsetTop - top), height = node.rects.at(-1)?.bottom ? Number(node.rects.at(-1)?.bottom) + 2 : node.offsetHeight; return { left: 0, top: position, bottom: position + height, height }; };
    if (tag === 'template') Object.defineProperty(node, 'innerHTML', { set(value: string) {
      html.push(value);
      const child = create(value.startsWith('<pre') ? 'pre' : 'p'), text = value.replace(/<[^>]*>/g, '').replace(/\n$/, '');
      Object.assign(child, { textContent: text, after: (bar: typeof child) => bars.push(bar), getBoundingClientRect: () => ({ top: 0, bottom: 20 * (child.rects.length) + 2, height: 0 }) });
      if (child.tagName === 'PRE') {
        const code = create('code');
        code.rects = rects(text.split('\n').length);
        child.querySelector = () => code;
        pres.push(child);
      } else child.rects = rects(Math.ceil(text.split(/\s+/).filter(Boolean).length / 3));
      const pieces = value.replace(/<\/?p>/g, '').replace(/\n$/, '').split(/<\/?(?:strong|em|code|a)[^>]*>/);
      if (child.tagName === 'P' && pieces.length > 1) { child.textContent = ''; child.append(...pieces.filter(Boolean).map(piece => Object.assign(create('span'), { textContent: piece }))); }
      else if (child.tagName === 'P') child.append(app.context.document.createTextNode(text));
      node.content = { childNodes: value.trim() ? [child] : [], querySelectorAll: () => child.tagName === 'PRE' ? [child] : [] };
    } });
    return node;
  };
  Object.assign(app.context, { performance: { now: () => clock }, requestAnimationFrame: (callback: () => void) => { queued.set(++id, callback); return id; }, cancelAnimationFrame: (frame: number) => queued.delete(frame), setTimeout: (callback: () => void, delay: number) => { if (callback.name !== 'clock') timers.set(++id, { at: clock + delay, callback }); return id; }, clearTimeout: (timer: number) => timers.delete(timer) });
  let top = 0, height = 20, client = clientHeight, moved = false;
  const evaluate = app.repl();
  const box = app.context.document.getElementById('scroll');
  const layout: { height?: () => number; elastic?: boolean; dock?: number; truncate?: boolean; flush: () => void } = { flush: () => {} };
  const natural = () => layout.height?.() ?? height;
  Object.defineProperty(app.context.document.getElementById('transcript'), 'offsetHeight', { get: natural });
  const total = () => Math.max(client, natural() + (parseFloat(String(app.context.document.getElementById('room').style.height)) || 0));
  layout.flush = () => { if (layout.elastic) return; const next = Math.min(Math.max(0, total() - client), top); if (next !== top) { top = next; moved = true; } };
  Object.defineProperties(box, {
    scrollTop: { get: () => (hooks.read?.('scrollTop', box), layout.flush(), top), set: (value: number) => { layout.flush(); const before = top; top = Math.max(0, layout.truncate ? Math.trunc(Number(value)) : Number(value)); layout.flush(); hooks.wrote?.(); if (top !== before) moved = true; } },
    scrollHeight: { get: () => (hooks.read?.('scrollHeight', box), layout.flush(), total()), set: (value: number) => { layout.flush(); height = value; layout.flush(); } },
    clientHeight: { get: () => (hooks.read?.('clientHeight', box), client), set: (value: number) => { client = value; layout.flush(); } },
  });
  const sources = app.feeds;
  let seen = '';
  const step = (ms: number) => {
    clock += ms;
    if (moved) { moved = false; box.onscroll?.(); }
    for (const [timer, { at, callback }] of [...timers]) if (at <= clock) { timers.delete(timer); callback(); }
    if (queued.size) evaluate('beforeFixtureFrame()');
    for (const [frame, callback] of [...queued]) { queued.delete(frame); callback(); }
    layout.flush();
    const size = total() + '/' + client, resized = size !== seen;
    seen = size;
    hooks.layout?.();
    for (const { callback, targets, fresh } of app.observers) {
      const unseen = () => [...targets].filter(target => target.sizeOf && target.sizeOf() !== target.seen);
      let changed = [...new Set([...resized ? targets : fresh, ...unseen()])];
      fresh.clear();
      while (changed.length) {
        const shallowest = Math.min(...changed.map(target => target.depth));
        for (const target of changed) if (target.sizeOf) target.seen = target.sizeOf();
        callback(changed.map(target => ({ target, borderBoxSize: [{ blockSize: layout.dock ?? 96 }] })));
        hooks.delivered?.();
        changed = unseen().filter(target => target.depth > shallowest);
      }
    }
    hooks.frame?.();
  };
  const patch = (revision: number, suffix: string, final = false) => evaluate(`apply({type:'patch',seq:0,baseRevision:${revision - 1},revision:${revision},final:${final},stop:'',error:'',blocks:[{index:0,suffix:${JSON.stringify(suffix)}}]})`);
  const put = (text: string) => evaluate(`put({seq:0,revision:0,kind:'assistant',final:false,blocks:[{type:'text',text:${JSON.stringify(text)}}]})`);
  const deliver = (record: object, index?: number) => { if (!sources.length) evaluate('connect()'); (index === undefined ? sources.findLast(source => !source.closed) : sources[index])?.source.take(record); };
  step(0); step(0);
  return { app, evaluate, html, bars, pres, queued, timers, step, patch, put, layout, deliver, hooks };
}

test('stream patches and reveal keep the time attached to the first completed paragraph', async () => {
  const fixture = await revealPage();
  fixture.put('First paragraph.\n\nSecond paragraph has enough words for several lines.');
  fixture.step(16);
  const retained = fixture.evaluate("(()=>{const message=transcript.ctx.texts.get('0:0').view,stamp=message.querySelector('.message-time'),paragraph=stamp.parentElement;let moves=0;const prepend=paragraph.prepend.bind(paragraph);paragraph.prepend=(...nodes)=>{moves++;prepend(...nodes)};return ()=>message.querySelector('.message-time')===stamp&&stamp.parentElement===paragraph&&paragraph.tagName==='P'&&moves===0})()");
  assert.ok(typeof retained === 'function');
  fixture.patch(1, ' More words arrive after the first paragraph.');
  fixture.step(16); fixture.step(1500);
  assert.equal(Reflect.apply(retained, undefined, []), true);
});

const tailOf = (fixture: Awaited<ReturnType<typeof revealPage>>) => ({
  shown: fixture.evaluate("parseFloat(transcript.ctx.texts.get('0:0').reveal.tail?.view.style.maxHeight)"),
  clip: fixture.evaluate("transcript.ctx.texts.get('0:0').reveal.tail?.view.style.maxHeight"),
  text: fixture.evaluate("transcript.ctx.texts.get('0:0').reveal.tail?.view.children[0].textContent"),
});

test('a duplicate revision repeats nothing and a same-type replacement retains its reveal memo without retaining height', async () => {
  const fixture = await revealPage(200);
  fixture.put('Intro.\n\none two three four five six');
  fixture.patch(1, ' seven');
  fixture.step(0);fixture.step(1500);
  const shown = fixture.html.length;
  fixture.patch(1, ' seven');
  fixture.evaluate("apply({type:'patch',seq:0,baseRevision:1,revision:1,final:false,stop:'',error:'',blocks:[{index:0,suffix:' dup'}]})");
  fixture.step(0);
  assert.equal(fixture.html.length, shown);
  const old = fixture.evaluate("transcript.ctx.texts.get('0:0')");
  fixture.evaluate("apply({type:'patch',seq:0,baseRevision:1,revision:2,final:false,stop:'',error:'',blocks:[{index:0,block:{type:'text',text:'Fresh.\\n\\nnew tail words here'}}]})");
  fixture.step(0);
  assert.deepEqual(fixture.html.slice(shown), ['<p>Fresh.</p>\n', '', '<p>new tail words here</p>\n']);
  assert.equal(fixture.evaluate("transcript.ctx.texts.get('0:0')"), old);
});

test('a hidden page renders in one timer task, never in a frame, and a shown page moves that work to a frame', async () => {
  const fixture = await revealPage();
  fixture.app.context.document.hidden = true;
  fixture.deliver({ type: 'item', item: assistant(0, 'Intro.\n\nwaiting tail') });
  assert.deepEqual([fixture.queued.size, fixture.timers.size, fixture.evaluate('!!rowOf(0)')], [0, 1, false]);
  fixture.step(50);
  assert.deepEqual([fixture.queued.size, fixture.evaluate('!!rowOf(0)')], [0, true]);
  fixture.deliver(patchOf(0, 1, ' more'));
  assert.deepEqual([fixture.queued.size, fixture.timers.size], [0, 1]);
  fixture.app.context.document.hidden = false;
  fixture.app.listeners.get('visibilitychange')?.({});
  assert.equal(fixture.queued.size, 1);
  fixture.app.listeners.get('visibilitychange')?.({});
  assert.equal(fixture.queued.size, 1);
  fixture.app.windowListeners.get('pagehide')?.();
  assert.equal(fixture.queued.size, 0);
});

test('a text block followed by a later block is complete and shows no dots', async () => {
  const fixture = await revealPage();
  fixture.evaluate("put({seq:0,revision:0,kind:'assistant',final:false,blocks:[{type:'text',text:'Hello there.'},{type:'tool',id:'call',name:'bash',args:{text:'{}'},state:{type:'pending'}}]})");
  assert.equal(fixture.html[0], '<p>Hello there.</p>\n');
  assert.deepEqual([fixture.evaluate("transcript.ctx.texts.get('0:0').reveal"), fixture.evaluate("transcript.ctx.texts.get('0:0').view.children.some(child => child.className === 'typing')")], [undefined, false]);
});

test('a folded fence counts its lines while streaming and stays open after its bar is clicked', async () => {
  const fixture = await revealPage();
  const code = (count: number) => Array.from({ length: count }, (_, index) => 'line ' + index).join('\n');
  fixture.put('Intro.\n\n```js\n' + code(20));
  fixture.step(16);
  assert.deepEqual(fixture.bars.map(bar => bar.textContent), ['Show 5 more lines']);
  assert.equal(fixture.pres.at(-1)?.classList.contains('folded'), true);
  fixture.patch(1, '\n' + code(5));
  fixture.step(16);
  assert.equal(fixture.bars.at(-1)?.textContent, 'Show 10 more lines');
  fixture.bars.at(-1)?.onclick?.();
  const bars = fixture.bars.length;
  fixture.patch(2, '\nmore\nlines\n');
  fixture.step(16);
  assert.equal(fixture.bars.length, bars);
  assert.equal(fixture.pres.at(-1)?.classList.contains('folded'), false);
});

test("buffered patches drain against the snapshot by revision", async () => {
  const gated = async (setup: string, buffered: string, items: { seq: number }[]) => {
    const app = await page();
    let release: (value: object) => void = () => {};
    app.context.rpc = () => new Promise(resolve => { release = resolve; });
    const result = app.run(`let connects=0;restart=(_stream,reset)=>{if(reset)connects++};rendered=()=>Promise.resolve();apply({type:'reset',epoch:'e',more:false,items:[]});setFixtureHistory(4,true);${setup};const loading=transcriptHistory.earlier();const patch=(seq,baseRevision,revision,suffix)=>apply({type:'patch',seq,baseRevision,revision,final:false,stop:'',error:'',blocks:[{index:0,suffix}]});${buffered};loading.then(()=>{renderDirty();return [harness.store.items.get(3).blocks[0].text,harness.store.items.get(2)?.blocks[0].text,connects,keysOf(3).includes('t3.0')]})`);
    release({ epoch: "e", from: Math.min(...items.map(item => item.seq)), more: false, items });
    return Array.from(await result);
  };
  const text = (seq: number, revision: number, value: string) => ({ seq, revision, kind: "assistant", final: false, blocks: [{ type: "text", text: value }] });
  assert.deepEqual(await gated("", "patch(3,0,1,' world');patch(2,1,2,' world')", [text(2, 1, "Hello"), text(3, 1, "Hello world")]), ["Hello world", "Hello world", 0, true]);
  assert.deepEqual(await gated("", "patch(3,5,6,' gap');patch(3,0,1,' late')", [text(3, 0, "Hello")]), ["Hello", undefined, 1, true]);
});

test("a history reply from before an epoch reset is dropped and does not block the next request", async () => {
  const app = await page();
  const releases: ((value: object) => void)[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  app.context.rpc = (_path?: string, init?: { signal?: AbortSignal }) => new Promise(resolve => { releases.push(resolve); signals.push(init?.signal); });
  Object.assign(app.context, {
    release: (index: number, epoch: string, seq: number) => releases[index]({ epoch, from: seq, more: false, items: [{ seq, revision: 0, kind: "assistant", final: true, blocks: [{ type: 'text', text: 'History ' + seq }] }] }),
    count: () => releases.length,
  });
  const result = await app.run(`(async()=>{
    rendered=()=>Promise.resolve();apply({type:'reset',epoch:'e',more:false,items:[]});setFixtureHistory(4,true);
    const one=transcriptHistory.earlier();
    apply({type:'reset',epoch:'f',more:true,items:[{seq:7,revision:0,kind:'assistant',final:true,blocks:[]}]});setFixtureHistory(7,true);
    const two=transcriptHistory.earlier(), started=count();
    release(0,'f',3);await one;transcriptHistory.earlier();
    const stale=[harness.store.items.has(3),count()];
    release(1,'e',5);await two;
    const wrong=[harness.store.items.has(5),transcriptHistory.more];
    const third=transcriptHistory.earlier();release(2,'f',6);await third;renderDirty();
    return {started,stale,wrong,added:[count(),harness.store.items.has(6)],shown:[3,5,6].map(seq=>keysOf(seq).join())};
  })()`);
  assert.deepEqual(signals.map(signal => signal?.aborted), [true, false, false]);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { started: 2, stale: [false, 2], wrong: [false, true], added: [3, true], shown: ['', '', 't6.0'] });
});

test("a duplicate patch is skipped and a gap or non-assistant target reconnects from a reset", async () => {
  const app = await page();
  const result = app.run(`(()=>{
    let connects=0;restart=(_stream,reset)=>{if(reset)connects++};rendered=()=>Promise.resolve();
    apply({type:'reset',epoch:'e',more:false,items:[
      {seq:1,revision:0,kind:'assistant',final:false,blocks:[{type:'text',text:'a'}]},
      {seq:2,revision:0,kind: 'command', result: { type: 'text', level: 'info', text: {text:'Notice',cut:0} }},
    ]});
    const patch=(seq,baseRevision,revision,suffix)=>apply({type:'patch',seq,baseRevision,revision,final:false,stop:'',error:'',blocks:[{index:0,suffix}]});
    patch(1,0,1,'b');patch(1,0,1,'b');
    const duplicate=harness.store.items.get(1).blocks[0].text+harness.store.items.get(1).revision+connects;
    patch(1,2,3,'c');const gap=activeCursor().epoch+'|'+connects;
    patch(2,0,1,'c');
    renderDirty();return [duplicate,gap,activeCursor().epoch+'|'+connects,keysOf(1).includes('t1.0')];
  })()`);
  assert.deepEqual(Array.from(result), ["ab10", "e|1", "e|2", true]);
});



test('an aborted message times only the blocks that worked', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const item={seq:0,at:0,ended:100000,final:true,stop:'aborted',blocks:[{type:'thinking',text:'Checked',started:1000,ended:3000},{type:'tool',name:'edit',args:{text:'{}'},state:{type:'not_run'}}]};
    const line=run(item.blocks.map((block,index)=>({kind:'block',block,index,key:'abort'+index,item}))).firstElementChild;
    return line.querySelector('.dur').textContent;
  })()`);
  assert.equal(result, '1m 39s');
});


test('an ended shell command shows its end clock time', async () => {
  const app = await page();
  const result = app.run(`(()=>{const ended=new Date('2023-11-14T12:34:00').getTime(),result={output:{text:'Passed',cut:0},exit:0,cancelled:false,truncated:false};return [{id:'command',phase:'completed',started:ended-2500,ended},{kind:'bash',at:ended,final:true}].map((value,index)=>commandRun(transcript.ctx,{...value,command:'make verify',excludeFromContext:false,result},'command'+index).view.querySelector('.ko-time').children[1].textContent)})()`);
  assert.deepEqual(Array.from(result), ['12:34', '12:34']);
});

test('run duration includes a five second tool gap and three seconds to its closing post', async () => {
  const app = await page(null, 'raw');
  const result = app.run(`(()=>{
    apply({...state,type:'state',sessionId:'run-duration',first:fixtureTopic,topics:[{id:fixtureTopic,colour:0,archived:false,at:0}]});
    showTopic(fixtureTopic);
    const tool=(id,started,ended)=>({type:'tool',id,name:'read',args:{text:'{}'},state:{type:'done',error:false},started,ended});
    put({seq:0,revision:0,at:1000,final:true,kind:'assistant',stop:'toolUse',error:'',blocks:[tool('a',1000,3000),tool('b',8000,10000)]});
    put({seq:1,revision:0,at:13000,final:true,kind:'assistant',topic:fixtureTopic,post:{call:'post'},stop:'stop',error:'',blocks:[{type:'text',text:'Done'}]});
    return runAt(0).firstElementChild.querySelector('.dur').textContent;
  })()`);
  assert.equal(result, '12s');
});

test('a folded run has a chevron before its summary', async () => {
  const app = await page();
  assert.equal(app.run(`(()=>{const block={type:'thinking',text:'Reason',started:0,ended:1000};const item={seq:1,at:0,kind:'assistant',final:true,stop:'stop',blocks:[block]};const view=run([{kind:'block',key:'1:0',index:0,item,block,slots:new Map()}]);return view.firstElementChild.firstElementChild.className})()`), 'ko-run-mark');
});


test('folded work has no steps or requests, and a cancelled disclosure keeps only its cached answer', async () => {
  const app = await page(), evaluate = app.repl();
  const requests: { type: string; refs: { seq: number; revision: number }[] }[] = [];
  const reply = Promise.withResolvers<object>();
  Object.assign(app.context, { rpc: async (path: string, init: { body: string }) => {
    assert.equal(path, '/runs'); requests.push(JSON.parse(init.body)); return reply.promise;
  } });
  evaluate(`apply({type:'state',...state,sessionId:'lazy'});apply({type:'reset',epoch:'one',more:false,items:[
    {seq:0,at:0,revision:0,final:true,kind:'user',text:'Question',images:[],attachments:[]},
    {seq:1,at:1,revision:1,final:true,kind:'work',role:'work',id:0,through:1,summary:{span:{start:0,end:58000},failed:false,aborted:false}}
  ]});renderDirty()`);
  assert.equal(evaluate(`runAt(1).querySelector('.step')`), undefined);
  assert.deepEqual(requests, []);
  evaluate(`runAt(1).firstElementChild.onclick();runAt(1).firstElementChild.onclick()`);
  assert.equal(requests.length, 1);
  const read = evaluate(`transcript.ctx.load([{seq:1,revision:1}])`);
  reply.resolve({ type: 'details', epoch: 'one', groups: [{ ref: { seq: 1, revision: 1 }, steps: stepsForItem({ seq: 1, at: 1, revision: 1, final: true, kind: 'assistant', stop: 'stop', error: '', blocks: [{ type: 'thinking', text: 'Private thought' }] }) }] });
  await read;
  assert.equal(evaluate(`runAt(1).querySelector('.step')`), undefined);
  evaluate(`runAt(1).firstElementChild.onclick()`);
  assert.equal(evaluate(`runMarks.get(runAt(1)).steps.length`), 1);
  const mounted = evaluate("runAt(1)");
  evaluate('transcript.clear();renderDirty()');
  assert.notEqual(evaluate("runAt(1)"), mounted);
  assert.equal(evaluate(`runMarks.get(runAt(1)).steps.length`), 1);
  assert.equal(requests.length, 1);
});

test('moving an item cancels its pending disclosure without discarding the canonical details', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  const response = Promise.withResolvers<object>(); let requests = 0;
  Object.assign(app.context, { records: idleTopicRecords(), rpc: async (path: string) => {
    assert.equal(path, '/runs'); requests++; return response.promise;
  } });
  evaluate(`apply(records[0]);apply({type:'reset',epoch:'one',more:false,items:[
    {kind:'user',seq:0,at:0,revision:0,final:true,topic:'aaaaaaaa',text:'Question',images:[],attachments:[]},
    {kind:'work',seq:1,at:1,revision:1,final:true,id:0,through:1,role:'terminal',summary:{failed:false,aborted:false}},
    {kind:'user',seq:2,at:2,revision:0,final:true,topic:'bbbbbbbb',text:'Next question',images:[],attachments:[]}
  ]});renderDirty();openRun(runAt(1))`);
  assert.equal(requests, 1);
  const pending = evaluate(`transcript.ctx.load([{seq:1,revision:1}])`);
  evaluate(`apply({type:'item',item:{kind:'retopic',seq:3,at:3,revision:1,final:true,ranges:[[0,0]],topic:'bbbbbbbb'}});renderDirty()`);
  assert.equal(evaluate('runAt(1)'), undefined);
  response.resolve({ type: 'details', epoch: 'one', groups: [{ ref: { seq: 1, revision: 1 }, steps: stepsForItem({ kind: 'assistant', seq: 1, at: 1, revision: 1, final: true, stop: 'stop', error: '', blocks: [{ type: 'thinking', text: 'Private detail' }] }) }] });
  await pending;
  evaluate(`topics.show({type:'topic',topic:'bbbbbbbb'});rescope();renderDirty()`);
  assert.equal(evaluate("runAt(1).firstElementChild.getAttribute('aria-expanded')"), 'false');
  evaluate('openRun(runAt(1))');
  assert.equal(evaluate(`runMarks.get(runAt(1)).steps.length`), 1);
  assert.equal(requests, 1);
});

test('an old view answer cannot open an equal run address in the new view', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  const requests: { request: { view: string; epoch: string }; release(value: object): void }[] = [];
  Object.assign(app.context, { records: idleTopicRecords(), rpc: async (path: string, init: { body: string }) => {
    assert.equal(path, '/runs'); return new Promise<object>(release => requests.push({ request: JSON.parse(init.body), release }));
  } });
  evaluate(`const root=records[0], row={kind:'work',seq:0,at:1,revision:1,final:true,id:0,through:0,role:'terminal',summary:{failed:false,aborted:false}};
    apply(root);showTopic('aaaaaaaa');apply({type:'reset',epoch:'one',more:false,items:[row]});renderDirty();openRun(runAt(0));
    window.switchRun=()=>{openView({...root,sessionId:'child',view:{id:'child',type:'subagent',path:[]}});viewRecord({type:'reset',epoch:'one',more:false,items:[row]});renderDirty()}`);
  assert.equal(requests.length, 1);
  const old = Promise.resolve(evaluate(`transcript.ctx.load([{seq:0,revision:1}])`));
  evaluate('window.switchRun()');
  const release = (index: number, text: string) => requests[index].release({ type: 'details', epoch: 'one', groups: [
    { ref: { seq: 0, revision: 1 }, steps: stepsForItem({ kind: 'assistant', seq: 0, at: 1, revision: 1, final: true, stop: 'stop', error: '', blocks: [{ type: 'thinking', text }] }) },
  ] });
  release(0, 'old private detail'); await assert.rejects(old, /transcript changed/);
  assert.equal(evaluate(`runAt(0).querySelector('.step')`), undefined);
  evaluate('openRun(runAt(0))');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].request.view, 'child');
  const read = evaluate(`transcript.ctx.load([{seq:0,revision:1}])`);
  release(1, 'new private detail'); await read;
  assert.equal(evaluate(`runMarks.get(runAt(0)).steps.length`), 1);
  assert.equal(evaluate(`transcript.ctx.details({seq:0,revision:1})[0].body.text`), 'new private detail');
});

test('a folded work miss and whole export do not request raw details', async () => {
  const app = await page(), evaluate = app.repl();
  const requests: { type: string; query?: string; refs: { seq: number; revision: number }[] }[] = [];
  Object.assign(app.context, { rpc: async (path: string, init: { body: string }) => {
    assert.equal(path, '/runs'); const body = JSON.parse(init.body); requests.push(body);
    return body.type === 'find' ? { type: 'find', epoch: 'one', counts: [0] }
      : { type: 'copy', epoch: 'one', groups: [[{ seq: 1, text: 'Lead' }, { seq: 1, text: 'Body from history.' }]] };
  } });
  evaluate(`apply({type:'state',...state,sessionId:'lazy'});apply({type:'reset',epoch:'one',more:false,items:[
    {seq:0,at:0,revision:0,final:true,kind:'user',text:'Question',images:[],attachments:[]},
    {seq:1,at:1,revision:1,final:true,kind: 'work', id: 900, through: 1, role: 'work', summary: { failed: false, aborted: false }, }
  ]});renderDirty()`);
  assert.deepEqual(JSON.parse(JSON.stringify(await evaluate(`finder.find('absent', false)`))), { index: 0, count: 0, loading: false });
  assert.equal(await evaluate('finder.text()'), 'Question\n\nLead\nBody from history.');
  assert.deepEqual(requests.map(({ type, query, refs }) => ({ type, query, refs })), [
    { type: 'find', query: 'absent', refs: [{ seq: 1, revision: 1 }] }, { type: 'copy', query: undefined, refs: [{ seq: 1, revision: 1 }] },
  ]);
  assert.equal(evaluate(`transcript.rowEl('r1').textContent.includes('Body from history.')`), false);
});

test('worked run lines span intervals and format rounded durations', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const contents=value=>typeof value==='string'?value:value.textContent+value.children.map(contents).join('');
    const make=intervals=>{const item={seq:100,at:0,final:true,stop:'stop',blocks:intervals.map(([started,ended])=>({type:'tool',name:'read',started,ended,args:{text:'{}'},state:{type:'done',error:false}}))};return run(item.blocks.map((block,index)=>({kind:'block',block,index,key:'x'+index,item}))).firstElementChild};
    return [[[0,200]],[[0,65000]],[[0,4320000]],[[0,10000],[5000,15000],[20000,25000]]].map(intervals=>{const line=make(intervals);return [contents(line),!line.querySelector('.ko-time'),line.getAttribute('title'),line.getAttribute('aria-label')]});
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [
    ['›Worked for 1s',true,null,'Worked for 1s'],
    ['›Worked for 1m 5s',true,null,'Worked for 1m 5s'],
    ['›Worked for 1h 12m',true,null,'Worked for 1h 12m'],
    ['›Worked for 25s',true,null,'Worked for 25s'],
  ]);
});

test("failed and aborted runs keep their outcomes", async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const contents=value=>typeof value==='string'?value:value.textContent+value.children.map(contents).join('');
    const read={type:'tool',name:'read',args:{text:JSON.stringify({path:'Makefile'})},started:0,ended:100,state:{type:'done',error:false,result:{text:'ko-run-line',images:[]}}};
    const bad={type:'tool',name:'bash',args:{text:JSON.stringify({command:'make verify STAGES=unit'})},started:1000,ended:41000,exit:101,state:{type:'done',error:true,result:{text:'FAIL unit 40.2s',images:[]}}};
    const failedItem={at:0,final:true,stop:'toolUse',blocks:[read,bad]};
    const failed=run(failedItem.blocks.map((block,index)=>({kind:'block',block,index,key:'f'+index,item:failedItem})));
    const thinking={type:'thinking',text:'the order in sweep()'};
    const edit={type:'tool',name:'edit',args:{text:JSON.stringify({path:'ko_server/src/sweep.rs',oldText:'',newText:''})},state:{type:'not_run'}};
    const abortedItem={at:0,final:true,stop:'aborted',blocks:[thinking,edit]};
    const aborted=run(abortedItem.blocks.map((block,index)=>({kind:'block',block,index,key:'a'+index,item:abortedItem})));
    return {failedClass:failed.children[0].querySelector('.worked').className,abortedClass:aborted.children[0].querySelector('.ab').className,failed:contents(failed.children[0]),output:contents(failed.children[1].children[1].children[1]),aborted:contents(aborted.children[0]),outcome:contents(aborted.children[1].children[1].children[0].children[2])};
  })()`);
  assert.equal(result.failedClass, 'names worked ko-run-error');
  assert.equal(result.abortedClass, 'ab');
  assert.match(result.failed, /Worked for 41s/);
  assert.match(result.output, /FAIL unit 40.2s/);
  assert.doesNotMatch(result.output, /Command exited/);
  assert.match(result.aborted, /Worked for 1s · aborted/);
  assert.equal(result.outcome, "aborted ");
});

test('a pointer on the active picker trigger child keeps it open until the click toggles it', async () => {
  const app = await page();
  await app.run("state={...state,life:{type:'ready'},levels:['off','low']};picker('thinking')");
  assert.equal(Reflect.get(app.context.window, 'dockShown').picking, 'thinking');
  app.listeners.get('pointerdown')?.({ target: app.elements.get('thinking') });
  assert.equal(app.elements.get('picker')?.hidden, false);
  Reflect.get(app.context.window, 'dockActions').pick('thinking');
  assert.equal(app.elements.get('picker')?.hidden, true);
  assert.equal(Reflect.get(app.context.window, 'dockShown').picking, undefined);
});

test('notice lines wrap and a long notice expands after three source lines', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const row=noticeRow(transcript.ctx,{key:'long',at:0,level:'warning',content:{type:'text',text:'one\\ntwo\\nthree\\nfour\\nfive'}});
    const line=row.children[0], more=row.children[1];
    const before=[line.className,more.textContent,line.children[0].textContent,line.children[1].className];
    more.onclick();
    return [before,line.classList.contains('ko-notice-clamp'),row.children.length];
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [['ko-notice ko-notice-warning ko-notice-clamp','Show 2 more lines','one\ntwo\nthree\nfour\nfive','ko-time'],false,1]);
});

test('expanded notices keep their keyed state when remounted', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const item={seq:0,revision:0,at:0,final:true,kind: 'command', result: { type: 'text', level: 'warning', text: {text:'one\\ntwo\\nthree\\nfour\\nfive',cut:0} }};
    const row=put(item);row.querySelector('.ko-more').onclick();
    const expanded=transcript.ctx.folds.get('notice:0');transcript.clear();element('items').replaceChildren();
    const unmounted=!rowsOf(0).length&&!transcript.ctx.openers.has('notice:0');renderDirty();const mounted=rowOf(0);
    return [expanded,unmounted,mounted.querySelector('.ko-notice').classList.contains('ko-notice-clamp'),!!mounted.querySelector('.ko-more')];
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [true,true,false,false]);
});

test('event-only run summaries keep names without a right-side time', async () => {
  const app = await page(), morning = new Date(1700000012000); morning.setHours(9, 0, 0, 0);
  const result = app.run(`(()=>{
    const at=${morning.getTime()},report=(seq,at)=>({seq,at,revision:0,final:true,kind:'agent',direction:'in',from:{name:'worker'},text:{text:'Report',cut:0},inbound:{form:'report'}});
    put(report(0,at));const row=transcript.ctx.openers.get('run:0:item').view,time=()=>row.firstElementChild.querySelector('.ko-time'),first=time();
    put({seq:1,at:at+300000,revision:0,final:true,kind:'job',job:{id:'j',name:'build',log:'/tmp/build.log',service:false},event:{type:'ended',end:{type:'exit',code:0},tail:{text:'PASS',cut:0}}});const second=time();
    put(report(2,at+600000));
    return [first,second,time(),transcript.ctx.openers.get('run:0:item').view===row,runMarks.get(row).names.className];
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [null,null,null,true,'names worked']);
});

test('mixed run durations include moments and outgoing calls show their tool duration', async () => {
  const app = await page(), morning = new Date(1700000012000); morning.setHours(9, 0, 0, 0);
  const result = app.run(`(()=>{
    const at=${morning.getTime()},report=(seq,at)=>({seq,at,revision:0,final:true,kind:'agent',direction:'in',from:{name:'worker'},text:{text:'Report',cut:0},inbound:{form:'report'}});
    const tool=(id,started,ended)=>({type:'tool',id,name:'read',args:{text:'{}'},state:{type:'done',error:false,result:{text:'done',images:[]}},started,ended});
    const reply=(seq,block)=>({seq,at,revision:0,final:true,kind:'assistant',stop:'stop',error:'',blocks:[block]});
    put(report(0,at));put(reply(1,tool('read',at+1000,at+5000)));
    const time=()=>transcript.ctx.openers.get('run:0:item').view.firstElementChild.querySelector('.dur').textContent,first=time();
    put({seq:2,at:at+600000,revision:0,final:true,kind:'job',job:{id:'j',name:'build',log:'/tmp/build.log',service:false},event:{type:'ended',end:{type:'exit',code:0},tail:{text:'PASS',cut:0}}});const afterJob=time();
    put(reply(3,{...tool('call',at+6000,at+7500),name:'message_agent',agent:{direction:'out',to:{name:'worker'},text:{text:'Message',cut:0},call:{tool:'message',mode:'message'},outcome:{ok:true}}}));
    openRun(runAt(0));const outgoing=transcript.ctx.openers.get('3:0').view.querySelector('.ko-time').textContent,afterCall=time();put(report(4,at+1200000));
    return [first,afterJob,outgoing,afterCall,time()];
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), ['5s','10m 0s','1.5s','10m 0s','20m 0s']);
});


test('failed tool times retain the error class without colouring successful agent or job times', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const tool=(id,error)=>({type:'tool',id,name:'bash',args:{text:'{}'},state:{type:'done',error,result:{text:'done',images:[]}},started:0,ended:1000});
    put({seq:0,revision:0,at:0,final:true,kind:'assistant',stop:'stop',error:'',blocks:[tool('ok',false),tool('bad',true),{...tool('agent',true),agent:{direction:'out',to:{name:'worker'},text:{text:'Refused',cut:0},call:{tool:'message',mode:'message'},outcome:{ok:false,failure:'refused',message:'Refused'}}}]});
    put({seq:1,revision:0,at:1000,final:true,kind:'job',job:{id:'j',name:'build',log:'/tmp/build.log',service:false},event:{type:'ended',end:{type:'exit',code:1},tail:{text:'FAIL',cut:0}}});
    openRun(runAt(0));return ['0:0','0:1','0:2','1:item'].map(key=>transcript.ctx.openers.get(key).view.querySelector('.ko-time').className);
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), ['ko-time','ko-time ko-run-error','ko-time','ko-time']);
});

test('a run keeps its source timestamp when leading thinking has no block timestamp', async () => {
  const app = await page();
  const elapsed = app.run(`(()=>{
    put({seq:0,revision:0,at:0,final:true,kind:'assistant',stop:'stop',error:'',blocks:[{type:'thinking',text:'Thought'},{type:'tool',id:'r',name:'read',args:{text:'{}'},state:{type:'done',error:false,result:{text:'done',images:[]}},started:6000,ended:10000}]});
    return runAt(0).firstElementChild.querySelector('.dur').textContent;
  })()`);
  assert.equal(elapsed, '4s');
});

test('text suffixes and another tool patch retain completed agent and tool DOM', async () => {
  const page = await latestPage();
  page.evaluate("state={...state,agents:[{name:'worker',target:{type:'pane',pane:'p1'}}]}");
  const tool = { type: 'tool', id: 'read', name: 'read', args: { text: '{}' }, state: { type: 'done', error: false, result: { text: 'old output', images: [] } } };
  const agent = { ...tool, id: 'message', name: 'message_agent', agent: { direction: 'out', to: { name: 'worker' }, text: { text: '**Report**', cut: 0 }, call: { tool: 'message', mode: 'message' }, outcome: { ok: true } } };
  page.add({ seq: 0, revision: 0, at: 0, final: false, kind: 'assistant', stop: '', error: '', blocks: [tool, agent, { type: 'text', text: 'Answer' }] });
  const details = () => page.evaluate("runMarks.get(runAt(0)).steps.map(step=>step.detail.firstChild)");
  const link = () => page.evaluate("transcript.ctx.openers.get('0:1').view.querySelector('.ko-mention')");
  page.evaluate("openRun(runAt(0))");
  const before = details(), name = link();
  assert.ok(Array.isArray(before));
  page.deliver({ type: 'patch', seq: 0, baseRevision: 0, revision: 1, final: false, stop: '', error: '', blocks: [{ index: 2, suffix: ' grows' }] }); page.step(16);
  assert.deepEqual(details(), before);
  assert.equal(link(), name);
  page.deliver({ type: 'patch', seq: 0, baseRevision: 1, revision: 2, final: false, stop: '', error: '', blocks: [{ index: 0, block: { ...tool, state: { ...tool.state, result: { text: 'new output', images: [] } } } }] }); page.step(16);
  const after = details();
  assert.ok(Array.isArray(after));
  assert.notEqual(after[0], before[0]);
  assert.equal(after[1], before[1]);
  assert.equal(link(), name);
});



test('warnings and errors join work and a quiet notice opens a run after prose', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const tool=id=>({type:'tool',id,name:'bash',args:{text:'{}'},state:{type:'pending'}}),reply=(seq,blocks,error='')=>({seq,at:seq,revision:0,final:true,kind:'assistant',stop:error?'error':'stop',error,blocks});
    put(reply(0,[{...tool('first')}]));
    put({seq:1,at:1,kind:'failure',final:true,text:{text:'Careful\\nDetails',cut:0}});
    put(reply(2,[tool('second')],'Reply failed'));
    const owner=openRun(runAt(0)), marks=runMarks.get(owner);
    const steps=marks.steps.map(mark=>[mark.label?.className.startsWith('notice')?'notice':'block',mark.label?.className,mark.label?.textContent]);
    const find=fixtureSegments(1).find(segment=>segment.text==='Careful');
    const body=fixtureSegments(1).find(segment=>segment.text==='Details');
    const copied=finder.text();
    put(reply(3,[{type:'text',text:'Done'}]));
    put({seq:4,at:4,kind:'notice',final:true,customType:'note',from:'worker',text:'Lone notice'});
    put(reply(5,[tool('third')]));
    const next=harness.view({type:'topic',topic:fixtureTopic}).rows.find(row=>row.key==='r4').steps.map(sourceKey);
    if (runMarks.get(openRun(runAt(4))).steps.length !== next.length) throw Error('Run does not render both steps');
    return [steps,marks.summary.parentElement.getAttribute('title'),find.folds,find.step,copied.includes('Careful'),next,!!harness.store.items.get(1),harness.store.items.get(2)?.error,body.folds];
  })()`);
  const value = JSON.parse(JSON.stringify(result));
  assert.deepEqual(value[0].map((step: string[]) => step[0]), ['block','notice','block','notice']);
  assert.deepEqual(value[0].filter((step: string[]) => step[0] === 'notice').map((step: string[]) => step.slice(1)), [['notice error ko-run-error','Careful'],['notice error ko-run-error','Reply failed']]);
  assert.equal(value[1], null, 'the folded line has no tool or notice title');
  assert.deepEqual(value.slice(2), [['run:0:item'],'1:item',true,['4:item','5:0'],true,'Reply failed',['run:0:item','1:item']]);
});


test('joined notice find uses rendered Markdown and command detail text', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    put({seq:0,at:0,kind:'assistant',final:true,stop:'stop',error:'',blocks:[{type:'thinking',text:'Plan'}]});
    put({seq:1,at:1,kind:'notice',final:true,customType:'note',from:'worker',text:'**Headline**\\n**Body**'});
    const stats={sessionId:'id',sessionFile:'/f',totalMessages:3,userMessages:1,assistantMessages:1,toolResults:1,cost:1.5,tokens:{input:1,output:2,cacheRead:3,cacheWrite:4}};
    put({seq:2,at:2,kind:'command',final:true,result:{type:'session',name:'session',stats}});
    const note=fixtureSegments(1), details=fixtureSegments(2);
    return [note.map(segment=>segment.text),note.find(segment=>segment.text==='Body').folds,details.find(segment=>segment.text==='file /f').folds,finder.text().includes('**')];
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [['Headline','Body'],['run:0:item','1:item'],['notice:2'],false]);
});


test('notice rendering follows ownership when a history gap is filled and replaced', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const notice={seq:1,at:1,kind:'notice',final:true,customType:'note',from:'worker',text:'Note'},reply=blocks=>({seq:0,at:0,revision:0,final:true,kind:'assistant',stop:'stop',error:'',blocks});
    const owner=()=>{if(!sameRowKeys({type:'topic',topic:fixtureTopic}))throw Error('Run owner did not change on the page');return runOwnerIn(harness.view({type:'topic',topic:fixtureTopic}),sourceKey({kind:'item',seq:1}))?.seq;};
    put(notice); const before=owner();
    put(reply([{type:'thinking',text:'Plan'}])); const joined=owner();
    put(reply([{type:'text',text:'Done'}])); const after=owner();
    return [before,joined,after];
  })()`);
  assert.deepEqual(Array.from(result), [1,0,1]);
});

test('changing a step into a warning invalidates followers without an earlier run', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const report=seq=>({seq,at:seq,kind:'agent',final:true,direction:'in',from:{name:'worker'},text:{text:'Report',cut:0},inbound:{form:'report'}});
    put(report(0)); put(report(1));
    put({seq:0,at:0,kind: 'command', final:true,result: { type: 'text', level: 'warning', text: {text:'Warning',cut:0} }});
    renderDirty();return [runOwnerOf({kind:'item',seq:0}),runOwnerOf({kind:"item",seq:1})];
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [null,{kind:'item',seq:1}]);
});



test('mixed run window groups include metadata and change owner after a history prepend', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const report=seq=>({seq,at:seq,kind:'agent',final:true,direction:'in',from:{name:'worker'},text:{text:'Report',cut:0},inbound:{form:'report'}});
    put(report(1));
    put({seq:2,at:2,kind:'annotations',final:true,reply:{seq:1,block:0},annotations:[]});
    put(report(3));
    const runs=()=>{if(!sameRowKeys({type:'topic',topic:fixtureTopic}))throw Error('The rendered run did not move');return harness.view({type:'topic',topic:fixtureTopic}).rows.filter(row=>row.kind==='run').map(row=>[row.steps[0].seq,row.steps.at(-1).seq]);};
    const first=runs();
    put({seq:0,at:0,kind:'assistant',final:true,stop:'stop',error:'',blocks:[{type:'thinking',text:'Earlier'}]});
    const second=runs();
    const folds=fixtureSegments(3).find(segment=>segment.text==='Report').folds;
    return [first,second,folds,runMarks.get(openRun(runAt(0))).steps.length];
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [[[1,3]],[[0,3]],['run:0:item','3:item'],3]);
});



test('mixed idle steps join without unread growth', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const tool={type:'tool',id:'read',name:'read',args:{text:'{}'},state:{type:'done',error:false,result:{text:'',images:[]}}};
    put({seq:0,at:0,kind:'assistant',final:true,stop:'stop',error:'',blocks:[tool]});
    const owner=openRun(runAt(0));
    put({seq:1,at:1,kind:'agent',final:true,direction:'in',from:{name:'worker',session:'worker-id'},text:{text:'Report',cut:0},inbound:{form:'report'}});
    const job={id:'j',name:'build',service:false,log:'/tmp/build.log'};
    put({seq:2,at:2,kind:'job',final:true,job,event:{type:'stream',batch:{text:'output',cut:0},omitted:0,cut:false}});
    put({seq:3,at:3,kind:'job',final:true,job,event:{type:'ended',end:{type:'exit',code:0},tail:{text:'done',cut:0}}});
    put({seq:4,at:4,kind:'assistant',final:true,stop:'stop',error:'',blocks:[{...tool,id:'next'}]});
    return [runAt(0)===owner,runMarks.get(owner).steps.length];
  })()`);
  assert.deepEqual(Array.from(result), [true, 5]);
});

test('consecutive job batches are separate steps and retain earlier output', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const job={id:'j',name:'build',service:false,log:'/tmp/build.log'},batch=(seq,text)=>({seq,at:seq*60000,final:true,kind:'job',job,event:{type:'stream',batch:{text,cut:0},omitted:0,cut:false}});
    put(batch(0,'first'));
    const owner=openRun(runAt(0)), marks=runMarks.get(owner), first=marks.steps[0];
    put(batch(1,'second'));
    put({seq:2,at:120000,final:true,kind:'job',job,event:{type:'ended',end:{type:'exit',code:1},tail:{text:'last tail',cut:0}}});
    return [marks.steps.length,marks.steps[0]===first,marks.steps.map(step=>step.sum.children.filter(node=>typeof node==='object'&&/delta/.test(node.className)).map(node=>node.textContent).join(''))];
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [3, true, ['1 lines', '1 lines', 'exit 1']]);
});

test('agent body changes render fresh final Markdown without a retained prose memo', async () => {
  const app = await page(), html: string[] = [];
  const create = app.context.document.createElement;
  app.context.document.createElement = tag => { const node = create(tag); if (tag === 'template') Object.defineProperty(node, 'innerHTML', { set(value: string) { html.push(value); } }); return node; };
  const result = app.run(`
    const card={direction:'out',to:{name:'worker'},text:{text:'**Review**',cut:0},call:{tool:'spawn',fork:false}};
    const slots=new Map();
    const view=agentStep(card,0,'agent:0',slots);
    const header=view.children[0];
    header.onclick({});
    const link=document.createElement('a'), label=document.createElement('strong'); link.append(label); header.append(link);
    header.onclick({target:label});
    const clicked=view.classList.contains('ko-run-open');
    header.onkeydown({target:label,key:'Enter',preventDefault(){throw Error('Link Enter was intercepted');}});
    const entered=view.classList.contains('ko-run-open');
    agentStep({...card,text:{text:'Use \`code\`',cut:0},outcome:{ok:false,failure:'refused',message:'No'}},0,'agent:0',slots);
    put({seq:1,at:0,kind:'notice',final:true,customType:'other',from:'',text:'## **Ready**\\nSecond line'});
    const note=runMarks.get(openRun(runAt(1))).steps[0];
    [clicked,entered,transcript.ctx.texts.size,note.label.textContent];
  `);
  assert.match(html.join(''), /<strong>Review<\/strong>/);
  assert.match(html.join(''), /<code>code<\/code>/);
  assert.match(html.join(''), /<strong>Ready<\/strong>/);
  assert.deepEqual(Array.from(result), [true, true, 0, 'Ready']);
});

test('agent steps join runs and keep their final Markdown body without success metadata', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    const tool=name=>({type:'tool',id:name,name,args:{text:'{}'},state:{type:'done',error:false,result:{text:'',images:[]}}});
    const card={...tool('spawn_agent'),agent:{direction:'out',to:{name:'worker',session:'worker-id'},text:{text:'Check the module\\nReturn findings',cut:0},call:{tool:'spawn',fork:false},outcome:{ok:true}}};
    put({seq:0,at:0,kind:'assistant',final:true,stop:'stop',error:'',blocks:[tool('read'),card,tool('bash')]});
    const owner=openRun(runAt(0)),marks=runMarks.get(owner);
    return [rowOf(0).children.length,marks.steps.length,marks.steps[1].sum.querySelector('.agent-preview')?.textContent,marks.steps[1].detail.children.length];
  })()`);
  assert.deepEqual(Array.from(result), [1, 3, 'Check the module', 1]);
});

test('agent names link to live agents, a gone name is plain, a click focuses the pane and keeps the line closed', async () => {
  const app = await page();
  const names = Array.from(app.run(`(()=>{
    state={...state,agents:[{name:'worker',target:{type:'pane',pane:'p7'}}]};
    const card=(seq,name)=>({kind:'assistant',seq,revision:0,at:1,final:true,stop:'stop',error:'',blocks:[{type:'tool',id:'m'+seq,name:'message',args:{text:'{}',cut:0},state:{type:'done',error:false,result:{text:'',cut:0,images:[]}},agent:{direction:'out',to:{name},text:{text:'Hello',cut:0},call:{tool:'message',mode:'message'}}},{type:'text',text:'Sent '+seq}]});
    put(card(0,'worker'));put(card(1,'ghost'));
    const link=openRun(runAt(0)).querySelector('.ko-mention'), ended=openRun(runAt(1)).querySelector('.ko-mention');
    window.testLink=link; window.testLine=transcript.ctx.openers.get('0:0').view;
    return [link.tagName,link.className,link.href,link.title,link.textContent,ended.tagName,ended.className,ended.title,ended.textContent];
  })()`));
  assert.deepEqual(names, ['A', 'ko-mention', '#pane:worker', 'Focus the pane of @worker', '@worker', 'SPAN', 'ko-mention', 'ended', '@ghost']);
  const focused: string[] = [];
  const ko: { focus?: (pane: string) => void } = { focus: pane => { focused.push(pane); } }; app.context.window.ko = ko;
  let prevented = false;
  const target = app.run(`window.testLink`);
  app.run(`state={...state,agents:[{name:'worker',target:{type:'pane',pane:'p7'}}]}`);
  app.listeners.get('click')?.({ target, preventDefault() { prevented = true; } });
  assert.deepEqual(focused, ['p7']);
  assert.equal(prevented, true);
  assert.equal(app.run(`window.testLine.classList.contains('ko-run-open')`), false);
  delete ko.focus;
  app.listeners.get('click')?.({ target, preventDefault() {} });
  assert.deepEqual(focused, ['p7']);
});

test('failed agent summaries mark live and gone names as errors', async () => {
  const app = await page();
  const result = app.run(`(()=>{
    state={...state,agents:[{name:'worker',target:{type:'pane',pane:'p1'}}]};
    const card=name=>({direction:'out',to:{name},text:{text:'Refused',cut:0},call:{tool:'message',mode:'message'},outcome:{ok:false,failure:'refused',message:'Refused'}});
    agentStep(card('worker'),0,'live');agentStep(card('ghost'),0,'gone');
    const view=transcript.ctx.openers.get('run:10000:item').view,marks=runMarks.get(view);
    return [marks.names.className,marks.summary.parentElement.getAttribute('title'),marks.steps.map(step=>step.label.querySelector('.ko-mention')?.className)];
  })()`);
  assert.equal(result[0], 'names worked ko-run-error');
  assert.equal(result[1], null, 'the failed folded line has no agent names');
  assert.deepEqual(JSON.parse(JSON.stringify(result[2])), ['ko-mention ko-run-error','ko-mention ko-run-error']);
});

test('ko-prose links only live agent names outside code and links, and a membership change re-renders agent lines', async () => {
  const app = await page(), html: string[] = [];
  const create = app.context.document.createElement;
  app.context.document.createElement = tag => { const node = create(tag); if (tag === 'template') Object.defineProperty(node, 'innerHTML', { set(value: string) { html.push(value); } }); return node; };
  app.run(`state={...state,agents:[{name:'sidebar',target:{type:'pane',pane:'p1'}},{name:'sidebar-right',target:{type:'pane',pane:'p2'}}]};prose(transcript.ctx,undefined,'Ask @sidebar-right and @sidebar, not @nobody or me@sidebar; \`@sidebar\` and [@sidebar](https://x.test)',true)`);
  const who = (name: string, pane: string) => `<a class="ko-mention" href="#pane:${name}" data-pane="${pane}" title="Focus the pane of @${name}">@${name}</a>`;
  assert.equal(html.join(''), `<p>Ask ${who('sidebar-right', 'p2')} and ${who('sidebar', 'p1')}, not @nobody or me@sidebar; <code>@sidebar</code> and <a href="https://x.test">@sidebar</a></p>\n`);
  assert.deepEqual(Array.from(app.run(`(()=>{
    state={...state,agents:[{name:'sidebar',target:{type:'pane',pane:'p1'}}]};
    put({kind:'assistant',seq:0,revision:0,at:1,final:true,stop:'stop',error:'',blocks:[{type:'tool',id:'m',name:'message',args:{text:'{}',cut:0},state:{type:'done',error:false,result:{text:'',cut:0,images:[]}},agent:{direction:'out',to:{name:'sidebar'},text:{text:'x',cut:0},call:{tool:'message',mode:'message'}}}]});
    openRun(runAt(0));const mention=()=>runAt(0).querySelector('.ko-mention'),before=mention().className+':'+mention().tagName;
    apply({...state,type:'state',agents:[]});renderDirty();
    return [before,mention().className+':'+mention().tagName]
  })()`)), ['ko-mention:A', 'ko-mention:SPAN']);
});

test('agent card header phrases preserve kinds, directions, relations and failures', async () => {
  const app = await page();
  const ref = { name: 'worker', session: 'worker-id' }, text = { text: 'Body', cut: 0 };
  const outgoing = (call: object, outcome?: object) => ({ direction: 'out', to: ref, text, call, outcome });
  const incoming = (inbound: object) => ({ direction: 'in', from: ref, text, inbound });
  const cases: [object, string, boolean][] = [
    [outgoing({ tool: 'spawn', fork: false }), 'task to @worker', false],
    [outgoing({ tool: 'message', mode: 'message' }), 'message to @worker', false],
    [outgoing({ tool: 'message', mode: 'steer' }), 'steer to @worker', false],
    [outgoing({ tool: 'message', mode: 'interrupt-and-steer' }), 'interrupt to @worker', false],
    [incoming({ form: 'steer' }), 'steer from @worker', false],
    [incoming({ form: 'report' }), 'report from @worker', false],
    [incoming({ form: 'notice' }), 'notice from @worker', false],
    [incoming({ form: 'message', relation: 'child' }), 'message from @worker subagent', false],
    [incoming({ form: 'message', relation: 'descendant' }), 'message from @worker subagent', false],
    [incoming({ form: 'message', relation: 'parent' }), 'message from @worker parent', false],
    [incoming({ form: 'message', relation: 'sibling' }), 'message from @worker peer', false],
    [incoming({ form: 'message', relation: 'sibling_descendant' }), 'message from @worker peer', false],
    [incoming({ form: 'steer', relation: 'parent' }), 'steer from @worker parent', false],
    [incoming({ form: 'report', relation: 'child' }), 'report from @worker subagent', false],
    [outgoing({ tool: 'spawn', fork: false }, { ok: false, failure: 'error', message: 'Cannot start' }), 'refused to @worker', true],
    [outgoing({ tool: 'message', mode: 'message' }, { ok: false, failure: 'refused', message: 'Refused' }), 'refused to @worker', true],
    [outgoing({ tool: 'message', mode: 'message' }, { ok: false, failure: 'gone', message: 'Gone' }), 'gone to @worker', true],
    [outgoing({ tool: 'message', mode: 'message' }, { ok: false, failure: 'not_found', message: 'no agent named worker' }), 'no agent named worker to @worker', true],
    [outgoing({ tool: 'message', mode: 'message' }, { ok: false, failure: 'ambiguous', message: 'several agents named worker' }), 'several agents named worker to @worker', true],
    [outgoing({ tool: 'message', mode: 'message' }, { ok: false, failure: 'not_running', message: 'worker is not running' }), 'worker is not running to @worker', true],
    [outgoing({ tool: 'message', mode: 'message' }, { ok: false, failure: 'error', message: 'send failed' }), 'send failed to @worker', true],
  ];
  for (const [card, phrase, failed] of cases) {
    const result = app.run(`(()=>{const view=agentStep(${JSON.stringify(card)},0,'card',new Map());const header=view.children[0],lead=header.children[1].children[0];return {phrase:lead.children.map(child=>child.textContent??child).join(''),classes:header.children.map(child=>child.className),time:header.children.at(-1).children.at(-1).tagName,failed:lead.classList.contains('ko-run-error')}})()`);
    assert.equal(result.phrase, phrase);
    assert.deepEqual(Array.from(result.classes), ['ko-run-mark', 'ko-run-summary', 'outcome']);
    assert.equal(result.failed, failed);
    assert.equal(result.time, 'SPAN');
  }
});

test('step previews require exactly Shift-Command and a stationary press', async () => {
  const app = await page();
  assert.equal(app.run(`(()=>{const urls=[];window.ko={preview:url=>urls.push(url)};const block={type:'tool',name:'read',args:{text:JSON.stringify({path:'file.txt'})},state:{type:'done',error:false,result:{text:'ok',images:[]}}};const item={seq:7,at:0,final:true,stop:'stop',blocks:[block]};const tree=run([{kind:'block',key:'7:2',index:2,item,block,slots:new Map()}]);const row=tree.children[1].children[0].children[0],label=row.children[1].children.find(node=>node?.classList?.contains('preview-file'));label.getBoundingClientRect=()=>({x:0,y:0,width:30,height:20});const event={button:0,clientX:2,clientY:3,shiftKey:true,metaKey:true,altKey:false,ctrlKey:false,preventDefault(){},stopPropagation(){}};label.onmousedown(event);label.onclick(event);for(const changes of [{shiftKey:false},{altKey:true},{ctrlKey:true}]){label.onmousedown({...event,...changes});label.onclick({...event,...changes})}label.onmousedown(event);label.onclick({...event,shiftKey:false,metaKey:false});if(urls.length!==2)return false;label.onmousedown(event);label.onclick({...event,clientX:5});return urls.length===2&&urls[0]===url(stepFile,{sessionId:undefined},7,2)})()`), true);
});

test('browser lightbox Escape closes it and keeps the draft', async () => {
  const app = await page();
  const requests: string[] = []; app.context.rpc = async (path?: string) => { requests.push(path ?? ''); return {}; };
  assert.equal(app.run(`(()=>{state.life={type:'ready'};state.turn={since:0,from:0};editor.setText('draft');const target=node('button');preview('/images/0',target,'image',composerFocus);return document.querySelector('.lightbox')!==null})()`), true);
  let prevented = false;
  app.listeners.get('keydown')?.({ key: 'Escape', preventDefault() { prevented = true; }, stopPropagation() {} });
  assert.equal(prevented, true); assert.equal(app.context.document.querySelector('.lightbox'), null); assert.equal(app.text(), 'draft');
  assert.deepEqual(requests.filter(path => ['/abort', '/queueClear', '/clear_queue'].includes(path)), []);
  assert.equal(app.context.document.activeElement, app.prompt());
});

test('browser image previews receive known bytes without inventing an unknown size', async () => {
  const app = await page(), evaluate = app.repl();
  evaluate("window.ko=undefined;const images=thumbnails(transcript.ctx,[{id:'0.0',revision:0,mimeType:'image/png',bytes:1234}],new Map(),'shot.png');images.load();images.view.children[0].onclick()");
  assert.equal(evaluate('window.previewShown.bytes'), 1234);
  assert.equal(evaluate('window.previewShown.name'), 'shot.png');
  evaluate("preview('/other',node('button'),'image',composerFocus,'other.png')");
  assert.equal(evaluate('window.previewShown.bytes'), undefined);
});

test('path links keep code paths interactive and literal text plain', async () => {
  const app = await page();
  assert.equal(app.run(`(()=>{const fragment=document.createElement('div'),codes=['koa/koa.ts:120','koa.ts','git add koa.ts','/tmp/my notes.md'].map(text=>{const code=document.createElement('code');code.textContent=text;fragment.append(code);return code});decoratePaths(transcript.ctx,fragment);return JSON.stringify(codes.map(code=>code.classList.contains('path-open')))})()`), '[true,true,false,false]');
});

test('path preview answers retain their originating view when native preview switches selection', async () => {
  const app = await page();
  app.context.rpc = async () => ({ type: 'preview', token: 'token' });
  await app.run(`(async()=>{state.view.id='original';window.ko={preview:url=>{state.view.id='other';window.pathPreview=url}};const fragment=document.createElement('div'),row=document.createElement('div'),code=document.createElement('code');row.dataset.seq='7';code.textContent='file.pdf';fragment.append(code);decoratePaths(transcript.ctx,fragment);code.closest=()=>row;code.getBoundingClientRect=()=>({x:0,y:0,width:20,height:10});const event={button:0,clientX:0,clientY:0,preventDefault(){},stopPropagation(){}};code.onmousedown(event);await code.onclick(event)})()`);
  assert.equal(app.run('window.pathPreview'), bytesUrl('/', 'pathPreview', { view: 'original' }, 'token'));
});

test('a failed image rescope resets its loading state and stale failure text', async () => {
  const app = await page();
  assert.equal(app.run("const image=thumbnails(transcript.ctx,[{id:'x',revision:0,bytes:1}],new Map());image.load();const thumb=image.view.children[0];element('items').append(image.view);element('items').querySelectorAll=()=>[thumb];thumb.firstElementChild.onerror();state.sessionId='next';rescopeImages(element('items'));thumb.classList.contains('ko-image-loading')&&!thumb.classList.contains('ko-image-gone')&&thumb.children.length===1"), true);
});

test('attachment preview uses the clicked chip rather than the focused composer', async () => {
  const app = await page();
  assert.equal(app.run("window.ko={preview:url=>{window.previewed=url}};draft.restore([{id:'a',kind:'image',name:'a.png',size:1},{id:'b',kind:'image',name:'b.png',size:1}]);editor.focus();window.chipsShown[1].open(node('button'));window.previewed"), bytesUrl('/', 'attachment', { id: 'b' }));
});

test('thumbnails call native preview with their resource', async () => {
  const app = await page();
  assert.equal(app.run(`(()=>{window.ko={preview:url=>{window.lastPreview=url}};const images=thumbnails(transcript.ctx,[{id:'0.0',revision:0,mimeType:'image/png',bytes:10}],new Map());images.load();images.view.children[0].onclick();return window.lastPreview===url(image,sessionOf(state),'0.0',{epoch:'',revision:0})})()`), true);
});

test("user thumbnails reuse their image node and a failed image becomes non-interactive", async () => {
  const app = await page();
  assert.equal(app.run(`(()=>{
    const find=root=>root.tagName==='IMG'?root:root.children.flatMap(child=>typeof child==='object'?[find(child)]:[]).find(Boolean);
    const item={seq:0,at:0,final:true,kind:'user',text:'Compare',attachments:[],images:[{id:'0.0',revision:0,mimeType:'image/png',bytes:10,width:1440,height:900}]};
    const first=find(put(item));
    if(!first)return false;
    const second=find(put({...item}));
    if(first!==second)return false;
    const changed=find(put({...item,images:[{...item.images[0],revision:1}]}));
    if(first!==changed||first.getAttribute('src')!==url(image,sessionOf(state),'0.0',{epoch:'',revision:1}))return false;
    const thumb=first.parent;if(thumb.tagName!=='BUTTON'||thumb.type!=='button'||thumb.disabled)return false;
    first.onerror();return thumb.classList.contains('gone')&&thumb.attributes.get('role')==='img'&&thumb.disabled;
  })()`), true);
});

test("a tool creates its image only when its step first opens", async () => {
  const app = await page();
  assert.equal(app.run(`(()=>{
    const count=root=>(root.tagName==='IMG'?1:0)+root.children.reduce((sum,child)=>sum+(typeof child==='object'?count(child):0),0);
    const block={type:'tool',id:'read',name:'read',args:{text:'{}',cut:0},state:{type:'done',error:false,result:{text:'Read image file [image/png]',cut:0,images:[{id:'0.0',revision:0,mimeType:'image/png',bytes:10,width:1440,height:900}]}}};
    put({seq:0,at:0,final:true,kind:'assistant',stop:'toolUse',error:'',blocks:[block]});
    const run=runAt(0),view=run;
    if(count(view)!==0)return false;
    run.children[0].onclick();if(count(view)!==0)return false;
    const step=run.children[1].children[0];step.children[0].onclick();
    if(count(view)!==1)return false;
    step.children[0].onclick();step.children[0].onclick();return count(view)===1;
  })()`), true);
});

test('plain Control-C is consumed in every view without clearing an idle draft', async () => {
  const app = await page();
  for (const view of ["{type:'root',id:'',path:[]}", "{type:'job',id:'job',path:[]}"]) {
    app.run(`state={...state,view:${view}}`);
    for (const modifiers of [{}, { metaKey: true }, { altKey: true }, { shiftKey: true }]) {
      let prevented = false;
      app.listeners.get('keydown')?.({ key: 'c', ctrlKey: true, ...modifiers, preventDefault() { prevented = true; } });
      assert.equal(prevented, Object.keys(modifiers).length === 0);
    }
    for (const [key, code, expected] of [['с', 'KeyC', true], ['j', 'KeyC', false], ['с', 'KeyJ', false]] as const) {
      let prevented = false;
      app.listeners.get('keydown')?.({ key, code, ctrlKey: true, preventDefault() { prevented = true; } });
      assert.equal(prevented, expected);
    }
    let prevented = false;
    app.listeners.get('keydown')?.({ key: 'c', metaKey: true, preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
  }
});

test('Control-C stops a turn or bash command outside the job view and keeps an idle draft', async () => {
  const app = await page(), requests: string[] = [];
  app.context.rpc = async (path?: string) => { requests.push(path ?? ''); return { steering: [], followUp: [] }; };
  for (const view of ["{type:'root',id:'',path:[]}", "{type:'job',id:'job',path:[]}"]) {
    for (const bash of [false, true]) {
      app.run(`state={...state,view:${view},life:{type:'ready'},turn:{since:0,from:0,topics:[]},bash:${bash ? "[{id:'run',phase:'running',command:'echo',excludeFromContext:false,started:1,output:{text:'',cut:0}}]" : '[]'}};editor.setText('draft')`);
      let prevented = false;
      app.listeners.get('keydown')?.({ key: 'c', ctrlKey: true, preventDefault() { prevented = true; } });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(prevented, true);
      assert.deepEqual(requests.splice(0), view.includes("type:'job'") ? [] : bash ? ['/abort'] : ['/queueClear', '/abort']);
      app.run("state={...state,turn:undefined,bash:[]}");
      for (let press = 0; press < 2; press++) {
        prevented = false;
        app.listeners.get('keydown')?.({ key: 'c', ctrlKey: true, preventDefault() { prevented = true; } });
        assert.equal(prevented, true);
      }
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(requests, []);
      assert.equal(app.run('editor.text()'), 'draft');
    }
  }
});

test('C-g sends the draft to the editor route and focuses the float, and a refusal shows as a notice', async () => {
  const app = await page(), requests: { path: string; body: unknown }[] = [], focused: string[] = [];
  Object.assign(app.context, { focused });
  app.run("window.ko.focus = pane => { focused.push(pane); }");
  let refuse = false;
  app.context.rpc = async (path?: string, init?: { body: string }) => { requests.push({ path: path ?? '', body: JSON.parse(init?.body ?? '') }); return refuse ? rpcFailure({ error: 'C-g needs a ko pane' }) : ({ pane: 'pane_10' }); };
  app.run("state={...state,life:{type:'ready'},sessionId:'s1'};refreshComposer();editor.setText('draft')");
  app.listeners.get('keydown')?.({ key: 'g', ctrlKey: true, preventDefault() {} });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  const body = requests[0].body;
  assert.ok(body && typeof body === 'object' && 'opener' in body && typeof body.opener === 'string');
  assert.match(body.opener, /^[0-9a-f-]{36}$/);
  assert.deepEqual(requests[0], { path: '/editorOpen', body: { sessionId: 's1', text: 'draft', opener: body.opener } });
  assert.deepEqual(focused, ['pane_10']);
  refuse = true;
  app.listeners.get('keydown')?.({ key: 'g', ctrlKey: true, preventDefault() {} });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(Reflect.get(app.context.window, 'dockShown').alert, 'C-g needs a ko pane');
});

test('a repeat before the edit state keeps the successful opener on refusal', async () => {
  const app = await page(), evaluate = app.repl(), openers: string[] = [];
  app.context.rpc = async (path?: string, init?: { body: string }) => {
    if (path === '/editorOpen') openers.push(JSON.parse(init?.body ?? '').opener);
    return (openers.length !== 2 || path !== '/editorOpen' ? ({ pane: 'pane_10', error: 'Busy' }) : rpcFailure({ error: 'Busy' }));
  };
  evaluate(`state={...state,sessionId:'s',life:{type:'ready'}};editor.setText('Draft')`);
  const press = () => app.listeners.get('keydown')?.({ key: 'g', ctrlKey: true, preventDefault() {} });
  press(); await new Promise<void>(resolve => setImmediate(resolve));
  press(); await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(openers, [openers[0], openers[0]]); assert.ok(openers[0]);
  Object.assign(app.context, { opener: openers[0] });
  evaluate(`apply({...state,type:'state',editor:{id:'done',opener,text:'Edited'}})`);
  assert.equal(evaluate('editor.text()'), 'Edited');
});

test('after reload only the matching editor result replaces the original draft and is acknowledged', async () => {
  const storage = new Map<string, string>();
  const requests: { path: string; body: { opener?: string; id?: string } }[] = [];
  const open = async (topic: string, editing = false) => {
    const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic }]] }, 'raw', true, storage);
    Object.assign(app.context, { records: idleTopicRecords(), edit: editing ? { editor: 'nano' } : undefined });
    const evaluate = app.repl();
    evaluate(`rendered=()=>Promise.resolve();for(const record of records)apply(record.type==='state'?{...record,edit}:record)`);
    app.context.rpc = async (path?: string, init?: { body: string }) => {
      if (path === '/editorOpen' || path === '/editorAck') requests.push({ path, body: JSON.parse(init?.body ?? '') });
      return { pane: 'pane_10' };
    };
    return { app, evaluate };
  };
  const first = (await open(A)).evaluate;
  first(`editor.setText('Original draft')`);
  await first('openEditor()');
  const opener = requests[0]?.body.opener;
  assert.ok(opener);

  const { app, evaluate } = await open(B, true);
  Object.assign(app.context, { opener });
  evaluate(`editor.setText('Other draft');apply({...state,editor:{id:'foreign',opener:'other-client',text:'Not mine'}});window.topicsShown.onShow('${A}')`);
  assert.equal(evaluate('editor.text()'), 'Original draft');
  assert.deepEqual(requests.map(({ path }) => path), ['/editorOpen']);

  evaluate(`window.topicsShown.onShow('${B}');apply({...state,edit:{pane:'pane_10',editor:'nano'},editor:undefined});apply({...state,edit:undefined,editor:{id:'done',opener,text:'Edited draft'}})`);
  assert.equal(evaluate('editor.text()'), 'Other draft');
  evaluate(`window.topicsShown.onShow('${A}')`);
  assert.equal(evaluate('editor.text()'), 'Edited draft');
  assert.deepEqual(requests.slice(1), [{ path: '/editorAck', body: { sessionId: session, id: 'done' } }]);
});

test('after reload an editor that closed without a result does not own the next edit', async () => {
  const storage = new Map<string, string>();
  const open = async (topic: string) => {
    const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic }]] }, 'raw', true, storage);
    Object.assign(app.context, { records: idleTopicRecords() });
    const evaluate = app.repl();
    evaluate(`rendered=()=>Promise.resolve();for(const record of records)apply(record)`);
    return { app, evaluate };
  };
  const first = await open(A);
  const abandoned = await new Promise<string>(resolve => {
    first.app.context.rpc = async (path?: string, init?: { body: string }) => {
      assert.equal(path, '/editorOpen');
      resolve(JSON.parse(init?.body ?? '').opener);
      return new Promise(() => {});
    };
    first.evaluate(`editor.setText('Original draft');void openEditor()`);
  });
  assert.ok(abandoned);

  const { app, evaluate } = await open(B);
  let opener: string | undefined;
  app.context.rpc = async (path?: string, init?: { body: string }) => {
    if (path === '/editorOpen') opener = JSON.parse(init?.body ?? '').opener;
    return { pane: 'pane_11' };
  };
  await evaluate(`editor.setText('New draft');openEditor()`);
  assert.ok(opener);
  assert.notEqual(opener, abandoned, 'the next edit must have a fresh opener');
  Object.assign(app.context, { opener });
  evaluate(`apply({...state,editor:{id:'done',opener,text:'Edited draft'}})`);
  assert.equal(evaluate('editor.text()'), 'Edited draft');
  evaluate(`window.topicsShown.onShow('${A}')`);
  assert.equal(evaluate('editor.text()'), 'Original draft');
});

test('editor results apply once to the opener and the owning draft after a view switch', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: addressedTopicRecords() });
  await evaluate(`const [root,reset]=records;apply(root);apply(reset);window.calls=[];
    callApi=async(path,body)=>{window.calls.push([path,body]);return {pane:'pane_10'}};
    editor.setText('Root draft');openEditor();`);
  evaluate(`const root=records[0];viewTo('agent');const {topics,merged,...common}=root;
    const child={...common,sessionId:'child',view:{id:'agent',type:'subagent',path:[...root.view.path,{id:'agent',name:'agent',type:'agent'}]}};
    const deliver=(stream,record)=>stream.source.take(record);
    Object.assign(window,{child,deliver});deliver(childStream,child);deliver(childStream,{type:'reset',epoch:'child',more:false,items:[]});
    editor.setText('Child draft');`);
  await evaluate('openEditor()');
  const values = evaluate(`const {child,deliver,calls}=window;
    const rootToken=calls[0][1].opener,childToken=calls[1][1].opener;
    const childResult={...child,editor:{id:'child-result',text:'Edited child',opener:childToken}};
    const editingChild={...child,edit:{pane:'pane_10',editor:'nano'}};
    deliver(childStream,{...editingChild,editor:{id:'foreign',text:'Not mine',opener:rootToken}});const foreign=editor.text();
    deliver(childStream,{...editingChild,editor:{id:'pi',text:'From pi'}});const pi=editor.text();
    deliver(childStream,childResult);deliver(childStream,childResult);const editedChild=editor.text();
    hiddenRoot({...records[0],editor:{id:'root-result',text:'Edited root',opener:rootToken}});const hidden=editor.text();
    returnToRoot();JSON.stringify({different:rootToken!==childToken,foreign,pi,editedChild,hidden,root:editor.text(),acks:calls.filter(([path])=>path==='/editorAck').map(([,body])=>body)});`);
  assert.deepEqual(JSON.parse(String(values)), { different: true, foreign: 'Child draft', pi: 'From pi', editedChild: 'Edited child', hidden: 'Edited child', root: 'Edited root',
    acks: [{ sessionId: 'child', view: 'agent', id: 'pi' }, { sessionId: 'child', view: 'agent', id: 'child-result' }, { sessionId: session, id: 'root-result' }] });
});

test('while an editor is open the draft is read-only, sending and Escape do nothing and the composer names the editor', async () => {
  const app = await page(), requests: string[] = [];
  app.context.rpc = async (path?: string) => { requests.push(path ?? ''); return {}; };
  const result = app.run(`
    state={...state,life:{type:'ready'},turn:{since:0,from:0,topics:[]},sessionId:'s1',edit:{pane:'pane_10',editor:'nano'}};
    editor.setText('draft');refreshComposer();
    const open={title:window.dockShown.editing ? 'Editing in '+window.dockShown.editing : null,send:canSend(activeBinding())};
    [open,()=>{apply({type:'state',...state,edit:undefined});return element('composer').getAttribute('title')}];
  `);
  assert.equal(app.prompt()?.readOnly, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result[0])), { title: 'Editing in nano', send: false });
  app.listeners.get('keydown')?.({ key: 'Escape', target: app.prompt(), preventDefault() {} });
  app.listeners.get('keydown')?.({ key: 'Escape', target: app.prompt(), preventDefault() {} });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(requests, []);
  assert.equal(app.text(), 'draft');
  assert.equal(result[1](), null);
  assert.equal(app.prompt()?.readOnly, false);
});

test('the draft is locked from the first C-g until the editor request answers', async () => {
  const app = await page();
  let answer: (value: object) => void = () => {};
  app.context.rpc = async () => new Promise(resolve => { answer = value => resolve(value); });
  const result = app.run(`
    state={...state,life:{type:'ready'},sessionId:'s1'};editor.setText('draft');
    openEditor();
    const locked={send:canSend(activeBinding())};
    [locked,()=>state];
  `);
  assert.equal(app.prompt()?.readOnly, true);
  assert.equal(JSON.parse(JSON.stringify(result[0])).send, false, JSON.stringify(result[0]));
  answer({ pane: 'pane_10' });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(app.prompt()?.readOnly, false);
});

test('while an editor is open the composer is dimmed, a click focuses the editor pane and Enter does nothing', async () => {
  const app = await page(), requests: string[] = [], focused: string[] = [];
  app.context.rpc = async (path?: string) => { requests.push(path ?? ''); return {}; };
  app.context.window.ko = { focus: (pane: string) => { focused.push(pane); } };
  const field = app.elements.get('field') ?? app.context.document.getElementById('field');
  const end = app.run(`
    state={...state,life:{type:'ready'},sessionId:'s1',edit:{pane:'pane_10',editor:'nano'}};
    editor.setText('draft');refreshComposer();
    () => { apply({type:'state',...state,edit:undefined}); };
  `);
  assert.equal(field.inert, true);
  assert.equal(Reflect.get(app.context.window, 'dockShown').editing, 'nano');
  const target = app.context.document.getElementById('model');
  app.context.document.getElementById('composer').append(target);
  Reflect.get(app.context.window, 'dockActions').editorPane();
  assert.deepEqual(focused, ['pane_10']);
  let prevented = false;
  app.listeners.get('dragenter')?.({ dataTransfer: { types: ['Files'] } });
  assert.equal(field.classList.contains('drop'), false);
  app.listeners.get('drop')?.({ dataTransfer: { files: [new File(['x'], 'a.txt')], items: [] }, preventDefault() { prevented = true; } });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(prevented, true);
  assert.deepEqual(requests, []);
  assert.equal(app.run('draft.count'), 0);
  app.listeners.get('keydown')?.({ key: 'Enter', target: app.prompt(), preventDefault() {} });
  assert.deepEqual(requests, []);
  assert.equal(app.text(), 'draft');
  app.run('document.activeElement=undefined');
  assert.notEqual(app.context.document.activeElement, app.prompt());
  end();
  assert.equal(app.context.document.activeElement, app.prompt());
  assert.equal(Reflect.get(app.context.window, 'dockShown').editing, undefined);
  app.listeners.get('click')?.({ target, preventDefault() {} });
  assert.deepEqual(focused, ['pane_10']);
});

async function latestPage(tracked = false) {
  const fixture = await revealPage();
  const { app, evaluate } = fixture, doc = app.context.document;
  Object.assign(app.context, { matchMedia: () => ({ matches: false }) });
  const create = doc.createElement;
  doc.createElement = tag => {
    const node = create(tag), rect = node.getBoundingClientRect;
    node.getBoundingClientRect = () => {
      let row = node;
      while (row.parent && row.parent !== doc.getElementById('items')) row = row.parent;
      if (row === node || row.parent !== doc.getElementById('items')) return rect();
      const outer = row.getBoundingClientRect(), own = rect();
      return { ...own, top: outer.top + node.offsetTop, bottom: outer.top + node.offsetTop + (own.height ?? node.offsetHeight) };
    };
    return node;
  };
  const text = (seq: number) => ({ seq, revision: 0, kind: 'assistant', final: true, blocks: [{ type: 'text', text: 'reply ' + seq }] });
  const own = (seq: number) => ({ seq, revision: 0, at: 1, kind: 'user', text: 'mine', images: [], attachments: [] });
  const add = (item: object) => {
    let source = `apply({type:'item',item:${JSON.stringify(item)}})`;
    if (tracked && 'kind' in item && item.kind === 'assistant' && 'seq' in item && typeof item.seq === 'number') {
      const row = { ...item, at: item.seq + 1, post: { call: 'p' + item.seq }, topic: fixtureTopic };
      source = `apply({type:'item',item:${JSON.stringify(row)}});const seqs=sorted(harness.store).filter(post=>rawPostTopic(post)===fixtureTopic).map(post=>post.seq);
        apply({type:'unread',epoch:harness.store.epoch,topics:seqs.length?[{topic:fixtureTopic,at:0,count:seqs.length,first:seqs[0],newest:seqs.at(-1)+1}]:[]})`;
    }
    evaluate(source); fixture.step(0);
  };
  const scroll = (top: number, height = 1000) => { evaluate(`Object.assign(element('scroll'),{scrollHeight:${height},clientHeight:100});transcript.input({type:'input',direction:${top}<element('scroll').scrollHeight-element('scroll').clientHeight?'up':'down'});element('scroll').scrollTop=${top};element('scroll').onscroll();frame()`); };
  const latest = () => String(evaluate("[window.dockShown.chips?.latest?.unread ? '↓ '+window.dockShown.chips.latest.unread+' new' : '↓ Latest', !!window.dockShown.chips?.latest].join()"));
  const focus = (value: boolean) => { doc.hasFocus = () => value; app.windowListeners.get(value ? 'focus' : 'blur')?.(); evaluate('frame()'); };
  const go = (id: string, session = id === 'r' ? 's' : 'c') => evaluate(`openView({...state,type:'state',sessionId:'${session}',view:{id:'${id}',type:'subagent',path:[{id:widgetRoot?.view.id??'root',name:'ko',type:'agent'},{id:'${id}',name:'x',type:'agent'}]},life:{type:'ready'}})`);
  evaluate("apply({type:'reset',epoch:'a',more:false,items:[]});element('dock').getBoundingClientRect=()=>({top:100})");
  fixture.step(16); fixture.step(0);
  return { ...fixture, text, own, add, scroll, latest, focus, go, doc };
}


const think = (seq: number, text = 'hmm') => ({ seq, revision: 0, kind: 'assistant', final: false, blocks: [{ type: 'thinking', text, redacted: false }] });

test('an assistant item with nothing to show gets no count', async () => {
  const page = await latestPage(true);
  page.add(page.text(0)); page.add(page.own(1));
  page.scroll(0);
  page.add({ ...page.text(2), blocks: [] });
  page.add({ ...page.text(3), blocks: [{ type: 'text', text: '' }] });
  assert.equal(page.latest(), '↓ Latest,true');
});

test('steps that join a run do not count as new', async () => {
  const page = await latestPage(true);
  page.add(page.text(0)); page.add(page.own(1));
  page.scroll(0);
  page.add(think(2));
  page.add(think(3));
  assert.equal(page.latest(), '↓ Latest,true');
});

test('mixed idle steps create no unread messages', async () => {
  const page = await latestPage(true);
  page.add(page.text(0)); page.scroll(0); page.add(think(1));
  const report = (seq: number) => ({seq,revision:0,at:seq,kind:'agent',final:true,direction:'in',from:{name:'worker'},text:{text:'Report',cut:0},inbound:{form:'report'}});
  page.add(report(2));
  page.add({seq:3,revision:0,at:3,kind:'job',final:true,job:{id:'j',name:'build',service:false,log:'/tmp/build.log'},event:{type:'ended',end:{type:'exit',code:0},tail:{text:'PASS',cut:0}}});
  page.add(think(4));
  assert.equal(page.latest(), '↓ Latest,true');
  page.add(page.text(5));
  page.add(report(6));
  assert.equal(page.latest(), '↓ 1 new,true');
});

test('a patch that empties an item removes it from the count', async () => {
  const page = await latestPage(true);
  page.add(page.text(0));
  page.scroll(0);
  page.add(page.text(1)); page.add(page.text(2));
  page.add({ ...page.text(1), revision: 1, blocks: [] });
  assert.equal(page.latest(), '↓ 1 new,true');
  page.add({ ...page.text(2), revision: 1, blocks: [] });
  assert.equal(page.latest(), '↓ Latest,true');
});

test('an item that gets its content later is new once, and streaming growth is not new', async () => {
  const page = await latestPage(true);
  page.add(page.text(0));
  page.scroll(0);
  page.add({ ...page.text(1), blocks: [] });
  page.add({ ...page.text(1), revision: 1 });
  assert.equal(page.latest(), '↓ 1 new,true');
  assert.equal(page.evaluate("!!element('items').querySelector('.ko-unread')"), true);
  page.add({ ...page.text(1), revision: 2, blocks: [{ type: 'text', text: 'reply 1 and more' }] });
  assert.equal(page.latest(), '↓ 1 new,true');
});

test('items that become visible later join the new message count', async () => {
  const page = await latestPage(true);
  page.add(page.text(0));
  page.scroll(0);
  page.add({ ...page.text(1), blocks: [] });
  page.add(page.text(2));
  page.add({ ...page.text(1), revision: 1 });
  assert.equal(page.latest(), '↓ 2 new,true');
});

test('an empty item that arrived while following and gets its first content after the reader scrolled up is counted once', async () => {
  const page = await latestPage(true);
  page.add(page.text(0));
  page.add({ ...page.text(1), blocks: [] });
  page.step(16);
  page.scroll(0);
  page.add({ ...page.text(1), revision: 1 });
  assert.equal(page.latest(), '↓ 1 new,true');
});

const card = (seq: number) => ({ seq, revision: 0, kind: 'assistant', final: true, blocks: [{ type: 'tool', id: 'c' + seq, name: 'spawn_agent', args: { text: '{}' }, state: { type: 'done', error: false, result: { text: '', images: [] } }, agent: { direction: 'out', to: { name: 'worker', session: 'w' }, text: { text: 'Check the module', cut: 0 }, call: { tool: 'spawn', fork: false }, outcome: { ok: true } } }] });

test('an agent run, error notice and blank text do not count', async () => {
  const page = await latestPage(true);
  page.add(page.text(0));
  page.scroll(0);
  page.add(card(1));
  page.add({ ...page.text(2), blocks: [], stop: 'error', error: 'boom' });
  page.add({ ...page.text(3), blocks: [{ type: 'text', text: ' \n ' }] });
  assert.equal(page.latest(), '↓ Latest,true');
  page.add({ ...page.text(4), blocks: [{ type: 'text', text: ' ' }, { type: 'text', text: 'words' }] });
  assert.equal(page.latest(), '↓ 1 new,true');
});

test('nonblank text counts as new while its reveal is still closed, and a card item that gains text arrives once', async () => {
  const page = await latestPage(true);
  page.add(page.text(0));
  page.scroll(0);
  page.add({ seq: 1, revision: 0, kind: 'assistant', final: false, blocks: [{ type: 'text', text: 'Intro.\n\nwaiting tail words' }] });
  page.add(card(2));
  page.add({ ...card(2), revision: 1, blocks: [...card(2).blocks, { type: 'text', text: 'done' }] });
  assert.equal(page.latest(), '↓ 2 new,true');
});

test('taking over a run does not make a step item unread', async () => {
  const page = await latestPage();
  page.add(page.text(0));
  page.scroll(0);
  page.add(think(2));
  page.add(think(1));
  assert.equal(page.latest(), '↓ Latest,true');
});













async function blockPage(position: number) {
  const page = await latestPage(), rounds = { count: 0, relevant: false, real: 600, late: 0 };
  let block: InstanceType<typeof page.app.context.Node> | undefined;
  const find = (node: InstanceType<typeof page.app.context.Node>): InstanceType<typeof page.app.context.Node> | undefined => node.classList.contains('msg') ? node : node.children.map(find).find(Boolean);
  const found = () => {
    const row = page.app.context.document.getElementById('items').children.find((child: { dataset?: { seq?: string } }) => child.dataset?.seq === '1');
    if (!block && row && (block = find(row))) block.sizeOf = () => rounds.relevant ? rounds.real + rounds.late : 100;
    return block;
  };
  page.add(page.text(0));
  page.scroll(position);
  page.layout.height = () => 1000 + (found()?.sizeOf?.() ?? 0);
  page.hooks.delivered = () => { rounds.relevant = true; rounds.count++; };
  const gap = () => Number(page.evaluate("element('scroll').scrollHeight - element('scroll').clientHeight - element('scroll').scrollTop"));
  return { ...page, gap, rounds };
}

test('a correction frame writes the bottom that the layout has now, not the one that the last delivery read', async () => {
  const page = await blockPage(900);
  page.add(page.text(1));
  page.rounds.late = 300;
  for (const [frame, callback] of [...page.queued]) { page.queued.delete(frame); callback(); }
  assert.equal(page.gap(), 0);
});

test('a block that grows below a reader leaves the reader where they are', async () => {
  const page = await blockPage(10);
  page.add(page.text(1));
  assert.equal(page.evaluate("[element('scroll').scrollTop, transcript.scroll.mode.kind].join()"), '10,reader');
});

test('a delivery of only a reveal child still scrolls a following pane to the grown bottom', async () => {
  const page = await latestPage();
  page.add(page.text(0));
  page.scroll(900);
  page.evaluate("element('scroll').scrollHeight=1200;const child=document.createElement('div');element('items').append(child);resized([{target:child,borderBoxSize:[{blockSize:0}]}]);frame()");
  assert.equal(page.evaluate("element('scroll').scrollTop"), 1100);
});















async function flowPage(margin = 0) {
  const page = await latestPage(), { app, evaluate, layout } = page, doc = app.context.document;
  const pad = { value: 0 }, extra = new Map<number, number>(), origin = { value: 0 };
  const seqs = (): number[] => JSON.parse(String(evaluate("JSON.stringify([...new Set(rows().map(row=>Number(row.dataset.seq)).filter(seq=>!Number.isNaN(seq)))].sort((a,b)=>a-b))")));
  type Box = { tagName: string; id?: string; className: string; children: Box[]; parent?: Box; style: Record<string, string>; dataset: Record<string, string>; rects?: { top: number; bottom: number }[] };
  const count = (node: Box): number => {
    const classes = (node.className ?? '').split(' '), open = classes.includes('ko-run-open');
    const own = node.tagName === 'P' || node.tagName === 'PRE' && !node.parent?.className.includes('out') ? 100 : node.tagName === 'PRE' ? Math.min(12, String(Reflect.get(node, 'textContent') ?? '').split('\n').length) * 20 : classes.some(name => name === 'ko-run' || name === 'cmdrun') ? 33 : 0;
    const content = own + (node.children ?? []).reduce((total, child) => total + (!open && (child.className ?? '').split(' ').some(name => ['ko-run-body', 'ko-run-steps', 'bd', 'out'].includes(name)) ? 0 : count(child)), 0);
    return classes.includes('reveal') ? Math.max(parseFloat(node.style?.minHeight ?? '') || 0, Math.min(content, parseFloat(node.style?.maxHeight ?? '') || 0)) : Math.max(Math.min(parseFloat(String(node.style?.minHeight).replace(/^min\(/,'')) || 0, node.parent?.className.includes('out') ? 240 : Infinity), content);
  };
  const list = doc.getElementById('items');
  const isRow = (node: unknown): node is Box => typeof node === 'object' && node !== null && Reflect.get(node, 'parent') === list && Reflect.get(Reflect.get(node, 'dataset') ?? {}, 'key') !== undefined;
  const ending = 30;
  const size = (node: Box) => node.id === 'tail-slot' ? ending : count(node) + (extra.get(Number(node.dataset.seq)) ?? 0);
  Object.defineProperty(list, 'offsetTop', { get: () => origin.value });
  const px = (value: unknown) => parseFloat(String(value ?? '')) || 0;
  const flow = () => origin.value + px(list.style.height) + pad.value;
  layout.height = flow;
  const computed = app.context.getComputedStyle;
  app.context.getComputedStyle = (node?: { tagName?: string; id?: string }, pseudo?: string) => node?.id === 'gauge' ? { ...computed(node, pseudo), height: ending + 'px', paddingTop: margin + 'px', paddingBottom: margin + 'px', marginTop: '0px', marginBottom: '0px', borderTopWidth: '0px' } : { ...computed(node, pseudo), marginTop: '0px', marginBottom: '0px' };
  const create = doc.createElement;
  const rowTop = (node: Box) => origin.value + px(node.style.top);
  doc.createElement = (tag: string) => {
    const node = create(tag), own = node.getBoundingClientRect.bind(node);
    Object.defineProperties(node, { offsetTop: { get: () => isRow(node) ? rowTop(node) : 0 }, offsetHeight: { get: () => isRow(node) ? size(node) : 0 } });
    return Object.assign(node, { getBoundingClientRect: () => {
      if (!isRow(node)) return own();
      const top = rowTop(node) - Number(evaluate("element('scroll').scrollTop"));
      return { left: 0, top, bottom: top + size(node), height: size(node) };
    } });
  };
  evaluate("element('scroll').getBoundingClientRect=()=>({top:0})");
  const reveal = (seq: number, text: string) => ({ type: 'item', item: { seq, revision: 0, kind: 'assistant', final: false, blocks: [{ type: 'text', text }], stop: '', error: '' } });
  const suffix = (seq: number, revision: number, text: string, final = false) => ({ type: 'patch', seq, baseRevision: revision - 1, revision, final, stop: '', error: '', blocks: [{ index: 0, suffix: text }] });
  const top = () => Number(evaluate("element('scroll').scrollTop"));
  const bottom = () => Math.max(0, Number(evaluate("element('scroll').scrollHeight - element('scroll').clientHeight")));
  const settle = (frames = 120) => { for (let frame = 0; frame < frames; frame++) page.step(16); };
  const reader = (value: number) => evaluate(`transcript.input({type:'input',direction:${value}<element('scroll').scrollHeight-element('scroll').clientHeight?'up':'down'});element('scroll').scrollTop=${value};element('scroll').onscroll();renderDirty()`);
  const offset = (seq: number) => Number(evaluate(`rowsOf(${seq})[0]?.getBoundingClientRect().top ?? shownTop(${seq})`));
  const open = (items: object[], more = false) => { evaluate(`viewRecord({type:'reset',epoch:'a',more:${more},items:${JSON.stringify(items)}})`); page.step(0); };
  const gate = (items: {seq:number}[]) => { let release = () => {}; Object.assign(app.context, { rpc: () => new Promise(resolve => { release = () => resolve({ type: 'reset', epoch: 'a', from: items[0]?.seq, more: false, items }); }) }); return () => release(); };
  const settled = () => new Promise<void>(resolve => setImmediate(resolve));
  const checkFollowing = followMonitor(), monitor: { exemption?: FollowSample['exemption']; enabled: boolean; samples: FollowSample[] } = { enabled: true, samples: [] };
  let priorFolds = '', priorLive = '';
  page.hooks.frame = () => {
    const snapshot: FollowSample & { folds: string; live: string } = JSON.parse(String(evaluate(`JSON.stringify({scope:JSON.stringify([state.sessionId,transcript.scroll.scope.view]),viewport:element('scroll').clientHeight,width:element('scroll').clientWidth,dock:element('scroll').clientHeight-dockHeight,following:transcript.scroll.mode.kind==='following'&&(window.koaFocused??document.hasFocus()),covered:!!switching,max:Math.max(0,element('scroll').scrollHeight-element('scroll').clientHeight),folds:JSON.stringify([...transcript.ctx.folds]),live:JSON.stringify([...harness.store.items.values()].filter(item=>item.kind==='assistant'&&!item.final).map(item=>item.seq)),rows:rows().filter(row=>row.id!=='tail-slot').map(row=>({key:row.dataset.key,top:row.getBoundingClientRect().top,bottom:row.getBoundingClientRect().bottom}))})`)));
    snapshot.bottomSpace = snapshot.dock - (flow() - top());
    const beforeFolds: [string, boolean][] = priorFolds ? JSON.parse(priorFolds) : [], afterFolds: [string, boolean][] = JSON.parse(snapshot.folds);
    const beforeLive: number[] = priorLive ? JSON.parse(priorLive) : [], afterLive: number[] = JSON.parse(snapshot.live);
    snapshot.exemption = monitor.exemption ?? (beforeFolds.some(([key, value]) => afterFolds.some(([next, open]) => next === key && open !== value)) ? 'fold' : beforeLive.some(seq => !afterLive.includes(seq)) ? 'completion' : undefined);
    priorFolds = snapshot.folds; priorLive = snapshot.live;
    monitor.exemption = undefined;
    monitor.samples.push(snapshot);
    if (monitor.enabled) checkFollowing(snapshot);
  };
  const trace = (frames: number) => { const tops: number[] = [], gaps: number[] = []; for (let frame = 0; frame < frames; frame++) { page.step(16); tops.push(top()); gaps.push(bottom() - top()); } return { tops, gaps }; };
  const wheel = (deltaY: number) => evaluate(`element('scroll').handlers.get('wheel')?.({deltaY:${deltaY},deltaX:0})`);
  return { ...page, pad, extra, origin, seqs, reveal, suffix, top, bottom, settle, reader, wheel, offset, open, gate, settled, trace, monitor };
}


test('a folded-fence reset leaves the same bottom space as a fresh short transcript', async () => {
  const page=await flowPage();page.pad.value=96;page.evaluate("element('scroll').clientHeight=400");
  page.extra.set(0,200);
  for(const seq of [1,2,3])page.extra.set(seq,-80);
  page.go('r');
  page.open([{seq:0,at:0,revision:0,kind:'assistant',final:true,stop:'stop',error:'',blocks:[{type:'text',text:'```\n'+Array(300).fill('fenced line').join('\n')+'\n```'}]},page.text(1)]);
  page.settle(12);
  assert.ok(page.bottom()>0,'the measured folded fence makes the initial transcript scroll');
  const short=[page.text(2),page.text(3)];
  const bottomSpace=()=>Number(page.evaluate("element('scroll').clientHeight-dockHeight-element('transcript').offsetHeight"))+page.pad.value+page.top();
  page.open(short);page.settle(12);
  const resetSpace=bottomSpace();
  page.go('fresh');page.open(short);page.settle(12);
  assert.equal(resetSpace,bottomSpace(),'a measured folded fence cannot leave extra space after a short reset');
  assert.equal(page.top(),0,'the short reference transcript fits without scrolling');
});


test('a first subagent landing with many folded runs never commits an empty viewport after estimate corrections', async () => {
  const page=await flowPage();
  page.pad.value=96;page.evaluate("element('scroll').clientHeight=400");
  page.go('r');page.open(Array.from({length:100},(_,seq)=>page.text(seq)));page.settle(12);
  const rows=Array.from({length:160},(_,seq)=>seq%2?{seq,at:seq,revision:0,kind:'assistant',final:true,stop:'stop',error:'',blocks:[{type:'thinking',text:'Checking '+seq,started:1,ended:2}]}:{seq,at:seq,revision:0,kind:'user',final:true,text:'Next request',images:[],attachments:[]});
  page.go('first-child');page.open(rows);
  page.settle(80);
  assert.equal(page.evaluate('!!switching'),false,'the cover has committed');
  const usable=Number(page.evaluate("element('scroll').clientHeight-dockHeight"));
  const visible=page.seqs().filter(seq=>page.offset(seq)<usable&&Number(page.evaluate(`rowOf(${seq}).getBoundingClientRect().bottom`))>0);
  assert.ok(visible.length>0,'a committed subagent view contains a message or run in the usable viewport');
  assert.equal(page.top(),page.bottom(),'the subagent follower is at the actual bottom');
  const endingBottom=Number(page.evaluate("element('transcript').offsetHeight"))-page.pad.value-page.top();
  assert.equal(endingBottom,usable,'the ending row reaches the dock without a blank reserve');
});


test('the following monitor covers inline syntax and structural tail decisions in each frame', async () => {
  for (const parts of [
    ['one two **hello', ' world** and more', '\n\nDone'],
    ['one two `hello', ' world` and more', '\n\nDone'],
    ['one two [**hello', '**](https://example.com) and more', '\n\nDone'],
    ['```\nalpha\n', '``', '`\n', '\nDone'],
    ['| a | b |\n', '| - | - |\n', '| c | d |\n', '\nDone'],
    ['Heading', '\n===', '\n\nDone'],
  ]) {
    const page = await flowPage();
    page.open(Array.from({length: 20}, (_, seq) => ({seq,at:seq,revision:0,kind:'assistant',final:true,stop:'stop',error:'',blocks:[{type:'text',text:'row '+seq}]})));
    page.settle(6);
    page.deliver({type:'item',item:{seq:20,at:20,revision:0,kind:'assistant',final:false,stop:'',error:'',blocks:[{type:'text',text:parts[0]}]}});
    page.step(0); page.step(1500);
    for (let index=1;index<parts.length;index++) { page.deliver(page.suffix(20,index,parts[index])); page.step(16); page.step(1500); }
    assert.equal(page.top(), page.bottom(), parts.join(''));
    assert.ok(page.monitor.samples.some(sample => sample.following && sample.max > 1));
  }
});

test('following keeps the ending row at the dock when a measured row above it shrinks', async () => {
  const page = await flowPage();
  page.pad.value=96;page.evaluate("element('scroll').clientHeight=400");
  const rows = Array.from({length: 40}, (_, seq) => ({seq,at:seq,revision:0,kind:'assistant',final:true,stop:'stop',error:'',blocks:[{type:'text',text:'row '+seq}]}));
  for(const row of rows)page.extra.set(row.seq,-80);
  page.open(rows); page.settle(8);
  page.extra.set(24, 0); page.evaluate("transcript.ctx.mark(rowOf(24));transcript.schedule()"); page.settle(3);
  assert.ok(Number(page.evaluate("rowOf(24).getBoundingClientRect().bottom"))<=0,'the shrinking row is above the usable viewport');
  const visible=()=>{const sample=page.monitor.samples.at(-1);assert.ok(sample);return sample.rows.filter(row=>row.bottom>0&&row.top<sample.dock).map(row=>[row.key,row.top]);};
  const before = page.monitor.samples.at(-1)?.bottomSpace, positions=visible();
  assert.ok(positions.length>0);
  page.extra.set(24, -80); page.evaluate("transcript.ctx.mark(rowOf(24));transcript.schedule()"); page.settle(3);
  assert.equal(page.top(), page.bottom());
  assert.equal(page.monitor.samples.at(-1)?.bottomSpace, before);
  assert.deepEqual(visible(),positions);
});

test('returning to a streaming view reveals no fewer complete units and places prior rows no lower', async () => {
  const page=await flowPage();page.evaluate("element('scroll').clientHeight=400");page.go('r');
  const rows=Array.from({length:100},(_,seq)=>page.text(seq)),tail={seq:100,at:100,revision:0,kind:'assistant',final:false,stop:'',error:'',blocks:[{type:'text',text:'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen'}]};
  page.open(rows);page.settle(8);page.deliver({type:'item',item:tail});page.settle(2);
  const shown=Number(page.evaluate("parseFloat(transcript.ctx.texts.get('100:0').reveal.tail.view.style.maxHeight)")),position=page.offset(99);
  page.go('a');page.open([page.text(200)]);page.settle(5);page.go('r');page.open([...rows,tail]);page.settle(8);
  assert.ok(Number(page.evaluate("parseFloat(transcript.ctx.texts.get('100:0').reveal.tail.view.style.maxHeight)"))>=shown,'the landing exposes all complete units on its first measurement');
  assert.ok(page.offset(99)<=position,'the prior content is at the same or a higher screen position');
  assert.equal(page.top(),page.bottom());
});

test('a replacement tail shrinks to the last complete line in the same frame', async () => {
  const page = await revealPage(200);
  page.put('one two three four five six seven eight nine'); page.step(0);
  assert.equal(tailOf(page).clip, '40px');
  page.deliver({type:'patch',seq:0,baseRevision:0,revision:1,final:false,stop:'',error:'',blocks:[{index:0,block:{type:'text',text:'one two three four five six'}}]});
  page.step(0);
  assert.deepEqual([tailOf(page).clip, page.evaluate("transcript.ctx.texts.get('0:0').reveal.tail.view.style.minHeight")], ['20px', undefined]);
});

test('a landing reveals every complete tail unit immediately without entry animation', async () => {
  const page = await revealPage(200);
  page.evaluate("apply({type:'reset',epoch:'landing',more:false,items:[{seq:0,at:0,revision:0,kind:'assistant',final:false,blocks:[{type:'text',text:'one two three four five six seven eight nine ten eleven twelve'}],stop:'',error:''}]})");
  page.step(0);
  assert.equal(tailOf(page).shown, 60);
  assert.equal(page.evaluate("!!element('items').querySelector('.hold,.grow')"), false);
});

test('finished command cards and rows have the same outcome and end clock time', async () => {
  const page=await revealPage();
  const headers=page.evaluate(`(()=>{const ended=new Date('2023-11-14T12:34:00').getTime();return [{exit:0},{exit:2},{cancelled:true}].map(result=>{
    const value={command:'make',excludeFromContext:false,result:{output:{text:'output',cut:0},...result}};
    const card=commandRun(transcript.ctx,{...value,id:'card',phase:'completed',started:ended-12000,ended},'card-'+JSON.stringify(result));
    const row=commandRun(transcript.ctx,{...value,seq:1,at:ended,kind:'bash',revision:0,final:true},'row-'+JSON.stringify(result));
    const header=view=>view.firstElementChild.lastElementChild.children.map(child=>child.textContent).join('');
    return [header(card.view),header(row.view)];
  })})()`);
  assert.deepEqual(JSON.parse(JSON.stringify(headers)),[['12:34','12:34'],['exit 212:34','exit 212:34'],['cancelled12:34','cancelled12:34']]);
});

test('a finished command card stands at its end among the rows, in a fixed order', async () => {
  const page=await revealPage();
  const order=page.evaluate(`(()=>{
    state.bash=['A','B'].map(id=>({id,phase:'completed',command:id,excludeFromContext:false,started:0,ended:1,result:{exit:0,cancelled:false,truncated:false,output:{text:'output',cut:0}}}));renderDirty();
    for(const seq of [0,1])put({seq,at:seq*2,revision:0,kind:'assistant',final:true,stop:'stop',error:'',blocks:[{type:'text',text:'row '+seq}]});
    return element('items').children.filter(view=>view.id!=='tail-slot').map(view=>view.dataset.seq??view.dataset.key.slice(1));
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(order)),['0','A','B','1']);
});

test('a reset replaces a completed command card with its finished row in one rendering frame', async () => {
  const page=await revealPage();
  page.evaluate("state={...state,turn:undefined,bash:[{id:'handoff',phase:'completed',command:'pwd',excludeFromContext:false,started:1,ended:2,result:{exit:0,cancelled:false,truncated:false,output:{text:'/work',cut:0}}},{id:'B',phase:'running',command:'make',excludeFromContext:false,started:3,output:{text:'running',cut:0}}]};renderDirty()");page.step(0);
  const cards="JSON.stringify(transcript.view.rows.filter(row=>row.kind==='card').map(row=>row.key))";
  assert.equal(page.evaluate(cards),'["chandoff"]','a running command is not a card');
  page.deliver({type:'reset',epoch:'handoff',more:false,items:[{seq:0,at:2,revision:0,kind:'bash',final:true,command:'pwd',excludeFromContext:false,result:{exit:0,cancelled:false,truncated:false,output:{text:'/work',cut:0}}}]});page.step(0);
  assert.equal(page.evaluate(cards),'[]','the reset rendering frame removes the completed live card');
  assert.equal(page.evaluate("element('items').querySelectorAll('*').filter(node=>node.classList.contains('cmdrun')).length"),1,'the same frame has the finished row');
});


test('live bash rows hide completed cards in FIFO order until state acknowledges them', async () => {
  const page = await revealPage();
  const cards = "JSON.stringify(transcript.view.rows.filter(row=>row.kind==='card').map(row=>row.key))";
  page.evaluate(`window.result={exit:0,cancelled:false,truncated:false,output:{text:'ok',cut:0}};
    state={...state,bash:['A','B'].map((id,i)=>({id,phase:'completed',command:'true',excludeFromContext:false,started:i,ended:i+1,result:window.result}))};renderDirty()`);
  page.step(0);
  assert.equal(page.evaluate(cards), '["cA","cB"]');
  const row = { seq: 0, at: 1, revision: 0, kind: 'bash', final: true, command: 'true', excludeFromContext: false, result: { exit: 0, cancelled: false, truncated: false, output: { text: 'ok', cut: 0 } } } as const;
  page.deliver({ type: 'item', item: row }); page.step(0);
  assert.equal(page.evaluate(cards), '["cB"]');
  page.deliver({ type: 'item', item: { ...row, revision: 1 } }); page.step(0);
  assert.equal(page.evaluate(cards), '["cB"]');
  page.evaluate("apply({...state,type:'state',bash:state.bash.slice(1)})"); page.step(0);
  assert.equal(page.evaluate(cards), '["cB"]');
});

test('bash catch-up does not consume a later completed card', async () => {
  const page = await revealPage();
  const cards = "JSON.stringify(transcript.view.rows.filter(row=>row.kind==='card').map(row=>row.key))";
  page.deliver({ type: 'reset', epoch: 'reconnect', items: [], more: false });
  page.evaluate(`connect();window.result={exit:0,cancelled:false,truncated:false,output:{text:'ok',cut:0}};
    apply({...state,type:'state',bash:[{id:'B',phase:'completed',command:'true',excludeFromContext:false,started:2,ended:3,result:window.result}]})`);
  page.step(0);
  const row = { seq: 0, at: 1, revision: 1, kind: 'bash', final: true, command: 'true', excludeFromContext: false, result: { exit: 0, cancelled: false, truncated: false, output: { text: 'ok', cut: 0 } } } as const;
  page.deliver({ type: 'item', item: row }, 1); page.step(0);
  assert.equal(page.evaluate(cards), '["cB"]');
  page.deliver({ type: 'resume', epoch: 'reconnect', after: -1 }, 1);
  page.deliver({ type: 'item', item: { ...row, seq: 1, at: 3 } }, 1); page.step(0);
  assert.equal(page.evaluate(cards), '[]');
});

test('a completed command lands and holds its row through the feed handoff', async () => {
  const page = await flowPage();
  page.evaluate("element('scroll').clientHeight=400");
  page.open(Array.from({ length: 10 }, (_, seq) => page.text(seq))); page.settle();
  page.evaluate(`callApi=async(_path,body)=>{window.sent=body;return {disposition:'handled',row:true,action:{type:'none'}}};
    state={...state,life:{type:'ready'}};editor.setText('! pwd')`);
  await page.evaluate('send(activeBinding())');
  page.evaluate(`window.card={sendId:window.sent.sendId,id:'done',phase:'completed',command:'pwd',excludeFromContext:false,started:1,ended:99,
    result:{exit:0,cancelled:false,truncated:false,output:{text:'/work',cut:0}}};apply({...state,type:'state',bash:[window.card]})`); page.settle();
  const key = () => page.evaluate("transcript.scroll.mode.anchor?.key");
  assert.equal(key(), page.evaluate("'s'+window.sent.sendId"));
  assert.equal(page.evaluate('transcript.scroll.room?.sendId'), page.evaluate('window.sent.sendId'));
  assert.equal(page.evaluate("transcript.view.rows.filter(row=>row.kind==='card').length"), 1);
  page.evaluate(`apply({type:'item',item:{kind:'bash',seq:10,at:99,revision:0,final:true,sendId:window.card.sendId,
    command:window.card.command,excludeFromContext:false,result:window.card.result}})`); page.settle();
  assert.equal(page.evaluate("transcript.view.rows.filter(row=>row.kind==='card').length"), 0, 'the appended row replaces the card before the next state');
  assert.equal(page.offset(10), 14);
  assert.equal(key(), page.evaluate("'s'+window.sent.sendId"));
});

test('a command from the Inbox composer uses a new topic, not a listed topic', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for (const record of records) apply(record); renderDirty();
    callApi=async(path,body)=>{if(path==='/prompt')window.sent=body;return {disposition:'handled',row:true,action:{type:'none'}}};
    bottomEditor.setText('!!pwd')`);
  assert.equal(evaluate('topics.shown().type'), 'all');
  await evaluate('send(activeBinding())');
  const topic = evaluate('window.sent.topic');
  assert.equal(typeof topic === 'string' && /^[0-9a-f]{8}$/.test(topic), true);
  assert.equal(evaluate('state.topics.some(row=>row.id===window.sent.topic)'), false);
  assert.equal(evaluate('window.sent.text'), '!!pwd');
});

test('a finished command opens at the tail of its output', async () => {
  const page = await revealPage();
  page.evaluate("put({seq:1,at:1,kind:'bash',final:true,revision:0,command:'done',excludeFromContext:false,result:{exit:0,output:{text:'finished',cut:0}}})"); page.step(0);
  assert.equal(page.evaluate("rowOf(1).querySelector('.cmdrun').classList.contains('ko-run-open')"), true);
});


test('a running step stays out of the chat, the ending slot stays, and the finished segment enters the chat', async () => {
  const fixture = await flowPage(), { evaluate } = fixture;
  fixture.open([{seq:0,at:0,kind:'assistant',final:true,stop:'stop',error:'',blocks:[{type:'text',text:'Reply'}]}]);
  evaluate("apply({...state,type:'state',turn:{since:1700000000000,from:1,topics:[]}});renderDirty()");
  const before = evaluate("element('scroll').scrollHeight");
  evaluate("put({seq:1,at:1,kind:'assistant',final:false,stop:'',error:'',blocks:[{type:'thinking',text:'Checking',started:1}]})");
  assert.equal(evaluate("element('scroll').scrollHeight"), before, 'a running step adds no row');
  assert.equal(evaluate("transcript.view.rows.some(row=>row.kind==='run')"), false);
  assert.equal(evaluate("JSON.stringify(harness.view({type:'topic',topic:fixtureTopic}).work.steps)"), '[{"kind":"block","seq":1,"index":0}]');
  assert.equal(evaluate("window.workShown.steps[0]?.name"), 'thinking');
  assert.equal(evaluate("transcript.view.rows.at(-1).kind"), 'ending');
  evaluate("put({seq:1,at:1,revision:1,kind:'assistant',final:false,stop:'',error:'',blocks:[{type:'thinking',text:'Checking',started:1,ended:2},{type:'text',text:'Found'}]})");
  assert.deepEqual(JSON.parse(String(evaluate("JSON.stringify(transcript.view.rows.map(row=>row.key))"))), ['t0.0', 'r1', 't1.1', 'end'], 'prose closes the segment: its steps enter the chat as one row');
  assert.equal(evaluate("JSON.stringify(harness.view({type:'topic',topic:fixtureTopic}).work.steps)"), '[]');
  assert.equal(evaluate("window.workShown?.steps.length ?? 0"), 0);
  evaluate("apply({...state,type:'state',turn:undefined});renderDirty()");
  assert.equal(evaluate("harness.view({type:'topic',topic:fixtureTopic}).work"), undefined);
  assert.equal(evaluate('workHost.hidden'), true);
});

test('every transcript fold holds the clicked header in following and reader windows', async () => {
  const tool = "{type:'tool',id:'read',name:'read',args:{text:'{}'},state:{type:'done',error:false,result:{text:'output',images:[]}}}";
  const step = (block: string) => `{kind:'block',key:'toggle',block:${block},item:{seq:0,at:0,final:true,blocks:[${block}]},index:0}`;
  const agent = (form: string) => `runMarks.get(run([{kind:'agent',key:'toggle',item:{kind:'agent',seq:0,at:0,final:true,direction:'in',from:{name:'worker'},inbound:{form:'${form}',relation:'child'},text:{text:'reply',cut:0}}}])).steps[0].child`;
  const cards = [
    `runMarks.get(run([${step("{type:'tool',id:'spawn',name:'spawn',args:{text:'{}'},state:{type:'done',error:false,result:{text:'',images:[]}},agent:{direction:'out',to:{name:'worker'},text:{text:'task',cut:0},call:{tool:'spawn',fork:false}}}")}])).steps[0].child`,
    agent('message'), agent('report'),
    `commandRun(transcript.ctx,{command:'echo ok',result:{output:{text:'ok',cut:0},exit:0}},'toggle').view`,
    `(()=>{const item={kind:'job',seq:0,at:0,final:true,job:{id:'job',name:'job',log:'/tmp/job'},event:{type:'stream',batch:{text:'echo ok',cut:0},omitted:0,cut:false}},view=run([{kind:'job',key:'toggle',item}]);return runMarks.get(view).steps[0].child})()`,
    `runMarks.get(run([${step(tool)}])).steps[0].child`,
    `run([${step(tool)}],false)`,
  ];
  for (const card of cards) for (const mode of ['following', 'reader', 'overscan', 'keyboard']) {
    const page = await flowPage();
    page.open(Array.from({ length: 30 }, (_, seq) => page.text(seq)));
    page.settle();
    if (mode === 'reader' || mode === 'overscan') { page.reader(mode === 'overscan' ? page.bottom() / 2 : page.bottom() - 30); page.step(0); }
    const seq = mode === 'overscan' ? page.seqs().find(seq => page.offset(seq) >= 100) : page.seqs().at(-1);
    assert.ok(seq !== undefined);
    page.evaluate(`transcript.ctx.folds.set('toggle',false);transcript.ctx.folds.set('run:toggle',false);globalThis.toggleCard=${card};globalThis.toggleRow=rowOf(${seq});toggleRow.append(toggleCard);globalThis.toggleHeader=toggleCard.children[0];toggleHeader.getBoundingClientRect=()=>({top:toggleRow.getBoundingClientRect().top+20});transcript.ctx.mark(toggleRow);transcript.schedule()`);
    const get = page.extra.get.bind(page.extra);
    page.extra.get = key => (get(key) ?? 0) + (key === seq && page.evaluate("toggleCard.classList.contains('ko-run-open')") ? 200 : 0);
    page.layout.flush();
    page.step(0); page.settle();
    const before = page.evaluate('toggleHeader.getBoundingClientRect().top');
    page.evaluate(mode === 'keyboard' ? "toggleHeader.onkeydown({key:'Enter',preventDefault(){}})" : 'toggleHeader.onclick({})');
    page.layout.flush(); page.step(0);
    assert.equal(page.evaluate('toggleHeader.getBoundingClientRect().top'), before, card + ' ' + mode + ' expand');
    assert.equal(page.evaluate('transcript.scroll.mode.kind'), 'reader');
    page.evaluate('toggleHeader.onclick({})');
    page.layout.flush(); page.step(0);
    assert.equal(page.evaluate('toggleHeader.getBoundingClientRect().top'), before, card + ' ' + mode + ' collapse');
    assert.equal(page.evaluate('transcript.scroll.mode.kind'), mode === 'following' || mode === 'keyboard' ? 'following' : 'reader');
  }
});

test('a folded fence expands at its clicked bar without following', async () => {
  for (const reader of [false, true]) {
    const page = await flowPage();
    page.open(Array.from({ length: 30 }, (_, seq) => page.text(seq)));
    page.settle();
    if (reader) page.reader(page.bottom() - 30);
    const seq = page.seqs().at(-1);
    assert.ok(seq !== undefined);
    page.evaluate(`globalThis.fence=node('pre');fence.textContent=Array(20).fill('line').join('\\n');rowOf(${seq}).append(fence);fence.after=bar=>{globalThis.fenceBar=bar;rowOf(${seq}).append(bar)};foldFence(transcript.ctx,fence,'toggle');fenceBar.getBoundingClientRect=()=>({top:rowOf(${seq}).getBoundingClientRect().top+20})`);
    const get = page.extra.get.bind(page.extra);
    page.extra.get = key => (get(key) ?? 0) + (key === seq && page.evaluate("transcript.ctx.fences.has('toggle')") ? 200 : 0);
    const before = page.evaluate('fenceBar.getBoundingClientRect().top');
    page.evaluate('fenceBar.onclick()');
    page.step(0);
    assert.equal(page.evaluate('fenceBar.getBoundingClientRect().top'), before);
    assert.equal(page.evaluate("fence.classList.contains('folded')"), false);
    assert.equal(page.evaluate("element('items').contains(fenceBar)"), false);
    assert.equal(page.evaluate('transcript.scroll.mode.kind'), 'reader');
  }
});

test('a visible reply that shrinks and regrows under a following pane keeps following', async () => {
  const page = await flowPage();
  page.evaluate("element('scroll').clientHeight=200");
  page.pad.value = 800;
  page.deliver(page.reveal(0, 'Intro.\n\none two three four five six'));
  page.step(1000); page.step(500);
  page.settle(60);
  page.reader(page.bottom());
  page.deliver(page.suffix(0, 1, ' seven eight'));
  page.settle(60);
  assert.equal(page.top(), page.bottom());
  page.deliver({ type: 'item', item: page.text(1) });
  page.settle(60);
  assert.equal(page.top(), page.bottom());
});

function climbs(pre: number, tops: number[]) {
  assert.deepEqual(tops.filter((value, index) => value < Math.max(pre, ...tops.slice(0, index))), []);
}

async function streamingPage() {
  const page = await flowPage();
  page.evaluate("element('scroll').clientHeight=200");
  page.pad.value = 600;
  page.evaluate("state={...state,turn:{since:1700000000000,from:0,topics:[]}}");
  page.deliver(page.reveal(0, 'Intro.\n\none two three four five six'));
  page.step(1000); page.step(500);
  page.settle(60);
  page.reader(page.bottom());
  return page;
}

test('a reveal that replaces its streaming tail never paints the following pane above where it was', async () => {
  const page = await streamingPage(), pre = page.top();
  page.deliver(page.suffix(0, 1, '\n\nsecond block\n\nthird'));
  const { tops } = page.trace(30);
  climbs(pre, tops);
  page.settle();
  assert.equal(page.top(), page.bottom());
});

test('an older page keeps the reader where they are now, also after they moved while it loaded', async () => {
  const page = await flowPage();
  page.open([10, 11, 12, 13, 14].map(page.text), true);
  const diagnostic = () => String(page.evaluate("JSON.stringify({kind:transcript.scroll.mode.kind,anchor:transcript.scroll.mode.anchor,top:element('scroll').scrollTop,max:element('scroll').scrollHeight-element('scroll').clientHeight,rows:[...transcript.mounted.keys()]})"));
  const states = [diagnostic()];
  page.reader(200);
  states.push(diagnostic());
  const release = page.gate([5, 6, 7, 8, 9].map(page.text));
  void page.evaluate('transcriptHistory.earlier()');
  page.reader(300);
  states.push(diagnostic());
  release();
  await page.settled();
  page.step(16);
  assert.equal(page.evaluate('shownTop(10)'), -300, [...states, diagnostic()].join('\n'));
  assert.equal(page.offset(13), 0);
});

test('a restored position survives the entry animation of an unfinished reply', async () => {
  const page = await flowPage();
  const image = { seq: 1, revision: 0, at: 1, kind: 'user', text: 'look', images: [{ id: 'i1', revision: 0, mimeType: 'image/png', bytes: 1, width: 10, height: 10 }], attachments: [] };
  const items = [page.reveal(0, 'Intro.\n\nwaiting tail').item, image, ...[2, 3, 4, 5, 6, 7, 8, 9].map(page.text)];
  page.go('r'); page.open(items);
  page.settle();
  page.reader(650);
  const anchor = page.offset(6);
  page.go('a'); page.open([page.text(10)]);
  page.go('r'); page.open(items);
  page.settle();
  assert.equal(page.offset(6), anchor);
});

test('scrolling coalesces location writes and retries a refused write', async () => {
  const page = await flowPage();
  page.evaluate(`apply({...state,type:'state',sessionId:'session',sessionFile:'/saved',view:{id:'r',type:'root',path:[]},life:{type:'ready'}})`);
  page.open(Array.from({ length: 20 }, (_, seq) => page.text(seq))); page.settle();
  let calls = 0;
  const replace = page.app.context.history.replaceState.bind(page.app.context.history);
  page.app.context.history.replaceState = (...args) => { calls++; replace(...args); };
  for (let i = 0; i < 180; i++) { page.reader(250 + i); page.settle(2); }
  assert.ok(calls < 20, `bounded writes: ${calls}`);
  page.step(500);
  assert.equal(new URL(page.app.context.location.href).searchParams.get('at'), page.evaluate('JSON.stringify(transcript.anchor())'));
  page.app.context.history.replaceState = () => { throw Error('SecurityError'); };
  page.reader(500); page.settle(2); page.step(500);
  assert.doesNotThrow(() => page.app.windowListeners.get('pagehide')?.());
  page.app.context.history.replaceState = replace;
  page.reader(550); page.settle(2); page.step(500);
  assert.equal(new URL(page.app.context.location.href).searchParams.get('at'), page.evaluate('JSON.stringify(transcript.anchor())'));
});

test('pagehide flushes the pending reader location', async () => {
  const page = await flowPage();
  page.evaluate(`apply({...state,type:'state',sessionId:'session',sessionFile:'/saved',view:{id:'r',type:'root',path:[]},life:{type:'ready'}})`);
  page.open(Array.from({ length: 10 }, (_, seq) => page.text(seq))); page.settle();
  page.reader(250); page.settle(2);
  page.app.windowListeners.get('pagehide')?.();
  assert.equal(new URL(page.app.context.location.href).searchParams.get('at'), page.evaluate('JSON.stringify(transcript.anchor())'));
});

for (const life of ['reloading', 'ready'] as const) test(`a page that leaves while koa is ${life} ${life === 'reloading' ? 'names the move to one next document' : 'names no move'}`, async () => {
  const left = await page({ scroll: { positions: [] }, topics: [] }, 'raw'), evaluate = left.repl();
  Object.assign(left.context, { rootRecords: idleTopicRecords() });
  evaluate(`for(const record of rootRecords)apply(record);apply({...rootRecords.findLast(record=>record.type==='state'),life:{type:'${life}'}})`);
  left.windowListeners.get('pagehide')?.();
  const again = life === 'reloading' ? true : undefined, stored = JSON.parse(String(evaluate('JSON.stringify(history.state)')));
  assert.equal(stored.scroll.again, again);
  const next = await page(stored, 'raw'), run = next.repl();
  assert.deepEqual([run('transcript.scroll.again'), run('history.state.scroll.again')], [again, undefined]);
  next.windowListeners.get('pagehide')?.();
  assert.equal(run('history.state.scroll.again'), undefined, 'a plain load after it has no move');
});

test('pagehide saves the measured reader offset rather than its fractional target', async () => {
  const page = await flowPage();
  page.go('r'); page.open(Array.from({ length: 10 }, (_, seq) => page.text(seq))); page.settle();
  page.reader(250); page.settle(3);
  const measured = page.evaluate('transcript.anchor().offset');
  page.evaluate('transcript.scroll.mode.anchor.offset+=.774216');
  page.app.windowListeners.get('pagehide')?.();
  assert.equal(page.evaluate("history.state.scroll.positions.find(saved=>saved.scope.view===state.view.id).anchor.offset"), measured);
});

test('a reload restores reader memory when reset arrives before state and accepts later scrolling', async () => {
  const page = await flowPage();
  const items = Array.from({ length: 10 }, (_, seq) => page.text(seq));
  page.go('r'); page.open(items); page.settle();
  page.reader(250); page.settle(3);
  const anchor = page.offset(2);
  page.evaluate("transcript.scope({view:'',sessionId:undefined,type:'view'});state={...state,sessionId:undefined,view:{id:'',path:[]}};");
  page.open(items);
  page.go('r'); page.settle();
  assert.equal(page.evaluate('transcript.scroll.mode.kind'), 'reader');
  assert.equal(page.offset(2), anchor);
  page.reader(350); page.settle(3);
  assert.equal(page.evaluate('transcript.scroll.mode.anchor.key===transcript.view.rows[rowAt(transcript.layout,350-transcript.last.origin)].key'), true, 'the anchor follows the later scrolling');
  page.reader(page.bottom()); page.settle();
  assert.equal(page.evaluate('transcript.scroll.mode.kind'), 'following');
});

test('a reload restores an unloaded reader anchor after reset arrives before state', async () => {
  const page = await flowPage();
  page.go('r'); page.open(Array.from({ length: 10 }, (_, seq) => page.text(seq))); page.settle();
  page.reader(250); page.settle(3);
  const anchor = page.offset(2);
  page.evaluate("transcript.scope({view:'',sessionId:undefined,type:'view'});state={...state,sessionId:undefined,view:{id:'',path:[]}};");
  const requests: { sessionId?: string }[] = [], held: ((value: unknown) => void)[] = [];
  Object.assign(page.app.context, { rpc: (_path: string, init?: { body?: string }) => { requests.push(JSON.parse(init?.body ?? '{}')); return new Promise(resolve => held.push(resolve)); } });
  page.open([page.text(20)], true);
  page.go('r'); page.settle(3);
  assert.ok(requests.length > 0);
  assert.ok(requests.every(request => request.sessionId === 's'), JSON.stringify(requests));
  assert.equal(page.evaluate('transcript.scroll.mode.kind'), 'landing');
  assert.equal(page.evaluate("element('transcript').style.visibility"), 'hidden');
  for (const release of held) release({ epoch: 'a', from: 2, more: false, items: Array.from({ length: 18 }, (_, seq) => page.text(seq + 2)) });
  await page.settled(); page.settle(); await page.settled(); page.settle();
  assert.equal(page.evaluate('transcript.scroll.mode.kind'), 'reader');
  assert.equal(page.offset(2), anchor);
  assert.equal(page.evaluate("element('transcript').style.visibility"), '');
});

test('a reset replaces an in-flight anchor load without accepting its late result', async () => {
  const page = await flowPage();
  page.go('r'); page.open(Array.from({ length: 20 }, (_, seq) => page.text(seq))); page.settle();
  page.reader(550); page.settle(3);
  page.go('a'); page.open([page.text(30)]);
  const held: ((value: unknown) => void)[] = [];
  Object.assign(page.app.context, { rpc: () => new Promise(resolve => held.push(resolve)) });
  page.go('r'); page.open([page.text(20)], true); page.settle(3);
  assert.equal(held.length, 1);
  page.open([page.text(20)], true); page.settle(3);
  assert.equal(held.length, 2, 'the new snapshot starts its own anchor load');
  held[0]?.({ epoch: 'old', from: 0, more: false, items: [] });
  await page.settled(); page.settle(3);
  assert.equal(page.evaluate('!!switching'), true, 'the old load must not commit the switch');
  held[1]?.({ epoch: 'a', from: 5, more: false, items: Array.from({ length: 16 }, (_, seq) => page.text(seq + 5)) });
  await page.settled(); page.settle(); await page.settled(); page.settle();
  assert.equal(page.evaluate('transcript.scroll.mode.kind'), 'reader', String(page.evaluate('JSON.stringify({scroll:transcript.scroll,pending:transcriptHistory.pending})')));
  assert.equal(page.evaluate('switching === undefined'), true, String(page.evaluate('JSON.stringify({switching,pending:transcriptHistory.pending})')));
});

test('the retained root restores the same measured rows and reader position without fetching', async () => {
  const page = await flowPage();
  const root = `apply({...state,type:'state',sessionId:'s',topics:[],merged:[],view:{id:'r',type:'root',path:[{id:'r',name:'ko',type:'agent'}]},life:{type:'ready'}})`;
  page.evaluate(root);
  page.open(Array.from({ length: 20 }, (_, seq) => page.text(seq + 10)), true); page.settle();
  const older = page.gate(Array.from({ length: 10 }, (_, seq) => page.text(seq)));
  page.evaluate('void transcriptHistory.earlier()'); older(); await page.settled(); page.settle();
  assert.equal(page.evaluate('transcriptHistory.covered'), 0);
  page.reader(page.bottom() - 150); page.settle(3);
  const top = page.top();
  page.evaluate(`window.held=rowsOf(28)[0];window.measure=transcript.heights.get(window.held.dataset.key);window.item=harness.store.items.get(28)`);
  page.evaluate(`connect();viewTo('a');const root=widgetRoot;childStream.source.take({...state,type:'state',sessionId:'child',view:{id:'a',type:'subagent',path:[...root.view.path,{id:'a',name:'child',type:'agent'}]}});childStream.source.take({type:'reset',epoch:'child',items:[],more:false})`);page.settle(3);
  let requests = 0;
  page.app.context.rpc = async () => { requests++; return rpcFailure({}); };
  page.deliver({ type: 'item', item: { ...page.text(0), revision: 1 } }, 0);
  page.evaluate('returnToRoot()'); page.settle(8);
  assert.equal(page.evaluate('state.view.type'), 'root');
  assert.equal(page.evaluate('rowsOf(28)[0]===window.held && transcript.heights.get(window.held.dataset.key)===window.measure && harness.store.items.get(28)===window.item'), true);
  assert.equal(page.evaluate('harness.store.items.get(0).revision'), 1);
  assert.equal(page.evaluate('transcriptHistory.covered'), 0);
  assert.equal(page.top(), top);
  assert.equal(requests, 0);
});

test('an archive in a hidden root preserves Inbox coverage', async () => {
  const page = await flowPage();
  Object.assign(page.app.context, { records: idleTopicRecords() });
  page.evaluate(`for (const record of records) apply(record); renderDirty()`);
  const beta = () => page.evaluate(`JSON.stringify(transcript.root.model.threads.get(B)?.rows)`);
  const before = beta();
  assert.ok(typeof before === 'string' && JSON.parse(before).length > 0);
  page.go('a'); page.open([page.text(30)]); page.settle(3);
  page.evaluate(`receive(rootStream,{...records[0],topics:records[0].topics.map(topic=>topic.id===A?{...topic,archived:true}:topic)})`);
  assert.equal(page.evaluate('widgetRoot.topics.find(topic=>topic.id===A)?.archived'), true);
  assert.equal(beta(), before);
});

test('a reset that is shorter than the pane keeps a restoring view from following while its older pages load', async () => {
  const page = await flowPage();
  page.go('r'); page.open([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(page.text));
  page.settle();
  page.reader(page.bottom() - 100);
  page.settle(3);
  const held = Number(page.evaluate('transcript.scroll.mode.anchor.seq')), anchor = page.offset(held);
  assert.ok(held >= 5);
  page.go('a'); page.open([page.text(10)]);
  const release = page.gate([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19].map(page.text));
  page.go('r'); page.open([page.text(20)], true);
  page.step(16);
  page.extra.set(21, 800);
  page.deliver({ type: 'item', item: page.text(21) });
  page.settle();
  assert.equal(page.evaluate('!!switching'), true, 'the restoring view waits for its anchor before it shows');
  release();
  await page.settled();
  page.settle();
  await page.settled();
  page.settle();
  assert.equal(page.offset(held), anchor);
});

test('a patch that changes nothing visible does not scroll a reader who is near the bottom', async () => {
  const page = await flowPage();
  page.extra.set(0, 900);
  page.deliver(page.reveal(0, 'Intro.\n\nwaiting tail'));
  page.settle();
  page.reader(page.bottom() - 30);
  const before = page.top();
  page.deliver(page.suffix(0, 1, ' x'));
  page.settle(2);
  assert.equal(page.top(), before);
});



const views = `const root={id:'r',name:'ko'},a={id:'a',name:'reviewer'},b={id:'b',name:'checker'};
  element('transcript').getBoundingClientRect=()=>({left:130,width:720});
  const calls=[];callApi=async(path,body)=>{calls.push([path,body]);return {};};
  const show=(...path)=>{const head={...state,type:'state',sessionId:path.at(-1).id,...(path.length===1?{topics:[],merged:[]}:{}),view:{id:path.at(-1).id,path,type:path.length===1?'root':'subagent'},life:{type:'ready'}};
    if(path.length===1){if(childStream)returnToRoot();else receive(rootStream,head)}else openView(head);
    viewRecord({type:'reset',epoch:'view',items:[],more:false});for(let frame=0;frame<4;frame++)tick();};
  const bar=element('path'),texts=()=>window.pathShown.crumbs.map(crumb=>crumb.label),placeholder=()=>element('prompt').children[0].placeholder;`;

test('the view bar names the path, subscribes to an ancestor and returns to root locally', async () => {
  const app = await page();
  const result = JSON.parse(await app.run(`(async()=>{${views}
    show(root);
    const rootView=[bar.hidden,document.body.classList.contains('viewing'),placeholder()];
    show(root,a);
    const child=[bar.hidden,document.body.classList.contains('viewing'),texts(),placeholder()];
    state.turn={since:0,from:0};refreshComposer();const steer=placeholder();
    show(root,a,b);
    const grandchild=texts();
    window.pathShown.onBack();const target=childStream.view;
    window.pathShown.crumbs[0].onClick();
    const sent=calls.splice(0);
    return JSON.stringify({rootView,child,steer,grandchild,sent,target,after:[bar.hidden,document.body.classList.contains('viewing')]});
  })()`));
  assert.deepEqual(result.rootView, [true, false, 'Message koa…']);
  assert.deepEqual(result.child, [false, true, ['@ko', '@reviewer'], 'Message @reviewer…']);
  assert.equal(result.steer, 'Steer @reviewer…');
  assert.deepEqual(result.grandchild, ['@ko', '@reviewer', '@checker']);
  assert.deepEqual(result.sent, []);
  assert.equal(result.target, 'a');
  assert.deepEqual(result.after, [true, false]);
});

test('a view change keeps each view its own draft and closes what belongs to the old one', async () => {
  const app = await page();
  const result = JSON.parse(await app.run(`(async()=>{${views}
    const file={id:'f',name:'note',path:'/tmp/note',size:1,kind:'file'};
    show(root);
    editor.setText('root draft');draft.restore([file]);transcript.input({type:'input',direction:'up'});frame();
    element('picker').hidden=false;window.dockShown.alert='old error';
    show(root,a);
    const child=[editor.text(),draft.count,element('picker').hidden,window.dockShown.alert,transcript.scroll.mode.kind==='following'];
    editor.setText('child draft');
    show(root,a);
    const same=editor.text();
    show(root);
    return JSON.stringify({child,same,back:[editor.text(),draft.count],again:(show(root,a),[editor.text(),draft.count])});
  })()`));
  assert.deepEqual(result.child, ['', 0, true, '', true]);
  assert.equal(result.same, 'child draft');
  assert.deepEqual(result.back, ['root draft', 1]);
  assert.deepEqual(result.again, ['child draft', 0]);
});


test('a following pane is at the bottom after every frame of a new reply, with no frame above where it was', async () => {
  const page = await streamingPage(), pre = page.top();
  page.deliver({ type: 'item', item: page.reveal(1, 'Next.\n\nwaiting tail words').item });
  const { tops, gaps } = page.trace(30);
  climbs(pre, tops);
  assert.deepEqual(gaps.filter(gap => gap !== 0), []);
});

test('a card that grows moves the following pane to the new bottom in the same frame', async () => {
  const page = await streamingPage();
  const image = { seq: 1, revision: 0, at: 1, kind: 'user', text: 'look', images: [{ id: 'i1', revision: 0, mimeType: 'image/png', bytes: 1, width: 10, height: 10 }], attachments: [] };
  page.deliver({ type: 'item', item: image });
  page.settle();
  page.pad.value += 60;
  page.evaluate("transcript.ctx.mark(rowOf(1));transcript.schedule()");
  page.step(16);
  assert.equal(page.bottom() - page.top(), 0);
});

test('a turn ending removes its dots in one frame but retains the ending row and follower position', async () => {
  const page = await streamingPage();
  page.step(1600);
  page.settle(30);
  page.deliver(page.suffix(0, 1, '', true));
  page.step(16);
  const settled = page.top(), slot = page.evaluate("element('tail-slot')");
  page.evaluate("apply({...state,type:'state',turn:undefined})");
  page.step(16);
  assert.equal(page.evaluate("!!element('tail-slot').lastChild?.className.includes('working')"), false);
  assert.equal(page.evaluate("element('tail-slot')"), slot);
  assert.equal(page.evaluate("element('tail-slot').hidden"), false);
  assert.deepEqual([page.top(), page.top() - page.bottom()], [settled, 0]);
});

test('a reveal moves a following pane to the bottom in its first frame and never pulls a reader who scrolled up', async () => {
  const fixture = await revealPage();
  fixture.evaluate("Object.assign(element('scroll'),{scrollHeight:1000,clientHeight:200,scrollTop:0})");
  fixture.put('Intro.\n\nwaiting tail');
  fixture.step(16);
  assert.equal(fixture.evaluate("element('scroll').scrollTop"), 800);
  fixture.evaluate("transcript.input({type:'input',direction:'up'});element('scroll').scrollTop=100;element('scroll').onscroll()");
  fixture.patch(1, '\n\nsecond block\n\nthird');
  fixture.step(16); fixture.step(16);
  assert.equal(fixture.evaluate("element('scroll').scrollTop"), 100);
  assert.equal(fixture.evaluate("transcript.scroll.mode.kind"), 'reader');
});





test('scroll inputs translate keys, wheel and touch without reading scroll mode in the adapter', async () => {
  const page = await flowPage();
  for (let seq = 0; seq < 4; seq++) { page.extra.set(seq, 150); page.deliver({ type: 'item', item: page.text(seq) }); }
  page.settle();
  page.evaluate("globalThis.inputs=[];{const original=transcript.input;transcript.input=event=>{if(event?.type==='input')globalThis.inputs.push(event.direction);return original(event)}}");
  const key = (key: string, shiftKey = false) => page.app.listeners.get('keydown')?.({ key, shiftKey, target: page.doc.body, preventDefault() {} });
  page.wheel(-30);
  page.evaluate("document.body.focus();element('scroll').scrollTop=100;element('scroll').onscroll()");
  key('ArrowUp');
  page.evaluate("document.body.focus()"); key('ArrowDown');
  page.evaluate("element('scroll').scrollTop=200;element('scroll').onscroll();frame()");
  assert.equal(page.evaluate('transcript.scroll.mode.anchor.key===transcript.view.rows[rowAt(transcript.layout,200-transcript.last.origin)].key'), true);
  assert.equal(page.evaluate('globalThis.inputs.join()'), 'up', 'Body arrows do not send scroll input');
  page.wheel(-30); page.wheel(30);
  page.evaluate("element('scroll').handlers.get('touchstart')({touches:[{clientY:100}]});element('scroll').handlers.get('touchmove')({touches:[{clientY:120}]});element('scroll').handlers.get('touchmove')({touches:[{clientY:90}]})");
  assert.equal(page.evaluate('globalThis.inputs.join()'), 'up,up,down,up,down');
});

test('paging uses the visible height less two lines and follows only at a chat end', async () => {
  const chat = await flowPage();
  chat.evaluate("element('scroll').clientHeight=400");
  chat.go('r');
  const rows = Array.from({ length: 14 }, (_, seq) => { chat.extra.set(seq, 140); return chat.text(seq); });
  chat.open(rows); chat.settle();
  chat.reader(300); chat.evaluate("transcript.page('down')"); chat.settle();
  assert.equal(chat.top(), 550);
  assert.equal(chat.evaluate('transcript.scroll.mode.kind'), 'reader');
  chat.reader(chat.bottom() - 200); chat.evaluate("transcript.page('down')"); chat.settle();
  assert.equal(chat.top(), chat.bottom());
  assert.equal(chat.evaluate('transcript.scroll.mode.kind'), 'following');
  const app = await page(undefined, 'raw'), inbox = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  inbox("for (const record of records) apply(record);showTopic('all');renderDirty();element('scroll').scrollTop=transcript.last.max;renderDirty()");
  const end = inbox("element('scroll').scrollTop");
  inbox("transcript.page('down');renderDirty()");
  assert.equal(inbox("element('scroll').scrollTop"), end);
  assert.equal(inbox('transcript.scroll.mode.kind'), 'reader');
});

test('a reader sub-pixel scroll through the page is never written back', async () => {
  const page = await flowPage();
  page.open([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(page.text));
  page.settle();
  page.reader(300);
  const tops: number[] = [];
  let writes = 0;
  for (const top of [300.4, 300.8, 301.2, 301.6, 302]) {
    page.evaluate(`element('scroll').scrollTop=${top}`);
    page.hooks.wrote = () => { writes++; };
    page.evaluate("element('scroll').onscroll()");
    page.step(16);
    page.hooks.wrote = undefined;
    tops.push(page.top());
  }
  assert.deepEqual([writes, tops], [0, [300.4, 300.8, 301.2, 301.6, 302]]);
});

test('wheel up without scroll range keeps following', async () => {
  const page = await flowPage();
  page.evaluate("element('scroll').clientHeight=300");
  page.open([page.text(0)]);
  page.settle();
  assert.equal(page.bottom(), 0);
  page.wheel(-1);
  page.deliver({ type: 'item', item: page.text(1) });
  page.settle();
  assert.deepEqual([page.evaluate('transcript.scroll.mode.kind')], ['following']);
});

test('a slow wheel up from the bottom leaves following and never snaps back', async () => {
  const page = await flowPage();
  page.open([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(page.text));
  page.settle();
  const bottom = page.bottom(), tops: number[] = [];
  for (const step of [1, 2, 3, 4, 5]) {
    page.wheel(-0.5);
    page.evaluate(`element('scroll').scrollTop=${bottom - step * 0.4};element('scroll').onscroll()`);
    page.step(16);
    tops.push(page.top());
  }
  assert.deepEqual([page.evaluate('transcript.scroll.mode.kind'), tops], ['reader', [1, 2, 3, 4, 5].map(step => bottom - step * 0.4)]);
});

test('the pane focus override includes visibility for an off-screen webview', async () => {
  const page = await flowPage();
  page.pad.value = 900;
  page.deliver({ type: 'item', item: page.text(0) });
  page.settle();
  page.evaluate("window.koaFocused=true;document.hidden=true;document.visibilityState='hidden'");
  page.deliver({ type: 'item', item: page.text(1) });
  page.settle(5);
  assert.deepEqual([page.evaluate('transcript.scroll.mode.kind'), page.top() - page.bottom()], ['following', 0]);
});

for (const length of [1, 20]) test(`an idle submit lands at the lead in a chat of ${length} rows`, async () => {
  const page = await flowPage();
  page.evaluate("element('scroll').clientHeight=400");
  page.open(Array.from({ length }, (_, seq) => page.text(seq))); page.settle();
  if (length > 1) page.reader(0);
  page.evaluate("callApi=async(_path,body)=>{window.sent=body;return {disposition:'started'}};editor.setText('mine');state={...state,life:{type:'ready'}}");
  await page.evaluate('send(activeBinding())'); page.step(0);
  assert.equal(page.evaluate("transcript.scroll.mode.anchor?.key"), page.evaluate("'s'+window.sent.sendId"));
  assert.equal(page.evaluate("transcript.rowEl('s'+window.sent.sendId)?.getBoundingClientRect().top"), 14);
  page.deliver({ type: 'item', item: { ...page.own(length), sendId: page.evaluate('window.sent.sendId') } }); page.settle();
  assert.equal(page.offset(length), 14);
  assert.equal(page.evaluate('transcript.scroll.mode.kind'), 'reader');
  const room = () => Number(page.evaluate("parseFloat(element('room').style.height)"));
  const before = page.top(), empty = room();
  assert.ok(empty > 0);
  page.deliver({ type: 'item', item: page.text(length + 1) }); page.settle();
  assert.equal(page.top(), before);
  assert.ok(room() < empty);
  for (let seq = length + 2; seq <= length + 6; seq++) page.deliver({ type: 'item', item: page.text(seq) });
  page.settle();
  assert.deepEqual([page.top(), room()], [before, 0]);
  assert.ok(page.bottom() > before);
});

test('identical idle sends land the latest local send and answers keep its anchor', async () => {
  const page = await flowPage();
  page.open(Array.from({ length: 10 }, (_, seq) => page.text(seq))); page.settle();
  page.evaluate("window.ids=[];callApi=async(_path,body)=>{window.ids.push(body.sendId);return {disposition:'started'}};state={...state,life:{type:'ready'}}");
  for (let i = 0; i < 2; i++) { page.evaluate("editor.setText('mine')"); await page.evaluate('send(activeBinding())'); }
  page.deliver({ type: 'item', item: { ...page.own(10), sendId: page.evaluate('window.ids[0]') } }); page.settle();
  assert.equal(page.evaluate('transcript.scroll.mode.anchor?.key'), page.evaluate("'s'+window.ids[1]"));
  page.deliver({ type: 'item', item: { ...page.own(11), sendId: page.evaluate('window.ids[1]') } }); page.settle();
  assert.equal(page.offset(11), 14);
});

test('each working send lands its own grey row, and delivery keeps the second anchor', async () => {
  const page = await flowPage();
  page.evaluate("element('scroll').clientHeight=400");
  page.open(Array.from({ length: 10 }, (_, seq) => page.text(seq))); page.settle();
  page.evaluate("callApi=async(_path,body)=>{window.sent=body;return {disposition:'queued'}};state={...state,life:{type:'ready'},turn:{since:1,from:9,topics:[]}}");
  const lead = () => page.evaluate("transcript.mounted.get('s'+window.sent.sendId).view.el.getBoundingClientRect().top");
  page.evaluate("editor.setText('first')"); await page.evaluate('send(activeBinding())'); page.settle();
  assert.equal(lead(), 14);
  page.deliver({ type: 'item', item: page.text(10) }); page.settle();
  const first = page.top();
  page.evaluate("editor.setText('second')"); await page.evaluate('send(activeBinding())'); page.settle();
  assert.equal(lead(), 14);
  assert.ok(page.top() > first);
  page.evaluate("apply({type:'item',item:{seq:11,revision:0,at:1,final:true,kind:'user',text:'second',sendId:window.sent.sendId,topic:window.sent.topic,images:[],attachments:[]}})");
  page.settle();
  assert.equal(lead(), 14);
});









test('a reload restores its selection with no request', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`window.calls=[];callApi=async(path,body)=>{window.calls.push([path,body]);return {}};const initial=records.find(record=>record.type==='state');stateRecord(initial);stateRecord(initial);renderDirty()`);
  assert.deepEqual(JSON.parse(String(evaluate('JSON.stringify(window.calls)'))), []);
  assert.notEqual(evaluate("element('transcript').style.visibility"), 'hidden');
  assert.equal(evaluate('activeTopic()'), A);
});

test('chat rows mount while font readiness is held', async () => {
  const app = await page(undefined, 'raw', false), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate('for(const record of records)apply(record);renderDirty()');
  assert.ok(evaluate('rows().some(row=>row.dataset.seq!==undefined)'));
});

test('a topic merge in the first ready state restores the canonical topic', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`const root=records[0];stateRecord({...root,topics:root.topics.filter(row=>row.id!=='aaaaaaaa'),merged:[['aaaaaaaa','bbbbbbbb']]});renderDirty()`);
  assert.notEqual(evaluate("element('transcript').style.visibility"), 'hidden');
  assert.equal(evaluate('activeTopic()'), B);
});

test('a query restores its topic and anchor at the first ready state', async () => {
  const app = await page(null, 'raw'), anchor = { key: 'u100', seq: 100, offset: -23 };
  app.context.location.search = new URLSearchParams({ session: '/saved', topic: B, at: JSON.stringify(anchor) }).toString();
  const evaluate = app.repl(); Object.assign(app.context, { records: idleTopicRecords(), restoredAnchor: anchor });
  evaluate(`window.calls=[];callApi=async(path)=>{window.calls.push(path);return {}};const initial=records.find(record=>record.type==='state');stateRecord({...initial,sessionFile:'/saved'})`);
  assert.equal(evaluate('JSON.stringify(window.calls)'), '[]');
  assert.deepEqual(app.feeds.map(feed => feed.view), []);
  assert.notEqual(evaluate("element('transcript').style.visibility"), 'hidden');
  assert.equal(evaluate('activeTopic()'), B);
  assert.equal(evaluate("JSON.stringify(transcript.memory().positions.find(saved=>saved.scope.type==='root'&&saved.scope.selection.type==='topic'&&saved.scope.selection.topic==='bbbbbbbb')?.anchor)"), JSON.stringify(anchor));
});

test('a failed seen report retries on the next frame', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  evaluate(`window.attempts=0;callApi=async()=>{if(++window.attempts===1)throw Error('offline');return {}};
    window.current=rootLedger('root','r');widgetRoot={...state,topics:[],merged:[],sessionId:window.current.sessionId,life:{type:'ready'}};window.current.pending.set('aaaaaaaa',{at:10,state:'send'});Object.defineProperty(transcript,'root',{get:()=>({ledger:window.current})});afterFrame()`);
  await new Promise<void>(resolve => setImmediate(resolve));
  evaluate('afterFrame()');
  assert.equal(evaluate('window.attempts'), 2);
});

test('seen reports serialize one request and coalesce the newest time', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  evaluate(`window.calls=[];let release;const gate=new Promise(resolve=>{release=resolve});window.release=release;
    callApi=async(path,body)=>{window.calls.push([path,body]);if(window.calls.length===1)await gate;return {}};
    window.current=rootLedger('root','r');widgetRoot={...state,topics:[],merged:[],sessionId:window.current.sessionId,life:{type:'ready'}};Object.defineProperty(transcript,'root',{get:()=>({ledger:window.current})});
    for(const at of [1,2,3]){window.current.pending.set('aaaaaaaa',{at,state:'send'});afterFrame()}`);
  assert.equal(evaluate('window.calls.length'), 1);
  evaluate('window.release()'); await new Promise<void>(resolve => setImmediate(resolve));
  evaluate('afterFrame()');
  assert.deepEqual(JSON.parse(String(evaluate('JSON.stringify(window.calls.map(call=>call[1].topics[0].at))'))), [1, 3]);
});

test('a topic click sends no request and shows the topic at once', async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  evaluate(`window.calls=[];callApi=async(path,body)=>{window.calls.push([path,body]);return {}};
    state={...state,sessionId:'r',life:{type:'ready'},topics:[{id:'aaaaaaaa',colour:0,archived:false,at:0},{id:'bbbbbbbb',colour:1,archived:false,at:1}],merged:[],view:{...state.view,type:'root'}};
    stateRecord(state);showTopic('aaaaaaaa');showTopic('bbbbbbbb');`);
  assert.deepEqual(JSON.parse(String(evaluate('JSON.stringify(window.calls)'))), []);
  assert.equal(evaluate('topics.shown().topic'), 'bbbbbbbb');
});

test('a name link opens the view of its agent, and a pane link still focuses the pane', async () => {
  const app = await page();
  const link = app.run(`(()=>{${views}
    state={...state,sessionId:'r',agents:[{name:'worker',target:{type:'view',id:'v1'}},{name:'peer',target:{type:'pane',pane:'p3'}}]};
    const card=ref=>agentStep({direction:'out',to:ref,text:{text:'Hello',cut:0},call:{tool:'message',mode:'message'}},0,ref.name,new Map()).children[0].children[1].children[0].children[1];
    window.calls=calls;
    return {view:card({name:'worker',session:'v1'}),twin:card({name:'worker',session:'other'}),pane:card({name:'peer'})};
  })()`);
  const focused: string[] = [];
  app.context.window.ko = { focus: (pane: string) => { focused.push(pane); } };
  for (const target of [link.view, link.pane]) app.listeners.get('click')?.({ target, preventDefault() {} });
  assert.deepEqual(JSON.parse(app.run('JSON.stringify(window.calls)')), []);
  assert.equal(app.feeds[0].view, 'v1');
  assert.deepEqual(focused, ['p3']);
  assert.equal(link.twin.className, 'ko-mention');
  assert.equal(link.twin.getAttribute('data-view'), 'v1');
});

test('reads of a view carry the session that they were made for', async () => {
  const app = await page();
  const requests: unknown[] = [];
  app.context.rpc = async (path?: string, options?: { body?: string }) => { requests.push([path, JSON.parse(options?.body ?? '{}')]); return { models: [] }; };
  await app.run("state={...state,life:{type:'ready'},sessionId:'s9'};picker('model')");
  assert.deepEqual(requests, [['/models', { sessionId: 's9' }]]);
});

async function jobPage() {
  const page = await latestPage(), requests: { path: string; body: string }[] = [], create = page.app.context.document.createElement;
  page.app.context.document.createElement = (tag: string) => {
    const node = create(tag), own = node.getBoundingClientRect.bind(node);
    return Object.assign(node, { getBoundingClientRect: () => {
      const rect = own(), top = Number(Reflect.get(rect, 'top'));
      return Reflect.get(Reflect.get(node, 'dataset') ?? {}, 'byte') === undefined ? rect : { ...rect, bottom: top + 100 };
    } });
  };
  page.evaluate("element('scroll').getBoundingClientRect=()=>({top:0})");
  const held: ((chunk: object) => void)[] = [], failed: (() => void)[] = [];
  Object.assign(page.app.context, { rpc: (path: string, init: { body: string }) => {
    requests.push({ path, body: init.body });
    if (path === '/jobEarlier') return new Promise(resolve => { held.push(chunk => resolve(chunk)); failed.push(() => resolve(rpcFailure({ error: 'gone' }))); });
    return Promise.resolve({});
  } });
  const b64 = (text: string) => Buffer.from(text).toString('base64');
  const job = (id: string, state: object = { type: 'running' }) => ({ name: 'build', command: 'make', service: false, startedAt: 1700000000000, place: { type: 'mac' }, log: '/tmp/koa/' + id + '.log', state });
  const open = (id: string, state?: object, extra = '') => page.evaluate(`openView({...state,type:'state',sessionId:'s',life:{type:'ready'},view:{id:'${id}',type:'job',record:'z/j/${id}',path:[{id:'r',name:'ko',type:'agent'},{id:'${id}',name:'build',type:'job'}],job:${JSON.stringify(job(id, state))}}});${extra}`);
  const reset = (id: string, text: string, start = 0) => page.evaluate(`viewRecord({type:'job-reset',view:'${id}',epoch:'e${id}',start:${start},end:${start + Buffer.byteLength(text)},data:'${b64(text)}'})`);
  const append = (id: string, start: number, text: string) => page.evaluate(`viewRecord({type:'job-append',view:'${id}',epoch:'e${id}',start:${start},data:'${b64(text)}'})`);
  const lines = () => page.evaluate("element('jobv').children[2].children.map(row => row.children.map(span => span.textContent).join(''))");
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  return { ...page, requests, held, failed, job, open, reset, append, lines, flush, b64 };
}

test('a job snapshot commits its prepared presentation', async () => {
  const f = await jobPage();
  f.evaluate("apply({...state,type:'state',sessionId:'s',life:{type:'ready'},view:{id:'root',path:[],type:'root'}})");
  f.open('j1'); f.reset('j1', 'ready\n');
  for (let frame = 0; frame < 12; frame++) f.step(16);
  assert.equal(f.evaluate('switching === undefined'), true, 'the job presentation commits');
});

test('file input during a view switch starts no upload and changes no draft', async () => {
  const app = await page(), evaluate = app.repl(), uploads: string[] = [];
  evaluate("state={...state,life:{type:'ready'},sessionId:'s',view:{id:'root',path:[],type:'root'}};editor.setText('committed');receive(rootStream,{...state,type:'state',sessionId:'next'})");
  app.upload.add = async file => { uploads.push(file.name); throw Error('Unexpected upload'); };
  for (const type of ['drop', 'paste']) {
    let stopped = false;
    const transfer = { files: [new File(['x'], 'a.txt')], items: [] };
    const event = { dataTransfer: transfer, clipboardData: transfer, composedPath: () => [], preventDefault() {}, stopImmediatePropagation() { stopped = true; } };
    app.captures.get(type)?.(event);
    if (!stopped) app.listeners.get(type)?.(event);
    assert.equal(stopped, true, type + ' is blocked');
  }
  assert.deepEqual(uploads, []);
  assert.equal(evaluate("JSON.stringify([editor.text(),draft.count])"), JSON.stringify(['committed', 0]));
});

test('a job view renders the log and reads above the end without a Latest chip', async () => {
  const f = await jobPage();
  f.open('j1');
  const first = 'one\n\x1b[31mtwo\x1b[0m\n', size = Buffer.byteLength(first);
  f.reset('j1', first);
  assert.deepEqual(f.lines(), ['one', 'two']);
  assert.equal(f.evaluate("document.body.classList.contains('jobmode')"), true);
  assert.equal(f.evaluate('[activeCursor()?.epoch, activeCursor()?.after].join()'), 'ej1,' + size);
  f.scroll(0);
  f.append('j1', size, 'three\n');
  assert.deepEqual(f.lines(), ['one', 'two', 'three']);
  assert.equal(f.evaluate('activeCursor()?.after'), size + 6);
  assert.equal(f.evaluate('latestShown?.unread'), 0);
  assert.equal(f.evaluate('window.dockShown.chips'), undefined);
  f.append('j1', size + 20, 'gap\n');
  assert.deepEqual(f.lines(), ['one', 'two', 'three'], 'a gap in the byte range is not painted');
});

test('the shown job foot includes byte counts immediately after reset and append', async () => {
  const f = await jobPage();
  f.open('j1');
  f.reset('j1', 'x'.repeat(863));
  assert.equal(f.evaluate("window.dockShown.job.count"), '863 B');
  f.append('j1', 863, 'more\n');
  assert.equal(f.evaluate("window.dockShown.job.count"), '868 B');
});


test('a job view gives no key to the composer and Escape sends no abort', async () => {
  const f = await jobPage();
  f.open('j1');
  assert.equal(f.evaluate("element('field').inert"), true);
  f.app.listeners.get('keydown')?.({ key: 'a', target: f.doc.body, preventDefault() {} });
  f.app.listeners.get('keydown')?.({ key: 'Escape', target: f.doc.body, preventDefault() {} });
  await f.flush();
  assert.equal(f.app.text(), '');
  assert.deepEqual(f.requests, []);
});

test('earlier output prepends once, drops the old partial line, and a response for a view that was left is ignored', async () => {
  const f = await jobPage();
  f.open('j1');
  f.reset('j1', 'cut\nlive\n', 100);
  assert.deepEqual(f.lines(), ['live']);
  assert.equal(f.evaluate("element('jobv').children[0].hidden"), false);
  f.evaluate("element('jobv').children[0].onclick()");
  f.evaluate("element('jobv').children[0].onclick()");
  assert.equal(f.requests.length, 1, 'one request at a time');
  assert.deepEqual(JSON.parse(f.requests[0]?.body ?? '{}'), { sessionId: 's', view: 'j1', id: 'j1', epoch: 'ej1', before: 100 });
  f.held[0]?.({ start: 89, end: 100, data: f.b64('tail\nolder\n') });
  await f.flush();
  assert.deepEqual(f.lines(), ['older', 'cut', 'live']);
  assert.equal(f.evaluate("element('jobv').children[0].hidden"), false);
  f.evaluate("element('jobv').children[0].onclick()");
  f.open('j2');
  f.reset('j2', 'other\n');
  f.held[1]?.({ start: 0, end: 89, data: f.b64('x'.repeat(89)) });
  await f.flush();
  assert.deepEqual(f.lines(), ['other']);
});

test('a job reader keeps their line when earlier output prepends, and a followed job goes to the bottom of live output', async () => {
  const f = await jobPage();
  f.open('j1');
  f.reset('j1', 'cut\nlive\nmore\n', 100);
  f.evaluate("Object.assign(element('scroll'),{scrollHeight:1000,clientHeight:100,scrollTop:900});element('scroll').onscroll()");
  f.evaluate("element('scroll').scrollHeight=1100");
  f.append('j1', 114, 'next\n');
  f.step(16);
  assert.deepEqual([f.evaluate("element('scroll').scrollTop"), f.evaluate('transcript.scroll.mode.kind')], [1000, 'following']);
  f.evaluate("transcript.input({type:'input',direction:'up'});element('scroll').scrollTop=100;element('scroll').onscroll();frame()");
  assert.equal(f.evaluate("transcript.scroll.mode.anchor.seq"), 109);
  f.evaluate("element('jobv').children[0].onclick()");
  f.held[0]?.({ start: 89, end: 100, data: f.b64('tail\nolder\n') });
  await f.flush();
  assert.deepEqual(f.lines(), ['older', 'cut', 'live', 'more', 'next']);
  f.step(16);
  assert.equal(f.evaluate("element('scroll').scrollTop"), 300);
});

test('a job restore whose older request fails ends in the fallback after one request', async () => {
  const f = await jobPage();
  let earlier = 0;
  Object.assign(f.app.context, { rpc: async (path: string) => { if (path === '/jobEarlier') { earlier++; return rpcFailure({ error: 'broken' }); } return {}; } });
  f.evaluate("transcript.scroll.saved.set('j1:agent',{scope:{view:'j1',sessionId:'s',type:'view'},anchor:{key:'j50',seq:50,offset:0},epoch:'ej1'})");
  f.open('j1');
  f.reset('j1', 'cut\nlive\n', 100);
  f.evaluate('frame()');
  assert.equal(f.evaluate('transcript.scroll.mode.kind'), 'landing');
  f.step(16);
  await f.flush(); await f.flush();
  f.step(16);
  assert.deepEqual([earlier, f.evaluate('transcript.scroll.mode.kind')], [1, 'following']);
});

test('a following job that grows while the pane is in the background is a reader on return and does not jump', async () => {
  const f = await jobPage();
  f.open('j1');
  f.reset('j1', 'one\ntwo\n');
  f.evaluate("Object.assign(element('scroll'),{scrollHeight:1000,clientHeight:100,scrollTop:900});element('scroll').onscroll()");
  f.focus(false);
  f.evaluate("element('scroll').scrollHeight=1100");
  f.append('j1', 8, 'three\n');
  f.step(16);
  f.focus(true);
  f.step(16);
  assert.deepEqual([f.evaluate("element('scroll').scrollTop"), f.evaluate('transcript.scroll.mode.kind'), f.evaluate('latestShown?.unread')], [900, 'reader', 0]);
});

test('a following reply that grows while the pane is in the background is a reader on return and does not jump', async () => {
  const page = await flowPage();
  page.pad.value = 900;
  page.deliver(page.reveal(0, 'Intro.\n\nwaiting tail'));
  page.settle();
  const before = page.top();
  page.focus(false);
  page.pad.value += 200;
  page.deliver(page.suffix(0, 1, '\n\nsecond block\n\nthird'));
  page.step(16);
  page.focus(true);
  page.settle(3);
  assert.deepEqual([page.top(), page.evaluate('transcript.scroll.mode.kind'), page.latest().split(',')[1]], [before, 'reader', 'true']);
});

test('a view left after a clamp keeps the reader anchor from before the clamp', async () => {
  const page = await flowPage();
  const items = [0, 1, 2, 3, 4, 5].map(page.text);
  page.go('r'); page.open(items);
  page.settle(3);
  page.reader(250);
  page.settle(3);
  const anchor = page.offset(2);
  page.extra.set(5, -300);
  page.step(16);
  page.go('a'); page.open([page.text(10)]);
  page.extra.set(5, 0);
  page.go('r'); page.open(items);
  page.settle(3);
  assert.deepEqual([page.offset(2), page.evaluate('transcript.scroll.mode.kind')], [anchor, 'reader']);
});

test('a job link on a card opens the job view by its id', async () => {
  const f = await jobPage();
  f.evaluate("jobOpen(transcript.ctx,{id:'j9',name:'x',service:false,log:'/tmp/x.log'}).onclick({preventDefault(){},stopPropagation(){}})");
  await f.flush();
  assert.deepEqual(f.requests, []);
  assert.equal(f.evaluate('childStream.view'), 'j9');
});

test('a failed earlier-output request for a job that was left does not mark the new job as gone', async () => {
  const f = await jobPage();
  f.open('j1');
  f.reset('j1', 'cut\nlive\n', 100);
  f.evaluate("element('jobv').children[0].onclick()");
  f.open('j2');
  f.reset('j2', 'other\n');
  f.failed[0]?.();
  await f.flush();
  assert.deepEqual(f.lines(), ['other']);
});

const FIND_DOTS = "(function find(n){return n.className==='ko-dots'?n:n.children.map(c=>c.children?find(c):undefined).find(Boolean)})({children:[element('items')]})";






function frameWatch(page: Awaited<ReturnType<typeof latestPage>>) {
  const proto = page.app.context.Node.prototype, counts = { reads: 0, removals: 0 };
  let dirty = false, depth = 0, inFrame = false;
  const dots = () => page.evaluate(FIND_DOTS);
  const parentOf = (node: unknown): unknown => typeof node === 'object' && node ? Reflect.get(node, 'parent') : undefined;
  const holds = (node: unknown) => { for (let at = dots(); at; at = parentOf(at)) if (at === node) return true; return false; };
  const write = (name: string, removed: (self: unknown, args: unknown[]) => unknown[]) => {
    const original = Reflect.get(proto, name);
    Reflect.set(proto, name, function (this: unknown, ...args: unknown[]) {
      dirty ||= inFrame;
      if (depth++) { try { return original.apply(this, args); } finally { depth--; } }
      for (const node of removed(this, args)) if (holds(node)) counts.removals++;
      try { return original.apply(this, args); } finally { depth--; }
    });
  };
  const kids = (self: unknown): unknown[] => { const list = typeof self === 'object' && self ? Reflect.get(self, 'children') : []; return Array.isArray(list) ? [...list] : []; };
  const moved = (_: unknown, args: unknown[]) => args.filter(arg => !!parentOf(arg));
  const movedFirst = (_: unknown, args: unknown[]) => moved(_, args.slice(0, 1));
  write('remove', self => [self]);
  write('removeChild', (_, args) => [args[0]]);
  write('replaceChildren', self => kids(self));
  for (const name of ['append', 'prepend', 'before']) write(name, moved);
  write('insertBefore', movedFirst);
  const text = Reflect.getOwnPropertyDescriptor(proto, 'textContent');
  Reflect.defineProperty(proto, 'textContent', { ...text, set(this: unknown, value: unknown) { dirty ||= inFrame; text?.set?.call(this, value); } });
  page.hooks.read = () => {
    if (dirty) counts.reads++;
    dirty = false;
  };
  page.hooks.layout = () => { dirty = false; };
  // WebKit's Element::setScrollTop updates the layout before it scrolls, so a read after the write forces no layout.
  page.hooks.wrote = () => { dirty = false; };
  return { counts, frame: (ms = 16) => { counts.reads = 0; dirty = false; inFrame = true; try { page.step(ms); } finally { inFrame = false; } } };
}

const assistant = (seq: number, text: string, final = false) => ({ seq, revision: 0, at: 0, kind: 'assistant', final, stop: '', error: '', blocks: [{ type: 'text', text }] });
const patchOf = (seq: number, revision: number, suffix: string) => ({ type: 'patch', seq, baseRevision: revision - 1, revision, final: false, stop: '', error: '', blocks: [{ index: 0, suffix }] });

test('a record reaches the model at once and the DOM only in the next frame', async () => {
  const page = await latestPage();
  page.deliver({ type: 'item', item: assistant(0, 'first words') });
  assert.deepEqual([page.evaluate('harness.store.items.has(0)'), page.evaluate('!!rowOf(0)'), page.evaluate("rows().filter(row=>row.dataset.seq!==undefined).length")], [true, false, 0]);
  page.deliver(patchOf(0, 1, ' and more'));
  assert.deepEqual([page.evaluate('harness.store.items.get(0).blocks[0].text'), page.evaluate('!!rowOf(0)')], ['first words and more', false]);
  page.step(16);
  assert.deepEqual([page.evaluate('!!rowOf(0)'), page.evaluate("rows().filter(row=>row.dataset.seq!==undefined).length")], [true, 1]);
  assert.equal(page.evaluate("rowText(rowOf(0)).includes('first words and more')"), true);
});

test('patches between two frames render once', async () => {
  const page = await latestPage();
  page.deliver({ type: 'item', item: assistant(0, 'Intro.\n\nbody') });
  page.step(16);
  page.evaluate("globalThis.renders = 0; { const original = show; show = (...args) => { globalThis.renders++; return original(...args); }; }");
  for (let revision = 1; revision <= 5; revision++) page.deliver(patchOf(0, revision, ' w' + revision));
  assert.equal(page.evaluate('globalThis.renders'), 0);
  page.step(16);
  assert.equal(page.evaluate('globalThis.renders'), 1);
  assert.equal(page.evaluate('harness.store.items.get(0).blocks[0].text'), 'Intro.\n\nbody w1 w2 w3 w4 w5');
  assert.equal(page.evaluate("rowText(rowOf(0)).includes('body w1 w2 w3 w4 w5')"), true);
});

test('a streaming frame measures its dirty row and corrects once only when its height changes', async () => {
  const page = await latestPage();
  Object.assign(page.app.context, { matchMedia: () => ({ matches: true }) });
  page.add(assistant(0, 'Earlier.', true)); page.add(assistant(1, 'Earlier too.', true)); page.add(assistant(2, 'a'));
  page.step(16);
  page.evaluate(`Object.assign(globalThis,{height:20,reads:[]});
    for(const row of rows())if(row.dataset.seq!==undefined){const seq=Number(row.dataset.seq);row.getBoundingClientRect=()=>{reads.push(seq);const size=seq===2?height:20;return {left:0,top:0,bottom:size,height:size}}}`);
  page.deliver(patchOf(2, 1, ' b')); page.step(16);
  assert.deepEqual(JSON.parse(String(page.evaluate('JSON.stringify(reads)'))), [2]);
  const before = String(page.evaluate("JSON.stringify([...transcript.layout.tops])"));
  page.evaluate('reads=[];height=40');
  page.deliver(patchOf(2, 2, ' more words')); page.step(16);
  assert.deepEqual(JSON.parse(String(page.evaluate('JSON.stringify(reads)'))), [2]);
  assert.equal(page.evaluate("transcript.layout.heights[transcript.view.index.get('t2.0')]"), 40);
  assert.equal(String(page.evaluate("JSON.stringify([...transcript.layout.tops].slice(0,3))")), JSON.stringify(JSON.parse(before).slice(0, 3)), 'rows above keep their places');
});


test('a new reveal tail is prepared in its rendering frame', async () => {
  const page = await latestPage(), watch = frameWatch(page);
  page.deliver({ type: 'item', item: assistant(0, 'Intro.\n\none two three four five six') });
  page.evaluate("node('div').append(node('i'))");
  assert.equal(page.evaluate('transcript.ctx.texts.has("0:0")'), false);
  watch.frame(16);
  assert.equal(tailOf(page).clip, '20px');
});

test('a fresh row that jumps from below the view to above it leaves the count', async () => {
  const page = await latestPage(true);
  page.add(page.text(0)); page.add(page.own(1));
  page.scroll(0);
  page.add(page.text(2)); page.add(page.text(3));
  assert.equal(page.latest(), '↓ 2 new,true');
  page.evaluate("element('scroll').scrollTop=900;element('scroll').onscroll();frame()");
  assert.equal(page.latest().split(',')[0], '↓ Latest');
});

test('unit geometry groups inline fragments by line, closes complete code and skips what never reveals partially', async () => {
  const app = await page(), { document } = app.context;
  const box = (tag: string, rects: { top: number; bottom: number }[] = [], children: InstanceType<typeof app.context.Node>[] = []) => { const node = document.createElement(tag); node.rects = rects; node.getBoundingClientRect = () => ({ top: 0, bottom: rects.at(-1)?.bottom ?? 0 }); node.append(...children); return node; };
  const wrap = (child: InstanceType<typeof app.context.Node>) => { const wrapper = box('div'); wrapper.append(child); return wrapper; };
  const unitsOf: (wrapper: object, token: unknown, frontier: unknown) => { bottom: number; complete: boolean }[] = Reflect.get(app.context, 'unitsOf');
  const units = (wrapper: object, raw: string) => { const tail = markdown()(raw).at(-1)?.tail; assert.ok(tail); return JSON.stringify(unitsOf(wrapper, tail.token, tail.frontier).map(unit => [unit.bottom, unit.complete])); };
  const paragraph = box('p', [{ top: 2, bottom: 18 }, { top: 4, bottom: 16 }, { top: 22, bottom: 38 }, { top: 42, bottom: 58 }]);
  assert.equal(units(wrap(paragraph), 'aa `bb` cc dd ee'), '[[20,true],[40,true],[60,false]]');
  const spaced = box('p', [{ top: 6, bottom: 22 }, { top: 26, bottom: 42 }]);
  spaced.getBoundingClientRect = () => ({ top: 4, bottom: 42 });
  assert.equal(units(wrap(spaced), 'aa bb cc dd'), '[[20,true],[40,false]]', 'a margin inside the dormant wrapper does not shift the units');
  const code = box('code', [{ top: 2, bottom: 18 }, { top: 22, bottom: 38 }, { top: 42, bottom: 58 }]), pre = box('pre', [], [code]);
  pre.querySelector = () => code;
  pre.getBoundingClientRect = () => ({ top: 0, bottom: 70 });
  assert.equal(units(wrap(pre), '```js\na\nb\nc'), '[[20,true],[40,true],[60,false]]');
  const closed = box('code', [{ top: 2, bottom: 18 }, { top: 22, bottom: 38 }]), shut = box('pre', [], [closed]);
  shut.querySelector = () => closed;
  shut.getBoundingClientRect = () => ({ top: 0, bottom: 60 });
  assert.equal(units(wrap(shut), '```js\na\nb\n'), '[[20,true],[60,true]]');
  const bold = box('p', [{ top: 2, bottom: 18 }, { top: 22, bottom: 38 }, { top: 2, bottom: 18 }, { top: 22, bottom: 38 }, { top: 2, bottom: 18 }]);
  assert.equal(units(wrap(bold), 'aa **bb cc** dd'), '[[20,true],[40,false]]', 'duplicated and out-of-order fragments of a wrapped element');
  const item = (bottom: number) => { const node = box('li'); node.getBoundingClientRect = () => ({ top: 0, bottom }); return node; };
  assert.equal(units(wrap(box('ul', [], [item(20), item(40), item(60)])), '- a\n- b\n- c'), '[[20,true],[40,true],[60,false]]');
  assert.equal(units(wrap(box('ul', [], [item(20), item(40)])), '- a\n  ```\n  x\n  ```\n- b'), '[]');
  assert.equal(units(wrap(paragraph), '### Heading'), '[]');
  assert.equal(units(wrap(paragraph), '> quote'), '[]');
  const row = (bottom: number) => { const node = box('tr'); node.getBoundingClientRect = () => ({ top: 0, bottom }); return node; };
  const table = box('table');
  table.querySelectorAll = () => [row(20), row(40), row(60)];
  assert.equal(units(wrap(table), '| a | b |\n| - | - |\n| 1 | 2 |\n| 3 |'), '[]');
  assert.equal(units(wrap(table), '| a | b |\n| - | - |\n'), '[]');
});

test('revising a reply lifts the following row once and finalizing keeps the new height', async () => {
  const page = await flowPage();
  const reply = (revision: number, text: string, final = false) => ({ seq: 0, at: 1, revision, kind: 'assistant', final, stop: '', error: '',
    blocks: [{ type: 'text', text }] });
  page.open([reply(0, 'First.\n\nSecond.\n\nThird.\n\n'), page.own(1)]);
  page.settle(3);
  const position = () => Number(page.evaluate("transcript.mounted.get('u1').view.el.style.top.slice(0,-2)"));
  const before = position();
  page.deliver({ type: 'item', item: reply(1, 'First.\n\n') }); page.step(0);
  const revised = position();
  assert.ok(revised < before);
  page.deliver({ type: 'item', item: reply(2, 'First.\n\n', true) }); page.settle(3);
  assert.equal(position(), revised);
});
test('a width change re-reads the tail geometry', async () => {
  const fixture = await revealPage(200);
  const code = Array.from({ length: 20 }, (_, index) => 'line ' + index).join('\n');
  fixture.put('Intro.\n\n```js\n' + code);
  fixture.step(0);
  fixture.bars.at(-1)?.onclick?.();
  fixture.evaluate("transcript.ctx.texts.get('0:0').reveal.tail.view.children[0].querySelector('code').rects.push({ top: 422, bottom: 438 })");
  fixture.evaluate("globalThis.reread=0;{const original=revealTail;revealTail=memo=>{reread++;return original(memo)}}element('items').clientWidth++;renderDirty()");
  assert.ok(Number(fixture.evaluate('reread')) > 0, 'the width change re-reads the tail geometry');
  assert.equal(fixture.evaluate("unitsOf(transcript.ctx.texts.get('0:0').reveal.tail.view,transcript.ctx.texts.get('0:0').reveal.tail.block.token,transcript.ctx.texts.get('0:0').reveal.tail.block.frontier).length"), 22);
});

test('a clip that reflow leaves inside a line snaps down to the last whole line and puts the wrapper out of the flow at zero', async () => {
  const fixture = await revealPage(200);
  fixture.put('Intro.\n\none two three four five six');
  fixture.step(0);
  fixture.step(1500);
  fixture.step(0);
  assert.equal(tailOf(fixture).shown, 20);
  fixture.evaluate("transcript.ctx.texts.get('0:0').reveal.tail.view.children[0].rects = [{ top: 2, bottom: 18 }];element('items').clientWidth++;renderDirty()");
  fixture.step(16);
  assert.deepEqual([tailOf(fixture).shown, tailOf(fixture).clip, fixture.evaluate("transcript.ctx.texts.get('0:0').reveal.tail.view.className")], [0, '0px', 'reveal dormant'], 'a width change resets the tail: the clip snaps to the last whole line and the wrapper leaves the flow at zero');
});

test('a view left while following reopens at the end, whatever the other view did to the scroll box', async () => {
  const f = await jobPage();
  const text = (seq: number) => ({ seq, revision: 0, kind: 'assistant', final: true, blocks: [{ type: 'text', text: 'reply ' + seq }] });
  f.evaluate(`apply({type:'item',item:${JSON.stringify(text(0))}})`); f.step(0);
  f.scroll(900);
  assert.equal(f.evaluate('transcript.scroll.mode.kind'), 'following');
  f.open('j1');
  f.reset('j1', 'one\n');
  f.evaluate("Object.assign(element('scroll'),{scrollHeight:300,scrollTop:0})");
  f.evaluate("apply({...state,type:'state',sessionId:'s',life:{type:'ready'},view:{id:'r',type:'agent',path:[{id:'r',name:'ko',type:'agent'}]}})");
  f.evaluate(`apply({type:'reset',epoch:'a',more:false,items:${JSON.stringify([text(0)])}})`);
  f.evaluate("element('scroll').scrollHeight=1200");
  f.step(16);
  assert.equal(f.evaluate('transcript.scroll.mode.kind'), 'following');
  assert.equal(f.evaluate("element('scroll').scrollTop"), 1100);
  assert.equal(f.latest().endsWith('false'), true);
});

async function windowPage(margin = 0) {
  const page = await flowPage(margin);
  page.evaluate("element('items').hidden=false");
  const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => (from + index) % 2 ? page.text(from + index) : page.own(from + index));
  const px = (value: unknown) => parseFloat(String(value ?? '')) || 0;
  const padding = () => Math.min(...rows_().map(top => px(top)));
  const rows_ = (): string[] => JSON.parse(String(page.evaluate("JSON.stringify(rows().filter(row=>row.dataset.seq!==undefined).map(row=>row.style.top))")));
  const extents = (): [string, { exact: boolean; px: number }][] => JSON.parse(String(page.evaluate("JSON.stringify([...transcript.heights])")));
  const guess = (seq: number) => seq % 2 ? 20 : 32;
  return { ...page, rows, padding, extents, guess };
}

test('a reset mounts only the end window and pads the absent rows by their extents', async () => {
  const page = await windowPage(), shown = new Set<number>();
  page.evaluate(`apply({type:'reset',epoch:'a',more:false,items:${JSON.stringify(page.rows(0, 300))}})`);
  for (let frame = 0; frame < 8; frame++) { page.step(16); for (const seq of page.seqs()) shown.add(seq); }
  const mounted = page.seqs(), first = mounted[0];
  assert.ok(mounted.length > 0 && mounted.length < 40, 'mounted ' + mounted.length);
  assert.deepEqual(mounted, Array.from({ length: 300 - first }, (_, index) => first + index), 'the window is one range that ends at the end');
  const heights = new Map(page.extents());
  let absent = 0;
  for (let seq = 0; seq < first; seq++) {
    const key = seq % 2 ? 't' + seq + '.0' : 'u' + seq, known = heights.get(key);
    if (shown.has(seq)) assert.equal(known?.px, 100, 'a row that was mounted keeps its measured extent');
    absent += known?.px ?? page.guess(seq);
  }
  assert.equal(page.padding(), absent, 'the absent rows pad by their extents, measured or estimated');
  assert.ok(shown.size < 80, 'the window never mounted the history: ' + shown.size);
  assert.equal(page.top(), page.bottom());
  assert.equal(page.evaluate('transcript.scroll.mode.kind'), 'following');
});

test('the location records only settled reader placement', async () => {
  const page = await windowPage();
  page.open(page.rows(0, 100)); page.settle(8);
  page.evaluate('state.sessionFile="/saved";state.sessionId="session";state.life={type:"ready"};writeLocation()');
  page.step(500);
  assert.equal(page.app.context.location.searchParams.get('at'), 'following');
  page.evaluate("transcript.input({type:'input',direction:'up'});element('scroll').scrollTop=1500;element('scroll').onscroll()");
  assert.equal(page.app.context.location.searchParams.get('at'), 'following');
  page.settle(8); page.step(500);
  const anchor = JSON.parse(page.app.context.location.searchParams.get('at') ?? 'null');
  assert.equal(typeof anchor.key, 'string');
  assert.equal(page.offset(anchor.seq), anchor.offset);
});

test('a scrollbar jump mounts the reader and preserves its offset', async () => {
  const page = await windowPage();
  page.open(page.rows(0, 300));
  page.settle(8);
  page.reader(0);
  page.settle(8);
  assert.deepEqual([page.seqs()[0], page.seqs().includes(299), page.seqs().length < 40], [0, false, true], 'the first rows are mounted and the end rows are not');
  page.reader(4000);
  page.settle(8);
  const mounted = page.seqs(), anchor = Number(page.evaluate('transcript.scroll.mode.anchor.seq'));
  assert.ok(mounted.length < 40 && mounted.includes(anchor) && !mounted.includes(0) && !mounted.includes(299));
  const before = page.offset(anchor);
  page.extra.set(mounted[0], 60);
  page.settle(4);
  assert.equal(page.offset(anchor), before);
  assert.equal(page.padding() > 0, true);
});

test('fractional virtual extents restore a reader with integer scroll positions', async () => {
  for (const [saved, restored] of [[.03, .97], [.97, .03]]) {
    const page = await windowPage();
    page.layout.truncate = true;
    page.go('r'); page.open(page.rows(0, 100)); page.settle(8);
    page.reader(2000); page.settle(8);
    const origin = (fraction: number) => page.evaluate(`transcript.heights.set('u0',{px:100+${fraction},exact:false});transcript.refresh();frame()`);
    origin(saved); page.settle(8);
    page.reader(page.top()); page.settle(8);
    const seq = Number(page.evaluate('transcript.scroll.mode.anchor.seq')), offset = page.offset(seq);
    assert.equal(page.top() % 1, 0, 'the scroll position is an integer');
    page.go('a'); page.open([page.text(1000)]); page.settle(8);
    page.go('r'); page.open(page.rows(0, 100)); origin(restored); page.settle(8);
    assert.equal(page.top() % 1, 0, 'the restored scroll position is an integer');
    const error = Math.abs(page.offset(seq)-offset);
    assert.ok(error < 1, JSON.stringify({saved,restored,seq,offset,after:page.offset(seq),error}));
  }
});


test('a reader window keeps the live tail connected', async () => {
  const page = await windowPage();
  page.evaluate("state={...state,turn:{since:1700000000000,from:0,topics:[]}}");
  page.open(page.rows(0, 300));
  page.deliver(page.reveal(300, 'Intro.\n\nwaiting tail'));
  page.settle(8);
  const memo = page.evaluate("transcript.ctx.texts.get('300:0')"), row = page.evaluate('rowOf(300)');
  page.reader(0);
  page.settle(8);
  assert.deepEqual([page.seqs()[0], page.seqs().at(-1), page.seqs().length < 60], [0, 300, true]);
  for (let revision = 1; revision < 6; revision++) {
    page.deliver(page.suffix(300, revision, ' more ' + revision));
    page.settle(4);
    assert.equal(page.evaluate("transcript.ctx.texts.get('300:0')"), memo);
    assert.equal(page.evaluate('rowOf(300)'), row);
    assert.deepEqual([page.evaluate("element('items').contains(transcript.ctx.texts.get('300:0').reveal.tail.view)"), page.evaluate("element('items').contains(rowOf(300))")], [true, true]);
  }
  assert.ok(page.seqs().length < 60 && page.seqs()[0] === 0);
});

test('new items below the dock are counted without DOM rows', async () => {
  const page = await windowPage();
  page.pad.value = 96;
  page.evaluate("element('scroll').clientHeight=400");
  page.open(page.rows(0, 300));
  page.settle(8);
  page.reader(0);
  page.settle(8);
  for (const seq of [300, 301, 303, 305]) page.deliver({ type: 'item', item: { ...unreadPost(fixtureTopic, seq), ...page.text(seq) } });
  page.deliver({ type: 'unread', epoch: 'a', topics: [{ topic: fixtureTopic, at: 0, count: 4, first: 300, newest: 305 }] });
  page.settle(4);
  assert.equal(page.latest(), '↓ 4 new,true');
  assert.deepEqual([...page.seqs()].filter(seq => seq >= 300), [], 'no row for an item that nobody can see');
  page.deliver(page.suffix(305, 1, ' more'));
  page.settle(4);
  assert.equal(page.latest(), '↓ 4 new,true');
  const toward = (top: number) => { page.reader(top); page.settle(8); };
  toward(page.bottom() - 60);
  const fresh: number[] = JSON.parse(String(page.evaluate("JSON.stringify([...harness.store.items.keys()].filter(unreadRow))"))), below = fresh.filter(seq => Number(page.evaluate(`shownTop(${seq})`)) >= Number(page.evaluate('transcript.last.viewport-dockHeight'))).length;
  assert.equal(page.latest().split(',')[0], below ? '↓ ' + below + ' new' : '↓ Latest', String(page.evaluate('JSON.stringify({last:transcript.last,fresh:' + JSON.stringify(fresh) + '.map(shownTop)})')));
  assert.ok(below < 4, 'scrolling toward the new items counted some of them as seen');
});

test('a width change replaces mounted measurements and invalidates absent ones', async () => {
  const page = await windowPage();
  page.open(page.rows(0, 300));
  page.settle(8);
  const mounted = (): string[] => JSON.parse(String(page.evaluate('JSON.stringify(rows().map(row=>row.dataset.key))'))), exact = () => page.extents().filter(([, height]) => height.exact).map(([key]) => key);
  const before = mounted(), absent = page.extents().find(([key]) => !before.includes(key));
  assert.ok(exact().length > before.length, 'a row that scrolled out keeps its measurement');
  assert.ok(absent);
  page.evaluate("element('items').clientWidth=200;renderDirty()");
  assert.deepEqual(exact().sort(), mounted().sort(), 'only the mounted rows are measured again');
  assert.deepEqual(page.extents().find(([key]) => key === absent[0])?.[1], { px: absent[1].px, exact: false }, 'an absent row keeps its height as an estimate');
});

test('a run or job group is mounted whole or not at all, and a folded fence stays open through a remount', async () => {
  const page = await windowPage();
  const think = (seq: number) => ({ seq, revision: 0, kind: 'assistant', final: true, blocks: [{ type: 'thinking', text: 'hmm', redacted: false }] });
  const fence = { seq: 1, revision: 0, kind: 'assistant', final: true, blocks: [{ type: 'text', text: '```\n' + Array.from({ length: 20 }, (_, line) => 'line ' + line).join('\n') + '\n```' }] };
  const job = { id: 'j', name: 'j', service: false, log: '/l', command: 'c', startedAt: 0, place: { type: 'mac' } };
  const stream = (seq: number) => ({ seq, revision: 0, at: 1, final: true, kind: 'job', job, event: { type: 'stream', batch: { text: 'out ' + seq, cut: 0 }, omitted: 0, cut: false } });
  const jobs = [stream(200), stream(201), stream(202), stream(203), { seq: 204, revision: 0, at: 1, final: true, kind: 'job', job, event: { type: 'ended', end: { type: 'exit', code: 0 }, tail: { text: '', cut: 0 } } }];
  const items = [...page.rows(0, 1), fence, ...page.rows(2, 150), ...[150, 151, 152, 153, 154, 155].map(think), ...page.rows(156, 200), ...jobs, ...page.rows(205, 300)];
  page.open(items);
  page.settle(8);
  const runs = JSON.parse(String(page.evaluate("JSON.stringify(harness.view({type:'topic',topic:fixtureTopic}).rows.filter(row=>row.kind==='run').map(row=>row.steps.map(step=>step.seq)))")));
  assert.deepEqual(runs, [[150, 151, 152, 153, 154, 155], [200, 201, 202, 203, 204]], 'each run or job group is one row, so it mounts whole or not at all');
  assert.equal(page.evaluate("transcript.view.rows.filter(row=>row.kind==='run').map(row=>row.key).join()"), 'r150,r200');
  page.reader(Number(page.evaluate("transcript.layout.tops[transcript.view.index.get('r200')]")));
  page.settle(8);
  assert.deepEqual([page.seqs().includes(200), page.seqs().some(seq => seq > 200 && seq < 205)], [true, false], 'the job group is in the row of its first item');
  page.reader(0);
  page.settle(8);
  assert.ok(page.seqs().includes(1));
  const bars = page.bars.length;
  assert.ok(bars > 0, 'the long fence is folded');
  page.bars.at(-1)?.onclick?.();
  page.reader(page.bottom());
  page.settle(8);
  assert.ok(!page.seqs().includes(1));
  page.reader(0);
  page.settle(8);
  assert.ok(page.seqs().includes(1));
  assert.equal(page.bars.length, bars, 'a remounted fence that was opened gets no new fold bar');
});

test('history allows a retry after HTTP failure but hides the row after no progress', async () => {
  const page = await windowPage(), requests: number[] = [];
  page.go('r');
  Object.assign(page.app.context, { rpc: async (_path: string, init?: { body?: string }) => {
    const before = Number(JSON.parse(init?.body ?? '{}').before); requests.push(before);
    return (requests.length !== 1 ? ({ epoch: 'a', from: before, more: true, items: [] }) : rpcFailure({}));
  } });
  page.open(page.rows(20, 100), true); page.settle(8);
  assert.equal(page.evaluate("element('older').hidden"), false);
  assert.deepEqual(requests, []);
  page.evaluate("element('older').onclick()");
  await page.settled(); page.settle(8);
  assert.equal(page.evaluate("element('older').hidden"), false);
  assert.equal(page.evaluate('window.dockShown.alert'), 'Could not load earlier messages');
  assert.deepEqual(requests, [20]);
  page.evaluate("element('older').onclick()");
  await page.settled(); page.settle(8);
  const hidden = page.evaluate("element('older').hidden"), alert = page.evaluate('window.dockShown.alert');
  page.evaluate("element('older').onclick()");
  await page.settled(); page.settle(8);
  assert.deepEqual({ hidden, alert, requests }, { hidden: true, alert: 'Could not load earlier messages', requests: [20, 20] });
});

test('a short reset fills the viewport from older pages and stops at the end or a failure', async () => {
  for (const outcome of ['filled', 'end', 'failed', 'throws', 'already filled']) {
    const page = await windowPage(), requests: number[] = [];
    page.go('r'); page.evaluate("element('scroll').clientHeight=1000");
    Object.assign(page.app.context, { rpc: async (_path: string, init?: { body?: string }) => {
      const before = Number(JSON.parse(init?.body ?? '{}').before); requests.push(before);
      if (outcome === 'throws') throw Error('offline');
      return (outcome !== 'failed' ? ({ type: 'reset', epoch: 'a', from: outcome === 'filled' ? 0 : before - 1, more: outcome !== 'end', items: page.rows(outcome === 'filled' ? 0 : before - 1, before) }) : rpcFailure({}));
    } });
    page.open(page.rows(20, outcome === 'already filled' ? 100 : 21), true);
    for (let turn = 0; turn < 6; turn++) { page.settle(4); await page.settled(); }
    assert.deepEqual(requests, outcome === 'already filled' ? [] : [20], outcome);
    assert.equal(page.evaluate('transcript.scroll.mode.kind'), 'following', outcome);
  }
});

test('a reset followed by its initial state still fills short history', async () => {
  const page = await windowPage(), requests: string[] = [];
  page.evaluate("element('scroll').clientHeight=1000");
  Object.assign(page.app.context, { rpc: async (path: string) => {
    requests.push(path);
    return { type: 'reset', epoch: 'a', from: 0, more: false, items: page.rows(0, 20) };
  } });
  page.evaluate(`apply({type:'reset',epoch:'a',more:true,items:${JSON.stringify(page.rows(20, 21))}});apply({...state,type:'state',sessionId:'initial',view:{id:'initial',type:'root',path:[]}})`);
  for (let turn = 0; turn < 6; turn++) { page.settle(4); await page.settled(); }
  assert.equal(requests.length, 1);
  assert.equal(page.evaluate('transcriptHistory.more'), false);
});

test('a short reset continues through multiple older pages', async () => {
  const page = await windowPage(), requests: number[] = [];
  page.go('r'); page.evaluate("element('scroll').clientHeight=1000");
  Object.assign(page.app.context, { rpc: async (_path: string, init?: { body?: string }) => {
    const before = Number(JSON.parse(init?.body ?? '{}').before); requests.push(before);
    return { type: 'reset', epoch: 'a', from: before - 1, more: before > 19, items: page.rows(before - 1, before) };
  } });
  page.open(page.rows(20, 21), true);
  for (let turn = 0; turn < 8; turn++) { page.settle(4); await page.settled(); }
  assert.deepEqual(requests, [20, 19]);
});

test('returning to an absent anchor loads older pages until it is loaded, mounts it and restores the offset', async () => {
  const page = await windowPage();
  const requests: number[] = [];
  Object.assign(page.app.context, { rpc: async (_path: string, init?: { body?: string }) => {
    const before = Number(JSON.parse(init?.body ?? '{}').before), from = Math.max(0, before - 60);
    requests.push(before);
    return { type: 'reset', epoch: 'a', from, more: from > 0, items: page.rows(from, before) };
  } });
  page.go('r'); page.open(page.rows(100, 300), true);
  page.settle(8);
  page.reader(2000);
  page.settle(8);
  const anchor = Number(page.evaluate('transcript.scroll.mode.anchor.seq')), offset = page.offset(anchor);
  assert.ok(anchor > 100 && anchor < 280);
  page.go('a'); page.open([page.text(1000)]);
  page.go('r'); page.open(page.rows(280, 300), true);
  page.evaluate(`viewRecord({type:'item',item:${JSON.stringify(page.text(301))}});viewRecord({type:'item',item:${JSON.stringify(page.text(303))}})`);
  for (let turn = 0; turn < 6; turn++) { await page.settled(); page.settle(4); }
  assert.deepEqual(requests, [280, 220, 160].slice(0, requests.length));
  assert.ok(requests.length >= 1 && (requests.at(-1) ?? Infinity) <= anchor + 60, 'the requests stop once the anchor is loaded: ' + requests);
  assert.equal(page.evaluate('transcript.scroll.mode.kind'), 'reader', String(page.evaluate('JSON.stringify({scroll:transcript.scroll,pending:transcriptHistory.pending})')));
  assert.ok(page.seqs().includes(anchor) && page.seqs().length < 40);
  assert.equal(page.offset(anchor), offset);
  assert.equal(page.latest(), '↓ 2 new,true');
  assert.equal(page.evaluate('switching === undefined'), true, 'the restored presentation commits without a timer');
});

test('a history of text-only assistant items mounts a window at the end and after a jump', async () => {
  const page = await windowPage();
  page.open(Array.from({ length: 400 }, (_, seq) => page.text(seq)));
  page.settle(8);
  assert.ok(page.seqs().length < 60, 'the end window holds ' + page.seqs().length);
  page.reader(page.bottom() / 2);
  page.settle(8);
  assert.ok(page.seqs().length < 60 && page.seqs().length > 0, 'the jumped window holds ' + page.seqs().length);
});

test('a patch of one item keeps the projection and updates the layout', async () => {
  const page = await windowPage();
  page.open(page.rows(0, 300));
  page.deliver(page.reveal(300, 'Intro.'));
  page.settle(8);
  const view = page.evaluate('transcript.view'), total = Number(page.evaluate('transcript.layout.total'));
  page.evaluate("for(const row of rows())if(row.dataset.seq==='300')row.querySelector('.reveal')&&(row.querySelector('.reveal').style.maxHeight='')");
  page.deliver(page.suffix(300, 1, '\n\nmore\n\nlines\n\nhere'));
  page.settle(4);
  assert.equal(page.evaluate('transcript.view'), view, 'a text patch keeps the projection');
  assert.deepEqual([Number(page.evaluate('transcript.layout.total')) !== total, page.evaluate("harness.view({type:'topic',topic:fixtureTopic}).items.size")], [true, 301]);
  assert.equal(page.evaluate("sameRowKeys({type:'topic',topic:fixtureTopic})"), true);
});

test('a reconcile across an unmounted text item keeps the two runs apart', async () => {
  const page = await windowPage();
  const step = (seq: number, blocks: object[]) => ({ seq, revision: 0, kind: 'assistant', final: true, blocks });
  const tool = { type: 'tool', id: 't', name: 'read', args: { text: '{}' }, state: { type: 'done', error: false, result: { text: '', images: [] } } };
  page.open([step(0, [tool]), step(1, [{ type: 'text', text: 'between' }]), step(2, [{ ...tool, id: 'u' }])]);
  page.settle(4);
  page.evaluate("transcript.clear();element('items').replaceChildren();renderDirty()");
  assert.equal(page.evaluate("runMarks.get(openRun(runAt(0))).steps.length"), 1, 'the first run keeps its own step');
  assert.equal(page.evaluate("runMarks.get(openRun(runAt(2))).steps.length"), 1, 'the last step owns its run');
});

test('a job view that is idle schedules no frame', async () => {
  const page = await windowPage();
  page.open(page.rows(0, 20));
  page.settle(4);
  page.evaluate("apply({...state,type:'state',view:{...state.view,type:'job',id:'job',record:'z/j/job',job:{name:'build',command:'make',service:false,startedAt:1,place:{type:'mac'},log:'/tmp/job',state:{type:'running'}}}})");
  page.step(16); page.step(16); page.step(500);
  assert.deepEqual([page.queued.size, page.timers.size], [0, 0]);
});

test('the layout total includes row margins in a reader window', async () => {
  const page = await windowPage(14);
  page.origin.value = 30;
  page.open(page.rows(0, 300));
  page.settle(8);
  const total = () => [page.evaluate("element('scroll').scrollHeight"), page.evaluate("transcript.layout.total + transcript.last.origin + parseFloat(getComputedStyle(element('gauge')).paddingBottom)")];
  page.reader(3000);
  page.settle(8);
  assert.ok(page.padding() > 0 && page.seqs().length < 40);
  const [dom, model] = total();
  assert.equal(model, dom, 'the window at a reader position');
  for (let seq = 300; seq < 303; seq++) page.deliver({ type: 'item', item: page.text(seq) });
  page.settle(8);
  page.reader(page.bottom() - 150);
  page.settle(8);
  const [after, expected] = total();
  assert.equal(expected, after, 'with new messages mounted');
});

test('an appended item extends its run in place', async () => {
  const page = await windowPage();
  const tool = { type: 'tool', id: 't', name: 'read', args: { text: '{}' }, state: { type: 'done', error: false, result: { text: '', images: [] } } };
  page.open([{ seq: 0, revision: 0, kind: 'assistant', final: true, blocks: [tool] }]);
  page.settle(4);
  const run = page.evaluate("runAt(0)");
  for (const seq of [1, 2]) page.deliver({ type: 'item', item: { seq, revision: 0, kind: 'assistant', final: true, blocks: [{ ...tool, id: 'u' + seq }] } });
  page.settle(4);
  assert.equal(page.evaluate("runAt(0)"), run, 'an append extends the run in place');
  assert.deepEqual(page.evaluate("JSON.stringify(harness.view({type:'topic',topic:fixtureTopic}).rows.filter(row=>row.kind==='run').map(row=>row.steps.map(step=>step.seq)))"), JSON.stringify([[0, 1, 2]]));
  assert.equal(page.evaluate("runMarks.get(openRun(runAt(0))).steps.length"), 3);
});

async function findPage() {
  const page = await windowPage();
  const { app, evaluate } = page, doc = app.context.document;
  const selection: { node?: unknown; offset: number; collapses: number } = { offset: -1, collapses: 0 };
  type Leaf = { nodeType: number; textContent: string; parentNode: unknown };
  type Tree = { children?: Tree[]; textContent?: string };
  const leaves = (root: Tree): Leaf[] => (root.children ?? []).flatMap(child => (child.children?.length ?? 0) ? leaves(child) : child.textContent ? [{ nodeType: 3, textContent: child.textContent, parentNode: child }] : []);
  Object.assign(doc, { createTreeWalker: (root: Tree) => { const list = leaves(root); let at = 0; return { nextNode: () => list[at++] ?? null }; } });
  Object.assign(app.context, { getSelection: () => ({ collapse(node: unknown, offset: number) { const length = typeof node === 'object' && node !== null ? String(Reflect.get(node, 'textContent') ?? '').length : -1; if (!(offset >= 0 && offset <= length)) throw new RangeError('offset ' + offset + ' is outside a node of ' + length); selection.node = node; selection.offset = offset; selection.collapses++; } }) });
  const find = (query: string, backwards = false): Promise<unknown> => Promise.resolve(evaluate(`window.__koFind(${JSON.stringify(query)}, ${backwards})`));
  const answer = async (query: string, backwards = false): Promise<{ index: number; count: number; loading: boolean } | null> => { const pending = find(query, backwards).then(value => ({ value }), (error: unknown) => ({ error })); for (let turn = 0; turn < 20; turn++) { page.step(16); await page.settled(); } const result = await pending; if ('error' in result) throw new Error(String(Reflect.get(Object(result.error), 'message'))); return JSON.parse(JSON.stringify(result.value)); };
  const history = (words: Record<number, string>, count = 40): Record<string, unknown>[] => Array.from({ length: count }, (_, seq) => ({ seq, revision: 0, at: 1, final: true, kind: 'assistant', blocks: [{ type: 'text', text: words[seq] ?? 'filler ' + seq }], stop: 'stop', error: '' }));
  const where = () => ({ text: typeof selection.node === 'object' && selection.node !== null ? Reflect.get(selection.node, 'textContent') : undefined, offset: selection.offset });
  return { ...page, selection, answer, find, history, where };
}

test('find hydrates only the selected folded Markdown hit', async () => {
  const page = await findPage();
  const requests: { type: string; query?: string; refs: { seq: number; revision: number }[] }[] = [];
  Object.assign(page.app.context, { rpc: async (path: string, init: { body: string }) => {
    assert.equal(path, '/runs'); const request = JSON.parse(init.body); requests.push(request);
    const { epoch, refs } = request;
    if (request.type === 'find') return { type: 'find', epoch,
      counts: refs.map((ref: { seq: number }) => Number(ref.seq === (request.query === 'bold word' ? 1 : 3))) };
    const ref = refs[0], base = { seq: ref.seq, revision: 1, at: 2, final: true };
    const item: FullItem = ref.seq === 1 ? { ...base, kind: 'assistant', stop: 'stop', error: '', blocks: [{ type: 'thinking', text: 'A **bold word** here.' }] }
      : { ...base, kind: 'unshown' };
    return { type: 'details', epoch, groups: [{ ref, steps: stepsForItem(item) }] };
  } });
  const user = (seq: number) => ({ kind: 'user', seq, at: seq, revision: 1, final: true, text: 'Question', images: [], attachments: [] });
  page.open([user(0), { kind: 'work', seq: 1, through: 1, id: 0, at: 1, revision: 1, final: true, role: 'work', summary: { failed: false, aborted: false } },
    user(2), { kind: 'work', id: 900, through: 3, role: 'work', summary: { failed: false, aborted: false }, seq: 3, at: 3, revision: 1, final: true }]);
  page.settle(8);
  assert.deepEqual(await page.answer('bold word'), { index: 1, count: 1, loading: false });
  assert.equal(page.where().text, 'bold word');
  assert.deepEqual(requests.map(request => [request.type, request.refs.map(ref => ref.seq)]), [['find', [1, 3]], ['details', [1]]]);
});

test('expanding a conditional post renders and finds its provider error once', async () => {
  const page = await findPage();
  const requests: string[] = [];
  Object.assign(page.app.context, { rpc: async (path: string, init: { body: string }) => {
    assert.equal(path, '/runs'); const { type, epoch, refs } = JSON.parse(init.body); requests.push(type);
    assert.deepEqual(refs, [{ seq: 1, revision: 1 }]);
    return { type: 'details', epoch, groups: [{ ref: refs[0], steps: stepsForItem({ kind: 'assistant', seq: 1,
      revision: 1, at: 1, final: true, stop: 'error', error: 'Provider failed', blocks: [{ type: 'tool', id: 'post', name: 'post_message',
        post: { type: 'topic', topic: B }, args: { text: '{}', cut: 0 }, state: { type: 'done', error: false, result: { text: 'Posted', cut: 0, images: [] } } }] }) }] };
  } });
  page.open([{ kind: 'user', seq: 0, at: 0, revision: 1, final: true, text: 'Question', images: [], attachments: [] },
    { kind: 'work', seq: 1, through: 1, id: 0, at: 1, revision: 1, final: true, role: 'terminal', posts: [{ topic: 'bbbbbbbb' }], error: 'Provider failed' }]);
  page.settle(8);
  page.evaluate('openRun(runAt(1))');
  await page.evaluate(`transcript.ctx.load([{seq:1,revision:1}])`);
  page.settle(8);
  assert.equal(page.evaluate(`JSON.stringify(runMarks.get(runAt(1)).steps.map(step=>[step.child.classList.contains('step'),step.label.classList.contains('notice')]))`),
    '[[true,false],[true,true]]');
  assert.equal(page.evaluate(`runMarks.get(runAt(1)).steps[1].label.textContent`), 'Provider failed');
  assert.deepEqual(await page.answer('Provider failed'), { index: 1, count: 1, loading: false });
  assert.deepEqual(requests, ['details']);
});

test('find loads a folded run before revealing its local notice match', async () => {
  const page = await findPage();
  const requests: string[] = [];
  Object.assign(page.app.context, { rpc: async (path: string, init: { body: string }) => {
    assert.equal(path, '/runs'); const { type, epoch, refs } = JSON.parse(init.body); requests.push(type);
    if (type === 'find') return { epoch, type, counts: [0] };
    return { epoch, type, groups: [{ ref: refs[0], steps: stepsForItem({ kind: 'assistant', seq: 1,
      revision: 1, at: 1, final: true, stop: 'stop', error: '', blocks: [{ type: 'thinking', text: 'Private detail' }] }) }] };
  } });
  page.open([{ kind: 'user', seq: 0, at: 0, revision: 1, final: true, text: 'Question', images: [], attachments: [] },
    { kind: 'work', seq: 1, through: 1, id: 0, at: 1, revision: 1, final: true, role: 'terminal', summary: { failed: false, aborted: false } },
    { kind: 'failure', seq: 2, at: 2, revision: 1, final: true, text: { text: 'Local needle', cut: 0 } }]);
  page.settle(8);
  assert.deepEqual(await page.answer('local needle'), { index: 1, count: 1, loading: false });
  assert.equal(page.where().text, 'Local needle');
  assert.deepEqual(requests, ['find', 'details']);
});

test('find opens notice text below the three-line clamp', async () => {
  const page = await findPage();
  page.open([{seq:0,revision:0,at:1,final:true,kind: 'command', result: { type: 'text', level: 'warning', text: {text:'one\ntwo\nthree\nfour\nneedle',cut:0} }}]);
  page.settle(8);
  assert.equal(page.evaluate("!!rowOf(0).querySelector('.ko-notice-clamp')"), true);
  assert.deepEqual(await page.answer('needle'), {index:1,count:1,loading:false});
  assert.equal(page.evaluate("!!rowOf(0).querySelector('.ko-notice-clamp')"), false);
  assert.equal(page.where().text, 'one\ntwo\nthree\nfour\nneedle');
});

test('a find on an absent item mounts it, anchors it and collapses the selection at the occurrence', async () => {
  const page = await findPage();
  page.open(page.history({ 5: 'before zyxwvq after' }));
  page.settle(8);
  assert.ok(!page.seqs().includes(5));
  assert.deepEqual(await page.answer('zyxwvq'), { index: 1, count: 1, loading: false });
  assert.ok(page.seqs().includes(5));
  assert.deepEqual([page.evaluate('transcript.scroll.mode.kind'), page.evaluate('transcript.scroll.mode.anchor.seq')], ['reader', 5]);
  assert.deepEqual([page.where().offset, page.where().text], [7, 'before zyxwvq after']);
});

test('two occurrences in one block are visited forward and backward, and a repeat of the query steps', async () => {
  const page = await findPage();
  page.open(page.history({ 3: 'alpha beta alpha', 9: 'one alpha' }));
  page.settle(8);
  const run = async (backwards: boolean) => { const result = await page.answer('alpha', backwards); return [result, page.where().offset]; };
  assert.deepEqual(await run(false), [{ index: 1, count: 3, loading: false }, 0]);
  assert.deepEqual(await run(false), [{ index: 2, count: 3, loading: false }, 11]);
  assert.deepEqual(await run(false), [{ index: 3, count: 3, loading: false }, 4]);
  assert.deepEqual(await run(false), [{ index: 1, count: 3, loading: false }, 0], 'wraps forward');
  assert.deepEqual(await run(true), [{ index: 3, count: 3, loading: false }, 9], 'wraps backward and collapses at the end');
  assert.deepEqual(await run(true), [{ index: 2, count: 3, loading: false }, 16]);
});

test('the count is over every loaded item and markdown syntax does not match', async () => {
  const page = await findPage();
  page.open(page.history({ 2: 'say **bold** and `code`', 30: 'bold again' }));
  page.settle(8);
  assert.equal((await page.answer('bold'))?.count, 2);
  assert.equal((await page.answer('**'))?.count, 0);
  assert.equal((await page.answer('`'))?.count, 0);
});

test('an aborted reply notice stays grey and a provider failure stays red', async () => {
  for (const stop of ['aborted', 'error']) {
    const page = await findPage();
    page.open([{ seq: 0, revision: 0, at: 1, final: true, kind: 'assistant', stop, error: stop === 'aborted' ? 'This operation was aborted' : 'Provider failed', blocks: [{ type: 'thinking', text: 'Work' }] }]);
    page.settle(8);
    page.evaluate("window.testRun=(()=>{const walk=node=>runMarks.get(node)&&runMarks.get(openRun(node))||[...node.children].map(walk).find(Boolean);return walk(rowOf(0))})()");
    assert.equal(page.evaluate("window.testRun.steps.some(step=>step.label.classList.contains('ko-run-error'))"), stop === 'error', stop);
    assert.equal(page.evaluate("window.testRun.names.classList.contains('ko-run-error')"), stop === 'error', 'summary');
  }
});

test('find selects agent and job bodies in their earlier run owner DOM', async () => {
  const page = await findPage();
  const base = { revision: 0, at: 1, final: true };
  page.open([
    { ...base, seq: 0, kind: 'assistant', stop: 'stop', error: '', blocks: [{ type: 'thinking', text: 'Plan' }] },
    { ...base, seq: 1, kind: 'agent', direction: 'in', from: { name: 'worker' }, inbound: { form: 'report' }, text: { text: '**uniquereport**', cut: 0 } },
    { ...base, seq: 2, kind: 'job', job: { id: 'j', name: 'build', log: '/tmp/build.log', service: false }, event: { type: 'stream', batch: { text: 'uniquelog', cut: 0 }, omitted: 0, cut: false } },
  ]);
  page.settle(8);
  for (const [needle, key, seq] of [['uniquereport', '1:item', 1], ['uniquelog', '2:item', 2]] as const) {
    assert.deepEqual(await page.answer(needle), { index: 1, count: 1, loading: false });
    assert.equal(page.where().text, needle);
    Object.assign(page.app.context, { selectedNode: page.selection.node });
    assert.equal(page.evaluate(`rowOf(0).contains(selectedNode)&&!rowOf(${seq}).contains(selectedNode)&&transcript.ctx.openers.get('${key}').view.querySelector('.ko-run-body').contains(selectedNode)`), true);
    assert.equal(page.evaluate(`transcript.ctx.folds.get('run:0:item')&&transcript.ctx.folds.get('${key}')`), true);
  }
});

test('a match in a collapsed step opens it when current and keeps it open, and a non-current match stays closed', async () => {
  const page = await findPage();
  const tool = (id: string, result: string) => ({ type: 'tool', id, name: 'read', args: { text: '{"path":"/a"}' }, state: { type: 'done', error: false, result: { text: result, images: [] } } });
  const items = page.history({});
  items[4] = { ...items[4], blocks: [tool('a', 'needle one'), tool('b', 'needle two')] };
  page.open(items);
  page.settle(8);
  await page.answer('needle');
  const open = () => page.evaluate("JSON.stringify([transcript.ctx.folds.get('4:0'), transcript.ctx.folds.get('4:1'), transcript.ctx.folds.get('run:4:item')])");
  assert.equal(open(), '[true,null,true]');
  await page.answer('needle');
  assert.equal(open(), '[true,true,true]', 'the first step stays open after the cursor moved on');
});

test('a collapsed thinking step counts and renders its markdown when current', async () => {
  const page = await findPage();
  const items = page.history({});
  items[6] = { ...items[6], blocks: [{ type: 'thinking', text: 'deep **thought** here', redacted: false }] };
  page.open(items);
  page.settle(8);
  assert.deepEqual(await page.answer('thought'), { index: 1, count: 1, loading: false }, 'a thinking step counts once, in its body');
  assert.deepEqual([page.evaluate("transcript.ctx.folds.get('run:6:item')"), page.evaluate("transcript.ctx.folds.get('6:0')")], [true, true], 'the match opens the step and selects it in the body');
});

test('while history remains the answer is loading, and the count grows as older pages arrive', async () => {
  const page = await findPage();
  const requests: number[] = [];
  Object.assign(page.app.context, { rpc: async (_path: string, init?: { body?: string }) => { const before = Number(JSON.parse(init?.body ?? '{}').before); requests.push(before); const from = Math.max(0, before - 20); return { type: 'reset', epoch: 'a', from, more: from > 0, items: page.history({ [from + 2]: 'zyx hit' }, before).slice(from) }; } });
  page.open(page.history({}, 100).slice(60), true);
  page.settle(8);
  const first = await page.answer('zyx');
  assert.equal(first?.loading, true);
  for (let turn = 0; turn < 30 && (await page.answer('zyx'))?.loading; turn++) await page.settled();
  const done = await page.answer('zyx');
  assert.deepEqual([done?.loading, (done?.count ?? 0) > 0], [false, true]);
  assert.ok(requests.length >= 2);
});

test('Inbox find searches sparse thread candidates without a history request', async () => {
  const page = await findPage();
  const post = { ...unreadPost(A, 8), blocks: [{ type: 'text', text: 'sparse needle' }] };
  Object.assign(page.app.context, { records: idleTopicRecords(), post, rpc(path: string) {
    throw Error('Unexpected request: ' + path);
  } });
  page.evaluate("apply(records[0]);apply({type:'reset',epoch:'sparse',more:true,items:[]},[post]);renderDirty()");
  page.settle(8);
  const answer = await page.answer('sparse needle');
  assert.deepEqual([answer?.loading, answer?.count], [false, 1]);
});

test('an older request that makes no progress ends the find as an error and a job view has no hook answer', {timeout:5000}, async () => {
  const page = await findPage();page.evaluate('transcriptHistory.fill=()=>{}');let release:((value:object)=>void)|undefined;
  Object.assign(page.app.context, { rpc: () => new Promise(resolve=>{release=resolve}) });
  page.open(page.history({}, 100).slice(60), true);
  assert.equal((await page.answer('zyx'))?.loading, true);
  const coverage = 'JSON.stringify({covered:transcriptHistory.covered,more:transcriptHistory.more,pending:transcriptHistory.pending,epoch:harness.store.epoch})';
  const before = page.evaluate(coverage);
  const loaded=page.evaluate('transcriptHistory.earlier()');assert.ok(release);release({epoch:'a',from:60,more:true,items:[]});for(let i=0;i<20;i++){page.step(16);await page.settled()}await loaded;
  await assert.rejects(page.answer('zyx'), /Could not load earlier messages/, String(before) + ' ' + String(page.evaluate(coverage)));
  page.evaluate("state={...state,view:{...state.view,type:'job'}}");
  assert.equal(await page.answer('zyx'), null);
});

test('a match across bold text is located in the nodes that hold it, forward and backward', async () => {
  const page = await findPage();
  page.open(page.history({ 3: 'say bo**ld** now' }));
  page.settle(8);
  await page.answer('bold');
  assert.deepEqual([page.where().text, page.where().offset], ['say bo', 4]);
  await page.answer('bold', true);
  assert.deepEqual([page.where().text, page.where().offset], ['ld', 2]);
});

test('a match after a character that lowercases to two units lands on the right offset', async () => {
  const page = await findPage();
  page.open(page.history({ 3: 'İx' }));
  page.settle(8);
  await page.answer('x');
  assert.deepEqual([page.where().text, page.where().offset], ['İx', 1]);
  await page.answer('x', true);
  assert.equal(page.where().offset, 2);
});

test('a match in a live thinking step and a live fence opens them in the DOM', async () => {
  const page = await findPage();
  const items = page.history({});
  items[39] = { ...items[39], final: false, blocks: [{ type: 'thinking', text: 'first\nsecond\nthird **uniqueword**', redacted: false }, { type: 'text', text: '```\n' + Array.from({ length: 20 }, (_, line) => 'line ' + line).join('\n') + '\n```' }] };
  page.open(items);
  page.settle(8);
  await page.answer('uniqueword');
  const run = "rowOf(39).children[0].children[0]", step = run + ".children[1].children[0]";
  assert.deepEqual([page.evaluate(run + ".classList.contains('ko-run-open')"), page.evaluate(step + ".classList.contains('ko-run-open')"), page.evaluate(step + ".children[1].children.length > 0")], [true, true, true], 'the run, the step and its markdown are open');
  await page.answer('line 18');
  assert.equal(page.evaluate("[...rowOf(39).children].some(child => child.className.includes('folded'))"), false);
  assert.equal(page.pres.at(-1)?.classList.contains('folded'), false, 'the fence of the live row is open');
});

test('empty output steps disappear when their stream ends and stay absent on rebuild', async () => {
  const app = await page({ scroll: { positions: [] } }), evaluate = app.repl();
  for (const [type, text] of [['output', ''], ['output', ' \n\t'], ['thinking', ''], ['thinking', ' \n']]) {
    Object.assign(app.context, { outputText: text, blockType: type });
    assert.equal(evaluate(`JSON.stringify((()=>{const item={kind:'assistant',seq:39,final:false,stop:'',error:'',blocks:[{type:blockType,text:outputText,redacted:false}]};return [runParts(item).length,runParts({...item,blocks:[{...item.blocks[0],ended:1}]}).length,runParts({...item,final:true}).length]})())`), '[1,0,0]');
  }
  assert.equal(evaluate(`runParts({kind:'assistant',seq:39,final:true,stop:'stop',error:'',blocks:[{type:'output',text:'Model text'},{type:'thinking',text:'Plan',redacted:false},{type:'thinking',text:'',redacted:true}]}).length`), 3);
  const p = await findPage(), items = p.history({});
  items[39] = { ...items[39], blocks: [{ type: 'output', text: ' \n\t' }] };
  p.open(items); p.settle(8);
  assert.equal(p.evaluate("rowOf(39).querySelectorAll('.step').length"), 0);
});

test('find opens an output step and renders its Markdown body', async () => {
  const p = await findPage();
  const items = p.history({});
  items[39] = { ...items[39], blocks: [{ type: 'output', text: 'Output **uniqueword**\n\n```ts\n' + Array.from({ length: 19 }, (_, i) => 'const line' + i + ' = ' + i + ';').join('\n') + '\n```' }] };
  p.open(items); p.settle(8);
  assert.equal(p.evaluate("transcript.ctx.folds.get('39:0') === true"), false);
  await p.answer('uniqueword');
  assert.equal(p.evaluate("transcript.ctx.openers.get('39:0').view.classList.contains('ko-run-open')"), true);
  assert.match(p.html.join(''), /<strong>uniqueword<\/strong>/);
  assert.equal(p.pres.at(-1)?.classList.contains('folded'), true);
});

for (const target of [A, B]) test(`a post is prose in its own chat and a linked step elsewhere (${target})`, async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: target }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords().map(record => record.type === 'reset' ? { ...record, items: record.items.filter(item => item.seq !== 7) } : record) });
  evaluate(`for(const record of records)apply(record);apply({type:'item',item:{kind:'assistant',seq:8,revision:0,at:8,final:true,stop:'stop',error:'',blocks:[{type:'tool',id:'post',name:'post_message',args:{text:JSON.stringify({topic:'bbbbbbbb',message:'Posted **text**'}),cut:0},post:{type:'topic',topic:'bbbbbbbb'},state:{type:'done',error:false,result:{text:'Posted',cut:0,images:[]}}}]}});apply({type:'item',item:{kind:'assistant',seq:9,revision:0,at:9,final:true,stop:'stop',error:'',topic:'bbbbbbbb',post:{call:'post'},blocks:[{type:'text',text:'Posted **text**'}]}});apply({type:'item',item:{kind:'assistant',seq:10,revision:0,at:10,final:true,stop:'stop',error:'',topic:'aaaaaaaa',post:{call:'also'},blocks:[{type:'text',text:'Also in Alpha'}]}});renderDirty()`);
  assert.equal(evaluate("!!openStep('8:0')"), target === A);
  if (target === A) {
    assert.equal(evaluate("transcript.ctx.openers.get('8:0').view.querySelector('.post-name')?.textContent"), 'Beta');
    assert.equal(evaluate("transcript.ctx.texts.has('8:0:post')"), false, 'a closed post has no rendered Markdown');
    const name = evaluate("transcript.ctx.openers.get('8:0').view.querySelector('.post-name')");
    assert.equal(evaluate("fixtureSegments(8).some(segment=>segment.text==='post to Beta')"), true);
    evaluate("applyState({...state,topics:state.topics.map(row=>row.id==='bbbbbbbb'?{...row,name:'Renamed'}:row)});renderDirty()");
    assert.equal(evaluate("transcript.ctx.openers.get('8:0').view.querySelector('.post-name')"), name, 'a rename keeps the label node');
    assert.equal(evaluate("fixtureSegments(8).some(segment=>segment.text==='post to Renamed')"), true);
    assert.equal(await evaluate("Promise.resolve(finder.text()).then(text=>text.includes('post to Renamed'))"), true);
    evaluate("transcript.ctx.openers.get('8:0').view.querySelector('.post-name').onclick({preventDefault(){},stopPropagation(){}})");
    assert.equal(evaluate('activeTopic()'), B);
  } else assert.equal(evaluate(`harness.view({type:'topic',topic:${JSON.stringify(target)}}).items.has(9)`), true);
  if (target === B) assert.equal(evaluate("keysOf(9).join()"), 't9.0');
  evaluate("applyState({...state,topics:state.topics.filter(row=>row.id!=='bbbbbbbb'),merged:[['bbbbbbbb','aaaaaaaa']]});renderDirty()");
  assert.equal(evaluate("harness.store.items.get(8).blocks[0].post.topic"), A);
  assert.equal(evaluate("harness.view({type:'topic',topic:A}).items.get(8).blocks[0].type"), 'text');
  assert.equal(evaluate("harness.view({type:'topic',topic:A}).items.get(8).blocks[0].text"), '');
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:A})"), true);
});

for (const named of [false, true]) test(`a failed post stays a step in the turn’s chat (plain name ${named})`, async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords().map(record => record.type === 'reset' ? { ...record, items: record.items.filter(item => item.seq !== 7) } : record), named });
  evaluate(`for(const record of records)apply(record);apply({type:'item',item:{kind:'assistant',seq:8,revision:0,at:8,final:true,stop:'stop',error:'',blocks:[{type:'tool',id:'post',name:'post_message',args:{text:JSON.stringify({message:'Not posted'}),cut:0},post:named?{type:'name',name:'ffffffff'}:{type:'topic',topic:'bbbbbbbb'},state:{type:'done',error:true,result:{text:'Cannot post',cut:0,images:[]}}}]}});renderDirty()`);
  assert.equal(evaluate("!!openStep('8:0')"), true);
  assert.equal(evaluate("transcript.ctx.openers.get('8:0').view.querySelector('.post-name').textContent"), named ? 'ffffffff' : 'Beta');
  assert.equal(evaluate("transcript.ctx.openers.get('8:0').view.querySelector('.post-name').tagName"), named ? 'SPAN' : 'A');
  assert.equal(evaluate("transcript.ctx.openers.get('8:0').view.querySelector('.post-step').classList.contains('ko-run-error')"), true);
});

test('an obsolete find never collapses the selection and answers cancelled', async () => {
  const page = await findPage();
  page.open(page.history({ 3: 'alpha here', 9: 'zeta there' }));
  page.settle(8);
  const first = page.find('alpha').then(value => value);
  const second = page.answer('zeta');
  const stale = JSON.parse(JSON.stringify(await first));
  assert.deepEqual(stale, { cancelled: true });
  assert.deepEqual(await second, { index: 1, count: 1, loading: false });
  assert.equal(page.selection.collapses, 1);
  const third = page.find('alpha');
  page.evaluate('window.__koFindCancel()');
  for (let turn = 0; turn < 10; turn++) { page.step(16); await page.settled(); }
  assert.deepEqual(JSON.parse(JSON.stringify(await third)), { cancelled: true });
  assert.equal(page.selection.collapses, 1, 'a closed bar leaves the selection');
  const reset = page.find('alpha');
  page.evaluate("apply({type:'reset',epoch:'b',more:false,items:[]})");
  for (let turn = 0; turn < 10; turn++) { page.step(16); await page.settled(); }
  assert.deepEqual(JSON.parse(JSON.stringify(await reset)), { cancelled: true });
});

async function selectionPage() {
  const page = await findPage();
  const { app, evaluate } = page;
  type Pick = { rangeCount: number; isCollapsed: boolean; whole: boolean; startContainer?: unknown; endContainer?: unknown };
  const selection: Pick & { containsNode(node: unknown): boolean; getRangeAt(): { startContainer: unknown; endContainer: unknown; cloneContents(): unknown } } = { rangeCount: 0, isCollapsed: true, whole: false, containsNode() { return this.whole; }, getRangeAt() { return { startContainer: this.startContainer, endContainer: this.endContainer, cloneContents: () => list.cloneNode(true) }; } };
  Object.assign(app.context, { getSelection: () => selection });
  const list = app.context.document.getElementById('items');
  Object.assign(list, { compareDocumentPosition: (other: unknown) => other instanceof app.context.Node && list.contains(other) ? 20 : 4 });
  const leaf = (seq: number) => evaluate(`rowOf(${seq}).children[0].children[0] ?? rowOf(${seq}).children[0]`);
  const fire = () => app.listeners.get('selectionchange')?.({});
  const set = (start: unknown, end: unknown, whole = false) => { Object.assign(selection, { rangeCount: 1, isCollapsed: false, whole, startContainer: start, endContainer: end }); fire(); };
  const select = (from: number, to: number) => set(leaf(from), leaf(to));
  const selectAll = () => set(leaf(page.seqs()[0]), leaf(page.seqs().at(-1) ?? 0), true);
  const collapse = () => { Object.assign(selection, { rangeCount: 1, isCollapsed: true }); fire(); };
  const copy = () => { const written: Record<string, string> = {}; let prevented = false; app.listeners.get('copy')?.({ preventDefault() { prevented = true; }, clipboardData: { setData(type: string, value: string) { written[type] = value; } } }); return { written, prevented }; };
  return { ...page, selection, select, selectAll, set, leaf, collapse, copy };
}

test('a row inside a selection stays mounted when the window moves, and a collapse releases it', async () => {
  const page = await selectionPage();
  page.open(page.rows(0, 300));
  page.settle(8);
  page.reader(1500);
  page.settle(8);
  const near = page.seqs();
  const [low, high] = [near[1], near[3]];
  page.select(low, high);
  page.reader(0);
  page.settle(8);
  const kept = page.seqs();
  for (let seq = low; seq <= high; seq++) assert.ok(kept.includes(seq), 'row ' + seq + ' is pinned');
  assert.ok(kept.includes(0), 'and the viewport rows are mounted');
  page.collapse();
  page.settle(8);
  assert.ok(!page.seqs().includes(low) && !page.seqs().includes(high), 'a collapse releases the rows');
});

test('a pinned selection, the window and the live tail are three mounted ranges', async () => {
  const page = await selectionPage();
  page.evaluate("state={...state,turn:{since:1700000000000,from:0,topics:[]}}");
  page.open(page.rows(0, 300));
  page.deliver(page.reveal(300, 'tail'));
  page.settle(8);
  page.reader(1500);
  page.settle(8);
  const near = page.seqs();
  page.select(near[1], near[2]);
  page.reader(0);
  page.settle(8);
  assert.ok(page.seqs().includes(300) && page.seqs().includes(0) && page.seqs().includes(near[1]));
  assert.equal(page.evaluate("transcript.layout.total + transcript.last.origin + parseFloat(getComputedStyle(element('gauge')).paddingBottom)"), page.evaluate("element('scroll').scrollHeight"), 'the table and the layout agree');
});

test('Select All never pins the rows between the window and a distant tail', async () => {
  const page = await selectionPage();
  page.evaluate("state={...state,turn:{since:1700000000000,from:0,topics:[]}}");
  page.open(page.rows(0, 300));
  page.deliver(page.reveal(300, 'tail'));
  page.settle(8);
  page.reader(0);
  page.settle(8);
  page.selectAll();
  page.settle(8);
  assert.ok(page.seqs().length < 60, 'mounted ' + page.seqs().length);
});

test('a selection that leaves the transcript pins the rows where it meets it, and one inside the composer pins nothing', async () => {
  const page = await selectionPage();
  page.open(page.rows(0, 300));
  page.settle(8);
  page.reader(1500);
  page.settle(8);
  const near = page.seqs();
  page.set(page.leaf(near[1]), page.app.prompt());
  page.reader(0);
  page.settle(8);
  for (const seq of [near[1], near[2], near[near.length - 1]]) assert.ok(page.seqs().includes(seq), 'row ' + seq + ' stays between the start and the last row that was mounted');
  page.collapse();
  page.settle(8);
  page.set(page.app.prompt(), page.app.prompt());
  page.settle(8);
  assert.ok(page.seqs().length < 40 && !page.seqs().includes(near[1]), 'a composer selection pins nothing');
});

test('Select All is derived from the selection at copy time, in the menu and the key alike', async () => {
  const page = await selectionPage();
  page.open(page.history({ 3: 'bold **word** here' }, 60));
  page.settle(8);
  assert.equal(page.copy().prevented, false, 'no selection, native copy');
  page.selectAll();
  const whole = page.copy();
  assert.equal(whole.prevented, true);
  const text = whole.written['text/plain'] ?? '';
  assert.deepEqual([text.startsWith('filler 0\n\nfiller 1'), text.includes('bold **word** here'), text.includes('filler 59'), text.split('\n\n').length], [true, true, true, 60]);
  page.set(page.leaf(page.seqs()[1]), page.leaf(page.seqs().at(-1) ?? 0));
  assert.equal(page.copy().prevented, false, 'a keyboard adjustment that drops the first row is a native copy');
  page.collapse();
  assert.equal(page.copy().prevented, false);
});

test('whole copy claims the clipboard and whole quote checks the draft before a lazy export returns', async () => {
  const page = await selectionPage(), { app, evaluate } = page;
  const reads: (() => void)[] = [], written = Promise.withResolvers<string>();
  let writes = 0;
  Object.assign(app.context, { Blob, ClipboardItem: class { readonly data: { 'text/plain': Promise<Blob>; 'text/html': Promise<Blob> }; constructor(data: { 'text/plain': Promise<Blob>; 'text/html': Promise<Blob> }) { this.data = data; } },
    navigator: { clipboard: { write: async ([item]: { data: { 'text/plain': Promise<Blob>; 'text/html': Promise<Blob> } }[]) => {
      writes++; await item.data['text/html']; written.resolve(await (await item.data['text/plain']).text());
    } } }, rpc: async (path: string, init: { body: string }) => {
      assert.equal(path, '/runs'); const body = JSON.parse(init.body); assert.equal(body.type, 'copy');
      assert.deepEqual(body.refs, [{ seq: 1, revision: 1 }]);
      await new Promise<void>(resolve => reads.push(resolve));
      return { type: 'copy', epoch: body.epoch, groups: [[{ seq: 1, text: 'Private detail' }]] };
    } });
  Object.assign(page.selection, { removeAllRanges: page.collapse });
  Object.assign(app.context.window, { getSelection: () => page.selection });
  page.open([{ kind: 'user', seq: 0, at: 0, revision: 1, final: true, text: 'Question', images: [], attachments: [] },
    { kind: 'work', seq: 1, through: 1, id: 0, at: 1, revision: 1, final: true, role: 'work', summary: { failed: false, aborted: false } }]);
  page.settle(8); page.selectAll();
  assert.equal(page.copy().prevented, true); assert.equal(writes, 1);
  reads.shift()?.(); assert.equal(await written.promise, 'Question\n\nPrivate detail');
  page.selectAll(); evaluate("editor.setText('draft');quoteSelection()");
  assert.equal(reads.length, 1); reads.shift()?.(); await page.settled();
  assert.equal(evaluate('editor.text()'), 'draft\n\n> Question\n>\n> Private detail\n\n');
  page.selectAll(); evaluate("quoteSelection();editor.setText('changed')");
  assert.equal(reads.length, 1); reads.shift()?.(); await page.settled();
  assert.equal(evaluate('editor.text()'), 'changed');
  assert.equal(evaluate("runAt(1).querySelector('.step')"), undefined);
});

test('stop keeps its original topic through a same-view topic switch', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate('for(const record of records)apply(record);applyState({...state,turn:{since:0,from:0,topics:[]}})');
  let release: ((response: object) => void) | undefined;
  const calls: { topic?: string }[] = [];
  Object.assign(app.context, { rpc: async (path: string, options: { body: string }) => {
    calls.push(JSON.parse(options.body));
    return path === '/abort' ? {} : new Promise(resolve => { release = resolve; });
  } });
  const pending = evaluate('stop()');
  assert.ok(release);
  evaluate('window.topicsShown.onShow("bbbbbbbb")');
  release({ steering: [{ topic: A, text: 'Restored A', attachments: [] }], followUp: [] }); await pending;
  assert.equal(calls.length, 2);
  assert.equal(calls[0].topic, A);
  assert.equal(evaluate('editor.text()'), '');
  assert.equal(evaluate("draftText(draftKey({type:'topic',topic:'aaaaaaaa'}))"), 'Restored A');
});

test('topic drag moves user rows and peer inputs but does not move child reports', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords().map(record => record.type === 'reset' ? { ...record, items: record.items.filter(item => item.seq !== 7) } : record) });
  evaluate('for(const record of records)apply(record);renderDirty()');
  const calls: unknown[] = [];
  Object.assign(app.context, { rpc: async (path: string, options: { body: string }) => { calls.push([path, JSON.parse(options.body)]); return {}; } });
  evaluate(`window.topicsShown.onDrag('bbbbbbbb');element('items').ondrop({target:rowOf(0),preventDefault(){}})`);
  assert.deepEqual(calls, [['/topicsTurn', { sessionId: session, epoch: 'topics', seq: 0, topic: B }]]);
  evaluate(`window.topicsShown.onDrag('aaaaaaaa');element('items').ondrop({target:rowOf(0),preventDefault(){throw Error('same topic')}});put({kind:'agent',seq:8,revision:0,at:1,final:true,direction:'in',from:{name:'parent'},text:{text:'Report',cut:0},inbound:{form:'report',relation:'child'}});window.topicsShown.onDrag('bbbbbbbb');element('items').ondrop({target:openStep('8:item'),preventDefault(){throw Error('agent row')}})`);
  assert.equal(calls.length, 1);
  evaluate(`put({kind:'agent',seq:9,revision:0,at:1,final:true,starts:true,movable:true,topic:'aaaaaaaa',direction:'in',from:{name:'peer'},text:{text:'Peer input',cut:0},inbound:{form:'message',relation:'sibling'}});window.topicsShown.onDrag('bbbbbbbb');element('items').ondrop({target:openStep('9:item'),preventDefault(){}})`);
  assert.deepEqual(calls.at(-1), ['/topicsTurn', { sessionId: session, epoch: 'topics', seq: 9, topic: B }]);
  evaluate(`put({kind:'work',role:'start',seq:11,through:11,id:11,revision:0,at:1,final:true,topic:'aaaaaaaa',summary:{failed:false,aborted:false}});window.topicsShown.onDrag('bbbbbbbb');element('items').ondrop({target:rowOf(11),preventDefault(){throw Error('fixed delivery')}})`);
  assert.equal(calls.length, 2);
});



for (const topic of [A, B]) test(`saved topic ${topic} projects its chat and queue with the shared dialog`, async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: topic }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: scenarios.topics('/tmp/topics-fixture').open });
  const result = JSON.parse(String(evaluate(`for(const record of records)apply(record);renderDirty();JSON.stringify({order:orderOf(),queue:transcript.view.rows.filter(row=>row.kind==='waiting').map(row=>({kind:row.mode,text:row.prompt.text})),blocked:composerBlocked()})`)));
  assert.deepEqual(result.order, topic === A ? [0,1,2,6,7] : [3,4,7]);
  assert.equal(result.blocked, true);
  assert.deepEqual(result.queue.map((row: { kind: string; text: string }) => [row.kind,row.text]), [['steer', topic === A ? 'Alpha steering' : 'Beta queued']]);
});

for (const dropFirst of [true,false]) test(`taking back an unmarked topic appends its draft in either publication order (${dropFirst})`, async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for(const record of records)apply(record.type==='reset'?{...record,items:record.items.filter(item=>item.kind!=='user'||item.topic!=='bbbbbbbb')}:record);editor.setText('Existing draft')`);
  const drop = () => evaluate('applyState({...state,topics:state.topics.filter(row=>row.id!=="bbbbbbbb"),queue:{steering:[],followUp:[]}})');
  Object.assign(app.context, { rpc: async () => { if(dropFirst)drop();return { steering: [{ topic: B,text:'Taken back',attachments:[] }], followUp: [] }; } });
  await evaluate('takeBack()'); if(!dropFirst)drop();
  assert.equal(evaluate("topics.shown().type===\u0027all\u0027"), true);
  assert.equal(evaluate('editor.text()'), 'Existing draft\n\nTaken back');
});

for (const topic of [A,B]) test(`command precedence and queue take-back use the shown chat ${topic}`, async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: topic }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for(const record of records)apply(record);applyState({...state,turn:{since:0,from:0,topics:[]},bash:[{id:'command',topic:'bbbbbbbb',phase:'running',command:'echo wait',excludeFromContext:false,started:1,output:{text:'',cut:0}}]})`);
  const requests: { path: string; topic?: string; target?: string }[] = [];
  Object.assign(app.context, { rpc: async (path: string, options: { body: string }) => { requests.push({ path, ...JSON.parse(options.body), sessionId: undefined });return path==='/queueClear'?{steering:[],followUp:[]}:{}; } });
  await evaluate('stop()');
  assert.deepEqual(requests.map(({path,target,topic})=>({path,...(target?{target}:{}),...(topic?{topic}:{})})), topic===B ? [{path:'/abort',target:'command'}] : [{path:'/queueClear',topic:A},{path:'/abort',target:'turn'}]);
});

for (const topic of [A,B]) test(`session-wide provider errors remain red in chat ${topic}`, async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: topic }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for(const record of records)apply(record.type==='reset'?{...record,items:[{kind:'user',topic:'aaaaaaaa',seq:0,revision:0,at:1,final:true,text:'A',images:[],attachments:[]},{kind:'user',topic:'bbbbbbbb',seq:1,revision:0,at:1,final:true,text:'B',images:[],attachments:[]},{kind:'user',seq:2,revision:0,at:2,final:true,text:'Session prompt',images:[],attachments:[]},{kind:'assistant',seq:3,revision:0,at:3,final:true,stop:'stop',error:'',blocks:[{type:'thinking',text:'Session work'}]},{kind:'assistant',seq:4,revision:0,at:4,final:true,stop:'error',error:'Provider failed',blocks:[]}]}:record);renderDirty()`);
  evaluate('openRun(runAt(3))');
  assert.equal(evaluate('rowOf(3).querySelector(".notice")?.classList.contains("ko-run-error")'),true);
  assert.equal(evaluate('rowOf(3).querySelector(".notice")?.textContent'),'Provider failed');
});

test('a message retopic keeps its cursor and session run without a visible metadata row', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for(const record of records)apply(record);renderDirty();window.beforeRun=runOwnerIn(harness.view({type:'topic',topic:A}),sourceKey({kind:'item',seq:7}));apply({type:'item',item:{kind:'retopic',seq:8,revision:0,at:1,final:true,ranges:[[0,0]],topic:'bbbbbbbb'}});renderDirty()`);
  assert.equal(evaluate('activeCursor()?.after'),8); assert.equal(evaluate(`harness.view({type:'topic',topic:A}).items.has(8)`),false);
  assert.equal(evaluate('harness.store.items.get(0).topic'),'bbbbbbbb');
  assert.equal(evaluate(`JSON.stringify(runOwnerIn(harness.view({type:'topic',topic:A}),sourceKey({kind:"item",seq:7})))===JSON.stringify(window.beforeRun)`),true);
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:A})"), true);
});

test('a stop finishing take-back after a view change does not touch the new view', async () => {
  const app=await page();
  const result=JSON.parse(await app.run(`(async()=>{${views}
    show(root,a);apply({...state,type:'state',turn:{since:0,from:0},view:{...state.view,type:'subagent'}});
    let release,entered;const held=new Promise(resolve=>release=resolve),started=new Promise(resolve=>entered=resolve);
    callApi=async(path,body)=>{calls.push([path,body]);if(path==='/queueClear'){entered();await held}return {steering:[],followUp:[]}};
    const stopping=stop();await started;show(root);editor.setText('New view draft');release();await stopping;
    return JSON.stringify({calls:calls.map(call=>call[0]),draft:editor.text()});
  })()`));
  assert.deepEqual(result,{calls:['/queueClear','/abort'],draft:'New view draft'});
});

for (const post of [false, true]) for (const focused of [true, false]) test(`a short topic acknowledges visible unread rows only while focused (${focused}, post ${post})`, async () => {
  const user = (seq: number): WireItem => ({ kind: 'user', seq, revision: 0, at: seq, final: true, text: 'User ' + seq, images: [], attachments: [] });
  const p = await flowPage(); p.monitor.enabled = false;
  p.evaluate("element('scroll').clientHeight=1000");
  Object.assign(p.app.context, { records: idleTopicRecords().map(record => record.type === 'state' && 'topics' in record ? { ...record, topics: record.topics.filter(t => t.id === A || t.id === B) } : record.type === 'reset' ? { ...record, items: [{ ...user(0), topic: A }, { ...user(1), topic: B }] } : record) });
  p.evaluate("for(const record of records)apply(record);showTopic('aaaaaaaa')"); p.settle();
  p.focus(focused);
  if (post) {
    p.pad.value = 1000;
    p.evaluate("(()=>{const create=document.createElement;document.createElement=tag=>{const node=create(tag),rect=node.getBoundingClientRect.bind(node);node.getBoundingClientRect=()=>{const owner=node.parentElement;if(node.matches('.msg')&&owner?.dataset.seq==='8'){const box=owner.getBoundingClientRect();return {...box,top:box.top+(owner.querySelector('.ko-unread')?30:0)}}return rect()};return node}})()");
  }
  p.add(post ? { kind: 'assistant', seq: 8, revision: 0, at: 8, final: true, topic: B, post: { call: 'post' }, stop: 'stop', error: '', blocks: [{ type: 'text', text: 'Post into Beta' }] } : { ...user(8), topic: B }); p.settle();
  assert.equal(p.evaluate("window.topicsShown.rows.find(row=>row.id==='aaaaaaaa').unread"), 0);
  if (post) p.evaluate("apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'bbbbbbbb',at:0,count:1,first:8,newest:8}]});renderDirty()");
  const status = () => p.evaluate("unreadRow(8)");
  const badge = () => p.evaluate("window.topicsShown.rows.find(row=>row.id==='bbbbbbbb').unread");
  assert.equal(badge(), post ? 1 : 0);
  p.evaluate("showTopic('bbbbbbbb')"); p.settle();
  assert.equal(p.evaluate('!!switching'), false, String(p.evaluate("JSON.stringify({mode:transcript.scroll.mode,divider:transcript.ledger.line})")));
  assert.equal(p.evaluate("!!element('items').querySelector('.ko-unread')"), post);
  assert.equal(p.evaluate('shownTop(8)>=0&&shownTop(8)<transcript.last.viewport'), true);
  if (!focused) {
    assert.equal(status(), post); assert.equal(badge(), post ? 1 : 0);
    p.focus(true); p.settle();
  }
  assert.equal(status(), false);
  assert.equal(badge(), 0);
  assert.equal(p.evaluate('transcript.scroll.mode.kind'), post ? 'reader' : 'following');
  if (!post) return;
  p.reader(100); p.settle();
  const contentTop = () => Number(p.evaluate("(()=>{const view=rowOf(8);return (view.querySelector('.msg')??view).getBoundingClientRect().top})()"));
  assert.equal(p.evaluate('shownTop(8)'), contentTop(), 'Assistant no-row lookup names its own content');
  const before = contentTop();
  p.evaluate("showTopic('aaaaaaaa')"); p.settle();
  p.evaluate("showTopic('bbbbbbbb')"); p.settle();
  assert.equal(p.evaluate('!!switching'), false, 'A saved divider anchor resolves to its message on the next visit');
  assert.equal(contentTop(), before, 'The message content keeps its screen position after the divider ends');
});

const unreadPost = (topic: typeof A, seq: number): WireItem => ({ kind: 'assistant', seq, revision: 0, at: seq, final: true, topic, post: { call: 'reply-' + seq }, stop: 'stop', error: '', blocks: [{ type: 'text', text: 'Post ' + seq }] });

test('a server unread reply outside the window lands with a line and survives reload without a ledger', async () => {
  const records = idleTopicRecords().flatMap<PageRecord>(record => record.type === 'reset' ? [
    { type: 'unread', epoch: record.epoch, topics: [{ topic: B, at: 0, count: 1, first: 1, newest: 1 }] },
    { ...record, more: true, items: record.items.map(item => ({ ...item, seq: item.seq + 20, ...(item.kind === 'work' && { through: item.through + 20 }) })) },
  ] : [record]);
  const snapshot = records.find(record => record.type === 'reset'); assert.ok(snapshot);
  const epoch = snapshot.epoch;
  async function open(saved: unknown) {
    const app = await page(saved, 'raw'), evaluate = app.repl();
    app.context.document.hasFocus = () => false;
    Object.assign(app.context, { records, rpc: async () => ({ epoch, from: 1, more: false, items: [unreadPost(B, 1)] }) });
    evaluate(`const rowsCall=calls.rows; window.historyRequests=[];
      calls.rows=(request,signal)=>{window.historyRequests.push(request);return rowsCall(request,signal)};
      element('scroll').clientHeight=120;for(const record of records){apply(record);if(record.type==='state')renderDirty()}renderDirty()`);
    await new Promise<void>(resolve => setImmediate(resolve));
    evaluate('renderDirty()');
    await new Promise<void>(resolve => setImmediate(resolve));
    evaluate('renderDirty()');
    const landing = () => String(evaluate("JSON.stringify({last:transcript.last,mode:transcript.scroll.mode,loading:transcriptHistory.pending,seqs:[...harness.store.items.keys()],line:transcript.ledger.line})"));
    assert.equal(evaluate('transcript.scroll.mode.kind'), 'reader', landing());
    assert.equal(evaluate('transcript.scroll.mode.anchor.seq'), 1, landing());
    assert.equal(evaluate('shownTop(1)>=0&&shownTop(1)<=transcript.last.lead'), true, landing());
    assert.equal(evaluate(`window.historyRequests.some(request=>request.type==='page' && request.scope.type==='topic' && request.scope.topic===B
      && request.before===harness.reset().lists.find(list=>list.scope.type==='topic' && list.scope.topic===B).from)`), true,
      String(evaluate('JSON.stringify(window.historyRequests)')));
    assert.equal(evaluate("transcript.view.rows.find(row=>row.kind==='unread')?.seq"), 1, String(evaluate("JSON.stringify({seqs:[...harness.store.items.keys()],line:transcript.ledger.line,mode:transcript.scroll.mode})")));
    assert.equal(evaluate("window.topicsShown.rows.find(row=>row.id==='bbbbbbbb').unread"), 1);
    assert.equal(evaluate("'ledger' in transcript.memory()"), false);
    return JSON.parse(String(evaluate('JSON.stringify({scroll:transcript.memory(),since:[],topics:[[state.sessionId,topics.shown()]]})')));
  }
  await open(await open({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }));
});

test('Reading Inbox does not report a read; sending opens the topic before placing the reply', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  const records = idleTopicRecords().flatMap<PageRecord>(record => record.type === 'reset' ? [
    { type: 'unread', epoch: record.epoch, topics: [{ topic: A, at: 0, count: 2, first: 1, newest: 2 }, { topic: B, at: 0, count: 1, first: 3, newest: 3 }] },
    { ...record, items: [unreadPost(A, 1), unreadPost(A, 2), unreadPost(B, 3)] },
  ] : [record]);
  Object.assign(app.context, { records });
  evaluate(`window.calls=[];callApi=async(path,body)=>{window.calls.push([path,body]);return path==='/prompt'?new Promise(resolve=>{window.finish=resolve}):{}};
    for(const record of records)apply(record);renderDirty();focusReply(A);inline.setText('Thanks')`);
  assert.equal(evaluate("window.calls.some(([path])=>path==='/seen')"), false);
  assert.equal(evaluate("topics.shown().type"), 'all');
  evaluate("window.reply=send(activeBinding());renderDirty()");
  assert.equal(evaluate('activeTopic()'), A);
  assert.equal(evaluate('bottomEditor.hasFocus()'), true);
  assert.equal(evaluate("transcript.view.rows.some(row=>row.kind==='reply')"), false);
  assert.equal(evaluate("window.calls.find(([path])=>path==='/prompt')[1].topic"), A);
  evaluate("window.finish({disposition:'started'})");
  await evaluate('window.reply');
});

for (const action of ['button', 'message mark', 'reply mark']) {
  test('Inbox marks a thread read from its ' + action, async () => {
    const app = await page(undefined, 'raw'), evaluate = app.repl();
    const newest = unreadPost(A, 10);
    Object.assign(app.context, { records: idleTopicRecords(), newest, posts: [unreadPost(B, 8), unreadPost(A, 9), ...(action === 'button' ? [] : [newest])] });
    evaluate(`for(const record of records)apply(record);
      topicsView.row=id=>window.topicsShown?.rows.find(row=>row.id===id);
      for(const item of posts)apply({type:'item',item});
      apply({type:'unread',epoch:transcript.epoch,topics:[{topic:A,at:0,count:2,first:9,newest:10},{topic:B,at:0,count:1,first:8,newest:8}]});
      element('scroll').clientHeight=400;renderDirty();
      window.controls=id=>transcript.rowEl('title:'+id)?.querySelector('.ko-topic-group').children.slice(1).map(node=>node.getAttribute('aria-label')||node.children[0]?.textContent||node.textContent).join(',');
      window.order=transcript.view.threads.map(thread=>thread.topic).join();
      window.reports=[];callApi=async(path,body)=>{if(path==='/seen'){window.reports.push(body);return new Promise(()=>{})}return {}};`);
    const key = (key: string) => {
      app.listeners.get('keydown')?.({ key, target: app.context.document.activeElement, preventDefault() {} });
      evaluate('renderDirty()');
    };
    if (action === 'button') {
      assert.equal(evaluate('window.controls(A)'), 'Alpha,2,Archive Alpha,Mark Alpha read');
      assert.equal(evaluate('window.controls("cccccccc")'), 'Gamma,Archive Gamma');
      evaluate("topicsView.row=()=>undefined;transcript.refresh();renderDirty()");
      assert.equal(evaluate('window.controls(A)'), 'Alpha,2,Mark Alpha read');
      assert.equal(evaluate(`(()=>{let stopped=false;transcript.rowEl('title:'+A).querySelector('.ko-title-act').onclick({stopPropagation(){stopped=true}});renderDirty();return stopped})()`), true);
    } else {
      evaluate("bottomEditor.focus()"); key('m');
      evaluate("document.body.focus()"); key('m');
      assert.equal(evaluate("window.reports.length"), 0);
      assert.equal(evaluate("transcript.setMark({key:'reply:cccccccc'})"), true);
      key('m');
      assert.equal(evaluate("window.reports.length"), 0);
      const marked = action === 'reply mark' ? 'reply:' + A : String(evaluate("transcript.view.rows.find(row=>row.kind==='text'&&row.item===9).key"));
      assert.equal(evaluate(`transcript.setMark({key:${JSON.stringify(marked)}})`), true);
      key('M');
      assert.equal(evaluate("markedRow()?.dataset.key"), action === 'reply mark' ? marked : evaluate("transcript.view.rows.find(row=>row.kind==='text'&&row.item===10).key"));
    }
    assert.deepEqual(JSON.parse(String(evaluate('JSON.stringify(window.reports)'))), [{ sessionId: session, topics: [{ topic: A, at: 10 }] }]);
    assert.equal(evaluate("allTopics() && transcript.view.threads.map(thread=>thread.topic).join()===window.order"), true);
    if (action === 'button') evaluate("apply({type:'item',item:newest});renderDirty()");
    assert.equal(evaluate("window.topicsShown.rows.find(row=>row.id===A).unread"), 0);
    assert.equal(evaluate("transcript.view.rows.filter(row=>row.kind==='text').map(row=>row.item+':'+row.preview.type).join()"), '10:read,8:unread');
    assert.equal(evaluate("window.controls(A).includes('Mark Alpha read')"), false);
  });
}

test('a second client clears the widget count and Latest number but not the line', async () => {
  const p = await flowPage(); p.monitor.enabled = false;
  Object.assign(p.app.context, { records: idleTopicRecords() });
  p.evaluate("for(const record of records)apply(record);showTopic('bbbbbbbb')"); p.settle();
  p.focus(false);
  p.evaluate("element('scroll').clientHeight=dockHeight+100");
  p.pad.value = 1000; p.settle(); p.reader(0);
  for (const seq of [90, 91]) p.add(unreadPost(B, seq));
  p.evaluate("apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'bbbbbbbb',at:0,count:2,first:90,newest:91}]})"); p.settle();
  const count = () => p.evaluate("window.topicsShown.rows.find(row=>row.id==='bbbbbbbb').unread");
  assert.equal(count(), 2);
  assert.equal(p.latest(), '↓ 2 new,true');
  assert.equal(p.evaluate("transcript.ledger.line.seq"), 90);
  p.evaluate("apply({type:'unread',epoch:harness.store.epoch,topics:[]});renderDirty()");
  assert.equal(count(), 0);
  assert.equal(p.latest(), '↓ Latest,true');
  assert.equal(p.evaluate("transcript.ledger.line.seq"), 90);
});

test('query restoration does not report reads from the topics it hides', async () => {
  const app = await page(null, 'raw');
  app.context.location.search = new URLSearchParams({ session: '/saved', topic: B }).toString();
  const evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords(), post: unreadPost(A, 8) });
  evaluate(`window.koaFocused=true;window.requests=[];callApi=async(path,body)=>{window.requests.push([path,body]);return {}};
    for(const record of records)apply(record.type==='state'?{...record,sessionFile:'/saved'}:record);apply({type:'item',item:post});apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'aaaaaaaa',at:0,count:1,first:8,newest:8}]});
    transcript.input({type:'latest'});renderDirty();renderDirty()`);
  assert.equal(evaluate('activeTopic()'), B);
  assert.deepEqual(JSON.parse(String(evaluate('JSON.stringify(window.requests)'))), []);
  assert.equal(evaluate("window.topicsShown.rows.find(row=>row.id==='aaaaaaaa').unread"), 1);
});

test('a read confirmed by the host does not mask unread posts after a merge', async () => {
  const p = await flowPage(); p.monitor.enabled = false;
  Object.assign(p.app.context, { records: idleTopicRecords() });
  p.evaluate("for(const record of records)apply(record);showTopic('bbbbbbbb');window.reports=[];callApi=async(path,body)=>{if(path==='/seen')window.reports.push(body);return {}}");
  p.add(unreadPost(B, 20)); p.settle();
  p.evaluate("apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'bbbbbbbb',at:0,count:1,first:20,newest:20}]});transcript.input({type:'latest'});renderDirty()");
  await p.settled();
  assert.deepEqual(JSON.parse(String(p.evaluate('JSON.stringify(window.reports)'))), [{ sessionId: session, topics: [{ topic: B, at: 20 }] }]);
  p.focus(false);
  p.evaluate('renderDirty()');
  assert.equal(p.evaluate('unreadRow(20)'), false);
  assert.equal(p.evaluate("window.topicsShown.rows.find(row=>row.id==='bbbbbbbb').unread"), 0);
  assert.equal(p.evaluate('window.reports.length'), 1);
  p.evaluate("apply({type:'unread',epoch:harness.store.epoch,topics:[]});apply({...state,merged:[['aaaaaaaa','bbbbbbbb']],topics:state.topics.filter(row=>row.id!=='aaaaaaaa')});apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'bbbbbbbb',at:10,count:1,first:20,newest:20}]});renderDirty()");
  assert.equal(p.evaluate("window.topicsShown.rows.find(row=>row.id==='bbbbbbbb').unread"), 1);
});

for (const first of ['is not sent', 'is refused'] as const) test(`a read mark that ${first} before koa is ready goes out once at ready, with the newest time`, async () => {
  const p = await flowPage(); p.monitor.enabled = false;
  Object.assign(p.app.context, { records: idleTopicRecords(), RpcError });
  p.evaluate(`for(const record of records)apply(record);showTopic('bbbbbbbb');window.reports=[];
    callApi=async(path,body)=>{if(path!=='/seen')return {};window.reports.push(body);if(window.starting)throw new RpcError('koa is starting');return {}}`);
  const life = (type: string) => p.evaluate(`window.starting=${type !== 'ready'};apply({...state,life:{type:'${first === 'is refused' && type !== 'ready' ? 'ready' : type}'}})`);
  const read = (seq: number) => { p.add(unreadPost(B, seq)); p.settle(); p.evaluate(`apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'bbbbbbbb',at:0,count:1,first:20,newest:${seq}}]});transcript.input({type:'latest'});renderDirty()`); };
  const reports = () => JSON.parse(String(p.evaluate('JSON.stringify(window.reports)')));
  life('starting');
  read(20); await p.settled(); read(21); await p.settled();
  if (first === 'is not sent') assert.deepEqual(reports(), []); else assert.ok(reports().length > 0);
  p.evaluate("window.reports=[];apply({...state,life:{type:'starting'}})");
  life('ready'); p.settle(); await p.settled(); p.settle(); await p.settled();
  assert.deepEqual(reports(), [{ sessionId: session, topics: [{ topic: B, at: 21 }] }]);
});

test('a merge that lowers the read time after the seen answer makes the replies unread again', async () => {
  const p = await flowPage(); p.monitor.enabled = false;
  Object.assign(p.app.context, { records: idleTopicRecords() });
  p.evaluate("for(const record of records)apply(record);showTopic('bbbbbbbb');window.reports=[];callApi=async(path,body)=>{if(path==='/seen')window.reports.push(body);return {}}");
  p.add(unreadPost(B, 20)); p.settle();
  p.evaluate("apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'bbbbbbbb',at:0,count:1,first:20,newest:20}]});transcript.input({type:'latest'});renderDirty()");
  await p.settled();
  assert.equal(p.evaluate('window.reports.length'), 1);
  p.focus(false);
  p.evaluate("apply({...state,merged:[['aaaaaaaa','bbbbbbbb']],topics:state.topics.filter(row=>row.id!=='aaaaaaaa')});apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'bbbbbbbb',at:10,count:1,first:20,newest:20}]});renderDirty()");
  assert.equal(p.evaluate('unreadRow(20)'), true);
  assert.equal(p.evaluate("window.topicsShown.rows.find(row=>row.id==='bbbbbbbb').unread"), 1);
});

test('a move replaces a line that no longer marks a shown post', async () => {
  const p = await flowPage(); p.monitor.enabled = false;
  Object.assign(p.app.context, { records: idleTopicRecords() });
  p.focus(false);
  p.evaluate("for(const record of records)apply(record);showTopic('aaaaaaaa')"); p.settle();
  p.add(unreadPost(A, 8)); p.add(unreadPost(A, 9));
  const line = () => p.evaluate("transcript.view.rows.find(row=>row.kind==='unread')?.seq");
  p.evaluate("apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'aaaaaaaa',at:0,count:2,first:8,newest:9}]});renderDirty()");
  assert.equal(line(), 8);
  p.evaluate("apply({type:'item',item:{kind:'retopic',seq:10,revision:0,at:10,final:true,ranges:[[8,8]],topic:'bbbbbbbb'}});renderDirty()");
  assert.equal(line(), 9);
  p.evaluate("apply({type:'item',item:{kind:'retopic',seq:11,revision:0,at:11,final:true,ranges:[[9,9]],topic:'bbbbbbbb'}});renderDirty()");
  assert.equal(line(), undefined);
});

test('an Inbox reply does not affect a later unread post in another topic', async () => {
  const app = await page(undefined, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords(), reply: unreadPost(B, 8) });
  evaluate("for(const record of records)apply(record);renderDirty();focusReply(A);callApi=async(_path,body)=>{window.sent=body;return {disposition:'started'}};inline.setText('A new question')");
  await evaluate('send(activeBinding())');
  assert.equal(evaluate('window.sent.topic'), A);
  evaluate("window.koaFocused=false;apply({type:'item',item:reply});apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'bbbbbbbb',at:0,count:1,first:8,newest:8}]});renderDirty()");
  assert.equal(evaluate("window.topicsShown.rows.find(row=>row.id==='bbbbbbbb').unread"), 1);
  assert.equal(evaluate("transcript.view.rows.some(row=>row.kind==='unread')"), false);
});

test('a live post into a topic that is not shown counts as unread there', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for(const record of records)apply(record);renderDirty();apply({type:'item',item:{kind:'assistant',seq:8,revision:0,at:8,final:true,stop:'stop',error:'',blocks:[{type:'tool',id:'post',name:'post_message',args:{text:'{}',cut:0},post:{type:'topic',topic:'bbbbbbbb'},state:{type:'done',error:false,result:{text:'Posted',cut:0,images:[]}}}]}});apply({type:'item',item:{kind:'assistant',seq:9,revision:0,at:9,final:true,stop:'stop',error:'',topic:'bbbbbbbb',post:{call:'post'},blocks:[{type:'text',text:'An update for Beta'}]}});apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'bbbbbbbb',at:0,count:1,first:9,newest:9}]});renderDirty();renderDirty();renderTopics()`);
  const unreadOf = () => evaluate('unreadRow(9)');
  assert.equal(unreadOf(), true);
  evaluate("applyState({...state,topics:state.topics.map(topic=>topic.id==='bbbbbbbb'?{...topic,archived:true}:topic)});renderDirty();renderTopics()");
  assert.equal(evaluate("window.topicsShown.rows.find(topic=>topic.id==='bbbbbbbb').unread"), 0);
  assert.equal(unreadOf(), true);
  evaluate("applyState({...state,topics:state.topics.map(topic=>({...topic,archived:false}))});renderDirty();renderTopics()");
  assert.equal(evaluate("window.topicsShown.rows.find(topic=>topic.id==='bbbbbbbb').unread"), 1);
});


test('a post that loses its text live gives its segment back to every chat', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  const post = (text: string, revision: number) => `apply({type:'item',item:{kind:'assistant',seq:9,revision:${revision},at:9,final:true,stop:'stop',error:'',topic:'bbbbbbbb',post:{call:'p'},blocks:[{type:'text',text:'${text}'}]}})`;
  evaluate(`for(const record of records)apply(record);apply({type:'item',item:{kind:'user',topic:'aaaaaaaa',seq:20,revision:0,at:20,final:true,text:'go',images:[],attachments:[]}});apply({type:'item',item:{kind:'assistant',seq:21,revision:0,at:21,final:true,stop:'stop',error:'',blocks:[{type:'thinking',text:'work'}]}});${post('Answer', 0).replace('seq:9', 'seq:22').replace('at:9', 'at:22')};renderDirty()`);
  assert.equal(evaluate(`harness.view({type:'topic',topic:A}).items.has(21)`), false, 'the post files the work into B');
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:A})"), true);
  evaluate(`${post('', 1).replace('seq:9', 'seq:22').replace('at:9', 'at:22')};renderDirty()`);
  assert.equal(evaluate(`harness.view({type:'topic',topic:A}).items.has(21)`), true, 'the emptied post files nothing, so the open segment shows in A again');
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:A})"), true);
});

test('history work that arrives between loaded boundary messages files into its segment', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for(const record of records)apply(record);apply({type:'item',item:{kind:'user',topic:'aaaaaaaa',seq:20,revision:0,at:20,final:true,text:'go',images:[],attachments:[]}});apply({type:'item',item:{kind:'assistant',seq:22,revision:0,at:22,final:true,stop:'stop',error:'',topic:'bbbbbbbb',post:{call:'p'},blocks:[{type:'text',text:'Answer'}]}});renderDirty();acceptHistory([{kind:'assistant',seq:21,revision:0,at:21,final:true,stop:'stop',error:'',blocks:[{type:'thinking',text:'work'}]}]);renderDirty()`);
  assert.equal(evaluate(`harness.view({type:'topic',topic:A}).items.has(21)`), false, 'the late work belongs to B, not A');
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:A})"), true);
});

test('a report stays in its own topic when its listing changes', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: B }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`for(const record of records)apply(record);apply({type:'item',item:{kind:'user',topic:'bbbbbbbb',seq:20,revision:0,at:20,final:true,text:'go',images:[],attachments:[]}});apply({type:'item',item:{kind:'agent',topic:'dddddddd',seq:21,revision:0,at:21,final:true,direction:'in',from:{name:'kid'},text:{text:'done',cut:0},inbound:{form:'report',relation:'child'}}});apply({type:'item',item:{kind:'assistant',seq:22,revision:0,at:22,final:true,stop:'stop',error:'',topic:'bbbbbbbb',post:{call:'p'},blocks:[{type:'text',text:'Answer'}]}});renderDirty()`);
  assert.equal(evaluate(`harness.view({type:'topic',topic:B}).items.has(21)`), false, 'the report is not in B while D is unlisted');
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:B})"), true);
  evaluate(`applyState({...state,topics:[...state.topics,{id:'dddddddd',colour:2,archived:false,at:30}]});renderDirty()`);
  assert.equal(evaluate(`harness.view({type:'topic',topic:B}).items.has(21)`), false, 'listing D does not move the report to B');
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:B})"), true);
  evaluate(`applyState({...state,topics:state.topics.filter(topic=>topic.id!=='dddddddd')});renderDirty()`);
  assert.equal(evaluate(`harness.view({type:'topic',topic:B}).items.has(21)`), false, 'unlisting D does not move the report to B');
  assert.equal(evaluate("sameRowKeys({type:'topic',topic:B})"), true);
});

for (const resetFirst of [true, false]) test(`a reset that arrives ${resetFirst ? 'before' : 'after'} the first state binds its epoch to the store`, async () => {
  const app = await page(null, 'raw'), evaluate = app.repl();
  const records = idleTopicRecords(), reset = records.find(record => record.type === 'reset'), first = records.find(record => record.type === 'state');
  Object.assign(app.context, { reset, first });
  evaluate(resetFirst ? 'apply(reset);apply(first);renderDirty()' : 'apply(first);apply(reset);renderDirty()');
  assert.equal(evaluate('harness.store.epoch'), reset?.type === 'reset' ? reset.epoch : undefined);
  assert.equal(evaluate('transcript.scroll.epoch'), reset?.type === 'reset' ? reset.epoch : undefined);
});

test('a reply that arrives in the frame that leaves the end is unread', async () => {
  const page = await flowPage();
  page.evaluate("element('scroll').clientHeight=400");
  page.go('r'); page.open(Array.from({ length: 20 }, (_, seq) => page.text(seq))); page.settle();
  page.focus(true);
  page.evaluate("callApi=async(_path,body)=>{window.sent=body;return {disposition:'started'}};editor.setText('go');state={...state,life:{type:'ready'}}");
  await page.evaluate('send(activeBinding())');
  page.deliver({ type: 'item', item: { ...page.own(20), sendId: page.evaluate('window.sent.sendId') } }); page.settle();
  page.evaluate(`transcript.input({type:'input',direction:'up'});element('scroll').scrollTop=0;element('scroll').onscroll();apply({type:'item',item:${JSON.stringify(page.text(21))}});renderDirty()`);
  assert.equal(page.evaluate('transcript.scroll.mode.kind'), 'reader');
  assert.equal(page.evaluate('transcript.ledger.unread.has(21)'), true);
});

test('a retopic takes the read state of its destination', async () => {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  Object.assign(app.context, { records: idleTopicRecords() });
  evaluate(`window.koaFocused=false;for(const record of records)apply(record);renderDirty();showTopic('all');renderDirty();apply({type:'item',item:{kind:'assistant',seq:8,revision:0,at:8,final:true,stop:'stop',error:'',topic:'aaaaaaaa',post:{call:'post'},blocks:[{type:'text',text:'Update for Alpha'}]}});apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'aaaaaaaa',at:0,count:1,first:8,newest:8}]});renderDirty()`);
  assert.equal(evaluate("unreadRow(8)"), true);
  evaluate("apply({type:'item',item:{kind:'retopic',seq:9,revision:0,at:9,final:true,ranges:[[8,8]],topic:'bbbbbbbb'}});renderDirty();renderTopics()");
  assert.equal(evaluate("unreadRow(8)"), false);
  evaluate("apply({type:'unread',epoch:harness.store.epoch,topics:[{topic:'bbbbbbbb',at:0,count:1,first:8,newest:8}]});renderDirty()");
  assert.deepEqual(JSON.parse(String(evaluate("JSON.stringify(window.topicsShown.rows.filter(row=>row.id==='aaaaaaaa'||row.id==='bbbbbbbb').map(row=>[row.id,row.unread]))"))), [[A, 0], [B, 1]]);
});

test('find navigates to the text block that holds the match, not the first prose row of its message', async () => {
  const page = await findPage();
  const tool = { type: 'tool', id: 't', name: 'read', args: { text: '{}' }, state: { type: 'done', error: false, result: { text: '', images: [] } } };
  page.open([...page.history({}, 30), { seq: 30, revision: 0, at: 1, final: true, kind: 'assistant', stop: 'stop', error: '', blocks: [{ type: 'text', text: 'alpha opening' }, tool, { type: 'text', text: 'closing needle' }] }]);
  page.settle(8);
  page.reader(0); page.settle(8);
  assert.equal((await page.answer('needle'))?.count, 1);
  assert.equal(page.evaluate('transcript.scroll.mode.anchor?.key'), 't30.2');
  assert.equal(page.where().text, 'closing needle');
});


const note = (id: number, text: string, level?: 'warning' | 'error', source = 'koa') => ({ id, at: 1700000000000 + id, source, text: { text, cut: 0 }, ...(level ? { level } : {}) });
const noticesRecord = (extra: Partial<NoticesRecord> = {}): NoticesRecord => ({ type: 'notices', epoch: 'n1', reset: false, read: 0, notices: [], gone: [], ...extra });
async function noticePage(t: TestContext) {
  const app = await page({ scroll: { positions: [] }, topics: [[session, { type: 'topic', topic: A }]] }, 'raw'), evaluate = app.repl();
  const reads: { view?: string; epoch: string; before: number }[] = [];
  Object.assign(app.context, { records: idleTopicRecords() });
  Object.assign(app.context.window, { noticeReads: reads });
  evaluate(`for(const record of records)apply(record);renderDirty();
    const prior=callApi;callApi=(path,body,signal)=>path==='/noticesRead'?(window.noticeReads.push(JSON.parse(JSON.stringify(body))),window.readFailure?Promise.reject(window.readFailure):Promise.resolve({})):prior(path,body,signal)`);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const notices = (): Notices => Reflect.get(app.context.window, 'notices');
  const shown = (): NoticesModel => Reflect.get(app.context.window, 'noticesShown');
  return {
    app, evaluate, reads, notices, shown,
    feed(record: NoticesRecord, stream = 'rootStream') { Object.assign(app.context.window, { fed: record }); evaluate(`receive(${stream},window.fed)`); },
    fresh: () => shown().fresh.filter(chip => !chip.leaving).map(({ notice }) => notice.text.text),
    openChild: () => evaluate(`openView({...state,type:'state',sessionId:'child',turn:undefined,view:{id:'child',type:'subagent',path:[{id:state.view.id,name:'root',type:'agent'},{id:'child',name:'child',type:'agent'}]}});
      viewRecord({type:'reset',epoch:'child',items:[],more:false});renderDirty()`),
    listed: () => shown().list?.map(({ notice }) => notice.text.text),
    escape: () => app.captures.get('keydown')?.({ type: 'keydown', key: 'Escape', preventDefault() {}, stopPropagation() {}, composedPath: () => [] }),
  };
}
test('a new notice is fresh for its time, held by a hidden document and the pointer, and then counted', async t => {
  const { app, feed, fresh, shown, notices } = await noticePage(t);
  feed(noticesRecord({ notices: [note(0, 'info'), note(1, 'careful', 'warning')] }));
  assert.deepEqual(fresh(), ['info', 'careful']);
  t.mock.timers.tick(4999);
  assert.deepEqual(fresh(), ['info', 'careful']);
  t.mock.timers.tick(1);
  assert.deepEqual(fresh(), ['careful']);
  app.context.document.hidden = true;
  app.listeners.get('visibilitychange')?.({});
  t.mock.timers.tick(60000);
  assert.deepEqual(fresh(), ['careful']);
  app.context.document.hidden = false;
  app.listeners.get('visibilitychange')?.({});
  t.mock.timers.tick(4000);
  notices().hold(true);
  feed(noticesRecord({ notices: [note(2, 'waits')] }));
  t.mock.timers.tick(60000);
  assert.deepEqual(fresh(), ['careful']);
  assert.equal(shown().chip?.count, 3);
  notices().hold(false);
  assert.deepEqual(fresh(), ['careful', 'waits']);
  t.mock.timers.tick(999);
  assert.deepEqual(fresh(), ['careful', 'waits']);
  t.mock.timers.tick(1);
  assert.deepEqual(fresh(), ['waits']);
  t.mock.timers.tick(5000);
  assert.deepEqual(fresh(), []);
  assert.deepEqual(shown().chip, { level: 'warning', count: 3, expanded: false });
});
test('an unread warning of the first record is fresh and a load does not show it twice', async t => {
  const { feed, fresh, shown } = await noticePage(t);
  feed(noticesRecord({ reset: true, read: 1, notices: [note(0, 'old', 'error'), note(1, 'info'), note(2, 'start', 'warning')] }));
  assert.deepEqual(fresh(), ['start']);
  t.mock.timers.tick(10000);
  feed(noticesRecord({ reset: true, epoch: 'n2', read: 0, notices: [{ ...note(2, 'start', 'warning'), id: 0 }] }));
  assert.deepEqual(fresh(), []);
  assert.deepEqual(shown().chip, { level: 'warning', count: 1, expanded: false });
});
test('an equal notice takes the place of the fresh one and keeps its timer', async t => {
  const { feed, fresh, shown } = await noticePage(t);
  feed(noticesRecord({ notices: [note(0, 'again', 'warning')] }));
  t.mock.timers.tick(6000);
  feed(noticesRecord({ notices: [note(1, 'again', 'warning')], gone: [0] }));
  assert.deepEqual([fresh(), shown().fresh[0].notice.id, shown().chip?.count], [['again'], 1, 1]);
  t.mock.timers.tick(4000);
  assert.deepEqual(fresh(), []);
});
test('a fourth fresh notice takes away the oldest of the lowest level', async t => {
  const { feed, fresh } = await noticePage(t);
  feed(noticesRecord({ notices: [note(0, 'broken', 'error'), note(1, 'one'), note(2, 'two')] }));
  feed(noticesRecord({ notices: [note(3, 'three')] }));
  assert.deepEqual(fresh(), ['broken', 'two', 'three']);
});
test('the chip stays while the list is open, and its second click closes it', async t => {
  const { feed, fresh, listed, shown, notices, reads } = await noticePage(t);
  feed(noticesRecord({ notices: [note(0, 'careful', 'warning')] }));
  notices().toggle();
  assert.deepEqual([listed(), fresh(), reads.map(({ epoch, before }) => [epoch, before])], [['careful'], [], [['n1', 1]]]);
  feed(noticesRecord({ read: 1 }));
  assert.deepEqual(shown().chip, { level: 'warning', count: 0, expanded: true });
  feed(noticesRecord({ read: 1, notices: [note(1, 'more')] }));
  assert.deepEqual([listed(), fresh(), reads.at(-1)?.before], [['careful', 'more'], [], 2]);
  feed(noticesRecord({ read: 2 }));
  notices().toggle();
  assert.deepEqual([listed(), shown().chip], [undefined, undefined]);
});
test('a new epoch while the list is open is read with its epoch and keeps the open row', async t => {
  const { feed, listed, shown, notices, reads } = await noticePage(t);
  feed(noticesRecord({ notices: [note(0, 'careful', 'warning')] }));
  notices().toggle();
  notices().toggleRow(shown().list?.[0].key ?? '');
  feed(noticesRecord({ reset: true, epoch: 'n2', notices: [note(5, 'earlier'), { ...note(0, 'careful', 'warning'), id: 6 }] }));
  assert.deepEqual([reads.at(-1)?.epoch, reads.at(-1)?.before], ['n2', 7]);
  assert.deepEqual([listed(), shown().list?.map(row => row.open)], [['earlier', 'careful'], [false, true]]);
});
test('a selection of text does not close its row', async t => {
  const { app, feed, shown, notices } = await noticePage(t);
  feed(noticesRecord({ notices: [note(0, 'long text')] }));
  notices().toggle();
  const key = shown().list?.[0].key ?? '';
  notices().toggleRow(key);
  Object.assign(app.context.window, { getSelection: () => ({ isCollapsed: false }) });
  notices().toggleRow(key);
  assert.equal(shown().list?.[0].open, true);
  Object.assign(app.context.window, { getSelection: () => null });
  notices().toggleRow(key);
  assert.equal(shown().list?.[0].open, false);
});
test('an open list that is not attended reads nothing until it is', async t => {
  const { app, feed, notices, reads } = await noticePage(t);
  Object.assign(app.context.window, { koaFocused: false });
  feed(noticesRecord({ notices: [note(0, 'careful', 'warning')] }));
  notices().toggle();
  feed(noticesRecord({ notices: [note(1, 'more')] }));
  assert.equal(reads.length, 0);
  Object.assign(app.context.window, { koaFocused: true });
  app.windowListeners.get('focus')?.();
  assert.deepEqual(reads.map(({ before }) => before), [2]);
});
test('a fresh chip and /messages open the list, and Escape closes it before all other uses', async t => {
  const { app, evaluate, feed, fresh, listed, shown, notices, reads, escape } = await noticePage(t);
  const prompts: { text: string; topic?: string }[] = [];
  Object.assign(app.context.window, { prompts });
  evaluate(`const before=callApi;callApi=(path,body,signal)=>path==='/prompt'?(window.prompts.push(JSON.parse(JSON.stringify(body))),Promise.resolve({disposition:'handled',action:{type:'messages'},row:false,token:''})):before(path,body,signal)`);
  feed(noticesRecord({ notices: [note(0, 'one'), note(1, 'two')] }));
  notices().open(shown().fresh[1].key);
  assert.deepEqual([listed(), shown().list?.map(row => row.open), fresh(), reads.length], [['one', 'two'], [false, true], [], 1]);
  escape();
  assert.equal(listed(), undefined);
  evaluate("showTopic('all');renderDirty()");
  assert.equal(Reflect.get(app.context.window, 'noticesHost').parent, app.elements.get('floor'));
  feed(noticesRecord({ reset: true, epoch: 'n2' }));
  evaluate("editor.setText('/messages')");
  await evaluate('send(activeBinding())');
  evaluate('renderDirty()');
  assert.deepEqual([listed(), prompts.map(({ text, topic }) => [text, topic]), evaluate('allTopics()'), evaluate("editor.text()")], [[], [['/messages', undefined]], true, '']);
  assert.equal(evaluate("transcript.view.rows.some(row=>row.kind==='waiting'||row.kind==='local-user')"), false);
  escape();
  assert.deepEqual([listed(), evaluate('allTopics()')], [undefined, true]);
});
test('a child view shows the list of the child, and the return shows the list of the root', async t => {
  const { evaluate, feed, fresh, listed, shown, notices, reads } = await noticePage(t);
  feed(noticesRecord({ notices: [note(0, 'root broke', 'error')] }));
  t.mock.timers.tick(10000);
  notices().toggle();
  reads.length = 0;
  evaluate(`openView({...state,type:'state',sessionId:'child',turn:undefined,view:{id:'child',type:'subagent',path:[{id:state.view.id,name:'root',type:'agent'},{id:'child',name:'child',type:'agent'}]}});
    viewRecord({type:'reset',epoch:'child',items:[],more:false});renderDirty()`);
  assert.deepEqual([listed(), shown().chip], [undefined, undefined]);
  feed(noticesRecord({ reset: true, epoch: 'c1', notices: [note(0, 'child warns', 'warning')] }), 'childStream');
  assert.deepEqual([fresh(), shown().chip?.level], [['child warns'], 'warning']);
  feed(noticesRecord({ notices: [note(1, 'root info')] }));
  assert.deepEqual(fresh(), ['child warns']);
  notices().toggle();
  assert.deepEqual([listed(), reads.map(({ view, epoch }) => [view, epoch])], [['child warns'], [['child', 'c1']]]);
  evaluate('returnToRoot();renderDirty()');
  assert.deepEqual([listed(), fresh(), shown().chip?.count], [undefined, ['root broke'], 2]);
});
test('a repeat of a notice keeps its open row and its chip, also in a hold', async t => {
  const { feed, fresh, shown, notices } = await noticePage(t);
  feed(noticesRecord({ notices: [note(0, 'again', 'warning')] }));
  const key = shown().fresh[0].key;
  notices().hold(true);
  feed(noticesRecord({ notices: [note(1, 'again', 'warning')], gone: [0] }));
  assert.deepEqual([fresh(), shown().fresh[0].notice.id, shown().fresh[0].key], [['again'], 1, key]);
  notices().open(key);
  assert.deepEqual(shown().list?.map(row => row.open), [true]);
  feed(noticesRecord({ notices: [note(2, 'again', 'warning')], gone: [1] }));
  assert.deepEqual(shown().list?.map(row => [row.notice.id, row.open]), [[2, true]]);
});
test('a refused read of an old view writes no error line', async t => {
  const { app, evaluate, feed, notices, reads } = await noticePage(t);
  Object.assign(app.context.window, { readFailure: rpcFailure({ message: 'The view changed', data: { kind: 'stale' } }) });
  feed(noticesRecord({ notices: [note(0, 'careful', 'warning')] }));
  notices().toggle();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([reads.length, evaluate('alertText')], [1, '']);
});
test('a load keeps a fresh chip only while its notice is unread', async t => {
  const { feed, fresh } = await noticePage(t);
  feed(noticesRecord({ notices: [note(0, 'seen elsewhere', 'warning'), note(1, 'unread', 'warning')] }));
  feed(noticesRecord({ reset: true, epoch: 'n2', read: 1, notices: [note(0, 'seen elsewhere', 'warning'), note(1, 'unread', 'warning')] }));
  assert.deepEqual(fresh(), ['unread']);
});
test('the list of a child goes when its stream closes', async t => {
  const { evaluate, feed, shown, openChild } = await noticePage(t);
  openChild();
  feed(noticesRecord({ reset: true, epoch: 'c1', notices: [note(0, 'child warns', 'warning')] }), 'childStream');
  assert.equal(shown().chip?.count, 1);
  evaluate('returnToRoot();renderDirty()');
  openChild();
  assert.equal(shown().chip, undefined);
});
test('a second /messages changes nothing in an open list', async t => {
  const { feed, shown, notices } = await noticePage(t);
  feed(noticesRecord({ notices: [note(0, 'careful', 'warning')] }));
  notices().toggle();
  notices().toggleRow(shown().list?.[0].key ?? '');
  feed(noticesRecord({ read: 1 }));
  notices().open();
  assert.deepEqual([shown().list?.map(row => row.open), shown().chip?.level], [[true], 'warning']);
});
test('a fresh chip fades out, except when it must go at once', async t => {
  const { app, feed, shown, notices } = await noticePage(t);
  const chips = () => shown().fresh.map(({ notice, leaving }) => [notice.text.text, !!leaving]);
  Object.assign(app.context, { matchMedia: () => ({ matches: false, addEventListener() {} }) });
  feed(noticesRecord({ notices: [note(0, 'one')] }));
  t.mock.timers.tick(5000);
  assert.deepEqual(chips(), [['one', true]]);
  notices().hold(true);
  t.mock.timers.tick(160);
  assert.deepEqual(chips(), []);
  notices().hold(false);
  feed(noticesRecord({ notices: [note(1, 'two')] }));
  t.mock.timers.tick(5000);
  feed(noticesRecord({ notices: [note(2, 'three'), note(3, 'four'), note(4, 'five')] }));
  assert.deepEqual(chips(), [['three', false], ['four', false], ['five', false]]);
  t.mock.timers.tick(5000);
  notices().toggle();
  assert.deepEqual(chips(), []);
  notices().toggle();
  Object.assign(app.context, { matchMedia: () => ({ matches: true, addEventListener() {} }) });
  feed(noticesRecord({ notices: [note(5, 'still')] }));
  t.mock.timers.tick(5000);
  assert.deepEqual(chips(), []);
});

test('the working chip says that koa compacts, also after steps of the same turn', async () => {
  const fixture = await flowPage(), { evaluate } = fixture;
  fixture.open([{seq:0,at:0,kind:'assistant',final:true,stop:'stop',error:'',blocks:[{type:'text',text:'Reply'}]}]);
  evaluate("apply({...state,type:'state',turn:{since:1700000000000,from:1,topics:[fixtureTopic]}});renderDirty()");
  evaluate("put({seq:1,at:1,kind:'assistant',final:false,stop:'',error:'',blocks:[{type:'thinking',text:'Checking',started:1}]})");
  evaluate("apply({...state,type:'state',compaction:'running'});renderDirty()");
  assert.equal(evaluate("window.workShown.type"), 'compaction');
});
