import type { Context } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Topic } from './koa-records.ts';
import { parseTopicId, parseTopicName, normalizeTopicName, type TopicId, type TopicName } from './records.ts';
import { contentText, isRecord, utf8Prefix } from './text.ts';
import { adjustWeight, seek, setKey, weights, type Order } from './seq-index.ts';

export const MESSAGE = 'koa.message', TOPIC = 'koa.topic', BASH = 'koa.bash';
type MessageTopic = { topic: TopicId; at: number } & ({ type: 'user'; index: number } | { type: 'post'; call: string });
export type TopicEdit = { topic: TopicId; change: { type: 'made' } | { type: 'dropped' } | { type: 'name'; name: TopicName; by: 'user' | 'model' | 'command' } | { type: 'archive'; archived: boolean } | { type: 'merge'; into: TopicId } };
export type TopicChange = { type: 'message'; key: MessageKey } | { type: 'bash'; index: number } | { type: 'listing'; topic: TopicId } | { type: 'archive'; topic: TopicId } | { type: 'merge'; source: TopicId; target: TopicId };
type TopicData = Omit<Topic, 'at' | 'name' | 'record'> & { position: number; naming?: { name: TopicName; by: 'user' | 'model' | 'command' }; dropped?: true };
type Contributions = { messages: number; pairs: number; order: Order };
type Data = {
  rows: Map<TopicId, TopicData>;
  messages: Map<string, MessageTopic>;
  users: Map<number, number>;
  merges: Map<TopicId, TopicId>;
  members: Map<TopicId, Set<TopicId>>;
  contributions: Map<TopicId, Contributions>;
  knownMessages: number;
  positions: TopicData[];
  firstPositions: Order;
  sink?: (changes: readonly TopicChange[]) => void;
  aliases: Map<string, TopicId>;
  names: Map<string, Set<TopicId>>;
  receivers: Map<TopicId, TopicId>;
  bash: number[];
  pairs: { topic: TopicId; sendId?: string }[];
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
  return { [state]: { rows: new Map(), messages: new Map(), users: new Map(), merges: new Map(), members: new Map(), contributions: new Map(), knownMessages: 0, positions: [], firstPositions: {}, aliases: new Map(), names: new Map(), receivers: new Map(), bash: [], pairs: [] } };
}
type MessageKey = { type: 'user'; at: number; index: number } | { type: 'post'; call: string };
export const messageKey = (message: MessageKey) => message.type === 'user' ? `user:${message.at}:${message.index}` : `post:${message.call}`;
export function messageTopic(topics: Topics, at: number, index: number): TopicId | undefined {
  const message = topics[state].messages.get(messageKey({ type: 'user', at, index }));
  return message && resolveTopic(topics, message.topic);
}
export function postMessage(topics: Topics, call: string): { topic: TopicId; at: number } | undefined {
  const message = topics[state].messages.get(messageKey({ type: 'post', call }));
  return message && { topic: resolveTopic(topics, message.topic), at: message.at };
}
export function userCount(topics: Topics, at: number): number { return topics[state].users.get(at) ?? 0; }
export function messageTopicEntry(entry: SessionEntry): MessageTopic | undefined {
  if (entry.type !== 'custom' || entry.customType !== MESSAGE) return;
  const value = entry.data;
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
  return topics[state].merges.get(topic) ?? topic;
}
export function topicSnapshot(topics: Topics, queued: ReadonlyMap<TopicId, number> = new Map(), kept: ReadonlySet<TopicId> = new Set()) {
  const keep = new Set([...queued.keys(), ...kept]);
  const rows = topicList(topics, keep), visible = new Set(rows.map(row => row.id));
  for (const row of rows) {
    const at = queued.get(row.id);
    if (at !== undefined) row.at = Math.max(row.at ?? at, at);
  }
  const data = topics[state], edges = new Map(data.merges), result: [TopicId, TopicId][] = [];
  for (const [from, into] of data.receivers) if (!visible.has(from) && !edges.has(from)) edges.set(from, into);
  for (const from of edges.keys()) {
    let into = from;
    const path = new Set<TopicId>();
    while (!path.has(into)) { const next = edges.get(into); if (next === undefined) break; path.add(into); into = next; }
    if (!path.has(into)) result.push([from, into]);
  }
  let position = data.firstPositions.root?.first;
  for (const keptId of keep) {
    const id = resolveTopic(topics, keptId);
    if (!visible.has(id)) continue;
    for (const member of [id, ...data.members.get(id) ?? []]) {
      const row = data.rows.get(member);
      if (row && !row.dropped && (position === undefined || row.position < position)) position = row.position;
    }
  }
  return { topics: rows, merged: result, first: position === undefined ? undefined : resolveTopic(topics, data.positions[position].id) };
}
export function firstTopic(topics: Topics): TopicId | undefined {
  const data = topics[state], first = data.firstPositions.root?.first;
  return first === undefined ? undefined : resolveTopic(topics, data.positions[first].id);
}
export function pairedBashTopic(topics: Topics, index: number): { topic: TopicId; sendId?: string } | undefined {
  const pair = topics[state].pairs[index];
  return pair && { ...pair, topic: resolveTopic(topics, pair.topic) };
}
export function topicList(topics: Topics, keep: ReadonlySet<TopicId> = new Set()): Topic[] {
  const { rows, occupied } = topicRows(topics);
  for (const id of keep) occupied.add(resolveTopic(topics, id));
  return rows.filter(row => occupied.has(row.id));
}
export function allTopics(topics: Topics): Topic[] { return topicRows(topics).rows; }
export function topicPosition(topics: Topics, id: TopicId): number | undefined { return topics[state].rows.get(id)?.position; }
export function topicAt(topics: Topics, position: number): TopicId | undefined {
  const row = topics[state].positions[position];
  if (row && !row.dropped && !row.archived && !topics[state].merges.has(row.id)) return row.id;
}
export function topicRow(topics: Topics, resolved: TopicId): Topic | undefined {
  const data = topics[state], row = data.rows.get(resolved);
  if (!row || row.dropped || data.merges.has(resolved)) return;
  const name = topicName(data, row), times = data.contributions.get(resolved)?.order;
  const explicit = times && seek(times, Infinity, 'previous');
  const implicit = data.first && resolveTopic(topics, data.first) === resolved ? data.firstAt : undefined;
  const at = explicit === undefined ? implicit : implicit === undefined ? explicit : Math.max(explicit, implicit);
  return { id: resolved, ...(name === undefined ? {} : { name }), archived: row.archived, colour: row.colour, ...(at === undefined ? {} : { at }) };
}
function topicRows(topics: Topics): { rows: Topic[]; occupied: Set<TopicId> } {
  const rows: Topic[] = [], occupied = new Set<TopicId>();
  for (const id of topics[state].rows.keys()) {
    const row = topicRow(topics, id);
    if (!row) continue;
    rows.push(row);
    if (topicListing(topics, id) !== 'unlisted') occupied.add(id);
  }
  return { rows, occupied };
}
export function hasTopic(topics: Topics, topic: TopicId): boolean {
  const row = topics[state].rows.get(resolveTopic(topics, topic));
  return row !== undefined && !row.dropped;
}
export function nameable(topics: Topics, topic: TopicId): boolean {
  topic = resolveTopic(topics, topic);
  const data = topics[state], row = data.rows.get(topic);
  return !!row && !row.dropped && topic !== data.first && (row.naming === undefined || row.naming.by === 'command');
}
const COLOURS = [0, 1, 2, 3, 4, 5] as const;
function make(data: Data, id: TopicId): TopicData {
  let row = data.rows.get(id);
  if (row) return row;
  row = { id, archived: false, position: data.positions.length, colour: COLOURS[data.rows.size % 6] };
  data.positions.push(row); data.rows.set(id, row);
  return row;
}
export function topicListing(topics: Topics, resolved: TopicId): 'unlisted' | 'archived' | 'live' {
  const data = topics[state], row = data.rows.get(resolved), occupation = data.contributions.get(resolved);
  if (!row || row.dropped || data.merges.has(resolved) || !occupation?.messages && !occupation?.pairs && !(data.first && resolveTopic(topics, data.first) === resolved)) return 'unlisted';
  return row.archived ? 'archived' : 'live';
}
export function watchTopics(topics: Topics, sink?: (changes: readonly TopicChange[]) => void): void { topics[state].sink = sink; }
const nameKey = (name: string) => normalizeTopicName(name).toLowerCase();
function indexedName(data: Data, id: TopicId): string | undefined {
  const row = data.rows.get(id), name = row && !row.dropped && !data.merges.has(id) ? topicName(data, row) : undefined;
  return name && nameKey(name) || undefined;
}
function reindexName(data: Data, id: TopicId, before: string | undefined) {
  const after = indexedName(data, id);
  if (before === after) return;
  if (before) {
    const ids = data.names.get(before);
    ids?.delete(id);
    if (!ids?.size) data.names.delete(before);
  }
  if (after) {
    let ids = data.names.get(after);
    if (!ids) data.names.set(after, ids = new Set());
    ids.add(id);
  }
}
function contributors(data: Data, id: TopicId): Contributions {
  let value = data.contributions.get(id);
  if (!value) data.contributions.set(id, value = { messages: 0, pairs: 0, order: {} });
  return value;
}
export function stepTopics(topics: Topics, entry: SessionEntry): void {
  const data = topics[state], changes: TopicChange[] = [];
  const touched = new Map<TopicId, { listing: ReturnType<typeof topicListing>; name?: { before: string | undefined } }>();
  const touch = (id: TopicId, name = false) => {
    let row = touched.get(id);
    if (!row) touched.set(id, row = { listing: topicListing(topics, id) });
    if (name) row.name ??= { before: indexedName(data, id) };
    return row.name?.before;
  };
  apply();
  for (const [id, { listing: before, name }] of touched) {
    if (name) reindexName(data, id, name.before);
    const after = topicListing(topics, id), row = data.rows.get(id);
    const listingChanged = (before === 'unlisted') !== (after === 'unlisted');
    if (row && (listingChanged || data.merges.has(id))) setKey(data.firstPositions, row.position, !row.dropped && topicListing(topics, resolveTopic(topics, id)) !== 'unlisted' ? 0 : undefined);
    if (listingChanged) for (const member of data.members.get(id) ?? []) {
      const row = data.rows.get(member);
      if (row) setKey(data.firstPositions, row.position, !row.dropped && after !== 'unlisted' ? 0 : undefined);
    }
    if (before !== after) changes.push({ type: listingChanged ? 'listing' : 'archive', topic: id });
  }
  if (changes.length) data.sink?.(changes);
  function apply() {
  data.firstEntry ??= parseTopicId(entry.id);
  if (entry.type === 'custom') {
    if (entry.customType === TOPIC) {
      const edit = topicEdit(entry.data);
      if (!edit) return;
      if (edit.change.type === 'made') {
        touch(edit.topic, true);
        if (!hasTopic(topics, edit.topic) && !data.merges.has(edit.topic)) data.knownMessages += data.contributions.get(edit.topic)?.messages ?? 0;
        delete make(data, edit.topic).dropped; return;
      }
      const id = resolveTopic(topics, edit.topic), row = data.rows.get(id);
      if (!row || row.dropped) return;
      const change = edit.change;
      switch (change.type) {
        case 'name': {
          const old = touch(id, true);
          if (old && old !== nameKey(change.name)) data.aliases.set(old, id);
          row.naming = { name: change.name, by: change.by }; break;
        }
        case 'archive': touch(id); row.archived = change.archived; break;
        case 'merge': {
          if (data.merges.has(edit.topic)) return;
          const into = resolveTopic(topics, change.into);
          if (id !== into && hasTopic(topics, into)) {
            const name = touch(id, true);
            if (name) data.aliases.set(name, id);
            touch(into);
            let members = data.members.get(into);
            if (!members) data.members.set(into, members = new Set());
            for (const member of [id, ...data.members.get(id) ?? []]) { data.merges.set(member, into); members.add(member); touch(member); }
            data.members.delete(id);
            const source = data.contributions.get(id);
            if (source) {
              const target = contributors(data, into);
              target.messages += source.messages;
              target.pairs += source.pairs;
              for (const [at, count] of weights(source.order)) adjustWeight(target.order, at, count);
              data.contributions.delete(id);
            }
            changes.push({ type: 'merge', source: id, target: into });
          }
          break;
        }
        case 'dropped': if (topicListing(topics, id) === 'unlisted') {
          touch(id, true); row.dropped = true;
        }
      }
    } else if (entry.customType === MESSAGE) {
      const message = messageTopicEntry(entry);
      if (!message) return;
      const key = messageKey(message), previous = data.messages.get(key);
      if (previous?.topic === message.topic && previous.at === message.at) return;
      const target = resolveTopic(topics, message.topic);
      touch(target);
      if (previous) {
        const source = resolveTopic(topics, previous.topic), value = contributors(data, source);
        touch(source);
        if (source !== target) data.receivers.set(source, target);
        value.messages--; adjustWeight(value.order, previous.at, -1);
        if (hasTopic(topics, source)) data.knownMessages--;
      }
      const value = contributors(data, target);
      value.messages++; adjustWeight(value.order, message.at, 1);
      if (hasTopic(topics, target)) data.knownMessages++;
      data.messages.set(key, message);
      if (!previous || target !== resolveTopic(topics, previous.topic)) changes.push({ type: 'message', key: message });
    } else if (entry.customType === BASH && isRecord(entry.data)) {
      const topic = parseTopicId(entry.data.topic);
      if (topic) {
        const index = data.pairs.length, id = resolveTopic(topics, topic), at = data.bash[index], value = contributors(data, id);
        touch(id); value.pairs++;
        if (at !== undefined) { adjustWeight(value.order, at, 1); changes.push({ type: 'bash', index }); }
        data.pairs.push({ topic, ...(typeof entry.data.sendId === 'string' ? { sendId: entry.data.sendId } : {}) });
      }
    }
  } else if (entry.type === 'session_info') {
    if (data.first) touch(data.first, true);
    data.sessionName = entry.name && entry.name !== 'koa' ? entry.name : undefined;
  } else if (entry.type === 'message') {
    const message = entry.message;
    if (message.role === 'user') data.users.set(message.timestamp, userCount(topics, message.timestamp) + 1);
    if ((message.role === 'user' || message.role === 'assistant' || message.role === 'bashExecution') && !data.pairs.length && !data.knownMessages && data.firstEntry) {
      const first = data.first ?? data.firstEntry;
      touch(resolveTopic(topics, first)); touch(first, true);
      data.first = first;
      if (!data.rows.has(data.first)) data.knownMessages += data.contributions.get(data.first)?.messages ?? 0;
      make(data, data.first);
      if (message.role === 'user') data.firstLine ??= normalizeTopicName(contentText(message.content).split('\n')[0] ?? '').slice(0, 200);
      data.firstAt = Math.max(data.firstAt ?? message.timestamp, message.timestamp);
    }
    if (message.role === 'bashExecution') {
      const pair = pairedBashTopic(topics, data.bash.length);
      if (pair) adjustWeight(contributors(data, pair.topic).order, message.timestamp, 1);
      data.bash.push(message.timestamp);
    }
  }
  }
}
export function foldTopics(branch: readonly SessionEntry[]): Topics {
  const topics = noTopics();
  for (const entry of branch) stepTopics(topics, entry);
  return topics;
}
type TopicRef = { type: 'known'; topic: TopicId } | { type: 'new'; name: TopicName } | { type: 'unknown' } | { type: 'ambiguous' };
export function resolveTopicRef(topics: Topics, text: string): TopicRef {
  const id = parseTopicId(text);
  if (id && hasTopic(topics, id)) return { type: 'known', topic: resolveTopic(topics, id) };
  const name = parseTopicName(text);
  const data = topics[state], normalized = name && nameKey(name);
  const matching = normalized ? data.names.get(normalized) : undefined;
  if (matching && matching.size > 1) return { type: 'ambiguous' };
  if (matching) for (const topic of matching) return { type: 'known', topic };
  const alias = normalized ? data.aliases.get(normalized) : undefined;
  if (alias !== undefined && hasTopic(topics, alias)) return { type: 'known', topic: resolveTopic(topics, alias) };
  return !id && name ? { type: 'new', name } : { type: 'unknown' };
}
export function topicLabel(topics: Topics, id: TopicId): string {
  const topic = resolveTopic(topics, id), data = topics[state], candidate = data.rows.get(topic), row = candidate?.dropped ? undefined : candidate;
  const name = row && topicName(data, row);
  return `topic ${topic}: ${name ?? 'New topic'}${row?.archived ? ' (archived)' : ''}`;
}

