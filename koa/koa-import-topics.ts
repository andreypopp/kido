import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { BASH } from './extension/entries.ts';
import { agentDetails } from './koa-delivery.ts';
import { TOPIC_NOTICE, MESSAGE, TOPIC, topicLine } from './koa-topics.ts';
import { normalizeTopicName, parseTopicId, parseTopicName, type TopicId } from './records.ts';
import { isInputForm } from './runs.ts';
import { contentText, isRecord } from './text.ts';

export type MessageKey = { type: 'user' | 'delivery'; at: number; index: number } | { type: 'post'; call: string };
type MessageTopic = (Extract<MessageKey, { index: number }> & { spoken?: true } | { type: 'post'; call: string; message?: string }) & { topic: TopicId; at: number };
type Owner = { topic: TopicId; sendId?: string };
type PiTopics = {
  firstEntry?: TopicId;
  claim?: { entry: string; topic: TopicId; at: number; line?: string };
  sessionName?: string;
  known: Map<TopicId, { dropped: boolean; name?: string }>;
  into: Map<TopicId, TopicId>;
  messages: Map<string, { topic: TopicId; at: number; spoken?: true }>;
  counts: Map<TopicId, number>;
  markers: (Owner & { at: number; start?: number })[];
  executions: { entry: string; at: number }[];
};
export const noPiTopics = (): PiTopics => ({ known: new Map(), into: new Map(), messages: new Map(), counts: new Map(), markers: [], executions: [] });

export const messageKey = (key: MessageKey) => key.type === 'post' ? `post:${key.call}` : `${key.type}:${key.at}:${key.index}`;
export function messageTopicEntry(entry: SessionEntry): MessageTopic | undefined {
  if (entry.type !== 'custom' || entry.customType !== MESSAGE || !isRecord(entry.data)) return;
  const { type, at, index, call, message, spoken } = entry.data, topic = parseTopicId(entry.data.topic);
  if (!topic || typeof at !== 'number' || !Number.isFinite(at)) return;
  if ((type === 'user' || type === 'delivery') && typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) return { type, topic, at, index, ...(type === 'user' && spoken === true && { spoken }) };
  if (type === 'post' && typeof call === 'string' && call) return { type, topic, at, call, ...(typeof message === 'string' && { message }) };
}

const resolve = (topics: PiTopics, topic: TopicId) => topics.into.get(topic) ?? topic;
const isKnown = (topics: PiTopics, topic: TopicId) => topics.known.get(resolve(topics, topic))?.dropped === false;
const count = (topics: PiTopics, topic: TopicId, change: number) => topics.counts.set(topic, (topics.counts.get(topic) ?? 0) + change);
function isListed(topics: PiTopics, topic: TopicId): boolean {
  const id = resolve(topics, topic);
  return isKnown(topics, id) && (!!topics.counts.get(id) || topics.markers.some(marker => resolve(topics, marker.topic) === id) || !!topics.claim && resolve(topics, topics.claim.topic) === id);
}

// koa.topic-notice names its topic in its own text.
export const detailsTopic = (customType: string, details: unknown) => customType !== TOPIC_NOTICE && isRecord(details) ? parseTopicId(details.topic) : undefined;
export function messageLine(topics: PiTopics, key: MessageKey | undefined, own?: TopicId): { line?: string; spoken?: true } {
  const message = key && topics.messages.get(messageKey(key)), topic = own ?? message?.topic, spoken = message?.spoken;
  if (!topic) return {};
  const id = resolve(topics, topic), row = topics.known.get(id), { claim, sessionName } = topics;
  return { ...(spoken && { spoken }), line: topicLine({ id, spoken, name: row?.dropped ? undefined : row?.name ?? ((id === claim?.topic ? sessionName ?? claim.line : undefined) || undefined) }) };
}

function claimed(entry: SessionEntry): { at: number; text?: string } | undefined {
  if (entry.type === 'message') {
    const { message } = entry;
    return message.role === 'user' ? { at: message.timestamp, text: contentText(message.content ?? '') } : message.role === 'assistant' ? { at: message.timestamp } : undefined;
  }
  if (entry.type !== 'custom_message' || !entry.display) return;
  const details = agentDetails(entry.details);
  return details && !details.topic && isInputForm(details.inbound.form) ? { at: Date.parse(entry.timestamp), text: details.body } : undefined;
}

export function stepPiTopics(topics: PiTopics, entry: SessionEntry): void {
  topics.firstEntry ??= parseTopicId(entry.id);
  const { known, into, firstEntry } = topics, claiming = claimed(entry);
  if (claiming && firstEntry && !topics.markers.length && ![...topics.counts].some(([topic, messages]) => messages && isKnown(topics, topic))) {
    const { claim } = topics;
    topics.claim = { entry: entry.id, topic: firstEntry, ...claim, at: Math.max(claim?.at ?? claiming.at, claiming.at),
      line: claim?.line ?? (claiming.text === undefined ? undefined : normalizeTopicName(claiming.text.split('\n')[0] ?? '').slice(0, 200)) };
    if (!known.has(firstEntry)) known.set(firstEntry, { dropped: false });
  }
  if (entry.type === 'message' && entry.message.role === 'bashExecution') topics.executions.push({ entry: entry.id, at: entry.message.timestamp });
  if (entry.type === 'session_info') topics.sessionName = entry.name && entry.name !== 'koa' ? entry.name : undefined;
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
      if (change.type === 'made') { known.set(topic, { ...known.get(topic), dropped: false }); return; }
      const id = resolve(topics, topic), row = known.get(id);
      if (!row || row.dropped) return;
      if (change.type === 'dropped' && !isListed(topics, id)) row.dropped = true;
      if (change.type === 'name' && ['user', 'model', 'command'].includes(String(change.by))) row.name = parseTopicName(change.name) ?? row.name;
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
    if (execution && execution.at >= start && execution.at > (markers[index - 1]?.at ?? -Infinity)) owners.set(execution.entry, { topic, ...(sendId !== undefined && { sendId }) });
  }
  return owners;
}
