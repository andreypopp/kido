import { rowAt, type Layout } from './layout.ts';
import { decoration } from '../../row-wire.ts';
import { sourceSeq, type Row, type RowKey, type View } from './view.ts';
import type { RootSelection } from '../../records.ts';

// Another koa gives other row numbers and keys, so a mark names the user or text row that is at the anchor or nearest to it.
// The posts of one answer have one time: `after` counts the rows like this one below it, because the newest rows are always loaded.
type Mark = { kind: 'user' | 'text'; at: number; index?: number; sendId?: string; after?: number; offset: number };
export type Anchor = { key: RowKey; seq?: number; offset: number; holdEnd?: true; mark?: Mark; moved?: true };
export type Scope = { view: string; sessionId: string | undefined } & ({ type: 'root'; selection: RootSelection } | { type: 'view' });
export type Room = { sendId: string; after: number };
type Pending = { scope: Scope; room: Room; previous: Mode };
export type Alignment = 'anchor' | 'lead' | 'end';
type Target = { at: 'top' } | { at: 'end' } | { at: 'row'; anchor: Anchor; align: Alignment } | { at: 'sent' } | { at: 'unread'; otherwise: Target };
type Mode = { kind: 'following' } | { kind: 'reader'; anchor?: Anchor } | { kind: 'landing'; target: Target };
type Saved = { scope: Scope; anchor?: Anchor; room?: Room; epoch?: string };
// `again`: the page left because koa moved, so the next document shows first the row that its user saw.
export type ScrollMemory = { positions: Saved[]; again?: true };
export type Scroll = { mode: Mode; seen?: { top: number; max: number }; scope: Scope; room?: Room; saved: ReadonlyMap<string, Saved>; generation: number;
  epoch?: string; pending?: ReadonlyMap<string, Pending>; again?: true };
export type ScrollInput =
  | { type: 'input'; direction: 'up' | 'down' }
  | { type: 'latest' }
  | { type: 'land-end' }
  | { type: 'sent'; room: Room }
  | { type: 'cancel-sent'; sendId: string }
  | { type: 'toggle'; anchor: Anchor }
  | { type: 'navigate'; anchor: Anchor; align: Alignment }
  | { type: 'scope'; scope: Scope }
  | { type: 'restore'; saved: Saved }
  | { type: 'reset'; epoch: string }
  | { type: 'arrival' }
  | { type: 'resize' }
  | { type: 'load-failed'; generation: number };
type Frame = { top: number; max: number; anchor?: Anchor; policy?: 'hold-reader' };
export type Geometry = {
  top: number; viewport: number; lead: number; bottomInset: number; origin: number; end: number; hold: number; extent?: number; priorRoom?: number;
  view: View; prior?: View; layout: Layout; focused: boolean; settled: boolean; older: boolean; unread?: Anchor;
  sent?: { at: number; exact: boolean }; reply?: { at: number; offset: number }; unloaded(seq: number): boolean;
};
type Placement = { scroll: Scroll; top: number; write: boolean; max: number; room: number; load?: number };

export const scopeKey = (scope: Scope): string => JSON.stringify([scope.view, scope.sessionId,
  scope.type === 'view' ? 'agent' : scope.selection.type === 'all' ? 'all' : scope.selection.topic]);
