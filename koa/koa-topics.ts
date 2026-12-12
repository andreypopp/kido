import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { newestTopic, type Topic, type QueuedPrompt, type HeldPrompt } from './koa-records.ts';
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
export function firstTopic(topics: Topics): TopicId | undefined {
  const visible = new Set(topicList(topics).map(row => row.id));
  for (const row of topics[state].rows.values()) { const id = resolveTopic(topics, row.id); if (!row.dropped && visible.has(id)) return id; }
}
export function mergedTopics(topics: Topics): [TopicId, TopicId][] {
  const merges = topics[state].merges, memo = new Map<TopicId, TopicId>(), result: [TopicId, TopicId][] = [];
  for (const from of merges.keys()) {
    let into = from;
    const path: TopicId[] = [];
    for (;;) {
      const known = memo.get(into); if (known !== undefined) { into = known; break; }
      const next = merges.get(into); if (next === undefined) break;
      path.push(into); into = next;
    }
    for (const id of path) memo.set(id, into);
    result.push([from, into]);
  }
  return result;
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

export type TopicSource = { type: 'chosen'; topic: TopicId } | { type: 'turn'; turn: TurnId | undefined } | { type: 'current' };
export type Input = { source: TopicSource; send(): Promise<'run' | 'none'>; prompt?: QueuedPrompt };
type GateState = { type: 'idle' } | { type: 'starting' | 'running'; turn: TurnId | undefined } | { type: 'compacting' };
type GateEntry = { type: 'held' } | { type: 'sent'; accepted: Promise<'run' | 'none'> };
export type Gate = ReturnType<typeof createGate>;
export function createGate(options: {
  topics(): Topics;
  id(): string;
  made(topic: TopicId): void;
  dropped(topic: TopicId): void;
  mark(details: TurnDetails): Promise<void>;
  changed(): void;
  failed(error: unknown, prompt: HeldPrompt | undefined): void;
}) {
  let state: GateState = { type: 'idle' }, suspended = false, generation = 0, joins = 0;
  let held: Input[] = [];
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
  const prompt = (input: Input): HeldPrompt | undefined => input.prompt ? { ...input.prompt, topic: resolve(input.source) } : undefined;
  const dropUnused = (removed: readonly TopicId[]) => {
    for (const topic of unused) if (removed.includes(resolveTopic(options.topics(), topic)) && !held.some(input => resolve(input.source) === resolveTopic(options.topics(), topic))) {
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
  const accept = async (input: Input, topic: TopicId, delivery: 'direct' | 'held'): Promise<GateEntry | { type: 'joining'; accepted: Promise<'run' | 'none'> }> => {
    const epoch = generation;
    ensure(topic);
    if (suspended || state.type !== 'idle' && !mayJoin(input, topic)) {
      held.push(input); options.changed();
      return { type: 'held' };
    }
    if (state.type === 'idle') {
      const id = parseTurnId(options.id());
      if (!id) throw new Error('Invalid minted turn id');
      state = { type: 'starting', turn: id };
      const reserved = state;
      try { await options.mark({ turn: id, origin: input.source.type === 'turn' && input.source.turn !== undefined && topicOf(options.topics(), input.source.turn) !== undefined ? { type: 'turn', turn: input.source.turn } : { type: 'topic', topic } }); }
      catch (error) { if (epoch === generation && state === reserved) { state = { type: 'idle' }; options.changed(); void serial(drain).catch(error => options.failed(error, undefined)); } throw error; }
      if (epoch !== generation) return { type: 'sent', accepted: Promise.resolve('none') };
      unused.delete(topic); options.changed();
      return { type: 'sent', accepted: dispatch(input, 'start', delivery) };
    }
    return { type: 'joining', accepted: dispatch(input, 'join', delivery) };
  };
  const drain = async (): Promise<void> => {
    if (suspended) return;
    for (let index = 0; index < held.length;) {
      const input = held[index], topic = resolve(input.source);
      if (state.type !== 'idle' && !mayJoin(input, topic)) { index++; continue; }
      held.splice(index, 1); options.changed();
      const epoch = generation;
      try {
        const result = await accept(input, topic, 'held');
        if (result.type !== 'held') void result.accepted.catch(() => undefined);
      } catch (error) { if (epoch === generation) options.failed(error, prompt(input)); }
      if (state.type === 'starting') return;
    }
  };
  return {
    enter: (input: Input): Promise<GateEntry> => serial(() => accept(input, resolve(input.source), 'direct')).then(async decision => decision.type === 'joining' ? { type: 'sent', accepted: Promise.resolve(await decision.accepted) } : decision),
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
    held: (): HeldPrompt[] => held.flatMap(input => { const value = prompt(input); return value ? [value] : []; }),
    takeBack: (topic: TopicId): HeldPrompt[] => {
      const selected = held.filter(input => input.prompt !== undefined && resolve(input.source) === resolveTopic(options.topics(), topic));
      held = held.filter(input => !selected.includes(input));
      dropUnused(selected.map(input => resolve(input.source))); options.changed();
      return selected.flatMap(input => { const value = prompt(input); return value ? [value] : []; });
    },
    remove: (index: number, text: string): boolean => {
      const input = held.filter(input => input.prompt)[index];
      if (!input || input.prompt?.text !== text) return false;
      held.splice(held.indexOf(input), 1); dropUnused([resolve(input.source)]); options.changed(); return true;
    },
    suspend: (): void => { suspended = true; },
    resume: (): void => { suspended = false; void serial(drain).catch(error => options.failed(error, undefined)); },
    reset: (): void => { generation++; joins = 0; state = { type: 'idle' }; held = []; unused.clear(); suspended = false; options.changed(); },
  };
}
