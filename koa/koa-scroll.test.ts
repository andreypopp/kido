import assert from "node:assert/strict";
import { test } from "node:test";
import { project, type View } from "./page/transcript/rows.ts";
import { arrange, type Height, type Layout } from "./page/transcript/layout.ts";
import { anchorAt, place, reduce, remember, scrollInitial, type Geometry, type Scope, type Scroll, type ScrollInput } from "./page/transcript/scroll.ts";
import { arrive, createLedger, firstUnread, markSeen, mergeLedger, placeLine, readShown, readable, resetLedger, saveLedger, sendResult, submitLedger, unreadCounts } from "./page/transcript/unread.ts";
import { parseTopicId, type TopicId } from "./records.ts";
import type { WireItem } from "./koa-records.ts";

const topic = (value: string): TopicId => { const id = parseTopicId(value); assert.ok(id); return id; };
const A = topic('aaaaaaaa'), B = topic('bbbbbbbb');
const spacing = { block: 10, compact: 2, title: 16, reply: 8, lead: 14 };
const user = (seq: number): WireItem => ({ kind: 'user', seq, revision: 0, at: 0, final: true, text: 'question ' + seq, images: [], attachments: [] });
const reply = (seq: number, text = 'answer ' + seq): WireItem => ({ kind: 'assistant', seq, revision: 0, at: 0, final: true, stop: 'stop', error: '', blocks: [{ type: 'text', text }] });
const agent: Scope = { view: 'v', sessionId: 's', type: 'view' };
type World = { view: View; layout: Layout; heights: Map<string, Height> };
function world(items: WireItem[], heights = new Map<string, Height>(), size: (key: string) => number = key => key.startsWith('u') ? 40 : 100): World {
  const view = project({ items, queue: { steering: [], followUp: [] }, scope: { type: 'agent' }, listed: new Set(), live: new Set(), first: false, covered: 0, cards: [], line: undefined, warnings: new Set(), open: () => false, turn: undefined, job: false });
  for (const row of view.rows) if (!heights.has(row.key)) heights.set(row.key, { px: size(row.key), exact: true });
  return { view, layout: arrange(view, heights, () => 50, spacing, () => false), heights };
}
const viewport = 300, lead = 14;
function geometry(w: World, top: number, extra: Partial<Geometry> = {}): Geometry {
  return { top, viewport, lead, origin: 0, end: w.layout.total - viewport, hold: 0, view: w.view, layout: w.layout, focused: true, settled: true, unloaded: () => false, ...extra };
}
const frame = (scroll: Scroll, w: World, top: number, inputs: ScrollInput[] = []) => reduce(scroll, inputs, { top, max: Math.max(0, w.layout.total - viewport), anchor: anchorAt(w.view, w.layout, top) });
const following = (w: World) => place(scrollInitial(agent), geometry(w, 0)).scroll;
const items = (count: number) => Array.from({ length: count }, (_, seq) => seq % 2 ? reply(seq) : user(seq));

test('a reader keeps the screen position of its anchor through any change above or below it', () => {
  let seed = 11;
  const random = (limit: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % limit; };
  for (let round = 0; round < 50; round++) {
    let list = items(20), w = world(list), scroll = following(w);
    const top = 600 + random(400);
    scroll = frame(scroll, w, top, [{ type: 'input', direction: 'up' }]).scroll;
    let placed = place(scroll, geometry(w, top));
    scroll = placed.scroll;
    assert.equal(scroll.mode.kind, 'reader');
    const anchor = scroll.mode.kind === 'reader' ? scroll.mode.anchor : undefined;
    assert.ok(anchor);
    const screen = (state: World, at: number) => state.layout.tops[state.view.index.get(anchor.key) ?? -1] - at;
    const before = screen(w, placed.top);
    let current = placed.top;
    for (let step = 0; step < 8; step++) {
      const change = random(4), heights = new Map(w.heights);
      if (change === 0) list = [...list, reply(list.length)];
      else if (change === 1) { const key = w.view.rows[random(w.view.rows.length)].key; if (key !== anchor.key) heights.set(key, { px: 20 + random(300), exact: true }); }
      else if (change === 2) list = [...list, user(list.length)];
      else heights.set(w.view.rows[0].key, { px: 20 + random(200), exact: true });
      w = world(list, heights);
      placed = place(scroll, geometry(w, current));
      scroll = placed.scroll; current = placed.top;
      assert.equal(screen(w, current), before, `round ${round} step ${step}`);
    }
  }
});

