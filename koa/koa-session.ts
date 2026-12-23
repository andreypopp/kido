import { join } from 'node:path';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import { customDraft, messageDraft, sessionEntry, ABORTED, CUSTOM, SESSION, USER } from './extension/entries.ts';
import { clearIn } from './koa-drafts.ts';
import type { JsonValue } from '@earendil-works/chord/json';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { calculateContextTokens, estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';
import { clampThinkingLevel, getSupportedThinkingLevels, type Message, type Model, type Api, type ImageContent } from '@earendil-works/pi-ai';
import type { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { AgentDoc, type AgentState, AssistantEntry, CompactionTask, createRegistry, defineDoc, defineExtension, GenerationTask, Harness, hook, InboxDoc, LiveDoc, type Conversation, type ConversationView, type Cursor, type EntryDraft, type EntryId, type EntryRecord, type Extension, type HookApi, type InboxItem, type LiveState, type Report, type TaskGraph, type TaskId, type ToolHookCall, ToolTask, type Tx, type PromptSection, type SubmissionId, type ToolRegistration, type Wrap } from '@earendil-works/pi-durable';
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node';
import type { CloseReason, Dirs, Drain, Input, LoadContext, Memory, OpenSession, PluginMessage, Session, SessionEvent, Usage } from './koa-contract.ts';
import { idleCompactionDue, loadContext } from './koa-context.ts';
import { commandCatalog } from './koa-commands.ts';
import { liveEvents, lostToCompaction, nothingToCompact, settledEvent } from './koa-live.ts';
import { closeNative, createNative } from './koa-native.ts';
import { loadSdk, type Sdk } from './koa-sdk.ts';
import { isThinkingLevel, THINKING_LEVELS, type ThinkingLevel } from './koa-records.ts';
import { bashDraft, conversationOf, inputEntry } from './koa-store.ts';
import { summaryModels } from './koa-summary.ts';
import { agentTools, codemodeInstaller, fromPi, promptExtension, type Switched } from './koa-tools.ts';
import { cacheWarming, type CacheWarmerClass } from './koa-warm.ts';
import { contentText, errorText, isRecord, isString } from './text.ts';

type Guidance = typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/auth-guidance.js');
type Resolver = typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js');
type ModelRef = { provider: string; modelId: string };
// Tests replace them.
export type SessionParts = { loadContext: LoadContext; idleCompactionDue: typeof idleCompactionDue };

const ABORTS: Record<CloseReason, boolean> = { stop: true, switch: true, quit: true, reload: false, lost: false };

const context = BACKGROUND_CONTEXT, CLOSED = 'The session is closed';
let images: ReturnType<typeof createNodePhotonImages> | undefined;
// An entry of append() has no input id.
const isInput = ({ kind, data }: Pick<EntryRecord, 'kind' | 'data'>): boolean => (kind === USER || kind === CUSTOM) && isRecord(data) && isString(data.id);
const isDraft = (entry: object): entry is EntryDraft => 'kind' in entry && isString(entry.kind);
const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value));
// Durable charges a request that a crash cut to the retry settings. The run goes on with any settings, this many times.
const RECOVERIES = 5;
const closed = new WeakSet<AbortSignal>();
// Durable aborts a tool in the same way for a close and for a Stop.
export const isClosing = (signal: AbortSignal): boolean => closed.has(signal);
// Durable ends a run at an answer that the token limit cut in a tool call; pi gives the calls an error and asks again.
// The mark is stored with the answer, so no later process runs a call of it.
const CUT_LIMIT = 3, CUT = 'koa.cut';
const isCut = (message: Message): boolean => message.role === 'assistant' && !!message.diagnostics?.some(({ type }) => type === CUT);
async function* newestFirst(api: HookApi, context: Context): AsyncGenerator<EntryRecord> {
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries({ order: 'descending' }, 50, cursor, context);
    yield* page.items;
    cursor = page.next;
  } while (cursor);
}
async function isCutCall({ parent }: ToolHookCall, api: HookApi, context: Context): Promise<boolean> {
  if (!parent) for await (const { model } of newestFirst(api, context)) if (model?.[0]?.role === 'assistant') return isCut(model[0]);
  return false;
}
const cutAnswers = (notify: (message: string) => void): Extension => defineExtension({ name: 'koa.cut', hooks: [
  hook(GenerationTask, { afterResponse: async (message, api, context) => {
    if (message.stopReason !== 'length' || !message.content.some(({ type }) => type === 'toolCall')) return;
    let count = 1;
    for await (const entry of newestFirst(api, context)) {
      const last = entry.model?.[0];
      if (isInput(entry) || last?.role === 'assistant' && !isCut(last)) break;
      if (last?.role === 'assistant') count++;
    }
    if (count >= CUT_LIMIT) return notify(`The model reached its output limit in a tool call ${count} times in a row, so the agent stopped.`);
    message.stopReason = 'toolUse';
    message.diagnostics = [...message.diagnostics ?? [], { type: CUT, timestamp: api.now() }];
  } }),
  hook(ToolTask, {
    beforeTool: async (call, api, context) => await isCutCall(call, api, context) ? { block: CUT } : undefined,
    // Also for a call that has no valid arguments or no tool.
    afterTool: async (call, result, api, context) => !result.isError || !await isCutCall(call, api, context) ? undefined
      : { ...result, output: [], diagnostics: [{ severity: 'error', code: 'blocked', message: `Tool call "${call.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.` }] },
  }),
] });
// An abort in a tool, before the first stored text or after a failed compaction leaves no mark in the entries.
function unmarked(view: ConversationView): boolean {
  for (const entry of view.entries.toReversed()) {
    if (entry.kind === ABORTED) return false;
    const message = entry.model?.[0];
    if (message?.role === 'assistant') return message.stopReason !== 'aborted';
    if (message?.role === 'toolResult' || isInput(entry)) return true;
  }
  return false;
}
const newest = (view: ConversationView): number => view.entries.at(-1)?.id ?? 0;
const liveOf = ({ docs }: ConversationView): LiveState => docs[LiveDoc.definition.kind] ?? {};
const isEntry = (value: unknown): value is EntryRecord => isRecord(value) && typeof value.id === 'number' && isString(value.kind);
const entriesOf = (values: readonly unknown[]): EntryRecord[] => values.filter(isEntry);
const SwitchedDoc = defineDoc<Switched>({ kind: 'koa.switched-tools', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({}), checkpointWhen: () => true });
// input: it found the session idle for long, so a compaction comes before its answer; `old` is a failure from before. without: the task that goes on without the compaction that failed.
type Submit = NonNullable<Parameters<Session['submit']>[1]>;
const IdleDoc = defineDoc<Idle>({ kind: 'koa.idle', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({}), checkpointWhen: () => true });
// After interrupt(). quiet: nothing starts until an input wakes the session, and an open ends the stored work first. kept: the old prompts of the user, which only withdraw() takes from the queue.
type Waiting = { quiet?: true; kept?: number[] };
const WaitingDoc = defineDoc<Waiting>({ kind: 'koa.waiting', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({}), checkpointWhen: () => true });
// The model that the user chose, while the session uses another one because it is missing.
const WantedDoc = defineDoc<{ model?: ModelRef; thinkingLevel?: string }>({ kind: 'koa.wanted-model', version: 1, scope: 'conversation', history: 'latest', fork: 'current', initial: () => ({}), checkpointWhen: () => true });
type Idle = { input?: string; old?: TaskId; without?: TaskId };
// The deferred tools that tool_search loaded.
const isEntryId = (id: unknown): id is EntryId => typeof id === 'number';
const loadedTools = ({ modelTools }: AgentState): string[] => Array.isArray(modelTools) ? [] : [...modelTools?.add ?? []];
// The entries after an input, or none for one that is not in the view.
const after = ({ entries }: ConversationView, id: string): readonly EntryRecord[] | undefined => {
  const at = entries.findLastIndex(entry => isInput(entry) && isRecord(entry.data) && entry.data.id === id);
  return at < 0 ? undefined : entries.slice(at + 1);
};
const isAnswer = ({ model }: EntryRecord): boolean => model?.[0]?.role === 'assistant';
const inboxOf = ({ docs }: ConversationView): InboxItem[] => { const value: { items?: InboxItem[] } = docs[InboxDoc.definition.kind] ?? {}; return value.items ?? []; };
const order = (view: ConversationView): string => inboxOf(view).map(item => `${item.mode === 'write' ? item.mode : modeOf(item)} ${item.id}`).join();
function compactsIdle(view: ConversationView, { input, old }: Idle): boolean {
  if (input === undefined) return false;
  const live = liveOf(view), later = after(view, input);
  if (live.compactions?.length || live.compactionFailure?.taskId !== old) return false;
  return later ? !later.some(entry => entry.head !== undefined || isAnswer(entry)) : inboxOf(view).some(item => inputOf(item)?.id === input);
}
function continues(view: ConversationView): string | undefined {
  const live = liveOf(view);
  return !live.run && unmarked(view) ? lostToCompaction(live) : undefined;
}

