import { join } from 'node:path';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { calculateContextTokens, estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';
import { clampThinkingLevel, getSupportedThinkingLevels, type Message, type Model, type Api, type ImageContent, type ModelThinkingLevel } from '@earendil-works/pi-ai';
import type { SettingsManager } from '@earendil-works/pi-coding-agent';
import { AgentDoc, AssistantEntry, ConversationBusy, createRegistry, defineExtension, GenerationTask, Harness, hook, InboxDoc, LiveDoc, type Conversation, type ConversationView, type Cursor, type EntryDraft, type EntryRecord, type Extension, type HookApi, type InboxItem, type LiveState, type Report, type TaskGraph, type TaskId, type ToolHookCall, ToolTask } from '@earendil-works/pi-durable';
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node';
import type { CloseReason, Drain, Input, LoadContext, Memory, OpenSession, Session, SessionEvent, Store, Usage } from './koa-contract.ts';
import { liveEvents } from './koa-live.ts';
import type { Sdk } from './koa-sdk.ts';
import { bashDraft, customDraft, inputEntry, messageDraft, sessionEntry } from './koa-store.ts';
import { agentTools, codemodeInstaller, promptExtension } from './koa-tools.ts';
import { contentText, errorText, isRecord, isString } from './text.ts';

type ModelResolver = typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js');
type ImageProcess = typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/utils/image-process.js');
// These come from koa-sdk.ts and koa-context.ts when those are merged.
export type SessionParts = {
  sdk: Pick<Sdk, 'pi'> & Pick<ModelResolver, 'findInitialModel'> & Pick<ImageProcess, 'processImage'> & { settings(options: { agentDir: string; cwd: string; trusted: boolean }): SettingsManager };
  loadContext: LoadContext;
  idleCompactionDue(plan: { now: number; lastAssistant: number | undefined; tokens: number | null; settings: SettingsManager; store: Pick<Store, 'ledger' | 'since'> }): Promise<boolean>;
};
export const ownSettingsPath = (agentDir: string): string => join(agentDir, 'koa-durable', 'settings.json');

const ABORTS: Record<CloseReason, boolean> = { stop: true, switch: true, quit: true, reload: false, lost: false };

const context = BACKGROUND_CONTEXT;
let images: ReturnType<typeof createNodePhotonImages> | undefined;
const THINKING: readonly ModelThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const isThinking = (level: string | undefined): level is ModelThinkingLevel => THINKING.some(known => known === level);
// An entry of append() has no input id.
const isInput = ({ kind, data }: Pick<EntryRecord, 'kind' | 'data'>): boolean => (kind === 'koa.user' || kind === 'koa.custom') && isRecord(data) && isString(data.id);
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
// An abort in a tool, or before the first stored text, leaves no mark in the entries.
function unmarkedAbort(view: ConversationView): boolean {
  for (const entry of view.entries.toReversed()) {
    if (entry.kind === 'koa.aborted') return false;
    const message = entry.model?.[0];
    if (message?.role === 'assistant') return message.stopReason !== 'aborted';
    if (message?.role === 'toolResult' || isInput(entry)) return true;
  }
  return false;
}
const newest = (view: ConversationView): number => view.entries.at(-1)?.id ?? 0;

export function inputOf(item: InboxItem): Input | undefined {
  if (item.mode === 'write' || !isRecord(item.entry?.data)) return undefined;
  const { id, topic, sendId, text, attachments, customType, display, details } = item.entry.data, content = contentText(item.content, '');
  if (!isString(id)) return undefined;
  const base = { id, mode: item.mode, ...(isString(topic) ? { topic } : {}), ...(isString(sendId) ? { sendId } : {}) };
  if (isString(customType)) return { ...base, type: 'custom', customType, content, display: display === true, ...(details === undefined ? {} : { details: json(details) }) };
  return { ...base, type: 'user', ...(isString(text) ? { text, modelText: content } : { text: content }), images: isString(item.content) ? [] : item.content.flatMap(block => block.type === 'image' ? [{ type: 'image', data: block.data, mimeType: block.mimeType }] : []), ...(attachments === undefined ? {} : { attachments: json(attachments) }) };
}

// Holds the agent before its next model request or tool while a drain is open.
function createGates() {
  const drains = new Set<() => void>(), held = new Map<number, number | undefined>(), tools = new Map<number, { name: string; safe: boolean }>(), signals = new Map<number, AbortSignal>();
  let opened = Promise.withResolvers<void>(), graph: TaskGraph = { tasks: {} }, ended = false;
  const holds = () => {
    const safe = new Set(held.keys());
    for (const parent of held.values()) for (let id = parent; id !== undefined; id = graph.tasks[id]?.owner) safe.add(id);
    // The next process runs a safe tool again. One without a call here is such a second run: durable does not ask for it.
    const replays = ({ id, kind, state }: TaskGraph['tasks'][string]) => tools.get(id)?.safe ?? (kind === ToolTask.definition.name && 'phase' in state && state.phase === 'execute');
    return Object.values(graph.tasks).filter(node => node.state.status === 'running' && !safe.has(node.id) && !replays(node)).map(({ id, kind }) => tools.get(id)?.name ?? kind);
  };
  const check = () => { if (drains.size && (ended || !holds().length)) for (const safe of drains) safe(); };
  const pass = async (id: number, parent: number | undefined, signal: AbortSignal | undefined) => {
    if (!drains.size) return;
    held.set(id, parent);
    const cut = Promise.withResolvers<void>(), end = () => cut.resolve();
    if (signal?.aborted) end(); else signal?.addEventListener('abort', end, { once: true });
    check();
    while (drains.size && !signal?.aborted) await Promise.race([opened.promise, cut.promise]);
    signal?.removeEventListener('abort', end);
    held.delete(id);
    signal?.throwIfAborted();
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
      } }),
    ] }),
    // A second run of a safe tool passes no hook.
    watch: (extension: Extension): Extension => !extension.tools ? extension : { ...extension, tools: extension.tools.map(tool => ({
      ...tool, execute(args, api, context) {
        tools.set(api.taskId, { name: tool.name, safe: tool.replay === 'safe' });
        if (context.abortSignal) signals.set(api.taskId, context.abortSignal);
        return tool.execute(args, api, context);
      },
    })) },
    show(next: TaskGraph) {
      graph = next;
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
    close(aborts: boolean) { ended = true; if (!aborts) for (const signal of signals.values()) closed.add(signal); check(); },
  };
}