test('a focused follower writes the end after growth and an unfocused one becomes a reader', () => {
  let w = world(items(4)), scroll = following(w);
  assert.equal(scroll.mode.kind, 'following');
  const top = Math.max(0, w.layout.total - viewport);
  w = world([...items(4), reply(4)], w.heights);
  const focused = place(scroll, geometry(w, top));
  assert.equal(focused.top, w.layout.total - viewport);
  assert.equal(focused.write, true);
  const away = place(scroll, geometry(w, top, { focused: false }));
  assert.equal(away.scroll.mode.kind, 'reader');
  assert.equal(away.write, false);
});

test('only user input changes the mode: up leaves following, down at the end follows again', () => {
  const w = world(items(10)), max = w.layout.total - viewport;
  let scroll = place(following(w), geometry(w, max)).scroll;
  scroll = frame(scroll, w, max, [{ type: 'input', direction: 'up' }]).scroll;
  assert.equal(scroll.mode.kind, 'reader');
  scroll = place(frame(scroll, w, max - 200).scroll, geometry(w, max - 200)).scroll;
  const down = frame(scroll, w, max - 1, [{ type: 'input', direction: 'down' }]);
  assert.equal(down.scroll.mode.kind, 'following');
  assert.equal(down.follow, true);
  const short = world(items(1));
  assert.equal(frame(following(short), short, 0, [{ type: 'input', direction: 'up' }]).scroll.mode.kind, 'following', 'no range keeps following');
});

test('a scroll up leaves following, a clamp does not, and a scroll down to the end follows', () => {
  const w = world(items(10)), max = w.layout.total - viewport;
  const settled = place(following(w), geometry(w, max)).scroll;
  assert.equal(frame(settled, w, max - 40).scroll.mode.kind, 'reader');
  const clamped = reduce(settled, [], { top: max - 30, max: max - 30, anchor: anchorAt(w.view, w.layout, max - 30) });
  assert.equal(clamped.scroll.mode.kind, 'following', 'a smaller maximum with the top at it is a clamp');
  const reader = place(frame(settled, w, max - 200).scroll, geometry(w, max - 200)).scroll;
  const back = frame(reader, w, max - 1);
  assert.equal(back.scroll.mode.kind, 'following');
});

test('a reader scroll moves the anchor and is never written back, and elastic positions are ignored', () => {
  const w = world(items(10)), max = w.layout.total - viewport;
  let scroll = place(frame(following(w), w, max - 200, [{ type: 'input', direction: 'up' }]).scroll, geometry(w, max - 200)).scroll;
  const moved = frame(scroll, w, max - 210.5);
  assert.equal(moved.moved, true);
  scroll = moved.scroll;
  const placed = place(scroll, geometry(w, max - 210.5));
  assert.equal(placed.write, false);
  const elastic = frame(placed.scroll, w, -20);
  assert.equal(elastic.scroll, placed.scroll, 'an elastic position is not a move');
  assert.equal(place(placed.scroll, geometry(w, -20)).write, false);
});

test('a landing writes its target until settled, then reads; the lead landing puts the row under the lead', () => {
  const w = world(items(10)), at = w.view.index.get('u4') ?? 0;
  let scroll: Scroll = { ...scrollInitial(agent), mode: { kind: 'landing', target: { at: 'row', anchor: { key: 'u4', seq: 4, offset: 0 }, lead: true } } };
  const unsettled = place(scroll, geometry(w, 0, { settled: false }));
  assert.equal(unsettled.top, w.layout.tops[at] - lead);
  assert.equal(unsettled.scroll.mode.kind, 'landing');
  scroll = place(scroll, geometry(w, 0)).scroll;
  assert.deepEqual(scroll.mode, { kind: 'reader', anchor: { key: 'u4', seq: 4, offset: lead } });
});

