import assert from 'node:assert/strict';
import { parseTopicId } from './records.ts';
import { test } from 'node:test';
import { heldAnchor, scrollInitial, scrollMemory, scrollStored, reduce, place, type State, type Row, type ItemId, type Lookup } from './page/scroll.ts';

type Event = import('./page/scroll.ts').ScrollEvent;
type Placement = import('./page/scroll.ts').Measure;
type ScrollEvent = Event extends infer E ? E extends import('./page/scroll.ts').Observation ? Omit<E, keyof import('./page/scroll.ts').Observation | 'layout'> : E extends { type: 'item' } ? Omit<E, 'focused'> : E : never;
type TestEvent = ScrollEvent | { type: 'frame' };
type Measure = Omit<Placement, 'settled' | 'layout' | 'scrolled' | 'end' | 'lead' | 'tail'> & Partial<Pick<Placement, 'settled' | 'layout' | 'scrolled' | 'end' | 'lead' | 'tail'>>;
function scrollUpdate(state: State, events: readonly TestEvent[], m: Measure) {
  const measured = { ...m, end: m.end ?? m.max, lead: m.lead ?? 14, tail: m.tail ?? m.max + m.viewport };
  const layout = events.some(event => event.type === 'layout' || event.type === 'history' || event.type === 'resize');
  const observations: Event[] = events.filter(event => event.type !== 'frame').map(event => {
    switch (event.type) {
      case 'input': case 'focus': case 'visibility': case 'latest': case 'resize': case 'scope': return { ...measured, ...event };
      case 'scroll': return { ...measured, ...event, layout };
      case 'item': return { ...event, focused: m.focused && m.visible };
      default: return event;
    }
  });
  const reduced = reduce(state, observations);
  return place(reduced.state, { ...measured, settled: m.settled ?? true, layout: events.some(event => event.type === 'layout' && event.cause === 'toggle') ? 'toggle' : layout ? 'layout' : 'none', scrolled: reduced.scrolled });
}
test('unit3 a new-group composer landing uses its title without changing message geometry', () => {
  const A=parseTopicId('aaaaaaaa');assert.ok(A);
  let state=scrollInitial({view:'root',sessionId:'s',type:'root',selection:{type:'all'}});state.transcript='e';
  state=reduce(state,[{type:'submit',origin:'composer',id:1,topic:A,after:6,epoch:'e'},{type:'send-result',id:1,result:'started'}]).state;
  const title={kind:'topic-title' as const,source:{kind:'item' as const,seq:7}};
  const result=scrollUpdate(state,[],{now:1000,top:0,max:2000,viewport:500,width:460,dock:100,origin:0,lead:54,focused:true,visible:true,reducedMotion:true,sent:title,lookup:item=>({kind:'mounted',row:{item,top:item.kind==='message'&&item.row?.kind==='topic-title'?600:644,bottom:680}})});
  assert.equal(result.decision.scrollTop,546);
  assert.deepEqual(result.state.mode,{kind:'reader',anchor:{item:{kind:'message',seq:7,row:title},offset:54,edge:'row'}});
  assert.equal(result.state.turnTop,590);
});
test('unit3 decorated reader anchors survive resized and prepended history', () => {
  for (const kind of ['topic-title', 'reply'] as const) {
    const anchor = { item: {kind:'message' as const,seq:7,row:{kind,source:{kind:'item' as const,seq:7}}},offset:-12,edge:'row' as const };
    const state=scrollInitial({view:'root',sessionId:'s',type:'root',selection:{type:'all'}});state.mode={kind:'reader',anchor};
    const resized=scrollUpdate(state,[{type:'resize'}],{now:1000,top:200,max:2000,viewport:500,width:700,dock:100,origin:0,focused:false,visible:true,reducedMotion:true,lookup:item=>({kind:'mounted',row:{item,top:450,bottom:480}})});
    assert.equal(resized.decision.scrollTop,462);
    assert.deepEqual(scrollMemory(resized.state).positions[0].anchor,anchor);
    const history=scrollUpdate(resized.state,[{type:'history'}],{now:1001,top:462,max:2500,viewport:500,width:700,dock:100,origin:0,focused:false,visible:true,reducedMotion:true,lookup:item=>({kind:'mounted',row:{item,top:750,bottom:780}})});
    assert.equal(history.decision.scrollTop,762);
    assert.deepEqual(history.state.mode,{kind:'reader',anchor});
  }
});
test('reading a message does not make a newly exposed text block unread', () => {
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  let state = scrollInitial({ view: 'root', sessionId: 's', type: 'root', selection: { type: 'topic', topic: A } });
  state.mode = { kind: 'reader' }; state.transcript = 'e';
  const event: Event = { type: 'item', seq: 10, topic: A, kind: 'assistant', shown: true, visible: true, appended: true, focused: true, rows: [{ row: { kind: 'text', source: { kind: 'block', seq: 10, index: 0 } }, visible: true }] };
  state = reduce(state, [event]).state;
  const candidate = state.unread.candidates.get(10); assert.ok(candidate);
  state.unread.candidates.set(10, { ...candidate, status: 'read' });
  state = reduce(state, [{ ...event, rows: [{ row: { kind: 'text', source: { kind: 'block', seq: 10, index: 1 } }, visible: true }] }]).state;
  assert.deepEqual(state.unread.candidates.get(10)?.status === 'unread', false);
});
test('unread divider holds after reading, and clears on a send', () => {
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  let state = scrollInitial({ view: 'root', sessionId: 's', type: 'root', selection: { type: 'topic', topic: A } }); state.mode = { kind: 'reader' }; state.transcript = 'e';
  state = reduce(state, [{ type: 'item', seq: 10, topic: A, kind: 'assistant', shown: true, visible: true, appended: true, focused: false }]).state;
  assert.deepEqual(state.divider, { type: 'at', seq: 10 });
  state = reduce(state, [{ type: 'latest', top: 0, max: 0, now: 0, focused: true, visible: true, reducedMotion: true }]).state;
  assert.deepEqual(state.divider, { type: 'at', seq: 10 });
  state = reduce(state, [{ type: 'submit', origin: 'composer', id: 1, topic: A, after: 10, epoch: 'e' }]).state;
  assert.deepEqual(state.divider, { type: 'cleared' });
});
test('one message ledger is shared across all and topic visits and serialized once', () => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const all = { view: 'root', sessionId: 's', type: 'root' as const, selection: { type: 'all' as const } };
  let state = reduce(scrollInitial(all), [{ type: 'reset', epoch: 'e' }]).state; state.mode = { kind: 'reader' };
  const event: Event = { type: 'item', seq: 10, topic: A, kind: 'assistant', shown: true, visible: true, appended: true, focused: false, rows: [0, 1].map(index => ({ row: { kind: 'text', source: { kind: 'block', seq: 10, index } }, visible: true })) };
  state = reduce(state, [event, { ...event, seq: 11, topic: B, shown: false, rows: [] }]).state;
  assert.equal(state.unread.candidates.size, 2);
  state = reduce(state, [{ type: 'latest', top: 0, max: 0, now: 0, focused: true, visible: true, reducedMotion: true }]).state;
  assert.equal(state.unread.candidates.get(10)?.status, 'read'); assert.equal(state.unread.candidates.get(11)?.status, 'unread');
  state = reduce(state, [{ type: 'scope', scope: { ...all, selection: { type: 'topic', topic: A } } }, { ...event, appended: false }]).state;
  assert.equal(state.unread.candidates.get(10)?.status, 'read');
  const memory = scrollMemory(state); assert.deepEqual(memory.ledger?.candidates.map(([seq, candidate]) => [seq, candidate.status]), [[10, 'read'], [11, 'unread']]);
  assert.equal(memory.positions.length, 2);
  for (const epoch of ['e', 'new']) {
    const restored: State = reduce(scrollInitial(all, memory), [{ type: 'reset', epoch }, { ...event, appended: false }]).state;
    assert.equal(restored.unread.candidates.get(10)?.status, 'read');
    assert.equal(restored.unread.candidates.has(11), epoch === 'e');
  }
});
test('reply sends acknowledge and track own messages without a sent-turn landing', () => {
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  let state = scrollInitial({ view: 'root', sessionId: 's', type: 'root', selection: { type: 'all' } }); state.mode = { kind: 'reader' }; state.transcript = 'e';
  state = reduce(state, [{ type: 'submit', origin: 'reply', id: 1, topic: A, after: 10, epoch: 'e' }, { type: 'send-result', id: 1, result: 'started' }, { type: 'item', seq: 11, topic: A, kind: 'user', shown: true, visible: true, appended: true, focused: true }]).state;
  assert.equal(state.mode.kind, 'reader'); assert.equal(state.room, undefined);
  assert.equal(state.unread.candidates.get(11)?.status, 'own');
});
test('snapshot receipt classification is independent of item order and live arrivals', () => {
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  const scope = { view: 'root', sessionId: 's', type: 'root' as const, selection: { type: 'all' as const } };
  const item = (seq: number, appended = false): Event => ({ type: 'item', seq, topic: A, kind: 'assistant', shown: true, visible: true, appended, focused: false });
  for (const restored of [false, true]) for (const reverse of [false, true]) for (const stateFirst of [false, true]) {
    const memory = { positions: [], ...(restored ? { ledger: { view: 'root', sessionId: 's', epoch: 'e', lastSeq: 5, candidates: [] } } : {}) };
    const items = [item(4), item(7)]; if (reverse) items.reverse();
    const initial = scrollInitial(stateFirst ? scope : { view: '', sessionId: undefined, type: 'view' }, memory);
    const state = reduce(initial, [{ type: 'reset', epoch: 'e' }, ...items, ...(stateFirst ? [] : [{ type: 'scope' as const, scope }]), item(8, true)]).state;
    assert.deepEqual([4, 7, 8].map(seq => state.unread.candidates.get(seq)?.status), ['read', restored ? 'unread' : 'read', 'unread']);
    assert.equal(state.unread.lastSeq, 8);
  }
});
test('destination sends leave other topics unread even when their delayed result arrives there', () => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'), C = parseTopicId('cccccccc'); assert.ok(A && B && C);
  const scope = { view: 'root', sessionId: 's', type: 'root' as const, selection: { type: 'all' as const } };
  let state = reduce(scrollInitial(scope), [{ type: 'reset', epoch: 'e' }]).state; state.mode = { kind: 'reader' };
  const item = (seq: number, topic: typeof A): Event => ({ type: 'item', seq, topic, kind: 'assistant', shown: true, visible: true, appended: true, focused: false });
  state = reduce(state, [item(1, A), item(2, B), { type: 'submit', origin: 'composer', id: 1, topic: C, after: 2, epoch: 'e' }]).state;
  assert.deepEqual([1, 2].map(seq => state.unread.candidates.get(seq)?.status), ['unread', 'unread']); assert.deepEqual(state.divider, { type: 'cleared' });
  state = reduce(state, [{ type: 'submit', origin: 'composer', id: 2, topic: A, after: 2, epoch: 'e' }, { type: 'scope', scope: { ...scope, selection: { type: 'topic', topic: B } } }, item(3, B), { type: 'send-result', id: 2, result: 'started' }]).state;
  assert.equal(state.unread.candidates.get(1)?.status, 'read'); assert.equal(state.unread.candidates.get(3)?.status, 'unread'); assert.equal(state.room, undefined);
});
test('unchanged message geometry reuses the ledger and a batch leaves its input untouched', () => {
  const A = parseTopicId('aaaaaaaa'); assert.ok(A);
  const scope = { view: 'root', sessionId: 's', type: 'root' as const, selection: { type: 'all' as const } };
  const initial = scrollInitial(scope); initial.mode = { kind: 'reader' };
  const item: Event = { type: 'item', seq: 1, topic: A, kind: 'assistant', shown: true, visible: true, appended: true, focused: false };
  const first = reduce(initial, [item, { ...item, seq: 2 }]).state;
  assert.equal(initial.unread.candidates.size, 0); assert.equal(first.unread.candidates.size, 2);
  const next = reduce(first, [{ ...item, appended: false }, { ...item, seq: 2, appended: false }]).state;
  assert.equal(next.unread.candidates, first.unread.candidates);
  assert.equal(next.divider, first.divider);
});
test('scroll-only events do not scan a waiting divider ledger', () => {
  const state = scrollInitial({ view: 'root', sessionId: 's', type: 'root', selection: { type: 'all' } }); state.mode = { kind: 'reader' };
  let inspected = 0;
  state.unread.candidates.set(1, { kind: 'assistant', get status() { inspected++; return 'read' as const; }, rows: [] });
  reduce(state, [{ type: 'layout', cause: 'layout' }]);
  assert.equal(inspected, 0);
});
test('divider anchors retain the measured message-content offset', () => {
  const anchor = { item: { kind: 'message' as const, seq: 3, row: { kind: 'unread' as const, source: { kind: 'item' as const, seq: 3 } } }, offset: -10, edge: 'row' as const };
  const lookup = (item: ItemId): Lookup => ({ kind: 'mounted', row: { item, top: item.kind === 'message' && item.row ? 100 : 123, bottom: 150 } });
  assert.deepEqual(heldAnchor(anchor, lookup), { item: { kind: 'message', seq: 3 }, offset: 13, edge: 'row' });
});
test('held and saved anchors name the item instead of its visit-local divider', () => {
  const state = scrollInitial({ view: 'root', sessionId: 's', type: 'root', selection: { type: 'all' } });
  const anchor = { item: { kind: 'message' as const, seq: 3, row: { kind: 'unread' as const, source: { kind: 'item' as const, seq: 3 } } }, offset: -10, edge: 'row' as const };
  const taken = heldAnchor(anchor, item => ({ kind: 'mounted', row: { item, top: 100, bottom: 150 } }));
  state.mode = { kind: 'reader', anchor: taken };
  const expected = { item: { kind: 'message', seq: 3 }, offset: -10, edge: 'row' };
  assert.deepEqual(scrollMemory(state).positions[0]?.anchor, expected);
  assert.deepEqual(reduce(state, [{ type: 'layout', cause: 'toggle', anchor: taken }]).state.mode, { kind: 'reader', anchor: expected });
  state.mode = { kind: 'landing', target: { at: 'reader', anchor } };
  assert.equal(scrollMemory(state).positions[0]?.anchor, undefined);
});
test('topic scope keeps candidates and transcript and restores its own anchor', () => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  let state = scrollInitial({ view: 'root', sessionId: 's', type: 'root', selection: { type: 'topic', topic: A } });
  const anchor = { item: { kind: 'message' as const, seq: 1 }, edge: 'row' as const, offset: -12 };
  state.mode = { kind: 'reader', anchor }; state.transcript = 'epoch';
  state.unread.candidates.set(10, { kind: 'assistant', status: 'unread', rows: [{ visible: true }] });
  state = reduce(state, [{ type: 'scope', scope: { view: 'root', sessionId: 's', type: 'root', selection: { type: 'topic', topic: B } } }]).state;
  assert.deepEqual(state.scope.type === 'root' && state.scope.selection.type === 'topic' && state.scope.selection.topic, B); assert.deepEqual(state.transcript, 'epoch');
  assert.deepEqual(state.unread.candidates.get(10)?.rows.some(row => row.visible), false);
  state = reduce(state, [{ type: 'scope', scope: { view: 'root', sessionId: 's', type: 'root', selection: { type: 'topic', topic: A } } }]).state;
  assert.deepEqual(state.mode, { kind: 'landing', target: { at: 'unread', otherwise: { at: 'anchor', saved: state.saved.get('root:topic:' + A) } } });
});
test('a hidden topic message stays unread until shown and wins over the saved anchor', () => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  let state = scrollInitial({ view: 'root', sessionId: 's', type: 'root', selection: { type: 'topic', topic: A } }); state.mode = { kind: 'following' }; state.transcript = 'epoch';
  state = reduce(state, [{ type: 'item', seq: 10, kind: 'assistant', shown: false, visible: false, appended: true, focused: true }]).state;
  assert.deepEqual(state.unread.candidates.get(10)?.status, 'unread');
  const saved = { scope: { view: 'root', sessionId: 's', type: 'root' as const, selection: { type: 'topic' as const, topic: B } }, anchor: { item: { kind: 'message' as const, seq: 2 }, edge: 'row' as const, offset: 0 }, transcript: 'epoch' };
  state.saved.set('root:' + B, saved);
  state = reduce(state, [{ type: 'scope', scope: saved.scope }]).state;
  assert.deepEqual(state.mode.kind === 'landing' && state.mode.target.at, 'unread');
  state = reduce(state, [{ type: 'item', seq: 10, kind: 'assistant', shown: true, visible: true, appended: false, focused: false }]).state;
  assert.deepEqual(state.mode, { kind: 'landing', target: { at: 'reader', lead: true, anchor: { item: { kind: 'message', seq: 10, row: { kind: 'unread', source: { kind: 'item', seq: 10 } } }, edge: 'row', offset: 0 } } });
  assert.deepEqual(state.unread.candidates.get(10)?.status, 'unread');
  const landed = scrollUpdate(state, [], {
    now: 1000, top: 0, max: 1000, viewport: 500, width: 700, dock: 250, origin: 0, lead: 54,
    focused: true, visible: true, reducedMotion: true,
    lookup: () => ({ kind: 'mounted', row: row(10, 600) }),
  });
  assert.equal(landed.decision.scrollTop, 546);
  assert.deepEqual(landed.state.mode, { kind: 'reader', anchor: { item: { kind: 'message', seq: 10 }, edge: 'row', offset: 54 } });
});
test('settled readers acknowledge only fully visible mounted rows while focused and visible', () => {
  const state = scrollInitial(scope); state.mode = { kind: 'reader' };
  for (const seq of [0, 1, 2, 3, 4]) state.unread.candidates.set(seq, { kind: 'assistant', status: seq === 4 ? 'own' : 'unread', rows: [{ visible: true }] });
  const m: Placement = { now: 1000, top: 100, max: 900, end: 900, lead: 14, tail: 1400, viewport: 500, width: 700, dock: 250, origin: 0, focused: true, visible: true, reducedMotion: true, settled: true, layout: 'none', scrolled: false,
    lookup: item => item.kind === 'message' ? { kind: item.seq === 3 ? 'unmounted' : 'mounted', row: row(item.seq, item.seq === 0 ? 99 : item.seq === 2 ? 251 : 100) } : { kind: 'removed' } };
  for (const changes of [{ focused: false }, { visible: false }, { settled: false }]) {
    assert.equal(place(state, { ...m, ...changes }).state.unread.candidates.get(1)?.status, 'unread');
  }
  const placed = place(state, m).state;
  assert.deepEqual([...placed.unread.candidates.values()].map(candidate => candidate.status), ['unread', 'read', 'unread', 'unread', 'own']);
  assert.equal(state.unread.candidates.get(1)?.status, 'unread');
  assert.equal(placed.mode.kind, 'reader');
});