export async function openSession(plan: Parameters<OpenSession>[0], parts: SessionParts): Promise<Session> {
  const { store, models, plugins, ui, agentDir, trusted } = plan, { sdk } = parts, facts = store.facts();
  const settings = sdk.settings({ agentDir, cwd: facts.cwd, trusted }), gates = createGates();
  const listeners = new Set<(event: SessionEvent) => void>();
  const live = liveEvents(sessionEntry);
  let closing: Promise<void> | undefined, placeAll = false, idle = false, ready = false, stopped = false, withheld = false, recovering: TaskId | undefined, resumed = false, ending = false, idleCompaction: TaskId | undefined;
  const arriving = new Set<{ id: string }>();

  let session: Session;
  const bound = plugins.bind({ id: facts.id, cwd: facts.cwd, ...(facts.parent ? { parent: facts.parent } : {}), ui, session: () => session });
  const registry = createRegistry(), installed = [bound, ...plan.installed ?? []], detach: (() => void)[] = [];
  let memory: Awaited<ReturnType<Memory>> | undefined, open: { harness: Harness; root?: Conversation; settle?(): Promise<void> } | undefined, failure: { error: unknown } | undefined;
  const shut = async (reason: CloseReason, aborts: boolean) => {
    const failures: unknown[] = [];
    gates.close(aborts);
    for (const step of [
      async () => { if (aborts && !failure && open?.root) { await open.root.abort(context, { background: true }); await open.settle?.(); } },
      async () => { await memory?.shutdown(); },
      async () => { await (open ? open.harness : store.storage).close(context); },
      () => bound.shutdown(reason),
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
    const files = await parts.loadContext({ agentDir, cwd: facts.cwd, trusted, skillPaths: plan.skillPaths });
    for (const { path, message } of files.problems) ui.notify(`${path}: ${message}`, 'warning');
    memory = await plugins.memory?.({
      durable: await import('@earendil-works/pi-durable'), models, sessionId: facts.id, cwd: facts.cwd, model: () => session.model, notify: (message, level) => ui.notify(message, level),
      ledger: () => store.ledger(), since: entry => store.since(entry), entries: ids => store.entries(ids),
      append: (...args) => session.append(...args), compact: (...args) => session.compact(...args), working: () => session.working,
      async usage() { return { tokens: (await measure()).tokens, window: session.model?.contextWindow ?? 0 }; },
    });
    const { install, offer } = await codemodeInstaller({ registry, settings, sandbox: plan.sandbox });
    const prompt = await promptExtension({ settings, agentDir, cwd: facts.cwd, prompt: plan.prompt, context: files, models });
    const tools = agentTools({ cwd: facts.cwd, settings, images: await (images ??= createNodePhotonImages()), routed: plan.routed });
    for (const extension of [cutAnswers(message => ui.notify(message, 'warning')), gates.extension, prompt, ...tools, ...plan.extensions, ...installed.flatMap(source => source.extensions), ...memory?.extensions ?? []]) install(gates.watch(extension));
    const offerScripts = () => offer(installed.some(({ codemode }) => codemode));
    offerScripts();
    detach.push(...installed.map(source => source.onExtension(extension => { install(gates.watch(extension)); offerScripts(); })));

    const emit = (events: readonly SessionEvent[]) => {
      for (const event of events) for (const listener of [...listeners]) {
        try { listener(event); } catch (error) { ui.notify(errorText(error), 'error'); }
      }
    };
    const harness = await Harness.open(store.storage, {
      models, registry, env: () => plan.env,
      settings: () => {
        const { modelOverrides } = settings.getSettings().compaction ?? {}, provider = settings.getProviderRetrySettings(), quiet = settings.getHttpIdleTimeoutMs(), retry = settings.getRetrySettings();
        return {
          retry: recovering === undefined ? retry : { ...retry, enabled: true, maxRetries: Math.max(retry.maxRetries + 1, RECOVERIES), baseDelayMs: 0 }, afterFailedRun: 'continue',
          compaction: idle
            ? { enabled: true, reserveTokens: Number.MAX_SAFE_INTEGER, keepRecentTokens: settings.getCompactionKeepRecentTokens(session.model), backgroundTokens: 0 }
            : { ...settings.getCompactionSettings(), backgroundTokens: 0, ...(modelOverrides ? { modelOverrides } : {}) },
          steeringMode: placeAll ? 'all' : settings.getSteeringMode(), followUpMode: placeAll ? 'all' : settings.getFollowUpMode(),
          stream: {
            transport: settings.getTransport(), timeoutMs: provider.timeoutMs ?? (quiet || 2147483647), websocketConnectTimeoutMs: settings.getWebSocketConnectTimeoutMs(),
            thinkingBudgets: settings.getThinkingBudgets(), maxRetries: provider.maxRetries, maxRetryDelayMs: provider.maxRetryDelayMs,
          },
        };
      },
      onReport(report: Report) {
        const message = errorText(report.error);
        if (report.kind === 'storage_failed') fail(report.error);
        else ui.notify('extension' in report && report.extension ? `${report.extension}: ${message}` : message, 'error');
      },
    }, context);

    open = { harness };
    const self = await store.conversation();
    const stored = self === undefined ? undefined : (await store.storage.scanConversations({}, 1000, undefined, context)).items.find(({ id }) => id === self);
    const root = self === undefined ? await harness.root(context) : stored && await harness.conversation(stored.id, context);
    if (!root) throw Error(`The session has no conversation ${self}`);
    open.root = root;

    type Held = { newest: number; view: ConversationView };
    const held: Held[] = [];
    let indexed = 0, received = 0, shown = 0, begun = false, current: ConversationView;
    const deliver = (events: readonly SessionEvent[]) => {
      for (const event of events) if (event.type === 'agent_start' && withheld) withheld = false;
      else if (event.type === 'agent_settled' && goesOn()) { withheld = true; void pump().catch(error => { if (!closing) ui.notify(errorText(error), 'error'); }); }
      else {
        if (event.type === 'agent_settled') ending = false;
        emit(event.type === 'entry' && event.entry.type === 'session_info' ? [event, { type: 'session_info_changed', name: event.entry.name }] : [event]);
      }
    };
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
        for (const input of arriving) if (doc.inbox().some(item => inputOf(item)?.id === input.id) || current.entries.some(entry => isInput(entry) && isRecord(entry.data) && entry.data.id === input.id)) arriving.delete(input);
        if (idle) idleCompaction = doc.live().compactions?.[0]?.taskId ?? idleCompaction;
        if (doc.live().compactions?.length || !doc.live().run && before.docs[LiveDoc.definition.kind] !== current.docs[LiveDoc.definition.kind]) idle = false;
        // The view that ends a run also has its last events.
        ending = ran && !doc.live().run;
        if (begun) deliver(live.advance(current));
        ending = false;
        if (thinking() !== level) emit([{ type: 'thinking_level_changed', level: thinking() }]);
        if (before.docs[InboxDoc.definition.kind] !== current.docs[InboxDoc.definition.kind]) emit([{ type: 'queue', inputs: queued() }]);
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
    const recovered = ({ docs }: ConversationView) => {
      const state: LiveState = docs[LiveDoc.definition.kind] ?? {};
      if (state.generation?.retry || state.run?.taskId !== recovering) recovering = undefined;
    };
    const observation = await harness.observeConversation(root.id, {
      advance(call) { if (call.kind === 'value') { recovered(call.value); held.push({ newest: newest(call.value), view: call.value }); received++; queueMicrotask(flush); } },
      end() { queueMicrotask(release); },
    }, context);
    current = observation.value;
    ready = true;
    const graph = await harness.observeTaskGraph({ advance(call) { if (call.kind === 'value') gates.show(call.value); }, end() {} }, context);
    gates.show(graph.value);
    detach.push(unfollow, () => observation.detach(), () => graph.detach(), () => { release(); begun = false; listeners.clear(); });
    indexed = Math.max(indexed, newest(current));

    const doc = {
      live: (): LiveState => current.docs[LiveDoc.definition.kind] ?? {},
      agent: () => { const value: { model?: { provider: string; modelId: string }; thinkingLevel?: string } = current.docs[AgentDoc.definition.kind] ?? {}; return value; },
      inbox: () => { const value: { items?: InboxItem[] } = current.docs[InboxDoc.definition.kind] ?? {}; return value.items ?? []; },
    };
    // Only these phases charge the attempt, and a close leaves no restart count.
    const cutRun = (await harness.inspect(context)).tasks.find(({ record }) => record.id === doc.live().run?.taskId)?.record;
    if (cutRun?.restarts && 'checkpoint' in cutRun.state && isRecord(cutRun.state.checkpoint) && ['request', 'poll'].includes(String(cutRun.state.checkpoint.phase))) recovering = cutRun.id;
    const queued = (): Input[] => doc.inbox().flatMap(item => inputOf(item) ?? []);
    const model = () => { const ref = doc.agent().model; return ref && models.getModel(ref.provider, ref.modelId); };
    const thinking = (): ModelThinkingLevel => { const level = doc.agent().thinkingLevel; return isThinking(level) ? level : 'off'; };
    const configure = async (next: Model<Api>, level: ModelThinkingLevel) => {
      await root.configure({ model: { provider: next.provider, modelId: next.id }, thinkingLevel: clampThinkingLevel(next, level) }, context);
      await settled();
    };

    // The request fits without the compaction of an idle session.
    const uncompacted = () => !stopped && !closing && !doc.live().run && !!doc.live().runFailure && idleCompaction !== undefined && doc.live().compactionFailure?.taskId === idleCompaction;
    const goesOn = () => {
      if (uncompacted()) ui.notify(`The session was not compacted: ${doc.live().compactionFailure?.error}`, 'warning');
      return uncompacted();
    };
    // Marks an abort and places what append() left in the queue: durable does this only at the next run.
    const settle = async () => {
      for (let again = true; again;) {
        await settled();
        const marks = doc.live().runFailure?.reason === 'aborted' && unmarkedAbort(current);
        if (doc.live().run || !marks && !doc.inbox().some(item => item.mode === 'write')) return;
        again = await harness.commit(async tx => {
          if (await tx.latestEntryId(root.id) !== current.entries.at(-1)?.id) return true;
          const { items } = await tx.doc(InboxDoc, root.id);
          let head = (await tx.latestHeadMarker(root.id))?.head ?? 0;
          if ((await tx.doc(LiveDoc, root.id)).run) return false;
          if (marks) await tx.appendEntry(root.id, { kind: 'koa.aborted', data: { at: Date.now() } });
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
    // An idle agent goes on with its queue, or without a compaction that failed, in one run.
    const pump = async () => {
      await settle();
      await harness.commit(async tx => {
        const { items } = await tx.doc(InboxDoc, root.id);
        if (closing || !uncompacted() && !items.some(item => item.mode !== 'write')) return;
        placeAll = true;
        try { await root.admit(tx, { type: 'continue' }); }
        catch (error) { if (!(error instanceof ConversationBusy)) throw error; return; }
        finally { placeAll = false; }
        idleCompaction = undefined;
      }, context);
      await settled();
      if (withheld && !doc.live().run) { withheld = false; emit([{ type: 'agent_settled', aborted: stopped }]); }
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
    const write = async (draft: EntryDraft, requestId?: string) => {
      const [added] = requestId !== undefined || draft.model && (resumed || doc.live().run) ? [] : await add([draft]);
      if (added !== undefined) return added;
      const { entry, status } = await (await root.submit({ type: 'write', entry: draft, ...(requestId === undefined ? {} : { requestId }) }, context)).wait(context);
      if (entry === undefined) throw Error(`The entry ${draft.kind} is ${status}`);
      await settled();
      return entry;
    };
    const measure = async () => {
      const { head, entries, contributions, messages } = await root.context(context);
      const answered = (message: Message) => message.role === 'assistant' && message.stopReason !== 'aborted' && message.stopReason !== 'error' && calculateContextTokens(message.usage) > 0;
      const last = entries.flatMap((entry, at) => entry.id > (head?.id ?? 0) && AssistantEntry.is(entry) ? contributions[at] ?? [] : []).findLast(answered);
      const rest = messages.slice(last ? messages.lastIndexOf(last) + 1 : 0).reduce((sum, message) => sum + estimateMessageTokens(message), 0);
      return { tokens: last?.role === 'assistant' ? calculateContextTokens(last.usage) + rest : head ? null : rest, lastAssistant: messages.findLast(({ role }) => role === 'assistant')?.timestamp };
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
    const modelContent = async (input: Extract<Input, { type: 'user' }>) => {
      const sent = { text: input.modelText ?? input.text, images: input.images };
      const result = input.literal ? undefined : await bound.input({ ...sent, source: 'interactive', ...(doc.live().run ? { streamingBehavior: input.mode === 'steer' ? 'steer' as const : 'followUp' as const } : {}) });
      if (result?.action === 'handled') return undefined;
      const typed = result?.action === 'transform' ? result.text : sent.text, given = result?.action === 'transform' ? result.images ?? sent.images : sent.images, hints: string[] = [], images: ImageContent[] = [], resizeOptions = model()?.inputLimits?.images?.resize;
      for (const image of given) {
        const done = await sdk.processImage(Buffer.from(image.data, 'base64'), image.mimeType, { autoResizeImages: settings.getImageAutoResize(), ...(resizeOptions ? { resizeOptions } : {}) });
        if (done.ok) images.push({ type: 'image', data: done.data, mimeType: done.mimeType });
        hints.push(...done.ok ? done.hints : [done.message]);
      }
      return { text: [input.literal ? typed : expanded(typed), ...(hints.length ? [hints.join('\n')] : [])].join('\n\n'), images };
    };
    const admit = async (input: Input) => {
      const at = Date.now(), { id, mode } = input;
      if (await harness.commit(async tx => await tx.submissionByRequest(root.id, id) !== undefined, context)) return 'duplicate' as const;
      const sent = input.type === 'user' ? await modelContent(input) : { text: input.content, images: [] };
      if (!sent) return 'handled' as const;
      const { text, images } = sent;
      const entry = inputEntry(input, text, at), content = input.type === 'user' ? [{ type: 'text' as const, text }, ...images] : text;
      if (!doc.live().run) idle = await parts.idleCompactionDue({ now: at, ...await measure(), settings, store });
      stopped = false;
      await root.submit({ type: 'input', requestId: id, content, entry, whenBusy: mode === 'steer' ? 'steer' : 'followUp', onAbort: 'keep' }, context);
      await settled();
      return 'accepted' as const;
    };
    let admitting: Promise<unknown> = Promise.resolve();

    session = {
      store, harness, models, commands: [...bound.commands, ...memory?.commands ?? []], prompts: files.templates, skills: files.skills,
      // From the call of submit(), over the time that its entry is held for the index, to agent_settled.
      get working() { return arriving.size > 0 || ending || withheld || doc.live().run !== undefined || doc.inbox().some(item => item.mode !== 'write'); },
      get queued() { return queued(); },
      get model() { return model(); },
      get thinking() { return thinking(); },
      get levels() { const at = model(); return at ? getSupportedThinkingLevels(at) : [...THINKING]; },
      submit(input) {
        const arrival = { id: input.id };
        arriving.add(arrival);
        const done = admitting.then(() => admit(input)).finally(() => { arriving.delete(arrival); });
        admitting = done.catch(() => {});
        return done;
      },
      commit(edits) { const at = Date.now(); return add(edits.map(({ type, data }) => customDraft(type, data, at))); },
      append: (customType, data, content, display = true) => write(content === undefined ? customDraft(customType, data, Date.now()) : messageDraft({ customType, content, display, ...(data === null ? {} : { details: data }) }, Date.now())),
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
          return found;
        }, context);
        await settled();
        return found;
      },
      subscribe(listener) {
        listeners.add(listener);
        queueMicrotask(begin);
        return () => { listeners.delete(listener); };
      },
      async setModel(next) {
        if (!await models.checkAuth(next.provider)) throw Error(`No API key for ${next.provider}/${next.id}`);
        const previous = model();
        await configure(next, settings.getModelThinkingLevel(next.provider, next.id) ?? settings.getDefaultThinkingLevel() ?? thinking());
        if (previous?.provider !== next.provider || previous.id !== next.id) emit([{ type: 'model_changed', model: next, previous }]);
        settings.setDefaultModelAndProvider(next.provider, next.id);
        await settings.flush();
      },
      async setThinking(level) {
        const at = model();
        if (!at || !isThinking(level)) return;
        await configure(at, level);
        settings.setDefaultThinkingLevel(level);
        await settings.flush();
      },
      async setName(name) { await write(customDraft('koa.session', { name }, Date.now())); },
      async abort() {
        stopped = true;
        await root.abort(context);
        await pump();
      },
      async compact(instructions) {
        const { run } = doc.live();
        if (run) { stopped = true; await harness.abortTask(run.taskId, context); await root.waitForIdle(context); await settle(); }
        try {
          const { outcome } = (await harness.waitForTask(await root.compact(instructions, context), context)).state;
          if (outcome.status === 'aborted') throw Error('Compaction cancelled');
          if (outcome.status === 'orphaned') throw Error(outcome.reason);
          if (outcome.status !== 'completed') throw Error(outcome.error?.message ?? 'Compaction failed');
          if (outcome.result.submissionId === undefined) throw Error('Nothing to compact');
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
        harness.resume();
        void pump().catch(error => { if (!failure && !closing) ui.notify(errorText(error), 'error'); });
      },
      drain: gates.drain,
      close: reason => closing ??= shut(reason, ABORTS[reason]),
    };

    const chosen = plan.model ? sdk.pi.resolveCliModel({ cliModel: plan.model, modelRuntime: models }) : undefined, named = chosen?.model;
    const ref = doc.agent().model, [provider, modelId] = [settings.getDefaultProvider(), settings.getDefaultModel()];
    const asked = named ? { provider: named.provider, modelId: named.id } : ref;
    const found = await sdk.findInitialModel({
      scopedModels: [], isContinuing: asked !== undefined, ...(asked ? { sessionModel: asked } : {}), ...(provider && modelId ? { defaultProvider: provider, defaultModelId: modelId } : {}),
      defaultThinkingLevel: settings.getDefaultThinkingLevel(), modelThinkingLevels: settings.getAllModelThinkingLevels(), modelRuntime: models,
    });
    const next = found.model, using = next ? `koa uses ${next.provider}/${next.id}.` : 'There is no other model.';
    const wanted = plan.model && !named ? { provider: plan.model.includes('/') ? plan.model.split('/')[0] : undefined, name: plan.model }
      : asked ? { provider: asked.provider, name: `${asked.provider}/${asked.modelId}` } : provider && modelId ? { provider, name: `${provider}/${modelId}` } : undefined;
    if (wanted && (plan.model && !named || !next || wanted.name !== `${next.provider}/${next.id}`)) {
      const reason = wanted.provider && !models.getProvider(wanted.provider) ? `its provider ${wanted.provider} is not registered. Check the packages in ${ownSettingsPath(agentDir)}`
        : models.getModel(wanted.provider ?? '', wanted.name.slice((wanted.provider?.length ?? -1) + 1)) ? 'its provider has no credentials' : 'the model is unknown';
      ui.notify(`The model ${wanted.name} is not available: ${reason}. ${using}`, 'warning');
    } else if (!next) ui.notify('No model is available. Log in to a provider first.', 'warning');
    if (next) {
      const level = chosen?.thinkingLevel ?? (ref && !named ? thinking() : found.thinkingLevel);
      if (ref?.provider !== next.provider || ref.modelId !== next.id || clampThinkingLevel(next, level) !== thinking()) await configure(next, level);
    }
    await bound.start(plan.reason);
    return session;
  }
}