// Durable places the inputs of the modes that it knows, in commits of its own, and a steer and a follow-up at once. pi sends
// the steer first. An input that must wait keeps its place in the queue under a mode that durable passes over.
const HELD = 'held';
const isHeld = ({ mode }: { mode: string }): boolean => mode === HELD;
const modeOf = (item: Exclude<InboxItem, { mode: 'write' }>): 'steer' | 'followUp' => 'real' in item ? item.real === 'steer' ? 'steer' : 'followUp' : item.mode;
// The queued inputs, without the ones that only withdraw() takes.
const canStart = (items: readonly InboxItem[], { kept = [] }: Waiting) => items.flatMap(item => item.mode === 'write' || kept.includes(item.id) ? [] : [item]);
function hold(items: InboxItem[], { kept = [] }: Waiting, waits: (mode: 'steer' | 'followUp', item: InboxItem) => boolean): void {
  for (const item of items) if (item.mode !== 'write') {
    const real = modeOf(item), held = kept.includes(item.id) || waits(real, item);
    if (held === isHeld(item)) continue;
    Object.assign(item, held ? { mode: HELD, real } : { mode: real });
    if (!held) Reflect.deleteProperty(item, 'real');
  }
}
function holdBehindSteer(items: InboxItem[], pause: Waiting): void {
  const steered = canStart(items, pause).some(item => modeOf(item) === 'steer');
  hold(items, pause, mode => steered && mode === 'followUp');
}

function inputOf(item: InboxItem): Input | undefined {
  if (item.mode === 'write' || !isRecord(item.entry?.data)) return undefined;
  const { id, topic, sendId, text, attachments, customType, display, details } = item.entry.data, content = contentText(item.content, '');
  if (!isString(id)) return undefined;
  const base = { id, mode: modeOf(item), ...(isString(topic) ? { topic } : {}), ...(isString(sendId) ? { sendId } : {}) };
  if (isString(customType)) return { ...base, type: 'custom', customType, content: isString(item.content) ? item.content : item.content.map(block => ({ ...block })), display: display === true, ...(details === undefined ? {} : { details: json(details) }) };
  return { ...base, type: 'user', ...(isString(text) ? { text, modelText: content } : { text: content }), images: isString(item.content) ? [] : item.content.flatMap(block => block.type === 'image' ? [{ type: 'image', data: block.data, mimeType: block.mimeType }] : []), ...(attachments === undefined ? {} : { attachments: json(attachments) }) };
}

// Holds the agent before its next model request or tool while a drain is open, and all work until start().
function createGates(compacts: (task: number, cancelled?: number) => void) {
  const drains = new Set<() => void>(), held = new Map<number, number | undefined>(), tools = new Map<number, { name: string; safe: boolean }>(), signals = new Map<number, AbortSignal>();
  const starting = Promise.withResolvers<void>();
  let opened = Promise.withResolvers<void>(), graph: TaskGraph = { tasks: {} }, ended = false, started = false, moved = false;
  const holds = () => {
    if (!started) return [];
    const safe = new Set(held.keys());
    for (const parent of held.values()) for (let id = parent; id !== undefined; id = graph.tasks[id]?.owner) safe.add(id);
    // The next process runs a safe tool again. One without a call here is such a second run: durable does not ask for it.
    const replays = ({ id, kind, state }: TaskGraph['tasks'][string]) => tools.get(id)?.safe ?? (kind === ToolTask.definition.name && 'phase' in state && state.phase === 'execute');
    return Object.values(graph.tasks).filter(node => node.state.status === 'running' && !safe.has(node.id) && !replays(node)).map(({ id, kind }) => tools.get(id)?.name ?? kind);
  };
  const check = () => { if (drains.size && (ended || !holds().length)) for (const safe of drains) safe(); };
  const wait = async (signal: AbortSignal | undefined, closed: () => boolean, open: () => Promise<void>) => {
    const cut = Promise.withResolvers<void>(), end = () => cut.resolve();
    if (signal?.aborted) end(); else signal?.addEventListener('abort', end, { once: true });
    while (closed() && !signal?.aborted) await Promise.race([open(), cut.promise]);
    signal?.removeEventListener('abort', end);
    signal?.throwIfAborted();
  };
  const begun = async (signal: AbortSignal | undefined) => { if (!started) await wait(signal, () => !started, () => starting.promise); };
  const pass = async (id: number, parent: number | undefined, signal: AbortSignal | undefined) => {
    if (started && !drains.size) return;
    held.set(id, parent);
    check();
    try { await wait(signal, () => !started || drains.size > 0, () => started ? opened.promise : starting.promise); }
    finally { held.delete(id); }
  };
  return {
    extension: defineExtension({ name: 'koa.drain', hooks: [
      hook(GenerationTask, { beforeRequest: async (_request, api, { abortSignal }) => { await pass(api.taskId, undefined, abortSignal); return undefined; } }),
      hook(ToolTask, { beforeTool: async (call, api, context) => {
        const { abortSignal } = context, { tools: known } = await api.agent(context);
        tools.set(api.taskId, { name: call.name, safe: known.find(({ name }) => name === call.name)?.replay === 'safe' });
        if (abortSignal) signals.set(api.taskId, abortSignal);
        await pass(api.taskId, call.parent?.taskId, abortSignal);
        return undefined;
      },
      // Only interrupt() and a stop end a call before start().
      afterTool: async (call, result) => started || !result.diagnostics?.some(({ code }) => code === 'aborted') ? undefined
        : { ...result, diagnostics: [{ severity: 'error', code: 'interrupted', message: `Tool ${call.name} was interrupted when koa stopped, and it did not go on. It may have run in part.` }] } }),
      hook(CompactionTask, { beforeCompact: async (_compaction, api, { abortSignal }) => { compacts(api.taskId); await begun(abortSignal); return undefined; } }),
    ] }),
    // Durable asks no hook before the request of a compaction that it continues, or before it polls for an answer.
    models: (models: ModelRuntime): ModelRuntime => new Proxy(models, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        const call = value.bind(target);
        return key !== 'completeSimple' && key !== 'fetchDeferred' ? call : async (...args: unknown[]) => {
          const signal = isRecord(args[2]) ? args[2].signal : undefined;
          await begun(signal instanceof AbortSignal ? signal : undefined);
          return call(...args);
        };
      },
    }),
    start() { started = true; starting.resolve(); check(); },
    // A second run of a safe tool passes no hook. native: an extension of koa can also return a part of its result because koa.signal aborted.
    watch(extension: Extension, native = false): Extension {
      const watchTool = (tool: ToolRegistration): ToolRegistration => ({ ...tool, async execute(args, api, context) {
        tools.set(api.taskId, { name: tool.name, safe: tool.replay === 'safe' });
        if (context.abortSignal) signals.set(api.taskId, context.abortSignal);
        await begun(context.abortSignal);
        if (tool.replay !== 'safe') return tool.execute(args, api, context);
        // A failure can come from the host that closes for a move. The next host runs the call again, so it must not settle here.
        const moving = () => wait(context.abortSignal, () => moved || drains.size > 0, () => opened.promise);
        let result: Awaited<ReturnType<typeof tool.execute>>;
        try { result = await tool.execute(args, api, context); } catch (error) { await moving(); throw error; }
        if (native) await wait(context.abortSignal, () => moved, () => opened.promise);
        return result;
      } });
      // The same for the rest of an extension, whose last argument is the context.
      const held = <A extends unknown[], R>(run: (...args: A) => R | Promise<R>, stays?: (args: A) => boolean) => async (...args: A): Promise<R> => {
        const moving = async () => {
          const at = args.at(-1), signal = isRecord(at) ? at.abortSignal : undefined;
          if (signal instanceof AbortSignal && !stays?.(args)) await wait(signal, () => moved, () => opened.promise);
        };
        let result: R;
        try { result = await run(...args); } catch (error) { await moving(); throw error; }
        if (native) await moving();
        return result;
      };
      // The next host does not run an unsafe tool again, so its result must not wait.
      const ranUnsafe = (args: unknown[]): boolean => { const api = args.at(-2); return isRecord(api) && typeof api.taskId === 'number' && tools.get(api.taskId)?.safe === false; };
      const each = (handlers: object): Record<string, unknown> => Object.fromEntries(Object.entries(handlers).map(([name, run]: [string, unknown]) => [name, typeof run === 'function' ? held((...args) => Reflect.apply(run, handlers, args), name === 'afterTool' ? ranUnsafe : undefined) : run]));
      const watchSection = (section: PromptSection): PromptSection => ({ ...section, render: held((...args) => section.render(...args)) });
      const { tools: own, sections, hooks, wraps, tasks } = extension;
      return {
        ...extension, ...(own && { tools: own.map(watchTool) }), ...(sections && { sections: sections.map(watchSection) }), ...(hooks && { hooks: hooks.map(({ task, handlers }) => ({ task, handlers: each(handlers) })) }),
        ...(wraps && { wraps: wraps.map((one): Wrap => one.kind === 'tool' ? { ...one, wrap: (tool: ToolRegistration) => watchTool(one.wrap(tool)) } : { ...one, wrap: (section: PromptSection) => watchSection(one.wrap(section)) }) }),
        ...(tasks && { tasks: tasks.map(({ definition }) => ({ definition: { ...definition, phases: each(definition.phases) } })) }),
      };
    },
    show(next: TaskGraph) {
      graph = next;
      for (const { id, kind, owner, abortRequested } of Object.values(graph.tasks)) if (kind === CompactionTask.definition.name && abortRequested) compacts(id, owner);
      for (const id of tools.keys()) if (!graph.tasks[id]) tools.delete(id);
      for (const id of signals.keys()) if (!graph.tasks[id]) signals.delete(id);
      check();
    },
    drain(): Drain {
      const { promise: safe, resolve } = Promise.withResolvers<void>();
      drains.add(resolve);
      check();
      return { safe, holds, release() {
        if (!drains.delete(resolve) || drains.size) return;
        opened.resolve();
        opened = Promise.withResolvers();
      } };
    },
    close(aborts: boolean) { ended = true; moved = !aborts; opened.resolve(); opened = Promise.withResolvers(); if (!aborts) for (const signal of signals.values()) closed.add(signal); check(); },
  };
}

