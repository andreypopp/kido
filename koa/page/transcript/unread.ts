import type { TopicId } from '../../records.ts';
import type { PageRecord, PromptResult, WireItem } from '../../koa-records.ts';
import { countedMessage } from '../../runs.ts';
import { installStore, patchStore, putItem, retopic, type Store } from './store.ts';

export type Status = { kind: 'user' | 'assistant'; topic?: TopicId; state: 'read' | 'unread' | 'own' };
export type Room = { after: number | undefined; epoch: string };
export type Origin = 'composer' | 'reply' | 'new-topic';
type Pending = Room & { id: number; sendId?: string; topic: string; origin: Origin; state: 'sent' | 'shown' | 'started' | 'queued' };
export type Line = { type: 'waiting' } | { type: 'at'; seq: number } | { type: 'cleared' };
export type Ledger = { view: string; sessionId?: string; epoch?: string; last: number; status: ReadonlyMap<number, Status>; pending: readonly Pending[];
  line: Line };
export type SavedLedger = { view: string; sessionId?: string; epoch: string; last: number; status: [number, Status][] };
export type Arrival = { seq: number; sendId?: string; kind: 'user' | 'assistant' | 'other'; topic?: TopicId; appended: boolean; attentive: boolean };

export function arrival(seq: number, item: WireItem | undefined, root: boolean, appended: boolean, attentive: boolean): Arrival {
  const topic = root && item && 'topic' in item ? item.topic : undefined;
  const counted = item && countedMessage(item) && (!root || topic !== undefined);
  return { seq, kind: counted ? item.kind === 'user' ? 'user' : 'assistant' : 'other', topic, appended, attentive,
    ...(item?.kind === 'user' && item.sendId ? { sendId: item.sendId } : {}) };
}

type RowArrival = { seq: number; appended: boolean };
const newText = (item: WireItem, previous: WireItem | undefined) => !previous || !countedMessage(previous) && countedMessage(item);

export function resetRows(store: Store, ledger: Ledger, epoch: string, rows: readonly WireItem[], previous: ReadonlyMap<number, WireItem> | undefined):
  { ledger: Ledger; arrivals: RowArrival[] } {
  installStore(store, epoch, rows);
  ledger = resetLedger(ledger, epoch);
  const arrivals = rows.map(item => {
    if (item.kind === 'retopic') ledger = retopicLedger(ledger, item.ranges, item.topic);
    const prior = previous?.get(item.seq);
    return { seq: item.seq, appended: !!prior && newText(item, prior) };
  });
  return { ledger, arrivals };
}

export function itemRow(store: Store, ledger: Ledger, item: WireItem) {
  const previous = putItem(store, item);
  if (item.kind === 'retopic') { retopic(store, item); ledger = retopicLedger(ledger, item.ranges, item.topic); }
  return { ledger, previous, arrival: { seq: item.seq, appended: newText(item, previous) } };
}

export function patchRow(store: Store, record: Extract<PageRecord, { type: 'patch' }>) {
  const result = patchStore(store, record);
  return result.type === 'applied' ? { type: result.type, arrival: { seq: record.seq, appended: newText(result.item, result.previous) } } : result;
}

export function offscreen(store: Store, ledger: Ledger, record: Extract<PageRecord, { type: 'reset' | 'item' | 'patch' }>): Ledger | undefined {
  let arrivals: RowArrival[];
  switch (record.type) {
    case 'reset': ({ ledger, arrivals } = resetRows(store, ledger, record.epoch, record.items, store.epoch === record.epoch ? store.items : undefined)); break;
    case 'item': {
      const prior = store.items.get(record.item.seq);
      if (prior && prior.revision >= record.item.revision) return ledger;
      const next = itemRow(store, ledger, record.item); ledger = next.ledger; arrivals = [next.arrival]; break;
    }
    case 'patch': {
      const result = patchRow(store, record);
      if (result.type !== 'applied') {
        return result.type === 'stale' || result.type === 'missing' && store.floor !== undefined && record.seq < store.floor ? ledger : undefined;
      }
      arrivals = [result.arrival]; break;
    }
  }
  return arrive(ledger, arrivals.map(row => arrival(row.seq, store.items.get(row.seq), true, row.appended, false)));
}

