import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { parseTopicId, parseTurnId, parseTopicName } from './records.ts';
import { TURN, TOPIC, TURN_TOPIC, BASH, createGate, noTopics, foldTopics, stepTopics, touchTopics, topicSnapshot, topicList, topicOf, resolveTopic, firstTopic, hasTopic, nameable, lineage, movedTurns, bashTopic, turnDetails, parsePeerChoice, parseTopicAnswer, nameTopic, peerTopic } from './koa-topics.ts';

function topic(value: string) {
  const id = parseTopicId(value);
  assert.ok(id);
  return id;
}
function turn(value: string) {
  const id = parseTurnId(value);
  assert.ok(id);
  return id;
}
import { newestTopic } from './koa-records.ts';

const A = topic('aaaaaaaa'), B = topic('bbbbbbbb'), C = topic('cccccccc');
const P = turn('11111111'), Q = turn('22222222'), R = turn('33333333');
type EntryInput = { [K in SessionEntry['type']]: Omit<Extract<SessionEntry, { type: K }>, 'id' | 'parentId' | 'timestamp'> }[SessionEntry['type']];
function entry(value: EntryInput): SessionEntry {
  return { id: 'dddddddd', parentId: null, timestamp: '2026-01-01T00:00:00Z', ...value };
}
const edit = (topic: typeof A, change: object) => entry({ type: 'custom', customType: TOPIC, data: { topic, change } });
const made = (topic: typeof A) => edit(topic, { type: 'made' });
test('first topic follows the earliest surviving making ordinal through merges',()=>{
  const keep = new Set([A, B]);
  assert.equal(firstTopic(noTopics()),undefined);assert.equal(firstTopic(foldTopics([made(B),made(A)]), keep),B);
  assert.equal(firstTopic(foldTopics([made(B),made(A),edit(B,{type:'merge',into:A})]), keep),A);
  assert.equal(firstTopic(foldTopics([made(B),made(A),edit(B,{type:'dropped'})]), keep),A);
});
const marker = (turn = P, origin: object = { type: 'topic', topic: A }) => entry({ type: 'custom_message', customType: TURN, details: { turn, origin }, content: '', display: false });
const move = (turn: typeof P, topic: typeof A) => entry({ type: 'custom', customType: TURN_TOPIC, data: { turn, topic } });
function message(role: 'user' | 'assistant' | 'bashExecution' = 'assistant', timestamp = 42, content = ''): SessionEntry {
  if (role === 'user') return entry({ type: 'message', message: { role, timestamp, content } });
  if (role === 'bashExecution') return entry({ type: 'message', message: { role, timestamp, command: '', output: '', exitCode: 0, cancelled: false, truncated: false } });
  return entry({ type: 'message', message: { role, timestamp, content: [{ type: 'text', text: content }], api: 'openai-responses', provider: 'openai', model: 'test', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop' } });
}
const row = (id = A, colour = 0, at = 0, extra = {}) => ({ id, colour, at, archived: false, ...extra });
function fold(branch: SessionEntry[]) {
  const result = foldTopics(branch);
  const incremental = noTopics();
  for (const entry of branch) stepTopics(incremental, entry);
  assert.deepEqual(result, incremental);
  return result;
}

test('moves hide empty topics, preserve kept and bash topics, and restore identity', () => {
  const topics = fold([marker(), made(B), edit(A, { type: 'name', name: 'Alpha', by: 'user' }), move(P, B)]);
  assert.deepEqual(topicList(topics).map(row => row.id), [B]);
  assert.equal(firstTopic(topics), B);
  assert.deepEqual(topicSnapshot(topics, new Set()), { topics: [row(B, 1)], merged: [[A, B]], first: B });
  assert.deepEqual(topicSnapshot(topics, new Set([A])), { topics: [row(A, 0, 0, { name: 'Alpha' }), row(B, 1)], merged: [], first: A });
  assert.deepEqual(topicSnapshot(topics, new Set()).merged, [[A, B]]);
  assert.deepEqual(topicSnapshot(topics, new Set([A])).merged, []);
  assert.equal(hasTopic(topics, A), true);
  assert.deepEqual(topicList(topics, new Set([A])).map(row => row.id), [A, B]);
  stepTopics(topics, edit(A, { type: 'archive', archived: true }));
  assert.deepEqual(topicList(topics).map(row => row.id), [B]);
  stepTopics(topics, move(P, A));
  assert.deepEqual(topicList(topics), [row(A, 0, 0, { name: 'Alpha', archived: true })]);
  stepTopics(topics, entry({ type: 'custom', customType: BASH, data: { topic: B } }));
  assert.deepEqual(topicList(topics).map(row => row.id), [A, B]);
});
test('empty aliases resolve chains and stop at occupied topics', () => {
  const topics = fold([marker(), made(B), made(C), move(P, B), move(P, C)]);
  assert.deepEqual(topicSnapshot(topics, new Set()).merged, [[A, C], [B, C]]);
  stepTopics(topics, move(P, A));
  stepTopics(topics, marker(Q, { type: 'topic', topic: C }));
  stepTopics(topics, move(P, B));
  stepTopics(topics, move(P, A));
  assert.deepEqual(topicSnapshot(topics, new Set()).merged, [[B, A]]);
});

test('1. made and markers make topics once', () => {
  assert.deepEqual(topicList(fold([made(A), marker(), made(A), marker(P, { type: 'topic', topic: B }), move(P, C)])), [row()]);
  assert.deepEqual(topicList(fold([marker()])), [row()]);
});
test('2. moves follow inheritance, not the reverse', () => {
  const branch = [marker(), made(B), made(C), marker(Q, { type: 'turn', turn: P }), move(P, B)];
  let topics = fold(branch);
  assert.deepEqual([topicOf(topics, P), topicOf(topics, Q)], [B, B]);
  topics = fold([...branch, move(Q, C)]);
  assert.deepEqual([topicOf(topics, P), topicOf(topics, Q)], [B, C]);
});
test('3. merge chains and invalid merges', () => {
  const topics = fold([made(A), made(B), made(C), edit(A, { type: 'merge', into: B }), edit(B, { type: 'merge', into: C }), edit(C, { type: 'merge', into: A }), edit(C, { type: 'merge', into: C }), edit(topic('eeeeeeee'), { type: 'merge', into: C })]);
  assert.deepEqual(topicList(topics, new Set([C])), [row(C, 2)]);
  assert.deepEqual(resolveTopic(topics, A), C);
  assert.deepEqual(topicList(fold([made(A), made(B), made(C), edit(A, { type: 'merge', into: B }), edit(A, { type: 'merge', into: C })]), new Set([B, C])), [row(B, 1), row(C, 2)]);
});
test('4. merge keeps target archive; markers do not restore', () => {
  assert.deepEqual(topicList(fold([made(A), made(B), edit(B, { type: 'archive', archived: true }), edit(A, { type: 'merge', into: B }), marker(P, { type: 'topic', topic: B })])), [row(B, 1, 0, { archived: true })]);
});
test('5. legacy topic uses first entry id', () => {
  const topics = fold([entry({ type: 'session_info', name: 'koa' }), message('user', 10, 'hello'), marker()]);
  assert.deepEqual(topicList(topics), [row(topic('dddddddd'), 0, 10, { name: 'hello' }), row(A, 1)]);
  assert.deepEqual(topicOf(topics, undefined), 'dddddddd');
  assert.deepEqual(topicOf(fold([marker()]), undefined), undefined);
  stepTopics(topics, made(B)); stepTopics(topics, move(P, B));
  assert.deepEqual(topicList(topics).map(row => row.id), [topic('dddddddd'), B]);
});
test('6. first topic names', () => {
  for (const name of ['', 'koa', 'Session']) {
    const branch = [message('user', 10, 'First line\nsecond'), entry({ type: 'session_info', name })];
    assert.deepEqual(topicList(fold(branch)), [row(topic('dddddddd'), 0, 10, { name: name && name !== 'koa' ? name : 'First line' })]);
    assert.deepEqual(topicList(fold([...branch, edit(topic('dddddddd'), { type: 'name', name: 'Chosen', by: 'user' })])), [row(topic('dddddddd'), 0, 10, { name: 'Chosen' })]);
  }
});
test('session info is idempotent', () => {
  const topics = fold([message('user', 10, 'First line')]);
  const info = entry({ type: 'session_info', name: 'Session' });
  stepTopics(topics, info);
  const once = topicList(topics);
  stepTopics(topics, info);
  assert.deepEqual(topicList(topics), once);
});
test('7. missing origin falls back to preceding turn', () => {
  const topics = fold([marker(), marker(Q, { type: 'turn', turn: R })]);
  assert.deepEqual(topicOf(topics, Q), A);
});
test('8. lineage', () => {
  assert.deepEqual(lineage(fold([marker(), marker(Q, { type: 'turn', turn: P }), marker(R, { type: 'turn', turn: Q })]), R), [R, Q, P]);
});
test('merged topic aliases report their resolved targets', () => {
  const topics = fold([made(A), made(B), made(C), edit(A, { type: 'merge', into: B }), edit(B, { type: 'merge', into: C })]);
  assert.deepEqual(topicSnapshot(topics, new Set()).merged, [[A, C], [B, C]]);
});
test('moved turns stop at explicit moves and include fallback inheritance', () => {
  assert.deepEqual(movedTurns(fold([marker(), marker(Q, { type: 'turn', turn: P }), marker(R, { type: 'turn', turn: Q })]), P), [P, Q, R]);
  assert.deepEqual(movedTurns(fold([marker(), made(B), marker(Q, { type: 'turn', turn: P }), marker(R, { type: 'turn', turn: Q }), move(Q, B)]), P), [P]);
  assert.deepEqual(movedTurns(fold([marker(), marker(Q, { type: 'topic', topic: B }), marker(R, { type: 'turn', turn: P })]), P), [P, R]);
  assert.deepEqual(movedTurns(fold([marker(), marker(Q, { type: 'turn', turn: R })]), P), [P, Q]);
});
test('moved turns memoise a long inherited chain', () => {
  const turns = Array.from({ length: 2000 }, (_, index) => { const turn = parseTurnId(String(index).padStart(8, '0')); assert.ok(turn); return turn; });
  const topics = fold(turns.map((turn, index) => marker(turn, index ? { type: 'turn', turn: turns[index - 1] } : { type: 'topic', topic: A })));
  assert.deepEqual(movedTurns(topics, turns[0]), turns);
});
test('moved turns equal the topics changed by a move to a fresh topic', () => {
  const branches = [
    [marker(), marker(Q, { type: 'turn', turn: P }), marker(R, { type: 'turn', turn: Q })],
    [marker(), made(B), marker(Q, { type: 'turn', turn: P }), marker(R, { type: 'turn', turn: Q }), move(Q, B)],
    [marker(), marker(Q, { type: 'topic', topic: B }), marker(R, { type: 'turn', turn: P })],
    [marker(), marker(Q, { type: 'turn', turn: R })],
    [marker(), marker(Q, { type: 'turn', turn: turn('99999999') }), marker(R, { type: 'turn', turn: turn('88888888') })],
    [marker(), marker(Q, { type: 'turn', turn: R }), marker(R, { type: 'turn', turn: Q })],
    [marker(), marker(Q, { type: 'turn', turn: R }), marker(R, { type: 'turn', turn: turn('99999999') })],
    [marker(P, { type: 'turn', turn: Q }), marker(Q, { type: 'turn', turn: P }), marker(R, { type: 'turn', turn: P })],
  ];
  const fresh = topic('eeeeeeee');
  for (const branch of branches) for (const target of [P, Q, R]) {
    const topics = fold([...branch, made(fresh)]), before = [P, Q, R].map(turn => topicOf(topics, turn));
    const inherited = movedTurns(topics, target);
    stepTopics(topics, move(target, fresh));
    assert.deepEqual(inherited, [P, Q, R].filter((turn, index) => topicOf(topics, turn) !== before[index]));
  }
});
test('9. colours survive edits and wrap', () => {
  const branch = [made(A), made(B), made(C), edit(A, { type: 'merge', into: C }), edit(B, { type: 'archive', archived: true }), edit(C, { type: 'name', name: 'Third', by: 'user' })];
  assert.deepEqual(topicList(fold(branch), new Set([B, C])), [row(B, 1, 0, { archived: true }), row(C, 2, 0, { name: 'Third' })]);
  const topics = fold([...branch, edit(B, { type: 'dropped' }), ...['dddddddd', 'eeeeeeee', 'ffffffff', '00000000'].map(id => made(topic(id)))]);
  const keep = new Set([C, topic('dddddddd'), topic('eeeeeeee'), topic('ffffffff'), topic('00000000')]);
  assert.deepEqual(topicList(topics, keep)[1], row(topic('dddddddd'), 3));
  assert.deepEqual(topicList(topics, keep).at(-1), row(topic('00000000'), 0));
});
test('10. empty made topics accept edits', () => {
  assert.deepEqual(topicList(fold([made(A), edit(A, { type: 'name', name: 'Empty', by: 'user' }), edit(A, { type: 'archive', archived: true })]), new Set([A])), [row(A, 0, 0, { name: 'Empty', archived: true })]);
  assert.deepEqual(topicList(fold([made(A), made(B), edit(A, { type: 'merge', into: B })]), new Set([B])), [row(B, 1)]);
});
test('made after dropped restores the original topic; an earlier duplicate does not', () => {
  const topics = fold([made(A), edit(A, { type: 'name', name: 'Keep', by: 'user' })]);
  assert.deepEqual(hasTopic(topics, A), true);
  stepTopics(topics, edit(A, { type: 'dropped' }));
  assert.deepEqual(hasTopic(topics, A), false);
  stepTopics(topics, made(A));
  assert.deepEqual(hasTopic(topics, A), true);
  assert.deepEqual(topicList(topics, new Set([A])), [row(A, 0, 0, { name: 'Keep' })]);
  assert.deepEqual(topicList(fold([made(A), made(A), edit(A, { type: 'dropped' })])), []);
  assert.deepEqual(hasTopic(fold([made(A), made(B), edit(A, { type: 'merge', into: B })]), A), true);
  assert.deepEqual(hasTopic(noTopics(), A), false);
});
test('10b. dropping requires no marker or paired command', () => {
  assert.deepEqual(topicList(fold([made(A), edit(A, { type: 'dropped' })])), []);
  assert.deepEqual(topicList(fold([marker(), edit(A, { type: 'dropped' })])), [row()]);
  const bash = entry({ type: 'custom', customType: BASH, data: { topic: A } });
  assert.deepEqual(topicList(fold([made(A), bash, message('bashExecution', 9), edit(A, { type: 'dropped' })])), [row(A, 0, 9)]);
});
test('moved direct turns hide their original topic', () => {
  assert.deepEqual(topicList(fold([marker(), made(B), move(P, B), edit(A, { type: 'dropped' })])), [row(B, 1)]);
});
test('moved inherited turns hide their original topic', () => {
  assert.deepEqual(topicList(fold([marker(), marker(Q, { type: 'turn', turn: P }), made(B), move(P, B), edit(A, { type: 'dropped' })])), [row(B, 1)]);
});
test('a completed bash protects its topic before its message', () => {
  const bash = entry({ type: 'custom', customType: BASH, data: { topic: A } });
  assert.deepEqual(topicList(fold([made(A), bash, edit(A, { type: 'dropped' }), message('bashExecution', 9)])), [row(A, 0, 9)]);
});
test('a late bash pair protects its topic', () => {
  const bash = entry({ type: 'custom', customType: BASH, data: { topic: A } });
  assert.deepEqual(topicList(fold([made(A), message('bashExecution', 9), bash, edit(A, { type: 'dropped' })])), [row(A, 0, 9)]);
});
test('a marker explicitly makes the reserved first topic', () => {
  const D = topic('dddddddd');
  const bash = entry({ type: 'custom', customType: BASH, data: { topic: A } });
  const topics = fold([made(A), message('bashExecution', 9), bash, marker(P, { type: 'topic', topic: D }), message('user', 10, 'Hello')]);
  assert.deepEqual(topicOf(topics, P), D);
  assert.deepEqual(topicList(topics), [row(A, 0, 9), row(D, 1, 10)]);
});
test('a made edit explicitly makes the reserved first topic', () => {
  const D = topic('dddddddd');
  const bash = entry({ type: 'custom', customType: BASH, data: { topic: A } });
  assert.deepEqual(topicList(fold([made(A), message('bashExecution', 9), bash, made(D)])), [row(A, 0, 9)]);
});
test('a marker restores a dropped topic', () => {
  assert.deepEqual(topicList(fold([made(A), edit(A, { type: 'dropped' }), marker()])), [row()]);
});
test('15. model naming eligibility', () => {
  assert.deepEqual(nameable(fold([made(A)]), A), true);
  for (const by of ['command', 'user', 'model']) {
    assert.deepEqual(nameable(fold([made(A), edit(A, { type: 'name', name: 'Name', by })]), A), by === 'command');
  }
  assert.deepEqual(nameable(fold([message('user', 1, 'Hello')]), topic('dddddddd')), false);
});
test('11. activity uses message time and touch agrees', () => {
  const start = fold([marker()]);
  const stepped = fold([marker(), message(), entry({ type: 'custom', customType: 'other', data: {} })]);
  assert.deepEqual(topicList(stepped), [row(A, 0, 42)]);
  assert.deepEqual(topicList(fold([marker(), message(), made(B), move(P, B)])), [row(B, 1, 42)]);
  assert.deepEqual(topicList(fold([marker(), message(), made(B), edit(A, { type: 'merge', into: B })])), [row(B, 1, 42)]);
  touchTopics(start, P, 42);
  assert.deepEqual(topicList(start), topicList(stepped));
  assert.deepEqual(newestTopic(topicList(stepped)), A);
});
test('12. bash pairs by completion order, aliases and fallback', () => {
  const bash = (topic: typeof A) => entry({ type: 'custom', customType: BASH, data: { topic } });
  const topics = fold([marker(), made(B), made(C), bash(B), bash(C), message('bashExecution', 11), message('bashExecution', 12), message('bashExecution', 13), edit(B, { type: 'merge', into: C })]);
  assert.deepEqual([0, 1, 2].map(index => bashTopic(topics, index)), [C, C, A]);
  assert.deepEqual(topicList(topics), [row(A, 0, 13), row(C, 2, 12)]);
  const late = fold([marker(), made(B), message('bashExecution', 11), bash(B)]);
  assert.deepEqual(bashTopic(late, 0), B);
  assert.deepEqual(topicList(late), [row(), row(B, 1, 11)]);
  stepTopics(topics, move(P, B));
  assert.deepEqual(bashTopic(topics, 2), topicOf(topics, P));
});
test('13. empty fold and incremental folds agree', () => {
  assert.deepEqual(fold([]), noTopics());
  const first = noTopics(), second = noTopics();
  stepTopics(first, made(A));
  assert.deepEqual(topicList(second), []);
});
test('14. parsers refuse invalid data', () => {
  assert.deepEqual(parseTopicName('bad]'), 'bad]');
  assert.deepEqual([parseTopicId('bad'), parseTurnId('bad'), parseTopicName('bad\u0001'), parseTopicName('x'.repeat(201)), turnDetails({ turn: P })], Array(5).fill(undefined));
  assert.deepEqual(turnDetails({ turn: P, origin: { type: 'topic', topic: A } }), { turn: P, origin: { type: 'topic', topic: A } });
  assert.deepEqual(topicList(fold([made(A), entry({ type: 'custom', customType: TOPIC, data: { topic: A, change: { type: 'archive', archived: 'yes' } } })]), new Set([A])), [row()]);
  assert.deepEqual(topicList(fold([made(A), edit(A, { type: 'name', name: 'Bad', by: 'other' })]), new Set([A])), [row()]);
});

test('small model answers use the first cleaned line and reject unusable choices',()=>{
  assert.equal(parsePeerChoice('\n"2".\nignored',[A,B]),B);assert.equal(parsePeerChoice('[none]',[A,B]),undefined);
  for(const text of ['', '0','3','2 extra'])assert.throws(()=>parsePeerChoice(text,[A,B]));
  assert.equal(parseTopicAnswer('[topic: Clear subject.]'),'Clear subject');assert.equal(parseTopicAnswer(''),undefined);
});
test('peer evidence ignores a newer failed send to the same agent',async()=>{
  const from={name:'Peer',session:'peer-session'},branch=[marker(P,{type:'topic',topic:A}),edit(A,{type:'name',name:'Alpha',by:'user'}),entry({type:'message',message:{role:'toolResult',toolCallId:'one',toolName:'message_agent',content:[],isError:false,timestamp:1,details:{agent:from,outcome:{ok:true}}}}),marker(Q,{type:'topic',topic:B}),edit(B,{type:'name',name:'Beta',by:'user'}),entry({type:'message',message:{role:'toolResult',toolCallId:'two',toolName:'message_agent',content:[],isError:false,timestamp:2,details:{agent:from,outcome:{ok:false}}}})];let context='';
  await peerTopic({topics:foldTopics(branch),items:[],branch,from,text:'message',deadlineMs:100,warning(error){throw error}},{async complete(value){context=JSON.stringify(value);return '1'}},new AbortController().signal);assert.match(context,/1\. Beta/);assert.match(context,/2\. Alpha/);assert.match(context,/last exchanged a message with this sender in topic 2/);
});
test('peer evidence separates sessions that share a remote pane',async()=>{
  const peers=[{name:'One',session:'one-session',pane:'remote-pane'},{name:'Two',session:'two-session',pane:'remote-pane'}];
  const branch=[marker(P,{type:'topic',topic:A}),edit(A,{type:'name',name:'Alpha',by:'user'}),entry({type:'message',message:{role:'toolResult',toolCallId:'one',toolName:'message_agent',content:[],isError:false,timestamp:1,details:{agent:peers[0],outcome:{ok:true}}}}),marker(Q,{type:'topic',topic:B}),edit(B,{type:'name',name:'Beta',by:'user'}),entry({type:'message',message:{role:'toolResult',toolCallId:'two',toolName:'message_agent',content:[],isError:false,timestamp:2,details:{agent:peers[1],outcome:{ok:true}}}})];
  for(const [index,from] of peers.entries()){
    let context='';await peerTopic({topics:foldTopics(branch),items:[],branch,from,text:'message',deadlineMs:100,warning(error){throw error}},{async complete(value){context=JSON.stringify(value);return '1'}},new AbortController().signal);
    assert.match(context,/1\. Beta/);assert.match(context,/2\. Alpha/);assert.match(context,new RegExp('last exchanged a message with this sender in topic '+(index===0?2:1)));
  }
});
test('small model deadlines abort even an uncooperative completion',{timeout:100},async()=>{
  let signal:AbortSignal|undefined;const warnings:unknown[]=[],small={complete:(_context:unknown,abort:AbortSignal)=>{signal=abort;return new Promise<string>(()=>{})}};
  assert.equal(await peerTopic({topics:noTopics(),items:[],branch:[],from:{name:'peer'},text:'report',warning:error=>warnings.push(error),deadlineMs:2},small,new AbortController().signal),undefined);assert.equal(signal?.aborted,true);assert.equal(warnings.length,1);
  await assert.rejects(nameTopic(small,'subject',new AbortController().signal,2),/timed out/);assert.equal(signal?.aborted,true);
});
function gateFixture(classify: Parameters<typeof createGate>[0]['classify'] = async () => undefined) {
  const topics = noTopics(), marks: object[] = [], failures: unknown[] = [];
  let id = 0;
  const changed: (() => void)[] = [];
  const gate = createGate({
    topics: () => topics, classify, named: () => {},
    id: () => (++id).toString(16).padStart(8, '0'),
    made: topic => stepTopics(topics, made(topic)),
    dropped: topic => stepTopics(topics, edit(topic, { type: 'dropped' })),
    mark: async details => { marks.push(details); stepTopics(topics, marker(details.turn, details.origin)); },
    changed: () => { for (const listener of changed.splice(0)) listener(); },
    failed: error => { failures.push(error); },
  });
  const nextChange = () => new Promise<void>(resolve => changed.push(resolve));
  return { gate, topics, marks, failures, nextChange };
}
test('a pending peer skips to later input and joins its classified topic', {timeout:1000},async()=>{
  const answer=Promise.withResolvers<typeof A|undefined>(),called=Promise.withResolvers<void>();const {gate,marks}=gateFixture(async()=>answer.promise);
  assert.equal((await gate.enter({source:{type:'peer',from:{name:'peer',session:'peer'},text:'report',steer:false},send:()=>{called.resolve();return Promise.resolve('run')}})).type,'held');
  const later=await gate.enter({source:{type:'chosen',topic:A},send:async()=> 'run'});assert.equal(later.type,'sent');gate.event('agent_start');await gate.enter({source:{type:'chosen',topic:A},send:async()=> 'run'});
  answer.resolve(A);await called.promise;assert.equal(marks.length,1);
});
test('user, inherited report and job sources never enter the classifier',{timeout:1000},async()=>{
  let calls=0;const {gate,topics}=gateFixture(async()=>{calls++;return A});stepTopics(topics,marker(P));
  for(const source of [{type:'chosen' as const,topic:A},{type:'current' as const},{type:'turn' as const,turn:P},{type:'turn' as const,turn:undefined}]){const result=await gate.enter({source,send:async()=> 'none'});assert.equal(result.type,'sent');if(result.type==='sent')await result.accepted}assert.equal(calls,0);
});
test('a none peer choice starts a new topic and a running steer makes no call',{timeout:1000},async()=>{
  let calls=0;const delivered=Promise.withResolvers<void>(),fixture=gateFixture(async()=>{calls++;return undefined});
  await fixture.gate.enter({source:{type:'peer',from:{name:'peer'},text:'new subject',steer:false},send:async()=>{delivered.resolve();return 'run'}});await delivered.promise;const topic=fixture.gate.turn();assert.ok(topic);assert.equal(calls,1);fixture.gate.event('agent_start');await fixture.gate.enter({source:{type:'peer',from:{name:'peer'},text:'steer',steer:true},send:async()=> 'run'});assert.equal(calls,1);assert.equal(fixture.gate.turn(),topic);
});
test('reset aborts a pending peer and ignores a late answer',{timeout:1000},async()=>{
  const answer=Promise.withResolvers<typeof A|undefined>();let signal:AbortSignal|undefined,sent=false;const {gate}=gateFixture(async(_from,_text,abort)=>{signal=abort;return answer.promise});
  await gate.enter({source:{type:'peer',from:{name:'peer'},text:'report',steer:false},send:async()=>{sent=true;return 'run'}});gate.reset();assert.equal(signal?.aborted,true);answer.resolve(A);await gate.enter({source:{type:'chosen',topic:B},send:async()=> 'none'});assert.equal(sent,false);
});
test('rebase keeps held inputs and restarts only a pending peer',{timeout:1000},async()=>{
  const calls:{signal:AbortSignal;answer:ReturnType<typeof Promise.withResolvers<typeof A|undefined>>}[]=[],order:string[]=[];const {gate,nextChange}=gateFixture(async(_from,_text,signal)=>{const answer=Promise.withResolvers<typeof A|undefined>();calls.push({signal,answer});return answer.promise});
  const active=pendingSend();await gate.enter({source:{type:'chosen',topic:A},send:active.send});
  await gate.enter({source:{type:'peer',from:{name:'peer'},text:'report',steer:false},send:async()=>{order.push('peer');return 'none'}});
  await gate.enter({source:{type:'chosen',topic:B},send:async()=>{order.push('user');return 'none'}});gate.rebase();assert.equal(calls[0].signal.aborted,true);assert.equal(calls.length,2);calls[0].answer.resolve(A);const changed=nextChange();calls[1].answer.resolve(B);await changed;active.accepted.resolve('none');
  const flushed=Promise.withResolvers<void>();await gate.enter({source:{type:'chosen',topic:C},send:async()=>{flushed.resolve();return 'none'}});await flushed.promise;assert.deepEqual(order,['peer','user']);
});
function pendingSend() {
  const accepted = Promise.withResolvers<'run' | 'none'>(), called = Promise.withResolvers<void>();
  return { send: () => { called.resolve(); return accepted.promise; }, accepted, called: called.promise };
}
test('inherited deliveries reserve separate turns in arrival order', { timeout: 1000 }, async () => {
  const { gate, topics, marks } = gateFixture();
  stepTopics(topics, marker(P)); stepTopics(topics, marker(Q, { type: 'topic', topic: B })); stepTopics(topics, marker(R, { type: 'topic', topic: C }));
  const inputs = [P, Q, R].map(origin => ({ origin, ...pendingSend() }));
  for (const [index, input] of inputs.entries()) {
    const decision = await gate.enter({ source: { type: 'turn', turn: input.origin }, send: input.send });
    assert.deepEqual(decision.type, index === 0 ? 'sent' : 'held');
  }
  assert.deepEqual(marks.length, 1);
  for (const input of inputs) {
    await input.called;
    input.accepted.resolve('run'); gate.event('agent_start'); gate.event('agent_settled');
  }
  assert.deepEqual(marks.map(mark => turnDetails(mark)?.origin), [P, Q, R].map(turn => ({ type: 'turn', turn })));
});
for (const running of [A, B] as const) test(`an inherited input cannot join an unrelated turn in ${running}`, { timeout: 1000 }, async () => {
  const { gate, topics, marks } = gateFixture();
  stepTopics(topics, marker(P));
  const first = await gate.enter({ source: { type: 'chosen', topic: running }, send: async () => 'run' });
  assert.ok(first.type === 'sent'); await first.accepted;
  gate.event('agent_start');
  const report = pendingSend();
  assert.deepEqual(await gate.enter({ source: { type: 'turn', turn: P }, send: report.send }), { type: 'held' });
  gate.event('agent_settled'); await report.called;
  assert.deepEqual(marks.at(-1), { turn: turn('00000002'), origin: { type: 'turn', turn: P } });
  assert.deepEqual(gate.turn(), A);
  report.accepted.resolve('run');
});
test('an inherited input joins a descendant of its source', async () => {
  const { gate, topics, marks } = gateFixture();
  stepTopics(topics, marker(P));
  const first = await gate.enter({ source: { type: 'turn', turn: P }, send: async () => 'run' });
  assert.ok(first.type === 'sent'); await first.accepted; gate.event('agent_start');
  const joined = await gate.enter({ source: { type: 'turn', turn: P }, send: async () => 'run' });
  assert.ok(joined.type === 'sent'); await joined.accepted;
  assert.deepEqual(marks, [{ turn: turn('00000001'), origin: { type: 'turn', turn: P } }]);
});
test('an undefined origin uses the first topic, and an unknown origin uses current', async () => {
  const { gate, topics, marks } = gateFixture();
  stepTopics(topics, message('user', 9, 'Legacy'));
  const first = await gate.enter({ source: { type: 'chosen', topic: A }, send: async () => 'run' });
  assert.ok(first.type === 'sent'); await first.accepted; gate.event('agent_start');
  const joined = await gate.enter({ source: { type: 'turn', turn: P }, send: async () => 'run' });
  assert.ok(joined.type === 'sent'); await joined.accepted;
  const inherited = pendingSend();
  assert.deepEqual(await gate.enter({ source: { type: 'turn', turn: undefined }, send: inherited.send }), { type: 'held' });
  gate.event('agent_settled'); await inherited.called;
  assert.deepEqual(marks.at(-1), { turn: turn('00000002'), origin: { type: 'topic', topic: topic('dddddddd') } });
  inherited.accepted.resolve('run');
});
test('an inherited input joins its own source turn', async () => {
  const { gate, marks } = gateFixture();
  const first = await gate.enter({ source: { type: 'chosen', topic: A }, send: async () => 'run' });
  assert.ok(first.type === 'sent'); await first.accepted;
  gate.event('agent_start');
  const joined = await gate.enter({ source: { type: 'turn', turn: turn('00000001') }, send: async () => 'run' });
  assert.ok(joined.type === 'sent'); await joined.accepted;
  assert.deepEqual(marks.length, 1);
});
for (const outcome of ['run', 'none', 'error'] as const) test(`an in-flight join survives settlement: ${outcome}`, { timeout: 1000 }, async () => {
  const { gate, nextChange, marks } = gateFixture();
  const first = pendingSend(), join = pendingSend(), other = pendingSend();
  const decision = await gate.enter({ source: { type: 'chosen', topic: A }, send: first.send });
  assert.ok(decision.type === 'sent'); first.accepted.resolve('run'); await decision.accepted;
  const started = nextChange(); gate.event('agent_start'); await started;
  await gate.enter({ source: { type: 'chosen', topic: B }, send: other.send, prompt: { text: 'B', attachments: [] } });
  const joining = gate.enter({ source: { type: 'chosen', topic: A }, send: join.send });
  await join.called;
  const settled = nextChange(); gate.event('agent_settled'); await settled;
  assert.deepEqual(gate.turn(), A);
  assert.deepEqual(gate.held().map(row => row.topic), [B]);
  if (outcome === 'error') { join.accepted.reject(new Error('join')); await assert.rejects(joining, /join/); }
  else { join.accepted.resolve(outcome); await joining; }
  if (outcome === 'run') {
    assert.deepEqual(gate.turn(), A);
    const running = nextChange(); gate.event('agent_start'); await running;
    gate.event('agent_settled');
  }
  await other.called;
  assert.deepEqual(gate.turn(), B);
  assert.deepEqual(marks.length, 2);
  other.accepted.resolve('none');
});
test('gate holds during preflight, then joins only the running topic', async () => {
  const { gate, marks } = gateFixture();
  const first = pendingSend(), same = pendingSend(), other = pendingSend();
  const sent = gate.enter({ source: { type: 'chosen', topic: A }, send: first.send });
  await first.called;
  assert.deepEqual(gate.turn(), A);
  assert.deepEqual(await gate.enter({ source: { type: 'chosen', topic: A }, send: same.send, prompt: { text: 'same', attachments: [] } }), { type: 'held' });
  assert.deepEqual(await gate.enter({ source: { type: 'chosen', topic: B }, send: other.send, prompt: { text: 'other', attachments: [] } }), { type: 'held' });
  assert.deepEqual(gate.held(), [{ topic: A, text: 'same', attachments: [] }, { topic: B, text: 'other', attachments: [] }]);
  assert.deepEqual(marks.length, 1);
  gate.event('agent_start');
  await same.called;
  same.accepted.resolve('run'); first.accepted.resolve('run');
  const decision = await sent;
  assert.ok(decision.type === 'sent');
  assert.deepEqual(await decision.accepted, 'run');
  assert.deepEqual(gate.held(), [{ topic: B, text: 'other', attachments: [] }]);
  gate.event('agent_settled');
  await other.called;
  assert.deepEqual(gate.turn(), B);
  assert.deepEqual(marks.length, 2);
  other.accepted.resolve('none');
});
test('gate holds during outside compaction, not inside a turn', async () => {
  const { gate } = gateFixture();
  const first = pendingSend(), other = pendingSend();
  gate.event('compaction_start');
  assert.deepEqual(await gate.enter({ source: { type: 'chosen', topic: A }, send: first.send }), { type: 'held' });
  gate.event('compaction_end');
  await first.called;
  gate.event('agent_start'); first.accepted.resolve('run');
  gate.event('compaction_start');
  assert.deepEqual(await gate.enter({ source: { type: 'chosen', topic: B }, send: other.send }), { type: 'held' });
  gate.event('compaction_end');
  assert.deepEqual(gate.turn(), A);
  gate.event('agent_settled');
  await other.called; other.accepted.resolve('none');
});
test('gate handles no-run and refused preflights and takes the next input', async () => {
  for (const outcome of ['none', 'error'] as const) {
    const { gate } = gateFixture();
    const first = pendingSend(), next = pendingSend();
    const entering = await gate.enter({ source: { type: 'chosen', topic: A }, send: first.send });
    assert.ok(entering.type === 'sent');
    await first.called;
    await gate.enter({ source: { type: 'chosen', topic: B }, send: next.send });
    if (outcome === 'none') { first.accepted.resolve('none'); assert.deepEqual(await entering.accepted, 'none'); }
    else { first.accepted.reject(new Error('preflight')); await assert.rejects(entering.accepted, /preflight/); }
    await next.called;
    assert.deepEqual(gate.turn(), B);
    next.accepted.resolve('none');
  }
});
test('gate suspension preserves held inputs until resume; reset drops them', async () => {
  const { gate, marks } = gateFixture();
  const send = pendingSend();
  gate.suspend();
  assert.deepEqual(await gate.enter({ source: { type: 'chosen', topic: A }, send: send.send, prompt: { text: 'held', attachments: [] } }), { type: 'held' });
  gate.event('agent_settled');
  assert.deepEqual(marks, []);
  gate.resume(); await send.called;
  assert.deepEqual(gate.turn(), A);
  gate.reset(); send.accepted.resolve('none');
  assert.deepEqual(gate.turn(), undefined);
  assert.deepEqual(gate.held(), []);
});
test('taking back a prompt keeps held reports and job notices', { timeout: 1000 }, async () => {
  const { gate, topics, marks } = gateFixture();
  stepTopics(topics, marker(P)); stepTopics(topics, marker(Q));
  const first = await gate.enter({ source: { type: 'chosen', topic: B }, send: async () => 'run' });
  assert.ok(first.type === 'sent'); await first.accepted; gate.event('agent_start');
  await gate.enter({ source: { type: 'chosen', topic: A }, send: async () => 'run', prompt: { text: 'take back', attachments: [] } });
  const report = pendingSend(), job = pendingSend(), probe = pendingSend();
  await gate.enter({ source: { type: 'turn', turn: P }, send: report.send });
  await gate.enter({ source: { type: 'turn', turn: Q }, send: job.send });
  assert.deepEqual(gate.takeBack(A), [{ topic: A, text: 'take back', attachments: [] }]);
  gate.event('agent_settled');
  await gate.enter({ source: { type: 'chosen', topic: C }, send: probe.send });
  assert.deepEqual(gate.turn(), A);
  await report.called; report.accepted.resolve('run'); gate.event('agent_start'); gate.event('agent_settled');
  await job.called; job.accepted.resolve('run'); gate.event('agent_start'); gate.event('agent_settled');
  await probe.called; probe.accepted.resolve('none');
  assert.deepEqual(marks.map(mark => turnDetails(mark)?.origin), [{ type: 'topic', topic: B }, { type: 'turn', turn: P }, { type: 'turn', turn: Q }, { type: 'topic', topic: C }]);
});
test('a held input cannot be retracted while its turn marker is recorded', { timeout: 1000 }, async () => {
  const topics = noTopics(), marking = Promise.withResolvers<void>(), marked = Promise.withResolvers<void>(), sent = Promise.withResolvers<void>();
  let sends = 0;
  const gate = createGate({
    topics: () => topics, classify: async () => undefined, named() {}, id: () => '11111111',
    made: topic => stepTopics(topics, made(topic)),
    dropped: topic => stepTopics(topics, edit(topic, { type: 'dropped' })),
    mark: async details => { marking.resolve(); await marked.promise; stepTopics(topics, marker(details.turn, details.origin)); },
    changed() {}, failed(error) { throw error; },
  });
  gate.suspend();
  await gate.enter({ source: { type: 'chosen', topic: A }, prompt: { text: 'first', attachments: [] }, send: async () => { sends++; sent.resolve(); return 'run'; } });
  await gate.enter({ source: { type: 'chosen', topic: B }, prompt: { text: 'second', attachments: [] }, send: async () => { throw new Error('Removed input was sent'); } });
  gate.resume(); await marking.promise;
  assert.deepEqual(gate.takeBack(A), [], 'an input recording its turn marker is no longer retractable');
  assert.equal(gate.remove(0, 'first'), false);
  assert.equal(gate.remove(1, 'second'), true);
  assert.deepEqual(gate.held(), [{ topic: A, text: 'first', attachments: [] }]);
  assert.equal(hasTopic(topics, A), true);
  marked.resolve(); await sent.promise;
  assert.equal(sends, 1);
  assert.deepEqual(gate.held(), []);
  assert.equal(hasTopic(topics, A), true);
});
test('gate take-back and removal drop only unused new topics', async () => {
  const { gate, topics } = gateFixture();
  gate.event('compaction_start');
  const input = { source: { type: 'chosen' as const, topic: A }, send: async () => 'run' as const, prompt: { text: 'held', attachments: [] } };
  await gate.enter(input);
  assert.deepEqual(gate.remove(0, 'changed'), false);
  assert.deepEqual(gate.takeBack(A), [{ topic: A, text: 'held', attachments: [] }]);
  assert.deepEqual(topicList(topics), []);
  await gate.enter({ ...input, source: { type: 'chosen', topic: B } });
  assert.deepEqual(gate.remove(0, 'held'), true);
  assert.deepEqual(topicList(topics), []);
});
test('a gate restores a taken-back topic and starts its next input', async () => {
  const { gate, topics } = gateFixture();
  const sending = pendingSend();
  const input = { source: { type: 'chosen' as const, topic: A }, send: sending.send, prompt: { text: 'again', attachments: [] } };
  gate.event('compaction_start');
  await gate.enter(input); gate.takeBack(A);
  assert.deepEqual(hasTopic(topics, A), false);
  await gate.enter(input);
  assert.deepEqual(topicList(topics, new Set(gate.held().map(row => row.topic))), [row()]);
  gate.event('compaction_end'); await sending.called;
  assert.deepEqual(gate.turn(), A);
  assert.deepEqual(topicList(topics), [row()]);
  sending.accepted.resolve('none');
});
test('taking back one topic does not drop an ensured command topic', async () => {
  const { gate, topics } = gateFixture();
  gate.ensure(A);
  gate.event('compaction_start');
  await gate.enter({ source: { type: 'chosen', topic: B }, send: async () => 'run', prompt: { text: 'held', attachments: [] } });
  gate.takeBack(B);
  assert.equal(hasTopic(topics, A), true);
  assert.deepEqual(topicList(topics), []);
});
test('a refused held input reports failure and starts the one after it', async () => {
  const { gate, failures } = gateFixture();
  const first = pendingSend(), second = pendingSend();
  gate.event('compaction_start');
  await gate.enter({ source: { type: 'chosen', topic: A }, send: first.send });
  await gate.enter({ source: { type: 'chosen', topic: B }, send: second.send });
  gate.event('compaction_end');
  await first.called;
  const error = new Error('held preflight');
  first.accepted.reject(error);
  await second.called;
  assert.deepEqual(failures, [error]);
  assert.deepEqual(gate.turn(), B);
  second.accepted.resolve('none');
});
test('gate current follows a running external run or the newest topic', async () => {
  const { gate, topics, marks } = gateFixture();
  stepTopics(topics, marker());
  gate.event('agent_start');
  const send = pendingSend();
  const sent = gate.enter({ source: { type: 'current' }, send: send.send });
  await send.called; send.accepted.resolve('run');
  const decision = await sent;
  assert.ok(decision.type === 'sent');
  assert.deepEqual(await decision.accepted, 'run');
  assert.deepEqual(gate.turn(), A);
  assert.deepEqual(marks, []);
});