test('a moved-turn navigation lands at the measured lead and then keeps its true offset', () => {
  const f = fixture(), anchor = { item: { kind: 'message' as const, seq: 10 }, offset: 0, edge: 'row' as const };
  const landed = f.step([{ type: 'navigate', anchor, lead: true }], { top: 0, lead: 54, rows: [row(10, 600)], loaded: [anchor.item] });
  assert.equal(landed.decision.scrollTop, 546);
  assert.deepEqual(landed.state.mode, { kind: 'reader', anchor: { ...anchor, offset: 54 } });
  assert.equal(f.step([{ type: 'layout', cause: 'layout' }], { lead: 70, rows: [row(10, 650)] }).decision.scrollTop, 596);
});
for (const shown of [false, true]) test(`pending sends of other topics survive an active send (${shown})`, () => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'), C = parseTopicId('cccccccc'); assert.ok(A && B && C);
  let state = scrollInitial({ view: 'root', sessionId: 's', type: 'root', selection: { type: 'topic', topic: A } });
  state = reduce(state, [
    { type: 'submit', origin: 'composer', id: 1, topic: B, after: 0, epoch: 'e' }, { type: 'send-result', id: 1, result: 'queued' },
    { type: 'submit', origin: 'composer', id: 2, topic: A, after: 0, epoch: 'e' }, { type: 'send-result', id: 2, result: 'started' },
    { type: 'item', topic: A, seq: 1, kind: 'user', shown: true, visible: true, appended: true, focused: true },
    { type: 'item', topic: C, seq: 2, kind: 'user', shown: false, visible: false, appended: true, focused: true },
  ]).state;
  assert.deepEqual(state.unread.candidates.get(2)?.status, 'unread');
  assert.deepEqual(state.unread.pendingSends.some(send => send.topic === B), true);
  if (shown) state = reduce(state, [{ type: 'scope', scope: { view: 'root', sessionId: 's', type: 'root', selection: { type: 'topic', topic: B } } }]).state;
  state = reduce(state, [{ type: 'item', topic: B, seq: 3, kind: 'user', shown, visible: shown, appended: true, focused: true }]).state;
  assert.deepEqual(state.unread.candidates.get(3)?.status, 'own');
});
test('merged topics keep both pending sends and route late results by id', () => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  let state = scrollInitial({ view: 'root', sessionId: 's', type: 'root', selection: { type: 'topic', topic: B } });
  state = reduce(state, [
    { type: 'submit', origin: 'composer', id: 1, topic: A, after: 0, epoch: 'e' }, { type: 'send-result', id: 1, result: 'queued' },
    { type: 'submit', origin: 'composer', id: 2, topic: B, after: 0, epoch: 'e' }, { type: 'send-result', id: 2, result: 'started' },
    { type: 'merged', aliases: [[A, B]] },
  ]).state;
  assert.deepEqual(Array.from(state.unread.pendingSends).map(send => send.topic), [B, B]);
  const user = (seq: number): Event => ({ type: 'item', topic: B, seq, kind: 'user', shown: true, visible: true, appended: true, focused: false });
  state = reduce(state, [user(1), { type: 'send-result', id: 1, result: 'queued' }, user(2), user(3)]).state;
  assert.deepEqual([1, 2, 3].map(seq => state.unread.candidates.get(seq)?.status), ['own', 'own', 'unread']);
  assert.deepEqual(state.unread.pendingSends, []);
});
test('a shown pending send cannot take a second row before its result', () => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  let state = scrollInitial({ view: 'root', sessionId: 's', type: 'root', selection: { type: 'topic', topic: B } });
  state = reduce(state, [{ type: 'submit', origin: 'composer', id: 1, topic: A, after: 0, epoch: 'e' }, { type: 'submit', origin: 'composer', id: 2, topic: B, after: 0, epoch: 'e' }, { type: 'merged', aliases: [[A, B]] },
    { type: 'item', topic: B, seq: 1, kind: 'user', shown: true, visible: true, appended: true, focused: false },
    { type: 'item', topic: B, seq: 2, kind: 'user', shown: true, visible: true, appended: true, focused: false },
  ]).state;
  assert.deepEqual(Array.from(state.unread.pendingSends).map(send => [send.id, send.state]), [[1, 'shown'], [2, 'shown']]);
  state = reduce(state, [{ type: 'send-result', id: 1, result: 'started' }, { type: 'send-result', id: 2, result: 'queued' }]).state;
  assert.deepEqual(state.unread.pendingSends, []);
});
for (const queued of [true, false]) test(`same epoch reset keeps a pending send (${queued})`, () => {
  const B = parseTopicId('bbbbbbbb'); assert.ok(B);
  let state = scrollInitial({view:'root',sessionId:'s',type:'root',selection:{type:'topic',topic:B}});
  state = reduce(state,[{type:'reset',epoch:'e'},{type:'submit',origin:'composer',id:10,topic:B,after:0,epoch:'e'},...(queued?[{type:'send-result',id:10,result:'queued'} as const]:[]),{type:'reset',epoch:'e'}]).state;
  if(queued) { state=reduce(state,[{type:'item',topic:B,seq:1,kind:'user',shown:true,visible:true,appended:true,focused:false}]).state;assert.deepEqual(state.unread.candidates.get(1)?.status,'own'); }
  else { state=reduce(state,[{type:'send-result',id:10,result:'started'}]).state;assert.deepEqual(state.room,{after:0,epoch:'e'}); }
});
const scope = { view: 'root', sessionId: 's', type: 'view' as const };
const row = (seq: number, top: number, bottom = top + 100): Row => ({ item: { kind: 'message', seq }, top, bottom });
type FixtureMeasure = Omit<Measure, 'lookup'> & { rows: readonly Row[]; loaded: readonly ItemId[]; mounted?: readonly ItemId[]; more: boolean };
const same = (a: ItemId, b: ItemId) => a.kind === b.kind && (a.kind === 'message' ? b.kind === 'message' && a.seq === b.seq : b.kind === 'job' && a.byte === b.byte);
function fixture() {
  let state: State = scrollInitial(scope);
  let measurement: FixtureMeasure = { now: 1000, top: 900, max: 900, viewport: 500, width: 700, dock: 250, origin: 0, focused: true, visible: true, reducedMotion: false, rows: [row(0, 0), row(1, 100)], loaded: [{ kind: 'message', seq: 0 }, { kind: 'message', seq: 1 }], more: false, anchor: { item: { kind: 'message', seq: 0 }, edge: 'row', offset: -900 } };
  const step = (events: TestEvent[] = [], changes: Partial<FixtureMeasure> = {}) => {
    measurement = { ...measurement, ...changes };
    const result = scrollUpdate(state, events, {
      ...measurement,
      lookup(item): Lookup {
        const row = measurement.rows.find(row => same(row.item, item));
        if (row) return { kind: !measurement.mounted || measurement.mounted.some(found => same(found, item)) ? 'mounted' : 'unmounted', row };
        if (measurement.loaded.some(found => same(found, item))) return { kind: 'unmounted', row: { item, top: 0, bottom: 0 } };
        return measurement.more ? { kind: 'unloaded' } : { kind: 'removed', next: measurement.rows.find(row => row.item.kind === 'message' && item.kind === 'message' && row.item.seq > item.seq) };
      },
    });
    state = result.state;
    if (result.decision.scrollTop !== undefined) {
      measurement.top = result.decision.scrollTop;
      state = scrollStored(state, measurement.top);
    }
    return result;
  };
  step();
  return { step, state: () => state, store: (top: number) => { state = scrollStored(state, top); measurement.top = top; } };
}
function sentTurn(changes: Partial<FixtureMeasure> = {}) {
  const f = fixture();
  f.step([item(1, true, false)]);
  f.step([{ type: 'submit', origin: 'composer', id: 0, after: 1, epoch: 'a' }, { type: 'send-result', id: 0, result: 'started' }, { type: 'item', shown: true, seq: 2, kind: 'user', visible: true, appended: true }], { top: 100, max: 900, end: 500, rows: [row(1, 100), row(2, 800)], now: 1000, anchor: sentAnchor, ...changes });
  return f;
}
const sentAnchor = { item: { kind: 'message' as const, seq: 2 }, offset: 14, edge: 'row' as const };
test('a scroll down to the scroller end in the room starts following', () => {
  const f = sentTurn({ viewport: 300, end: 760, max: 986, rows: [row(2, 1000)], reducedMotion: true });
  f.step([{ type: 'input', direction: 'up' }, { type: 'scroll' }], { top: 900 });
  const result = f.step([{ type: 'scroll' }], { top: 986 });
  assert.equal(result.state.mode.kind, 'following');
  assert.equal(result.decision.latest.show, false);
  assert.equal(f.step([{ type: 'layout', cause: 'layout' }], { end: 990, max: 990 }).decision.scrollTop, 990);
});
test('a down input at the scroller end starts following', () => {
  const f = sentTurn({ viewport: 300, end: 760, max: 986, rows: [row(2, 1000)], reducedMotion: true });
  assert.equal(f.state().mode.kind, 'reader');
  assert.equal(f.state().seen?.top, 986);
  const result = f.step([{ type: 'input', direction: 'down' }]);
  assert.equal(result.state.mode.kind, 'following');
  assert.equal(f.step([{ type: 'layout', cause: 'layout' }], { end: 1100, max: 1100 }).decision.scrollTop, 1100);
});
test('U1 glides longer than two views jump for sends and Latest', () => {
  const sent = sentTurn({ viewport: 300 });
  assert.deepEqual(sent.state().mode, { kind: 'reader', anchor: sentAnchor });
  const f = fixture(); f.step([intent], { top: 100, viewport: 300 });
  const latest = f.step([{ type: 'latest' }]);
  assert.deepEqual([latest.decision.scrollTop, latest.decision.frame, latest.state.mode], [900, false, { kind: 'following' }]);
});
test('U1 HTTP answers own the landing in either user-item order', () => {
  const user: TestEvent = { type: 'item', shown: true, seq: 2, kind: 'user', visible: true, appended: true };
  for (const events of [[user, { type: 'send-result', id: 0, result: 'started' }], [{ type: 'send-result', id: 0, result: 'started' }, user]] satisfies TestEvent[][]) {
    const f = fixture(); f.step([item(1, true, false), { type: 'submit', origin: 'composer', id: 0, after: 1, epoch: 'a' }]);
    const result = f.step(events, { top: 100, end: 500, rows: [row(2, 800)], reducedMotion: true, focused: false });
    assert.deepEqual(result.state.room, { after: 1, epoch: 'a' });
    assert.equal(result.decision.scrollTop, 786);
    assert.equal(result.state.unread.pendingSends.find(send => send.topic === ''), undefined);
    assert.equal(result.state.unread.candidates.get(2)?.status, 'own');
  }
});
test('U1 row commands land before their row exists and handled commands do not', () => {
  const f = fixture(); f.step([item(1, true, false), intent], { top: 100 });
  const command = f.step([{ type: 'submit', origin: 'composer', id: 0, after: 1, epoch: 'a' }, { type: 'send-result', id: 0, result: 'row' }], { end: 500, tail: 800, rows: [row(1, 100)], reducedMotion: true });
  assert.deepEqual([command.decision.scrollTop, command.decision.room, command.state.unread.pendingSends.find(send => send.topic === '')], [786, 286, undefined]);
  assert.deepEqual(command.state.mode, { kind: 'landing', target: { at: 'sent', glide: { from: 100, start: 1000 } } });
  const arrives = f.step([{ type: 'item', shown: true, seq: 2, kind: 'other', appended: true, visible: true }, layout], { rows: [row(1, 100), row(2, 801.25)] });
  assert.equal(arrives.decision.scrollTop, 787.25);
  assert.deepEqual(arrives.state.mode, { kind: 'reader', anchor: sentAnchor });
  assert.equal(arrives.decision.room, 287.25);
  const quiet = fixture(); quiet.step([intent], { top: 100 });
  assert.equal(quiet.step([{ type: 'submit', origin: 'composer', id: 0, after: 1, epoch: 'a' }, { type: 'send-result', id: 0, result: 'handled' }]).decision.scrollTop, undefined);
});
test('U1 a started send waits for the mounted row and corrects its estimated place', () => {
  const f = fixture(); f.step([item(1, true, false), { type: 'submit', origin: 'composer', id: 0, after: 1, epoch: 'a' }]);
  const answer = f.step([{ type: 'send-result', id: 0, result: 'started' }], { top: 100, end: 500, tail: 800, rows: [row(1, 100)], reducedMotion: true });
  assert.equal(answer.state.mode.kind, 'landing');
  assert.equal(answer.decision.frame, false);
  assert.equal(answer.decision.scrollTop, 786);
  const mounted = f.step([{ type: 'item', shown: true, seq: 2, kind: 'user', appended: true, visible: true }], { rows: [row(1, 100), row(2, 801.25)] });
  assert.equal(mounted.decision.scrollTop, 787.25);
  assert.deepEqual(mounted.state.mode, { kind: 'reader', anchor: sentAnchor });
  assert.equal(f.step().decision.scrollTop, undefined);
});
test('U1 a queued delivery before its answer does not move', () => {
  const f = fixture(); f.step([intent], { top: 100 });
  f.step([{ type: 'submit', origin: 'composer', id: 0, after: 1, epoch: 'a' }, { type: 'item', shown: true, seq: 2, kind: 'user', visible: true, appended: true }]);
  assert.equal(f.state().unread.pendingSends.find(send => send.topic === '')?.state, 'shown');
  const result = f.step([{ type: 'send-result', id: 0, result: 'queued' }]);
  assert.deepEqual([result.decision.scrollTop, result.state.unread.pendingSends.find(send => send.topic === ''), result.state.room], [undefined, undefined, undefined]);
});
test('U1 own send glides to lead with room and then stops writing', () => {
  const f = sentTurn();
  const landed = f.step([], { now: 1150 });
  assert.equal(landed.decision.room, 286);
  assert.equal(landed.decision.scrollTop, 786);
  assert.deepEqual(landed.state.mode, { kind: 'reader', anchor: sentAnchor });
  assert.equal(f.step().decision.scrollTop, undefined);
  assert.deepEqual(f.state().mode, { kind: 'reader', anchor: sentAnchor });
});
test('U1 growth consumes room without moving the reader', () => {
  const f = sentTurn(); f.step([], { now: 1150 });
  const growth = f.step([layout], { end: 650 });
  assert.deepEqual([growth.decision.room, growth.decision.scrollTop, growth.decision.latest.show], [136, undefined, false]);
  const beyond = f.step([layout], { end: 1000, max: 1000 });
  assert.deepEqual([beyond.decision.room, beyond.decision.scrollTop, beyond.decision.latest.show], [0, undefined, true]);
});
test('U1 reduced motion and hidden sends land in one frame', () => {
  for (const changes of [{ reducedMotion: true }, { visible: false }]) {
    const f = sentTurn(changes);
    assert.deepEqual(f.state().mode, { kind: 'reader', anchor: sentAnchor });
  }
});
test('U1 own send ends following but a queued send keeps it', () => {
  assert.equal(sentTurn().state().mode.kind, 'landing');
  const f = fixture();
  assert.equal(f.step([{ type: 'submit', origin: 'composer', id: 0, after: 1, epoch: 'a' }, { type: 'send-result', id: 0, result: 'queued' }, { type: 'item', shown: true, seq: 2, kind: 'user', visible: true, appended: true }]).state.mode.kind, 'following');
});
test('U1 queued delivery handled failed and a view switch do not move a reader', () => {
  for (const result of ['queued', 'handled', 'failed'] as const) {
    const f = fixture(); f.step([intent], { top: 100 });
    const sent = f.step([{ type: 'submit', origin: 'composer', id: 0, after: 1, epoch: 'a' }, { type: 'send-result', id: 0, result }]);
    assert.equal(sent.decision.scrollTop, undefined);
    assert.equal(f.step([{ type: 'item', shown: true, seq: 2, kind: 'user', visible: true, appended: true }]).decision.scrollTop, undefined);
  }
  const f = fixture(); f.step([{ type: 'submit', origin: 'composer', id: 0, after: 1, epoch: 'a' }, { type: 'scope', scope: { view: 'child', sessionId: 'c', type: 'view' } }]);
  assert.equal(f.state().unread.pendingSends.find(send => send.topic === ''), undefined);
});
test('U1 agent messages and job notices leave the reader in place', () => {
  const f = sentTurn(); f.step([], { now: 1150 });
  assert.equal(f.step([item(3), { type: 'item', shown: true, seq: 4, kind: 'other', appended: true, visible: true }]).decision.scrollTop, undefined);
});
test('only user input at the scroller end starts following', () => {
  const f = fixture(); f.step([intent], { top: 100 });
  assert.equal(f.step([layout], { end: 100, max: 100 }).state.mode.kind, 'reader');
  f.step([], { top: 90, end: 100, max: 100 });
  assert.equal(f.step([scroll], { top: 98 }).state.mode.kind, 'following');
  const room = sentTurn(); room.step([], { now: 1150 }); room.step([scroll], { top: 800, max: 800 });
  assert.equal(room.state().mode.kind, 'following');
});
test('U1 Latest hides at the click and glides toward the moving scroller end', () => {
  const f = fixture(); f.step([intent], { top: 100 });
  const click = f.step([{ type: 'latest' }], { end: 500 });
  assert.deepEqual([click.state.mode.kind, click.decision.latest.show], ['following', false]);
  assert.equal(f.step([{ type: 'input', direction: 'down' }], { now: 1075, end: 700 }).decision.scrollTop, 625);
  assert.equal(f.step([intent]).state.mode.kind, 'reader');
  f.step([{ type: 'latest' }]); f.step([], { now: 1100 });
  assert.equal(f.step([scroll], { top: 100 }).state.mode.kind, 'reader');
});
test('U1 Latest uses two pixels and unread below the view but not room', () => {
  const f = fixture(); f.step([intent], { top: 100 });
  assert.equal(f.step([], { end: 102 }).decision.latest.show, false);
  assert.equal(f.step([], { end: 103 }).decision.latest.show, true);
  assert.equal(f.step([item(3)], { end: 100, rows: [row(3, 600)] }).decision.latest.show, true);
  const room = sentTurn(); room.step([], { now: 1150 });
  assert.equal(room.step().decision.latest.show, false);
});
test('U1 own turn replies are read only with focus and at or below the sent row', () => {
  for (const [seq, focused, expected] of [[2, true, 'read'], [1, true, 'unread'], [2, false, 'unread']] as const) {
    const f = sentTurn(); f.step([], { now: 1150 });
    f.step([intent, scroll], { top: seq === 2 ? 786 : 100, anchor: { ...sentAnchor, item: { kind: 'message', seq } }, focused });
    f.step([item(3)]);
    assert.equal(f.state().unread.candidates.get(3)?.status, expected);
  }
});
test('U1 a scroll before an item in the same batch updates whether it is read', () => {
  for (const [top, status] of [[100, 'unread'], [785.5, 'read']] as const) {
    const f = sentTurn(); f.step([], { now: 1150 });
    const result = f.step([scroll, item(3)], { top });
    assert.equal(result.state.unread.candidates.get(3)?.status, status);
  }
});
test('U1 a reply in the started-answer batch is read before placement', () => {
  const f = fixture(); f.step([item(1, true, false), intent], { top: 100 });
  const state = reduce(f.state(), [{ type: 'submit', origin: 'composer', id: 0, after: 1, epoch: 'a' }, { type: 'send-result', id: 0, result: 'started' }, { type: 'item', shown: true, seq: 3, kind: 'assistant', visible: true, appended: true, focused: true }]).state;
  assert.equal(state.inTurn, true);
  assert.equal(state.unread.candidates.get(3)?.status, 'read');
});
test('an initial snapshot of another epoch does not restore an old room', () => {
  const saved = { scope, transcript: 'a', room: { after: 1, epoch: 'a' } };
  const state = reduce(scrollInitial({ view: '', sessionId: undefined, type: 'view' }, { positions: [saved] }), [{ type: 'reset', epoch: 'b' }, { type: 'scope', scope }]).state;
  assert.equal(state.transcript, 'b');
  assert.equal(state.room, undefined);
});
test('the first rebuild after a page load clears the old transcript', () => {
  const items = Array.from({ length: 6 }, (_, seq): Event => ({ type: 'item', shown: true, seq, kind: 'assistant', appended: false, visible: true, focused: true }));
  const initial = reduce(scrollInitial({ view: '', sessionId: undefined, type: 'view' }), [{ type: 'reset', epoch: 'e1' }, ...items, { type: 'scope', scope }, ...items]).state;
  const rebuilt = reduce(initial, [{ type: 'reset', epoch: 'e2' }, ...items.slice(0, 2)]).state;
  assert.equal(rebuilt.unread.lastSeq, 1);
  assert.deepEqual([...rebuilt.unread.candidates.keys()], [0, 1]);
});
test('a view that was rebuilt while the user was away drops its saved anchor', () => {
  const anchor = { item: { kind: 'message' as const, seq: 1 }, offset: 14, edge: 'row' as const };
  const initial = reduce(scrollInitial(scope), [{ type: 'reset', epoch: 'a' }]).state;
  initial.mode = { kind: 'reader', anchor };
  const returned = reduce(initial, [{ type: 'scope', scope: { view: 'child', sessionId: 'c', type: 'view' } }, { type: 'reset', epoch: 'c' }, { type: 'scope', scope }, { type: 'reset', epoch: 'a2' }]).state;
  assert.equal(returned.saved.has(scope.view), false);
  assert.deepEqual(returned.mode, { kind: 'landing', target: { at: 'reader', anchor } });
});
test('U1 submit uses the current page boundary and epoch after reset before scope', () => {
  const f = fixture();
  f.step([{ type: 'reset', epoch: 'e1' }, { type: 'scope', scope: { view: 'child', sessionId: 'c', type: 'view' } }, item(5)]);
  f.step([{ type: 'reset', epoch: 'e2' }], { top: 0, end: -100, max: 0, rows: [row(0, 0)] });
  const sent = f.step([{ type: 'submit', origin: 'composer', id: 0, after: 0, epoch: 'e2' }, { type: 'send-result', id: 0, result: 'started' }, { type: 'item', shown: true, seq: 1, kind: 'user', appended: true, visible: true }], { rows: [row(0, 0), row(1, 50)], reducedMotion: true });
  assert.deepEqual(sent.state.room, { after: 0, epoch: 'e2' });
  assert.equal(sent.decision.scrollTop, 36);
  f.state().transcript = 'e1';
  f.step([{ type: 'reset', epoch: 'e2' }]);
  assert.deepEqual(f.state().room, { after: 0, epoch: 'e2' });
  f.step([{ type: 'scope', scope }, { type: 'scope', scope: { view: 'child', sessionId: 'c', type: 'view' } }, { type: 'reset', epoch: 'e3' }]);
  assert.equal(f.state().room, undefined);
  assert.equal(f.state().turnTop, undefined);
  assert.equal(f.state().inTurn, false);
});
test('U1 room survives memory round trips and same epoch but not replacement', () => {
  const f = sentTurn(); f.step([], { now: 1150 }); f.step([{ type: 'reset', epoch: 'a' }]);
  assert.deepEqual(scrollMemory(f.state()).positions[0]?.room, { after: 1, epoch: 'a' });
  f.step([{ type: 'scope', scope: { view: 'child', sessionId: 'c', type: 'view' } }, { type: 'scope', scope }]);
  assert.deepEqual(f.state().room, { after: 1, epoch: 'a' });
  f.step([{ type: 'reset', epoch: 'a' }]); assert.deepEqual(f.state().room, { after: 1, epoch: 'a' });
  f.step([{ type: 'reset', epoch: 'b' }]); assert.equal(f.state().room, undefined);
  const removed = sentTurn(); removed.step([], { rows: [], tail: 800 }); assert.deepEqual(removed.state().room, { after: 1, epoch: 'a' });
});
test('U1 resize recomputes room and end landing uses the scroller end', () => {
  const f = sentTurn(); f.step([], { now: 1150 });
  assert.equal(f.step([{ type: 'resize' }], { end: 450 }).decision.room, 336);
  assert.equal(f.step([layout], { end: 400, dock: 200 }).decision.room, 386);
  f.step([{ type: 'load-failed', generation: f.state().generation }]);
  const state = { ...f.state(), mode: { kind: 'landing' as const, target: { at: 'end' as const } } };
  const result = place(state, { now: 1200, top: 786, max: 900, end: 400, lead: 14, tail: 1000, viewport: 300, width: 700, dock: 200, origin: 0, focused: true, visible: true, reducedMotion: false, settled: true, layout: 'none', scrolled: false, lookup: () => ({ kind: 'mounted', row: row(2, 800) }) });
  assert.equal(result.decision.scrollTop, 786);
});
test('U1 any input cancels a send glide at the reached anchor', () => {
  const f = sentTurn(); f.step([], { now: 1075 });
  const anchor = { ...sentAnchor, offset: 100 };
  const result = f.step([{ type: 'input', direction: 'down' }], { anchor });
  assert.deepEqual(result.state.mode, { kind: 'reader', anchor });
  assert.equal(result.decision.scrollTop, undefined);
});

