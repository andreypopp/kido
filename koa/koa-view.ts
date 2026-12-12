import { createGate, noTopics, foldTopics, stepTopics, touchTopics, topicList, mergedTopics, firstTopic, movedTurns, resolveTopic, topicOf, TURN, TOPIC, TURN_TOPIC, BASH, type TopicEdit, type Topics, type Small, nameTopic, peerTopic, nameable } from './koa-topics.ts';
import { parseTopicName, normalizeTopicName, type TopicId, type TopicName } from './records.ts';
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { AgentSession, AgentSessionEvent, AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import { transcript, appendBashOutput } from "./koa-transcript.ts";
import { attachments } from "./koa-attach.ts";
import { prompts } from "./koa-queue.ts";
import { later } from "./koa-timer.ts";
import { errorText, contentText, replaceControlCharacters } from "./text.ts";
import { markdownLine } from "./markdown-line.ts";
import { decodePrompt } from './prompt.ts';
import type { Dialogs } from "./koa-agents.ts";
import type { Life, AbortTarget, State, StateData, Dialog, Bash, CommandResult, Attachment } from "./koa-records.ts";

const FLUSH_MS = 50;

type DialogAnswer = { cancelled: true } | { confirmed: boolean } | { value: string };
type Root = { value: "idle" | "working" | "done" | "error"; message: string };
export type Own = Omit<StateData, "agents" | "edit" | "pathEditor">;
type Replaced = "new" | "resume" | "fork" | undefined;
type TopicResult = { type: 'changed' | 'unchanged' | 'unknown' } | { type: 'refused'; reason: 'running' | 'same' | 'stale' | 'row' };

export type TopicModels = { small: Small | undefined; warning(error: unknown): void; namingDeadlineMs: number; classifierDeadlineMs: number };
type ViewOptions = {
  root?: TopicModels;
  sessionEntryToContextMessages: typeof import('@earendil-works/pi-coding-agent').sessionEntryToContextMessages;
  dir: string;
  metrics: boolean;
  attached: ReturnType<typeof attachments>;
  name: string | undefined;
  cwd: string;
  home: string;
  agent(): { session: AgentSession; runtime: AgentSessionRuntime };
  compose(own: Own): State;
  status(value: Root["value"] | "clear", message: string, dialog: string | undefined): void;
  title(own: Own): void;
  closed(): boolean;
  cancelEditor(): void;
  shutdown(): void;
  agentsChanged(): void;
  changed(): void;
};

export type AgentView = ReturnType<typeof createView>;

function messageLine(message: Extract<AgentSessionEvent, { type: 'message_end' }>['message'], attachments: readonly Attachment[]): string {
  if (message.role !== 'user' && message.role !== 'assistant') return '';
  const source = contentText(message.content);
  const text = message.role === 'user' ? decodePrompt(source, attachments).text : source;
  if (message.role === 'user' && text.startsWith('/')) return '';
  return markdownLine(text.replace(/^(?:[^\S\n]*\n)+/, ''));
}

export function createView(options: ViewOptions) {
  let topics = noTopics(), listed: { topics: ReturnType<typeof topicList>; merged: ReturnType<typeof mergedTopics>; first: ReturnType<typeof firstTopic> } | undefined;
  const topicSnapshot = () => listed ??= { topics: topicList(topics), merged: mergedTopics(topics), first: firstTopic(topics) };
  const completedTopics: TopicId[] = [];
  const naming = new Map<TopicId, AbortController>();
  const cancelNames = () => { for (const controller of naming.values()) controller.abort(); naming.clear(); };
  const feed = transcript({ dir: options.dir, flushMs: FLUSH_MS, metrics: options.metrics, sessionEntryToContextMessages: options.sessionEntryToContextMessages, ...(options.root ? { topics: () => topics, completedBash: () => completedTopics.shift() } : {}) });
  const syncTopics = (id: string | null) => {
    const entry = id === null ? undefined : options.agent().session.sessionManager.getEntry(id);
    if (entry) { stepTopics(topics, entry); listed = undefined; }
  };
  const appendTopic = (customType: string, data: unknown) => syncTopics(options.agent().session.sessionManager.appendCustomEntry(customType, data));
  const editTopic = (edit: TopicEdit) => {
    if (edit.change.type === 'merge' || edit.change.type === 'dropped' || edit.change.type === 'name' && edit.change.by === 'user') { naming.get(edit.topic)?.abort(); naming.delete(edit.topic); }
    appendTopic(TOPIC, edit);
  };
  const lookupTopic = (id: TopicId) => {
    const topic = resolveTopic(topics, id);
    return topicSnapshot().topics.find(row => row.id === topic);
  };
  const topicModels = options.root;
  const gate = topicModels ? createGate({
    topics: () => topics, id: randomUUID,
    classify: (sender, text, signal) => topicModels.small ? peerTopic({ topics, items: feed.items(), branch: options.agent().session.sessionManager.getBranch(), ...sender, text, warning: topicModels.warning, deadlineMs: topicModels.classifierDeadlineMs }, topicModels.small, signal) : Promise.resolve(undefined),
    named: (topic, text) => {
      const config = options.root;
      if (!config?.small || naming.has(topic)) return;
      const owner = options.agent().session, controller = new AbortController(); naming.set(topic, controller);
      void nameTopic(config.small, text, controller.signal, config.namingDeadlineMs).then(name => serial(async () => {
        if (controller.signal.aborted || stopping() || options.agent().session !== owner || resolveTopic(topics, topic) !== topic || !nameable(topics, topic)) return;
        editTopic({ topic, change: { type: 'name', name, by: 'model' } }); publish();
      })).catch(error => { if (!controller.signal.aborted) config.warning(error); }).finally(() => { if (naming.get(topic) === controller) naming.delete(topic); });
    },
    made: topic => editTopic({ topic, change: { type: 'made' } }),
    dropped: topic => editTopic({ topic, change: { type: 'dropped' } }),
    mark: async details => {
      const { session } = options.agent();
      await session.sendCustomMessage({ customType: TURN, content: `[topic ${details.origin.type === 'topic' ? details.origin.topic : ''}]`, display: false, details });
      syncTopics(session.sessionManager.getLeafId());
    },
    changed: () => publish(), failed: (error, prompt) => {
      hooks.notify(errorText(error), 'error');
      const agent = options.agent();
      if (prompt && agent.runtime && agent.session.sessionId === state.sessionId) {
        attached.restore(prompt.attachments.map(file => file.id));
        state.editor = { id: randomUUID(), text: prompt.text, attachments: prompt.attachments, topic: prompt.topic };
        publish();
      }
    },
  }) : undefined;
  const { attached } = options;
  const pendingPrompts = prompts();
  let compaction: { value: Root['value']; working: boolean; since?: number } | undefined;
  let compactRequest: { ended: boolean; topic?: TopicId } | undefined;
  let life: Life = { type: "starting" };
  let closed = false;
  const stopping = () => closed || options.closed();
  const state: Omit<Own, "life" | "queue"> = { bash: [], get compaction() { return compaction ? "running" : "idle"; }, working: false, aborted: false, name: options.name ?? "", levels: [], cwd: options.cwd, home: options.home, dialogs: [], statuses: {} };
  const queue = () => pendingPrompts.view();
  const own = (): Own => ({ ...state, queue: queue(), life });
  let root: Root = { value: "idle", message: "" };
  const nameSession = (session: AgentSession) => {
    if (options.name === undefined && !session.sessionName) session.setSessionName("koa");
    state.name = options.name ?? session.sessionName ?? "";
  };
  let lastText = "";
  const publish = (dialogsChanged = false) => {
    options.changed();
    if (life.type === 'starting' && !dialogsChanged) return;
    const next = options.compose(own());
    feed.state(next);
  };
  const status = (value: Root["value"] | "clear", message: string) => {
    if (value !== "clear") root = { value, message };
    options.status(value, message, state.dialogs[0]?.title);
    options.changed();
  };
  const background = (work: Promise<unknown>) => { void work.catch(error => { if (!stopping()) process.stderr.write(`koa: ${errorText(error)}\n`); }); };
  let sessionStop = new AbortController();
  let waiters: { event: 'agent_start' | 'agent_settled'; resolve(result: 'event' | 'stopped'): void }[] = [];
  const wake = (event: 'agent_start' | 'agent_settled' | 'stopped') => {
    const ready = waiters; waiters = [];
    for (const waiter of ready) {
      if (event === 'stopped' || waiter.event === event) waiter.resolve(event === 'stopped' ? 'stopped' : 'event');
      else waiters.push(waiter);
    }
  };
  const newSessionScope = () => { cancelNames(); wake('stopped'); sessionStop.abort(); sessionStop = new AbortController(); };
  const pending = new Map<string, (answer: DialogAnswer) => void>();
  const dialogTimers = new Map<string, NodeJS.Timeout>();
  const cancelDialogs = () => {
    for (const timer of dialogTimers.values()) clearTimeout(timer);
    dialogTimers.clear();
    state.dialogs = [];
    for (const resolve of pending.values()) resolve({ cancelled: true });
    pending.clear();
  };
  const running = () => !stopping() && life.type === "ready";
  const finishCompaction = (result: Extract<CommandResult, { type: "compaction" }>["state"] | { type: 'done' }, willRetry = false) => {
    if (compactRequest) compactRequest.ended = true;
    if (result.type !== 'done') feed.command({ type: "compaction", state: result }, compactRequest?.topic);
    if (compaction && !willRetry) {
      state.working = compaction.working; state.since = compaction.since;
      status(result.type === "failed" ? "error" : compaction.value, lastText);
    }
    compaction = undefined;
    publish();
  };
  const fail = (error: unknown) => {
    cancelNames(); cancelDialogs();
    life = { type: "failed", at: Date.now(), message: errorText(error) };
    state.working = false; delete state.since; state.statuses = {}; dropBash(); gate?.reset();
    process.stderr.write(`koa: ${life.message}\n`);
    status("clear", lastText); publish(true);
  };
  const stats = (notify = true) => {
    const result = options.agent().session.getSessionStats();
    const usage = result.contextUsage;
    state.context = usage && { tokens: usage.tokens, window: usage.contextWindow, percent: usage.percent };
    if (notify) publish();
    return result.totalMessages;
  };
  const levels = (notify = true) => { state.levels = options.agent().session.getAvailableThinkingLevels(); if (notify) publish(); };
  const rebuild = () => {
    const { session } = options.agent();
    const completed: Bash[] = state.working ? [] : state.bash.filter(item => item.phase === "completed");
    const previous = state.bash;
    state.bash = previous.filter(item => !completed.includes(item));
    try {
      topics = foldTopics(session.sessionManager.getBranch()); listed = undefined;
      completedTopics.length = 0;
      feed.rebuild(session.sessionManager.getEntries(), state.sessionId, session.sessionManager.getLeafId());
    }
    catch (error) { state.bash = previous; throw error; }
    if (state.bash.length !== previous.length) publish();
  };
  const restoreMessage = () => {
    lastText = '';
    for (const entry of options.agent().session.sessionManager.getBranch()) {
      if (entry.type === 'message') lastText = messageLine(entry.message, []) || lastText;
    }
    status(root.value, lastText);
  };
  const refresh = () => {
    if (life.type === "failed" || stopping()) return;
    if (life.type !== "switching" && life.type !== "reloading") life = { type: "starting" };
    const { session, runtime } = options.agent();
    state.sessionId = session.sessionId; nameSession(session);
    restoreMessage();
    state.model = session.model; state.thinking = session.thinkingLevel; state.sessionFile = session.sessionFile;
    levels(false);
    const count = stats(false);
    state.cwd = runtime.cwd;
    options.title(own());
    publish(true); rebuild();
    if (life.type === "starting" || life.type === "switching" || life.type === "reloading") { life = { type: "ready" }; publish(); }
    return count;
  };
  let bashTimer: NodeJS.Timeout | undefined;
  const dropBash = () => { clearTimeout(bashTimer); bashTimer = undefined; state.bash = []; };
  let bashSerial = 0;
  const settleBash = () => {
    if (state.working || !state.bash.some(item => item.phase === "completed")) return;
    rebuild();
  };
  let userAttachments: Attachment[] = [];
  let userWarning: string | undefined;
  let outcome: "done" | "error" = "done";
  const event = (event: AgentSessionEvent): void => {
    if (life.type === "failed" || stopping()) return;
    switch (event.type) {
      case "bash_execution_update": {
        const execution = state.bash.find(item => item.id === event.id);
        if (execution && execution.phase !== "completed") {
          execution.output = appendBashOutput(execution.output, event.delta);
          bashTimer ??= later(() => { bashTimer = undefined; publish(); }, FLUSH_MS);
        }
        break;
      }
      case "entry_appended": feed.annotation(event.entry); break;
      case "message_start": {
        if (event.message.role === "user") { const sent = pendingPrompts.start(contentText(event.message.content)); userAttachments = sent?.attachments ?? []; userWarning = sent?.warning; attached.consume(userAttachments.map(file => file.id), "used"); }
        feed.message(event.message, "start");
        if (event.message.role === "user") publish();
        break;
      }
      case "message_update": {
        feed.message(event.message, "update");
        const delta = event.assistantMessageEvent;
        if (delta.type === "thinking_start" || delta.type === "thinking_end") feed.thinking(delta.contentIndex, delta.type === "thinking_start" ? "started" : "ended", Date.now());
        break;
      }
      case "message_end": {
        if (gate && (event.message.role === 'user' || event.message.role === 'assistant' || event.message.role === 'toolResult')) { touchTopics(topics, feed.turn, event.message.timestamp); listed = undefined; }
        const line = messageLine(event.message, userAttachments);
        if (event.message.role === "custom" && event.message.display) options.agentsChanged();
        feed.message(event.message, "end", event.message.role === "assistant" ? Date.now() : undefined, event.message.role === "user" ? userAttachments : []);
        if (event.message.role === "user") {
          userAttachments = [];
          if (userWarning) hooks.notify(userWarning, "warning");
          userWarning = undefined;
        }
        if (event.message.role === "assistant") {
          outcome = event.message.stopReason === "error" ? "error" : "done";
        }
        if (line) { lastText = line; status(root.value, line); }
        if (gate) publish();
        break;
      }
      case "tool_execution_start": feed.toolRunning(event.toolCallId, Date.now()); break;
      case "tool_execution_update": feed.toolPartial(event.toolCallId, event.partialResult.content); break;
      case "tool_execution_end": if (["spawn_agent", "message_agent", "list_agents", "stop_agent"].includes(event.toolName)) options.agentsChanged(); feed.toolDone(event.toolCallId, event.result.content, event.isError, Date.now(), event.durationMs, event.result.structuredContent, event.result.details); break;
      case "agent_start": gate?.event('agent_start'); state.working = true; state.since = Date.now(); state.aborted = false; outcome = "done"; status("working", lastText); publish(); wake('agent_start'); break;
      case "compaction_start": gate?.event('compaction_start'); compaction ??= { value: root.value, working: state.working, since: state.since }; feed.command({ type: "compaction", state: { type: "running" } }, compactRequest?.topic); state.working = true; state.since ??= Date.now(); status("working", lastText); publish(); break;
      case "agent_settled":
        gate?.event('agent_settled');
        state.working = false; delete state.since; state.aborted = event.aborted;
        status(event.aborted ? "idle" : outcome, lastText); publish(); stats(); settleBash(); wake('agent_settled');
        break;
      case "queue_update": pendingPrompts.update({ steering: event.steering, followUp: event.followUp }); publish(); break;
      case "thinking_level_changed": state.thinking = event.level; publish(); break;
      case "session_info_changed": {
        const entry = options.agent().session.sessionManager.getBranch().findLast(entry => entry.type === 'session_info');
        if (entry) syncTopics(entry.id);
        nameSession(options.agent().session); options.title(own()); publish(); break;
      }
      case "compaction_end":
        gate?.event('compaction_end');
        if (event.result) {
          const entry = options.agent().session.sessionManager.getBranch().findLast(entry => entry.type === 'compaction');
          if (entry) for (const message of options.sessionEntryToContextMessages(entry)) feed.message(message, 'end');
          finishCompaction({ type: 'done' }, event.willRetry);
        }
        else if (event.errorMessage) finishCompaction({ type: "failed", message: event.errorMessage }, event.willRetry);
        else finishCompaction({ type: "cancelled" }, event.willRetry);
        stats(); settleBash(); break;
      case "turn_end": stats(); break;
    }
  };
  const resetSession = () => {
    cancelNames(); wake('stopped');
    topics = noTopics(); listed = undefined; completedTopics.length = 0; gate?.reset();
    state.working = false; state.aborted = false; delete state.since; delete state.editor; delete state.context;
    options.cancelEditor(); dropBash(); pendingPrompts.reset(); userAttachments = []; userWarning = undefined; attached.reset();
    compaction = undefined; outcome = "done"; lastText = ""; state.statuses = {};
    status("idle", "");
  };
  let switchingUI: (() => void)[] | undefined;
  const ui = (run: () => void) => { if (switchingUI) switchingUI.push(run); else run(); };
  const removeDialog = (id: string, answer: DialogAnswer = { cancelled: true }) => {
    clearTimeout(dialogTimers.get(id)); dialogTimers.delete(id);
    state.dialogs = state.dialogs.filter(dialog => dialog.id !== id);
    const resolve = pending.get(id); pending.delete(id); resolve?.(answer);
    status(root.value, root.message); publish(true);
  };
  const dialog = <T,>(build: (id: string, timing: { timeout?: number; expires?: number }) => Dialog, opts: { signal?: AbortSignal; timeout?: number } | undefined, map: (answer: DialogAnswer) => T): Promise<T> => new Promise(resolve => {
    if (opts?.signal?.aborted || stopping()) { resolve(map({ cancelled: true })); return; }
    const id = randomUUID(), timeout = opts?.timeout;
    const abort = () => removeDialog(id);
    pending.set(id, answer => { opts?.signal?.removeEventListener("abort", abort); resolve(map(answer)); });
    opts?.signal?.addEventListener("abort", abort, { once: true });
    state.dialogs.push(build(id, timeout !== undefined ? { timeout, expires: Date.now() + timeout } : {}));
    if (timeout !== undefined) dialogTimers.set(id, later(() => removeDialog(id), timeout));
    status(root.value, root.message); publish(true);
  });
  const text = (answer: DialogAnswer) => "value" in answer ? answer.value : undefined;
  const dialogApi: Dialogs = {
    select: (title, choices, opts) => dialog((id, timing) => ({ id, title, method: "select", options: choices, ...timing }), opts, text),
    input: (title, placeholder, opts) => dialog((id, timing) => ({ id, title, method: "input", placeholder, ...timing }), opts, text),
    confirm: (title, message, opts) => dialog((id, timing) => ({ id, title, method: "confirm", message, ...timing }), opts, answer => "confirmed" in answer && answer.confirmed),
    editor: (title, prefill) => dialog(id => ({ id, title, method: "editor", prefill }), undefined, text),
    notify: (message, type) => ui(() => feed.notify(message, type ?? "info")),
    setStatus: (key, value) => ui(() => { if (!value) delete state.statuses[key]; else state.statuses[key] = value; publish(); }),
    setEditorText: value => ui(() => { state.editor = { id: randomUUID(), text: value }; publish(); }),
  };
  const setModel = async (model: Parameters<AgentSession["setModel"]>[0]) => { await options.agent().session.setModel(model); state.model = model; levels(false); publish(); };
  const announce = (topic?: TopicId) => feed.notify(`model: ${state.model?.id ?? ""} · thinking ${state.thinking ?? "off"}`, "info", topic);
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
  const reloadBusy = () => !!gate?.busy() || !running() || state.working || compaction || compactRequest && !compactRequest.ended || state.bash.some(item => item.phase !== "completed") || pendingPrompts.view().steering.length || pendingPrompts.view().followUp.length || state.dialogs.length;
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
    replaceFailed: (error: unknown, torn: boolean) => { replaySwitching(); if (torn) fail(error); else { life = { type: "ready" }; gate?.resume(); publish(); } },
    treeNavigated: (editorText: string | undefined) => { cancelNames(); restoreMessage(); rebuild(); gate?.rebase(); if (editorText) state.editor = { id: randomUUID(), text: editorText }; publish(); },
    notify: (message: string, level: "info" | "warning" | "error") => feed.notify(message, level),
    shutdown: () => options.shutdown(),
  };
  return {
    feed, attached, prompts: pendingPrompts, state, hooks, own, gate, editTopic,
    prepareCommand(topic: TopicId, command: string) {
      gate?.ensure(topic);
      if (!topicList(topics).find(row => row.id === topic)?.name) {
        const name = parseTopicName(normalizeTopicName(replaceControlCharacters(command.split('\n')[0] ?? '')).slice(0, 200));
        if (name) editTopic({ topic, change: { type: 'name', name, by: 'command' } });
      }
    },
    completeCommand(topic: TopicId) { appendTopic(BASH, { topic }); completedTopics.push(topic); },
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
      editTopic({ topic: row.id, change: { type: 'name', name, by: 'user' } }); publish();
      return { type: 'changed' };
    },
    archiveTopic(id: TopicId, archived: boolean): TopicResult {
      const row = lookupTopic(id); if (!row) return { type: 'unknown' };
      if (archived && gate?.turn() === row.id) return { type: 'refused', reason: 'running' };
      if (row.archived === archived) return { type: 'unchanged' };
      editTopic({ topic: row.id, change: { type: 'archive', archived } }); publish();
      return { type: 'changed' };
    },
    mergeTopic(source: TopicId, target: TopicId): TopicResult {
      const from = lookupTopic(source), into = lookupTopic(target);
      if (!from || !into) return { type: 'unknown' };
      if (from.id === into.id) return { type: 'refused', reason: 'same' };
      editTopic({ topic: from.id, change: { type: 'merge', into: into.id } });
      publish();
      return { type: 'changed' };
    },
    moveTurn(epoch: string, seq: number, target: TopicId): TopicResult {
      if (epoch !== feed.epoch) return { type: 'refused', reason: 'stale' };
      const row = lookupTopic(target); if (!row) return { type: 'unknown' };
      const turn = feed.turnAt(seq);
      if (turn === undefined) return { type: 'refused', reason: 'row' };
      if (topicOf(topics, turn) === row.id) return { type: 'unchanged' };
      const turns = new Set(movedTurns(topics, turn));
      appendTopic(TURN_TOPIC, { turn, topic: row.id });
      feed.retopic(turns, row.id); publish();
      return { type: 'changed' };
    },
    get topics(): Topics { return topics; },
    topicsState: () => { const topic = gate?.turn(); return { ...topicSnapshot(), held: gate?.held() ?? [], ...(topic ? { turn: { topic } } : {}) }; },
    get life() { return life; },
    set life(next: Life) { life = next; },
    get root() { return root; },
    get sessionStop() { return sessionStop.signal; },
    get compaction() { return compaction; },
    get compactRequest() { return compactRequest; },
    set compactRequest(next: { ended: boolean; topic?: TopicId } | undefined) { compactRequest = next; },
    wait(event: 'agent_start' | 'agent_settled') {
      const { promise: done, resolve } = Promise.withResolvers<'event' | 'stopped'>();
      const entry = { event, resolve };
      if (sessionStop.signal.aborted) resolve('stopped'); else waiters.push(entry);
      return { done, cancel: () => { waiters = waiters.filter(waiter => waiter !== entry); } };
    },
    nextBash: () => String(++bashSerial),
    title: () => options.title(own()),
    publish, status, background, running, stopping, newSessionScope, cancelDialogs, removeDialog, finishCompaction, fail, stats, levels, rebuild, refresh, resetSession,
    replaySwitching, setModel, announce, serial, queue, reloadBusy, settleBash, dropBash,
    clearBashTimer: () => { clearTimeout(bashTimer); bashTimer = undefined; },
    begin: () => { switchingUI = []; },
    close: () => { closed = true; cancelNames(); gate?.reset(); cancelDialogs(); wake('stopped'); sessionStop.abort(); dropBash(); feed.close(); rmSync(options.dir, { recursive: true, force: true }); },
  };
}

