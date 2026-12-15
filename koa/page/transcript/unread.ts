import type { TopicId } from '../../records.ts';
import type { PageRecord, WireItem } from '../../koa-records.ts';
import { countedMessage } from '../../runs.ts';

export type Unread = Extract<PageRecord, { type: 'unread' }>;
export type RootLedger = {
  type: 'root'; view: string; sessionId: string | undefined;
  record?: { epoch: string; topics: ReadonlyMap<TopicId, Unread['topics'][number]> };
  pending: Map<TopicId, number>;
  line: { type: 'waiting' } | { type: 'at'; seq: number } | { type: 'cleared' };
};
export type Ledger = RootLedger | { type: 'child'; unread: Set<number> };

export const rootLedger = (view: string, sessionId: string | undefined): RootLedger => ({
  type: 'root', view, sessionId, pending: new Map(), line: { type: 'waiting' },
});

export function postTopic(item: WireItem): TopicId | undefined {
  return item.kind === 'assistant' && item.post && countedMessage(item) ? item.topic : undefined;
}

export function isUnread(ledger: Ledger, epoch: string, item: WireItem): boolean {
  if (ledger.type === 'child') return (item.kind === 'assistant' || item.kind === 'work') && ledger.unread.has(item.seq) && countedMessage(item);
  const topic = postTopic(item), row = topic && ledger.record?.epoch === epoch ? ledger.record.topics.get(topic) : undefined;
  return !!row && item.at > Math.max(row.at, ledger.pending.get(row.topic) ?? row.at);
}

export function readPosts(ledger: Ledger, epoch: string, items: Iterable<WireItem>, topic?: TopicId): boolean {
  let changed = false;
  for (const item of items) {
    if (!isUnread(ledger, epoch, item)) continue;
    if (ledger.type === 'child') ledger.unread.delete(item.seq);
    else {
      const id = postTopic(item);
      if (!id || topic !== undefined && topic !== id) continue;
      ledger.pending.set(id, item.at);
    }
    changed = true;
  }
  return changed;
}

export function seenReport(ledger: RootLedger) {
  return [...ledger.pending].map(([topic, at]) => ({ topic, at }));
}

export function settleSeen(ledger: RootLedger, topics: ReturnType<typeof seenReport>, result: 'accepted' | 'stale') {
  if (result === 'stale') ledger.pending.clear();
  else for (const { topic, at } of topics) {
    const pending = ledger.pending.get(topic);
    if (pending !== undefined && pending <= at) ledger.pending.delete(topic);
  }
}

export const readable = (box: readonly [number, number], from: number, to: number) => Math.min(box[1], to) - Math.max(box[0], from) >= Math.min(100,
  box[1] - box[0]);