test('a landing at the end follows once settled, and an unloaded anchor asks for history and falls back on failure', () => {
  const w = world(items(10));
  const initial = scrollInitial(agent);
  assert.equal(place(initial, geometry(w, 0, { settled: false })).scroll.mode.kind, 'landing');
  assert.equal(place(initial, geometry(w, 0)).scroll.mode.kind, 'following');
  const far: Scroll = { ...initial, generation: 3, mode: { kind: 'landing', target: { at: 'row', anchor: { key: 'u-5', seq: -5, offset: 0 }, lead: false } } };
  const load = place(far, geometry(w, 0, { unloaded: seq => seq < 0 }));
  assert.equal(load.load, -5);
  assert.equal(reduce(far, [{ type: 'load-failed', generation: 2 }], { top: 0, max: 0 }).scroll.mode, far.mode, 'a stale failure changes nothing');
  assert.deepEqual(reduce(far, [{ type: 'load-failed', generation: 3 }], { top: 0, max: 0 }).scroll.mode, { kind: 'landing', target: { at: 'end' } });
});

test('a reader whose row is gone takes the next row of a later item in place, without a write', () => {
  const w = world(items(10)), top = 450;
  const scroll: Scroll = { ...scrollInitial(agent), mode: { kind: 'reader', anchor: { key: 't3.0', seq: 3, offset: -20 } } };
  const gone = world(items(10).filter(item => item.seq !== 3), w.heights);
  const placed = place(scroll, geometry(gone, top));
  assert.equal(placed.write, false);
  assert.ok(placed.scroll.mode.kind === 'reader' && placed.scroll.mode.anchor?.key === 'u4');
});

test('a waiting send follows the chat without marking its earlier messages as read', () => {
  const frame = { top: 0, max: 0 };
  const sent = reduce({ ...scrollInitial(agent), epoch: 'e' }, [{ type: 'sent', room: { after: 9, epoch: 'e' } }], frame).scroll;
  const queued = reduce(sent, [{ type: 'queued' }], frame);
  assert.equal(queued.scroll.mode.kind, 'following');
  assert.equal(queued.scroll.room, undefined);
  assert.equal(queued.follow, false);
});
test('two queued sends to the same topic are own by send id, not topic', () => {
  let ledger = resetLedger(createLedger('root', 'r'), 'e');
  for (const [id, sendId] of [[1, 'first'], [2, 'second']] as const) {
    const submitted = { id, sendId, after: 0, epoch: 'e', origin: 'composer' as const };
    ledger = sendResult(submitLedger(ledger, submitted, () => false), id, 'queued', () => false, () => false).ledger;
  }
  const client = { seq: 1, sendId: 'other', kind: 'user' as const, appended: true, attentive: false };
  ledger = arrive(ledger, [client, { ...client, seq: 2, sendId: 'second' }, { ...client, seq: 3, sendId: 'first' }]);
  assert.deepEqual([...ledger.status.values()].map(status => status.state), ['unread', 'own', 'own']);
});
test('a removed anchor skips a delivered message moved ahead of its old position', () => {
  const w = world([user(1), user(9), user(4)]);
  const rows = ['u1', 'u9', 'u4', 'end'].map(key => w.view.rows[w.view.index.get(key) ?? -1]);
  const view = { ...w.view, rows, index: new Map(rows.map((row, at) => [row.key, at])) };
  const scroll: Scroll = { ...scrollInitial(agent), mode: { kind: 'reader', anchor: { key: 'u3', seq: 3, offset: 0 } } };
  const result = place(scroll, { ...geometry(w, 0), view });
  assert.equal(result.scroll.mode.kind === 'reader' ? result.scroll.mode.anchor?.key : undefined, 'u4');
});
test('the sent turn goes to the top with a room that the reply consumes', () => {
  const w = world(items(10)), sent = { after: 9, epoch: 'e' };
  let scroll: Scroll = reduce({ ...scrollInitial(agent), epoch: 'e' }, [{ type: 'sent', room: sent }], { top: 0, max: 0 }).scroll;
  const short = world([...items(10), user(10)], w.heights);
  const rowTop = short.layout.tops[short.view.index.get('u10') ?? 0];
  const landed = place(scroll, geometry(short, short.layout.total - viewport));
  assert.equal(landed.room, Math.max(0, rowTop - lead - (short.layout.total - viewport)));
  assert.equal(landed.top, rowTop - lead);
  scroll = landed.scroll;
  assert.ok(scroll.mode.kind === 'reader' && scroll.mode.anchor?.key === 'u10');
  const grown = world([...items(10), user(10), reply(11, 'a\nlong\nreply')], short.heights, key => key === 't11.0' ? 120 : 100);
  const later = place(scroll, geometry(grown, landed.top));
  assert.equal(later.top, landed.top, 'growth below does not move the reader');
  assert.ok(later.room < landed.room, 'the reply consumes the room');
  assert.equal(reduce(scroll, [{ type: 'reset', epoch: 'e' }], { top: 0, max: 0 }).scroll.room, sent, 'a reset of the same epoch keeps the room');
  assert.equal(reduce(scroll, [{ type: 'reset', epoch: 'other' }], { top: 0, max: 0 }).scroll.room, undefined);
});