test('an unfocused landing ends only when settled and then stops following growth', () => {
  const m = { now: 1000, top: 0, max: 900, viewport: 300, width: 700, dock: 250, origin: 0, focused: false, visible: true, reducedMotion: true, settled: false, lookup: (): Lookup => ({ kind: 'removed' }) };
  const pending = scrollUpdate(scrollInitial(scope), [], m);
  const settled = { ...m, top: 900, settled: true };
  const completed = scrollUpdate(scrollStored(pending.state, 900), [], settled);
  assert.equal(completed.state.mode.kind, 'following');
  const growth = scrollUpdate(completed.state, [layout], { ...settled, max: 1000 });
  assert.deepEqual([growth.state.mode.kind, growth.decision.scrollTop], ['reader', undefined]);
  assert.equal(pending.state.mode.kind, 'landing');
});


test('a same-scope reader reset treats snapshot rows as the unread baseline', () => {
  const f = fixture();
  f.step([intent], { top: 100, anchor: { item: { kind: 'message', seq: 1 }, offset: 0, edge: 'row' } });
  const reset = f.step([{ type: 'reset', epoch: 'a' }, item(2, true, false)], { rows: [row(1, 100), row(2, 600)] });
  assert.equal(reset.decision.scrollTop, 100);
});

test('a follower is at the content bottom after an estimate or dock shrinks', () => {
  const page = fixture();
  page.step([{ type: 'layout', cause: 'layout' }], { max: 1200 });
  assert.equal(page.step([{ type: 'layout', cause: 'layout' }], { max: 700, top: 700 }).decision.scrollTop, 700);
});





