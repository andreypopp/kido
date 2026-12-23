import { SEEN, foldSeen, stepSeen, seenAt, newestPostAt, type SeenEdit } from './koa-seen.ts';
import { noTopics, foldTopics, stepTopics, topicSnapshot, topicRow, firstTopic, allTopics, hasTopic, canClaimFirstTopic, messageTopic, storedMessage, userCount, fallbackTopic, postMessage, MESSAGE, resolveTopic, TOPIC, BASH, JOB, type JobTopic, type TopicEdit, type Topics, type Small, type MessageKey, nameTopic, chooseTopic, classifyMessage, nameable, resolveTopicRef, topicLabel } from './koa-topics.ts';
import { newTopicId, parseTopicName, normalizeTopicName, relationWords, type AgentRef, type Relation, type TopicId, type TopicName } from './records.ts';
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { AgentSession, AgentSessionEvent, AgentSessionRuntime, SessionEntry } from "@earendil-works/pi-coding-agent";
import { transcript, appendBashOutput, POST_ANNOTATIONS } from "./koa-transcript.ts";
import { attachments } from "./koa-attach.ts";
import { prompts } from "./koa-queue.ts";
import { later } from "./koa-timer.ts";
import { errorText, replaceControlCharacters, utf8Prefix, contentText } from "./text.ts";
import { markdownLine } from "./markdown-line.ts";
import { wasQueued, type Agent, type Dialogs } from "./koa-agents.ts";
import { newestActivityFirst, type SeenTime, type Life, type AbortTarget, type StateDraft, type StateData, type Dialog, type DialogAnswer, type CommandResult } from "./koa-records.ts";
import { agentDetails } from './koa-delivery.ts';
import { isInputForm } from './runs.ts';

const FLUSH_MS = 50;

type Root = { value: "idle" | "working" | "done" | "error"; message: string };
export type Own = Omit<StateData, "agents" | "edit" | "pathEditor" | "jobs">;
type Replaced = "new" | "resume" | "fork" | undefined;
type Message = Extract<AgentSessionEvent, { type: 'message_end' }>['message'];
type Cursor = { manager: AgentSession['sessionManager']; leaf: SessionEntry | null; count: number };
type FeedWork = { type: 'entry'; entry: SessionEntry } | { type: 'event'; event: AgentSessionEvent }
  | { type: 'saved-result'; message: Extract<Message, { role: 'toolResult' }> }
  | { type: 'input'; key: Extract<MessageKey, { type: 'user' }>; text: string };
type TopicResult = { type: 'changed' | 'unchanged' | 'unknown' } | { type: 'refused'; reason: 'running' | 'same' | 'stale' | 'row' };

export type TopicModels = { small: Small | undefined; warning(error: unknown): void; namingDeadlineMs: number };
type ViewOptions = {
  root?: () => TopicModels | undefined;
  sessionEntryToContextMessages: typeof import('@earendil-works/pi-coding-agent').sessionEntryToContextMessages;
  dir: string;
  metrics: boolean;
  attached: ReturnType<typeof attachments>;
  name: string | undefined;
  cwd: string;
  home: string;
  agent(): { session: AgentSession; runtime: AgentSessionRuntime; extension?: Agent['extension'] };
  compose(own: Own): StateDraft;
  status(value: Root["value"] | "clear", message: string, dialog: string | undefined): void;
  title(own: Own): void;
  closed(): boolean;
  cancelEditor(): void;
  shutdown(): void;
  changed(): void;
};

export type AgentView = ReturnType<typeof createView>;

const sidebarLine = (text: string): string => markdownLine(text.replace(/^(?:[^\S\n]*\n)+/, ''));

function readCursor({ sessionManager: manager }: AgentSession): Cursor {
  return { manager, leaf: manager.getLeafEntry() ?? null, count: manager.getEntryCount() };
}