test('each scope keeps its position, another session starts at the end, and a replaced epoch drops the other saved positions', () => {
  const all: Scope = { view: 'v', sessionId: 's', type: 'root', selection: { type: 'all' } }, alpha: Scope = { ...all, selection: { type: 'topic', topic: A } };
  let scroll: Scroll = { ...scrollInitial(all), epoch: 'e', mode: { kind: 'reader', anchor: { key: 'u2', seq: 2, offset: 7 } } };
  scroll = reduce(scroll, [{ type: 'scope', scope: alpha }], { top: 0, max: 0 }).scroll;
  assert.deepEqual(scroll.mode, { kind: 'landing', target: { at: 'unread', otherwise: { at: 'end' } } });
  scroll = reduce(scroll, [{ type: 'scope', scope: all }], { top: 0, max: 0 }).scroll;
  assert.deepEqual(scroll.mode, { kind: 'landing', target: { at: 'unread', otherwise: { at: 'row', anchor: { key: 'u2', seq: 2, offset: 7 }, lead: false } } });
  const other = reduce(scroll, [{ type: 'scope', scope: { ...all, sessionId: 'other' } }], { top: 0, max: 0 }).scroll;
  assert.deepEqual(other.mode, { kind: 'landing', target: { at: 'unread', otherwise: { at: 'end' } } });
  const replaced = reduce(scroll, [{ type: 'reset', epoch: 'new' }], { top: 0, max: 0 }).scroll;
  assert.deepEqual(replaced.mode, scroll.mode, 'the landing in flight keeps its anchor through a new epoch');
  assert.equal(remember(replaced).some(saved => saved.scope.type === 'root' && saved.scope.selection.type === 'topic'), false, 'saved positions of the replaced epoch go');
});

test('the unread landing takes the line row at the lead and otherwise its fallback', () => {
  const w = world(items(10));
  const root: Scroll = { ...scrollInitial(agent), mode: { kind: 'landing', target: { at: 'unread', otherwise: { at: 'end' } } } };
  const at = w.view.index.get('u6') ?? 0;
  const placed = place(root, geometry(w, 0, { unread: 'u6', settled: false }));
  assert.equal(placed.top, w.layout.tops[at] - lead);
  assert.equal(placed.scroll.mode.kind, 'landing');
  assert.equal(place(root, geometry(w, 0)).scroll.mode.kind, 'following');
});

test('Latest follows, a toggle reads at its anchor', () => {
  const w = world(items(10));
  const reader: Scroll = { ...scrollInitial(agent), mode: { kind: 'reader', anchor: { key: 'u2', seq: 2, offset: 0 } } };
  const latest = frame(reader, w, 0, [{ type: 'latest' }]);
  assert.equal(latest.scroll.mode.kind, 'following');
  assert.equal(latest.follow, true);
  assert.deepEqual(frame({ ...scrollInitial(agent), mode: { kind: 'following' } }, w, 0, [{ type: 'toggle', anchor: { key: 't5.0', seq: 5, offset: 3 } }]).scroll.mode, { kind: 'reader', anchor: { key: 't5.0', seq: 5, offset: 3 } });
});

test('a message is read when at least min(100 px, its height) of it is in the view', () => {
  assert.equal(readable([0, 50], 40, 400), false, '10 of 50');
  assert.equal(readable([0, 50], 0, 400), true);
  assert.equal(readable([0, 1000], 850, 1300), true, '150 of a tall message');
  assert.equal(readable([0, 1000], 950, 1300), false, '50 of a tall message');
  assert.equal(readable([0, 1000], 900, 1300), true, 'exactly 100');
});

