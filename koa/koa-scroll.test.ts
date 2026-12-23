import assert from "node:assert/strict";
import { test } from "node:test";
import { project } from "./rows.ts";
import { encodeRows, userRow } from "./row-wire.ts";
import { applyRows, createRowModel } from "./row-client.ts";
import { present, type View } from "./page/transcript/view.ts";
import { arrange, type Height, type Layout } from "./page/transcript/layout.ts";
import { anchorAt, findMark, place, reduce, remember, scopeKey, scrollInitial, type Geometry, type Scope, type Scroll, type ScrollInput } from "./page/transcript/scroll.ts";
import { markAnchor, resolveMark, walkMark } from './page/transcript/mark.ts';
import { readable } from "./page/transcript/unread.ts";
import { parseTopicId, type TopicId } from "./records.ts";
import type { RowScope, WireItem } from "./koa-records.ts";

const topic = (value: string): TopicId => { const id = parseTopicId(value); assert.ok(id); return id; };
const A = topic('aaaaaaaa');
const spacing = { block: 10, compact: 2, title: 16, reply: 8, lead: 14 };
const user = (seq: number): Extract<WireItem, { kind: 'user' }> => ({ kind: 'user', seq, revision: 0, at: 0, final: true, text: 'question ' + seq, images: [], attachments: [] });
const reply = (seq: number, text = 'answer ' + seq): WireItem => ({ kind: 'assistant', seq, revision: 0, at: 0, final: true, stop: 'stop', error: '', blocks: [{ type: 'text', text }] });
const agent: Scope = { view: 'v', sessionId: 's', type: 'view' };
type World = { view: View; layout: Layout; heights: Map<string, Height> };
function world(items: WireItem[], heights = new Map<string, Height>(), size: (key: string) => number = key => key.startsWith('u') ? 40 : 100): World {
  const view = rowView(items, { type: 'agent' });
  for (const row of view.rows) if (!heights.has(row.key)) heights.set(row.key, { px: size(row.key), exact: true });
  return { view, layout: arrange(view, heights, () => 50, spacing, () => false), heights };
}
function rowView(items: WireItem[], scope: RowScope, line?: number) {
  const reference = project({ items, queue: { steering: [], followUp: [] }, scope, first: false, covered: 0, cards: [], line: undefined,
    warnings: new Set(), turn: undefined, job: false });
  const model = createRowModel(), encoded = encodeRows(reference, new Map(), 0);
  applyRows(model, { type: 'reset', epoch: 'e', version: 0, through: items.at(-1)?.seq ?? -1,
    lists: [{ scope, from: 0, more: false, rows: encoded.rows }], threads: [], work: [] });
  return present(model, scope, { type: 'child', unread: new Set() }, [], line, () => undefined, { waiting: new Set(), users: new Map() }, undefined, new Map());
}
const viewport = 300, lead = 14;
function geometry(w: World, top: number, extra: Partial<Geometry> = {}): Geometry {
  return { top, viewport, lead, bottomInset: 0, origin: 0, end: w.layout.total - viewport, hold: 0, view: w.view, layout: w.layout, focused: true, settled: true, older: false, unloaded: () => false, ...extra };
}
const frame = (scroll: Scroll, w: World, top: number, inputs: ScrollInput[] = []) => reduce(scroll, inputs, { top, max: Math.max(0, w.layout.total - viewport), anchor: anchorAt(w.view, w.layout, top) });
const following = (w: World) => place(scrollInitial(agent), geometry(w, 0)).scroll;
const items = (count: number) => Array.from({ length: count }, (_, seq) => seq % 2 ? reply(seq) : user(seq));