export const parseAnchor = (value: unknown): Anchor | undefined => {
  if (typeof value !== 'object' || value === null || !('key' in value) || !('offset' in value)) return;
  const { key, offset } = value, seq = 'seq' in value ? value.seq : undefined;
  if (typeof key !== 'string' || typeof offset !== 'number' || !Number.isFinite(offset)) return;
  const mark = 'mark' in value ? parseMark(value.mark) : undefined, rest = { offset, ...(mark ? { mark } : {}) };
  if (seq === undefined) return { key, ...rest };
  if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) return { key, seq, ...rest };
};
function parseMark(value: unknown): Mark | undefined {
  if (typeof value !== 'object' || value === null || !('kind' in value) || !('at' in value) || !('offset' in value)) return;
  const { kind, at, offset } = value, index = 'index' in value ? value.index : undefined, sendId = 'sendId' in value ? value.sendId : undefined;
  const after = 'after' in value ? value.after : undefined;
  if (kind !== 'user' && kind !== 'text' || typeof at !== 'number' || typeof offset !== 'number' || !Number.isFinite(offset)) return;
  return { kind, at, offset, ...(typeof index === 'number' ? { index } : {}), ...(typeof sendId === 'string' ? { sendId } : {}),
    ...(typeof after === 'number' && Number.isSafeInteger(after) && after > 0 ? { after } : {}) };
}
const fromOther = (anchor: Anchor): Anchor => anchor.mark ? { ...anchor, moved: true } : anchor;
const otherTarget = (target: Target): Target => target.at === 'row' ? { ...target, anchor: fromOther(target.anchor) }
  : target.at === 'unread' ? { ...target, otherwise: otherTarget(target.otherwise) } : target;

const marks = (row: Row, mark: Mark) => row.kind === mark.kind && (row.kind === 'text' ? row.at === mark.at && row.index === mark.index
  : row.kind === 'user' && (mark.sendId ? row.sendId === mark.sendId : row.at === mark.at));
export function anchorOn(view: View, layout: Layout, at: number, offset: number, seq = sourceSeq(view.rows[at])): Anchor {
  const anchor: Anchor = { key: view.rows[at].key, seq, offset };
  if (view.rows[at].kind === 'title') return anchor;
  for (let distance = 0; distance < view.rows.length; distance++) for (const near of distance ? [at - distance, at + distance] : [at]) {
    const row = view.rows[near];
    if (row?.kind !== 'user' && row?.kind !== 'text') continue;
    const mark: Mark = { kind: row.kind, at: row.at, offset: offset + layout.tops[near] - layout.tops[at],
      ...(row.kind === 'text' ? { index: row.index } : row.sendId ? { sendId: row.sendId } : {}) };
    let after = 0;
    for (let below = near + 1; below < view.rows.length; below++) {
      const next = view.rows[below];
      if (next.kind === 'text' && next.at > row.at) break;
      if (marks(next, mark)) after++;
    }
    return { ...anchor, mark: after ? { ...mark, after } : mark };
  }
  return anchor;
}

// The place of a mark in the rows of another koa. A queued prompt has the time of its sending, so only the times of text rows rise.
export function findMark(rows: readonly Row[], mark: Mark): number | 'older' | undefined {
  const like = rows.flatMap((row, at) => marks(row, mark) ? [at] : []), found = like.at(-1 - (mark.after ?? 0));
  if (found !== undefined) return found;
  const first = rows.find(row => row.kind === 'text');
  return !first || mark.at <= first.at ? 'older' : undefined;
}
function nearestMark(rows: readonly Row[], mark: Mark): number | undefined {
  let nearest: number | undefined, distance = Infinity;
  for (const [at, row] of rows.entries()) if (row.kind === mark.kind && (row.kind === 'user' || row.kind === 'text') && Math.abs(row.at - mark.at) < distance) {
    nearest = at; distance = Math.abs(row.at - mark.at);
  }
  return nearest;
}
const anchorOf = (mode: Mode): Anchor | undefined => {
  if (mode.kind === 'reader') return mode.anchor;
  if (mode.kind !== 'landing') return;
  const target = mode.target.at === 'unread' ? mode.target.otherwise : mode.target;
  return target.at === 'row' ? target.anchor : undefined;
};

export const inbox = (scope: Scope) => scope.type === 'root' && scope.selection.type === 'all';

export function scrollInitial(scope: Scope, memory?: ScrollMemory): Scroll {
  return { mode: { kind: 'landing', target: { at: inbox(scope) ? 'top' : 'end' } }, scope,
    saved: new Map((memory?.positions ?? []).map(saved => [scopeKey(saved.scope), saved])), generation: 0, ...(memory?.again && { again: true }) };
}