test('arrivals are unread unless attentive, a snapshot is the baseline, and own sends are own', () => {
  let ledger = resetLedger(createLedger('v', 's'), 'e');
  ledger = arrive(ledger, [{ seq: 0, kind: 'assistant', topic: A, appended: false, attentive: false }]);
  assert.equal(ledger.status.get(0)?.state, 'read', 'a snapshot row is the baseline');
  ledger = arrive(ledger, [{ seq: 1, kind: 'assistant', topic: A, appended: true, attentive: false }, { seq: 2, kind: 'assistant', topic: A, appended: true, attentive: true }]);
  assert.equal(ledger.status.get(1)?.state, 'unread');
  assert.equal(ledger.status.get(2)?.state, 'read');
  ledger = submitLedger(ledger, { id: 1, topic: B, origin: 'composer', after: 2, epoch: 'e' }, () => true);
  ledger = arrive(ledger, [{ seq: 3, kind: 'user', topic: B, appended: true, attentive: false }]);
  assert.equal(ledger.status.get(3)?.state, 'own');
  assert.equal(ledger.status.get(1)?.state, 'unread', 'a send reads only its own topic');
  ledger = arrive(ledger, [{ seq: 1, kind: 'assistant', topic: A, appended: false, attentive: true }]);
  assert.equal(ledger.status.get(1)?.state, 'unread', 'a known message keeps its state');
  assert.equal(markSeen(ledger, [1]).status.get(1)?.state, 'read');
});

test('the line marks the first unread shown message, holds after reading and clears on a send', () => {
  let ledger = arrive(resetLedger(createLedger('v', 's'), 'e'), [{ seq: 0, kind: 'assistant', topic: A, appended: false, attentive: false }]);
  ledger = arrive(ledger, [{ seq: 1, kind: 'assistant', topic: A, appended: true, attentive: false }, { seq: 2, kind: 'assistant', topic: B, appended: true, attentive: false }]);
  const shown = [2];
  ledger = placeLine(ledger, shown, true);
  assert.deepEqual(ledger.line, { type: 'at', seq: 2 }, 'a hidden message is not under the line');
  assert.equal(firstUnread(ledger, [2, 1]), 2);
  ledger = markSeen(ledger, [2]);
  assert.deepEqual(placeLine(ledger, shown, false).line, { type: 'at', seq: 2 }, 'the line holds after reading');
  ledger = submitLedger(ledger, { id: 1, topic: A, origin: 'composer', after: 2, epoch: 'e' }, () => true);
  assert.deepEqual(ledger.line, { type: 'cleared' });
  assert.equal(ledger.status.get(1)?.state, 'read', 'a send reads its shown topic');
});

test('a send lands only for the newest started composer send into the shown scope', () => {
  let ledger = resetLedger(createLedger('v', 's'), 'e');
  ledger = submitLedger(ledger, { id: 1, topic: A, origin: 'composer', after: 4, epoch: 'e' }, () => true);
  ledger = submitLedger(ledger, { id: 2, topic: B, origin: 'reply', after: 4, epoch: 'e' }, () => true);
  assert.deepEqual(sendResult(ledger, 1, 'started', () => true, () => true).landing, { after: 4, epoch: 'e' });
  assert.equal(sendResult(ledger, 1, 'queued', () => true, () => true).landing, undefined, 'a queued send does not land');
  assert.equal(sendResult(ledger, 2, 'started', () => true, () => true).landing, undefined, 'a reply send does not land');
  assert.equal(sendResult(ledger, 1, 'started', () => false, () => true).landing, undefined, 'another scope does not land');
  assert.equal(sendResult(ledger, 1, 'failed', () => true, () => true).ledger.pending.some(send => send.id === 1), false);
});