test('the mark walks visible messages, skips work and steps through a tall message', () => {
  const w = world(items(4));
  const rows: View['rows'] = [w.view.rows[0],
    { kind: 'run', key: 'run', seq: 0, parts: [], sends: [], summary: { failed: false, aborted: false } },
    { kind: 'bash', key: 'bash', seq: 0, item: 0, at: 0, command: '', excludeFromContext: false, result: { output: { text: '', cut: 0 }, cancelled: false, truncated: false } },
    { kind: 'notice', key: 'notice', seq: 0, item: 0, notice: { key: 'notice', at: 0, name: 'note', content: { type: 'text', text: '' } } }, { kind: 'title', key: 'title', topic: A, unread: 0 },
    { kind: 'reply', key: 'reply', topic: A }, { kind: 'unread', key: 'unread', seq: 0 }, { kind: 'ending', key: 'ending' }, ...w.view.rows.slice(1)];
  const view = { ...w.view, rows, index: new Map(rows.map((row, at) => [row.key, at])) };
  const layout = { tops: Float64Array.from([0, 30, 35, 40, 45, 50, 55, 60, 70, 120, 480]), heights: Float64Array.from([20, 5, 5, 5, 5, 5, 5, 5, 30, 350, 20]), total: 500 };
  const frame = { top: 0, lead: 0, bottom: 105, line: 10 };
  const up = walkMark(view, layout, frame, undefined, -1);
  assert.deepEqual(up, { mark: { key: 't1.0', seq: 1 } });
  const replyMark = { key: 'reply', seq: 0 };
  assert.deepEqual(walkMark(view, layout, frame, up?.mark, -1), { mark: replyMark });
  assert.deepEqual(walkMark(view, layout, frame, replyMark, -1), { mark: { key: 'u0', seq: 0 } });
  assert.deepEqual(walkMark(view, layout, frame, replyMark, 1), up);
  assert.equal(markAnchor(view, layout, frame, replyMark), undefined);
  const above = { key: 'u0', seq: 0 };
  assert.deepEqual(walkMark(view, layout, { ...frame, lead: 25, bottom: 48 }, undefined, -1),
    { mark: above, landing: { anchor: { ...above, offset: 0 }, align: 'lead' } });
  assert.deepEqual(walkMark(view, layout, { ...frame, bottom: 130 }, undefined, -1), up, 'whole before partial');
  const down = walkMark(view, layout, { ...frame, bottom: 130 }, up?.mark, 1), long = { key: 'u2', seq: 2 };
  assert.deepEqual(down, { mark: long, landing: { anchor: { ...long, offset: 0 }, align: 'lead' } });
  const tall = { ...frame, top: 120, lead: 120, bottom: 225 };
  assert.deepEqual(walkMark(view, layout, tall, undefined, -1), { mark: long }, 'partly visible tall stop does not move on entry');
  assert.equal(walkMark(view, layout, tall, long, 1)?.landing?.anchor.offset, -85);
  assert.equal(walkMark(view, layout, { ...tall, top: 205, lead: 205, bottom: 310 }, long, -1)?.landing?.anchor.offset, 0);
  const bottom = { ...frame, top: 375, lead: 375, bottom: 490 }, last = { key: 't3.0', seq: 3 };
  const end = { mark: last, landing: { anchor: { ...last, offset: 0 }, align: 'end' } };
  assert.deepEqual(walkMark(view, layout, bottom, long, 1), end);
  assert.deepEqual(walkMark(view, layout, bottom, long, 'end'), end);
  assert.deepEqual(walkMark(view, layout, { ...bottom, bottom: 505 }, long, 'end'), { mark: last });
  assert.deepEqual(walkMark(view, layout, { ...frame, top: 15, lead: 15 }, undefined, 1), { mark: replyMark }, 'Down also prefers a whole stop');
  assert.deepEqual(walkMark(view, layout, { ...bottom, bottom: 505 }, last, -1),
    { mark: long, landing: { anchor: { ...long, offset: 0 }, align: 'end' } });
  assert.deepEqual(walkMark(view, layout, frame, long, -1), up);
  assert.deepEqual(resolveMark(view, { key: 'gone', seq: 2 }, view), long);
  assert.equal(resolveMark(view, { key: 'gone', seq: 4 }, view), undefined);
});

test('a waiting mark keeps its key on delivery and advances from its borrowed seq on removal', () => {
  const w = world(items(3));
  const waiting = { kind: 'waiting' as const, key: 'sfirst', mode: 'follow-up' as const, prompt: { id: 'first', text: 'first', attachments: [] } };
  const next = { ...waiting, key: 'snext', prompt: { ...waiting.prompt, id: 'next' } };
  const withRows = (rows: View['rows']) => ({ ...w.view, rows, index: new Map(rows.map((row, at) => [row.key, at])) });
  const before = withRows([...w.view.rows, waiting, next]);
  const mark = { key: waiting.key, seq: 2 };
  assert.deepEqual(resolveMark(before, mark, before), mark);
  assert.deepEqual(resolveMark(withRows([...w.view.rows, { ...userRow(user(3)), key: waiting.key }, next]), mark, before), { ...mark, seq: 3 });
  assert.deepEqual(resolveMark(withRows([...w.view.rows, next]), mark, before), { key: next.key, seq: 2 });
  assert.equal(resolveMark(w.view, mark, before), undefined);
});

