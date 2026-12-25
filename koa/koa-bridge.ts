import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { ProviderConfig } from '@earendil-works/pi-coding-agent';
import { CompactionEntry, CompactionTask, defineExtension, GenerationTask, hook, ProviderDoc, ToolTask, type ConversationId, type EntryId, type Extension, type Harness, type HookApi, type JsonObject } from '@earendil-works/pi-durable';
import type { CloseReason, Dialogs, Dirs, RootUi, Session } from './koa-contract.ts';
import type { Sdk } from './koa-sdk.ts';
import { BRIDGE } from './koa-sources.ts';
import { contentText, errorText, mintId } from './text.ts';

// The host of pi-claude-bridge, the one extension for pi that koa runs.
export type StreamSimple = NonNullable<ProviderConfig['streamSimple']>;
type BridgePlan = {
  cwd: string; model(): Session['model']; tools(): Session['tools'];
  ui: RootUi;
};
export type BridgeAgent = {
  readonly extension: Extension;
  start(reason: string, harness: Harness, conversation: ConversationId): Promise<void>;   // before the first request
  shutdown(reason: CloseReason): Promise<void>;         // after Harness.close(): the bridge ends its live streams with an error
};
export type Bridge = { bind(plan: BridgePlan): BridgeAgent };
type Event = { type: string; [key: string]: unknown };
type Handler = (event: Event, ctx: object) => unknown;

// koa has no tree of a session, so it never sends the last two.
const EVENTS = new Set(['session_start', 'session_before_compact', 'session_compact', 'agent_start', 'session_shutdown', 'tool_call', 'session_before_tree', 'session_tree']);
const SHUTDOWN: Record<CloseReason, string> = { stop: 'quit', quit: 'quit', switch: 'resume', reload: 'reload', lost: 'reload' };

// pi-claude-bridge ends its Claude Code child when the signal of a request aborts, and durable aborts that signal at the end of each phase.
export function createRuns() {
  const runs = new Map<string, AbortController>();
  const end = (sessionId: string, reason?: unknown) => {
    const run = runs.get(sessionId);
    runs.delete(sessionId);
    run?.abort(reason);
  };
  return {
    end: (sessionId: string) => end(sessionId),
    wrap: (streamSimple: StreamSimple): StreamSimple => (model, context, options) => {
      const sessionId = options?.sessionId, signal = options?.signal;
      if (!sessionId || options.cacheRetention === 'none') return streamSimple(model, context, options);
      const run = runs.get(sessionId) ?? new AbortController();
      runs.set(sessionId, run);
      const abort = () => { if (runs.get(sessionId) === run) end(sessionId, signal?.reason); };
      if (signal?.aborted) abort();
      signal?.addEventListener('abort', abort, { once: true });
      const settled = () => signal?.removeEventListener('abort', abort);
      const stream = streamSimple(model, context, { ...options, signal: run.signal });
      stream.result().then(settled, settled);
      return stream;
    },
  };
}

// Only pi's loader has the jiti with pi's aliases, and it calls each default export as a factory. Node loads no TypeScript below node_modules.
// jiti caches by path and text. A file that stays keeps its cache, and jiti then does not load babel.
async function importWithPi(sdk: Pick<Sdk, 'pi' | 'loader'>, path: string, { cache }: Dirs): Promise<unknown> {
  const text = `import value from ${JSON.stringify(realpathSync(path))};\nexport default pi => pi.events.emit('value', value);\n`;
  const directory = join(cache, 'import'), file = join(directory, `${createHash('sha256').update(text).digest('hex')}.ts`), bus = sdk.pi.createEventBus();
  if (!existsSync(file)) {
    mkdirSync(directory, { recursive: true });
    const partial = `${file}.${mintId()}`;
    writeFileSync(partial, text);
    renameSync(partial, file);
  }
  let value: unknown;
  bus.on('value', imported => { value = imported; });
  const { errors: [failed] } = await sdk.loader.loadExtensions([file], directory, bus);
  if (failed) throw new Error(failed.error);
  return value;
}

// `missing` hears each name that `target` does not have.
function guarded(target: object, missing: (name: string) => void, otherwise?: unknown): object {
  return new Proxy(target, {
    get(target, key) {
      if (key in target) return Reflect.get(target, key);
      // JavaScript itself reads these two of any value: await and JSON.stringify().
      if (typeof key !== 'string' || key === 'then' || key === 'toJSON') return undefined;
      missing(key);
      return otherwise;
    },
  });
}

const needsLogin = ({ stopReason, errorMessage = '', content }: AssistantMessage): boolean => stopReason === 'error' && /Please run \/login/.test(`${errorMessage} ${contentText(content)}`);

