import { rowKey, type RowId } from './extent.ts';
import type { PromptResult } from '../koa-records.ts';

export type ItemId = { kind: 'message'; seq: number; row?: RowId } | { kind: 'job'; byte: number };
export type Anchor = { item: ItemId; offset: number; edge: 'row' | 'divider' };
type Scope = { view: string; sessionId: string | undefined };
const scopeKey = (scope: Scope): string => scope.view;
type Room = { after: number | undefined; epoch: string };
export type Saved = ({ scope: Scope; anchor: Anchor; last: number } | { scope: Scope; last: number }) & { room?: Room; transcript?: string };
type Geometry = { top: number; max: number; viewport: number; width: number; origin: number };
type Candidate = { row?: RowId; index: number; visible: boolean; status: 'read' | 'unread' | 'own' };
type Glide = { from: number; start: number };
type Mode =
  | { kind: 'following'; glide?: Glide }
  | { kind: 'reader'; anchor?: Anchor }
  | { kind: 'landing'; target: { at: 'end' } | { at: 'reader'; anchor: Anchor } | { at: 'anchor'; saved: Saved & { anchor: Anchor } } | { at: 'sent'; glide?: Glide } };
export type State = {
  mode: Mode;
  seen?: { top: number; max: number };
  room?: Room;
  inTurn: boolean;
  turnTop?: number;
  scope: Scope;
  saved: Map<string, Saved>;
  generation: number;
  transcript?: string;
  unread: { candidates: Map<number, Map<string, Candidate>>; lastSeq: number; pendingSend?: Room & { state: 'sent' | 'shown' | 'started' | 'queued' } };
};
export type Observation = { top: number; max: number; anchor?: Anchor; now: number; focused: boolean; visible: boolean; reducedMotion: boolean };
export type ScrollEvent =
  | ({ type: 'input'; direction: 'up' | 'down' } & Observation)
  | ({ type: 'scroll'; layout: boolean } & Observation)
  | { type: 'layout'; cause: 'layout' }
  | { type: 'layout'; cause: 'toggle'; anchor: Anchor }
  | { type: 'submit'; after: number | undefined; epoch: string }
  | { type: 'send-result'; result: PromptResult['disposition'] | 'row' | 'failed' }
  | { type: 'item'; seq: number; kind: 'user' | 'assistant' | 'other'; visible: boolean; appended: boolean; focused: boolean; rows?: { row?: RowId; visible: boolean }[] }
  | ({ type: 'focus' | 'visibility' | 'latest' } & Observation)
  | ({ type: 'resize' } & Observation)
  | { type: 'history' }
  | { type: 'reset'; epoch: string }
  | { type: 'scope'; scope: Scope; anchor?: Anchor }
  | { type: 'load-failed'; generation: number }
  | { type: 'navigate'; anchor: Anchor };