export const createLedger = (view: string, sessionId: string | undefined, saved?: SavedLedger): Ledger =>
  saved && saved.view === view && saved.sessionId === sessionId
    ? { view, sessionId, epoch: saved.epoch, last: saved.last, status: new Map(saved.status), pending: [], line: { type: 'waiting' } }
    : { view, sessionId, last: -1, status: new Map(), pending: [], line: { type: 'waiting' } };
export const saveLedger = (ledger: Ledger): SavedLedger | undefined =>
  ledger.epoch === undefined ? undefined : { view: ledger.view, sessionId: ledger.sessionId, epoch: ledger.epoch, last: ledger.last,
    status: [...ledger.status] };

function change(ledger: Ledger, entries: Iterable<[number, Status]>): Ledger {
  let status: Map<number, Status> | undefined;
  for (const [seq, next] of entries) {
    const prior = ledger.status.get(seq);
    if (prior && prior.kind === next.kind && prior.topic === next.topic && prior.state === next.state) continue;
    status ??= new Map(ledger.status);
    status.set(seq, next);
  }
  return status ? { ...ledger, status } : ledger;
}

export function resetLedger(ledger: Ledger, epoch: string): Ledger {
  if (ledger.epoch === undefined || ledger.epoch === epoch) return { ...ledger, epoch };
  return { ...ledger, epoch, last: -1, status: new Map(), pending: [], line: { type: 'waiting' } };
}

export function arrive(ledger: Ledger, arrivals: readonly Arrival[]): Ledger {
  let status: Map<number, Status> | undefined;
  let pending = ledger.pending, last = ledger.last;
  for (const event of arrivals) {
    const known = (status ?? ledger.status).get(event.seq);
    const send = !known && event.kind === 'user' && event.appended ? pending.find(send => send.state !== 'shown' && (send.sendId !== undefined
      ? send.sendId === event.sendId : event.sendId === undefined && send.topic === (event.topic ?? ''))) : undefined;
    if (event.kind !== 'other') {
      const arriving = event.appended || ledger.last >= 0 && event.seq > ledger.last;
      const state = send ? 'own' : known?.state ?? (arriving && !event.attentive ? 'unread' : 'read');
      if (!known || known.kind !== event.kind || known.topic !== event.topic || known.state !== state) {
        status ??= new Map(ledger.status);
        status.set(event.seq, { kind: event.kind, ...(event.topic ? { topic: event.topic } : {}), state });
      }
    }
    if (send) pending = pending.flatMap(other => other.id !== send.id ? [other] : send.state === 'sent' ? [{ ...other, state: 'shown' as const }] : []);
    last = Math.max(last, event.seq);
  }
  return status || pending !== ledger.pending || last > ledger.last ? { ...ledger, status: status ?? ledger.status, pending,
    last: Math.max(last, ledger.last) } : ledger;
}

const statusEntry = (seq: number, status: Status): [number, Status] => [seq, status];

export function markSeen(ledger: Ledger, seqs: Iterable<number>): Ledger {
  return change(ledger, [...seqs].flatMap(seq => { const status = ledger.status.get(seq); return status?.state === 'unread' ? [statusEntry(seq, { ...status,
    state: 'read' })] : []; }));
}

export function readShown(ledger: Ledger, shown: (seq: number) => boolean, topic?: string): Ledger {
  return change(ledger, [...ledger.status].flatMap(([seq, status]) => status.state === 'unread' && shown(seq) && (topic === undefined
    || status.topic === undefined || status.topic === topic) ? [statusEntry(seq, { ...status, state: 'read' })] : []));
}

