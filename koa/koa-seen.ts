import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { resolveTopic, type Topics } from './koa-topics.ts';
import { isRecord } from './text.ts';
import { parseTopicId, type TopicId } from './records.ts';

export const SEEN = 'koa.seen';
export type SeenTime = { topic: TopicId; at: number };
export type SeenEdit = { type: 'floor'; at: number } | { type: 'topics'; times: SeenTime[] };
type Seen = { floor?: number; times: Map<TopicId, number> };
const isTime = (at: unknown): at is number => typeof at === 'number' && Number.isSafeInteger(at) && at >= 0;

export function decodeSeenTimes(value: unknown): SeenTime[] | undefined {
  if (!Array.isArray(value)) return;
  const times: SeenTime[] = [];
  for (const row of value) {
    if (!isRecord(row) || !isTime(row.at)) return;
    const topic = parseTopicId(row.topic);
    if (!topic) return;
    times.push({ topic, at: row.at });
  }
  return times;
}

export function stepSeen(seen: Seen, edit: SeenEdit) {
  if (edit.type === 'floor') seen.floor = edit.at;
  else for (const { topic, at } of edit.times) seen.times.set(topic, at);
}

export function foldSeen(entries: readonly SessionEntry[]): Seen {
  const seen: Seen = { times: new Map() };
  for (const entry of entries) {
    if (entry.type !== 'custom' || entry.customType !== SEEN || !isRecord(entry.data)) continue;
    const data = entry.data;
    if (data.type === 'floor' && isTime(data.at)) stepSeen(seen, { type: 'floor', at: data.at });
    if (data.type === 'topics') {
      const times = decodeSeenTimes(data.times);
      if (times) stepSeen(seen, { type: 'topics', times });
    }
  }
  return seen;
}

export function seenAt(seen: Seen, topics: Topics, topic: TopicId): number | undefined {
  return seen.floor === undefined ? undefined : Math.max(seen.floor, seen.times.get(resolveTopic(topics, topic)) ?? 0);
}
