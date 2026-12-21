import type { TopicId } from '../../records.ts';
import type { PageRecord, WireRow } from '../../koa-records.ts';
export const postTopic = (row: Extract<WireRow, { kind: 'text' }>) => row.post ? row.topic : undefined;

export type Unread = Extract<PageRecord, { type: 'unread' }>;
type Row = Unread['topics'][number];
type Pending = { at: number; state: 'send' } | { at: number; state: 'sent'; base: number };
export type RootLedger = {
  type: 'root'; view: string; sessionId: string | undefined;
  record?: { epoch: string; topics: ReadonlyMap<TopicId, Row> };
  pending: Map<TopicId, Pending>;
  line: { type: 'waiting' } | { type: 'at'; seq: number } | { type: 'cleared' };
};
export type Ledger = RootLedger | { type: 'child'; unread: Set<number> };

export const rootLedger = (view: string, sessionId: string | undefined): RootLedger => ({
  type: 'root', view, sessionId, pending: new Map(), line: { type: 'waiting' },
});

const readTime = (ledger: RootLedger, row: Row) => Math.max(row.at, ledger.pending.get(row.topic)?.at ?? row.at);

export function isUnread(ledger: Ledger, epoch: string, item: WireRow): boolean {
  if (item.kind !== 'text') return false;
  if (ledger.type === 'child') return ledger.unread.has(item.item) && item.counted;
  const topic = postTopic(item), row = topic && ledger.record?.epoch === epoch ? ledger.record.topics.get(topic) : undefined;
  return !!row && !!item.post && item.post.at > readTime(ledger, row);
}

export function readThrough(ledger: RootLedger, epoch: string, topic: TopicId, at: number): boolean {
  const row = ledger.record?.epoch === epoch ? ledger.record.topics.get(topic) : undefined;
  if (!row || at <= readTime(ledger, row)) return false;
  ledger.pending.set(topic, { at, state: 'send' });
  return true;
}

export function readPosts(ledger: Ledger, epoch: string, items: Iterable<Extract<WireRow, { kind: 'text' }>>, topic?: TopicId): boolean {
  let changed = false;
  for (const item of items) {
    if (ledger.type === 'child') {
      if (!item.counted || !ledger.unread.delete(item.item)) continue;
    } else {
      const id = postTopic(item);
      if (!id || !item.post || topic !== undefined && topic !== id || !readThrough(ledger, epoch, id, item.post.at)) continue;
    }
    changed = true;
  }
  return changed;
}

export function installRecord(ledger: RootLedger, record: Unread) {
  const topics = new Map(record.topics.map(row => [row.topic, row]));
  ledger.record = { epoch: record.epoch, topics };
  for (const [topic, entry] of ledger.pending) {
    const row = topics.get(topic);
    if (!row || row.at >= entry.at || entry.state === 'sent' && row.at !== entry.base) ledger.pending.delete(topic);
  }
}

export const readTimes = (ledger: RootLedger) => [...ledger.pending].map(([topic, { at }]) => [topic, at]);

export function seenReport(ledger: RootLedger) {
  const reports: { topic: TopicId; at: number; entry: Pending }[] = [];
  for (const [topic, entry] of ledger.pending) if (entry.state === 'send') reports.push({ topic, at: entry.at, entry });
  return reports;
}

export function markSent(ledger: RootLedger, reports: ReturnType<typeof seenReport>) {
  for (const { topic, entry } of reports) {
    if (ledger.pending.get(topic) !== entry) continue;
    ledger.pending.set(topic, { at: entry.at, state: 'sent', base: ledger.record?.topics.get(topic)?.at ?? entry.at });
  }
}

export const readable = (box: readonly [number, number], from: number, to: number) => Math.min(box[1], to) - Math.max(box[0], from) >= Math.min(100,
  box[1] - box[0]);
