import type { Context } from '@earendil-works/pi-ai';
import type { Item } from './koa-records.ts';
import { relationWords, type Relation, type AgentRef } from './records.ts';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { newestTopic, type Topic, type QueuedPrompt, type HeldPrompt } from './koa-records.ts';
import { parseTopicId, parseTurnId, parseTopicName, normalizeTopicName, type TopicId, type TurnId, type TopicName } from './records.ts';
import { contentText, isRecord, cleanLine, utf8Prefix } from './text.ts';

export const TURN = 'koa.turn', TOPIC = 'koa.topic', TURN_TOPIC = 'koa.turn-topic', BASH = 'koa.bash';
export type TurnDetails = { turn: TurnId; origin: { type: 'topic'; topic: TopicId } | { type: 'turn'; turn: TurnId } };
export type TopicEdit = { topic: TopicId; change: { type: 'made' } | { type: 'dropped' } | { type: 'name'; name: TopicName; by: 'user' | 'model' | 'command' } | { type: 'archive'; archived: boolean } | { type: 'merge'; into: TopicId } };
type TopicData = Omit<Topic, 'at' | 'name'> & { naming?: { name: TopicName; by: 'user' | 'model' | 'command' }; creation: 'reserved' | 'explicit'; dropped?: true };
type Turn = TurnDetails & { fallback: TurnId | undefined; move?: TopicId; at: number };
type Data = {
  rows: Map<TopicId, TopicData>;
  turns: Map<TurnId, Turn>;
  merges: Map<TopicId, TopicId>;
  receivers: Map<TopicId, TopicId>;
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
  return { [state]: { rows: new Map(), turns: new Map(), merges: new Map(), receivers: new Map(), protected: new Set(), bash: [], pairs: [], firstAt: 0, firstOwned: false } };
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
export function topicSnapshot(topics: Topics, keep: ReadonlySet<TopicId>) {
  const rows = topicList(topics, keep), visible = new Set(rows.map(row => row.id));
  const data = topics[state], edges = new Map(data.merges), result: [TopicId, TopicId][] = [];
  for (const [from, into] of data.receivers) if (!visible.has(from) && !edges.has(from)) edges.set(from, into);
  const memo = new Map<TopicId, TopicId | undefined>();
  for (const from of edges.keys()) {
    let into: TopicId | undefined = from;
    const path = new Set<TopicId>();
    for (;;) {
      if (memo.has(into)) { into = memo.get(into); break; }
      if (path.has(into)) { into = undefined; break; }
      const next = edges.get(into); if (next === undefined) break;
      path.add(into); into = next;
    }
    for (const id of path) memo.set(id, into);
    if (into !== undefined) result.push([from, into]);
  }
  return { topics: rows, merged: result, first: firstVisible(topics, visible) };
}
export function firstTopic(topics: Topics, keep?: ReadonlySet<TopicId>): TopicId | undefined {
  return firstVisible(topics, new Set(topicList(topics, keep).map(row => row.id)));
}
function firstVisible(topics: Topics, visible: ReadonlySet<TopicId>): TopicId | undefined {
  for (const row of topics[state].rows.values()) { const id = resolveTopic(topics, row.id); if (!row.dropped && visible.has(id)) return id; }
}
function firstExists(data: Data): boolean {
  return data.firstOwned || (data.first !== undefined && data.rows.get(data.first)?.creation === 'explicit') || data.bash.some((message, index) => message.turn === undefined && data.pairs[index] === undefined);
}
function ancestor(data: Data, record: Turn, path: ReadonlySet<TurnId>): TurnId | undefined {
  if (record.move || record.origin.type === 'topic') return undefined;
  return data.turns.has(record.origin.turn) && !path.has(record.origin.turn) ? record.origin.turn : record.fallback;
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
      turn = ancestor(data, record, path);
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
export function movedTurns(topics: Topics, target: TurnId): TurnId[] {
  const data = topics[state];
  if (!data.turns.has(target)) return [];
  const memo = new Map<TurnId, boolean>([[target, true]]);
  return [...data.turns.keys()].filter(turn => {
    let current: TurnId | undefined = turn, reaches = false, cyclic = false;
    const path = new Set<TurnId>();
    while (current !== undefined && !path.has(current)) {
      const known = memo.get(current);
      if (known !== undefined) { reaches = known; break; }
      path.add(current);
      const record = data.turns.get(current);
      if (!record) break;
      if (!record.move && record.origin.type === 'turn' && data.turns.has(record.origin.turn) && path.has(record.origin.turn)) cyclic = true;
      current = ancestor(data, record, path);
    }
    if (current !== undefined && path.has(current)) cyclic = true;
    if (!cyclic) for (const id of path) memo.set(id, reaches);
    return reaches;
  });
}
export function pairedBashTopic(topics: Topics, index: number): TopicId | undefined {
  const pair = topics[state].pairs[index];
  return pair === undefined ? undefined : resolveTopic(topics, pair);
}
export function bashTopic(topics: Topics, index: number): TopicId | undefined {
  const data = topics[state], message = data.bash[index];
  if (!message) return;
  return pairedBashTopic(topics, index) ?? topicOf(topics, message.turn);
}
export function topicList(topics: Topics, keep: ReadonlySet<TopicId> = new Set()): Topic[] {
  const { rows, occupied } = topicRows(topics);
  for (const id of keep) occupied.add(resolveTopic(topics, id));
  return rows.filter(row => occupied.has(row.id));
}
export function allTopics(topics: Topics): Topic[] {
  return topicRows(topics).rows;
}
function topicRows(topics: Topics): { rows: Topic[]; occupied: Set<TopicId> } {
  const data = topics[state], first = firstExists(data), of = resolver(topics, first);
  const rows = new Map<TopicId, Topic>(), occupied = new Set<TopicId>();
  for (const row of data.rows.values()) {
    if (row.dropped || data.merges.has(row.id) || (row.id === data.first && !first)) continue;
    const name = row.naming?.name ?? (row.id === data.first ? data.sessionName || data.firstLine : undefined);
    rows.set(row.id, { id: row.id, ...(name === undefined ? {} : { name }), archived: row.archived, at: 0, colour: row.colour });
  }
  const touch = (id: TopicId | undefined, at: number) => {
    if (id !== undefined) occupied.add(id);
    const row = id === undefined ? undefined : rows.get(id);
    if (row) row.at = Math.max(row.at, at);
  };
  if (data.firstOwned) touch(of(undefined), data.firstAt);
  for (const id of data.pairs) touch(resolveTopic(topics, id), 0);
  for (const turn of data.turns.values()) touch(of(turn.turn), turn.at);
  data.bash.forEach((message, index) => {
    const pair = data.pairs[index];
    touch(pair === undefined ? of(message.turn) : resolveTopic(topics, pair), message.at);
  });
  return { rows: [...rows.values()], occupied };
}
export function hasTopic(topics: Topics, topic: TopicId): boolean {
  const data = topics[state], row = data.rows.get(resolveTopic(topics, topic));
  return row !== undefined && !row.dropped && (row.id !== data.first || firstExists(data));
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
      if (edit.change.type === 'made') { delete make(data, edit.topic, 'explicit').dropped; return; }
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
        const from = topicOf(topics, record.turn), into = resolveTopic(topics, topic);
        if (from && from !== into) data.receivers.set(from, into);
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
export function parsePeerChoice(reply: string, ids: readonly TopicId[]): TopicId | undefined {
  const value = answerLine(reply);
  if (value === 'none') return undefined;
  if (!/^[1-9][0-9]*$/.test(value) || !ids[Number(value) - 1]) throw Error('Invalid topic choice: ' + JSON.stringify(utf8Prefix(reply, 200)));
  return ids[Number(value) - 1];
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
export async function peerTopic(input: { topics: Topics; items: readonly Item[]; branch: readonly SessionEntry[]; from: AgentRef; relation?: Relation; text: string; warning(error: unknown): void; deadlineMs: number }, small: Small | undefined, signal: AbortSignal): Promise<TopicId | undefined> {
  if (!small) return undefined;
  try {
    const rows = topicList(input.topics).filter(row => !row.archived).sort((a, b) => b.at - a.at), newest = new Set(rows.slice(0, 5).map(row => row.id));
    const messages = new Map<TopicId, string[]>(), of = resolver(input.topics, firstExists(input.topics[state]));
    let filled = 0;
    for (let index = input.items.length - 1; index >= 0 && filled < newest.size; index--) {
      const item = input.items[index];
      if (item.kind !== 'user' && item.kind !== 'assistant') continue;
      const topic = of(item.turn);
      if (!topic || !newest.has(topic) || messages.get(topic)?.length === 3) continue;
      const text = item.kind === 'user' ? item.text : item.blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
      if (text.trim()) {
        const texts = messages.get(topic) ?? [];
        texts.push(item.kind + ': ' + cleanLine(text, 300)); messages.set(topic, texts);
        if (texts.length === 3) filled++;
      }
    }
    for (const texts of messages.values()) texts.reverse();
    let turn: TurnId | undefined, evidence: TopicId | undefined;
    for (const entry of input.branch) {
      if (entry.type === 'custom_message' && entry.customType === TURN) { turn = turnDetails(entry.details)?.turn; continue; }
      const details = entry.type === 'custom_message' ? entry.details : entry.type === 'message' && entry.message.role === 'toolResult' ? entry.message.details : undefined;
      if (entry.type === 'message' && (!isRecord(details) || !isRecord(details.outcome) || details.outcome.ok !== true)) continue;
      if (isRecord(details) && isRecord(details.agent) && (input.from.session !== undefined && typeof details.agent.session === 'string' ? details.agent.session === input.from.session : input.from.pane !== undefined && details.agent.pane === input.from.pane)) evidence = of(turn);
    }
    const index = evidence === undefined ? -1 : rows.findIndex(row => row.id === evidence);
    const content = [...rows.flatMap((row, index) => [`${index + 1}. ${row.name ?? 'not named yet'}`, ...messages.get(row.id) ?? []]), `Sender: ${input.from.name}${input.relation ? ' (' + relationWords[input.relation] + ')' : ''}`, ...(index < 0 ? [] : [`This session last exchanged a message with this sender in topic ${index + 1}.`]), 'New message:', utf8Prefix(input.text, 2000)].join('\n');
    const answer = await completeSmall(small, { systemPrompt: 'Choose the topic for this peer message. Answer with one listed topic number, or none for a new subject. Answer with nothing else.', messages: [{ role: 'user', content, timestamp: Date.now() }] }, signal, input.deadlineMs);
    signal.throwIfAborted();
    return parsePeerChoice(answer, rows.map(row => row.id));
  } catch (error) { if (!signal.aborted) input.warning(error); return undefined; }
}

export type TopicSource = { type: 'chosen'; topic: TopicId } | { type: 'turn'; turn: TurnId | undefined } | { type: 'current' } | { type: 'peer'; from: AgentRef; relation?: Relation; text: string; steer: boolean };
export type Input = { source: TopicSource; send(): Promise<'run' | 'none'>; prompt?: QueuedPrompt; text?: string };
type Held = { type: 'ready'; input: Input; topic: TopicId } | { type: 'pending'; input: Input & { source: Extract<TopicSource, { type: 'peer' }> }; abort: AbortController };
type GateState = { type: 'idle' } | { type: 'starting' | 'running'; turn: TurnId | undefined } | { type: 'compacting' };
type GateEntry = { type: 'held' } | { type: 'sent'; accepted: Promise<'run' | 'none'> };
export type Gate = ReturnType<typeof createGate>;
export function createGate(options: {
  topics(): Topics;
  classify(sender: { from: AgentRef; relation?: Relation }, text: string, signal: AbortSignal): Promise<TopicId | undefined>;
  named(topic: TopicId, text: string): void;
  id(): string;
  made(topic: TopicId): void;
  dropped(topic: TopicId): void;
  mark(details: TurnDetails): Promise<void>;
  changed(): void;
  failed(error: unknown, prompt: HeldPrompt | undefined): void;
}) {
  let state: GateState = { type: 'idle' }, suspended = false, generation = 0, joins = 0;
  let held: Held[] = [], marking: Held | undefined;
  const unused = new Set<TopicId>();
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => T | Promise<T>): Promise<T> => {
    const next = chain.then(run, run);
    chain = next.catch(() => undefined);
    return next;
  };
  const turn = (): TopicId | undefined => state.type === 'starting' || state.type === 'running' ? state.turn === undefined ? newestTopic(topicList(options.topics())) : topicOf(options.topics(), state.turn) : undefined;
  const resolve = (source: TopicSource): TopicId => {
    if (source.type === 'chosen') return resolveTopic(options.topics(), source.topic);
    const inherited = source.type === 'turn' ? topicOf(options.topics(), source.turn) : undefined;
    if (inherited) return inherited;
    const current = (source.type === 'turn' && source.turn === undefined ? undefined : turn()) ?? newestTopic(topicList(options.topics()));
    if (current) return current;
    const topic = parseTopicId(options.id());
    if (!topic) throw new Error('Invalid minted topic id');
    return topic;
  };
  const ensure = (topic: TopicId): void => {
    if (hasTopic(options.topics(), topic)) return;
    options.made(topic); unused.add(topic); options.changed();
  };
  const mayJoin = (input: Input, topic: TopicId) => !suspended && state.type === 'running' && topic === turn() && (input.source.type !== 'turn' || input.source.turn === undefined || topicOf(options.topics(), input.source.turn) === undefined || state.turn !== undefined && lineage(options.topics(), state.turn).includes(input.source.turn));
  const entryTopic = (entry: Extract<Held, { type: 'ready' }>) => entry.input.source.type === 'peer' ? resolveTopic(options.topics(), entry.topic) : resolve(entry.input.source);
  const prompt = (input: Input, topic = resolve(input.source)): HeldPrompt | undefined => input.prompt ? { ...input.prompt, topic } : undefined;
  const dropUnused = (removed: readonly TopicId[]) => {
    for (const topic of unused) if (removed.includes(resolveTopic(options.topics(), topic)) && !held.some(entry => entry.type === 'ready' && entryTopic(entry) === resolveTopic(options.topics(), topic))) {
      unused.delete(topic); options.dropped(topic); options.changed();
    }
  };
  const dispatch = (input: Input, kind: 'start' | 'join', delivery: 'direct' | 'held'): Promise<'run' | 'none'> => {
    const epoch = generation, reserved = state;
    if (kind === 'join') joins++;
    const finish = (result: 'run' | 'none') => {
      if (epoch !== generation) return;
      if (kind === 'join') joins--;
      if (state.type === 'starting' && joins === 0 && result === 'none' && (kind === 'join' || state === reserved)) {
        state = { type: 'idle' }; options.changed();
        return drain();
      }
    };
    let sent: Promise<'run' | 'none'>;
    try { sent = input.send(); } catch (error) { sent = Promise.reject(error); }
    return sent.then(
      result => serial(async () => { await finish(result); return result; }),
      error => serial(async () => { if (epoch === generation && delivery === 'held') options.failed(error, prompt(input)); await finish('none'); throw error; }),
    );
  };
  const consume = (entry: 'direct' | Held): void => {
    if (entry === 'direct') return;
    const index = held.indexOf(entry);
    if (index >= 0) held.splice(index, 1);
  };
  const accept = async (input: Input, topic: TopicId, delivery: 'direct' | Held): Promise<GateEntry | { type: 'joining'; accepted: Promise<'run' | 'none'> }> => {
    const epoch = generation;
    ensure(topic);
    if (suspended || state.type !== 'idle' && !mayJoin(input, topic)) {
      if (delivery === 'direct') { held.push({ type: 'ready', input, topic }); options.changed(); }
      return { type: 'held' };
    }
    if (state.type === 'idle') {
      const id = parseTurnId(options.id());
      if (!id) throw new Error('Invalid minted turn id');
      state = { type: 'starting', turn: id };
      const reserved = state;
      marking = delivery === 'direct' ? undefined : delivery;
      try { await options.mark({ turn: id, origin: input.source.type === 'turn' && input.source.turn !== undefined && topicOf(options.topics(), input.source.turn) !== undefined ? { type: 'turn', turn: input.source.turn } : { type: 'topic', topic } }); }
      catch (error) { consume(delivery); if (epoch === generation && state === reserved) { state = { type: 'idle' }; options.changed(); void serial(drain).catch(error => options.failed(error, undefined)); } throw error; }
      finally { if (marking === delivery) marking = undefined; }
      if (epoch !== generation) return { type: 'sent', accepted: Promise.resolve('none') };
      consume(delivery); unused.delete(topic); options.changed();
      if (input.text !== undefined && nameable(options.topics(), topic)) options.named(topic, input.text);
      return { type: 'sent', accepted: dispatch(input, 'start', delivery === 'direct' ? 'direct' : 'held') };
    }
    if (delivery !== 'direct') { consume(delivery); options.changed(); }
    return { type: 'joining', accepted: dispatch(input, 'join', delivery === 'direct' ? 'direct' : 'held') };
  };
  const drain = async (): Promise<void> => {
    if (suspended) return;
    for (let index = 0; index < held.length;) {
      const entry = held[index];
      if (entry.type === 'pending') { index++; continue; }
      const input = entry.input, topic = entryTopic(entry);
      if (state.type !== 'idle' && !mayJoin(input, topic)) { index++; continue; }
      const epoch = generation;
      try {
        const result = await accept(input, topic, entry);
        if (result.type === 'held') index++;
        else void result.accepted.catch(() => undefined);
      } catch (error) { consume(entry); if (epoch === generation) { options.changed(); options.failed(error, prompt(input)); } }
      if (state.type === 'starting') return;
    }
  };
  const classify = (entry: Extract<Held, { type: 'pending' }>) => {
    const controller = entry.abort;
    void options.classify({ from: entry.input.source.from, relation: entry.input.source.relation }, entry.input.source.text, controller.signal).then(topic => serial(async () => {
      if (controller.signal.aborted || !held.includes(entry)) return;
      const selected = topic === undefined ? parseTopicId(options.id()) : resolveTopic(options.topics(), topic);
      if (!selected) throw Error('Invalid minted topic id');
      ensure(selected); held[held.indexOf(entry)] = { type: 'ready', input: entry.input, topic: selected }; options.changed(); await drain();
    })).catch(error => { if (!controller.signal.aborted) options.failed(error, undefined); });
  };
  return {
    enter: (input: Input): Promise<GateEntry> => serial(() => {
      if (input.source.type === 'peer') {
        if (input.source.steer && state.type === 'running') input = { ...input, source: { type: 'current' } };
        else {
          const entry: Extract<Held, { type: 'pending' }> = { type: 'pending', input: { ...input, source: input.source }, abort: new AbortController() };
          held.push(entry); options.changed(); classify(entry); return { type: 'held' as const };
        }
      }
      return accept(input, resolve(input.source), 'direct');
    }).then(async decision => decision.type === 'joining' ? { type: 'sent', accepted: Promise.resolve(await decision.accepted) } : decision),
    event: (event: 'agent_start' | 'agent_settled' | 'compaction_start' | 'compaction_end'): void => {
      void serial(async () => {
        switch (event) {
          case 'agent_start': state = { type: 'running', turn: state.type === 'starting' ? state.turn : undefined }; break;
          case 'agent_settled': state = joins > 0 && (state.type === 'running' || state.type === 'starting') ? { type: 'starting', turn: state.turn } : { type: 'idle' }; break;
          case 'compaction_start': if (state.type !== 'idle') return; state = { type: 'compacting' }; break;
          case 'compaction_end': if (state.type !== 'compacting') return; state = { type: 'idle' }; break;
        }
        options.changed(); await drain();
      }).catch(error => options.failed(error, undefined));
    },
    ensure, turn,
    busy: () => held.length > 0,
    held: (): HeldPrompt[] => held.flatMap(entry => { const value = entry.type === 'ready' ? prompt(entry.input, entryTopic(entry)) : undefined; return value ? [value] : []; }),
    takeBack: (topic: TopicId): HeldPrompt[] => {
      const selected = held.filter((entry): entry is Extract<Held, { type: 'ready' }> => entry.type === 'ready' && entry !== marking && entry.input.prompt !== undefined && entryTopic(entry) === resolveTopic(options.topics(), topic));
      held = held.filter(entry => !selected.some(value => value === entry));
      dropUnused(selected.map(entryTopic)); options.changed();
      return selected.flatMap(entry => { const value = prompt(entry.input, entryTopic(entry)); return value ? [value] : []; });
    },
    remove: (index: number, text: string): boolean => {
      const entry = held.filter((entry): entry is Extract<Held, { type: 'ready' }> => entry.type === 'ready' && entry.input.prompt !== undefined)[index];
      if (!entry || entry === marking || entry.input.prompt?.text !== text) return false;
      held.splice(held.indexOf(entry), 1); dropUnused([entryTopic(entry)]); options.changed(); return true;
    },
    suspend: (): void => { suspended = true; },
    resume: (): void => { suspended = false; void serial(drain).catch(error => options.failed(error, undefined)); },
    rebase: (): void => { for (const entry of held) if (entry.type === 'pending') { entry.abort.abort(); entry.abort = new AbortController(); classify(entry); } },
    reset: (): void => { for (const entry of held) if (entry.type === 'pending') entry.abort.abort(); generation++; joins = 0; state = { type: 'idle' }; held = []; unused.clear(); suspended = false; options.changed(); },
  };
}
