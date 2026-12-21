import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Topic } from '../koa-records.ts';
import { parseTopicId, parseTopicName, normalizeTopicName, type TopicId, type TopicName } from '../records.ts';
import { contentText, isRecord } from '../text.ts';

export const MESSAGE = 'koa.message', TOPIC = 'koa.topic', BASH = 'koa.bash';
type MessageTopic = { topic: TopicId; at: number } & ({ type: 'user'; index: number } | { type: 'post'; call: string });
export type TopicEdit = { topic: TopicId; change: { type: 'made' } | { type: 'dropped' } | { type: 'name'; name: TopicName; by: 'user' | 'model' | 'command' } | { type: 'archive'; archived: boolean } | { type: 'merge'; into: TopicId } };
type TopicData = Omit<Topic, 'at' | 'name'> & { naming?: { name: TopicName; by: 'user' | 'model' | 'command' }; dropped?: true };
type Data = {
  rows: Map<TopicId, TopicData>;
  messages: Map<string, MessageTopic>;
  users: Map<number, number>;
  merges: Map<TopicId, TopicId>;
  aliases: Map<string, TopicId>;
  receivers: Map<TopicId, TopicId>;
  bash: number[];
  pairs: { at: number; topic: TopicId; start?: number }[];
  firstEntry?: TopicId;
  first?: TopicId;
  sessionName?: string;
  firstLine?: string;
  firstAt?: number;
};
const topicName = (data: Data, row: TopicData): string | undefined => row.naming?.name ?? (row.id === data.first ? data.sessionName || data.firstLine : undefined);
const state = Symbol();
export type Topics = { readonly [state]: Data };
export function noTopics(): Topics {
  return { [state]: { rows: new Map(), messages: new Map(), users: new Map(), merges: new Map(), aliases: new Map(), receivers: new Map(), bash: [], pairs: [] } };
}
type MessageKey = { type: 'user'; at: number; index: number } | { type: 'post'; call: string };
const messageKey = (message: MessageKey) => message.type === 'user' ? `user:${message.at}:${message.index}` : `post:${message.call}`;
export function messageTopic(topics: Topics, at: number, index: number): TopicId | undefined {
  const message = topics[state].messages.get(messageKey({ type: 'user', at, index }));
  return message && resolveTopic(topics, message.topic);
}
export function postMessage(topics: Topics, call: string): { topic: TopicId; at: number } | undefined {
  const message = topics[state].messages.get(messageKey({ type: 'post', call }));
  return message && { topic: resolveTopic(topics, message.topic), at: message.at };
}
export function userCount(topics: Topics, at: number): number { return topics[state].users.get(at) ?? 0; }
function messageDetails(value: unknown): MessageTopic | undefined {
  if (!isRecord(value) || typeof value.at !== 'number' || !Number.isFinite(value.at)) return;
  const topic = parseTopicId(value.topic);
  if (!topic) return;
  if (value.type === 'user' && typeof value.index === 'number' && Number.isSafeInteger(value.index) && value.index >= 0) return { type: 'user', topic, at: value.at, index: value.index };
  if (value.type === 'post' && typeof value.call === 'string' && value.call) return { type: 'post', topic, at: value.at, call: value.call };
}
function topicEdit(value: unknown): TopicEdit | undefined {
  if (!isRecord(value) || !isRecord(value.change)) return;
  const topic = parseTopicId(value.topic), change = value.change;
  if (!topic) return;
  switch (change.type) {
    case 'made': case 'dropped': return { topic, change: { type: change.type } };
    case 'name': {
      const name = parseTopicName(change.name), by = change.by;
      if (name && (by === 'user' || by === 'model' || by === 'command')) return { topic, change: { type: 'name', name, by } };
      break;
    }
    case 'archive': if (typeof change.archived === 'boolean') return { topic, change: { type: 'archive', archived: change.archived } }; break;
    case 'merge': { const into = parseTopicId(change.into); if (into) return { topic, change: { type: 'merge', into } }; }
  }
}
export function resolveTopic(topics: Topics, topic: TopicId): TopicId {
  let next: TopicId | undefined;
  while ((next = topics[state].merges.get(topic)) !== undefined) topic = next;
  return topic;
}
export function firstTopic(topics: Topics, keep?: ReadonlySet<TopicId>): TopicId | undefined {
  const visible = new Set(topicList(topics, keep).map(row => row.id));
  for (const row of topics[state].rows.values()) { const id = resolveTopic(topics, row.id); if (!row.dropped && visible.has(id)) return id; }
}
export function topicList(topics: Topics, keep: ReadonlySet<TopicId> = new Set()): Topic[] {
  const { rows, occupied } = topicRows(topics);
  for (const id of keep) occupied.add(resolveTopic(topics, id));
  return rows.filter(row => occupied.has(row.id));
}
function topicRows(topics: Topics): { rows: Topic[]; occupied: Set<TopicId> } {
  const data = topics[state], rows = new Map<TopicId, Topic>(), occupied = new Set<TopicId>();
  for (const row of data.rows.values()) {
    if (row.dropped || data.merges.has(row.id)) continue;
    const name = topicName(data, row);
    rows.set(row.id, { id: row.id, ...(name === undefined ? {} : { name }), archived: row.archived, colour: row.colour });
  }
  const touch = (id: TopicId | undefined, at?: number) => {
    if (id === undefined) return;
    occupied.add(id);
    const row = rows.get(id);
    if (row && at !== undefined) row.at = Math.max(row.at ?? at, at);
  };
  if (data.first) touch(resolveTopic(topics, data.first), data.firstAt);
  for (const message of data.messages.values()) touch(resolveTopic(topics, message.topic), message.at);
  let previous: number | undefined;
  for (const pair of data.pairs.toSorted((a, b) => a.at - b.at)) {
    const id = resolveTopic(topics, pair.topic);
    touch(id);
    const candidates = data.bash.filter(time => (previous === undefined || time > previous) && time <= pair.at
      && (pair.start === undefined || time >= pair.start));
    if (candidates.length) touch(id, Math.max(...candidates));
    previous = pair.at;
  }
  return { rows: [...rows.values()], occupied };
}
export function hasTopic(topics: Topics, topic: TopicId): boolean {
  const row = topics[state].rows.get(resolveTopic(topics, topic));
  return row !== undefined && !row.dropped;
}
const COLOURS = [0, 1, 2, 3, 4, 5] as const;
function make(data: Data, id: TopicId): TopicData {
  let row = data.rows.get(id);
  if (row) return row;
  row = { id, archived: false, colour: COLOURS[data.rows.size % 6] };
  data.rows.set(id, row);
  return row;
}
export function stepTopics(topics: Topics, entry: SessionEntry): void {
  const data = topics[state];
  data.firstEntry ??= parseTopicId(entry.id);
  if (entry.type === 'custom') {
    if (entry.customType === TOPIC) {
      const edit = topicEdit(entry.data);
      if (!edit) return;
      if (edit.change.type === 'made') { delete make(data, edit.topic).dropped; return; }
      const id = resolveTopic(topics, edit.topic), row = data.rows.get(id);
      if (!row || row.dropped) return;
      const change = edit.change;
      switch (change.type) {
        case 'name': {
          const old = topicName(data, row);
          if (old !== undefined && normalizeTopicName(old).toLowerCase() !== normalizeTopicName(change.name).toLowerCase()) data.aliases.set(normalizeTopicName(old).toLowerCase(), id);
          row.naming = { name: change.name, by: change.by }; break;
        }
        case 'archive': row.archived = change.archived; break;
        case 'merge': {
          if (data.merges.has(edit.topic)) return;
          const into = resolveTopic(topics, change.into);
          if (id !== into && hasTopic(topics, into)) {
            const name = topicName(data, row);
            if (name !== undefined) data.aliases.set(normalizeTopicName(name).toLowerCase(), id);
            data.merges.set(id, into);
          }
          break;
        }
        case 'dropped': if (!topicList(topics).some(topic => topic.id === id)) row.dropped = true;
      }
    } else if (entry.customType === MESSAGE) {
      const message = messageDetails(entry.data);
      if (!message) return;
      const key = messageKey(message), previous = data.messages.get(key);
      if (previous && resolveTopic(topics, previous.topic) !== resolveTopic(topics, message.topic)) data.receivers.set(resolveTopic(topics, previous.topic), resolveTopic(topics, message.topic));
      data.messages.set(key, message);
    } else if (entry.customType === BASH && isRecord(entry.data)) {
      const topic = parseTopicId(entry.data.topic);
      const at = Date.parse(entry.timestamp);
      const { start } = entry.data;
      if (topic && Number.isFinite(at)) data.pairs.push({ at, topic, start: typeof start === 'number' && Number.isFinite(start) && start <= at ? start : undefined });
    }
  } else if (entry.type === 'custom_message' && entry.display && isRecord(entry.details) && !parseTopicId(entry.details.topic)
    && isRecord(entry.details.inbound) && (entry.details.inbound.form === 'message' || entry.details.inbound.form === 'steer') && typeof entry.details.body === 'string') {
    claim(Date.parse(entry.timestamp), entry.details.body);
  } else if (entry.type === 'session_info') {
    data.sessionName = entry.name && entry.name !== 'koa' ? entry.name : undefined;
  } else if (entry.type === 'message') {
    const message = entry.message;
    if (message.role === 'user') data.users.set(message.timestamp, userCount(topics, message.timestamp) + 1);
    if (message.role === 'user') claim(message.timestamp, contentText(message.content));
    if (message.role === 'assistant') claim(message.timestamp);
    if (message.role === 'bashExecution') data.bash.push(message.timestamp);
  }
  function claim(at: number, text?: string) {
    if (data.pairs.length || [...data.messages.values()].some(message => hasTopic(topics, message.topic)) || !data.firstEntry) return;
    data.first ??= data.firstEntry;
    make(data, data.first);
    if (text !== undefined) data.firstLine ??= normalizeTopicName(text.split('\n')[0] ?? '').slice(0, 200);
    data.firstAt = Math.max(data.firstAt ?? at, at);
  }
}
export function foldTopics(branch: readonly SessionEntry[]): Topics {
  const topics = noTopics();
  for (const entry of branch) stepTopics(topics, entry);
  return topics;
}