export function remember(scroll: Scroll): ScrollMemory['positions'] {
  const saved = new Map(scroll.saved), anchor = anchorOf(scroll.pending?.get(scopeKey(scroll.scope))?.previous ?? scroll.mode);
  if (scroll.scope.view) saved.set(scopeKey(scroll.scope), { scope: scroll.scope, ...(anchor ? { anchor } : {}),
    ...(scroll.room ? { room: scroll.room } : {}), ...(scroll.epoch === undefined ? {} : { epoch: scroll.epoch }) });
  return [...saved.values()];
}

export function anchorAt(view: View, layout: Layout, y: number): Anchor | undefined {
  for (let at = Math.max(0, rowAt(layout, y)); at < view.rows.length; at++) {
    const row = view.rows[at];
    const seq = sourceSeq(row);
    if ((row.kind !== 'title' && seq === undefined) || row.kind === 'unread' || layout.tops[at] + layout.heights[at] <= y) continue;
    return anchorOn(view, layout, at, layout.tops[at] - y);
  }
}

export function reduce(previous: Scroll, inputs: readonly ScrollInput[], frame: Frame): { scroll: Scroll; follow: boolean; moved: boolean } {
  let scroll = previous, follow = false, moved = false;
  const elastic = frame.top < -1 || frame.top > frame.max + 1, holdReader = frame.policy === 'hold-reader';
  for (const input of inputs) {
    const mode = scroll.mode;
    switch (input.type) {
      case 'input':
        if (elastic) break;
        if (inbox(scroll.scope)) { if (mode.kind === 'landing') scroll = { ...scroll, mode: { kind: 'reader', anchor: frame.anchor } }; break; }
        if (mode.kind === 'landing' && mode.target.at === 'sent' || input.direction === 'up' && frame.max > 1
          && mode.kind !== 'reader') scroll = { ...scroll, mode: { kind: 'reader', anchor: frame.anchor } };
        else if (!holdReader && mode.kind === 'reader' && input.direction === 'down' && frame.max - frame.top <= 2) {
          scroll = { ...scroll, mode: { kind: 'following' } };
          follow = true;
        }
        else if (mode.kind === 'landing') scroll = { ...scroll, mode: { kind: 'following' } };
        break;
      case 'latest': if (inbox(scroll.scope)) break; scroll = { ...scroll, room: undefined, mode: { kind: 'following' } }; follow = true; break;
      case 'land-end': scroll = { ...scroll, room: undefined, mode: { kind: 'landing', target: { at: inbox(scroll.scope) ? 'top' : 'end' } } }; break;
      case 'sent': {
        const key = scopeKey(scroll.scope), previous = scroll.pending?.get(key)?.previous ?? mode;
        const pending = new Map([...(scroll.pending ?? [])].filter(([, send]) => send.room.sendId !== input.room.sendId));
        scroll = { ...scroll, pending: pending.set(key, { scope: scroll.scope, room: input.room, previous }),
          mode: { kind: 'landing', target: { at: 'sent' } } };
        break;
      }
      case 'cancel-sent': {
        const landing = [...(scroll.pending ?? [])].find(([, pending]) => pending.room.sendId === input.sendId);
        if (landing) {
          const [key, { previous }] = landing, pending = new Map(scroll.pending);
          pending.delete(key);
          const current = key === scopeKey(scroll.scope) && mode.kind === 'landing' && mode.target.at === 'sent';
          scroll = { ...scroll, pending, ...(current ? { mode: previous } : {}) };
        } else if (scroll.room?.sendId === input.sendId) scroll = { ...scroll, room: undefined };
        break;
      }
      case 'toggle': scroll = { ...scroll, mode: { kind: 'reader', anchor: input.anchor } }; break;
      case 'navigate': scroll = { ...scroll, mode: { kind: 'landing', target: { at: 'row', anchor: input.anchor, align: input.align } } }; break;
      case 'arrival': if (mode.kind === 'following') scroll = { ...scroll, mode: { kind: 'reader' } }; break;
      case 'resize': if (mode.kind === 'following') scroll = { ...scroll, mode: { kind: 'landing', target: { at: 'end' } } }; break;
      case 'restore': {
        const target: Target | undefined = !inbox(input.saved.scope) && input.saved.anchor && scopeKey(input.saved.scope) === scopeKey(scroll.scope)
          && mode.kind === 'landing'
          ? { at: 'row', anchor: fromOther(input.saved.anchor), align: 'anchor' } : undefined;
        scroll = { ...scroll, saved: new Map(scroll.saved).set(scopeKey(input.saved.scope), input.saved), ...(target ? { mode: { kind: 'landing',
          target: scroll.scope.type === 'root' ? { at: 'unread', otherwise: target } : target } } : {}) };
        break;
      }
      case 'load-failed':
        if (scroll.generation === input.generation && mode.kind === 'landing' && mode.target.at !== 'sent')
          scroll = { ...scroll, mode: { kind: 'landing', target: { at: 'end' } } };
        break;
      case 'scope': {
        const same = scroll.scope.view === input.scope.view && scroll.scope.sessionId === input.scope.sessionId;
        if (same && scopeKey(scroll.scope) === scopeKey(input.scope)) break;
        const saved = new Map(remember(scroll).map(entry => [scopeKey(entry.scope), entry])), target = saved.get(scopeKey(input.scope));
        const mine = target && target.scope.sessionId === input.scope.sessionId ? target : undefined;
        const epoch = same || !scroll.scope.view ? scroll.epoch ?? mine?.epoch : mine?.epoch;
        const otherwise: Target = mine?.anchor ? { at: 'row', anchor: mine.anchor, align: 'anchor' } : { at: 'end' };
        scroll = {
          scope: input.scope, saved, pending: scroll.pending, generation: scroll.generation + 1, epoch,
          room: mine?.epoch === epoch ? mine?.room : undefined,
          mode: { kind: 'landing', target: scroll.again && !scroll.scope.view && otherwise.at === 'row' ? otherwise
            : inbox(input.scope) ? { at: 'top' } : scroll.pending?.has(scopeKey(input.scope)) ? { at: 'sent' }
            : input.scope.type === 'root' ? { at: 'unread', otherwise } : otherwise },
        };
        break;
      }
      case 'reset': {
        const replaced = scroll.epoch !== undefined && scroll.epoch !== input.epoch;
        let next: Scroll = { ...scroll, epoch: input.epoch, seen: undefined, generation: scroll.generation + 1 };
        if (replaced) next = { ...next, room: undefined,
          pending: new Map([...(scroll.pending ?? [])]
            .filter(([, send]) => send.scope.view !== scroll.scope.view || send.scope.sessionId !== scroll.scope.sessionId)),
          saved: new Map([...scroll.saved].filter(([, saved]) => saved.scope.view !== scroll.scope.view || saved.scope.sessionId !== scroll.scope.sessionId)) };
        const anchor = anchorOf(replaced ? scroll.pending?.get(scopeKey(scroll.scope))?.previous ?? mode : mode);
        const landing = mode.kind === 'landing' && !(replaced && mode.target.at === 'sent') ? mode : undefined;
        next.mode = landing ? replaced ? { kind: 'landing', target: otherTarget(landing.target) } : landing : { kind: 'landing',
          target: anchor ? { at: 'row', anchor: replaced ? fromOther(anchor) : anchor, align: 'anchor' } : { at: inbox(scroll.scope) ? 'top' : 'end' } };
        scroll = next;
        break;
      }
    }
  }
  const seen = scroll.seen;
  if (seen && !elastic && frame.top !== seen.top && !(seen.top > frame.top && seen.max > frame.max && Math.abs(frame.max - frame.top) < 1)) {
    const mode = scroll.mode;
    if (!follow && mode.kind === 'following' && frame.top < Math.min(seen.top,
      seen.max)) scroll = { ...scroll, mode: { kind: 'reader', anchor: frame.anchor } };
    else if (!holdReader && !inbox(scroll.scope) && mode.kind === 'reader' && frame.top > seen.top && frame.max - frame.top <= 2) {
      scroll = { ...scroll, mode: { kind: 'following' } }; follow = true;
    }
    else if (mode.kind === 'reader') scroll = { ...scroll, mode: { kind: 'reader', anchor: inbox(scroll.scope) && frame.top <= 0 ? undefined : frame.anchor } };
    moved = scroll.mode.kind === 'reader';
    scroll = { ...scroll, seen: { top: frame.top, max: frame.max } };
  }
  if (holdReader && scroll.mode.kind === 'reader') scroll = { ...scroll, mode: { kind: 'reader', anchor: frame.anchor } };
  return { scroll, follow, moved };
}