export type Row = { item: ItemId; top: number; bottom: number; windowTop?: number; leading?: number };
export type Lookup = { kind: 'mounted'; row: Row } | { kind: 'unmounted'; row: Row } | { kind: 'unloaded' } | { kind: 'removed'; next?: Row };
export type Measure = Geometry & Observation & {
  end: number;
  dock: number;
  lead: number;
  tail: number;
  lookup: (item: ItemId) => Lookup;
  windowMax?: number;
  settled: boolean;
  layout: 'none' | 'layout' | 'toggle';
  scrolled: boolean;
};
export type Decision = {
  scrollTop?: number;
  room: number;
  latest: { show: boolean; count: number };
  divider?: { seq: number; row?: RowId };
  windowTop: number;
  request?: { type: 'mount'; item: ItemId } | { type: 'load'; item: ItemId; generation: number };
  frame: boolean;
};
export function scrollMemory(state: State): Saved[] {
  const saved = new Map(state.saved), mode = state.mode;
  if (mode.kind === 'reader' && mode.anchor) saved.set(scopeKey(state.scope), { scope: state.scope, anchor: mode.anchor, last: state.unread.lastSeq });
  else if (mode.kind === 'landing' && mode.target.at === 'anchor') saved.set(scopeKey(state.scope), mode.target.saved);
  else if (mode.kind === 'landing' && mode.target.at === 'reader') saved.set(scopeKey(state.scope), { scope: state.scope, anchor: mode.target.anchor, last: state.unread.lastSeq });
  else saved.set(scopeKey(state.scope), { scope: state.scope, last: state.unread.lastSeq });
  const current = saved.get(scopeKey(state.scope));
  if (current) saved.set(scopeKey(state.scope), { ...current, ...(state.room === undefined ? {} : { room: state.room }), ...(state.transcript === undefined ? {} : { transcript: state.transcript }) });
  return [...saved.values()];
}
export function scrollInitial(scope: Scope, memory: Saved[] = []): State {
  return { mode: { kind: 'landing', target: { at: 'end' } }, scope, saved: new Map(memory.map(saved => [scopeKey(saved.scope), saved])), generation: 0, inTurn: false, unread: { candidates: new Map(), lastSeq: -1 } };
}
export function scrollWindow(state: State, position: (item: ItemId, edge: 'row' | 'divider') => number | undefined, top: number, bottom: number): number {
  const mode = state.mode;
  if (mode.kind === 'following') return mode.glide ? top : bottom;
  if (mode.kind === 'landing' && mode.target.at === 'sent') return mode.target.glide ? top : state.room ? position({ kind: 'message', seq: (state.room.after ?? -1) + 1 }, 'row') ?? bottom : bottom;
  const anchor = mode.kind === 'reader' ? mode.anchor : mode.target.at === 'anchor' ? mode.target.saved.anchor : mode.target.at === 'reader' ? mode.target.anchor : undefined;
  const y = anchor && position(anchor.item, anchor.edge);
  return y !== undefined && anchor ? y - anchor.offset : mode.kind === 'landing' ? bottom : top;
}
export function scrollStored(state: State, top: number): State {
  return { ...state, seen: state.seen && { ...state.seen, top } };
}
function unread(state: State, event: ScrollEvent | { type: 'clear' }, original = state.unread.candidates): State['unread'] {
  const before = state.unread;
  let result = before;
  const changed = new Set<number>();
  const candidates = (seq: number) => {
    if (result.candidates === original) result = { ...result, candidates: new Map(original) };
    let rows = result.candidates.get(seq);
    if (!rows || !changed.has(seq)) { rows = new Map(rows); result.candidates.set(seq, rows); changed.add(seq); }
    return rows;
  };
  if (event.type === 'clear') {
    for (const [seq, rows] of before.candidates) if (Array.from(rows.values()).some(candidate => candidate.status === 'unread' && candidate.visible)) {
      for (const [key, candidate] of rows) if (candidate.status === 'unread') candidates(seq).set(key, { ...candidate, status: 'read' });
    }
  } else if (event.type === 'submit') result = { ...before, pendingSend: { after: event.after, epoch: event.epoch, state: 'sent' } };
  else if (event.type === 'send-result') {
    const pending = before.pendingSend;
    if (event.result === 'handled' || event.result === 'failed' || event.result === 'row' || pending?.state === 'shown') result = { ...before, pendingSend: undefined };
    else if (pending && (event.result === 'queued' || event.result === 'started')) result = { ...before, pendingSend: { ...pending, state: event.result } };
  } else if (event.type === 'reset') {
    if (state.transcript !== undefined && state.transcript !== event.epoch) result = { ...before, candidates: new Map(), lastSeq: -1, pendingSend: undefined };
    else {
      for (const [seq, rows] of before.candidates) for (const [key, candidate] of rows) if (candidate.visible) candidates(seq).set(key, { ...candidate, visible: false });
      result = { ...result, pendingSend: undefined };
    }
  } else if (event.type === 'scope') {
    if (state.scope.view === event.scope.view && state.scope.sessionId === event.scope.sessionId) return before;
    result = { candidates: new Map(), lastSeq: -1 };
  } else if (event.type === 'item') {
    const own = event.appended && event.kind === 'user' && before.pendingSend;
    if (event.kind !== 'other') {
      const rows = event.rows?.length ? event.rows : [{ row: undefined, visible: event.visible }];
      const known = before.candidates.get(event.seq);
      const restoring = state.mode.kind === 'landing' && state.mode.target.at === 'anchor' ? state.mode.target.saved : undefined;
      const baseline = !event.appended && !known && !restoring;
      const keys = new Set(rows.map(({ row }) => row ? rowKey(row) : ''));
      for (const [key, candidate] of known ?? []) if (!keys.has(key) && (candidate.visible || candidate.status === 'unread')) candidates(event.seq).set(key, { ...candidate, visible: false, status: candidate.status === 'unread' ? 'read' : candidate.status });
      rows.forEach(({ row, visible }, index) => {
        const key = row ? rowKey(row) : '', prior = known?.get(key);
        const arrived = event.rows?.length ? event.kind === 'user' ? !known?.size : !Array.from(known?.values() ?? []).some(candidate => candidate.row) : !prior?.visible;
        const isUnread = (prior ? prior.status === 'unread' : Array.from(known?.values() ?? []).some(candidate => candidate.status === 'unread')) && visible || (!!event.rows?.length || event.visible) && arrived && !baseline && !(event.focused && visible && (state.mode.kind === 'following' || state.inTurn)) && (!restoring || event.seq > restoring.last);
        const status = own || prior?.status === 'own' ? 'own' : isUnread ? 'unread' : 'read';
        if (prior?.visible !== visible || prior?.status !== status || prior?.index !== index) candidates(event.seq).set(key, { row, index, visible, status });
      });
    }
    result = { ...result, lastSeq: Math.max(before.lastSeq, event.seq), pendingSend: own ? before.pendingSend?.state === 'sent' ? { ...before.pendingSend, state: 'shown' } : undefined : before.pendingSend };
  }
  return result;
}
export function reduce(previous: State, events: readonly ScrollEvent[]): { state: State; scrolled: boolean } {
  let state = { ...previous }, scrolled = false;
  const follow = () => { state.mode = { kind: 'following' }; state.unread = unread(state, { type: 'clear' }, previous.unread.candidates); };
  for (const event of events) {
    const pending = state.unread.pendingSend;
    const nextUnread = unread(state, event, previous.unread.candidates);
    if (event.type !== 'scope') state.unread = nextUnread;
    switch (event.type) {
      case 'scope': {
        if (state.scope.view === event.scope.view && state.scope.sessionId === event.scope.sessionId) break;
        state.saved = new Map(scrollMemory(state).map(saved => [scopeKey(saved.scope), saved]));
        const target = state.saved.get(scopeKey(event.scope));
        state.transcript = state.scope.view === '' ? state.transcript : target && target.scope.sessionId === event.scope.sessionId ? target.transcript : undefined;
        state.scope = event.scope; state.seen = undefined; state.generation++; state.unread = nextUnread;
        state.room = target && target.scope.sessionId === event.scope.sessionId && target.room?.epoch === state.transcript ? target.room : undefined;
        state.inTurn = false; state.turnTop = undefined;
        state.mode = { kind: 'landing', target: target && 'anchor' in target && target.scope.sessionId === event.scope.sessionId ? { at: 'anchor', saved: target } : { at: 'end' } };
        break;
      }
      case 'reset': case 'resize': {
        if (event.type === 'resize' && (event.top < -1 || event.top > event.max + 1)) break;
        if (event.type === 'reset' && state.room && state.room.epoch !== event.epoch) { state.room = undefined; state.turnTop = undefined; state.inTurn = false; }
        if (event.type === 'reset' && state.transcript !== undefined && state.transcript !== event.epoch) {
          state.saved = new Map([...state.saved].filter(([, saved]) => saved.scope.view !== state.scope.view || saved.scope.sessionId !== state.scope.sessionId));
          if (state.mode.kind === 'landing' && state.mode.target.at === 'anchor') state.mode = { kind: 'landing', target: { at: 'reader', anchor: state.mode.target.saved.anchor } };
        }
        const mode = state.mode;
        state.mode = mode.kind === 'reader' && mode.anchor ? { kind: 'landing', target: { at: 'reader', anchor: mode.anchor } } : mode.kind === 'landing' ? mode : { kind: 'landing', target: { at: 'end' } };
        if (event.type === 'reset') { state.transcript = event.epoch; state.seen = undefined; state.generation++; }
        break;
      }
      case 'submit': state.unread = unread(state, { type: 'clear' }, previous.unread.candidates); break;
      case 'send-result':
        if (pending && (event.result === 'started' || event.result === 'row')) { state.room = { after: pending.after, epoch: pending.epoch }; state.inTurn = true; state.mode = { kind: 'landing', target: { at: 'sent' } }; state.unread = unread(state, { type: 'clear' }, previous.unread.candidates); }
        break;
      case 'item':
        if (state.mode.kind === 'following' && Array.from(nextUnread.candidates.get(event.seq)?.values() ?? []).some(candidate => candidate.visible && candidate.status === 'unread')) state.mode = { kind: 'reader' };
        break;
      case 'input': {
        if (event.top < -1 || event.top > event.max + 1) break;
        const mode = state.mode;
        if (mode.kind === 'landing' && mode.target.at === 'sent' || event.direction === 'up' && event.max > 1 && (mode.kind === 'following' || mode.kind === 'landing')) state.mode = { kind: 'reader', anchor: event.anchor };
        else if (mode.kind === 'reader' && event.direction === 'down' && event.max - event.top <= 2) follow();
        else if (mode.kind === 'landing') state.mode = { kind: 'following' };
        if (mode.kind !== 'reader') state.seen = { top: event.top, max: event.max };
        break;
      }
      case 'scroll': {
        const seen = state.seen;
        if (!seen || event.top < -1 || event.top > event.max + 1 || event.top === seen.top || seen.top > event.top && seen.max > event.max && Math.abs(event.max - event.top) < 1) break;
        state.inTurn = state.turnTop !== undefined && event.top >= state.turnTop - 1;
        const mode = state.mode;
        if ((mode.kind === 'following' || mode.kind === 'landing' && mode.target.at === 'sent') && event.top < Math.min(seen.top, seen.max)) state.mode = { kind: 'reader', anchor: event.anchor };
        else if (mode.kind === 'reader' && event.top > seen.top && event.max - event.top <= 2) follow();
        else if (mode.kind === 'reader' && !event.layout) state.mode = { kind: 'reader', anchor: event.anchor };
        else if (mode.kind === 'reader' && mode.anchor) state.mode = { ...mode, anchor: { ...mode.anchor, offset: mode.anchor.offset + seen.top - event.top } };
        scrolled ||= state.mode.kind === 'reader';
        state.seen = { top: event.top, max: event.max };
        break;
      }
      case 'latest':
        follow();
        state.mode = { kind: 'following', ...(event.reducedMotion ? {} : { glide: { from: event.top, start: event.now } }) };
        break;
      case 'visibility': break;
      case 'navigate': state.mode = { kind: 'landing', target: { at: 'reader', anchor: event.anchor } }; break;
      case 'layout':
        if (event.cause === 'toggle') state.mode = { kind: 'reader', anchor: event.anchor };
        break;
      case 'load-failed': if (state.generation === event.generation && state.mode.kind === 'landing') state.mode = { kind: 'landing', target: { at: 'end' } }; break;
      case 'history': case 'focus': break;
    }
  }
  return { state, scrolled };
}
export function place(previous: State, m: Measure): { state: State; decision: Decision } {
  let state = { ...previous }, mode = state.mode;
  const next = state.room && m.lookup({ kind: 'message', seq: (state.room.after ?? -1) + 1 });
  const roomTop = !next || next.kind === 'unloaded' ? undefined : next.kind === 'removed' ? next.next?.top ?? m.tail : next.row.top;
  const room = roomTop === undefined ? 0 : Math.max(0, roomTop - m.lead - m.end);
  const end = Math.max(0, m.end), max = Math.max(0, m.end + room);
  let frame = false;
  const glide = (target: number, motion: Glide): number => {
    const p = m.reducedMotion || !m.visible || Math.abs(target - motion.from) > 2 * m.viewport ? 1 : Math.min(1, Math.max(0, (m.now - motion.start) / 150));
    frame = p < 1;
    return motion.from + (target - motion.from) * (1 - (1 - p) ** 3);
  };
  const focused = m.focused && m.visible, elastic = m.top < -1 || m.top > m.max + 1;
  const clamp = !!state.seen && state.seen.top > m.top && state.seen.max > m.max && Math.abs(m.max - m.top) < 1;
  let scrollTop: number | undefined, request: Decision['request'];
  if (!elastic) {
    if (mode.kind === 'reader' && !mode.anchor) mode = { ...mode, anchor: m.anchor };
    if (mode.kind === 'reader' && mode.anchor && state.seen && !clamp) mode = { ...mode, anchor: { ...mode.anchor, offset: mode.anchor.offset + state.seen.top - m.top } };
    if (mode.kind === 'following' && !focused && max - m.top > 1) mode = { kind: 'reader', anchor: m.anchor };
    if (mode.kind === 'following' && focused) {
      scrollTop = mode.glide ? glide(max, mode.glide) : max;
      if (!frame) mode = { kind: 'following' };
    }
    else if (mode.kind === 'landing' && mode.target.at === 'sent' && roomTop !== undefined) {
      const motion = mode.target.glide ?? { from: m.top, start: m.now };
      mode = { ...mode, target: { ...mode.target, glide: motion } };
      scrollTop = glide(Math.max(0, roomTop - m.lead), motion);
      if (!frame && m.settled && next?.kind === 'mounted') mode = { kind: 'reader', anchor: { item: next.row.item, offset: next.row.top - scrollTop, edge: 'row' } };
    }
    else if (mode.kind === 'landing' || mode.kind === 'reader' && m.layout !== 'none') {
      const anchor = mode.kind === 'reader' ? mode.anchor : mode.target.at === 'anchor' ? mode.target.saved.anchor : mode.target.at === 'reader' ? mode.target.anchor : undefined;
      if (anchor) {
        const found = m.lookup(anchor.item);
        if (found.kind === 'mounted' || found.kind === 'unmounted') {
          const target = Math.max(0, Math.min(max, (anchor.edge === 'divider' ? found.row.leading ?? found.row.top : found.row.top) - anchor.offset));
          if (mode.kind === 'landing' || m.layout === 'toggle' || Math.abs(target - m.top) >= 1) scrollTop = target;
          if (found.kind === 'unmounted') request = { type: 'mount', item: anchor.item };
          else if (mode.kind === 'landing' && m.settled) mode = { kind: 'reader', anchor };
          if (mode.kind === 'reader' && m.layout === 'toggle' && target >= max) mode = { kind: 'following' };
        } else if (found.kind === 'unloaded') request = { type: 'load', item: anchor.item, generation: state.generation };
        else if (mode.kind === 'landing') { scrollTop = max; if (m.settled) mode = { kind: 'following' }; }
        else if (found.next) mode = { kind: 'reader', anchor: { item: found.next.item, offset: found.next.top - m.top, edge: 'row' } };
        else scrollTop = max;
      } else if (mode.kind === 'landing') { scrollTop = max; if (m.settled) mode = { kind: 'following' }; }
    }
  }
  state.mode = mode;
  if (mode.kind === 'following' && focused) state.unread = unread(state, { type: 'clear' });
  const top = scrollTop ?? (elastic ? state.seen?.top ?? Math.max(0, Math.min(max, m.top)) : m.top);
  state.turnTop = roomTop === undefined ? undefined : roomTop - m.lead;
  state.inTurn = roomTop !== undefined && (mode.kind === 'landing' && mode.target.at === 'sent' || top + m.lead >= roomTop - 1);
  if (!elastic) state.seen = { top, max };
  if (m.scrolled && focused) {
    for (const [seq, rows] of state.unread.candidates) for (const candidate of rows.values()) {
      if (!candidate.visible || candidate.status !== 'unread') continue;
      const found = m.lookup({ kind: 'message', seq, row: candidate.row });
      if (found.kind === 'mounted' && found.row.top >= top && found.row.bottom <= top + m.dock) {
        const candidates = new Map(state.unread.candidates), next = new Map(rows);
        for (const [key, item] of rows) if (item.status === 'unread') next.set(key, { ...item, status: 'read' });
        candidates.set(seq, next); state.unread = { ...state.unread, candidates };
      }
    }
  }
  const counted = new Set<number>();
  let divider: Decision['divider'], dividerIndex = Infinity;
  for (const [seq, rows] of state.unread.candidates) for (const candidate of rows.values()) {
    if (candidate.status !== 'unread' || !candidate.visible) continue;
    if (!divider || seq < divider.seq || seq === divider.seq && candidate.index < dividerIndex) { divider = { seq, row: candidate.row }; dividerIndex = candidate.index; }
    const found = m.lookup({ kind: 'message', seq, row: candidate.row });
    if ((found.kind === 'mounted' || found.kind === 'unmounted') && found.row.top >= top + m.dock) counted.add(seq);
  }
  const windowTop = scrollWindow(state, (item, edge) => {
    const found = m.lookup(item);
    if (mode.kind === 'landing' && mode.target.at === 'sent' && item.kind === 'message' && state.room && item.seq === (state.room.after ?? -1) + 1 && found.kind === 'removed') return (found.next?.top ?? m.tail) - m.origin;
    return found.kind === 'mounted' || found.kind === 'unmounted' ? (edge === 'divider' ? found.row.leading ?? found.row.windowTop ?? found.row.top : found.row.windowTop ?? found.row.top) - m.origin : undefined;
  }, top - m.origin, m.windowMax ?? Math.max(0, m.max - m.origin));
  return { state, decision: { scrollTop, room, latest: { show: mode.kind === 'reader' && (counted.size > 0 || end - top > 2), count: counted.size }, divider, windowTop, request, frame } };
}
