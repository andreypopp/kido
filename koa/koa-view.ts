import type { TaskId } from '@earendil-works/pi-durable';
import { fullName, shortName } from './person.ts';
import { SEEN, type SeenEdit } from './koa-seen.ts';
import { TOPIC_NOTICE, noTopics, loadTopics, applyTopics, nameSession, topicSnapshot, topicRow, firstTopic, NEW_TOPIC, storedLine, allTopics, hasTopic, topicKnown, messageTopic, fallbackTopic, postMessage, newestPostAt, seenAt, readersOf, markedReaders, MESSAGE, POST_ANNOTATIONS, resolveTopic, TOPIC, JOB, nameTopic, chooseTopic, nameable, resolveTopicRef, topicLabel, topicLine, type JobTopic, type TopicEdit, type Topics, type Small } from './koa-topics.ts';
import { newTopicId, parseTopicId, parseTopicName, normalizeTopicName, type TopicId, type TopicName } from './records.ts';
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { copyJson } from '@earendil-works/chord/json';
import { transcript } from "./koa-transcript.ts";
import { appendBashOutput, attachmentsOf, textResult } from "./koa-item.ts";
import { attachments } from "./koa-attach.ts";
import { openNotices } from './koa-notices.ts';
import type { Dialogs, Edit, IndexChange, Input, ItemRow, Session, SessionEvent, Store, StoredEntry, Usage } from './koa-contract.ts';
import type { LoginDialogs } from './koa-login.ts';
import { later } from "./koa-timer.ts";
import { cleanLine, replaceControlCharacters } from "./line.ts";
import { errorText, contentText } from "./text.ts";
import { markdownLine } from "./markdown-line.ts";
import { isThinkingLevel, newestActivityFirst, THINKING_LEVELS, type Topic, type SeenTime, type Life, type AbortTarget, type StateDraft, type StateData, type Dialog, type DialogAnswer, type Item, type Person, type QueuedPrompt, type SessionStats } from "./koa-records.ts";
import { agentDetails } from './koa-delivery.ts';
import { refuse } from './koa-program.ts';

const FLUSH_MS = 50;

type Root = { value: "idle" | "working" | "done" | "error"; message: string };
export type Own = Omit<StateData, "agents" | "edit" | "pathEditor" | "jobs">;
type Turn = NonNullable<StateData['turn']>;
type RowsChange = Extract<IndexChange, { type: 'rows' }>;
type Remaining = (topic: TopicId) => string[];
// A store whose rows the view shows; attach() adds its session. missed: the newest change before the session's events came, so with no entry event.
type Shown = { store: Store; remaining?: Remaining; session?: Session; ready?: true; edits: Promise<unknown>; loading?: Promise<void>; stops: (() => void)[]; held?: (RowsChange | SessionEvent)[]; kept: RowsChange[]; applied: number; missed: number; placed?: boolean; continues: boolean; loaded: ReadonlySet<string | undefined>; told?: ReturnType<Store['repair']> };
type Bound = Shown & { session: Session };
const isBound = (owner: Shown | undefined): owner is Bound => owner?.session !== undefined;
type TopicResult = { type: 'changed' | 'unchanged' | 'unknown' } | { type: 'refused'; reason: 'same' | 'stale' | 'row' };

export type TopicModels = { small: Small | undefined; warning(error: unknown): void; namingDeadlineMs: number };
export type ViewOptions = {
  root?: () => TopicModels | undefined;
  dir: string;
  metrics: boolean;
  attached: ReturnType<typeof attachments>;
  name: string | undefined;
  cwd: string;
  home: string;
  compose(own: Own): StateDraft;
  status(value: Root["value"] | "clear", message: string, dialog: string | undefined): void;
  title(own: Own): void;
  closed(): boolean;
  abortCommand(): void;
  cancelEditor(): void;
  shutdown(): void;
  changed(): void;
  owner?(): Person;                                     // the owner when no message has one; only the root view
};

export type AgentView = ReturnType<typeof createView>;

const firstWords = (entry: StoredEntry): string => {
  const text = entry.type === 'message' && entry.message.role === 'user' ? entry.input?.text ?? contentText(entry.message.content) : entry.type === 'custom_message' ? agentDetails(entry.details)?.body ?? contentText(entry.content) : '';
  return cleanLine(text.trimStart().split('\n')[0], 80);
};
const sidebarLine = (text: string): string => markdownLine(text.replace(/^(?:[^\S\n]*\n)+/, ''));
const seenEdit = (edit: SeenEdit, reader?: string): Edit => ({ type: SEEN, data: reader === undefined ? edit : { ...edit, person: reader } });