test('merged topics carry statuses, pending sends and counts, and another epoch starts over', () => {
  let ledger = arrive(resetLedger(createLedger('v', 's'), 'e'), [{ seq: 0, kind: 'user', topic: A, appended: false, attentive: false }]);
  ledger = arrive(ledger, [{ seq: 1, kind: 'assistant', topic: A, appended: true, attentive: false }, { seq: 2, kind: 'assistant', topic: B, appended: true, attentive: false }]);
  ledger = submitLedger(ledger, { id: 1, topic: A, origin: 'reply', after: 2, epoch: 'e' }, () => false);
  const merged = mergeLedger(ledger, new Map([[A, B]]));
  assert.equal(merged.status.get(1)?.topic, B);
  assert.equal(merged.pending[0].topic, B);
  assert.deepEqual([...unreadCounts(merged, value => value, new Set([B]))], [[B, 2]]);
  assert.deepEqual([...unreadCounts(ledger, value => value, new Set([A]))], [[A, 1]], 'a topic that is not live has no count');
  assert.equal(resetLedger(ledger, 'other').status.size, 0);
  assert.equal(resetLedger(ledger, 'e').status.size, ledger.status.size);
  const saved = saveLedger(ledger);
  assert.ok(saved);
  assert.equal(createLedger('v', 's', saved).status.get(1)?.state, 'unread');
  assert.equal(createLedger('w', 's', saved).status.size, 0, 'another view starts empty');
  assert.equal(readShown(ledger, seq => seq === 1).status.get(2)?.state, 'unread');
});

const zero = { top: 0, max: 0 };
const unbound: Scope = { view: '', sessionId: undefined, type: 'view' };

test('a snapshot keeps its epoch whether it arrives before or after the scope binds', () => {
  for (const order of [['reset', 'scope'], ['scope', 'reset']] as const) {
    const inputs: ScrollInput[] = order.map(type => type === 'reset' ? { type: 'reset', epoch: 'e1' } : { type: 'scope', scope: agent });
    const scroll: Scroll = reduce(scrollInitial(unbound), inputs, zero).scroll;
    assert.equal(scroll.epoch, 'e1', order.join(' then '));
    const sent = reduce(scroll, [{ type: 'sent', room: { after: 3, epoch: 'e1' } }], zero).scroll, w = world([...items(4), user(4)]);
    assert.ok(place(sent, geometry(w, 0)).inTurn, 'a submit after reset-before-scope keeps its room in the bound epoch');
  }
});

test('an unchanged ledger is reused, so its consumers see the same object', () => {
  const ledger = arrive(resetLedger(createLedger('v', 's'), 'e'), [{ seq: 0, kind: 'assistant', topic: A, appended: false, attentive: false }]);
  assert.equal(arrive(ledger, [{ seq: 0, kind: 'assistant', topic: A, appended: false, attentive: true }]), ledger);
  assert.equal(markSeen(ledger, [0]), ledger);
  assert.equal(readShown(ledger, () => true), ledger);
  assert.equal(placeLine(ledger, [], false), placeLine(placeLine(ledger, [], false), [], false));
  assert.equal(resetLedger(ledger, 'e').status, ledger.status);
});

test('an anchor never names the unread line, live or saved', () => {
  const list = items(10);
  const view = project({ items: list, queue: { steering: [], followUp: [] }, scope: { type: 'root', selection: { type: 'all' } }, listed: new Set(), live: new Set(), first: false, covered: 0, cards: [], line: 5, warnings: new Set(), open: () => false, turn: undefined, job: false });
  const heights = new Map<string, Height>(view.rows.map(row => [row.key, { px: 40, exact: true }])), layout = arrange(view, heights, () => 40, spacing, () => false);
  const line = view.index.get('new') ?? -1;
  assert.ok(line >= 0);
  const anchor = anchorAt(view, layout, layout.tops[line] + 1);
  assert.ok(anchor && anchor.key !== 'new');
  const scroll: Scroll = { ...scrollInitial(agent), mode: { kind: 'reader', anchor } };
  assert.equal(remember(scroll).some(saved => saved.anchor?.key === 'new'), false);
});

test('a hidden unread message wins over the saved anchor of a topic', () => {
  const w = world(items(10)), all: Scope = { view: 'v', sessionId: 's', type: 'root', selection: { type: 'all' } };
  const saved = { scope: all, anchor: { key: 'u2', seq: 2, offset: 0 }, epoch: 'e' };
  const scroll = reduce({ ...scrollInitial({ ...all, selection: { type: 'topic', topic: A } }, { positions: [saved] }), epoch: 'e' }, [{ type: 'scope', scope: all }], zero).scroll;
  const placed = place(scroll, geometry(w, 0, { unread: 'u6', settled: false }));
  assert.equal(placed.top, w.layout.tops[w.view.index.get('u6') ?? 0] - lead);
  assert.equal(place(scroll, geometry(w, 0, { settled: false })).top, w.layout.tops[w.view.index.get('u2') ?? 0], 'without unread rows the saved anchor lands');
});