export type Small = { complete(context: Context, signal: AbortSignal): Promise<string> };
function answerLine(reply: string): string {
  const line = (reply.split('\n').map(line => line.trim()).find(Boolean) ?? '').replace(/\.$/, '').trim();
  return (/^\[topic: ([^\]]*)\]$/.exec(line)?.[1] ?? line).replace(/^\[(.*)\]$/, '$1').replace(/^(["'`*]+)(.*)\1$/, '$2').replace(/^(?:topic:\s*)?#?/i, '').replace(/\.$/, '').trim();
}
export function parseTopicAnswer(reply: string): TopicName | undefined {
  const words = normalizeTopicName(answerLine(reply)).split(' ');
  while (words.length > 1 && words.join(' ').length > 200) words.pop();
  return parseTopicName(words.join(' '));
}
async function completeSmall(small: Small, context: Context, signal: AbortSignal, deadlineMs: number): Promise<string> {
  const timeout = new AbortController(), combined = AbortSignal.any([signal, timeout.signal]);
  combined.throwIfAborted();
  const timer = setTimeout(() => timeout.abort(Error('Topic model timed out')), deadlineMs);
  let cancel = () => {};
  const aborted = new Promise<never>((_resolve, reject) => { cancel = () => reject(combined.reason); combined.addEventListener('abort', cancel, { once: true }); });
  try { return await Promise.race([small.complete(context, combined), aborted]); }
  finally { clearTimeout(timer); combined.removeEventListener('abort', cancel); }
}
export async function nameTopic(small: Small, text: string, signal: AbortSignal, deadlineMs: number): Promise<TopicName> {
  const reply = await completeSmall(small, { systemPrompt: 'Name this subject as a short, clear topic of 2 to 6 words and at most 60 characters, without a final period. Answer with the topic name and nothing else.', messages: [{ role: 'user', content: utf8Prefix(text, 2000), timestamp: Date.now() }] }, signal, deadlineMs);
  signal.throwIfAborted();
  const name = parseTopicAnswer(reply);
  if (!name) throw Error('Invalid topic name: ' + JSON.stringify(utf8Prefix(reply, 200)));
  return name;
}