// Each open session of the host, also of another pane.
const sessions = new Set<(provider: string) => Promise<void>>();
export const loggedIn = async (provider: string): Promise<void> => { await Promise.all([...sessions].map(give => give(provider))); };

async function chooseModel({ sdk, models, settings, dirs, cliModel, stored, login }: {
  sdk: Pick<Sdk, 'pi' | 'findInitialModel'>; models: ModelRuntime; settings: SettingsManager; dirs: Dirs; cliModel: string | undefined; stored: ModelRef | undefined; login: string | undefined;
}) {
  const chosen = cliModel ? sdk.pi.resolveCliModel({ cliModel, modelRuntime: models }) : undefined, named = chosen?.model;
  const [provider, modelId] = [settings.getDefaultProvider(), settings.getDefaultModel()], notices = chosen?.warning ? [chosen.warning] : [];
  const asked = named ? { provider: named.provider, modelId: named.id } : stored, preferred = provider && modelId ? { provider, modelId } : undefined;
  const find = (asked: ModelRef | undefined, preferred: ModelRef | undefined) => sdk.findInitialModel({
    scopedModels: [], isContinuing: asked !== undefined, ...(asked ? { sessionModel: asked } : {}), ...(preferred ? { defaultProvider: preferred.provider, defaultModelId: preferred.modelId } : {}),
    defaultThinkingLevel: settings.getDefaultThinkingLevel(), modelThinkingLevels: settings.getAllModelThinkingLevels(), modelRuntime: models,
  });
  let found = await find(asked, preferred);
  const is = (ref: ModelRef) => found.model?.provider === ref.provider && found.model.id === ref.modelId;
  if (login !== undefined && ![asked, preferred].some(ref => ref && is(ref))) {
    const offered = models.getAvailableSnapshot().filter(({ provider }) => provider === login), { findProviderDefault } = await fromPi<Resolver>('core/model-resolver.js');
    const own = findProviderDefault(models, login, offered) ?? offered[0];
    if (own) found = await find(undefined, { provider: own.provider, modelId: own.id });
  }
  const { model } = found;
  const [, cliProvider, cliId = '', suffix] = /^([^/]+)\/(.+?)(?::([^:/]+))?$/.exec(cliModel ?? '') ?? [];
  const cliRef = cliProvider ? { provider: cliProvider, modelId: isThinkingLevel(suffix) || !suffix ? cliId : `${cliId}:${suffix}` } : undefined;
  const unnamed = cliModel && !named ? cliModel : undefined, wanted = unnamed ? cliRef : asked ?? preferred;
  const missing = unnamed !== undefined || !model || !!wanted && !is(wanted);
  if (missing && (unnamed || wanted)) {
    const reason = wanted && !models.getProvider(wanted.provider) ? `its provider ${wanted.provider} was not registered. Check the packages in ${join(dirs.config, 'settings.json')}`
      : wanted && models.getModel(wanted.provider, wanted.modelId) ? 'its provider had no credentials' : 'the model was unknown';
    notices.push(`The model ${unnamed ?? `${wanted?.provider}/${wanted?.modelId}`} was not available: ${reason}. ${model ? `The session opened with ${model.provider}/${model.id}.` : 'There was no other model.'}`);
  } else if (!model) notices.push(`No model was available when this session opened. Use /login. koa reads its settings from ${dirs.config}.`);
  return {
    model, notices, defaultLevel: found.thinkingLevel, thinkingLevel: chosen?.thinkingLevel ?? (unnamed && isThinkingLevel(suffix) ? suffix : undefined), wanted: missing ? wanted : undefined,
    // An extension can still register the provider.
    settled: !missing,
  };
}

