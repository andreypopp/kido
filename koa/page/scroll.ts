import { sameRow, type RowId } from './extent.ts';
import type { RootSelection, TopicId } from '../records.ts';
import type { PromptResult } from '../koa-records.ts';

export type ItemId = { kind: 'message'; seq: number; row?: RowId } | { kind: 'job'; byte: number };
export type Anchor = { item: ItemId; offset: number; edge: 'row' };
export type Scope = { view: string; sessionId: string | undefined } & ({ type: 'root'; selection: RootSelection } | { type: 'view' });
const scopeKey = (scope: Scope): string => scope.view + ':' + (scope.type === 'view' ? 'agent' : scope.selection.type === 'all' ? 'all' : 'topic:' + scope.selection.topic);
const destination = (scope: Scope, topic: string | undefined) => scope.type === 'view' || scope.selection.type === 'all' || scope.selection.topic === topic;
type Room = { after: number | undefined; epoch: string };
type Saved = { scope: Scope; anchor?: Anchor; room?: Room; transcript?: string };
export type ScrollMemory = { positions: Saved[]; ledger?: { view: string; sessionId?: string; epoch: string; lastSeq: number; candidates: [number, Omit<Candidate, 'rows'>][] } };
type Geometry = { top: number; max: number; viewport: number; width: number; origin: number };
type Candidate = { kind: 'user' | 'assistant'; topic?: TopicId; status: 'read' | 'unread' | 'own'; rows: { row?: RowId; visible: boolean }[] };
type PendingSend = Room & { id: number; topic: string; origin: 'composer' | 'reply'; state: 'sent' | 'shown' | 'started' | 'queued' };
type Restore = { at: 'end' } | { at: 'reader'; anchor: Anchor; lead?: true } | { at: 'anchor'; saved: Saved & { anchor: Anchor } };
type Glide = { from: number; start: number };
type Mode =
  | { kind: 'following'; glide?: Glide }
  | { kind: 'reader'; anchor?: Anchor }
  | { kind: 'landing'; target: Restore | { at: 'sent'; glide?: Glide } | { at: 'unread'; otherwise: Restore } };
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
  unread: { candidates: Map<number, Candidate>; lastSeq: number; pendingSends: PendingSend[] };
  ledger?: ScrollMemory['ledger'];
  divider: { type: 'waiting' } | { type: 'at'; seq: number } | { type: 'cleared' };
};
export type Observation = { top: number; max: number; anchor?: Anchor; now: number; focused: boolean; visible: boolean; reducedMotion: boolean };
export type ScrollEvent =
  | ({ type: 'input'; direction: 'up' | 'down' } & Observation)
  | ({ type: 'scroll'; layout: boolean } & Observation)
  | { type: 'layout'; cause: 'layout' }
  | { type: 'layout'; cause: 'toggle'; anchor: Anchor }
  | { type: 'submit'; id: number; origin: 'composer' | 'reply'; topic?: TopicId; after: number | undefined; epoch: string }
  | { type: 'send-result'; id: number; result: PromptResult['disposition'] | 'row' | 'failed' }
  | { type: 'item'; topic?: TopicId; seq: number; kind: 'user' | 'assistant' | 'other'; shown: boolean; visible: boolean; appended: boolean; focused: boolean; rows?: { row?: RowId; visible: boolean }[] }
  | ({ type: 'focus' | 'visibility' | 'latest' } & Observation)
  | ({ type: 'resize' } & Observation)
  | { type: 'merged'; aliases: readonly [from: TopicId, into: TopicId][] }
  | { type: 'history' }
  | { type: 'reset'; epoch: string }
  | { type: 'scope'; scope: Scope; anchor?: Anchor }
  | { type: 'restore'; saved: Saved }
  | { type: 'load-failed'; generation: number }
  | { type: 'navigate'; anchor: Anchor; lead?: true };