test('a dock-aligned landing uses the measured height', () => {
  const w = world(items(10)), key = 't5.0', anchor = { key, seq: 5, offset: 0 };
  const scroll = frame(following(w), w, 0, [{ type: 'navigate', anchor, align: 'end' }]).scroll;
  const estimate = place(scroll, geometry(w, 0, { bottomInset: 70, settled: false }));
  assert.equal(estimate.top, 240);
  const measured = world(items(10), new Map([...w.heights, [key, { px: 150, exact: true }]]));
  const landing = place(estimate.scroll, geometry(measured, estimate.top, { bottomInset: 70 }));
  assert.equal(landing.top, 290);
  assert.equal(landing.scroll.mode.kind, 'reader');
});

test('the last message lands at the following end above the work slot', () => {
  const w = world(items(10), new Map([['end', { px: 30, exact: true }]]));
  const scroll = frame(following(w), w, 0, [{ type: 'navigate', anchor: { key: 't9.0', seq: 9, offset: 0 }, align: 'end' }]).scroll;
  const max = w.layout.total + 40 - viewport;
  assert.equal(place(scroll, geometry(w, 0, { bottomInset: 70, end: max })).top, max);
});

test('a visible mark holds its offset when a row above it grows', () => {
  const w = world(items(10));
  const mark = { key: 't3.0', seq: 3 }, top = 120;
  const anchor = markAnchor(w.view, w.layout, { top, lead: top + lead, bottom: top + viewport, line: 20 }, mark);
  assert.deepEqual(anchor, { ...mark, offset: 90 });
  const scroll = reduce(following(w), [{ type: 'input', direction: 'up' }], { top, max: w.layout.total - viewport, anchor }).scroll;
  const grown = world(items(10), new Map([...w.heights, ['u0', { px: 85, exact: true }]]));
  assert.equal(place(scroll, geometry(grown, top)).top, top + 45);
});

test('a held reader uses the frame anchor and follows only an explicit Latest', () => {
  const w = world(items(10)), max = w.layout.total - viewport, top = max - 60;
  const scroll = place(frame(following(w), w, top, [{ type: 'input', direction: 'up' }]).scroll, geometry(w, top)).scroll;
  const anchor = { key: 't9.0', seq: 9, offset: 75 }, held = { top: max, max, anchor, policy: 'hold-reader' as const };
  for (const events of [[], [{ type: 'input', direction: 'down' }]] satisfies ScrollInput[][]) {
    const result = reduce(scroll, events, held);
    assert.equal(result.follow, false);
    assert.deepEqual(result.scroll.mode, { kind: 'reader', anchor });
  }
  assert.equal(reduce(scroll, [{ type: 'latest' }], held).scroll.mode.kind, 'following');
});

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
  let scroll: Scroll = { ...scrollInitial(agent), mode: { kind: 'landing', target: { at: 'row', anchor: { key: 'u4', seq: 4, offset: 0 }, align: 'lead' } } };
  const unsettled = place(scroll, geometry(w, 0, { settled: false }));
  assert.equal(unsettled.top, w.layout.tops[at] - lead);
  assert.equal(unsettled.scroll.mode.kind, 'landing');
  scroll = place(scroll, geometry(w, 0)).scroll;
  assert.partialDeepStrictEqual(scroll.mode, { kind: 'reader', anchor: { key: 'u4', seq: 4, offset: lead } });
});

test('a landing at the end follows once settled, and an unloaded anchor asks for history and falls back on failure', () => {
  const w = world(items(10));
  const initial = scrollInitial(agent);
  assert.equal(place(initial, geometry(w, 0, { settled: false })).scroll.mode.kind, 'landing');
  assert.equal(place(initial, geometry(w, 0)).scroll.mode.kind, 'following');
  const far: Scroll = { ...initial, generation: 3, mode: { kind: 'landing', target: { at: 'row', anchor: { key: 'u-5', seq: -5, offset: 0 }, align: 'anchor' } } };
  const load = place(far, geometry(w, 0, { unloaded: seq => seq < 0 }));
  assert.equal(load.load, -5);
  assert.equal(reduce(far, [{ type: 'load-failed', generation: 2 }], { top: 0, max: 0 }).scroll.mode, far.mode, 'a stale failure changes nothing');
  assert.deepEqual(reduce(far, [{ type: 'load-failed', generation: 3 }], { top: 0, max: 0 }).scroll.mode, { kind: 'landing', target: { at: 'end' } });
});