test('send results: delayed into another scope, routed by id through a merge, and one pending send consumes one row', () => {
  let ledger = submitLedger(resetLedger(createLedger('v', 's'), 'e'), { id: 7, topic: A, origin: 'composer', after: 3, epoch: 'e' }, () => true);
  const delayed = sendResult(ledger, 7, 'started', () => false, () => true);
  assert.equal(delayed.landing, undefined, 'a result that arrives after a switch away does not land');
  ledger = mergeLedger(ledger, new Map([[A, B]]));
  assert.deepEqual(sendResult(ledger, 7, 'started', topic => topic === B, () => true).landing, { after: 3, epoch: 'e' }, 'the merged send keeps its id');
  ledger = arrive(ledger, [{ seq: 4, kind: 'user', topic: B, appended: true, attentive: false }, { seq: 5, kind: 'user', topic: B, appended: true, attentive: false }]);
  assert.deepEqual([ledger.status.get(4)?.state, ledger.status.get(5)?.state], ['own', 'unread']);
});

test('a send ends the same way whether its result or its user row comes first', () => {
  const start = submitLedger(resetLedger(createLedger('v', 's'), 'e'), { id: 1, topic: A, origin: 'composer', after: 3, epoch: 'e' }, () => true);
  const row = (ledger: ReturnType<typeof createLedger>) => arrive(ledger, [{ seq: 4, kind: 'user', topic: A, appended: true, attentive: false }]);
  const resultFirst = row(sendResult(start, 1, 'started', () => true, () => true).ledger);
  const rowFirst = sendResult(row(start), 1, 'started', () => true, () => true);
  assert.deepEqual([resultFirst.status.get(4)?.state, rowFirst.ledger.status.get(4)?.state], ['own', 'own']);
  assert.deepEqual([resultFirst.pending, rowFirst.ledger.pending], [[], []]);
  assert.deepEqual(rowFirst.landing, { after: 3, epoch: 'e' });
  const command = sendResult(start, 1, 'row', () => true, () => true);
  assert.deepEqual([command.landing, command.ledger.pending], [{ after: 3, epoch: 'e' }, []], 'a row command lands before its row exists');
  const queued = row(sendResult(start, 1, 'queued', () => true, () => true).ledger);
  assert.equal(queued.status.get(4)?.state, 'own', 'a queued delivery before its answer is own');
});

test('the sent landing writes over estimated geometry until it settles, and the turn holds attention only at its top', () => {
  const w = world([...items(10), user(10)]), at = w.view.index.get('u10') ?? 0;
  const scroll = reduce({ ...scrollInitial(agent), epoch: 'e' }, [{ type: 'sent', room: { after: 9, epoch: 'e' } }], zero).scroll;
  const estimated = place(scroll, geometry(w, 0, { settled: false }));
  assert.deepEqual([estimated.top, estimated.write, estimated.scroll.mode.kind, estimated.inTurn], [w.layout.tops[at] - lead, true, 'landing', true]);
  const settled = place(estimated.scroll, geometry(w, estimated.top));
  assert.equal(settled.scroll.mode.kind, 'reader');
  assert.equal(place(settled.scroll, geometry(w, estimated.top)).inTurn, true);
  assert.equal(place(frame(settled.scroll, w, estimated.top - 200).scroll, geometry(w, estimated.top - 200)).inTurn, false, 'a reader above the turn is not attentive to it');
});