export function submitLedger(ledger: Ledger, send: Room & { id: number; sendId?: string; topic?: TopicId; origin: Origin },
  shown: (seq: number) => boolean): Ledger {
  const pending = [...ledger.pending.filter(other => other.sendId !== undefined || other.topic !== (send.topic ?? '')),
    { ...send, topic: send.topic ?? '', state: 'sent' as const }];
  if (send.origin === 'new-topic' || send.sendId !== undefined) return { ...ledger, pending };
  return { ...readShown(ledger, shown, send.topic ?? ''), pending, line: { type: 'cleared' } };
}

export function sendResult(ledger: Ledger, id: number, result: PromptResult['disposition'] | 'row' | 'failed', lands: (topic: string) => boolean,
  shown: (seq: number) => boolean): { ledger: Ledger; landing?: Room } {
  const send = ledger.pending.find(pending => pending.id === id);
  const pending = ledger.pending.flatMap(pending => pending.id !== id ? [pending] : result === 'handled' || result === 'failed' || result === 'row'
    || pending.state === 'shown' ? [] : result === 'queued' || result === 'started' ? [{ ...pending, state: result }] : [pending]);
  let next: Ledger = { ...ledger, pending }, landing: Room | undefined;
  if (send && (result === 'started' || result === 'row')) {
    if (send.origin === 'composer' && lands(send.topic) && !ledger.pending.some(other => other.topic === send.topic && other.state !== 'queued'
      && other.id > send.id)) landing = { after: send.after, epoch: send.epoch };
    if (send.sendId === undefined) next = readShown(next, shown, send.topic);
  }
  return { ledger: next, landing };
}

export function mergeLedger(ledger: Ledger, aliases: ReadonlyMap<string, TopicId>): Ledger {
  if (!aliases.size) return ledger;
  const next = change(ledger, [...ledger.status].flatMap(([seq, status]) => { const topic = status.topic && aliases.get(status.topic); return topic
    ? [statusEntry(seq, { ...status, topic })] : []; }));
  return { ...next, pending: ledger.pending.map(send => ({ ...send, topic: aliases.get(send.topic) ?? send.topic })) };
}

export function retopicLedger(ledger: Ledger, ranges: readonly (readonly [number, number])[], topic: TopicId): Ledger {
  return change(ledger, [...ledger.status].flatMap(([seq, status]) => status.topic !== undefined && status.topic !== topic && ranges.some(([first, last]) =>
    seq >= first
    && seq <= last) ? [statusEntry(seq, { ...status, topic })] : []));
}

export function placeLine(ledger: Ledger, order: Iterable<number>, arrived: boolean): Ledger {
  if (ledger.line.type === 'cleared') return ledger;
  const target = ledger.line.type === 'at' ? ledger.line.seq : undefined;
  const shown = [...order];
  if (target !== undefined && !(arrived && !shown.includes(target))) return ledger;
  const first = firstUnread(ledger, shown);
  const line: Line = first === undefined ? { type: 'waiting' } : { type: 'at', seq: first };
  return line.type === ledger.line.type && (line.type !== 'at' || ledger.line.type === 'at' && line.seq === ledger.line.seq) ? ledger : { ...ledger, line };
}

export const readable = (box: readonly [number, number], from: number, to: number) => Math.min(box[1], to) - Math.max(box[0], from) >= Math.min(100,
  box[1] - box[0]);

export function firstUnread(ledger: Ledger, order: Iterable<number>): number | undefined {
  for (const seq of order) if (ledger.status.get(seq)?.state === 'unread') return seq;
  return undefined;
}

export function unreadCounts(ledger: Ledger, resolve: (topic: TopicId) => TopicId | undefined, live: ReadonlySet<TopicId>): Map<TopicId, number> {
  const result = new Map<TopicId, number>();
  for (const status of ledger.status.values()) {
    const topic = status.topic && resolve(status.topic);
    if (topic && live.has(topic) && status.kind === 'assistant' && status.state === 'unread') result.set(topic, (result.get(topic) ?? 0) + 1);
  }
  return result;
}