test('scrolling an unread item into a normal view clears it', () => {
  const f = fixture();
  f.step([intent,item(10)], {top:100,rows:[row(1,100),row(10,600)],loaded:[{kind:'message',seq:1},{kind:'message',seq:10}],anchor:{item:{kind:'message',seq:1},offset:0,edge:'row'}});
  const result=f.step([scroll], {top:550,anchor:{item:{kind:'message',seq:10},offset:50,edge:'row'}});
  assert.deepEqual([result.decision.latest], [{show:true,count:0}]);
});


test('view memory restores readers, records following and rejects another session', () => {
  const f = fixture();
  f.step([intent, item(7)], { top: 500, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: -400 } });
  const memory = scrollMemory(f.state());
  assert.deepEqual(memory.positions, [{ scope, anchor: { item: { kind: 'message' as const, seq: 1 }, edge: 'row' as const, offset: -400 } }]);
  const m: Measure = { now: 1000, top: 0, max: 900, viewport: 300, width: 700, dock: 250, origin: 0, focused: true, visible: true, reducedMotion: true, lookup: () => ({ kind: 'unloaded' }) };
  const restored = scrollUpdate(scrollInitial({ view: '', sessionId: undefined, type: 'view' }, memory), [{ type: 'scope', scope }], m);
  assert.equal(restored.state.mode.kind, 'landing');
  if (restored.state.mode.kind === 'landing' && restored.state.mode.target.at === 'anchor') assert.deepEqual(restored.state.mode.target.saved, memory.positions[0]);
  const missing = scrollUpdate(restored.state, [{ type: 'reset', epoch: 'a' }, { type: 'frame' }], { ...m, lookup: () => ({ kind: 'removed' }) });
  assert.equal(missing.state.mode.kind, 'following');
  assert.equal(missing.decision.scrollTop, 900);
  assert.equal(scrollUpdate(scrollInitial({ view: '', sessionId: undefined, type: 'view' }, memory), [{ type: 'scope', scope: { ...scope, sessionId: 'other' } }], m).state.mode.kind, 'following');
  assert.deepEqual(scrollMemory(fixture().state()).positions, [{ scope }]);
  assert.deepEqual(scrollMemory({ ...f.state(), mode: { kind: 'following' } }).positions, [{ scope }]);
  const current = memory.positions[0];
  assert.ok(current && 'anchor' in current);
  const other = { ...current, scope: { view: 'other', sessionId: 's', type: 'view' as const } };
  const travelling: State = { ...f.state(), mode: { kind: 'following', glide: { from: 500, start: 1000 } }, saved: new Map([[scope.view + ':agent', current], ['other:agent', other]]) };
  assert.deepEqual(scrollMemory(travelling).positions, [{ scope }, other]);
});