// Calls the factory of the bridge, one time for a host: its module has the state of all agents.
export async function loadBridge(sdk: Pick<Sdk, 'pi' | 'loader' | 'modelRuntime'>, { path, version }: { path: string; version: string }, dirs: Dirs): Promise<Bridge> {
  const name = `${BRIDGE} ${version}`, models = await sdk.modelRuntime(), runs = createRuns(), handlers: { type: string; run: Handler }[] = [];
  const agents = new Map<string, BridgePlan>(), told = new Set<string>(), early: string[] = [];
  let calling: BridgePlan | undefined, asked = false;
  // The bridge keeps the ui of the agent that started last, also when that agent and its tree have closed.
  const say = (plan: BridgePlan | undefined, ...said: Parameters<Dialogs['notify']>): void => { [...plan ? [plan] : [], ...[...agents.values()].reverse()].find(({ ui }) => !ui.ended)?.ui.notify(...said); };
  const unsupported = (what: string): void => {
    if (told.has(what)) return;
    told.add(what);
    const text = `${name} uses ${what}, which koa does not support.`;
    if (agents.size || calling) say(calling, text, 'warning'); else early.push(text);
  };
  const answered = (answer: AssistantMessage, sessionId = ''): void => {
    if (!needsLogin(answer)) { if (answer.stopReason !== 'error') asked = false; return; }
    if (!asked && agents.has(sessionId)) say(agents.get(sessionId), 'Claude Code is not logged in. /login of koa does not do it. Run this in a terminal: claude auth login', 'error');
    asked ||= agents.has(sessionId);
  };
  const pi = guarded({
    on(type: string, run: Handler) { if (EVENTS.has(type)) handlers.push({ type, run }); else unsupported(`the event ${type}`); },
    registerProvider(id: string, config: ProviderConfig) {
      const { streamSimple } = config, inRun = streamSimple && runs.wrap(streamSimple);
      models.registerProvider(id, !inRun ? config : { ...config, streamSimple(model, context, options) {
        const stream = inRun(model, context, options);
        stream.result().then(answer => answered(answer, options?.sessionId), () => {});
        return stream;
      } });
    },
    getAllTools: () => calling?.tools().map(name => ({ name })) ?? [],
  }, name => unsupported(`pi.${name}`), () => {});
  const factory = await importWithPi(sdk, path, dirs);
  if (typeof factory !== 'function') throw Error('its default export is not a function.');
  await Reflect.apply(factory, undefined, [pi]);

  return { bind(plan) {
    let sessionId = '', running = false, compaction: { reason: string; after: EntryId } | undefined;
    const part = (prefix: string, members: object) => guarded(members, name => unsupported(`${prefix}.${name}`));
    const ctx = part('ctx', {
      cwd: plan.cwd, hasUI: true, get model() { return plan.model(); },
      modelRegistry: part('ctx.modelRegistry', { getProvider: (id: string) => models.getProvider(id) }),
      sessionManager: part('ctx.sessionManager', { getSessionId: () => sessionId }),
      ui: part('ctx.ui', { notify: (message: string, type?: 'info' | 'warning' | 'error') => say(plan, message, type, BRIDGE) }),
    });
    const call = (run: Handler, event: Event): unknown => {
      const before = calling;
      calling = plan;
      try { return run(event, ctx); } finally { calling = before; }
    };
    const emit = async (event: Event): Promise<void> => {
      for (const { run } of handlers.filter(({ type }) => type === event.type)) {
        try { await call(run, event); } catch (error) { say(plan, `${name}: ${event.type}: ${errorText(error)}`, 'warning'); }
      }
    };
    // The bridge must hear of a compaction before the next request, and the events of the session can come later than that.
    const tellCompaction = async (api: HookApi, context: Context): Promise<void> => {
      if (!compaction) return;
      const { reason, after } = compaction;
      let cursor: Awaited<ReturnType<typeof api.entries>>['next'], last = after, found = false;
      do {
        const page: Awaited<ReturnType<typeof api.entries>> = await api.entries({ order: 'ascending', minEntryId: after }, 100, cursor, context);
        for (const { id, kind } of page.items) { last = id; found ||= id > after && kind === CompactionEntry.kind; }
        cursor = page.next;
      } while (cursor);
      compaction = found ? undefined : { reason, after: last };
      if (found) await emit({ type: 'session_compact', reason, willRetry: reason === 'overflow' });
    };
    const extension = defineExtension({ name: BRIDGE, hooks: [
      hook(GenerationTask, {
        async beforeRequest(_request, api, context) {
          await tellCompaction(api, context);
          if (!running) { running = true; await emit({ type: 'agent_start' }); }
          return undefined;
        },
        onRunEnd() { running = false; runs.end(sessionId); },
      }),
      hook(CompactionTask, { async beforeCompact({ reason, firstKept }, api, context) {
        // The one before has no request after it, and the entries after `after` would not show it.
        await tellCompaction(api, context);
        const { items: [newest] } = await api.entries({}, 1, undefined, context);
        await emit({ type: 'session_before_compact', reason, willRetry: reason === 'overflow', signal: context.abortSignal });
        compaction = { reason, after: newest?.id ?? firstKept };
        return undefined;
      } }),
      // The stored call keeps the arguments of the model.
      hook(ToolTask, { async beforeTool({ id, name, arguments: given }) {
        const input: JsonObject = JSON.parse(JSON.stringify(given));
        await emit({ type: 'tool_call', toolCallId: id, toolName: name, input });
        return { arguments: input };
      } }),
    ] });
    return {
      extension,
      async start(reason, harness, conversation) {
        sessionId = await harness.commit(async tx => (await tx.doc(ProviderDoc, conversation)).sessionId, BACKGROUND_CONTEXT);
        agents.set(sessionId, plan);
        for (const text of early.splice(0)) say(plan, text, 'warning');
        await emit({ type: 'session_start', reason });
      },
      async shutdown(reason) {
        if (agents.get(sessionId) !== plan) return;
        await emit({ type: 'session_shutdown', reason: SHUTDOWN[reason] });
        agents.delete(sessionId);
        runs.end(sessionId);
      },
    };
  } };
}