test('a room survives a scope round trip and a resize; an initial reset of another epoch rejects an old room', () => {
  const alpha: Scope = { ...agent, view: 'w' };
  let scroll = reduce({ ...scrollInitial(agent), epoch: 'e' }, [{ type: 'sent', room: { after: 9, epoch: 'e' } }], zero).scroll;
  scroll = reduce(scroll, [{ type: 'scope', scope: alpha }, { type: 'scope', scope: agent }], zero).scroll;
  assert.deepEqual(scroll.room, { after: 9, epoch: 'e' });
  const w = world([...items(10), user(10)]);
  const tall = place(scroll, geometry(w, 0)), short = place(scroll, { ...geometry(w, 0), viewport: 150, end: w.layout.total - 150 });
  assert.ok(tall.room > short.room, 'the room follows the viewport');
  const restored = reduce(scrollInitial(unbound, { positions: remember(scroll) }), [{ type: 'scope', scope: agent }, { type: 'reset', epoch: 'new' }], zero).scroll;
  assert.equal(restored.room, undefined);
});

test('a same-epoch snapshot is the baseline and keeps statuses; arrivals while away are unread on return and older history is read', () => {
  let ledger = arrive(resetLedger(createLedger('v', 's'), 'e'), [{ seq: 0, kind: 'assistant', topic: A, appended: false, attentive: false }, { seq: 5, kind: 'assistant', topic: A, appended: true, attentive: false }]);
  ledger = resetLedger(ledger, 'e');
  ledger = arrive(ledger, [{ seq: 0, kind: 'assistant', topic: A, appended: false, attentive: false }, { seq: 5, kind: 'assistant', topic: A, appended: false, attentive: true }]);
  assert.deepEqual([ledger.status.get(0)?.state, ledger.status.get(5)?.state], ['read', 'unread']);
  const saved = saveLedger(ledger);
  assert.ok(saved);
  const back = arrive(createLedger('v', 's', saved), [{ seq: 6, kind: 'assistant', topic: B, appended: false, attentive: false }, { seq: 2, kind: 'assistant', topic: B, appended: false, attentive: false }]);
  assert.equal(back.status.get(6)?.state, 'unread', 'an arrival while away counts on return');
  assert.equal(back.status.get(2)?.state, 'read', 'history of another topic after a reload is the baseline');
});

test('input cancels the initial landing, rounded writes echo without a mode change, and a fractional clamp keeps following', () => {
  const w = world(items(10)), max = w.layout.total - viewport;
  assert.equal(frame(scrollInitial(agent), w, 0, [{ type: 'input', direction: 'down' }]).scroll.mode.kind, 'following');
  assert.equal(frame(scrollInitial(agent), w, max, [{ type: 'input', direction: 'up' }]).scroll.mode.kind, 'reader');
  const reader: Scroll = { ...scrollInitial(agent), mode: { kind: 'reader', anchor: { key: 'u2', seq: 2, offset: 0 } }, seen: { top: 300, max } };
  const echo = reduce(reader, [], { top: 300, max, anchor: anchorAt(w.view, w.layout, 300) });
  assert.deepEqual([echo.moved, echo.scroll.mode], [false, reader.mode], 'the echo of a rounded write is not a move');
  const settled: Scroll = { ...scrollInitial(agent), mode: { kind: 'following' }, seen: { top: max, max } };
  assert.equal(reduce(settled, [], { top: max - .5, max: max - .5, anchor: undefined }).scroll.mode.kind, 'following', 'a fractional clamp');
});

test('a scroll event after a prepend correction is the echo of the write, and an empty or background landing settles', () => {
  const before = world(items(10)), reader: Scroll = { ...scrollInitial(agent), mode: { kind: 'reader', anchor: { key: 'u4', seq: 4, offset: 0 } } };
  const anchored = place(reader, geometry(before, before.layout.tops[before.view.index.get('u4') ?? 0]));
  const longer = world([user(-2), reply(-1), ...items(10)], before.heights);
  const corrected = place(anchored.scroll, geometry(longer, anchored.top));
  assert.equal(corrected.write, true);
  const echo = reduce(corrected.scroll, [], { top: corrected.top, max: Math.max(0, longer.layout.total - viewport), anchor: anchorAt(longer.view, longer.layout, corrected.top) });
  assert.equal(echo.moved, false, 'the delayed event of the correction does not move the anchor');
  const empty = world([]);
  assert.equal(place(scrollInitial(agent), geometry(empty, 0)).scroll.mode.kind, 'following');
  const away = place(scrollInitial(agent), geometry(before, 0, { focused: false }));
  assert.equal(away.scroll.mode.kind, 'following', 'a background landing at the end settles at the end');
});