test('following memory waits for non-empty positioning before background growth becomes reader', () => {
  const memory = scrollMemory(fixture().state());
  const m: Measure = { now: 1000, top: 0, max: 0, viewport: 300, width: 700, dock: 250, origin: 0, focused: false, visible: true, reducedMotion: true, lookup: () => ({ kind: 'removed' }) };
  let result = scrollUpdate(scrollInitial({ view: '', sessionId: undefined, type: 'view' }, memory), [{ type: 'scope', scope }, { type: 'reset', epoch: 'a' }], { ...m, settled: false });
  result = scrollUpdate(result.state, [layout], { ...m, max: 900, settled: true });
  assert.equal(result.state.mode.kind, 'following');
  assert.equal(result.decision.scrollTop, 900);
  result = scrollUpdate(scrollStored(result.state, 900), [{ type: 'focus' }], { ...m, top: 900, max: 900, focused: true });
  assert.equal(result.state.mode.kind, 'following');
  result = scrollUpdate(result.state, [layout], { ...m, top: 900, max: 1000 });
  assert.equal(result.state.mode.kind, 'reader');
});

test('background reset waits for new layout rather than completing against old content', () => {
  const f = fixture();
  f.step([{ type: 'reset', epoch: 'a' }], { focused: false, top: 500, max: 500, settled: false });
  const placed = f.step([layout], { max: 900, settled: true });
  assert.equal(placed.state.mode.kind, 'following');
  assert.equal(placed.decision.scrollTop, 900);
  const growth = f.step([layout], { max: 1000 });
  assert.equal(growth.state.mode.kind, 'reader');
  assert.equal(growth.decision.scrollTop, undefined);
});