test('a saved row lands on the first frame when the destination is shorter than the source', () => {
  const w = world(items(15));
  const scroll: Scroll = { ...scrollInitial(agent), mode: { kind: 'landing', target: { at: 'row', anchor: { key: 'u4', seq: 4, offset: 10 }, align: 'anchor' } } };
  const landing = place(scroll, geometry(w, 5000, { extent: 6000 }));
  assert.equal(landing.top, w.layout.tops[w.view.index.get('u4') ?? 0] - 10);
});

test('a reader whose row is gone takes the next row of a later item in place, without a write', () => {
  const w = world(items(10)), top = 450;
  const scroll: Scroll = { ...scrollInitial(agent), mode: { kind: 'reader', anchor: { key: 't3.0', seq: 3, offset: -20 } } };
  const gone = world(items(10).filter(item => item.seq !== 3), w.heights);
  const placed = place(scroll, geometry(gone, top));
  assert.equal(placed.write, false);
  assert.ok(placed.scroll.mode.kind === 'reader' && placed.scroll.mode.anchor?.key === 'u4');
});


test('a removed anchor skips a delivered message moved ahead of its old position', () => {
  const w = world([user(1), user(9), user(4)]);
  const rows = ['u1', 'u9', 'u4', 'end'].map(key => w.view.rows[w.view.index.get(key) ?? -1]);
  const view = { ...w.view, rows, index: new Map(rows.map((row, at) => [row.key, at])) };
  const scroll: Scroll = { ...scrollInitial(agent), mode: { kind: 'reader', anchor: { key: 'u3', seq: 3, offset: 0 } } };
  const result = place(scroll, { ...geometry(w, 0), view });
  assert.equal(result.scroll.mode.kind === 'reader' ? result.scroll.mode.anchor?.key : undefined, 'u4');
});


test('each scope keeps its position, another session starts at the end, and a replaced epoch drops the other saved positions', () => {
  const all: Scope = { view: 'v', sessionId: 's', type: 'root', selection: { type: 'topic', topic: topic('bbbbbbbb') } }, alpha: Scope = { ...all, selection: { type: 'topic', topic: A } };
  let scroll: Scroll = { ...scrollInitial(all), epoch: 'e', mode: { kind: 'reader', anchor: { key: 'u2', seq: 2, offset: 7 } } };
  scroll = reduce(scroll, [{ type: 'scope', scope: alpha }], { top: 0, max: 0 }).scroll;
  assert.deepEqual(scroll.mode, { kind: 'landing', target: { at: 'unread', otherwise: { at: 'end' } } });
  scroll = reduce(scroll, [{ type: 'scope', scope: all }], { top: 0, max: 0 }).scroll;
  assert.deepEqual(scroll.mode, { kind: 'landing', target: { at: 'unread', otherwise: { at: 'row', anchor: { key: 'u2', seq: 2, offset: 7 }, align: 'anchor' } } });
  const other = reduce(scroll, [{ type: 'scope', scope: { ...all, sessionId: 'other' } }], { top: 0, max: 0 }).scroll;
  assert.deepEqual(other.mode, { kind: 'landing', target: { at: 'unread', otherwise: { at: 'end' } } });
  const replaced = reduce(scroll, [{ type: 'reset', epoch: 'new' }], { top: 0, max: 0 }).scroll;
  assert.deepEqual(replaced.mode, scroll.mode, 'the landing in flight keeps its anchor through a new epoch');
  assert.equal(remember(replaced).some(saved => scopeKey(saved.scope) === scopeKey(alpha)), false, 'saved positions of the replaced epoch go');
});

