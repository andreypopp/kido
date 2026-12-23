import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { agentDetails } from './koa-delivery.ts';
import { BASH, MESSAGE, TOPIC } from './koa-topics.ts';
import { parseTopicId, type TopicId } from './records.ts';
import { isInputForm } from './runs.ts';
import { isRecord } from './text.ts';

export type MessageKey = { type: 'user' | 'delivery'; at: number; index: number } | { type: 'post'; call: string };
type MessageTopic = (Extract<MessageKey, { index: number }> | { type: 'post'; call: string; message?: string }) & { topic: TopicId; at: number };
type Owner = { topic: TopicId; sendId?: string };
export type PiTopics = {
  firstEntry?: TopicId;
  claim?: { entry: string; topic: TopicId; at: number };
  known: Map<TopicId, { dropped: boolean }>;
  into: Map<TopicId, TopicId>;
  messages: Map<string, { topic: TopicId; at: number }>;
  counts: Map<TopicId, number>;
  markers: (Owner & { at: number; start?: number })[];
  executions: { entry: string; at: number }[];
};
export const noPiTopics = (): PiTopics => ({ known: new Map(), into: new Map(), messages: new Map(), counts: new Map(), markers: [], executions: [] });

export const messageKey = (key: MessageKey) => key.type === 'post' ? `post:${key.call}` : `${key.type}:${key.at}:${key.index}`;
export function messageTopicEntry(entry: SessionEntry): MessageTopic | undefined {
  if (entry.type !== 'custom' || entry.customType !== MESSAGE || !isRecord(entry.data)) return;
  const { type, at, index, call, message } = entry.data, topic = parseTopicId(entry.data.topic);
  if (!topic || typeof at !== 'number' || !Number.isFinite(at)) return;
  if ((type === 'user' || type === 'delivery') && typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) return { type, topic, at, index };
  if (type === 'post' && typeof call === 'string' && call) return { type, topic, at, call, ...(typeof message === 'string' && { message }) };
}

const resolve = (topics: PiTopics, topic: TopicId) => topics.into.get(topic) ?? topic;
const isKnown = (topics: PiTopics, topic: TopicId) => topics.known.get(resolve(topics, topic))?.dropped === false;
const count = (topics: PiTopics, topic: TopicId, change: number) => topics.counts.set(topic, (topics.counts.get(topic) ?? 0) + change);
function isListed(topics: PiTopics, topic: TopicId): boolean {
  const id = resolve(topics, topic);
  return isKnown(topics, id) && (!!topics.counts.get(id) || topics.markers.some(marker => resolve(topics, marker.topic) === id) || !!topics.claim && resolve(topics, topics.claim.topic) === id);
}

function claimTime(entry: SessionEntry): number | undefined {
  if (entry.type === 'message') return entry.message.role === 'user' || entry.message.role === 'assistant' ? entry.message.timestamp : undefined;
  if (entry.type !== 'custom_message' || !entry.display) return;
  const details = agentDetails(entry.details);
  return details && !details.topic && isInputForm(details.inbound.form) ? Date.parse(entry.timestamp) : undefined;
}

export function stepPiTopics(topics: PiTopics, entry: SessionEntry): void {
  topics.firstEntry ??= parseTopicId(entry.id);
  const { known, into, firstEntry } = topics, claimed = claimTime(entry);
  if (claimed !== undefined && firstEntry && !topics.markers.length && ![...topics.counts].some(([topic, messages]) => messages && isKnown(topics, topic))) {
    const { claim } = topics;
    topics.claim = claim ? { ...claim, at: Math.max(claim.at, claimed) } : { entry: entry.id, topic: firstEntry, at: claimed };
    if (!known.has(firstEntry)) known.set(firstEntry, { dropped: false });
  }
  if (entry.type === 'message' && entry.message.role === 'bashExecution') topics.executions.push({ entry: entry.id, at: entry.message.timestamp });
  if (entry.type !== 'custom' || !isRecord(entry.data)) return;
  const topic = parseTopicId(entry.data.topic);
  if (!topic) return;
  switch (entry.customType) {
    case BASH: {
      const at = Date.parse(entry.timestamp), { sendId, start } = entry.data;
      topics.markers.push({ at, topic, ...(typeof sendId === 'string' && { sendId }), ...(typeof start === 'number' && start <= at && { start }) });
      return;
    }
    case MESSAGE: {
      const message = messageTopicEntry(entry);
      if (!message) return;
      const key = messageKey(message), previous = topics.messages.get(key);
      if (previous) count(topics, resolve(topics, previous.topic), -1);
      count(topics, resolve(topics, topic), 1);
      topics.messages.set(key, message);
      return;
    }
    case TOPIC: {
      const { change } = entry.data;
      if (!isRecord(change)) return;
      if (change.type === 'made') { known.set(topic, { dropped: false }); return; }
      const id = resolve(topics, topic);
      if (!isKnown(topics, id)) return;
      if (change.type === 'dropped' && !isListed(topics, id)) known.set(id, { dropped: true });
      const target = change.type === 'merge' && !into.has(topic) ? parseTopicId(change.into) : undefined, next = target && resolve(topics, target);
      if (!next || next === id || !isKnown(topics, next)) return;
      for (const [member, old] of into) if (old === id) into.set(member, next);
      into.set(id, next);
      count(topics, next, topics.counts.get(id) ?? 0);
      topics.counts.delete(id);
    }
  }
}

export function bashOwners(topics: PiTopics): Map<string, Owner> {
  const markers = topics.markers.toSorted((a, b) => a.at - b.at), executions = topics.executions.toSorted((a, b) => a.at - b.at), owners = new Map<string, Owner>();
  for (const [index, { at, start = -Infinity, topic, sendId }] of markers.entries()) {
    const execution = executions.findLast(execution => execution.at <= at);
    if (execution && execution.at >= start && execution.at > (markers[index - 1]?.at ?? -Infinity)) owners.set(execution.entry, { topic: resolve(topics, topic), ...(sendId !== undefined && { sendId }) });
  }
  return owners;
}