test('completed Latest travel does not retain positioning intent during background growth', () => {
  const f = fixture();
  f.step([intent], { top: 500 });
  f.step([{ type: 'latest' }]);
  const placed = f.step([{ type: 'frame' }], { now: 1300 });
  assert.equal(placed.state.mode.kind, 'following');
  assert.equal(placed.decision.scrollTop, 900);
  const growth = f.step([layout], { focused: false, max: 1000 });
  assert.equal(growth.state.mode.kind, 'reader');
  assert.equal(growth.decision.scrollTop, undefined);
});

test('reader input cancels initial positioning even at an empty bottom', () => {
  const m: Measure = { now: 1000, top: 0, max: 0, viewport: 300, width: 700, dock: 250, origin: 0, focused: false, visible: true, reducedMotion: true, lookup: () => ({ kind: 'removed' }) };
  const cancelled = scrollUpdate(scrollInitial(scope), [intent], m);
  assert.equal(cancelled.state.mode.kind, 'following');
  assert.deepEqual(cancelled.state.mode, { kind: 'following' });
  const result = scrollUpdate(cancelled.state, [layout], { ...m, max: 900 });
  assert.equal(result.state.mode.kind, 'reader');
  assert.equal(result.decision.scrollTop, undefined);
});

test('a toggle holds its anchor, cancels travel, and follows only at the bottom', () => {
  for (const mode of ['following', 'reader', 'glide'] as const) {
    const f = fixture();
    if (mode === 'reader' || mode === 'glide') f.step([intent]);
    if (mode === 'glide') f.step([{ type: 'latest' }]);
    const result = f.step([{ type: 'layout', cause: 'toggle', anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: -800 } }], { max: 1200 });
    assert.equal(result.decision.scrollTop ?? 900, 900);
    assert.equal(result.state.mode.kind, 'reader');
    assert.equal(f.step([{ type: 'frame' }], { now: 1100 }).decision.scrollTop, undefined);
  }
  const clamped = fixture().step([{ type: 'layout', cause: 'toggle', anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 200 } }]);
  assert.equal(clamped.decision.scrollTop, 0);
  const fractional = fixture();
  const held = fractional.step([{ type: 'layout', cause: 'toggle', anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: -799.5 } }]);
  assert.equal(held.decision.scrollTop, 899.5);
  assert.equal(held.state.mode.kind, 'reader');
  const f = fixture();
  const result = f.step([{ type: 'layout', cause: 'toggle', anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: -800 } }], { max: 800, top: 800 });
  assert.equal(result.state.mode.kind, 'following');
  assert.equal(result.decision.scrollTop, 800);
});

const layout: ScrollEvent = { type: 'layout', cause: 'layout' };
const intent: ScrollEvent = { type: 'input', direction: 'up' };
const scroll: ScrollEvent = { type: 'scroll' };
const item = (seq: number, visible = true, appended = true): ScrollEvent => ({ type: 'item', shown: true, seq, kind: 'assistant', visible, appended });

test('fractional bottom rounding still follows and writes the bottom', () => {
  const f = fixture();
  const result = f.step([scroll], { top: 900.5 });
  assert.equal(result.state.mode.kind, 'following');
  assert.equal(result.decision.scrollTop, 900);
});