test('a new epoch keeps the current reader anchor', () => {
  const anchor = { key: 'title:aaaaaaaa', offset: -7 };
  for (const scope of [agent, { ...agent, type: 'root', selection: { type: 'all' } } as const]) {
    const current: Scroll = { ...scrollInitial(scope), mode: { kind: 'reader', anchor }, epoch: 'old' };
    const reset = reduce(current, [{ type: 'reset', epoch: 'new' }], { top: 100, max: 200 }).scroll;
    assert.deepEqual(reset.mode, { kind: 'landing', target: { at: 'row', anchor, align: 'anchor' } });
  }
});
test('the unread landing takes the line row at the lead and otherwise its fallback', () => {
  const w = world(items(10));
  const root: Scroll = { ...scrollInitial(agent), mode: { kind: 'landing', target: { at: 'unread', otherwise: { at: 'end' } } } };
  const at = w.view.index.get('u6') ?? 0;
  const unread = { key: 'u6', seq: 6, offset: 0 };
  const loading = place(root, geometry(w, 0, { unread, unloaded: seq => seq === 6 }));
  assert.deepEqual([loading.load, loading.top, loading.scroll.mode], [6, 0, root.mode], 'a sparse row is not chat coverage');
  const placed = place(root, geometry(w, 0, { unread, settled: false }));
  assert.equal(placed.top, w.layout.tops[at] - lead);
  assert.equal(placed.scroll.mode.kind, 'landing');
  assert.equal(place(root, geometry(w, 0)).scroll.mode.kind, 'following');
});

