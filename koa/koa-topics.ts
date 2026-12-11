import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Topic } from './koa-records.ts';
import { parseTopicId, parseTurnId, parseTopicName, normalizeTopicName, type TopicId, type TurnId, type TopicName } from './records.ts';
import { contentText, isRecord } from './text.ts';

export const TURN = 'koa.turn', TOPIC = 'koa.topic', TURN_TOPIC = 'koa.turn-topic', BASH = 'koa.bash';
export type TurnDetails = { turn: TurnId; origin: { type: 'topic'; topic: TopicId } | { type: 'turn'; turn: TurnId } };
export type TopicEdit = { topic: TopicId; change: { type: 'made' } | { type: 'dropped' } | { type: 'name'; name: TopicName; by: 'user' | 'model' | 'command' } | { type: 'archive'; archived: boolean } | { type: 'merge'; into: TopicId } };
type TopicData = Omit<Topic, 'at' | 'name'> & { naming?: { name: TopicName; by: 'user' | 'model' | 'command' }; creation: 'reserved' | 'explicit'; dropped?: true };
type Turn = TurnDetails & { fallback: TurnId | undefined; move?: TopicId; at: number };
type Data = {
  rows: Map<TopicId, TopicData>;
  turns: Map<TurnId, Turn>;
  merges: Map<TopicId, TopicId>;
  protected: Set<TopicId>;
  bash: { turn: TurnId | undefined; at: number }[];
  pairs: TopicId[];
  firstEntry?: TopicId;
  first?: TopicId;
  current?: TurnId;
  sessionName?: string;
  firstLine?: string;
  firstAt: number;
  firstOwned: boolean;
};
const state = Symbol();
export type Topics = { readonly [state]: Data };
export function noTopics(): Topics {
  return { [state]: { rows: new Map(), turns: new Map(), merges: new Map(), protected: new Set(), bash: [], pairs: [], firstAt: 0, firstOwned: false } };
}