test('elastic measurements never write or change follow state or its geometry', () => {
  for (const mode of ['following', 'reader', 'glide'] as const) for (const top of [-40, 940]) {
    const f = fixture();
    if (mode !== 'following') f.step([intent], { top: 0 });
    if (mode === 'glide') f.step([{ type: 'latest' }]);
    const before = f.state();
    const batches: TestEvent[][] = [[scroll], [intent, scroll], [layout], [{ type: 'resize' }], [{ type: 'frame' }]];
    for (const events of batches) {
      const result = f.step(events, { top, width: 650, now: 1001 });
      assert.equal(result.decision.scrollTop, undefined, `${mode} at ${top}: ${events[0]?.type}`);
      assert.equal(result.state.mode.kind, before.mode.kind);
      assert.deepEqual(result.state.seen, before.seen);
      if (result.state.mode.kind === 'reader' && before.mode.kind === 'reader') assert.deepEqual(result.state.mode.anchor, before.mode.anchor);
    }
    const rebound = f.step([scroll], { top: mode === 'following' ? 900 : 0, width: 700, now: 1002 });
    assert.equal(rebound.state.mode.kind, before.mode.kind);
  }
});

test('focused following writes the measured bottom, including deferred layout and shrink/regrowth', () => {
  const f = fixture();
  for (const max of [1000, 1300, 800, 1400]) {
    const result = f.step([layout], { max, ...(max === 800 ? { top: 800 } : {}) });
    assert.equal(result.state.mode.kind, 'following');
    assert.equal(result.decision.scrollTop, max);
  }
  assert.equal(f.step([{ type: 'frame' }], { max: 1700 }).decision.scrollTop, 1700);
});

test('a scroll of any size above the bottom leaves following, a clamp does not, and a move down to the bottom follows again', () => {
  const f = fixture();
  const clamp = f.step([scroll], { top: 700, max: 700 });
  assert.deepEqual([clamp.state.mode.kind, clamp.decision.scrollTop], ['following', 700]);
  f.step([layout], { max: 900 });
  const read = f.step([scroll], { top: 899.5, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: -799.5 } });
  assert.deepEqual([read.state.mode.kind, read.decision.scrollTop], ['reader', undefined]);
  assert.equal(f.step([scroll], { top: 899.8 }).state.mode.kind, 'following');
});

test('a reader sub-pixel scroll moves the anchor and is never written back', () => {
  const f = fixture();
  f.step([intent, scroll], { top: 500, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: -400 } });
  for (const top of [500.4, 500.8, 501.2, 501.6, 502]) {
    const anchor = { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 100 - top } as const;
    const result = f.step([scroll], { top, anchor });
    assert.equal(result.decision.scrollTop, undefined, `scroll to ${top}`);
    assert.deepEqual(result.state.mode.kind === 'reader' && result.state.mode.anchor, anchor);
  }
  assert.equal(f.step([{ type: 'frame' }]).decision.scrollTop, undefined);
});

test('up input without scroll range keeps following and keeps no new messages', () => {
  const f = fixture();
  f.step([layout], { top: 0, max: 0 });
  f.step([intent]);
  const result = f.step([item(2)]);
  assert.deepEqual([result.state.mode.kind], ['following']);
});

test('a slow wheel up from the bottom leaves following, and its sub-pixel scrolls never snap back', () => {
  const f = fixture();
  f.step([intent]);
  for (const top of [899.6, 899.2, 898.8]) {
    const result = f.step([scroll], { top, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 100 - top } });
    assert.deepEqual([result.state.mode.kind, result.decision.scrollTop], ['reader', undefined], `scroll to ${top}`);
  }
  assert.equal(f.step([{ type: 'frame' }]).decision.scrollTop, undefined);
});

test('a layout during reader input keeps the movement that the reader made after the last scroll event', () => {
  const f = fixture();
  f.step([intent, scroll], { top: 100, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 0 } });
  const result = f.step([layout], { top: 120, rows: [row(1, 150)], max: 1000 });
  assert.equal(result.decision.scrollTop, 170);
  assert.deepEqual(result.state.mode.kind === 'reader' && result.state.mode.anchor, { item: { kind: 'message', seq: 1 }, edge: 'row', offset: -20 });
});

test('a scroll below the last written frame cancels Latest, its echo does not', () => {
  const f = fixture();
  f.step([intent, scroll], { top: 100, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 0 } });
  f.step([{ type: 'latest' }]);
  const frame = f.step([{ type: 'frame' }], { now: 1075 }).decision.scrollTop ?? 0;
  const echo = f.step([scroll]).state;
  assert.ok(echo.mode.kind === 'following');
  const cancel = f.step([scroll], { top: frame - 0.5, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 100.5 - frame } });
  assert.deepEqual([cancel.state.mode.kind === 'following', cancel.decision.scrollTop, cancel.decision.frame], [false, undefined, false]);
});

test('the echo of a write that the browser rounded is not a reader move', () => {
  const f = fixture();
  f.step([intent, scroll], { top: 100, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 0 } });
  assert.equal(f.step([layout], { rows: [row(1, 350.4)], max: 1150 }).decision.scrollTop, 350.4);
  f.store(350);
  f.step([scroll], { rows: [row(1, 380.4)], anchor: { item: { kind: 'message', seq: 0 }, edge: 'row', offset: -350 } });
  assert.equal(f.step([layout]).decision.scrollTop, 380.4);
});

test('a scroll below the bottom leaves following and below the last travel frame cancels Latest, also with a layout in the same batch', () => {
  const f = fixture();
  const read = f.step([layout, scroll], { top: 850, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: -750 } });
  assert.deepEqual([read.state.mode.kind, read.decision.scrollTop], ['reader', undefined]);
  f.step([{ type: 'latest' }]);
  const frame = f.step([{ type: 'frame' }], { now: 1075 }).decision.scrollTop ?? 0;
  const cancel = f.step([layout, scroll], { top: frame - 0.5, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 100.5 - frame } });
  assert.deepEqual([cancel.state.mode.kind === 'following', cancel.decision.scrollTop], [false, undefined]);
});

test('a clamp to a fractional position at the shrunk bottom is no move in reader or following', () => {
  const following = fixture();
  const kept = following.step([scroll], { top: 699.6, max: 700 });
  assert.deepEqual([kept.state.mode.kind, kept.decision.scrollTop], ['following', 700]);
  const f = fixture();
  f.step([intent, scroll], { top: 650, rows: [row(1, 650)], anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 0 } });
  f.step([scroll], { top: 299.6, max: 300, anchor: { item: { kind: 'message', seq: 0 }, edge: 'row', offset: -299.6 } });
  assert.equal(f.step([layout], { max: 1450 }).decision.scrollTop, 650);
});

test('reader preserves anchor through images, folds, prepend, clamped shrink and regrowth', () => {
  const f = fixture();
  f.step([intent, scroll], { top: 100, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 0 } });
  assert.equal(f.step([layout], { rows: [row(1, 350)], max: 1150 }).decision.scrollTop, 350);
  assert.equal(f.step([{ type: 'history' }], { rows: [row(1, 650)], max: 1450 }).decision.scrollTop, 650);
  assert.equal(f.step([layout, scroll], { rows: [row(1, 650)], max: 300, top: 300 }).decision.scrollTop, undefined);
  assert.equal(f.step([layout], { rows: [row(1, 650)], max: 1450 }).decision.scrollTop, 650);
});

test('a delayed scroll for the last accepted reader position cannot replace its anchor after prepend', () => {
  const f = fixture();
  f.step([intent, scroll], { top: 100, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 0 } });
  const result = f.step([{ type: 'history' }, scroll], { rows: [row(1, 300)], anchor: { item: { kind: 'message', seq: 0 }, edge: 'row', offset: 0 } });
  assert.equal(result.decision.scrollTop, 300);
});

test('reader movement while history loads replaces the old anchor', () => {
  const f = fixture();
  f.step([intent, scroll], { top: 100, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 0 } });
  f.step([intent, scroll], { top: 180, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: -80 } });
  assert.equal(f.step([{ type: 'history' }], { rows: [row(1, 400)], max: 1200 }).decision.scrollTop, 480);
});

test('unfocused growth becomes reader; focus alone cannot follow; first arrival counts as new', () => {
  const f = fixture();
  const background = f.step([layout], { focused: false, max: 1000 });
  assert.equal(background.state.mode.kind, 'reader');
  assert.equal(background.decision.scrollTop, undefined);
  const fresh = f.step([item(2)], { rows: [row(0, 0), row(1, 100), row(2, 1200)] });
  assert.deepEqual([fresh.decision.latest.count], [1]);
  assert.equal(f.step([{ type: 'focus' }], { focused: true }).state.mode.kind, 'reader');
});

test('unread eligibility is data input, counts once after empty growth, and can disappear', () => {
  const f = fixture();
  f.step([intent, scroll], { top: 100, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 0 }, rows: [row(1, 100), row(2, 600), row(3, 700)] });
  assert.equal(f.step([item(2, false)]).decision.latest.count, 0);
  assert.equal(f.step([item(2, true, false)]).decision.latest.count, 1);
  assert.equal(f.step([item(2, true, false), item(3)]).decision.latest.count, 2);
  assert.deepEqual(f.step([item(2, false, false)]).decision.latest, { show: true, count: 1 });
  assert.equal(f.step([item(2, true, false)]).decision.latest.count, 2);
  assert.equal(f.step([{ type: 'item', shown: true, seq: 4, kind: 'other', visible: true, appended: true }]).decision.latest.count, 2);
});