export function createView(options: ViewOptions) {
  let topics = noTopics(), seen = foldSeen([]);
  let published = new Map<TopicId, number>(), actual = new Map<TopicId, number>(), unreadTimer: ReturnType<typeof later> | undefined;
  const clearUnread = () => { clearTimeout(unreadTimer); unreadTimer = undefined; published.clear(); actual.clear(); };
  const syncUnread = () => {
    const next = new Map(feed.unreadTopics().flatMap(({ topic, count }) => {
      const row = topicRow(topics, topic);
      return row && !row.archived ? [[topic, count] as const] : [];
    }));
    const rise = [...next].some(([topic, count]) => count > (actual.get(topic) ?? 0));
    actual = next;
    let fell = false;
    for (const [topic, count] of published) {
      const current = actual.get(topic) ?? 0;
      if (current >= count) continue;
      if (current) published.set(topic, current); else published.delete(topic);
      fell = true;
    }
    const waiting = [...actual].some(([topic, count]) => count > (published.get(topic) ?? 0));
    if (rise || !waiting) { clearTimeout(unreadTimer); unreadTimer = undefined; }
    if (waiting) unreadTimer ??= later(() => { unreadTimer = undefined; published = new Map(actual); options.changed(); }, 300);
    return fell;
  };
  const listedTopics = () => {
    const activity = pendingPrompts.topics();
    for (const [topic, at] of feed.topicActivity()) activity.set(topic, Math.max(activity.get(topic) ?? at, at));
    return topicSnapshot(topics, activity);
  };
  const recentTopics = (count: number) => listedTopics().topics.filter(row => !row.archived).sort((a, b) => newestActivityFirst(a.at, b.at)).slice(0, count);
  let cursor: Cursor | undefined;
  let delivered = new WeakSet<Message>();
  const deferred: FeedWork[] = [];
  let draining = false;
  const naming = new Map<TopicId, AbortController>(), choosing = new Set<AbortController>();
  const cancelTopicModels = () => {
    for (const controller of [...naming.values(), ...choosing]) controller.abort();
    naming.clear(); choosing.clear();
  };
  let turnPublishPending = false;
  const feed = transcript({ dir: options.dir, flushMs: FLUSH_MS, metrics: options.metrics, sessionEntryToContextMessages: options.sessionEntryToContextMessages, ...(options.root ? { topics: () => topics, topicSeenAt: (topic: TopicId) => seenAt(seen, topics, topic), activityChanged: () => publish(), turnChanged: () => {
    if (turnPublishPending || !state.turn || compaction && !compaction.turn) return;
    turnPublishPending = true;
    queueMicrotask(() => { if (turnPublishPending && !stopping()) publish(); });
  }, unreadChanged: () => { if (syncUnread()) options.changed(); } } : {}) });
  const appendTopic = (customType: string, data: unknown) => {
    options.agent().session.sessionManager.appendCustomEntry(customType, data);
    sync();
  };
  const appendSeen = (edit: SeenEdit) => appendTopic(SEEN, edit);
  const editTopic = (edit: TopicEdit) => {
    if (edit.change.type === 'merge' || edit.change.type === 'dropped' || edit.change.type === 'name' && edit.change.by === 'user') { naming.get(edit.topic)?.abort(); naming.delete(edit.topic); }
    appendTopic(TOPIC, edit);
  };
  const lookupTopic = (id: TopicId) => topicRow(topics, resolveTopic(topics, id));
  const ensureTopic = (topic: TopicId) => { if (!hasTopic(topics, topic)) editTopic({ topic, change: { type: 'made' } }); };
  const named = (topic: TopicId, text: string) => {
    const config = options.root?.();
    if (!config?.small || naming.has(topic) || !nameable(topics, topic)) return;
    const owner = options.agent().session, controller = new AbortController(); naming.set(topic, controller);
    void nameTopic(config.small, text, controller.signal, config.namingDeadlineMs).then(name => serial(async () => {
      if (controller.signal.aborted || stopping() || options.agent().session !== owner || resolveTopic(topics, topic) !== topic || !nameable(topics, topic)) return;
      editTopic({ topic, change: { type: 'name', name, by: 'model' } }); publish();
    })).catch(error => { if (!controller.signal.aborted) config.warning(error); }).finally(() => { if (naming.get(topic) === controller) naming.delete(topic); });
  };
  const { attached } = options;
  const pendingPrompts = prompts(topic => resolveTopic(topics, topic));
  let compaction: { value: Root['value']; turn?: StateData["turn"] } | undefined;
  let compactRequest: { ended: boolean; topic?: TopicId; sendId?: string } | undefined;
  let life: Life = { type: "starting" };
  let closed = false;
  const stopping = () => closed || options.closed();
  const state: Omit<Own, "life" | "queue"> = { bash: [], get compaction() { return compaction ? "running" : "idle"; }, aborted: false, name: options.name ?? "", levels: [], cwd: options.cwd, home: options.home, dialogs: [], statuses: {} };
  const own = (): Own => ({ ...state, queue: pendingPrompts.view(), life });
  let root: Root = { value: "idle", message: "" };
  const nameSession = (name: string | undefined) => {
    state.name = options.name ?? name ?? "";
    if (options.name === undefined && !name) options.agent().session.setSessionName("koa");
  };
  let lastText = "";
  const publish = (dialogsChanged = false) => {
    turnPublishPending = false;
    if (options.root) syncUnread();
    options.changed();
    if (life.type === 'starting' && !dialogsChanged) return;
    const next = options.compose(own());
    feed.state('topics' in next ? { ...next, turn: next.turn && { ...next.turn, topics: compaction && !compaction.turn ? [] : [...feed.turnTopicIds(next.turn.from)] } } : next);
  };
  const status = (value: Root["value"] | "clear", message: string) => {
    if (value !== "clear") root = { value, message };
    options.status(value, message, state.dialogs[0]?.title);
    options.changed();
  };
  const background = (work: Promise<unknown>) => { void work.catch(error => { if (!stopping()) process.stderr.write(`koa: ${errorText(error)}\n`); }); };
  let sessionStop = new AbortController();
  let waiters: ((result: 'event' | 'stopped') => void)[] = [];
  const wake = (result: 'event' | 'stopped') => {
    const ready = waiters; waiters = [];
    for (const resolve of ready) resolve(result);
  };
  const newSessionScope = () => { cancelTopicModels(); wake('stopped'); sessionStop.abort(); sessionStop = new AbortController(); };
  const pending = new Map<string, (answer: DialogAnswer) => void>();
  const dialogTimers = new Map<string, NodeJS.Timeout>();
  const cancelDialogs = () => {
    for (const timer of dialogTimers.values()) clearTimeout(timer);
    dialogTimers.clear();
    state.dialogs = [];
    for (const resolve of pending.values()) resolve({ type: 'cancelled' });
    pending.clear();
  };
  const running = () => !stopping() && life.type === "ready";
  const finishCompaction = (result: Extract<CommandResult, { type: "compaction" }>["state"] | { type: 'done' }, willRetry = false) => {
    if (compactRequest) compactRequest.ended = true;
    if (result.type !== 'done') feed.command({ type: "compaction", state: result }, compactRequest?.topic, compactRequest?.sendId);
    if (compaction && !willRetry) {
      if (compaction.turn) state.turn = compaction.turn; else delete state.turn;
      status(result.type === "failed" ? "error" : compaction.value, lastText);
    }
    compaction = undefined;
    publish();
  };
  const fail = (error: unknown) => {
    cancelTopicModels(); cancelDialogs();
    life = { type: "failed", at: Date.now(), message: errorText(error) };
    delete state.turn; state.statuses = {}; dropBash();
    process.stderr.write(`koa: ${life.message}\n`);
    status("clear", lastText); publish(true);
  };
  let sampled: (Cursor & { file: string | undefined; window: number | undefined; result: ReturnType<AgentSession['getSessionStats']> }) | undefined;
  const sessionStats = () => {
    const { session } = options.agent(), next = readCursor(session);
    const { manager, leaf, count } = next;
    const file = session.sessionFile, window = (session.routedModel?.model ?? session.model)?.contextWindow;
    if (sampled?.manager === manager && sampled.leaf === leaf && sampled.count === count && sampled.file === file && sampled.window === window) return sampled.result;
    const result = session.getSessionStats();
    sampled = { ...next, file, window, result };
    return result;
  };
  const stats = (notify = true) => {
    const result = sessionStats(), usage = result.contextUsage, before = state.context;
    if (before?.tokens !== usage?.tokens || before?.window !== usage?.contextWindow || before?.percent !== usage?.percent) {
      state.context = usage && { tokens: usage.tokens, window: usage.contextWindow, percent: usage.percent };
      if (notify) publish();
    }
    return result.totalMessages;
  };
  const levels = (notify = true) => { state.levels = options.agent().session.getAvailableThinkingLevels(); if (notify) publish(); };
  const itemLine = (item: ReturnType<typeof feed.items>[number]): string => {
    if (item.kind === 'user' && !item.text.startsWith('/')) return sidebarLine(item.text);
    if (item.kind === 'assistant' && (!options.root || item.post)) {
      for (let i = item.blocks.length - 1; i >= 0; i--) {
        const block = item.blocks[i];
        if (block.type === 'text') { const line = sidebarLine(block.text); if (line) return line; }
      }
    }
    return '';
  };
  const restoreMessage = () => {
    lastText = '';
    const items = feed.items();
    for (let i = items.length - 1; i >= 0 && !lastText; i--) lastText = itemLine(items[i]);
    status(root.value, lastText);
  };
  const rebuild = (next: Cursor) => {
    const branch = next.manager.getBranch();
    sampled = undefined;
    topics = options.root ? foldTopics(branch) : noTopics();
    if (options.root) seen = foldSeen(next.manager.getEntries());
    delivered = new WeakSet(); deferred.length = 0;
    cursor = next;
    try { feed.rebuild(branch, state.sessionId); }
    catch (error) { cursor = undefined; throw error; }
    nameSession(options.name ?? options.agent().session.sessionName);
    restoreMessage();
  };
  const sync = (load = false, live?: Message, notify = true) => {
    const prior = cursor;
    if (!prior && !load) return;
    const current = readCursor(options.agent().session), { manager, leaf, count } = current;
    if (prior?.manager !== manager) { rebuild(current); return; }
    if (leaf !== prior.leaf || count !== prior.count) {
      const suffix: SessionEntry[] = [], delta = count - prior.count;
      let entry = leaf;
      while (entry && entry !== prior.leaf && suffix.length < delta) {
        suffix.push(entry);
        if (entry.parentId === null) entry = null;
        else {
          const parent = manager.getEntry(entry.parentId);
          if (!parent) { rebuild(current); return; }
          entry = parent;
        }
      }
      if (entry !== prior.leaf || suffix.length !== delta) { rebuild(current); return; }
      cursor = current;
      for (const saved of suffix.reverse()) {
        const user = options.root && saved.type === 'message' && saved.message.role === 'user' ? saved.message : undefined;
        const key = user && { type: 'user' as const, at: user.timestamp, index: userCount(topics, user.timestamp) };
        if (options.root) { stepTopics(topics, saved); stepSeen(seen, saved); }
        if (saved.type === 'session_info') state.name = options.name ?? saved.name?.trim() ?? '';
        const alreadyShown = saved.type === 'message' && (saved.message === live || delivered.delete(saved.message));
        if (alreadyShown) {
          if (options.root && saved.type === 'message' && saved.message.role === 'toolResult') deferred.push({ type: 'saved-result', message: saved.message });
        } else if (!(saved.type === 'custom_message' && !saved.display)) deferred.push({ type: 'entry', entry: saved });
        if (user && key && !messageTopic(topics, key)) deferred.push({ type: 'input', key, text: contentText(user.content) });
      }
    }
    if (!deferred.length || draining) return;
    draining = true;
    let next = 0;
    let changed = false;
    try {
      while (next < deferred.length) {
        const work = deferred[next];
        if (work.type === 'event') { next++; dispatch(work.event); continue; }
        if (work.type === 'saved-result') { next++; feed.recordSavedResult(work.message); continue; }
        if (work.type === 'input') { next++; classifyInput(work.key, work.text); continue; }
        const { entry } = work;
        if (entry.type === 'message' && entry.message.role === 'bashExecution') {
          const card = state.bash[0];
          if (card && card.phase !== 'completed') break;
          feed.appendEntry(entry, card?.sendId ? { id: card.sendId, text: card.command } : undefined);
          if (card) { state.bash.shift(); changed = true; }
        } else {
          if (options.root && entry.type === 'custom_message' && entry.display) {
            const details = agentDetails(entry.details), at = Date.parse(entry.timestamp);
            if (details && !details.topic && isInputForm(details.inbound.form)) classifyInput({ type: 'delivery', at, index: feed.deliveryIndex(at) }, details.body,
              { ...details.agent, relation: 'relation' in details.inbound ? details.inbound.relation : undefined });
          }
          for (const item of feed.appendEntry(entry)) {
            const line = itemLine(item);
            if (line) { lastText = line; status(root.value, line); }
          }
        }
        next++;
      }
    } finally { deferred.splice(0, next); draining = false; }
    if (changed && notify) publish();
  };
  const refresh = () => {
    if (life.type === "failed" || stopping()) return;
    if (life.type !== "switching" && life.type !== "reloading") life = { type: "starting" };
    const { session, runtime } = options.agent();
    state.sessionId = session.sessionId;
    state.model = session.model; state.thinking = session.thinkingLevel; state.sessionFile = session.sessionFile;
    levels(false);
    state.cwd = runtime.cwd;
    publish(true); sync(true);
    options.title(own());
    const count = stats(false);
    if (life.type === "starting" || life.type === "switching" || life.type === "reloading") { life = { type: "ready" }; publish(); }
    return count;
  };
  let bashTimer: NodeJS.Timeout | undefined;
  const dropBash = () => { clearTimeout(bashTimer); bashTimer = undefined; state.bash = []; };
  let bashSerial = 0;
  const settleBash = () => sync();
  let outcome: "done" | "error" = "done";
  const event = (event: AgentSessionEvent): void => {
    if (life.type === "failed" || stopping()) return;
    sync(false, event.type === 'message_start' || event.type === 'message_end' ? event.message : undefined, event.type !== 'agent_settled' && event.type !== 'compaction_end');
    if (event.type === 'message_end' && (event.message.role === 'custom' || options.root && event.message.role === 'user')) {
      const signal = sessionStop.signal;
      background(Promise.resolve().then(() => { if (!signal.aborted && life.type !== 'failed' && !stopping()) sync(); }));
    }
    if ((event.type === 'message_end' || event.type === 'message_start') && event.message.role === 'custom') return;
    if (event.type === 'message_end') delivered.add(event.message);
    if (deferred.length && event.type !== 'bash_execution_update') deferred.push({ type: 'event', event });
    else dispatch(event);
  };
  const dispatch = (event: AgentSessionEvent) => {
    switch (event.type) {
      case "bash_execution_update": {
        const execution = state.bash.find(item => item.id === event.id);
        if (execution && execution.phase !== "completed") {
          execution.output = appendBashOutput(execution.output, event.delta);
          bashTimer ??= later(() => { bashTimer = undefined; publish(); }, FLUSH_MS);
        }
        break;
      }
      case "message_start": {
        if (event.message.role === "user") {
          const sent = pendingPrompts.start(event.message, wasQueued(event.message));
          if (options.root && sent?.topic) {
            const row = lookupTopic(sent.topic);
            if (row?.archived) editTopic({ topic: row.id, change: { type: 'archive', archived: false } });
            const index = feed.userIndex(event.message.timestamp);
            appendTopic(MESSAGE, { type: 'user', topic: sent.topic, at: event.message.timestamp, index, ...(sent.spoken && { spoken: sent.spoken }) });
            named(sent.topic, sent.text);
            options.agent().extension?.chatMessage(sent.text, sent.spoken);
          }
          attached.consume(sent?.attachments.map(file => file.id) ?? [], "used");
        }
        feed.message(event.message, "start");
        if (event.message.role === "user") publish();
        break;
      }
      case "message_update": {
        const delta = event.assistantMessageEvent;
        feed.message(event.message, "update");
        if (delta.type === 'toolcall_end') feed.completeToolCall(delta.toolCall.id);
        if (delta.type === 'thinking_start' || delta.type === 'thinking_end' || delta.type === 'text_start' || delta.type === 'text_end') feed.textTime(delta.contentIndex, delta.type.endsWith('_start') ? 'started' : 'ended', Date.now());
        break;
      }
      case "message_end": {
        const sent = event.message.role === 'user' ? pendingPrompts.current() : undefined;
        const user = event.message.role === "user";
        const item = feed.message(event.message, "end", event.message.role === "assistant" ? Date.now() : undefined, sent?.attachments,
          sent?.sendId ? { id: sent.sendId, text: sent.text } : undefined);
        const line = item && itemLine(item);
        if (event.message.role === "user") {
          pendingPrompts.end(event.message);
          if (sent?.warning) hooks.notify(sent.warning, "warning");
        }
        if (event.message.role === "assistant") {
          outcome = event.message.stopReason === "error" ? "error" : "done";
        }
        if (line) { lastText = line; status(root.value, line); }
        if (options.root || user) publish();
        break;
      }
      case "tool_execution_start": feed.toolRunning(event.toolCallId, Date.now()); break;
      case "tool_execution_update": feed.toolPartial(event.toolCallId, event.partialResult.content); break;
      case "tool_execution_end": feed.toolDone(event.toolCallId, event.result.content, event.isError, Date.now(), event.durationMs, event.result.structuredContent, event.result.details); break;
      case "agent_start": state.turn = { since: Date.now(), from: feed.items().length }; state.aborted = false; outcome = "done"; status("working", lastText); publish(); break;
      case "compaction_start": compaction ??= { value: root.value, ...(state.turn ? { turn: state.turn } : {}) }; state.turn ??= { since: Date.now(), from: feed.items().length }; feed.command({ type: "compaction", state: { type: "running" } }, compactRequest?.topic, compactRequest?.sendId); status("working", lastText); publish(); break;
      case "agent_settled":
        delete state.turn; state.aborted = event.aborted; state.sessionFile = options.agent().session.sessionFile;
        stats(false); status(event.aborted ? "idle" : outcome, lastText); publish(); wake('event');
        break;
      case "thinking_level_changed": state.thinking = event.level; publish(); break;
      case "session_info_changed": nameSession(event.name); options.title(own()); publish(); break;
      case "compaction_end":
        stats(false);
        if (event.result) finishCompaction({ type: 'done' }, event.willRetry);
        else if (event.errorMessage) finishCompaction({ type: "failed", message: event.errorMessage }, event.willRetry);
        else finishCompaction({ type: "cancelled" }, event.willRetry);
        break;
      case "turn_end": stats(); break;
    }
  };
  const resetSession = () => {
    clearUnread(); seen = foldSeen([]);
    cancelTopicModels(); wake('stopped');
    topics = noTopics(); cursor = sampled = undefined; deferred.length = 0; delivered = new WeakSet();
    state.aborted = false; delete state.turn; delete state.editor; delete state.context;
    options.cancelEditor(); dropBash(); pendingPrompts.reset(); attached.reset();
    compaction = undefined; outcome = "done"; lastText = ""; state.statuses = {};
    status("idle", "");
  };
  let switchingUI: (() => void)[] | undefined;
  const ui = (run: () => void) => { if (switchingUI) switchingUI.push(run); else run(); };
  const removeDialog = (id: string, answer: DialogAnswer = { type: 'cancelled' }) => {
    clearTimeout(dialogTimers.get(id)); dialogTimers.delete(id);
    state.dialogs = state.dialogs.filter(dialog => dialog.id !== id);
    const resolve = pending.get(id); pending.delete(id); resolve?.(answer);
    status(root.value, root.message); publish(true);
  };
  const dialog = <T,>(build: (id: string, timing: { timeout?: number; expires?: number }) => Dialog, opts: { signal?: AbortSignal; timeout?: number } | undefined, map: (answer: DialogAnswer) => T): Promise<T> => new Promise(resolve => {
    if (opts?.signal?.aborted || stopping()) { resolve(map({ type: 'cancelled' })); return; }
    const id = randomUUID(), timeout = opts?.timeout;
    const abort = () => removeDialog(id);
    pending.set(id, answer => { opts?.signal?.removeEventListener("abort", abort); resolve(map(answer)); });
    opts?.signal?.addEventListener("abort", abort, { once: true });
    state.dialogs.push(build(id, timeout !== undefined ? { timeout, expires: Date.now() + timeout } : {}));
    if (timeout !== undefined) dialogTimers.set(id, later(() => removeDialog(id), timeout));
    status(root.value, root.message); publish(true);
  });
  const text = (answer: DialogAnswer) => answer.type === "value" ? answer.value : undefined;
  const dialogApi: Dialogs = {
    select: (title, choices, opts) => dialog((id, timing) => ({ id, title, method: "select", options: choices, ...timing }), opts, text),
    input: (title, placeholder, opts) => dialog((id, timing) => ({ id, title, method: "input", placeholder, ...timing }), opts, text),
    confirm: (title, message, opts) => dialog((id, timing) => ({ id, title, method: "confirm", message, ...timing }), opts, answer => answer.type === "confirmed" && answer.confirmed),
    editor: (title, prefill) => dialog(id => ({ id, title, method: "editor", prefill }), undefined, text),
    notify: (message, type) => ui(() => feed.notify(message, type ?? "info")),
    setStatus: (key, value) => ui(() => { if (!value) delete state.statuses[key]; else state.statuses[key] = value; publish(); }),
    setEditorText: value => ui(() => { state.editor = { id: randomUUID(), text: value }; publish(); }),
  };
  const setModel = async (model: Parameters<AgentSession["setModel"]>[0]) => { await options.agent().session.setModel(model); state.model = model; levels(false); publish(); };
  const announce = (topic?: TopicId, sendId?: string) => feed.notify(`model: ${state.model?.id ?? ""} · thinking ${state.thinking ?? "off"}`, "info", topic, sendId);
  const replaySwitching = () => { const buffered = switchingUI; switchingUI = undefined; for (const run of buffered ?? []) run(); };
  const replaced = (kind: Replaced) => {
    if (kind) {
      try {
        const count = refresh();
        feed.notify(kind === "new" ? "new session" : `session: ${state.name} · ${count ?? 0} messages`, "info");
      } catch (error) {
        feed.rebuild([], state.sessionId); feed.notify(errorText(error), "error");
        life = { type: "ready" }; options.title(own()); publish();
      }
    } else { life = { type: "ready" }; publish(); }
    replaySwitching();
  };
  let queueChain: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queueChain.then(run, run);
    queueChain = next.catch(() => undefined);
    return next;
  };
  const reloadBusy = () => !running() || !!state.turn || compaction || compactRequest && !compactRequest.ended || state.bash.some(item => item.phase !== "completed") || pendingPrompts.view().steering.length || pendingPrompts.view().followUp.length || state.dialogs.length;
  const hooks = {
    ui: dialogApi,
    onEvent: event,
    rebind: (session: AgentSession) => {
      cancelDialogs(); newSessionScope(); resetSession();
      state.sessionId = session.sessionId; state.cwd = session.sessionManager.getCwd();
      delete state.sessionFile; delete state.model; delete state.thinking; state.levels = [];
    },
    replacing: () => { cancelDialogs(); newSessionScope(); switchingUI = []; life = { type: "switching" }; publish(); },
    replaced,
    replaceFailed: (error: unknown, torn: boolean) => { replaySwitching(); if (torn) { resetSession(); fail(error); } else { life = { type: "ready" }; publish(); } },
    treeNavigated: (editorText: string | undefined) => { cancelTopicModels(); sync(true); if (editorText) state.editor = { id: randomUUID(), text: editorText }; publish(); },
    notify: (message: string, level: "info" | "warning" | "error") => feed.notify(message, level),
    shutdown: () => options.shutdown(),
  };
  const restoreTopic = (topic: TopicId) => {
    if (lookupTopic(topic)?.archived) editTopic({ topic, change: { type: 'archive', archived: false } });
    return topic;
  };
  const workTopic = (text: string, ref: ReturnType<typeof resolveTopicRef>, use: 'restore' | 'resolve' = 'restore', by: 'user' | 'model' = 'model'): TopicId => {
    if (ref.type === 'known') return use === 'restore' ? restoreTopic(ref.topic) : ref.topic;
    if (ref.type !== 'new') throw Error(`${ref.type === 'ambiguous' ? 'Ambiguous' : 'Unknown'} topic: ${text}\n${allTopics(topics).map(row => topicLabel(topics, row.id)).join('\n')}`);
    let topic = newTopicId();
    while (hasTopic(topics, topic) || resolveTopic(topics, topic) !== topic) topic = newTopicId();
    ensureTopic(topic); editTopic({ topic, change: { type: 'name', name: ref.name, by } }); publish(); return topic;
  };
  const classifyInput = (key: Extract<MessageKey, { index: number }>, text: string, from?: AgentRef & { relation?: Relation }) => {
    const occupied = () => messageTopic(topics, key);
    if (occupied()) return;
    const fallback = from ? '@' + utf8Prefix(replaceControlCharacters(from.name), 199) : 'from ko prompt';
    const place = (destination: string, ref = resolveTopicRef(topics, destination)) => {
      const topic = workTopic(destination, ref);
      const move = () => appendTopic(MESSAGE, { ...key, topic });
      const seq = feed.inputSeq(key);
      if (seq === undefined) move();
      else feed.retopic(seq, topic, move);
      publish();
    };
    const placeFallback = () => place(fallback, fallbackTopic(topics, fallback));
    if (canClaimFirstTopic(topics)) {
      const first = firstTopic(topics);
      if (first) place(first); else placeFallback();
      return;
    }
    if (from) {
      const topic = feed.lastPeerTopic(from);
      if (topic && hasTopic(topics, topic)) { place(topic); return; }
    }
    const config = options.root?.(), small = config?.small;
    if (!small) { placeFallback(); return; }
    const owner = options.agent().session, epoch = feed.epoch, controller = new AbortController(); choosing.add(controller);
    const current = () => !controller.signal.aborted && !stopping() && feed.epoch === epoch && options.agent().session === owner && !occupied();
    const sender = from ? `${from.name}${from.relation ? ` (${relationWords[from.relation]})` : ''}` : 'ko prompt';
    const candidates = recentTopics(30);
    const rows = candidates.map(row => ({ name: row.name, messages: feed.recentTopicMessages(row.id, 3) }));
    const context = from && feed.peerContext(from);
    const exchanges = context && from && {
      name: from.name,
      groups: ([['from', context.inbound], ['to', context.outbound]] as const).map(([direction, entries]) => ({ direction, entries: entries.map(({ topic, text }) => {
        const index = candidates.findIndex(row => row.id === topic);
        return { topic: topicRow(topics, topic)?.name ?? topic, ...(index >= 0 ? { number: index + 1 } : {}), text };
      }) })),
    };
    void Promise.resolve().then(() => {
      return classifyMessage(small, sender, text, rows, exchanges, controller.signal, config.namingDeadlineMs)
        .then(answer => serial(async () => {
          if (!current()) return;
          if (answer.type === 'new') place(answer.name);
          else {
            const topic = lookupTopic(candidates[answer.index].id);
            if (!topic || topic.archived) throw Error('The selected message topic is not live');
            place(topic.id);
          }
        }));
    }).catch(error => serial(async () => {
      if (!current()) return;
      config.warning(error);
      placeFallback();
    })).catch(error => { if (!controller.signal.aborted) config.warning(error); }).finally(() => { choosing.delete(controller); });
  };
  const notice = (id: TopicId, name: string, text: string) => {
    void options.agent().session.sendCustomMessage({ customType: 'koa.topic-notice', display: false, content: `[topic ${id}: ${name}] ${text}` });
  };
  return {
    feed, attached, prompts: pendingPrompts, state, hooks, own, editTopic, ensureTopic,
    unreadCounts: (): ReadonlyMap<TopicId, number> => published,
    acceptSeen(report: SeenTime[]) {
      if (seen.floor === undefined || !report.length) return;
      const newest = feed.newestPosts(), accepted = new Map<TopicId, number>();
      for (const { topic, at } of report) {
        const row = lookupTopic(topic);
        if (!row) continue;
        const latest = newest.get(row.id), previous = accepted.get(row.id) ?? seenAt(seen, topics, row.id);
        if (latest === undefined || previous === undefined) continue;
        const time = Math.min(at, latest);
        if (time > previous) accepted.set(row.id, time);
      }
      if (accepted.size) {
        appendSeen({ type: 'topics', times: [...accepted].map(([topic, at]) => ({ topic, at })) });
        feed.seenChanged();
      }
    },
    dropEmptyTopic(topic: TopicId) { if (!listedTopics().topics.some(row => row.id === resolveTopic(topics, topic))) editTopic({ topic, change: { type: 'dropped' } }); },
    workTopic(text: string, use?: 'resolve') { return workTopic(text, resolveTopicRef(topics, text), use); },
    promptTopic(text: string): TopicId | undefined {
      const ref = fallbackTopic(topics, text), name = parseTopicName(text);
      if (ref.type === 'known') return workTopic(text, ref, 'resolve', 'user');
      return name && workTopic(text, { type: 'new', name }, 'resolve', 'user');
    },
    fileJob(job: string, topic: TopicId) { appendTopic(JOB, { job, topic } satisfies JobTopic); publish(); },
    workStarted(topic: TopicId) { if (lookupTopic(topic)?.archived) { restoreTopic(topic); publish(); } },
    jobTopic(command: string, assign: (topic: TopicId) => void): TopicId | undefined {
      const ids = feed.turnTopicIds(), first = ids[0] ?? firstTopic(topics);
      if (!first) return;
      const fallback = restoreTopic(first), config = options.root?.(), small = config?.small;
      if (ids.length > 1 && small) {
        const owner = options.agent().session, controller = new AbortController(); choosing.add(controller);
        const candidates = feed.turnTopics(), rows = candidates.map(({ topic, text }) => ({ name: lookupTopic(topic)?.name, text }));
        void Promise.resolve().then(() => chooseTopic(small, command, rows, controller.signal, config.namingDeadlineMs)).then(index => serial(async () => {
          if (controller.signal.aborted || stopping() || options.agent().session !== owner) return;
          const topic = lookupTopic(candidates[index].topic)?.id;
          if (topic && topic !== resolveTopic(topics, fallback)) assign(topic);
        })).catch(error => { if (!controller.signal.aborted) config.warning(error); }).finally(() => { choosing.delete(controller); });
      }
      return fallback;
    },
    post(call: string, text: string, message: string): string {
      if (!message.trim()) throw Error('The message is empty');
      const ref = resolveTopicRef(topics, text), made = ref.type === 'new';
      const restored = ref.type === 'known' && lookupTopic(ref.topic)?.archived;
      const topic = workTopic(text, ref), row = lookupTopic(topic);
      const at = feed.postAt(call) ?? Date.now();
      if (seen.floor === undefined) appendSeen({ type: 'floor', at: newestPostAt(seen, call) });
      appendTopic(MESSAGE, { type: 'post', call, topic, at, message });
      feed.post(call, topic, message, at);
      const line = sidebarLine(message);
      if (line) { lastText = line; status(root.value, line); }
      publish();
      return `Posted to ${made ? 'new topic' : 'topic'} ${topic}: ${row?.name ?? 'New topic'}${restored ? ' (restored from the archive)' : ''}.`;
    },
    annotatePost(call: string, answer: Promise<unknown>) {
      const owner = options.agent().session;
      background(answer.then(annotations => {
        if (!Array.isArray(annotations) || !annotations.length || stopping() || options.agent().session !== owner || !postMessage(topics, call)) return;
        appendTopic(POST_ANNOTATIONS, { call, annotations });
      }));
    },
    prepareCommand(topic: TopicId, command: string) {
      ensureTopic(topic);
      if (!topicRow(topics, topic)?.name) {
        const name = parseTopicName(normalizeTopicName(replaceControlCharacters(command.split('\n')[0] ?? '')).slice(0, 200));
        if (name) editTopic({ topic, change: { type: 'name', name, by: 'command' } });
      }
    },
    completeCommand(topic: TopicId | undefined, sendId: string | undefined, start: number) {
      if (topic) appendTopic(BASH, { topic, start, ...(sendId ? { sendId } : {}) });
    },
    async abort(target: AbortTarget): Promise<'done' | 'missing'> {
      const { session } = options.agent();
      switch (target) {
        case 'command': {
          const running = state.bash.find(item => item.phase === 'running');
          if (!running) return 'missing';
          running.phase = 'cancelling'; publish(); session.abortBash(); return 'done';
        }
        case 'turn': await session.abort(); return 'done';
      }
    },
    nameTopic(id: TopicId, name: TopicName): TopicResult {
      const row = lookupTopic(id); if (!row) return { type: 'unknown' };
      if (row.name === name) return { type: 'unchanged' };
      const old = row.name ?? 'New topic';
      editTopic({ topic: row.id, change: { type: 'name', name, by: 'user' } });
      notice(row.id, name, `The user renamed this topic from "${old}" to "${name}".`);
      publish();
      return { type: 'changed' };
    },
    archiveTopic(id: TopicId, archived: boolean): TopicResult {
      const row = lookupTopic(id); if (!row) return { type: 'unknown' };
      if (row.archived === archived) return { type: 'unchanged' };
      editTopic({ topic: row.id, change: { type: 'archive', archived } });
      notice(row.id, row.name ?? 'New topic', archived ? 'The user archived this topic. Post into it only when it has new input.' : 'The user restored this topic from the archive.');
      publish();
      return { type: 'changed' };
    },
    mergeTopic(source: TopicId, target: TopicId): TopicResult {
      const from = lookupTopic(source), into = lookupTopic(target);
      if (!from || !into) return { type: 'unknown' };
      if (from.id === into.id) return { type: 'refused', reason: 'same' };
      const sourceName = from.name ?? 'New topic', targetName = into.name ?? 'New topic';
      const fromAt = seenAt(seen, topics, from.id), intoAt = seenAt(seen, topics, into.id);
      if (fromAt !== undefined && intoAt !== undefined) {
        const first = feed.firstUnreadAt(from.id, fromAt);
        if (first !== undefined) {
          if (first - 1 < intoAt) appendSeen({ type: 'topics', times: [{ topic: into.id, at: first - 1 }] });
        } else if (fromAt > intoAt && feed.firstUnreadAt(into.id, intoAt) === undefined) {
          appendSeen({ type: 'topics', times: [{ topic: into.id, at: fromAt }] });
        }
      }
      editTopic({ topic: from.id, change: { type: 'merge', into: into.id } });
      feed.seenChanged();
      notice(into.id, targetName, `The user merged topic "${sourceName}" (${from.id}) into this topic; use this topic for it.`);
      publish();
      return { type: 'changed' };
    },
    moveMessage(epoch: string, seq: number, target: TopicId): TopicResult {
      if (epoch !== feed.epoch) return { type: 'refused', reason: 'stale' };
      const row = lookupTopic(target); if (!row) return { type: 'unknown' };
      const message = feed.messageAt(seq);
      if (!message) return { type: 'refused', reason: 'row' };
      const stored = storedMessage(topics, message), source = stored && resolveTopic(topics, stored.topic);
      if (source === row.id) return { type: 'unchanged' };
      if (message.type === 'post' && source) {
        const from = seenAt(seen, topics, source), into = seenAt(seen, topics, row.id);
        if (from !== undefined && into !== undefined && message.at <= from && message.at > into && feed.firstUnreadAt(row.id, into) === undefined) {
          appendSeen({ type: 'topics', times: [{ topic: row.id, at: message.at }] });
        }
      }
      feed.retopic(seq, row.id, () => appendTopic(MESSAGE, { ...stored, ...message, topic: row.id })); publish();
      return { type: 'changed' };
    },
    get topics(): Topics { return topics; },
    topicsState: listedTopics,
    recentTopics,
    get life() { return life; },
    set life(next: Life) { life = next; },
    get root() { return root; },
    get sessionStop(): AbortSignal { return sessionStop.signal; },
    get compaction() { return compaction; },
    get compactRequest() { return compactRequest; },
    set compactRequest(next: { ended: boolean; topic?: TopicId; sendId?: string } | undefined) { compactRequest = next; },
    waitForSettled(): Promise<'event' | 'stopped'> {
      return new Promise(resolve => {
        if (stopping() || sessionStop.signal.aborted) resolve('stopped'); else waiters.push(resolve);
      });
    },
    nextBash: () => String(++bashSerial),
    title: () => options.title(own()),
    publish, status, background, running, stopping, newSessionScope, cancelDialogs, removeDialog, finishCompaction, fail, sessionStats, levels, refresh, resetSession,
    replaySwitching, setModel, announce, serial, reloadBusy, settleBash, dropBash,
    clearBashTimer: () => { clearTimeout(bashTimer); bashTimer = undefined; },
    begin: () => { switchingUI = []; },
    close: () => { closed = true; clearUnread(); cancelTopicModels(); cancelDialogs(); wake('stopped'); sessionStop.abort(); dropBash(); feed.close(); rmSync(options.dir, { recursive: true, force: true }); },
  };
}