function locateAnchor(g: Geometry, anchor: Anchor, exact: boolean): number | 'unloaded' | undefined {
  const at = g.view.index.get(anchor.key);
  if (at !== undefined) return at;
  if (anchor.seq !== undefined && g.unloaded(anchor.seq)) return 'unloaded';
  if (!exact && g.prior && g.prior !== g.view) {
    const at = g.prior.index.get(anchor.key);
    if (at !== undefined) for (const row of g.prior.rows.slice(at + 1)) {
      if (row.kind !== 'title' && (sourceSeq(row) === undefined || decoration(row))) continue;
      const successor = g.view.index.get(row.key);
      if (successor !== undefined) return successor;
    }
  }
  if (anchor.seq === undefined) return;
  let found = -1, seq = Infinity;
  for (const [at, row] of g.view.rows.entries()) {
    const source = sourceSeq(row);
    if (decoration(row) || source === undefined || source < anchor.seq || source >= seq) continue;
    found = at; seq = source;
    if (seq === anchor.seq) break;
  }
  if (exact && seq !== anchor.seq) return undefined;
  return found < 0 ? undefined : found;
}

export function place(scroll: Scroll, g: Geometry): Placement {
  const rowTop = (at: number) => g.origin + g.layout.tops[at];
  const key = scopeKey(scroll.scope), waiting = scroll.mode.kind === 'landing' && scroll.mode.target.at === 'sent';
  const destination = waiting ? scroll.pending?.get(key)?.room : undefined, sent = g.sent;
  const sentTop = sent && rowTop(sent.at) - g.lead;
  const heldAnchor = anchorOf(scroll.mode), heldAt = heldAnchor?.holdEnd ? g.view.index.get(heldAnchor.key) : undefined;
  const archiveRoom = heldAnchor && heldAt !== undefined ? Math.max(0, rowTop(heldAt) - heldAnchor.offset - g.end) : 0;
  const visibleRoom = inbox(scroll.scope) && g.top > Math.max(0, g.end) ? g.priorRoom ?? 0 : 0;
  const room = sentTop !== undefined ? Math.max(0, sentTop - g.end) : waiting ? g.priorRoom ?? 0
    : Math.max(archiveRoom, visibleRoom);
  const max = Math.max(0, g.end + room);
  const elastic = g.top < -1 || g.top > (g.extent ?? max) + 1;
  let mode = scroll.mode, top: number | undefined, load: number | undefined;
  const awaiting = mode.kind === 'landing' && mode.target.at === 'unread' ? mode.target : undefined;
  if (awaiting) mode = { kind: 'landing', target: g.unread ? { at: 'row', anchor: g.unread, align: 'lead' } : awaiting.otherwise };
  if (!elastic) {
    if (mode.kind === 'reader' && !mode.anchor && (!inbox(scroll.scope) || g.top > 0))
      mode = { kind: 'reader', anchor: anchorAt(g.view, g.layout, g.top - g.origin) };
    if (mode.kind === 'following' && !g.focused && max - g.hold - g.top > 1) mode = { kind: 'reader', anchor: anchorAt(g.view, g.layout, g.top
      - g.origin) };
    if (mode.kind === 'following') top = Math.max(0, max - g.hold);
    else if (mode.kind === 'landing' && mode.target.at === 'sent') {
      if (sent && sentTop !== undefined && destination) {
        const row = g.view.rows[sent.at], y = rowTop(sent.at);
        top = Math.max(0, sentTop);
        if (sent.exact) mode = { kind: 'reader', anchor: { key: row.key, seq: sourceSeq(row) ?? destination.after, offset: y - top } };
      }
    } else if (mode.kind === 'landing' && mode.target.at === 'top') { top = 0; if (g.settled) mode = { kind: 'reader' }; }
    else if (mode.kind === 'landing' && mode.target.at === 'end') { top = max; if (g.settled) mode = { kind: 'following' }; }
    else if (mode.kind === 'reader' && g.reply) {
      top = Math.max(0, Math.min(max, rowTop(g.reply.at) - g.reply.offset));
      mode = { kind: 'reader', anchor: anchorAt(g.view, g.layout, top - g.origin) };
    } else {
      const target = mode.kind === 'landing' && mode.target.at === 'row' ? mode.target : undefined, given = target?.anchor ?? anchorOf(mode);
      const mark = given?.moved ? given.mark : undefined, marked = mark && findMark(g.view.rows, mark);
      const place = marked === 'older' && g.older ? marked : typeof marked === 'number' ? marked : mark && nearestMark(g.view.rows, mark);
      const anchor = given && mark && typeof place === 'number' ? { ...given, offset: mark.offset } : given;
      const at = place === 'older' ? 'unloaded' : place ?? (anchor && (target?.align === 'lead' && anchor.seq !== undefined && g.unloaded(anchor.seq)
        ? 'unloaded' : locateAnchor(g, anchor, !!target)));
      if (anchor && typeof at === 'number') {
        const align = target?.align ?? 'anchor';
        const offset = align === 'lead' ? g.lead : align === 'end' ? g.viewport - g.bottomInset - g.layout.heights[at] : anchor.offset;
        const position = Math.max(0, Math.min(max, rowTop(at) - offset));
        const key = g.view.rows[at].key, seq = sourceSeq(g.view.rows[at]) ?? anchor.seq;
        if (target || key === anchor.key && Math.abs(position - g.top) > .01) top = position;
        if (target && g.settled) {
          let held = at;
          while (held < g.view.rows.length - 1 && decoration(g.view.rows[held])) held++;
          const row = g.view.rows[held];
          mode = { kind: 'reader', anchor: anchor.holdEnd ? anchor : anchorOn(g.view, g.layout, held, rowTop(held) - position, sourceSeq(row) ?? seq) };
        }
        else if (!target && key !== anchor.key) { top = undefined; mode = { kind: 'reader', anchor: { key, seq, offset: rowTop(at) - g.top } }; }
        else if (!target && seq !== anchor.seq) mode = { kind: 'reader', anchor: { ...anchor, seq } };
      } else if (at === 'unloaded') load = anchor?.seq;
      else if (mode.kind === 'landing') {
        top = inbox(scroll.scope) ? 0 : max;
        if (g.settled) mode = inbox(scroll.scope) ? { kind: 'reader' } : { kind: 'following' };
      } else if (anchor) top = inbox(scroll.scope) ? 0 : max;
    }
  }
  const landed = waiting && mode.kind === 'reader', pending = landed ? new Map(scroll.pending) : undefined;
  pending?.delete(key);
  const next: Scroll = { ...scroll, ...(landed ? { room: destination, pending } : {}),
    mode: awaiting && mode.kind === 'landing' ? { kind: 'landing', target: awaiting } : mode,
    ...(elastic ? {} : { seen: { top: top ?? g.top, max } }) };
  return { scroll: next, top: top ?? g.top, write: top !== undefined && Math.abs(top - g.top) > .01, max, room, ...(load === undefined ? {} : { load }) };
}

export const following = (scroll: Scroll) => scroll.mode.kind === 'following' || scroll.mode.kind === 'landing' && (scroll.mode.target.at === 'end'
  || scroll.mode.target.at === 'unread' && scroll.mode.target.otherwise.at === 'end');