test('Latest travel retargets the moving bottom, is interrupted by intent, and completes', () => {
  const f = fixture();
  f.step([intent, scroll], { top: 100, anchor: undefined });
  const start = f.step([{ type: 'latest' }]);
  assert.equal(start.state.mode.kind, 'following');
  assert.equal(start.decision.latest.show, false);
  assert.equal(f.step([{ type: 'frame' }], { now: 1075, max: 1000 }).decision.scrollTop, 887.5);
  assert.equal(f.step([intent], { now: 1080 }).decision.frame, false);
  f.step([{ type: 'latest' }], { now: 1200 });
  const end = f.step([{ type: 'frame' }], { now: 1450, max: 1200 });
  assert.deepEqual([end.state.mode.kind, end.decision.scrollTop], ['following', 1200]);
  f.step([intent]);
  assert.equal(f.step([{ type: 'latest' }], { reducedMotion: true }).decision.scrollTop, 1200);
});

test('up input cancels Latest at the current measured anchor', () => {
  const f = fixture();
  f.step([intent, scroll], { top: 100, anchor: undefined });
  f.step([{ type: 'latest' }]);
  f.step([{ type: 'frame' }], { now: 1075 });
  const result = f.step([{ type: 'input', direction: 'up' }], { rows: [row(5, 780)], anchor: { item: { kind: 'message', seq: 5 }, edge: 'row', offset: -20 } });
  assert.deepEqual(result.state.mode.kind === 'reader' && result.state.mode.anchor, { item: { kind: 'message', seq: 5 }, edge: 'row', offset: -20 });
  assert.equal(result.decision.frame, false);
});

test('hiding or leaving Latest saves the anchor at the intermediate position', () => {
  for (const event of [{ type: 'visibility' }, { type: 'scope', scope: { view: 'child', sessionId: 'c', type: 'view' } }] satisfies ScrollEvent[]) {
    const f = fixture();
    f.step([intent, scroll], { top: 100, anchor: undefined });
    f.step([{ type: 'latest' }]);
    f.step([{ type: 'frame' }], { now: 1075 });
    const current = { item: { kind: 'message', seq: 5 }, edge: 'row', offset: -20 } satisfies import('./page/scroll.ts').Anchor;
    const result = f.step([event], { visible: event.type !== 'visibility', rows: [row(5, 780)], anchor: current });
    const saved = result.state.saved.get('root:agent');
    if (event.type === 'scope') assert.equal(saved && 'anchor' in saved, false);
    else assert.deepEqual(result.state.mode.kind === 'reader' && result.state.mode.anchor, current);
  }
});

test('an animation frame reuses maps and mutation leaves the previous state unchanged', () => {
  const f = fixture();
  const before = f.state();
  const animated = f.step([{ type: 'frame' }], { now: 1050 }).state;
  assert.equal(animated.unread.candidates, before.unread.candidates);
  assert.equal(animated.saved, before.saved);
  const changed = f.step([intent, item(2)], { rows: [row(2, 1200)] }).state;
  assert.notEqual(changed.unread.candidates, animated.unread.candidates);
  assert.equal(animated.unread.candidates.has(2), false);
});

test('view return restores reader instantly with away arrivals, but a followed view returns at bottom', () => {
  const f = fixture();
  f.step([intent, scroll], { top: 100, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 0 } });
  f.step([{ type: 'scope', scope: { view: 'child', sessionId: 'c', type: 'view' } }]);
  f.step([{ type: 'reset', epoch: 'a' }], { top: 0, max: 500, loaded: [], rows: [] });
  f.step([{ type: 'scope', scope }], { settled: false });
  const restored = f.step([{ type: 'reset', epoch: 'a' }, item(2, true, false)], { settled: true, loaded: [{ kind: 'message', seq: 1 }, { kind: 'message', seq: 2 }], rows: [row(1, 100), row(2, 700)], max: 900 });
  assert.deepEqual([restored.state.mode.kind, restored.decision.scrollTop], ['reader', 100]);
  f.step([{ type: 'scope', scope: { view: 'child', sessionId: 'c', type: 'view' } }]);
  assert.equal(f.step([{ type: 'reset', epoch: 'a' }], { max: 1500 }).decision.scrollTop, 1500);
});

test('restore requests unloaded anchors, mounts loaded anchors, rejects stale completions and falls back on failure', () => {
  const f = fixture();
  f.step([intent, scroll], { top: 100, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 0 } });
  f.step([{ type: 'scope', scope: { view: 'child', sessionId: 'c', type: 'view' } }, { type: 'scope', scope }]);
  const waiting = f.step([{ type: 'reset', epoch: 'a' }], { loaded: [], rows: [], more: true });
  assert.deepEqual(waiting.decision.request, { type: 'load', item: { kind: 'message', seq: 1 }, generation: 3 });
  assert.equal(f.step([{ type: 'load-failed', generation: 1 }]).state.mode.kind, 'landing');
  assert.equal(f.step([{ type: 'history' }], { loaded: [{ kind: 'message', seq: 1 }] }).decision.request?.type, 'mount');
  const missing = fixture();
  missing.step([intent, scroll], { top: 100, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 0 } });
  missing.step([{ type: 'scope', scope: { view: 'child', sessionId: 'c', type: 'view' } }, { type: 'scope', scope }]);
  missing.step([{ type: 'reset', epoch: 'a' }], { loaded: [], rows: [], more: true });
  assert.equal(missing.step([{ type: 'load-failed', generation: 3 }]).state.mode.kind, 'following');
});

test('virtualization uses the new table anchor before prepend renders and uses the intermediate Latest position', () => {
  const f = fixture();
  f.step([intent, scroll], { top: 100, anchor: { item: { kind: 'message', seq: 1 }, edge: 'row', offset: 0 } });
  const prepend = f.step([{ type: 'history' }], { rows: [{ ...row(1, 100), windowTop: 600 }] });
  assert.deepEqual([prepend.decision.scrollTop, prepend.decision.windowTop], [undefined, 600]);
  f.step([{ type: 'latest' }]);
  assert.equal(f.step([{ type: 'frame' }], { now: 1075 }).decision.windowTop, 800);
});

test('job byte anchors use the same reader corrections and never add unread messages', () => {
  const f = fixture();
  const anchor: import('./page/scroll.ts').Anchor = { item: { kind: 'job', byte: 300 }, edge: 'row', offset: 20 };
  f.step([{ type: 'navigate', anchor }], { top: 100, rows: [{ item: anchor.item, top: 120, bottom: 150 }], loaded: [anchor.item] });
  const prepend = f.step([{ type: 'history' }], { rows: [{ item: anchor.item, top: 420, bottom: 450 }] });
  assert.deepEqual([prepend.decision.scrollTop, prepend.decision.latest.count], [400, 0]);
});



test('replacing a transcript discards candidates and saved sequence boundaries', () => {
  const anchor = { item: { kind: 'message' as const, seq: 39 }, edge: 'row' as const, offset: 0 };
  let state = scrollInitial(scope, { positions: [{ scope, anchor }, { scope: { ...scope }, anchor }] });
  state = reduce(state, [{ type: 'item', shown: true, seq: 59, kind: 'assistant', visible: true, appended: false, focused: true }]).state;
  state.mode = { kind: 'landing', target: { at: 'anchor', saved: { scope, anchor } } };
  state.transcript = 'a';
  state.room = { after: 38, epoch: 'a' };
  const replaced = reduce(state, [{ type: 'reset', epoch: 'b' }]).state;
  assert.equal(replaced.unread.candidates.size, 0);
  assert.equal(replaced.unread.lastSeq, -1);
  assert.equal(replaced.saved.size, 0);
  assert.equal(replaced.room, undefined);
  assert.deepEqual(replaced.mode, { kind: 'landing', target: { at: 'reader', anchor } });
  const accepted = reduce(replaced, [{ type: 'item', shown: true, seq: 60, kind: 'assistant', visible: true, appended: false, focused: false }]).state;
  assert.equal(accepted.unread.candidates.get(60)?.status, 'read');
});

test('history rows of another topic past its saved boundary count as unread there after a reload', () => {
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const state = scrollInitial({ view: 'root', sessionId: 's', type: 'root', selection: { type: 'topic', topic: A } }, { positions: [], ledger: { view: 'root', sessionId: 's', epoch: 'e', lastSeq: 5, candidates: [] } });
  state.transcript = 'e';
  const item = (seq: number) => ({ type: 'item' as const, seq, topic: B, shown: false, kind: 'assistant' as const, visible: false, appended: false, focused: true });
  const next = reduce(state, [item(4), item(7)]).state;
  assert.deepEqual([...next.unread.candidates].filter(([, candidate]) => candidate.status === 'unread').map(([seq]) => seq), [7]);
});