export type Row = { item: ItemId; top: number; bottom: number; windowTop?: number };
export type Lookup = { kind: 'mounted'; row: Row } | { kind: 'unmounted'; row: Row } | { kind: 'unloaded' } | { kind: 'removed'; next?: Row };
export type Measure = Geometry & Observation & {
  end: number;
  dock: number;
  lead: number;
  tail: number;
  lookup: (item: ItemId) => Lookup;
  sent?: RowId;
  windowMax?: number;
  settled: boolean;
  layout: 'none' | 'layout' | 'toggle';
  scrolled: boolean;
};
export type Decision = {
  scrollTop?: number;
  room: number;
  latest: { show: boolean; count: number };
  windowTop: number;
  request?: { type: 'mount'; item: ItemId } | { type: 'load'; item: ItemId; generation: number };
  frame: boolean;
};
export function heldAnchor(anchor: Anchor, lookup: (item: ItemId) => Lookup): Anchor {
  if (anchor.item.kind !== 'message' || anchor.item.row?.kind !== 'unread') return anchor;
  const item: ItemId = { kind: 'message', seq: anchor.item.seq }, decoration = lookup(anchor.item), content = lookup(item);
  return decoration.kind === 'mounted' && content.kind === 'mounted' ? { ...anchor, item, offset: anchor.offset + content.row.top - decoration.row.top } : anchor;
}
export function scrollMemory(state: State): ScrollMemory {
  const saved = new Map(state.saved), mode = state.mode;
  const target = mode.kind === 'landing' ? mode.target.at === 'unread' ? mode.target.otherwise : mode.target : undefined;
  const anchor = mode.kind === 'reader' ? mode.anchor : target?.at === 'anchor' ? target.saved.anchor : target?.at === 'reader' ? target.anchor : undefined;
  const transient = anchor?.item.kind === 'message' && anchor.item.row?.kind === 'unread';
  if (!transient || !saved.has(scopeKey(state.scope))) saved.set(scopeKey(state.scope), { scope: state.scope, ...(anchor && !transient ? { anchor } : {}) });
  const current = saved.get(scopeKey(state.scope));
  if (current) saved.set(scopeKey(state.scope), { ...current, ...(state.room === undefined ? {} : { room: state.room }), ...(state.transcript === undefined ? {} : { transcript: state.transcript }) });
  return { positions: [...saved.values()], ...(state.transcript === undefined ? state.ledger ? { ledger: state.ledger } : {} : { ledger: { view: state.scope.view, sessionId: state.scope.sessionId, epoch: state.transcript, lastSeq: state.unread.lastSeq, candidates: [...state.unread.candidates].map(([seq, { rows: _rows, ...candidate }]) => [seq, candidate]) } }) };
}
export function scrollInitial(scope: Scope, memory: ScrollMemory = { positions: [] }): State {
  return restoreLedger({ mode: { kind: 'landing', target: { at: 'end' } }, scope, saved: new Map(memory.positions.map(saved => [scopeKey(saved.scope), saved])), ledger: memory.ledger, divider: { type: 'waiting' }, generation: 0, inTurn: false, unread: { candidates: new Map(), lastSeq: -1, pendingSends: [] } });
}
export function scrollWindow(state: State, position: (item: ItemId) => number | undefined, top: number, bottom: number): number {
  const mode = state.mode;
  if (mode.kind === 'following') return mode.glide ? top : bottom;
  if (mode.kind === 'landing' && mode.target.at === 'sent') return mode.target.glide ? top : state.room ? position({ kind: 'message', seq: (state.room.after ?? -1) + 1 }) ?? bottom : bottom;
  const target = mode.kind === 'landing' ? mode.target.at === 'unread' ? mode.target.otherwise : mode.target : undefined;
  const anchor = mode.kind === 'reader' ? mode.anchor : target?.at === 'anchor' ? target.saved.anchor : target?.at === 'reader' ? target.anchor : undefined;
  const y = anchor && position(anchor.item);
  return y !== undefined && anchor ? y - anchor.offset : mode.kind === 'landing' ? bottom : top;
}
export function scrollStored(state: State, top: number): State {
  return { ...state, seen: state.seen && { ...state.seen, top } };
}
export function unreadSeqs(state: State): number[] {
  return [...state.unread.candidates].filter(([, candidate]) => candidate.status === 'unread').map(([seq]) => seq);
}
function firstUnread(state: State, after = -1): number | undefined {
  let first: number | undefined;
  for (const [seq, candidate] of state.unread.candidates) if (seq > after && candidate.status === 'unread' && candidate.rows.some(row => row.visible) && (first === undefined || seq < first)) first = seq;
  return first;
}
function unread(state: State, event: ScrollEvent | { type: 'clear'; topic?: string }, owned = new WeakSet<Map<number, Candidate>>()): State['unread'] {
  const before = state.unread;
  let result = before;
  const set = (seq: number, candidate: Candidate) => {
    const prior = result.candidates.get(seq);
    if (prior && prior.kind === candidate.kind && prior.topic === candidate.topic && prior.status === candidate.status && prior.rows.length === candidate.rows.length && prior.rows.every((row, index) => row.visible === candidate.rows[index]?.visible && sameRow(row.row, candidate.rows[index]?.row))) return;
    if (!owned.has(result.candidates)) { result = { ...result, candidates: new Map(result.candidates) }; owned.add(result.candidates); }
    result.candidates.set(seq, candidate);
  };
  if (event.type === 'clear') {
    for (const [seq, candidate] of before.candidates) if (candidate.status === 'unread' && candidate.rows.some(row => row.visible) && (event.topic === undefined || candidate.topic === undefined || candidate.topic === event.topic)) set(seq, { ...candidate, status: 'read' });
  } else if (event.type === 'submit') result = { ...before, pendingSends: [...before.pendingSends.filter(send => send.topic !== (event.topic ?? '')), { id: event.id, topic: event.topic ?? '', origin: event.origin, after: event.after, epoch: event.epoch, state: 'sent' }] };
  else if (event.type === 'send-result') {
    result = { ...before, pendingSends: before.pendingSends.flatMap(send => send.id !== event.id ? [send] : event.result === 'handled' || event.result === 'failed' || event.result === 'row' || send.state === 'shown' ? [] : event.result === 'queued' || event.result === 'started' ? [{ ...send, state: event.result }] : [send]) };
  } else if (event.type === 'merged') {
    const aliases: ReadonlyMap<string, TopicId> = new Map(event.aliases);
    result = { ...before, pendingSends: before.pendingSends.map(send => ({ ...send, topic: aliases.get(send.topic) ?? send.topic })) };
    for (const [seq, candidate] of before.candidates) if (candidate.topic && aliases.has(candidate.topic)) set(seq, { ...candidate, topic: aliases.get(candidate.topic) });
  } else if (event.type === 'reset') {
    if (state.transcript !== undefined && state.transcript !== event.epoch) result = { candidates: new Map(), lastSeq: -1, pendingSends: [] };
    else for (const [seq, candidate] of before.candidates) set(seq, { ...candidate, rows: [] });
  } else if (event.type === 'scope') {
    if (state.scope.view === event.scope.view && state.scope.sessionId === event.scope.sessionId || state.scope.view === '') {
      if (scopeKey(state.scope) === scopeKey(event.scope) && state.scope.sessionId === event.scope.sessionId) return before;
      for (const [seq, candidate] of before.candidates) set(seq, { ...candidate, rows: [] });
    } else result = { candidates: new Map(), lastSeq: -1, pendingSends: [] };
  } else if (event.type === 'item') {
    const send = before.pendingSends.filter(send => send.topic === (event.topic ?? '') && send.state !== 'shown').sort((a, b) => Number(a.state === 'queued') - Number(b.state === 'queued') || a.id - b.id)[0];
    const own = event.appended && event.kind === 'user' && send;
    const known = before.candidates.get(event.seq);
    if (event.kind !== 'other') {
      const rows = event.shown ? (event.rows?.length ? event.rows : [{ visible: event.visible }]) : [];
      const arriving = event.appended || before.lastSeq >= 0 && event.seq > before.lastSeq;
      const status = own ? 'own' : known?.status ?? (arriving && !(event.focused && event.shown && event.visible && (state.mode.kind === 'following' || state.inTurn)) ? 'unread' : 'read');
      set(event.seq, { kind: event.kind, topic: event.topic, status, rows });
    } else if (known) set(event.seq, { ...known, rows: [] });
    if (own) result = { ...result, pendingSends: result.pendingSends.flatMap(pending => pending.id !== send.id ? [pending] : send.state === 'sent' ? [{ ...pending, state: 'shown' }] : []) };
  }
  return result;
}
function restoreLedger(state: State): State {
  const ledger = state.ledger;
  if (!ledger || ledger.view !== state.scope.view || ledger.sessionId !== state.scope.sessionId || state.transcript !== undefined && state.transcript !== ledger.epoch) return state;
  const candidates = new Map<number, Candidate>(ledger.candidates.map(([seq, candidate]) => [seq, { ...candidate, rows: [] }]));
  for (const [seq, candidate] of state.unread.candidates) candidates.set(seq, { ...candidate, status: candidates.get(seq)?.status ?? (candidate.status === 'own' ? 'own' : seq > ledger.lastSeq ? 'unread' : 'read') });
  return { ...state, transcript: ledger.epoch, ledger: undefined, unread: { candidates, lastSeq: ledger.lastSeq, pendingSends: state.unread.pendingSends } };
}
export function reduce(previous: State, events: readonly ScrollEvent[]): { state: State; scrolled: boolean } {
  let state = { ...previous }, scrolled = false, highest = state.unread.lastSeq;
  const owned = new WeakSet<Map<number, Candidate>>();
  const follow = () => { state.mode = { kind: 'following' }; state.unread = unread(state, { type: 'clear' }, owned); };
  for (const event of events) {
    const boundary = event.type === 'reset' || event.type === 'scope' && (state.scope.view !== event.scope.view || state.scope.sessionId !== event.scope.sessionId);
    if (boundary && highest > state.unread.lastSeq) state.unread = { ...state.unread, lastSeq: highest };
    const pending = event.type === 'send-result' ? state.unread.pendingSends.find(send => send.id === event.id) : undefined;
    const nextUnread = unread(state, event, owned);
    if (event.type !== 'scope') state.unread = nextUnread;
    switch (event.type) {
      case 'restore': state.saved = new Map(state.saved).set(scopeKey(event.saved.scope), event.saved); break;
      case 'scope': {
        const sameSession = state.scope.view === event.scope.view && state.scope.sessionId === event.scope.sessionId;
        if (sameSession && scopeKey(state.scope) === scopeKey(event.scope)) break;
        state.saved = new Map(scrollMemory(state).positions.map(saved => [scopeKey(saved.scope), saved]));
        const target = state.saved.get(scopeKey(event.scope));
        if (!sameSession) state.transcript = state.scope.view === '' ? state.transcript : target && target.scope.sessionId === event.scope.sessionId ? target.transcript : undefined;
        state.scope = event.scope; state.seen = undefined; state.generation++; state.unread = nextUnread; state.divider = { type: 'waiting' };
        state = restoreLedger(state);
        state.room = target && target.scope.sessionId === event.scope.sessionId && target.room?.epoch === state.transcript ? target.room : undefined;
        state.inTurn = false; state.turnTop = undefined;
        const otherwise: Restore = target?.anchor && target.scope.sessionId === event.scope.sessionId ? { at: 'anchor', saved: { ...target, anchor: target.anchor } } : { at: 'end' };
        state.mode = { kind: 'landing', target: event.scope.type === 'root' ? { at: 'unread', otherwise } : otherwise };
        break;
      }
      case 'reset': case 'resize': {
        if (event.type === 'resize' && (event.top < -1 || event.top > event.max + 1)) break;
        if (event.type === 'reset' && state.room && state.room.epoch !== event.epoch) { state.room = undefined; state.turnTop = undefined; state.inTurn = false; }
        if (event.type === 'reset' && state.transcript !== undefined && state.transcript !== event.epoch) {
          state.divider = { type: 'waiting' }; state.ledger = undefined;
          state.saved = new Map([...state.saved].filter(([, saved]) => saved.scope.view !== state.scope.view || saved.scope.sessionId !== state.scope.sessionId));
          if (state.mode.kind === 'landing' && state.mode.target.at === 'anchor') state.mode = { kind: 'landing', target: { at: 'reader', anchor: state.mode.target.saved.anchor } };
        }
        const mode = state.mode;
        state.mode = mode.kind === 'reader' && mode.anchor ? { kind: 'landing', target: { at: 'reader', anchor: mode.anchor } } : mode.kind === 'landing' ? mode : { kind: 'landing', target: { at: 'end' } };
        if (event.type === 'reset') {
          state.transcript = event.epoch; state.seen = undefined; state.generation++;
          if (state.ledger && state.ledger.epoch !== event.epoch) state.ledger = undefined;
          state = restoreLedger(state);
        }
        break;
      }
      case 'submit': state.divider = { type: 'cleared' }; state.unread = unread(state, { type: 'clear', topic: event.topic ?? '' }, owned); break;
      case 'send-result':
        if (pending && pending.origin === 'composer' && destination(state.scope, pending.topic) && (event.result === 'started' || event.result === 'row')) {
          let newest = pending;
          for (const send of state.unread.pendingSends) if (send.topic === pending.topic && send.state !== 'queued' && send.id > newest.id) newest = send;
          if (newest.id === pending.id) { state.room = { after: pending.after, epoch: pending.epoch }; state.inTurn = true; state.mode = { kind: 'landing', target: { at: 'sent' } }; }
        }
        if (pending && (event.result === 'started' || event.result === 'row')) state.unread = unread(state, { type: 'clear', topic: pending.topic }, owned);
        break;
      case 'item':
        if (state.mode.kind === 'following' && nextUnread.candidates.get(event.seq)?.status === 'unread' && nextUnread.candidates.get(event.seq)?.rows.some(row => row.visible)) state.mode = { kind: 'reader' };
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
      case 'navigate': state.mode = { kind: 'landing', target: { at: 'reader', anchor: event.anchor, ...(event.lead ? { lead: true } : {}) } }; break;
      case 'layout':
        if (event.cause === 'toggle') state.mode = { kind: 'reader', anchor: event.anchor };
        break;
      case 'load-failed': if (state.generation === event.generation && state.mode.kind === 'landing') state.mode = { kind: 'landing', target: { at: 'end' } }; break;
      case 'history': case 'focus': case 'merged': break;
    }
    if (boundary) { highest = state.unread.lastSeq; for (const seq of state.unread.candidates.keys()) highest = Math.max(highest, seq); }
    if (event.type === 'item') highest = Math.max(highest, event.seq);
  }
  if (highest > state.unread.lastSeq) state.unread = { ...state.unread, lastSeq: highest };
  const candidatesChanged = state.unread.candidates !== previous.unread.candidates || state.scope !== previous.scope;
  if (candidatesChanged && state.scope.type === 'root' && state.divider.type !== 'cleared') {
    const target = state.divider.type === 'at' ? state.divider.seq : undefined;
    const candidate = target === undefined ? undefined : state.unread.candidates.get(target);
    const hasItems = events.some(event => event.type === 'item');
    if (target === undefined || hasItems && !candidate?.rows.some(row => row.visible)) {
      const first = firstUnread(state, target ?? -1);
      state.divider = first === undefined ? { type: 'waiting' } : { type: 'at', seq: first };
    }
  }
  if (candidatesChanged && state.mode.kind === 'landing' && state.mode.target.at === 'unread') {
    const first = state.scope.type === 'root' ? state.divider.type === 'at' ? state.divider.seq : undefined : firstUnread(state);
    if (first !== undefined) {
      const row: RowId | undefined = state.scope.type === 'root' ? { kind: 'unread', source: { kind: 'item', seq: first } } : undefined;
      state.mode = { kind: 'landing', target: { at: 'reader', lead: true, anchor: { item: { kind: 'message', seq: first, ...(row ? { row } : {}) }, offset: 0, edge: 'row' } } };
    }
  }
  return { state, scrolled };
}
export function place(previous: State, m: Measure): { state: State; decision: Decision } {
  let state = { ...previous }, mode = state.mode;
  const awaiting = mode.kind === 'landing' && mode.target.at === 'unread' ? mode.target : undefined;
  if (awaiting) mode = { kind: 'landing', target: awaiting.otherwise };
  const next = state.room && m.lookup({ kind: 'message', seq: (state.room.after ?? -1) + 1 });
  const roomTop = !next || next.kind === 'unloaded' ? undefined : next.kind === 'removed' ? next.next?.top ?? m.tail : next.row.top;
  const landing = state.room && m.sent ? m.lookup({ kind: 'message', seq: m.sent.source.seq, row: m.sent }) : next;
  const landingTop = !landing || landing.kind === 'unloaded' ? undefined : landing.kind === 'removed' ? landing.next?.top ?? m.tail : landing.row.top;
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
    else if (mode.kind === 'landing' && mode.target.at === 'sent' && landingTop !== undefined) {
      const motion = mode.target.glide ?? { from: m.top, start: m.now };
      mode = { ...mode, target: { ...mode.target, glide: motion } };
      scrollTop = glide(Math.max(0, landingTop - m.lead), motion);
      if (!frame && m.settled && landing?.kind === 'mounted') mode = { kind: 'reader', anchor: { item: landing.row.item, offset: landing.row.top - scrollTop, edge: 'row' } };
    }
    else if (mode.kind === 'landing' || mode.kind === 'reader' && m.layout !== 'none') {
      const target = mode.kind === 'landing' ? mode.target.at === 'unread' ? mode.target.otherwise : mode.target : undefined;
      const anchor = mode.kind === 'reader' ? mode.anchor : target?.at === 'anchor' ? target.saved.anchor : target?.at === 'reader' ? target.anchor : undefined;
      if (anchor) {
        const found = m.lookup(anchor.item);
        if (found.kind === 'mounted' || found.kind === 'unmounted') {
          const offset = target?.at === 'reader' && target.lead ? m.lead : anchor.offset;
          const position = Math.max(0, Math.min(max, found.row.top - offset));
          if (mode.kind === 'landing' || m.layout === 'toggle' || Math.abs(position - m.top) >= 1) scrollTop = position;
          if (found.kind === 'unmounted') request = { type: 'mount', item: anchor.item };
          else if (mode.kind === 'landing' && m.settled) mode = { kind: 'reader', anchor: target?.at === 'reader' && target.lead ? { ...anchor, offset: found.row.top - position } : anchor };
          if (mode.kind === 'reader' && m.layout === 'toggle' && position >= max) mode = { kind: 'following' };
        } else if (found.kind === 'unloaded') request = { type: 'load', item: anchor.item, generation: state.generation };
        else if (mode.kind === 'landing') { scrollTop = max; if (m.settled) mode = { kind: 'following' }; }
        else if (found.next) mode = { kind: 'reader', anchor: { item: found.next.item, offset: found.next.top - m.top, edge: 'row' } };
        else scrollTop = max;
      } else if (mode.kind === 'landing') { scrollTop = max; if (m.settled) mode = { kind: 'following' }; }
    }
  }
  if (mode.kind === 'reader' && mode.anchor) mode = { ...mode, anchor: heldAnchor(mode.anchor, m.lookup) };
  state.mode = awaiting && mode.kind === 'landing' ? { kind: 'landing', target: awaiting } : mode;
  if (mode.kind === 'following' && focused) state.unread = unread(state, { type: 'clear' });
  const top = scrollTop ?? (elastic ? state.seen?.top ?? Math.max(0, Math.min(max, m.top)) : m.top);
  state.turnTop = roomTop === undefined ? undefined : roomTop - m.lead;
  state.inTurn = roomTop !== undefined && (mode.kind === 'landing' && mode.target.at === 'sent' || top + m.lead >= roomTop - 1);
  if (!elastic) state.seen = { top, max };
  if (focused && (m.scrolled || m.settled) && mode.kind !== 'landing' && !frame && !request) {
    let candidates = state.unread.candidates;
    for (const [seq, candidate] of state.unread.candidates) {
      const visible = candidate.rows.filter(row => row.visible);
      if (candidate.status !== 'unread' || !visible.length) continue;
      if (visible.every(row => { const found = m.lookup({ kind: 'message', seq, row: row.row }); return found.kind === 'mounted' && found.row.top >= top && found.row.bottom <= top + m.dock; })) {
        if (candidates === state.unread.candidates) candidates = new Map(candidates);
        candidates.set(seq, { ...candidate, status: 'read' });
      }
    }
    if (candidates !== state.unread.candidates) state.unread = { ...state.unread, candidates };
  }
  const counted = new Set<number>();
  for (const [seq, candidate] of state.unread.candidates) {
    if (candidate.status !== 'unread') continue;
    for (const row of candidate.rows) {
      if (!row.visible) continue;
      const found = m.lookup({ kind: 'message', seq, row: row.row });
      if ((found.kind === 'mounted' || found.kind === 'unmounted') && found.row.top >= top + m.dock) counted.add(seq);
    }
  }
  const windowTop = scrollWindow(state, item => {
    const found = m.lookup(item);
    if (mode.kind === 'landing' && mode.target.at === 'sent' && item.kind === 'message' && state.room && item.seq === (state.room.after ?? -1) + 1 && found.kind === 'removed') return (found.next?.top ?? m.tail) - m.origin;
    return found.kind === 'mounted' || found.kind === 'unmounted' ? (found.row.windowTop ?? found.row.top) - m.origin : undefined;
  }, top - m.origin, m.windowMax ?? Math.max(0, m.max - m.origin));
  return { state, decision: { scrollTop, room, latest: { show: mode.kind === 'reader' && (counted.size > 0 || end - top > 2), count: counted.size }, windowTop, request, frame } };
}