export async function openSession(plan: Parameters<OpenSession>[0], parts: SessionParts = { loadContext, idleCompactionDue }): Promise<Session> {
  const { store, models, plugins, ui, dirs, trusted } = plan, facts = store.facts();
  // The compactions that have messages to summarize, or that were aborted.
  // cancelled: the tasks whose own compaction was aborted.
  const compacting = new Set<number>(), cancelled = new Set<number>();
  const gates = createGates((task, owner) => { compacting.add(task); if (owner !== undefined) cancelled.add(owner); });
  const listeners = new Set<(event: SessionEvent) => void>();
  // Durable gives a run the reason model_error when only its compaction was aborted.
  const wasAborted = ({ runFailure }: LiveState) => runFailure?.reason === 'aborted' || runFailure?.reason === 'model_error' && cancelled.has(runFailure.taskId);
  const live = liveEvents(sessionEntry, task => compacting.has(task), wasAborted);
  let closing: Promise<void> | undefined, pause: Waiting = {}, shownPause: Waiting = {}, idle: Idle = {}, latest: ConversationView | undefined, over = false, ready = false, stopped = false, withheld = false, recovering: TaskId | undefined, resumed = false, ending = false, halted: Promise<void> | undefined;
  const arriving = new Set<{ id: string }>(), waits = new Set<(error: unknown) => void>();
  // A plugin or a write can wait for ever; the close ends the call.
  const untilClosed = <T>(work: Promise<T>) => new Promise<T>((done, failed) => {
    if (over) failed(Error(CLOSED));
    waits.add(failed);
    void work.then(done, failed).finally(() => waits.delete(failed));
  });

  let session: Session, native: Awaited<ReturnType<typeof createNative>> = [];
  let bound: ReturnType<typeof plugins.bind> | undefined, warm: ReturnType<typeof cacheWarming> | undefined;
  const detach: (() => void)[] = [];
  let memory: Awaited<ReturnType<Memory>> | undefined, open: { harness: Harness; root?: Conversation; settle?(): Promise<void> } | undefined, failure: { error: unknown } | undefined;
  let closed: Promise<void> | undefined;
  const closes = () => closed ??= closeNative(native, { ui });
  const shut = async (reason: CloseReason, aborts: boolean) => {
    const failures: unknown[] = [];
    gates.close(aborts);
    if (aborts) stopped = true;
    if (!aborts) void closes();
    for (const step of [
      async () => {
        if (!aborts || failure || !open?.root) return;
        const aborted = open.root.abort(context, { background: true });
        aborted.catch(() => {});
        // The abort is stored with this commit, so what fails because of koa.signal stores nothing.
        await open.harness.commit(async () => {}, context);
        void closes();
        await aborted;
        await open.settle?.();
      },
      () => closes(),
      async () => { await memory?.shutdown(); },
      async () => { await warm?.close(); },
      async () => { await (open ? open.harness : store.storage).close(context); },
      async () => { over = true; for (const failed of waits) failed(Error(CLOSED)); },
      async () => { await bound?.shutdown(reason); },
      ...detach,
    ]) try { await step(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, failures.map(errorText).join('\n'));
  };
  try { return await start(); }
  catch (error) {
    closing ??= shut('stop', false);
    await closing.catch(problem => { ui.notify(errorText(problem), 'error'); });
    throw error;
  }

  async function start(): Promise<Session> {
    const sdk = await loadSdk(), settings = sdk.settings({ dirs, cwd: facts.cwd, trusted }), plugin = plugins.bind({ id: facts.id, cwd: facts.cwd, ...(plan.parent ? { parent: plan.parent } : {}), ui, session: () => session, ...(plan.host ? { host: plan.host } : {}) });
    bound = plugin;
    // The model of the session and the Harness go by this view; the user's lists and the cache go by the plain runtime.
    const view = plugin.models;
    const registry = createRegistry(), installed = [plugin, ...plan.installed ?? []];
    let files = await parts.loadContext({ dirs, cwd: facts.cwd, trusted, skillPaths: plan.skillPaths });
    const showProblems = (problems: typeof files.problems) => { for (const { path, message } of problems) ui.notify(`${path}: ${message}`, 'warning'); };
    showProblems(files.problems);
    memory = await plugins.memory?.({
      durable: await import('@earendil-works/pi-durable'), models, sessionId: facts.id, cwd: facts.cwd, model: () => session.model, notify: (message, level) => ui.notify(message, level),
      ledger: () => store.ledger(), since: entry => store.since(entry), entries: ids => store.entries(ids),
      append: (...args) => session.append(...args), compact: (...args) => session.compact(...args), working: () => session.working,
      async usage() { return { tokens: (await measure()).tokens, window: session.model?.contextWindow ?? 0 }; },
    });
    const { install, offer, ...toolset } = await codemodeInstaller({ registry, settings, sandbox: plan.sandbox, loaded: () => latest ? loadedTools(latest.docs[AgentDoc.definition.kind] ?? {}) : [] });
    const prompt = await promptExtension({ settings, dirs, cwd: facts.cwd, prompt: plan.prompt, context: () => files, models: view });
    const tools = agentTools({ cwd: facts.cwd, settings, images: await (images ??= createNodePhotonImages()), routed: plan.routed });
    // The last steer is in this request, so the follow-ups come after its answer.
    const followUps = defineExtension({ name: 'koa.queue', hooks: [hook(GenerationTask, { beforeRequest: async (_request, api, at) => {
      if (!canStart((await api.snapshot(InboxDoc, api.conversationId, at))?.items ?? [], pause).some(isHeld)) return undefined;
      await harness.commit(async tx => { holdBehindSteer((await tx.doc(InboxDoc, api.conversationId)).items, pause); }, context);
      return undefined;
    } })] });
    for (const extension of [cutAnswers(message => ui.notify(message, 'warning')), gates.extension, followUps, prompt.extension, ...tools, ...plan.extensions, ...installed.flatMap(source => source.extensions), ...memory?.extensions ?? []]) install(gates.watch(extension));
    let opened: ReturnType<Parameters<typeof createNative>[1]['session']>;
    native = await createNative(plugins.native, {
      id: facts.id, parent: plan.parent, cwd: facts.cwd, ui, models: view, model: () => opened && session.model, working: () => opened !== undefined && session.working, session: () => opened,
      settings: key => { const all: unknown = settings.getGlobalSettings(), block = isRecord(all) ? all[key] : undefined; return block === undefined ? undefined : json(block); },
      async entries(query) {
        switch (query.type) {
          case 'stored': return (await Promise.all([store.custom(), store.ledger()])).flat().sort((a, b) => Number(a.id) - Number(b.id));
          case 'after': return store.since(query.entry);
          case 'ids': return store.entries(query.ids);
        }
      },
    }, { registry: registry.snapshot(), commands: [...commandCatalog(sdk.slashCommands).catalog, ...plugin.commands, ...memory?.commands ?? []].map(({ name }) => name).concat('mcp') });
    // The guards of a project see the arguments that the others changed.
    for (const guards of [false, true]) for (const { extension } of native.filter(one => one.guards === guards)) install(gates.watch(extension, true));
    const offerScripts = () => offer(installed.some(({ codemode }) => codemode));
    offerScripts();
    detach.push(...installed.map(source => source.onExtension(extension => { install(gates.watch(extension)); offerScripts(); })));

    const emit = (events: readonly SessionEvent[]) => {
      for (const event of events) for (const listener of [...listeners]) {
        try { listener(event); } catch (error) { ui.notify(errorText(error), 'error'); }
      }
    };
    const { CacheWarmer } = await fromPi<{ CacheWarmer: CacheWarmerClass }>('core/cache-warmer.js');
    const covered = async (): Promise<Message[]> => {
      const { root } = open ?? {}, { tasks } = await harness.inspect(context);
      const states = tasks.flatMap(({ record: { kind, state } }) => kind === CompactionTask.definition.name && 'checkpoint' in state && isRecord(state.checkpoint) && state.checkpoint.phase === 'summarize' ? [state.checkpoint] : []);
      const { tail, firstKept } = states.at(-1) ?? {};
      if (!root || !isEntryId(tail)) return [];
      const { entries, contributions } = await root.context(context, { at: tail });
      return contributions.slice(0, Math.max(0, entries.findIndex(({ id }) => id === firstKept))).flat();
    };
    warm = cacheWarming({ CacheWarmer, models: gates.models(summaryModels(view, covered)), plain: models, settings, decide: event => plugin.cacheWarming(event) });
    const harness = await Harness.open(store.storage, {
      models: warm.models, registry, env: () => plan.env,
      settings: () => {
        const { modelOverrides } = settings.getSettings().compaction ?? {}, provider = settings.getProviderRetrySettings(), quiet = settings.getHttpIdleTimeoutMs(), retry = settings.getRetrySettings();
        return {
          retry: recovering === undefined ? retry : { ...retry, enabled: true, maxRetries: Math.max(retry.maxRetries + 1, RECOVERIES), baseDelayMs: 0 }, afterFailedRun: 'keep',
          compaction: latest && idle.without !== undefined && liveOf(latest).run?.taskId === idle.without ? { ...settings.getCompactionSettings(), enabled: false }
            : latest && compactsIdle(latest, idle)
            ? { enabled: true, reserveTokens: Number.MAX_SAFE_INTEGER, keepRecentTokens: settings.getCompactionKeepRecentTokens(session.model), backgroundTokens: 0 }
            : { ...settings.getCompactionSettings(), backgroundTokens: 0, ...(modelOverrides ? { modelOverrides } : {}) },
          steeringMode: settings.getSteeringMode(), followUpMode: settings.getFollowUpMode(),
          stream: {
            transport: settings.getTransport(), timeoutMs: provider.timeoutMs ?? (quiet || 2147483647), websocketConnectTimeoutMs: settings.getWebSocketConnectTimeoutMs(),
            thinkingBudgets: settings.getThinkingBudgets(), maxRetries: provider.maxRetries, maxRetryDelayMs: provider.maxRetryDelayMs,
          },
        };
      },
      onReport(report: Report) {
        const message = errorText(report.error), task = 'task' in report ? report.task?.id : undefined, { run, runFailure, compactionFailure } = latest ? liveOf(latest) : {};
        if (report.kind === 'storage_failed') fail(report.error);
        // The end of the run or of the compaction says it.
        else if (task === undefined || task !== compactionFailure?.taskId && (run || task !== runFailure?.taskId)) ui.notify('extension' in report && report.extension ? `${report.extension}: ${message}` : message, 'error');
      },
    }, context);

    open = { harness };
    const root = await conversationOf({ harness, store });
    open.root = root;

    type Held = { newest: number; view: ConversationView; added: EntryRecord[]; pause: Waiting };
    const held: Held[] = [];
    let indexed = 0, received = 0, shown = 0, begun = false, current: ConversationView;
    const deliver = (events: readonly SessionEvent[]) => {
      for (const event of events) if (event.type === 'agent_start' && withheld) withheld = false;
      else if (event.type === 'agent_settled' && goesOn()) { withheld = true; void pump().catch(error => { if (!closing) ui.notify(errorText(error), 'error'); }); }
      else {
        if (event.type === 'agent_settled') ending = false;
        if (event.type === 'entry' && event.entry.type === 'message' && plan.parent !== undefined) annotateReply(event.entry.message);
        emit(event.type === 'entry' && event.entry.type === 'session_info' ? [event, { type: 'session_info_changed', name: event.entry.name }] : [event]);
      }
    };
    const answersOf = (answers: readonly Promise<unknown[]>[]): Promise<unknown[]> => Promise.all(answers.map(answer => answer.catch((error): unknown[] => { if (!closing) process.stderr.write(`koa: ${errorText(error)}\n`); return []; }))).then(found => found.flat());
    const annotated = (markdown: string) => native.flatMap(({ annotate }) => annotate?.(markdown) ?? []);
    // As docs/reply-annotations.md says. The page of a root shows no controls on the text of the model, only on posts.
    const annotateReply = (message: AgentMessage): void => {
      if (message.role !== 'assistant' || message.stopReason !== 'stop') return;
      for (const [block, part] of message.content.entries()) {
        if (part.type !== 'text' || !part.text) continue;
        const answers = annotated(part.text);
        if (answers.length) void answersOf(answers).then(async annotations => {
          if (annotations.length && !closing) await session.append('reply-annotations', json({ reply: { at: message.timestamp, block, length: [...part.text].length }, annotations }));
        }).catch(error => { if (!closing) process.stderr.write(`koa: ${errorText(error)}\n`); });
      }
    };
    const waits = () => shownPause.quiet === true;
    const waiting: { at: number; done(): void; failed(error: unknown): void }[] = [];
    const begin = () => {
      if (begun) return;
      begun = true;
      deliver(live.start(current));
    };
    const flush = () => {
      if (!ready) return;
      for (let next = held[0]; next && next.newest <= indexed; next = held[0]) {
        held.shift();
        if (listeners.size) begin();
        const before = current, level = thinking(), ran = doc.live().run !== undefined;
        current = next.view;
        shown++;
        for (const input of arriving) if (doc.inbox().some(item => inputOf(item)?.id === input.id) || next.added.some(entry => isInput(entry) && isRecord(entry.data) && entry.data.id === input.id)) arriving.delete(input);
        // The view that ends a run also has its last events.
        ending = ran && !doc.live().run;
        if (begun) deliver(live.advance(current, next.added));
        ending = false;
        if (thinking() !== level) emit([{ type: 'thinking_level_changed', level: thinking() }]);
        const waited = waits();
        shownPause = next.pause;
        if (waited !== waits() || before.docs[InboxDoc.definition.kind] !== current.docs[InboxDoc.definition.kind] && order(before) !== order(current)) emit([{ type: 'queue', inputs: queued() }]);
      }
      while (waiting[0] && waiting[0].at <= shown) waiting.shift()?.done();
    };
    const fail = (error: unknown) => {
      if (failure || closing) return;
      failure = { error };
      for (const { failed } of waiting.splice(0)) failed(error);
      release();
      emit([{ type: 'failed', message: errorText(error) }]);
    };
    void harness.closed.then(end => { if (end.kind === 'failed') fail(end.error); });
    const release = () => { indexed = Math.max(indexed, held.at(-1)?.newest ?? 0); flush(); };
    // The events until now, delivered. A view that stays held after its commit waits for a repair of the index.
    const settled = () => new Promise<void>((done, failed) => {
      if (failure) return failed(failure.error);
      waiting.push({ at: received, done, failed });
      flush();
      if (waiting.length && !closing) store.topics().catch(fail);
    });
    const unfollow = store.follow(change => {
      if (change.type === 'rows') indexed = Math.max(indexed, change.entry); else indexed = Math.max(indexed, held.at(-1)?.newest ?? 0);
      queueMicrotask(flush);
    });
    const recovered = (view: ConversationView) => {
      const state = liveOf(view);
      if (state.generation?.retry || state.run?.taskId !== recovering) recovering = undefined;
    };
    const show = (view: ConversationView, added: EntryRecord[]) => {
      held.push({ newest: newest(view), view, added, pause });
      received++;
      queueMicrotask(flush);
    };
    const observation = await harness.observeConversation(root.id, {
      advance(call) { if (call.kind === 'value') {
        latest = call.value;
        recovered(latest);
        // The window of the view can be smaller than one commit.
        show(latest, call.ops.flatMap(op => op[0] === 'p' && op[1].length === 1 && op[1][0] === 'entries' ? entriesOf(op[4]) : []));
      } },
      end() { queueMicrotask(release); },
    }, context);
    current = observation.value;
    latest ??= current;
    idle = { ...await harness.snapshot(IdleDoc, root.id, context) };
    const switched = await harness.snapshot(SwitchedDoc, root.id, context);
    if (switched?.off || switched?.on) {
      if (plan.reason === 'reload') toolset.restore({ ...switched });
      else await harness.commit(async tx => { const kept = await tx.doc(SwitchedDoc, root.id); delete kept.off; delete kept.on; }, context);
    }
    detach.push(await warm.follow(harness, root.id));
    pause = shownPause = { ...await harness.snapshot(WaitingDoc, root.id, context) };
    ready = true;
    const graph = await harness.observeTaskGraph({ advance(call) { if (call.kind === 'value') gates.show(call.value); }, end() {} }, context);
    gates.show(graph.value);
    detach.push(unfollow, () => observation.detach(), () => graph.detach(), () => { release(); begun = false; listeners.clear(); });
    indexed = Math.max(indexed, newest(current));

    const doc = {
      live: (): LiveState => liveOf(current),
      agent: () => { const value: { model?: { provider: string; modelId: string }; thinkingLevel?: string } = current.docs[AgentDoc.definition.kind] ?? {}; return value; },
      inbox: () => inboxOf(current),
    };
    // Only these phases charge the attempt, and a close leaves no restart count.
    const cutRun = (await harness.inspect(context)).tasks.find(({ record }) => record.id === doc.live().run?.taskId)?.record;
    if (cutRun?.restarts && 'checkpoint' in cutRun.state && isRecord(cutRun.state.checkpoint) && ['request', 'poll'].includes(String(cutRun.state.checkpoint.phase))) recovering = cutRun.id;
    const queued = (): Input[] => doc.inbox().flatMap(item => inputOf(item) ?? []);
    const model = () => { const ref = doc.agent().model; return ref && view.getModel(ref.provider, ref.modelId); };
    const thinking = (): ThinkingLevel => { const level = doc.agent().thinkingLevel; return isThinkingLevel(level) ? level : 'off'; };
    const configure = async (next: Model<Api>, level: ThinkingLevel) => {
      await root.configure({ model: { provider: next.provider, modelId: next.id }, thinkingLevel: clampThinkingLevel(next, level) }, context);
      await settled();
    };

    // Durable ends a run past the inputs that are held, and a failed one past all: a run that it starts in the same commit would keep the failure.
    const goesOn = () => !pause.quiet && !stopped && !halted && (continues(current) !== undefined || !closing && resumed && !doc.live().run && canStart(doc.inbox(), pause).length > 0);
    // picks: the calls of setModel(). It waits for a choice that koa stores, so the user's comes last.
    let picks = 0, giving = Promise.resolve();
    // The model that the plugins know.
    let told: Model<Api> | undefined;
    const tellModel = (next: Model<Api>) => {
      const previous = told;
      told = next;
      if (previous?.provider !== next.provider || previous.id !== next.id) emit([{ type: 'model_changed', model: next, previous }]);
    };
    const want = (model: ModelRef | undefined, thinkingLevel?: string) => harness.commit(async tx => {
      const stored = await tx.doc(WantedDoc, root.id);
      delete stored.model; delete stored.thinkingLevel;
      if (model) Object.assign(stored, { model, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) });
    }, context);
    // Marks an abort and places what append() left in the queue: durable does this only at the next run.
    const settle = async () => {
      for (let again = true; again;) {
        await settled();
        const marks = (wasAborted(doc.live()) || stopped && continues(current) !== undefined) && unmarked(current);
        if (doc.live().run || !marks && !doc.inbox().some(item => item.mode === 'write')) return;
        again = await harness.commit(async tx => {
          if (await tx.latestEntryId(root.id) !== current.entries.at(-1)?.id) return true;
          const { items } = await tx.doc(InboxDoc, root.id);
          let head = (await tx.latestHeadMarker(root.id))?.head ?? 0;
          if ((await tx.doc(LiveDoc, root.id)).run) return false;
          if (marks) await tx.appendEntry(root.id, { kind: ABORTED, data: { at: Date.now() } });
          for (const item of doc.inbox()) if (item.mode === 'write' && isDraft(item.entry) && items.some(({ id }) => id === item.id)) {
            const target = typeof item.entry.head === 'number' ? item.entry.head : undefined;
            if (target !== undefined && target < head) tx.settleSubmission(item.id, { status: 'unanswered', reason: 'stale' });
            else {
              tx.placeSubmission(item.id, (await tx.appendEntry(root.id, item.entry)).id);
              head = target ?? head;
            }
            items.splice(items.findIndex(({ id }) => id === item.id), 1);
          }
          return false;
        }, context);
      }
      await settled();
    };
    open.settle = settle;
    const setPause = async (tx: Tx, { quiet, kept = [] }: Waiting) => {
      const stored = await tx.doc(WaitingDoc, root.id);
      delete stored.quiet; delete stored.kept;
      pause = { ...(quiet ? { quiet } : {}), ...(kept.length ? { kept: [...kept] } : {}) };
      Object.assign(stored, pause);
    };
    // It changes `pause` before the commit is stored, so nothing that can throw may come after it. A commit that fails to store ends the session.
    const wake = async (tx: Tx) => { if (pause.quiet) await setPause(tx, { kept: pause.kept }); };
    // The scheduler is paused at an open, so no task starts before all have the mark of the abort.
    const endStored = async () => {
      const { tasks } = await harness.inspect(context);
      if (!tasks.length && continues(current) === undefined) return;
      stopped = true;
      for (const { record } of tasks) await harness.abortTask(record.id, context);
      await root.abort(context, { background: true });
      await settle();
    };
    const inputsWait = async (tx: Tx) => !halted && !closing && !(await tx.doc(LiveDoc, root.id)).run && canStart((await tx.doc(InboxDoc, root.id)).items, pause).length > 0;
    // An idle agent goes on without a compaction that failed, or with one input of its queue. The others follow by the user's modes.
    const pump = async (wakes = false) => {
      await settle();
      await harness.commit(async tx => {
        if (pause.quiet && !wakes) return;
        const { items } = await tx.doc(InboxDoc, root.id), lost = goesOn() ? continues(current) : undefined;
        const inputs = canStart(items, pause).map(item => ({ id: item.id, mode: modeOf(item) }));
        const first = lost === undefined ? inputs.find(({ mode }) => mode === 'steer') ?? inputs[0] : undefined;
        if (halted || closing || lost === undefined && !first || (await tx.doc(LiveDoc, root.id)).run) return;
        hold(items, pause, (_mode, { id }) => id !== first?.id);
        await root.admit(tx, { type: 'continue' });
        await wake(tx);
        stopped = false;
        if (lost === undefined) return;
        const stored = await tx.doc(IdleDoc, root.id), { run } = await tx.doc(LiveDoc, root.id);
        delete stored.input; delete stored.old;
        if (run) stored.without = run.taskId;
        idle = { ...stored };
        ui.notify(`The session was not compacted: ${lost}`, 'warning');
      }, context);
      await settled();
      if (withheld && !closing && !doc.live().run) { withheld = false; emit([settledEvent(doc.live(), stopped || wasAborted(doc.live()))]); }
    };
    const add = async (drafts: readonly EntryDraft[]) => {
      const ids = await harness.commit(async tx => {
        const ids: number[] = [];
        for (const draft of drafts) ids.push((await tx.appendEntry(root.id, draft)).id);
        return ids;
      }, context);
      await settled();
      return ids;
    };
    // Only text for the model must wait for the next step of a run; durable's write also starts the scheduler.
    const write = (draft: EntryDraft, requestId?: string) => untilClosed(place(draft, requestId));
    const place = async (draft: EntryDraft, requestId: string | undefined) => {
      const queued = await queue(draft, requestId);
      if ('entry' in queued) return queued.entry;
      const written = await harness.submission(queued.id, context);
      if (!written) throw Error(`The entry ${draft.kind} is lost`);
      const { entry, status } = await written.wait(context);
      if (entry === undefined) throw Error(`The entry ${draft.kind} is ${status}`);
      await settled();
      return entry;
    };
    const queue = async (draft: EntryDraft, requestId?: string): Promise<{ entry: number } | { id: SubmissionId }> => {
      const [added] = requestId !== undefined || draft.model && (resumed || doc.live().run) ? [] : await add([draft]);
      if (added !== undefined) return { entry: added };
      const submission = { type: 'write' as const, entry: draft, ...(requestId === undefined ? {} : { requestId }) };
      // The next step of a run comes only after resume(), and that can wait for this write.
      let past = false;
      const admit = () => harness.commit(async tx => {
        if (halted && requestId === undefined) throw Error(CLOSED);
        if (halted && !past) return undefined;
        // Durable's write also places the queue of an idle agent, and that starts a run.
        if (pause.quiet || halted) {
          const known = requestId === undefined ? undefined : await tx.submissionByRequest(root.id, requestId);
          if (known) return known.id;
          const { id } = await tx.createSubmission({ conversationId: root.id, ...(requestId === undefined ? {} : { requestId }), type: 'write', status: 'queued' });
          tx.placeSubmission(id, (await tx.appendEntry(root.id, draft)).id);
          return id;
        }
        if (draft.model && await inputsWait(tx)) return undefined;
        const id = await root.admit(tx, submission);
        if (resumed) return id;
        const { items } = await tx.doc(InboxDoc, root.id), at = items.findIndex(item => item.id === id), item = items[at];
        if (item?.mode !== 'write' || !isDraft(item.entry)) return id;
        const { entry } = item;
        items.splice(at, 1);
        tx.placeSubmission(id, (await tx.appendEntry(root.id, entry)).id);
        return id;
      }, context);
      let id = await admit();
      for (; id === undefined; id = await admit()) {
        if (halted) { await halted; past = true; } else await pump();
      }
      return { id };
    };
    const readContext = async () => {
      const { head, entries, contributions, messages } = await root.context(context);
      const answered = (message: Message) => message.role === 'assistant' && message.stopReason !== 'aborted' && message.stopReason !== 'error' && calculateContextTokens(message.usage) > 0;
      const last = entries.flatMap((entry, at) => entry.id > (head?.id ?? 0) && AssistantEntry.is(entry) ? contributions[at] ?? [] : []).findLast(answered);
      const rest = messages.slice(last ? messages.lastIndexOf(last) + 1 : 0).reduce((sum, message) => sum + estimateMessageTokens(message), 0);
      return { tokens: last?.role === 'assistant' ? calculateContextTokens(last.usage) + rest : head ? null : rest, lastAssistant: messages.findLast(({ role }) => role === 'assistant')?.timestamp };
    };
    // Each end of a turn asks several times.
    let measured: { of: string; result: ReturnType<typeof readContext> } | undefined;
    const measure = () => {
      const ref = doc.agent().model, of = `${newest(latest ?? current)} ${ref?.provider}/${ref?.modelId}`;
      if (measured?.of !== of) {
        const next = { of, result: readContext() };
        measured = next;
        next.result.catch(() => { if (measured === next) measured = undefined; });
      }
      return measured.result;
    };
    const counts = { user: 0, assistant: 0, toolCalls: 0, toolResults: 0, total: 0 };
    let counted: EntryRecord['id'] | undefined, counting = Promise.resolve();
    const count = async () => {
      let cursor: Cursor | undefined;
      do {
        const page = await root.entries({ order: 'ascending', ...(counted === undefined ? {} : { minEntryId: counted }) }, 200, cursor, context);
        for (const record of page.items) if (counted === undefined || record.id > counted) {
          counted = record.id;
          const entry = sessionEntry(record), message = entry.type === 'message' ? entry.message : undefined;
          if (message?.role === 'system' || !message && entry.type !== 'custom_message') continue;
          counts.total++;
          if (message?.role === 'user') counts.user++;
          if (message?.role === 'toolResult') counts.toolResults++;
          if (message?.role === 'assistant') { counts.assistant++; counts.toolCalls += message.content.filter(block => block.type === 'toolCall').length; }
        }
        cursor = page.next;
      } while (cursor);
    };
    const expanded = (text: string) => {
      try { return files.expand(text); }
      catch (error) { ui.notify(errorText(error), 'error'); return text; }
    };
    const fitImage = async (image: ImageContent) => {
      const resizeOptions = model()?.inputLimits?.images?.resize, done = await sdk.processImage(Buffer.from(image.data, 'base64'), image.mimeType, { autoResizeImages: settings.getImageAutoResize(), ...(resizeOptions ? { resizeOptions } : {}) });
      return done.ok ? { image: { type: 'image' as const, data: done.data, mimeType: done.mimeType }, hints: done.hints } : { image: undefined, hints: [done.message] };
    };
    const fitContent = async (content: PluginMessage['content']): Promise<PluginMessage['content']> => {
      if (isString(content)) return content;
      const blocks: Exclude<PluginMessage['content'], string> = [];
      for (const block of content) {
        if (block.type === 'text') { blocks.push(block); continue; }
        const { image, hints } = await fitImage(block);
        blocks.push(...image ? [image] : [], ...hints.length ? [{ type: 'text' as const, text: hints.join('\n') }] : []);
      }
      return blocks;
    };
    const modelContent = async (input: Extract<Input, { type: 'user' }>) => {
      const sent = { text: input.modelText ?? input.text, images: input.images };
      const result = input.literal ? undefined : await plugin.input({ ...sent, source: 'interactive', ...(doc.live().run ? { streamingBehavior: input.mode === 'steer' ? 'steer' as const : 'followUp' as const } : {}) });
      if (result?.action === 'handled') return undefined;
      const typed = result?.action === 'transform' ? result.text : sent.text, given = result?.action === 'transform' ? result.images ?? sent.images : sent.images, hints: string[] = [], images: ImageContent[] = [];
      for (const image of given) {
        const done = await fitImage(image);
        if (done.image) images.push(done.image);
        hints.push(...done.hints);
      }
      return { text: [input.literal ? typed : expanded(typed), ...(hints.length ? [hints.join('\n')] : [])].join('\n\n'), images };
    };
    // Until the plugins have started, the provider of the model can still come.
    let chosen = false;
    const checkModel = async () => {
      const ref = doc.agent().model, { formatNoModelSelectedMessage, formatNoApiKeyFoundMessage } = await fromPi<Guidance>('core/auth-guidance.js');
      if (!ref) throw Error(formatNoModelSelectedMessage());
      if (!model()) throw Error(`Model ${ref.provider}/${ref.modelId} is not available`);
      if (view.hasConfiguredAuth(ref.provider) || await view.checkAuth(ref.provider)) return;
      throw Error(view.isUsingOAuth(ref.provider) ? `Authentication failed for "${ref.provider}". Credentials may have expired or network is unavailable. Run '/login ${ref.provider}' to re-authenticate.` : formatNoApiKeyFoundMessage(ref.provider));
    };
    const endTasks = async (tasks: readonly TaskId[]) => {
      await Promise.all(tasks.map(task => harness.abortTask(task, context)));
      await root.waitForIdle(context);
      await pump();
    };
    const known = (id: string) => harness.commit(async tx => await tx.submissionByRequest(root.id, id) !== undefined, context);
    const admit = async (input: Input, { aborts, draft }: Submit, sent?: { text: string; images: ImageContent[] }, messages: readonly PluginMessage[] = []) => {
      const arrival = { id: input.id }, at = Date.now();
      arriving.add(arrival);
      try {
        const entry = inputEntry(input, sent?.text ?? '', at), content = input.type === 'custom' ? await fitContent(input.content) : [{ type: 'text' as const, text: sent?.text ?? input.text }, ...sent?.images ?? []];
        const beside: EntryDraft[] = [];
        for (const message of messages) beside.push(messageDraft({ ...message, content: await fitContent(message.content) }, at));
        const due = !doc.live().run && await parts.idleCompactionDue({ now: at, ...await measure(), settings, store });
        const add = () => harness.commit(async tx => {
          if (await tx.submissionByRequest(root.id, input.id)) return false;
          if (halted) throw Error(CLOSED);
          const mode = input.mode === 'steer' ? 'steer' as const : 'followUp' as const;
          if (pause.quiet && input.type === 'custom' && !input.wakes) {
            const { id } = await tx.createSubmission({ conversationId: root.id, requestId: input.id, type: 'input', status: 'queued' }), { items } = await tx.doc(InboxDoc, root.id);
            items.push({ id, mode, content, entry, onAbort: 'keep' });
            holdBehindSteer(items, pause);
            return true;
          }
          if (await inputsWait(tx)) return undefined;
          const { run, compactionFailure } = await tx.doc(LiveDoc, root.id);
          if (!run && (due || idle.input !== undefined)) {
            const stored = await tx.doc(IdleDoc, root.id), next = due ? { input: input.id, ...(compactionFailure ? { old: compactionFailure.taskId } : {}) } : {};
            delete stored.input; delete stored.old;
            Object.assign(stored, next);
            idle = next;
          }
          const id = await root.admit(tx, { type: 'input', requestId: input.id, content, entry, whenBusy: mode, onAbort: 'keep' });
          // They belong to a prompt that starts its run.
          if (!run && !(await tx.doc(InboxDoc, root.id)).items.some(item => item.id === id)) for (const draft of beside) await tx.appendEntry(root.id, draft);
          holdBehindSteer((await tx.doc(InboxDoc, root.id)).items, pause);
          await wake(tx);
          if (draft) await clearIn(tx, root.id, draft);
          stopped = run !== undefined && ends.includes(run.taskId);
          return true;
        }, context);
        // The aborts are the next commits after the input, so the run that ends cannot take it. What starts later has another id.
        const { run, compactions = [] } = aborts && !await known(input.id) ? doc.live() : {}, ends = [...(run ? [run.taskId] : []), ...compactions.flatMap(({ taskId, trigger }) => trigger === 'manual' ? [taskId] : [])], stored = add();
        if (ends.length) void endTasks(ends).catch(error => { if (!failure && !closing) ui.notify(errorText(error), 'error'); });
        let added = await stored;
        for (; added === undefined; added = await add()) await pump(true);
        if (!added) return 'duplicate' as const;
        await settled();
        return 'accepted' as const;
      } finally { arriving.delete(arrival); }
    };
    // Each keeps its order; only a user's prompt waits for a plugin.
    let typing: Promise<unknown> = Promise.resolve(), admitting: Promise<unknown> = Promise.resolve();
    const admitNext = (...args: Parameters<typeof admit>) => {
      const done = admitting.then(() => admit(...args));
      admitting = done.catch(() => {});
      return done;
    };
    const typed = async (input: Extract<Input, { type: 'user' }>, options: Submit) => {
      if (await known(input.id)) return 'duplicate' as const;
      const sent = await modelContent(input);
      if (!sent) return 'handled' as const;
      if (chosen && !running()) await checkModel();
      return admitNext(input, options, sent, running() ? [] : await plugin.beforePrompt({ prompt: sent.text, images: sent.images }));
    };

    // Messages with images keep their order.
    let fitting: Promise<unknown> = Promise.resolve();
    const textDraft = (customType: string, data: JsonValue, content: PluginMessage['content'], display = true): Promise<EntryDraft> => {
      const at = Date.now(), fitted = fitting.then(() => fitContent(content));
      fitting = fitted.catch(() => {});
      return fitted.then(content => messageDraft({ customType, content, display, ...(data === null ? {} : { details: data }) }, at));
    };
    // A run that goes on, also after an open and before resume().
    const running = () => ending || withheld || goesOn() || doc.live().run !== undefined;

    session = {
      store, harness, models, commands: [...plugin.commands, ...memory?.commands ?? [], ...native.flatMap(({ commands }) => commands)],
      get prompts() { return files.templates; },
      get skills() { return files.skills; },
      get running() { return running(); },
      // From the answer of the plugins to a prompt, over the time that its entry is held for the index, to agent_settled.
      get working() { return running() || arriving.size > 0 || !shownPause.quiet && canStart(doc.inbox(), shownPause).length > 0; },
      get queued() { return queued(); },
      get waits() { return waits(); },
      get model() { return model(); },
      get thinking() { return thinking(); },
      get levels() { const at = model(); return at ? getSupportedThinkingLevels(at) : [...THINKING_LEVELS]; },
      submit(input, options = {}) {
        if (halted) return Promise.reject(Error(CLOSED));
        if (input.type === 'custom') return untilClosed(admitNext(input, options));
        if (input.literal) return untilClosed(typed(input, options));
        const done = typing.then(() => typed(input, options));
        typing = done.catch(() => {});
        return untilClosed(done);
      },
      commit(edits) { const at = Date.now(); return untilClosed(add(edits.map(({ type, data }) => customDraft(type, data, at)))); },
      append(customType, data, content, display = true) {
        if (content === undefined) return write(customDraft(customType, data, Date.now()));
        if (halted) return Promise.reject(Error(CLOSED));
        return untilClosed(textDraft(customType, data, content, display).then(draft => place(draft, undefined)));
      },
      recordCommand: ({ id, topic, sendId, ...message }) => write(bashDraft(message, { ...(topic === undefined ? {} : { topic }), ...(sendId === undefined ? {} : { sendId }) }), `bang:${id}`),
      async withdraw(ids) {
        const found = await harness.commit(async tx => {
          const doc = await tx.doc(InboxDoc, root.id), found: Input[] = [];
          for (const item of [...doc.items]) {
            const input = inputOf(item);
            if (!input || !ids.includes(input.id)) continue;
            found.push(input);
            tx.settleSubmission(item.id, { status: 'unanswered', reason: 'aborted' });
            doc.items.splice(doc.items.findIndex(({ id }) => id === item.id), 1);
          }
          if (pause.kept) await setPause(tx, { ...pause, kept: pause.kept.filter(id => doc.items.some(item => item.id === id)) });
          holdBehindSteer(doc.items, pause);
          return found;
        }, context);
        await settled();
        return found;
      },
      async interrupt(edit) {
        if (resumed) throw Error('The session has started');
        const { tasks } = await harness.inspect(context);
        const found = await harness.commit(async tx => {
          await edit(tx, root.id);
          const { items } = await tx.doc(InboxDoc, root.id);
          if (!tasks.length && continues(current) === undefined && !items.some(item => item.mode !== 'write')) return false;
          await setPause(tx, { quiet: true, kept: items.flatMap(item => inputOf(item)?.type === 'user' ? [item.id] : []) });
          holdBehindSteer(items, pause);
          const stored = await tx.doc(IdleDoc, root.id);
          delete stored.input; delete stored.old;
          idle = {};
          return true;
        }, context);
        if (found) { show(latest ?? current, []); await endStored(); }
        await settled();
        return found;
      },
      subscribe(listener) {
        listeners.add(listener);
        queueMicrotask(begin);
        return () => { listeners.delete(listener); };
      },
      setModel: next => untilClosed((async () => {
        if (!await view.checkAuth(next.provider)) throw Error(`No API key for ${next.provider}/${next.id}`);
        picks++;
        await giving.catch(() => {});
        await configure(next, settings.getModelThinkingLevel(next.provider, next.id) ?? settings.getDefaultThinkingLevel() ?? thinking());
        tellModel(next);
        await want(undefined);
      })()),
      setThinking: level => untilClosed((async () => {
        const at = model();
        if (!at || !isThinkingLevel(level)) return;
        await configure(at, level);
      })()),
      get tools() { return toolset.tools(); },
      setActiveTools: names => untilClosed((async () => {
        await harness.commit(async tx => {
          const agent = await tx.doc(AgentDoc, root.id), added = loadedTools(agent), add = toolset.setActive(names, added);
          Object.assign(await tx.doc(SwitchedDoc, root.id), toolset.switched());
          if (add.length < added.length) agent.modelTools = { ...Array.isArray(agent.modelTools) ? {} : agent.modelTools, add };
        }, context);
        await settled();
      })()),
      systemPrompt() { const { model } = doc.agent(); return prompt.systemPrompt({ ...toolset.offered(), ...(model ? { model } : {}) }); },
      async setName(name) { await write(customDraft(SESSION, { name }, Date.now())); },
      async abort() {
        stopped = true;
        await root.abort(context);
        await pump();
      },
      async compact(instructions) {
        const { run } = doc.live();
        if (run) { stopped = true; await harness.abortTask(run.taskId, context); await root.waitForIdle(context); await settle(); }
        try {
          // Durable starts a run with the queue when it stores the summary.
          await harness.commit(async tx => { if (!(await tx.doc(LiveDoc, root.id)).run) hold((await tx.doc(InboxDoc, root.id)).items, pause, () => true); }, context);
          if (halted) throw Error('Compaction cancelled');
          const task = await root.compact(instructions, context), { outcome } = (await harness.waitForTask(task, context)).state;
          if (outcome.status === 'aborted') throw Error('Compaction cancelled');
          if (outcome.status === 'orphaned') throw Error(outcome.reason);
          if (outcome.status !== 'completed') throw Error(outcome.error?.message ?? 'Compaction failed');
          if (outcome.result.submissionId === undefined) throw Error(compacting.has(task) ? 'Compaction cancelled' : nothingToCompact(current));
          const summary = await harness.submission(outcome.result.submissionId, context);
          if ((await summary?.wait(context))?.status !== 'done') throw Error('Compaction cancelled');
        } finally { if (!closing) await pump(); }
      },
      async usage(): Promise<Usage> {
        const { tokens } = await measure(), { models: byModel, tools } = await harness.usage(context);
        const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
        let cost = 0;
        for (const usage of [...Object.values(byModel), ...Object.values(tools)]) {
          for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) { total[key] += usage[key]; total.total += usage[key]; }
          cost += usage.cost.total;
        }
        return { tokens, window: model()?.contextWindow ?? 0, cost, total };
      },
      async counts() {
        await (counting = counting.catch(() => {}).then(count));
        return { ...counts };
      },
      resume() {
        if (resumed) return;
        resumed = true;
        gates.start();
        harness.resume();
        void pump().catch(error => { if (!failure && !closing) ui.notify(errorText(error), 'error'); });
      },
      annotate(markdown) {
        const answers = [plugin.annotate(markdown) ?? [], annotated(markdown)].flat();
        return answers.length ? answersOf(answers) : undefined;
      },
      drain: gates.drain,
      async halt() {
        if (halted || closing) return;
        stopped = true;
        gates.drain();
        // The writes that wait for a step of the run come in when it has ended.
        halted = root.abort(context, { background: true }).then(settle);
        halted.catch(error => { if (!closing) ui.notify(errorText(error), 'error'); });
        // Durable stores commits in their order, so the abort is stored with this one. The next open starts only an input that is held.
        await harness.commit(async tx => { hold((await tx.doc(InboxDoc, root.id)).items, pause, () => true); }, context);
        // koa's own end has a limit, so the extensions of all agents close at once.
        void closes();
      },
      close: reason => closing ??= shut(reason, ABORTS[reason]),
    };

    opened = {
      commit: change => untilClosed(harness.commit(tx => change(tx, root.id), context)),
      append: (type, data) => session.append(type, data),
      queue: (type, data, text) => halted ? Promise.reject(Error(CLOSED)) : untilClosed(textDraft(type, data, text).then(async draft => { await queue(draft); })),
      compact: instructions => untilClosed(session.compact(instructions)), usage: () => session.usage(),
    };

    // provider: of a login, after the open.
    const choose = async (last: boolean, provider?: string): Promise<boolean> => {
      const before = picks, at = model(), works = provider !== undefined && at !== undefined && view.hasConfiguredAuth(at.provider);
      const wanted = await harness.snapshot(WantedDoc, root.id, context), { model: ref, thinkingLevel } = doc.agent();
      if (works && !wanted?.model) return true;
      const choice = await chooseModel({ sdk, models: view, settings, dirs, cliModel: provider !== undefined && picks ? undefined : plan.model, stored: wanted?.model ?? ref, login: provider }), next = choice.model;
      if (!last && !choice.settled) return false;
      if (provider === undefined) for (const notice of choice.notices) ui.notify(notice, 'warning');
      else if (picks !== before || works && !choice.settled) return true;
      if (!next) return true;
      const kept = wanted?.model ? wanted.thinkingLevel : thinkingLevel, asked = choice.thinkingLevel ?? (isThinkingLevel(kept) ? kept : undefined), level = asked ?? choice.defaultLevel;
      giving = (async () => {
        if (choice.wanted) await want(choice.wanted, asked);
        if (ref?.provider !== next.provider || ref.modelId !== next.id || clampThinkingLevel(next, level) !== thinkingLevel) await configure(next, level);
        if (!choice.wanted && wanted?.model) await want(undefined);
        if (last) tellModel(next);
      })();
      await giving;
      return true;
    };
    chosen = await choose(false);
    told = model();
    if (pause.quiet) await endStored();
    await plan.opened?.(session);
    await plugin.start(plan.reason);
    const give = (provider: string) => untilClosed(choose(true, provider)).then(() => {}, error => { if (!closing) ui.notify(errorText(error), 'error'); });
    sessions.add(give);
    detach.push(() => { sessions.delete(give); });
    if (!chosen) chosen = await choose(true);
    const added = await plugin.resources(plan.reason === 'reload' ? 'reload' : 'startup');
    if (added.skillPaths.length || added.promptPaths.length) {
      const shown = files.problems;
      files = await parts.loadContext({ dirs, cwd: facts.cwd, trusted, skillPaths: [...plan.skillPaths, ...added.skillPaths], promptPaths: added.promptPaths });
      showProblems(files.problems.filter(({ path, message }) => !shown.some(old => old.path === path && old.message === message)));
    }
    return session;
  }
}