export function createView(options: ViewOptions) {
  let topics = noTopics(), bound: Shown | undefined;
  type Counts = { published: Map<TopicId, number>; actual: Map<TopicId, number>; timer?: ReturnType<typeof later> };
  const counts = new Map<string | undefined, Counts>(), none: ReadonlyMap<TopicId, number> = new Map();
  const clearUnread = () => { for (const { timer } of counts.values()) clearTimeout(timer); counts.clear(); };
  const syncReader = (reader: string | undefined) => {
    let own = counts.get(reader);
    if (!own) counts.set(reader, own = { published: new Map(), actual: new Map() });
    const next = new Map(feed.unreadTopics(reader).flatMap(({ topic, count }) => {
      const row = topicRow(topics, topic);
      return row && !row.archived ? [[topic, count] as const] : [];
    }));
    const rise = [...next].some(([topic, count]) => count > (own.actual.get(topic) ?? 0));
    own.actual = next;
    let fell = false;
    for (const [topic, count] of own.published) {
      const current = next.get(topic) ?? 0;
      if (current >= count) continue;
      if (current) own.published.set(topic, current); else own.published.delete(topic);
      fell = true;
    }
    const waiting = [...next].some(([topic, count]) => count > (own.published.get(topic) ?? 0));
    if (rise || !waiting) { clearTimeout(own.timer); delete own.timer; }
    if (waiting) own.timer ??= later(() => { delete own.timer; own.published = new Map(own.actual); options.changed(); }, 300);
    return fell;
  };
  const syncUnread = () => [undefined, ...readersOf(topics)].map(syncReader).includes(true);
  // The prompts that koa sent, not those of an extension. session.queued drops an input before its entry comes: here it stays until its row can take its place.
  let queue: { input: Extract<Input, { type: 'user' }>; at: number }[] = [];
  const setQueue = (owner: Shown, inputs: readonly Input[]) => {
    const since = new Map(queue.map(({ input, at }) => [input.id, at]));
    queue = inputs.flatMap(input => input.type === 'user' && input.sendId !== undefined && !owner.loaded.has(input.sendId) ? [{ input, at: since.get(input.id) ?? Date.now() }] : []);
  };
  // The writers of the stored user messages, by login.
  const persons = new Map<string, Person>();
  const remember = (rows: readonly ItemRow[]) => {
    for (const { kind, person } of rows) if (kind === 'user' && person) persons.set(person.login, person);
  };
  const shared = (): boolean => [...persons.values()].some(person => !person.owner);
  // For the page, a queued prompt counts too.
  const people = (): Person[] | undefined => {
    const found = new Map(persons);
    for (const { input } of queue) if (input.person) found.set(input.person.login, input.person);
    const all = [...found.values()];
    if (all.every(person => person.owner)) return;
    const owner = all.some(person => person.owner) ? undefined : options.owner?.();
    return owner ? [owner, ...all] : all;
  };
  const writerOf = (person: Person | undefined): Person | undefined => person ?? people()?.find(one => one.owner) ?? options.owner?.();
  // Who acted, for the session: none while only the owner is here.
  const actor = (person: Person | undefined): Person | undefined =>
    (!person || person.owner) && !shared() && !readersOf(topics).length ? undefined : writerOf(person);
  const acted = (person: Person | undefined, text: string, say = notify): void => {
    const who = actor(person);
    if (who) say(`${shortName(who, people() ?? [])} ${text}`, 'info');
  };
  const inNotice = (person: Person | undefined): string => {
    const who = actor(person);
    return who ? fullName(who) : 'The user';
  };
  // The writer that koa stores: none while only the owner wrote.
  const stamp = (person: Person | undefined): Person | undefined => person && (!person.owner || shared()) ? person : undefined;
  const inputTopic = (value: string | undefined): TopicId | undefined => { const topic = parseTopicId(value); return topic && resolveTopic(topics, topic); };
  const queueView = (): Own['queue'] => {
    const steering: QueuedPrompt[] = [], followUp: QueuedPrompt[] = [];
    for (const { input } of queue) {
      const topic = inputTopic(input.topic);
      (input.mode === 'steer' ? steering : followUp).push({ id: input.id, text: input.text, attachments: attachmentsOf(input.attachments), ...(topic && { topic }), ...(input.spoken && { spoken: input.spoken }), ...(input.person && { person: input.person }) });
    }
    return { steering, followUp };
  };
  const listedTopics = () => {
    const activity = new Map(feed.topicActivity());
    for (const { input, at } of queue) {
      const topic = inputTopic(input.topic);
      if (topic) activity.set(topic, Math.max(activity.get(topic) ?? at, at));
    }
    // The row of a completed command comes only after the turn.
    for (const card of state.bash) if (card.phase === 'completed' && card.topic) {
      const topic = resolveTopic(topics, card.topic);
      activity.set(topic, Math.max(activity.get(topic) ?? card.ended, card.ended));
    }
    return topicSnapshot(topics, activity);
  };
  const recentTopics = (count: number) => listedTopics().topics.filter(row => !row.archived).sort((a, b) => newestActivityFirst(a.at, b.at)).slice(0, count);
  const naming = new Map<TopicId, AbortController>(), choosing = new Set<AbortController>();
  const cancelTopicModels = () => {
    for (const controller of [...naming.values(), ...choosing]) controller.abort();
    naming.clear(); choosing.clear();
  };
  let turnPublishPending = false;
  const feed = transcript({ dir: options.dir, flushMs: FLUSH_MS, metrics: options.metrics, ...(options.root ? { topics: () => topics, topicSeenAt: (topic: TopicId, reader?: string) => seenAt(topics, topic, reader), activityChanged: () => publish(), turnChanged: () => {
    if (turnPublishPending || !agentTurn) return;
    turnPublishPending = true;
    queueMicrotask(() => { if (turnPublishPending && !stopping()) publish(); });
  }, unreadChanged: () => { if (syncUnread()) options.changed(); } } : {}) });
  const { attached } = options;
  const lookupTopic = (id: TopicId) => topicRow(topics, resolveTopic(topics, id));
  let agentTurn: Turn | undefined, compaction: { value: Root['value']; turn: Turn } | undefined;
  let compactRequest: { ended: boolean } | undefined;
  let life: Life = { type: "starting" };
  // The state 'reloading' is the last record of this koa for a page (koa-transcript.ts), and no life comes after it.
  const setLife = (next: Life) => { if (life.type !== 'reloading') life = next; };
  let closed = false;
  const stopping = () => closed || options.closed();
  const current = (owner: Shown) => bound === owner && !stopping();
  const state: Omit<Own, "life" | "queue"> = { bash: [], get compaction() { return compaction ? "running" : "idle"; }, get turn() { return agentTurn ?? compaction?.turn; }, aborted: false, name: options.name ?? "", levels: [], cwd: options.cwd, home: options.home, dialogs: [], statuses: {} };
  const own = (): Own => {
    const known = people();
    return { ...state, queue: queueView(), life, ...(known && { people: known }) };
  };
  let root: Root = { value: "idle", message: "" };
  let lastText = "", failure: string | undefined;
  let bashTimer: NodeJS.Timeout | undefined;
  const composed = () => {
    const next = options.compose(own());
    return 'topics' in next ? { ...next, turn: next.turn && { ...next.turn, topics: agentTurn ? [...feed.turnTopicIds(next.turn.from)] : [] } } : next;
  };
  // From a detach to the rows of the next session, a page keeps this state, with its rows and its unread. old: not of a store that failed to open.
  let kept: { state: ReturnType<typeof composed>; old: boolean } | undefined;
  const publish = (dialogsChanged = false) => {
    turnPublishPending = false; clearTimeout(bashTimer); bashTimer = undefined;
    if (options.root && !kept) syncUnread();
    options.changed();
    if ((kept ? life.type !== 'reloading' : life.type === 'starting') && !dialogsChanged) return;
    feed.state(kept ? { ...kept.state, life, dialogs: state.dialogs } : composed());
  };
  const notices: (() => void)[] = [];
  const notify = (message: string, level: 'info' | 'warning' | 'error', source?: string) => {
    if (kept) notices.push(() => feed.notice(message, level, source)); else feed.notice(message, level, source);
  };
  const status = (value: Root["value"] | "clear", message: string) => {
    if (value !== "clear") root = { value, message };
    options.status(value, message, state.dialogs[0]?.title);
    options.changed();
  };
  const background = (work: Promise<unknown>) => { void work.catch(error => { if (!stopping()) process.stderr.write(`koa: ${errorText(error)}\n`); }); };
  const follow = (owner: Bound, work: Promise<unknown>) => background(work.catch(error => { if (current(owner)) throw error; }));
  const inTurn = <O extends Shown, T>(owner: O, run: (owner: O) => Promise<T>): Promise<T> => {
    const next = owner.edits.then(() => {
      if (!current(owner)) throw refuse('the session changed', { kind: 'stale' });
      return run(owner);
    });
    owner.edits = next.catch(() => undefined);
    return next;
  };
  const locked = async <T>(run: (owner: Bound) => Promise<T>, owner = bound): Promise<T> => {
    if (!isBound(owner)) throw refuse('the session changed', { kind: 'stale' });
    return inTurn(owner, run);
  };
  const cancelName = (topic: TopicId) => { naming.get(topic)?.abort(); naming.delete(topic); };
  const commit = async (owner: Bound, edits: readonly TopicEdit[], others: readonly Edit[] = []) => {
    for (const { topic, change } of edits) if (change.type === 'merge' || change.type === 'dropped') cancelName(topic);
    const all = [...edits.map((data): Edit => ({ type: TOPIC, data })), ...others];
    if (all.length) await owner.session.commit(all);
    if (current(owner) && others.some(({ type }) => type === SEEN)) feed.seenChanged();
  };
  const restored = (topic: TopicId): TopicEdit[] => lookupTopic(topic)?.archived ? [{ topic, change: { type: 'archive', archived: false } }] : [];
  const mintTopic = (): TopicId => {
    let topic = newTopicId();
    while (topicKnown(topics, topic)) topic = newTopicId();
    return topic;
  };
  const topicError = (text: string, ref: { type: 'unknown' | 'ambiguous' }) => `${ref.type === 'ambiguous' ? 'Ambiguous' : 'Unknown'} topic: ${text}\n${allTopics(topics).map(row => topicLabel(topics, row.id)).join('\n')}`;
  const openTopic = (text: string, ref: ReturnType<typeof resolveTopicRef>, use: 'restore' | 'resolve' = 'restore', by: 'user' | 'model' = 'model'): { topic: TopicId; edits: TopicEdit[] } => {
    if (ref.type === 'known') return { topic: ref.topic, edits: use === 'restore' ? restored(ref.topic) : [] };
    if (ref.type !== 'new') throw Error(topicError(text, ref));
    const topic = mintTopic();
    return { topic, edits: [{ topic, change: { type: 'made' } }, { topic, change: { type: 'name', name: ref.name, by } }] };
  };
  const named = (owner: Bound, topic: TopicId, text: string) => {
    const config = options.root?.();
    if (!config?.small || naming.has(topic) || !nameable(topics, topic)) return;
    const controller = new AbortController(); naming.set(topic, controller);
    void nameTopic(config.small, text, controller.signal, config.namingDeadlineMs).then(name => locked(async () => {
      if (controller.signal.aborted || resolveTopic(topics, topic) !== topic || !nameable(topics, topic)) return;
      await commit(owner, [{ topic, change: { type: 'name', name, by: 'model' } }]);
    }, owner)).catch(error => { if (!controller.signal.aborted && current(owner)) config.warning(error); }).finally(() => { if (naming.get(topic) === controller) naming.delete(topic); });
  };
  const nameAgent = (name: string | undefined) => { state.name = options.name ?? (name || 'koa'); };
  let sessionStop = new AbortController(), dialogStop = new AbortController();
  const pending = new Map<string, (answer: DialogAnswer) => void>();
  const dialogTimers = new Map<string, NodeJS.Timeout>();
  const cancelDialogs = () => {
    dialogStop.abort(); dialogStop = new AbortController();
    for (const timer of dialogTimers.values()) clearTimeout(timer);
    dialogTimers.clear();
    state.dialogs = [];
    for (const resolve of pending.values()) resolve({ type: 'cancelled' });
    pending.clear();
  };
  const running = () => !stopping() && life.type === "ready";
  const finishCompaction = (result: { type: 'done' } | { type: 'cancelled' } | { type: 'failed'; message: string }, willRetry = false) => {
    if (compactRequest) compactRequest.ended = true;
    if (result.type !== 'done') {
      feed.notice(result.type === 'failed' ? `compaction · ${result.message}` : 'compaction cancelled', result.type === 'failed' ? 'error' : 'info', 'compaction');
    }
    const ended = compaction; compaction = undefined;
    if (ended && !willRetry) status(agentTurn ? 'working' : result.type === "failed" ? "error" : ended.value, lastText);
    publish();
  };
  const dropBash = () => { state.bash = []; };
  const fail = (error: unknown) => {
    cancelTopicModels(); cancelDialogs();
    const message = errorText(error), known = life.type === 'failed' && life.message === message;
    setLife({ type: "failed", at: Date.now(), message });
    const { old } = kept ?? {};
    kept = undefined;
    if (old) { topics = noTopics(); clearUnread(); feed.clear(); }
    agentTurn = compaction = undefined; state.statuses = {}; dropBash();
    if (!known) process.stderr.write(`koa: ${message}\n`);
    status("clear", lastText); publish(true);
    for (const run of notices.splice(0)) run();
  };
  const contextOf = ({ tokens, window }: Pick<Usage, 'tokens' | 'window'>): Own['context'] => window > 0 ? { tokens, window, percent: tokens === null ? null : tokens / window * 100 } : undefined;
  const sessionStats = async (): Promise<SessionStats> => {
    if (!isBound(bound)) throw Error('the agent is not started');
    const { session } = bound, { id, file } = session.store.facts();
    const [{ cost, total, ...context }, messages] = await Promise.all([session.usage(), session.counts()]), usage = contextOf(context);
    return { sessionFile: file, sessionId: id, userMessages: messages.user, assistantMessages: messages.assistant, toolCalls: messages.toolCalls, toolResults: messages.toolResults, totalMessages: messages.total, tokens: total, cost,
      ...(usage && { contextUsage: { tokens: usage.tokens, contextWindow: usage.window, percent: usage.percent } }) };
  };
  let sampled = 0;
  const sampleContext = (owner: Bound) => {
    const sample = ++sampled;
    follow(owner, owner.session.usage().then(usage => {
      const before = state.context, next = contextOf(usage);
      if (!current(owner) || sample !== sampled || before?.tokens === next?.tokens && before?.window === next?.window) return;
      state.context = next;
      publish();
    }));
  };
  const readModel = ({ model, thinking, levels }: Session) => {
    state.model = model; state.thinking = isThinkingLevel(thinking) ? thinking : undefined; state.levels = THINKING_LEVELS.filter(level => levels.includes(level));
  };
  const itemLine = (item: Item): string => {
    if (item.kind === 'user' && !item.text.startsWith('/')) return sidebarLine(item.text);
    if (item.kind === 'assistant' && (!options.root || item.post)) {
      for (let i = item.blocks.length - 1; i >= 0; i--) {
        const block = item.blocks[i];
        if (block.type === 'text') { const line = sidebarLine(block.text); if (line) return line; }
      }
    }
    return '';
  };
  const say = (line: string) => { if (line) { lastText = line; status(root.value, line); } };
  const applyChange = (owner: Shown, change: RowsChange, items = change.items) => {
    remember(items);
    feed.change(items, () => {
      if (!options.root) return;
      applyTopics(topics, change); nameSession(topics, owner.store.facts());
    });
  };
  const applyThrough = (owner: Shown, entry: number) => {
    while (owner.applied < entry) {
      const change = owner.kept.shift();
      if (!change) return;
      owner.applied = change.entry;
      applyChange(owner, change);
      owner.placed ||= change.topics.length > 0 || change.items.some(item => item.topic || item.person);
    }
  };
  const place = (owner: Shown, entry: StoredEntry, live?: Extract<SessionEvent, { type: 'entry' }>['live']) => {
    const id = Number(entry.id);
    applyThrough(owner, id);
    if (entry.type === 'message' && entry.message.role === 'user') queue = queue.filter(({ input }) => input.sendId !== entry.input?.sendId);
    for (const item of feed.entry(entry, live)) {
      say(itemLine(item));
      if (item.kind !== 'bash') continue;
      state.bash.splice(Math.max(0, state.bash.findIndex(card => card.sendId === item.sendId)), 1);
      publish();
    }
    if (owner.placed && id >= owner.applied) { owner.placed = false; publish(); }
  };
  const entered = (owner: Bound, { entry, live }: Extract<SessionEvent, { type: 'entry' }>) => {
    const message = entry.type === 'message' ? entry.message : undefined;
    place(owner, entry, live);
    if (message?.role === 'user') {
      attached.consume(attachmentsOf(entry.input?.attachments).map(file => file.id), 'used');
      const topic = inputTopic(entry.input?.topic), text = entry.input?.text ?? contentText(message.content);
      if (options.root && topic) {
        if (lookupTopic(topic)?.archived) follow(owner, locked(async () => { await commit(owner, restored(resolveTopic(topics, topic))); }, owner));
        named(owner, topic, text);
      }
      publish();
    }
  };
  const startTurn = (owner: Bound) => {
    agentTurn ??= owner.continues && feed.openTurn() || { since: Date.now(), from: feed.items().length };
    owner.continues = false; failure = undefined;
    status("working", lastText);
  };
  const dispatch = (owner: Bound, event: SessionEvent) => {
    switch (event.type) {
      case "entry": entered(owner, event); break;
      case "queue": setQueue(owner, event.inputs); publish(); break;
      case "failed": fail(Error(event.message)); break;
      case "message_start": if (event.message.role === 'assistant') feed.message(event.message, "start"); break;
      case "message_update": {
        const delta = event.assistantMessageEvent;
        if (event.message.role !== 'assistant') break;
        feed.message(event.message, "update");
        if (delta.type === 'toolcall_end') feed.completeToolCall(delta.toolCall.id);
        if (delta.type === 'thinking_start' || delta.type === 'thinking_end' || delta.type === 'text_start' || delta.type === 'text_end') feed.textTime(delta.contentIndex, delta.type.endsWith('_start') ? 'started' : 'ended', Date.now());
        break;
      }
      case "message_end": {
        if (event.message.role !== 'assistant') break;
        const item = feed.message(event.message, "end", Date.now());
        if (item) say(itemLine(item));
        if (options.root) publish();
        break;
      }
      case "tool_execution_start": feed.toolRunning(event.toolCallId, Date.now()); break;
      case "tool_execution_update": feed.toolPartial(event.toolCallId, event.partialResult.content); break;
      case "tool_execution_end": feed.toolDone(event.toolCallId, event.result.content, event.isError, Date.now(), event.durationMs, event.result.structuredContent, event.result.details); break;
      case "agent_start": state.aborted = false; startTurn(owner); publish(); break;
      case "compaction_start":
        compaction ??= { value: root.value, turn: { since: Date.now(), from: feed.items().length } };
        status("working", lastText); publish();
        break;
      case "agent_settled": {
        const { failure: failed } = event, value = event.aborted ? "idle" : failed ? "error" : "done";
        failure = failed?.text;
        const turn = agentTurn;
        agentTurn = undefined; owner.continues = false; state.aborted = event.aborted;
        if (compaction) compaction.value = value; else status(value, lastText);
        sampleContext(owner); publish();
        if (failed) {
          const items = feed.items(), input = items.findLastIndex(({ role }) => role.type === 'input');
          const answer = items.findLast(({ kind, call }, seq) => seq > input && kind === 'assistant' && call === undefined);
          // The errored answer can show the reason already. A compaction with no turn has its notice only.
          if ((!failed.compaction || turn) && (failed.reason !== 'model_error' || !answer?.error)) feed.failed(failed.text, options.root && items[input]?.topic);
        }
        break;
      }
      case "model_changed":
      case "thinking_level_changed": readModel(owner.session); publish(); break;
      case "session_info_changed": nameAgent(event.name); options.title(own()); publish(); break;
      case "compaction_end":
        sampleContext(owner);
        if (event.result) finishCompaction({ type: 'done' }, event.willRetry);
        else if (event.errorMessage) finishCompaction({ type: "failed", message: event.errorMessage }, event.willRetry);
        else finishCompaction({ type: "cancelled" }, event.willRetry);
        break;
      case "turn_end": sampleContext(owner); break;
    }
  };
  const receive = (owner: Shown, received: IndexChange | SessionEvent) => {
    if (!current(owner) || life.type === "failed") return;
    if (received.type === 'rebuilt') {
      for (const change of [...owner.kept, ...owner.held ?? []]) if (change.type === 'rows') owner.applied = Math.max(owner.applied, change.entry);
      owner.kept = []; owner.held = (owner.held ?? []).filter(event => event.type !== 'rows');
      reload(owner).catch(error => { if (current(owner)) fail(error); });
      return;
    }
    if (received.type === 'rows' && !owner.session) owner.missed = received.entry;
    if (owner.held) owner.held.push(received);
    else if (received.type === 'rows') owner.kept.push(received);
    else if (isBound(owner)) dispatch(owner, received);
  };
  const load = async (owner: Shown) => {
    const { store, held } = owner;
    const superseded = () => !current(owner) || owner.held !== held;
    const [items, rows] = await Promise.all([store.items(), store.topics()]);
    if (superseded()) return;
    if (options.root) topics = loadTopics(items, rows, store.facts());
    persons.clear(); remember(items);
    owner.loaded = new Set(items.map(({ kind, sendId }) => kind === 'user' ? sendId : undefined));
    setQueue(owner, queue.map(({ input }) => input));
    const loading = feed.load(store, items, store.facts().id);
    // The feed has the new rows now, and it can publish before the load ends.
    const from = (owner.session?.running ? feed.openTurn()?.from : undefined) ?? feed.items().length;
    if (agentTurn) agentTurn = { ...agentTurn, from };
    if (compaction) compaction.turn = { ...compaction.turn, from };
    if (kept) { kept = undefined; clearUnread(); }
    if (!owner.ready) publish(true);
    await loading;
    if (superseded()) return;
    // The event of an entry that a rebuilt index brought finds its row, and adds no notice.
    if (owner.ready) {
      const missed = await feed.storedNotices(feed.notices.through);
      if (superseded()) return;
      for (const notice of missed) feed.notices.add(notice);
    }
    lastText = '';
    for await (const item of feed.newestMessages()) {
      if (superseded()) return;
      lastText = itemLine(item);
      if (lastText) break;
    }
    status(root.value, lastText);
    for (const { entry, until = entry } of items) owner.applied = Math.max(owner.applied, until);
    owner.placed = false;
    await settle(owner, held);
  };
  // Applies what came since the rows were read.
  const settle = async (owner: Shown, held = owner.held) => {
    const entries = owner.missed > owner.applied ? await owner.store.since(owner.applied) : [];
    if (!current(owner) || owner.held !== held) return;
    owner.held = undefined;
    // items() and topics() are two reads: the topics can be older than the rows.
    const later = (held ?? []).filter(received => {
      if (received.type !== 'rows' || received.entry > owner.applied) return true;
      applyChange(owner, received, []);
      return false;
    });
    for (const received of later) if (received.type === 'rows' && received.entry <= owner.missed) receive(owner, received);
    for (const entry of entries) if (Number(entry.id) <= owner.missed) place(owner, entry);
    if (owner.ready || entries.length || later.length) publish(true);
    for (const received of later) if (received.type !== 'rows' || received.entry > owner.missed) receive(owner, received);
    for (const run of notices.splice(0)) run();
    const repair = owner.store.repair(), count = repair?.left.length;
    if (!count || repair === owner.told) return;
    owner.told = repair;
    feed.notice(`${count === 1 ? '1 entry' : `${count} entries`} of this session could not be read, so parts of it can be missing here. ${count === 1 ? 'It is' : 'They are'} still in the session's file: ${owner.store.facts().file}`, 'warning');
  };
  const reload = (owner: Shown): Promise<void> => owner.loading = inTurn(owner, load);
  // A rebuilt index starts another load.
  const loaded = async (owner: Shown): Promise<void> => {
    try { for (let one: Promise<void> | undefined; one !== owner.loading;) await (one = owner.loading); }
    catch (error) { if (current(owner)) throw error; }
  };
  const stopEvents = () => { for (const stop of bound?.stops ?? []) stop(); };
  const detach = () => {
    const opening = bound && !bound.ready;
    stopEvents(); bound = undefined;
    cancelTopicModels(); cancelDialogs(); sessionStop.abort(); sessionStop = new AbortController();
    if (compactRequest) compactRequest.ended = true;
    options.cancelEditor(); attached.reset();
    if (life.type === 'reloading' || options.closed()) { status("idle", ""); return; }
    if (opening || life.type === 'switching') kept ??= { state: composed(), old: !opening };
    // The rows of a store that did not open stay, for fail().
    if (opening) { agentTurn = compaction = undefined; queue = []; status("idle", ""); return; }
    if (life.type !== 'switching') { kept = undefined; clearUnread(); feed.clear(); }
    topics = noTopics(); queue = []; persons.clear();
    state.aborted = false; failure = undefined; delete state.editor; delete state.context; delete state.model; delete state.thinking; state.levels = [];
    dropBash();
    agentTurn = compaction = undefined; lastText = ""; state.statuses = {};
    status("idle", ""); publish(true);
  };
  const open = (store: Store): Shown => {
    if (bound) detach();
    if (kept) kept.old = true;
    const owner: Shown = { store, edits: Promise.resolve(), stops: [], held: [], kept: [], applied: 0, missed: 0, continues: false, loaded: new Set() };
    bound = owner;
    owner.stops.push(store.follow(change => { receive(owner, change); }));
    const { id, cwd, file, name } = store.facts();
    state.sessionId = id; state.cwd = cwd; state.sessionFile = file; nameAgent(name);
    void reload(owner).catch(() => {});
    return owner;
  };
  const show = (store: Store): Promise<void> => loaded(open(store));
  // Only an open session has the document of its notices.
  const loadNotices = async (owner: Bound) => {
    const { stored, save } = await openNotices(owner.session), entries = await feed.storedNotices(stored?.through ?? 0);
    // A store that failed refuses each later save.
    if (current(owner)) feed.notices.load(stored, entries, value => { if (current(owner) && life.type !== 'failed') follow(owner, save(value)); });
  };
  const ready = () => {
    if (!isBound(bound) || !current(bound)) return;
    bound.ready = true; setLife({ type: "ready" });
    options.title(own()); sampleContext(bound); publish();
    if (options.root) for (const reader of feed.connectedReaders()) join(reader);
  };
  // A new reader starts with everything read.
  const join = (reader: string | undefined): void => {
    const owner = bound;
    if (reader === undefined || !isBound(owner)) return;
    follow(owner, locked(async () => {
      if (readersOf(topics).includes(reader)) return;
      await commit(owner, [], [seenEdit({ type: 'floor', at: newestPostAt(topics, '') }, reader)]);
      // The published labels have no entry for a new reader, who so far sees the owner's.
      if (current(owner)) options.changed();
    }, owner));
  };
  const attach = async (session: Session, deferReady = false, remaining?: Remaining): Promise<void> => {
    const { store } = session, owner: Bound = Object.assign(bound?.store === store && !bound.session ? bound : open(store), { session, remaining });
    owner.continues = session.running;
    owner.stops.push(session.subscribe(event => { receive(owner, event); }));
    readModel(session); nameAgent(store.facts().name); setQueue(owner, session.queued);
    if (!owner.held) { owner.held = []; owner.loading = inTurn(owner, () => settle(owner)); }
    const [, outcome] = await Promise.all([loaded(owner), options.root ? undefined : session.lastOutcome()]);
    if (!current(owner)) return;
    await loadNotices(owner);
    if (!current(owner)) return;
    if (session.working) startTurn(owner);
    else if (outcome && root.value === 'idle' && !state.aborted && !state.turn && !session.queued.length) status(outcome, lastText);
    if (!deferReady) ready();
  };
  const removeDialog = (id: string, answer: DialogAnswer = { type: 'cancelled' }) => {
    clearTimeout(dialogTimers.get(id)); dialogTimers.delete(id);
    state.dialogs = state.dialogs.filter(dialog => dialog.id !== id);
    const resolve = pending.get(id); pending.delete(id); resolve?.(answer);
    status(root.value, root.message); publish(true);
  };
  const dialog = <T,>(scope: AbortSignal, build: (id: string, timing: { timeout?: number; expires?: number }) => Dialog, opts: { signal?: AbortSignal; timeout?: number } | undefined, map: (answer: DialogAnswer) => T): Promise<T> => new Promise(resolve => {
    if (scope.aborted || opts?.signal?.aborted || stopping()) { resolve(map({ type: 'cancelled' })); return; }
    const id = randomUUID(), timeout = opts?.timeout;
    const abort = () => removeDialog(id);
    pending.set(id, answer => { opts?.signal?.removeEventListener("abort", abort); resolve(map(answer)); });
    opts?.signal?.addEventListener("abort", abort, { once: true });
    state.dialogs.push(build(id, timeout !== undefined ? { timeout, expires: Date.now() + timeout } : {}));
    if (timeout !== undefined) dialogTimers.set(id, later(() => removeDialog(id), timeout));
    status(root.value, root.message); publish(true);
  });
  const text = (answer: DialogAnswer) => answer.type === "value" ? answer.value : undefined;
  // The session of a scope that ended has no more part in the view, but its notices show: they tell what went wrong.
  const dialogApi = (scope: AbortSignal): Dialogs => ({
    select: (title, choices, opts) => dialog(scope, (id, timing) => ({ id, title, method: "select", options: choices, ...timing }), opts, text),
    input: (title, placeholder, opts) => dialog(scope, (id, timing) => ({ id, title, method: "input", placeholder, ...timing }), opts, text),
    confirm: (title, message, opts) => dialog(scope, (id, timing) => ({ id, title, method: "confirm", message, ...timing }), opts, answer => answer.type === "confirmed" && answer.confirmed),
    editor: (title, prefill) => dialog(scope, id => ({ id, title, method: "editor", prefill }), undefined, text),
    notify: (message, type, source) => notify(message, type ?? "info", source),
    setStatus: (key, value) => { if (scope.aborted) return; if (!value) delete state.statuses[key]; else state.statuses[key] = value; publish(); },
    setEditorText: value => { if (scope.aborted) return; state.editor = { id: randomUUID(), text: value }; publish(); },
  });
  // Not in Dialogs, which a plugin gets as its ctx.ui.
  const loginApi = (scope: AbortSignal): LoginDialogs => {
    const { select, input, notify, setStatus } = dialogApi(scope);
    return {
      select, input, notify, setStatus,
      model: () => { const session = isBound(bound) ? bound.session : undefined, model = session?.model; return model && session?.models.hasConfiguredAuth(model.provider) ? model : undefined; },
      search: (title, options, opts) => dialog(scope, id => ({ id, title, method: "search", options }), opts, text),
      secret: (title, placeholder, opts) => dialog(scope, id => ({ id, title, method: "secret", placeholder }), opts, text),
      browser: (title, page, opts) => dialog(scope, id => ({ id, title, method: "browser", ...page }), opts, () => undefined),
      wait: (title, message, opts) => dialog(scope, id => ({ id, title, method: "wait", message }), opts, () => undefined),
      paste: (title, page, opts) => dialog(scope, id => ({ id, title, method: "paste", ...page }), opts, text),
    };
  };
  const setModel = async (model: Parameters<Session["setModel"]>[0]) => {
    const owner = bound;
    if (!isBound(owner)) throw Error('the agent is not started');
    await owner.session.setModel(model);
    if (current(owner)) { readModel(owner.session); publish(); }
  };
  const announce = (topic?: TopicId, sendId?: string) => feed.answer(textResult(`model: ${state.model?.id ?? ""} · thinking ${state.thinking ?? "off"}`, "info"), topic, sendId);
  const stopped = (text: string) => {
    const items = feed.items(), input = items.findLastIndex(({ role }) => role.type === 'input');
    feed.failed(text, options.root && items[input]?.topic);
  };
  let queueChain: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queueChain.then(run, run);
    queueChain = next.catch(() => undefined);
    return next;
  };
  const hooks = {
    get ui() { return dialogApi(sessionStop.signal); },
    get login() { return loginApi(sessionStop.signal); },
    notify,
    shutdown: () => options.shutdown(),
  };
  const notice = (owner: Bound, topic: TopicId, name: string, text: string) => follow(owner, owner.session.append(TOPIC_NOTICE, { topic }, `${topicLine({ id: topic, name })} ${text}`, false));
  type Action = { type: 'name'; name: TopicName } | { type: 'archive'; archived: boolean };
  const topicEdit = (row: Topic, action: Action, by: 'user' | 'model'): TopicEdit | undefined => {
    if (action.type === 'archive') return row.archived === action.archived ? undefined : { topic: row.id, change: action };
    if (row.name === action.name) return;
    cancelName(row.id);
    return { topic: row.id, change: { ...action, by } };
  };
  const userEdit = (id: TopicId, action: Action, person: Person | undefined, exact = false): Promise<TopicResult> => locked(async (owner): Promise<TopicResult> => {
    const row = exact ? listedTopics().topics.find(topic => topic.id === id) : lookupTopic(id);
    if (!row) return { type: exact ? 'unchanged' : 'unknown' };
    const edit = topicEdit(row, action, 'user');
    if (!edit) return { type: 'unchanged' };
    const remaining = action.type === 'archive' && action.archived ? owner.remaining?.(row.id) : undefined;
    if (remaining?.length) {
      await owner.session.submit({
        type: 'custom', id: randomUUID(), mode: 'steer', customType: TOPIC_NOTICE, details: { topic: row.id }, display: false, wakes: true,
        content: `${topicLine(row)} ${inNotice(person)} archived this topic. Check what still needs to run and clean up what is no longer needed: ${remaining.join('; ')}. If the topic may have changed, check list_topics first. Do not post about cleanup, even when later reports or notices arrive. A post restores the topic. Post there only if work must continue there.`,
      }, { edit: { type: TOPIC, data: edit } });
    } else {
      await commit(owner, [edit]);
      if (current(owner)) {
        if (action.type === 'name') notice(owner, row.id, action.name, `${inNotice(person)} renamed this topic from "${row.name ?? NEW_TOPIC}" to "${action.name}".`);
        else notice(owner, row.id, row.name ?? NEW_TOPIC, `${inNotice(person)} ${action.archived ? 'archived this topic. Post into it only when it has new input.' : 'restored this topic from the archive.'}`);
      }
    }
    if (current(owner)) acted(person, action.type === 'name' ? `renamed the topic "${row.name ?? NEW_TOPIC}" to "${action.name}"` : `${action.archived ? 'archived' : 'restored'} the topic "${row.name ?? NEW_TOPIC}"`);
    return { type: 'changed' };
  });
  return {
    feed, attached, state, hooks, own, show, attach, ready, detach,
    join,
    get readers(): string[] { return readersOf(topics); },
    unreadCounts: (reader?: string): ReadonlyMap<TopicId, number> => counts.get(reader)?.published ?? none,
    acceptSeen: (report: SeenTime[], reader?: string): Promise<void> => locked(async owner => {
      const newest = feed.newestPosts(), accepted = new Map<TopicId, number>();
      for (const { topic, at } of report) {
        const row = lookupTopic(topic);
        if (!row) continue;
        const latest = newest.get(row.id), previous = accepted.get(row.id) ?? seenAt(topics, row.id, reader);
        if (latest === undefined || previous === undefined) continue;
        const time = Math.min(at, latest);
        if (time > previous) accepted.set(row.id, time);
      }
      if (accepted.size) await commit(owner, [], [seenEdit({ type: 'topics', times: [...accepted].map(([topic, at]) => ({ topic, at })) }, reader)]);
    }),
    ensureTopic: (topic: TopicId): Promise<void> => locked(async owner => { if (!hasTopic(topics, topic)) await commit(owner, [{ topic, change: { type: 'made' } }]); }),
    dropEmptyTopic: (topic: TopicId): Promise<void> => locked(async owner => { if (!listedTopics().topics.some(row => row.id === resolveTopic(topics, topic))) await commit(owner, [{ topic, change: { type: 'dropped' } }]); }),
    workTopic: (text: string, use?: 'resolve'): Promise<TopicId> => locked(async owner => {
      const { topic, edits } = openTopic(text, resolveTopicRef(topics, text), use);
      await commit(owner, edits);
      return topic;
    }),
    promptTopic: (text: string): Promise<TopicId | undefined> => locked(async owner => {
      const ref = fallbackTopic(topics, text), name = parseTopicName(text);
      if (ref.type !== 'known' && !name) return;
      const { topic, edits } = openTopic(text, ref.type !== 'known' && name ? { type: 'new', name } : ref, 'resolve', 'user');
      await commit(owner, edits);
      return topic;
    }),
    fileJob: (job: string, topic: TopicId): Promise<void> => locked(async owner => { await commit(owner, [], [{ type: JOB, data: { job, topic } satisfies JobTopic }]); }),
    workStarted: (topic: TopicId): Promise<void> => locked(async owner => { await commit(owner, restored(resolveTopic(topics, topic))); }),
    async jobTopic(command: string, assign: (topic: TopicId) => void): Promise<TopicId | undefined> {
      const owner = bound, ids = feed.turnTopicIds(), fallback = ids[0] ?? firstTopic(topics);
      if (!isBound(owner) || !fallback) return;
      const config = options.root?.(), small = config?.small;
      await locked(async () => { await commit(owner, restored(fallback)); }, owner);
      if (ids.length > 1 && small && current(owner)) {
        const controller = new AbortController(); choosing.add(controller);
        void (async () => {
          const candidates = await feed.turnTopics();
          if (!current(owner)) return;
          const index = await chooseTopic(small, command, candidates.map(({ topic, text }) => ({ name: lookupTopic(topic)?.name, text })), controller.signal, config.namingDeadlineMs);
          if (!current(owner)) return;
          const topic = lookupTopic(candidates[index].topic)?.id;
          if (topic && topic !== resolveTopic(topics, fallback)) assign(topic);
        })().catch(error => { if (!controller.signal.aborted && current(owner)) config.warning(error); }).finally(() => { choosing.delete(controller); });
      }
      return fallback;
    },
    async post(call: string, destination: string | (() => Promise<string>), message: string, refs: readonly number[] = []): Promise<{ type: 'new' | 'replayed'; text: string }> {
      return locked(async owner => {
        const previous = postMessage(topics, call);
        if (previous) return { type: 'replayed', text: `Posted to ${topicLabel(topics, previous.topic)}.` };
        if (!message.trim()) throw Error('The message is empty');
        const seen = new Set<number>();
        const inputs = refs.map(entry => {
          const input = feed.unfiledInput(entry);
          if (!Number.isSafeInteger(entry) || seen.has(entry) || !input) throw Error(`Invalid or already filed input reference: ${entry}`);
          seen.add(entry);
          return input;
        });
        const text = typeof destination === 'string' ? destination : await destination();
        if (!current(owner)) throw refuse('the session changed', { kind: 'stale' });
        const ref = resolveTopicRef(topics, text), { topic, edits } = openTopic(text, ref);
        const name = ref.type === 'new' ? ref.name : lookupTopic(topic)?.name ?? NEW_TOPIC;
        const at = feed.postAt(call) ?? Date.now();
        const floor = seenAt(topics, topic) === undefined ? [seenEdit({ type: 'floor', at: newestPostAt(topics, call) })] : [];
        const placements = inputs.map(({ entry, at, person }): Edit => ({ type: MESSAGE, data: { type: 'entry', entry, at, topic, line: storedLine(topics, topic, { name, person }) } }));
        await commit(owner, edits, [...floor, ...placements, { type: MESSAGE, data: { type: 'post', call, topic, at, message } }]);
        return { type: 'new', text: `Posted to ${ref.type === 'new' ? 'new topic' : 'topic'} ${topic}: ${name}${ref.type === 'known' && edits.length ? ' (restored from the archive)' : ''}.` };
      });
    },
    async annotatePost(call: string, answer: Promise<unknown>): Promise<void> {
      const owner = bound, annotations = await answer;
      if (!Array.isArray(annotations) || !annotations.length || !isBound(owner) || !current(owner)) return;
      await locked(async () => { if (postMessage(topics, call)) await commit(owner, [], [{ type: POST_ANNOTATIONS, data: copyJson({ call, annotations }) }]); }, owner);
    },
    prepareCommand: (topic: TopicId, command: string): Promise<void> => locked(async owner => {
      const edits: TopicEdit[] = hasTopic(topics, topic) ? [] : [{ topic, change: { type: 'made' } }];
      const name = parseTopicName(normalizeTopicName(replaceControlCharacters(command.split('\n')[0] ?? '')).slice(0, 200));
      if (name && !topicRow(topics, topic)?.name) edits.push({ topic, change: { type: 'name', name, by: 'command' } });
      await commit(owner, edits);
    }),
    async abort(target: AbortTarget): Promise<'done' | 'missing'> {
      switch (target) {
        case 'command': {
          const running = state.bash.find(item => item.phase === 'running');
          if (!running) return 'missing';
          running.phase = 'cancelling'; publish(); options.abortCommand(); return 'done';
        }
        case 'turn': await bound?.session?.abort(); return 'done';
      }
    },
    nameTopic: (id: TopicId, name: TopicName, person?: Person) => userEdit(id, { type: 'name', name }, person),
    archiveTopic: (id: TopicId, archived: boolean, exact = false, person?: Person) => userEdit(id, { type: 'archive', archived }, person, exact),
    editTopic: (task: TaskId, text: string, action: { type: 'archive' } | { type: 'name'; name: TopicName }) => locked(owner => owner.session.commitToolEdit(task, () => {
      const ref = resolveTopicRef(topics, text, 'existing');
      const row = ref.type === 'known' ? topicRow(topics, ref.topic) : undefined;
      if (!row) return { error: topicError(text, { type: ref.type === 'ambiguous' ? 'ambiguous' : 'unknown' }) };
      const edit = topicEdit(row, action.type === 'archive' ? { type: 'archive', archived: true } : action, 'model');
      return { text: action.type === 'archive' ? `Topic ${row.id} is archived.` : `Topic ${row.id} is named "${action.name}".`, ...(edit && { edit: { type: TOPIC, data: edit } }) };
    })),
    mergeTopic: (source: TopicId, target: TopicId, person?: Person): Promise<TopicResult> => locked(async (owner): Promise<TopicResult> => {
      const from = lookupTopic(source), into = lookupTopic(target);
      if (!from || !into) return { type: 'unknown' };
      if (from.id === into.id) return { type: 'refused', reason: 'same' };
      const marks = markedReaders(topics).flatMap((reader): Edit[] => {
        const fromAt = seenAt(topics, from.id, reader), intoAt = seenAt(topics, into.id, reader);
        let seen: number | undefined;
        if (fromAt !== undefined && intoAt !== undefined) {
          const first = feed.firstUnreadAt(from.id, fromAt);
          if (first !== undefined) { if (first - 1 < intoAt) seen = first - 1; }
          else if (fromAt > intoAt && feed.firstUnreadAt(into.id, intoAt) === undefined) seen = fromAt;
        }
        return seen === undefined ? [] : [seenEdit({ type: 'topics', times: [{ topic: into.id, at: seen }] }, reader)];
      });
      await commit(owner, [{ topic: from.id, change: { type: 'merge', into: into.id } }], marks);
      notice(owner, into.id, into.name ?? 'New topic', `${inNotice(person)} merged topic "${from.name ?? 'New topic'}" (${from.id}) into this topic; use this topic for it.`);
      acted(person, `merged the topic "${from.name ?? NEW_TOPIC}" into "${into.name ?? NEW_TOPIC}"`);
      return { type: 'changed' };
    }),
    moveMessage: (epoch: string, seq: number, target: TopicId, mover?: Person): Promise<TopicResult> => locked(async (owner): Promise<TopicResult> => {
      if (epoch !== feed.epoch) return { type: 'refused', reason: 'stale' };
      const row = lookupTopic(target); if (!row) return { type: 'unknown' };
      const found = feed.messageAt(seq);
      if (!found) return { type: 'refused', reason: 'row' };
      const { person, ...message } = found;
      const source = message.type === 'post' ? postMessage(topics, message.call)?.topic : messageTopic(topics, message.entry);
      if (source === row.id) return { type: 'unchanged' };
      const release = await feed.prepareMove(seq);
      try {
        if (!current(owner) || epoch !== feed.epoch) return { type: 'refused', reason: 'stale' };
        const edits: Edit[] = [];
        if (message.type === 'post' && source) {
          for (const reader of markedReaders(topics)) {
            const from = seenAt(topics, source, reader), into = seenAt(topics, row.id, reader);
            if (from !== undefined && into !== undefined && message.at <= from && message.at > into && feed.firstUnreadAt(row.id, into) === undefined) edits.push(seenEdit({ type: 'topics', times: [{ topic: row.id, at: message.at }] }, reader));
          }
        }
        const [entry] = message.type === 'entry' && source ? await owner.session.store.entries([message.entry]) : [];
        const from = source && topicRow(topics, source)?.name;
        await commit(owner, [], [...edits, { type: MESSAGE, data: { ...message, topic: row.id, ...(message.type === 'entry' && !source && { line: storedLine(topics, row.id, { person }) }) } }]);
        if (entry) notice(owner, row.id, row.name ?? NEW_TOPIC, `${inNotice(mover)} moved the message "${firstWords(entry)}" from topic "${from ?? NEW_TOPIC}" (${source}) into this topic; answer it here.`);
        acted(mover, `moved a message to the topic "${row.name ?? NEW_TOPIC}"`);
        return { type: 'changed' };
      } finally { release(); }
    }),
    acted, writerOf,
    get topics(): Topics { return topics; },
    get people() { return people(); },
    get shared() { return shared(); },
    stamp,
    topicsState: listedTopics,
    recentTopics,
    get failure() { return failure; },
    get life() { return life; },
    set life(next: Life) { setLife(next); },
    get root() { return root; },
    get sessionStop(): AbortSignal { return sessionStop.signal; },
    get dialogStop(): AbortSignal { return dialogStop.signal; },
    get compaction() { return compaction; },
    get compactRequest() { return compactRequest; },
    set compactRequest(next: { ended: boolean } | undefined) { compactRequest = next; },
    bashOutput(id: string, delta: string) {
      const card = state.bash.find(item => item.id === id);
      if (!card || card.phase === 'completed') return;
      card.output = appendBashOutput(card.output, delta);
      bashTimer ??= later(() => { publish(); }, FLUSH_MS);
    },
    publish, status, background, running, cancelDialogs, removeDialog, finishCompaction, fail, sessionStats, setModel, announce, stopped, serial,
    close: () => { closed = true; stopEvents(); clearUnread(); cancelTopicModels(); cancelDialogs(); sessionStop.abort(); clearTimeout(bashTimer); feed.close(); rmSync(options.dir, { recursive: true, force: true }); },
  };
}