test('Inbox opens at the top and stays a reader even at the bottom', () => {
  const scope: Scope = { ...agent, type: 'root', selection: { type: 'all' } };
  const w = world(items(20)), end = w.layout.total - viewport;
  const initial = place(scrollInitial(scope), geometry(w, end, { unread: { key: 't7.0', seq: 7, offset: 0 } }));
  assert.deepEqual([initial.top, initial.scroll.mode.kind], [0, 'reader']);
  const bottom = frame(initial.scroll, w, end, [{ type: 'input', direction: 'down' }]);
  assert.deepEqual([bottom.scroll.mode.kind, bottom.follow], ['reader', false]);
  const entered = reduce(bottom.scroll, [{ type: 'scope', scope: { ...scope, selection: { type: 'topic', topic: A } } },
    { type: 'scope', scope }], { top: end, max: end }).scroll;
  assert.equal(place(entered, geometry(w, end)).top, 0);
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

const zero = { top: 0, max: 0 };
const unbound: Scope = { view: '', sessionId: undefined, type: 'view' };

test('a snapshot keeps its epoch whether it arrives before or after the scope binds', () => {
  for (const order of [['reset', 'scope'], ['scope', 'reset']] as const) {
    const inputs: ScrollInput[] = order.map(type => type === 'reset' ? { type: 'reset', epoch: 'e1' } : { type: 'scope', scope: agent });
    const scroll: Scroll = reduce(scrollInitial(unbound), inputs, zero).scroll;
    assert.equal(scroll.epoch, 'e1', order.join(' then '));
  }
});

test('reload restores the room before or after the first snapshot', () => {
  const room = { sendId: 'old', after: 2 };
  for (const epoch of ['e1', 'e2']) for (const stateFirst of [true, false]) {
    const initial = scrollInitial(unbound, { positions: [{ scope: agent, room, epoch: 'e1' }] });
    const scope: ScrollInput = { type: 'scope', scope: agent }, reset: ScrollInput = { type: 'reset', epoch };
    const scroll: Scroll = reduce(initial, stateFirst ? [scope, reset] : [reset, scope], zero).scroll;
    assert.deepEqual(scroll.room, epoch === 'e1' ? room : undefined, `${epoch}, state first: ${stateFirst}`);
  }
});

test('a history failure cannot replace a new send target', () => {
  const room = { sendId: 'new', after: 2 };
  const initial = { ...scrollInitial(agent), generation: 3 };
  const scroll = reduce(initial, [{ type: 'sent', room }, { type: 'load-failed', generation: 3 }], zero).scroll;
  assert.deepEqual(scroll.mode, { kind: 'landing', target: { at: 'sent' } });
});

test('cancel restores the prior reader room and anchor', () => {
  const room = { sendId: 'new', after: 2 }, previous = { sendId: 'old', after: 1 };
  const mode = { kind: 'reader' as const, anchor: { key: 'sold', seq: 1, offset: 14 } };
  const initial = { ...scrollInitial(agent), room: previous, mode };
  const scroll = reduce(initial, [{ type: 'sent', room }, { type: 'cancel-sent', sendId: room.sendId }], zero).scroll;
  assert.deepEqual({ room: scroll.room, mode: scroll.mode }, { room: previous, mode });
});

test('switching away and back retains a pending send landing', () => {
  const room = { sendId: 'new', after: 2 };
  const scroll = reduce(scrollInitial(agent), [{ type: 'sent', room }, { type: 'scope', scope: { ...agent, view: 'elsewhere' } },
    { type: 'scope', scope: agent }], zero).scroll;
  assert.deepEqual({ room: scroll.pending?.get(scopeKey(agent))?.room, mode: scroll.mode }, { room, mode: { kind: 'landing', target: { at: 'sent' } } });
});

test('an anchor never names the unread line, live or saved', () => {
  const list = items(10).map(item => ({ ...item, topic: A }));
  const view = rowView(list, { type: 'topic', topic: A }, 5);
  const heights = new Map<string, Height>(view.rows.map(row => [row.key, { px: 40, exact: true }])), layout = arrange(view, heights, () => 40, spacing, () => false);
  const line = view.index.get('new') ?? -1;
  assert.ok(line >= 0);
  const anchor = anchorAt(view, layout, layout.tops[line] + 1);
  assert.ok(anchor && anchor.key !== 'new');
  const scroll: Scroll = { ...scrollInitial(agent), mode: { kind: 'reader', anchor } };
  assert.equal(remember(scroll).some(saved => saved.anchor?.key === 'new'), false);
});

test('a hidden unread message wins over the saved anchor of a topic', () => {
  const w = world(items(10)), all: Scope = { view: 'v', sessionId: 's', type: 'root', selection: { type: 'topic', topic: topic('bbbbbbbb') } };
  const saved = { scope: all, anchor: { key: 'u2', seq: 2, offset: 0 }, epoch: 'e' };
  const scroll = reduce({ ...scrollInitial({ ...all, selection: { type: 'topic', topic: A } }, { positions: [saved] }), epoch: 'e' }, [{ type: 'scope', scope: all }], zero).scroll;
  const placed = place(scroll, geometry(w, 0, { unread: { key: 'u6', seq: 6, offset: 0 }, settled: false }));
  assert.equal(placed.top, w.layout.tops[w.view.index.get('u6') ?? 0] - lead);
  assert.equal(place(scroll, geometry(w, 0, { settled: false })).top, w.layout.tops[w.view.index.get('u2') ?? 0], 'without unread rows the saved anchor lands');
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

test('after koa moved, a new document lands on the saved row, past unread rows and in the Inbox, and a later topic lands on its unread rows', () => {
  const root = (selection: Extract<Scope, { type: 'root' }>['selection']): Scope => ({ view: 'v', sessionId: 's', type: 'root', selection });
  const w = world(items(12)), anchor = { key: 't3.0', seq: 3, offset: -20 }, unread = { key: 't9.0', seq: 9, offset: 0 }, B = topic('bbbbbbbb');
  const land = (scroll: Scroll, scope: Scope) => {
    const next = reduce(scroll, [{ type: 'scope', scope }, { type: 'reset', epoch: 'new' }], { top: 0, max: w.layout.total - viewport }).scroll;
    const placed = place(next, geometry(w, 0, { unread }));
    assert.equal(placed.scroll.mode.kind, 'reader');
    return { scroll: placed.scroll, anchor: placed.scroll.mode.kind === 'reader' ? placed.scroll.mode.anchor : undefined };
  };
  const topicA = root({ type: 'topic', topic: A }), topicB = root({ type: 'topic', topic: B }), all = root({ type: 'all' });
  for (const scope of [topicA, all]) {
    const memory = { positions: [scope, topicB].map(scope => ({ scope, anchor, epoch: 'old' })), again: true as const }, first = land(scrollInitial({ view: '', sessionId: undefined, type: 'view' }, memory), scope);
    assert.partialDeepStrictEqual(first.anchor, { key: 't3.0', seq: 3, offset: -20 });
    assert.equal(land(first.scroll, topicB).anchor?.key, 't9.0');
    const plain = place(reduce(scrollInitial({ view: '', sessionId: undefined, type: 'view' }, { positions: memory.positions }), [{ type: 'scope', scope }, { type: 'reset', epoch: 'new' }], { top: 0, max: 0 }).scroll, geometry(w, 0, { unread }));
    assert.deepEqual(scope === all ? plain.top : plain.scroll.mode.kind === 'reader' && plain.scroll.mode.anchor?.key, scope === all ? 0 : 't9.0', 'a plain load of the page has the unread line and the start of the Inbox');
  }
});

test('an anchor of another koa finds its row by the mark, not by the number', () => {
  const at = (items: WireItem[]) => items.map((item, index) => ({ ...item, at: index * 10 }));
  const old = world(at(items(12))), top = old.layout.tops[5] + 20, saved = anchorAt(old.view, old.layout, top);
  assert.deepEqual(saved, { key: 't5.0', seq: 5, offset: -20, mark: { kind: 'text', at: 50, index: 0, offset: -20 } });
  // Two rows that only the old koa had are gone, so each later row has a number that is 2 less.
  const next = world(at(items(12)).slice(2).map((item, seq) => ({ ...item, seq })));
  const memory = { positions: [{ scope: agent, anchor: saved, epoch: 'old' }] };
  const load = (epoch: string) => reduce(scrollInitial({ view: '', sessionId: undefined, type: 'view' }, memory), [{ type: 'scope', scope: agent }, { type: 'reset', epoch }], { top: 0, max: 0 }).scroll;
  const landed = place(load('new'), geometry(next, 0));
  assert.deepEqual([landed.scroll.mode.kind === 'reader' && landed.scroll.mode.anchor?.key, landed.top], ['t3.0', next.layout.tops[3] + 20]);
  assert.equal(place(load('old'), geometry(next, 0)).top, next.layout.tops[5] + 20, 'the same koa keeps its numbers');

  const few = world(at(items(12)).slice(8).map((item, seq) => ({ ...item, seq: seq + 6 })));
  assert.equal(place(load('new'), geometry(few, 0, { older: true })).load, 5, 'a mark before the first row asks for older rows');
  assert.equal(place(load('new'), geometry(few, 0)).top, few.layout.tops[1] + 20, 'without older rows the nearest text row takes its place');
});

test('a mark finds its row between rows of one answer, which have one time', () => {
  const same = (count: number, seq = 0) => world(items(count).map((item, index) => ({ ...item, seq: index + seq, at: 7 })).filter(item => item.kind === 'assistant'));
  const w = same(12), top = w.layout.tops[2] + 5, saved = anchorAt(w.view, w.layout, top)?.mark;
  assert.deepEqual(saved, { kind: 'text', at: 7, index: 0, after: w.view.rows.filter(row => row.kind === 'text').length - 3, offset: -5 });
  assert.ok(saved);
  assert.equal(findMark(w.view.rows, saved), 2);
  assert.equal(findMark(w.view.rows.slice(1), saved), 1, 'rows above it do not count');
  assert.equal(findMark(w.view.rows.slice(4), saved), 'older', 'the row is not loaded yet');
});

test('a mark is the nearest user or text row, and a sending identity wins over a time', () => {
  const prompt: WireItem = { ...user(2), at: 5, sendId: 'send' }, w = world([{ ...user(0), at: 1 }, { ...reply(1), at: 30 }, prompt]);
  const run: View['rows'][number] = { kind: 'run', key: 'r3', seq: 3, parts: [], sends: [], summary: { failed: false, aborted: false } };
  const rows = [...w.view.rows.filter(row => row.kind === 'user' || row.kind === 'text'), run], view = { ...w.view, rows, index: new Map(rows.map((row, at) => [row.key, at])) };
  const layout = { tops: Float64Array.from([0, 40, 140, 180]), heights: Float64Array.from([40, 100, 40, 60]), total: 240 };
  assert.deepEqual(anchorAt(view, layout, 190), { key: 'r3', seq: 3, offset: -10, mark: { kind: 'user', at: 5, sendId: 'send', offset: -50 } });
  assert.equal(findMark(rows, { kind: 'user', at: 1, sendId: 'send', offset: 0 }), 2);
  assert.equal(findMark(rows, { kind: 'text', at: 40, index: 0, offset: 0 }), undefined);
  assert.equal(findMark(rows, { kind: 'text', at: 20, index: 0, offset: 0 }), 'older');
});
