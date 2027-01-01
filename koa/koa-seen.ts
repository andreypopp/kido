import type { SeenTime } from './koa-records.ts';
import { isRecord } from './text.ts';
import { parseTopicId } from './records.ts';

export const SEEN = 'koa.seen';
export type SeenEdit = ({ type: 'floor'; at: number } | { type: 'topics'; times: SeenTime[] }) & { person?: string };   // none: the owner's

export function decodeSeenTimes(value: unknown): SeenTime[] | undefined {
  if (!Array.isArray(value)) return;
  const times: SeenTime[] = [];
  for (const row of value) {
    if (!isRecord(row) || typeof row.at !== 'number' || !Number.isSafeInteger(row.at) || row.at < 0) return;
    const topic = parseTopicId(row.topic);
    if (!topic) return;
    times.push({ topic, at: row.at });
  }
  return times;
}