export function turnDetails(value: unknown): TurnDetails | undefined {
  if (!isRecord(value) || !isRecord(value.origin)) return;
  const turn = parseTurnId(value.turn), origin = value.origin;
  if (!turn) return;
  if (origin.type === 'topic') {
    const topic = parseTopicId(origin.topic);
    if (topic) return { turn, origin: { type: 'topic', topic } };
  } else if (origin.type === 'turn') {
    const parent = parseTurnId(origin.turn);
    if (parent) return { turn, origin: { type: 'turn', turn: parent } };
  }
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
    case 'merge': {
      const into = parseTopicId(change.into);
      if (into) return { topic, change: { type: 'merge', into } };
    }
  }
}
export function resolveTopic(topics: Topics, topic: TopicId): TopicId {
  let next: TopicId | undefined;
  while ((next = topics[state].merges.get(topic)) !== undefined) topic = next;
  return topic;
}
function firstExists(data: Data): boolean {
  return data.firstOwned || (data.first !== undefined && data.rows.get(data.first)?.creation === 'explicit') || data.bash.some((message, index) => message.turn === undefined && data.pairs[index] === undefined);
}
function resolver(topics: Topics, first: boolean): (turn: TurnId | undefined) => TopicId | undefined {
  const data = topics[state], memo = new Map<TurnId, TopicId | undefined>();
  const initial = data.first === undefined || !first ? undefined : resolveTopic(topics, data.first);
  return turn => {
    const path = new Set<TurnId>();
    let topic = initial;
    while (turn !== undefined && !path.has(turn)) {
      if (memo.has(turn)) { topic = memo.get(turn); break; }
      path.add(turn);
      const record = data.turns.get(turn);
      if (!record) { topic = undefined; break; }
      if (record.move) { topic = resolveTopic(topics, record.move); break; }
      if (record.origin.type === 'topic') { topic = resolveTopic(topics, record.origin.topic); break; }
      turn = data.turns.has(record.origin.turn) && !path.has(record.origin.turn) ? record.origin.turn : record.fallback;
    }
    for (const id of path) memo.set(id, topic);
    return topic;
  };
}
export function topicOf(topics: Topics, turn: TurnId | undefined): TopicId | undefined {
  return resolver(topics, firstExists(topics[state]))(turn);
}
export function lineage(topics: Topics, turn: TurnId): TurnId[] {
  const seen = new Set<TurnId>();
  while (!seen.has(turn)) {
    seen.add(turn);
    const data = topics[state].turns.get(turn);
    if (!data || data.origin.type !== 'turn') break;
    turn = data.origin.turn;
  }
  return [...seen];
}
export function bashTopic(topics: Topics, index: number): TopicId | undefined {
  const data = topics[state], message = data.bash[index];
  if (!message) return;
  const pair = data.pairs[index];
  return pair === undefined ? topicOf(topics, message.turn) : resolveTopic(topics, pair);
}
export function topicList(topics: Topics): Topic[] {
  const data = topics[state], first = firstExists(data), of = resolver(topics, first);
  const rows = new Map<TopicId, Topic>();
  for (const row of data.rows.values()) {
    if (row.dropped || data.merges.has(row.id) || (row.id === data.first && !first)) continue;
    const name = row.naming?.name ?? (row.id === data.first ? data.sessionName || data.firstLine : undefined);
    rows.set(row.id, { id: row.id, ...(name === undefined ? {} : { name }), archived: row.archived, at: 0, colour: row.colour });
  }
  const touch = (id: TopicId | undefined, at: number) => {
    const row = id === undefined ? undefined : rows.get(id);
    if (row) row.at = Math.max(row.at, at);
  };
  touch(of(undefined), data.firstAt);
  for (const turn of data.turns.values()) touch(of(turn.turn), turn.at);
  data.bash.forEach((message, index) => {
    const pair = data.pairs[index];
    touch(pair === undefined ? of(message.turn) : resolveTopic(topics, pair), message.at);
  });
  return [...rows.values()];
}
export function newestTopic(topics: Topics): TopicId | undefined {
  let newest: Topic | undefined;
  for (const row of topicList(topics)) if (!row.archived && (!newest || row.at >= newest.at)) newest = row;
  return newest?.id;
}
export function nameable(topics: Topics, topic: TopicId): boolean {
  topic = resolveTopic(topics, topic);
  const data = topics[state], row = data.rows.get(topic);
  return !!row && !row.dropped && topic !== data.first && (row.naming === undefined || row.naming.by === 'command');
}
const COLOURS = [0, 1, 2, 3, 4, 5] as const;
function make(data: Data, id: TopicId, creation: 'reserved' | 'explicit'): TopicData {
  let row = data.rows.get(id);
  if (row) { if (creation === 'explicit') row.creation = creation; return row; }
  row = { id, archived: false, creation, colour: COLOURS[data.rows.size % 6] };
  data.rows.set(id, row);
  return row;
}
export function touchTopics(topics: Topics, turn: TurnId | undefined, at: number): void {
  const data = topics[state];
  if (turn === undefined) data.firstAt = Math.max(data.firstAt, at);
  else {
    const record = data.turns.get(turn);
    if (record) record.at = Math.max(record.at, at);
  }
}
export function stepTopics(topics: Topics, entry: SessionEntry): void {
  const data = topics[state];
  data.firstEntry ??= parseTopicId(entry.id);
  if (entry.type === 'custom_message' && entry.customType === TURN) {
    const details = turnDetails(entry.details);
    if (!details || data.turns.has(details.turn)) return;
    if (details.origin.type === 'topic') {
      delete make(data, details.origin.topic, 'explicit').dropped;
      data.protected.add(details.origin.topic);
      data.protected.add(resolveTopic(topics, details.origin.topic));
    }
    data.turns.set(details.turn, { ...details, fallback: data.current, at: 0 });
    data.current = details.turn;
  } else if (entry.type === 'custom') {
    if (entry.customType === TOPIC) {
      const edit = topicEdit(entry.data);
      if (!edit) return;
      if (edit.change.type === 'made') { make(data, edit.topic, 'explicit'); return; }
      if (!data.rows.has(edit.topic)) return;
      const id = resolveTopic(topics, edit.topic), row = data.rows.get(id);
      if (!row || row.dropped) return;
      const change = edit.change;
      switch (change.type) {
        case 'name': row.naming = { name: change.name, by: change.by }; break;
        case 'archive': row.archived = change.archived; break;
        case 'merge': {
          if (data.merges.has(edit.topic)) return;
          const into = resolveTopic(topics, change.into);
          if (id !== into && data.rows.has(into) && !data.rows.get(into)?.dropped) {
            data.merges.set(id, into);
            if (data.protected.has(id)) data.protected.add(into);
          }
          break;
        }
        case 'dropped':
          if (id === data.first || data.protected.has(id)) return;
          row.dropped = true;
      }
    } else if (entry.customType === TURN_TOPIC && isRecord(entry.data)) {
      const turn = parseTurnId(entry.data.turn), topic = parseTopicId(entry.data.topic);
      const record = turn === undefined ? undefined : data.turns.get(turn);
      if (record && topic && data.rows.has(topic) && !data.rows.get(resolveTopic(topics, topic))?.dropped) {
        record.move = topic;
        data.protected.add(resolveTopic(topics, topic));
      }
    } else if (entry.customType === BASH && isRecord(entry.data)) {
      const topic = parseTopicId(entry.data.topic);
      if (topic) {
        data.pairs.push(topic);
        data.protected.add(resolveTopic(topics, topic));
      }
    }
  } else if (entry.type === 'session_info') {
    data.sessionName = entry.name && entry.name !== 'koa' ? entry.name : undefined;
  } else if (entry.type === 'message') {
    const message = entry.message;
    if (data.current === undefined && data.first === undefined && data.firstEntry) {
      data.first = data.firstEntry;
      make(data, data.first, 'reserved');
    }
    if (message.role === 'user' && data.current === undefined && data.firstLine === undefined) data.firstLine = normalizeTopicName(contentText(message.content).split('\n')[0] ?? '').slice(0, 200);
    if (data.current === undefined && (message.role === 'user' || message.role === 'assistant' || message.role === 'toolResult')) data.firstOwned = true;
    if (message.role === 'bashExecution') data.bash.push({ turn: data.current, at: message.timestamp });
    else if (message.role === 'user' || message.role === 'assistant' || message.role === 'toolResult') touchTopics(topics, data.current, message.timestamp);
  }
}
export function foldTopics(branch: readonly SessionEntry[]): Topics {
  const topics = noTopics();
  for (const entry of branch) stepTopics(topics, entry);
  return topics;
}
