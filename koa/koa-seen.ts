import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { messageTopicEntry, resolveTopic, type Topics } from './koa-topics.ts';
import { isRecord } from './text.ts';
import { parseTopicId, type TopicId } from './records.ts';

export const SEEN = 'koa.seen';
export type SeenTime = { topic: TopicId; at: number };
export type SeenEdit = { type: 'floor'; at: number } | { type: 'topics'; times: SeenTime[] };
type PostTime = { call: string; at: number };
type Seen = { floor?: number; times: Map<TopicId, number>; latest: PostTime[] };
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

export function stepSeen(seen: Seen, entry: SessionEntry) {
  if (entry.type !== 'custom') return;
  if (entry.customType === SEEN && isRecord(entry.data)) {
    if (entry.data.type === 'floor' && isTime(entry.data.at)) {
      seen.floor = entry.data.at; seen.latest.length = 0;
    }
    if (entry.data.type === 'topics') for (const { topic, at } of decodeSeenTimes(entry.data.times) ?? []) seen.times.set(topic, at);
  } else if (seen.floor === undefined) {
    const post = messageTopicEntry(entry);
    if (post?.type !== 'post') return;
    const old = seen.latest.find(row => row.call === post.call);
    if (old) old.at = Math.max(old.at, post.at);
    else seen.latest.push({ call: post.call, at: post.at });
    seen.latest.sort((a, b) => b.at - a.at);
    if (seen.latest.length > 2) seen.latest.pop();
  }
}

export function foldSeen(entries: readonly SessionEntry[]): Seen {
  const seen: Seen = { times: new Map(), latest: [] };
  for (const entry of entries) stepSeen(seen, entry);
  return seen;
}

export function newestPostAt(seen: Seen, except: string): number {
  return Math.max(0, seen.latest.find(row => row.call !== except)?.at ?? 0);
}

export function seenAt(seen: Seen, topics: Topics, topic: TopicId): number | undefined {
  return seen.floor === undefined ? undefined : Math.max(seen.floor, seen.times.get(resolveTopic(topics, topic)) ?? 0);
}
