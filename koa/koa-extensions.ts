import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import timers from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { getCurrentSystemMessage, type ImageContent, type Message } from '@earendil-works/pi-ai';
import type { AgentBeforeSettleEventResult, BeforeAgentStartEventResult, BuildSystemPromptOptions, CacheWarmingDecisionEventResult, ContextUsage, ExtensionCommandContext, ExtensionContext, ExtensionEvent, ExtensionFactory, ExtensionRuntime, ExtensionToolContext, ExtensionUIContext, InputEventResult, RegisteredCommand, ResourcesDiscoverResult, SessionBeforeCompactResult, SessionEntry, SessionBoundaryDraft, ToolCallEventResult, ToolResultEventResult, ToolDefinition, ToolExposure, UserBashEventResult } from '@earendil-works/pi-coding-agent';
import { CompactionEntry, CompactionTask, defineExtension, ConversationBusy, GenerationTask, hook, InboxDoc, LiveDoc, ProviderDoc, recordUsage, section, ToolTask, type CompactionReason, type ConversationId, type EntryId, type EntryRecord, type Extension, type HookApi, type JsonObject, type RunEndApi, type TaskId, type ToolExecutionApi, type ToolExecutionResult, type ToolHookCall, type ToolRegistration } from '@earendil-works/pi-durable';
import { createRuns } from './koa-bridge.ts';
import type { Bound, CloseReason, Command, Dialogs, HostActions, LoadPlugins, Memory, PluginMessage, Plugins, Problem, Session, SessionEvent } from './koa-contract.ts';
import { agentRequests, registerRouter, routerKey } from './koa-requests.ts';
import { loadSdk, programName, type Sdk } from './koa-sdk.ts';
import { isKoaType, sessionEntry } from './koa-store.ts';
import { contentText, errorText, isRecord, mintId } from './text.ts';

export type PromptedTool = ToolRegistration & { promptSnippet?: string; promptGuidelines?: string[]; defaultActive?: false };   // defaultActive: closed until setActiveTools() names it

type PiExtension = Awaited<ReturnType<Sdk['loader']['loadExtensionFromFactory']>>;
type PiCompactionEntry = Extract<SessionEntry, { type: 'compaction' }>;
type EventName = ExtensionEvent['type'];
type Decision = { block?: string; terminate?: true; arguments?: JsonObject };
type Outcome = Awaited<ReturnType<ExtensionToolContext['executeTool']>>;
// One module of an extension. `template` is the first call of its factory: it gives the tools, the commands and the providers before an agent exists.
type Source = {
  readonly name: string; readonly path: string; readonly factory: ExtensionFactory; readonly template: PiExtension; readonly runtime: ExtensionRuntime;
  readonly problems: readonly Problem[]; readonly providers: Set<string>;
  readonly virtual: Set<string>;   // virtual models, by routerKey()
};
// pi does not export this type.
type ReplacedSessionContext = Parameters<NonNullable<NonNullable<Parameters<ExtensionCommandContext['newSession']>[0]>['withSession']>>[0];
type Opened = Parameters<HostActions['newSession']>[0];
type Content = PluginMessage['content'];
type StartServers = Parameters<Plugins['mcpServers']['onCall']>[0];
type BindPlan = Parameters<Plugins['bind']>[0];
type CommandActions = Partial<Omit<ReplacedSessionContext, keyof ExtensionContext>>;
type Plugin = { readonly source: Source; readonly extension: PiExtension };

const EVENTS: Record<EventName, 'sent' | 'silent' | 'unsupported'> = {
  session_start: 'sent', before_agent_start: 'sent', session_before_compact: 'sent', session_compact: 'sent', session_compact_failed: 'sent', session_info_changed: 'sent', session_shutdown: 'sent',
  agent_start: 'sent', agent_end: 'sent', agent_settled: 'sent', turn_start: 'sent', turn_end: 'sent', message_start: 'sent', message_update: 'sent', message_end: 'sent',
  tool_call: 'sent', tool_result: 'sent', tool_execution_start: 'sent', tool_execution_update: 'sent', tool_execution_end: 'sent',
  context: 'sent', context_with_system: 'sent', before_provider_request: 'sent', thinking_level_select: 'sent',
  input: 'sent', user_bash: 'sent', model_select: 'sent', cache_warming_decision: 'sent',
  before_provider_headers: 'sent', after_provider_response: 'sent', provider_stream_event: 'sent', ui_prompt_start: 'sent', ui_prompt_end: 'sent', mcp_servers_change: 'sent', agent_before_settle: 'sent',
  resources_discover: 'sent', session_before_switch: 'sent', session_before_fork: 'sent',
  session_tree: 'silent', session_before_tree: 'silent', project_trust: 'silent',
};

const support = new Map<string, string>(Object.entries(EVENTS));
const refusedEvents = (name: string, { handlers }: PiExtension) => [...handlers.keys()].filter(event => (support.get(event) ?? 'unsupported') === 'unsupported').map(event => `${name} uses the event ${event}, which koa does not support.`);

const EXPOSURE: Record<Exclude<ToolExposure, 'hidden'>, Pick<ToolRegistration, 'callers' | 'deferred'>> = {
  direct: {}, 'model-only': { callers: ['model'] }, codemode: { callers: ['tools'] }, deferred: { deferred: true },
};

const json = (value: unknown): JsonValue | undefined => {
  const text = JSON.stringify(value);
  return text === undefined ? undefined : JSON.parse(text);
};

type ThinkingLevel = ReturnType<ExtensionRuntime['getThinkingLevel']>;
const THINKING: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const HISTORY = 200;
const SHUTDOWN_MS = 5000, SCOPE_MS = 15_000;
const SHUTDOWN: Record<Exclude<CloseReason, 'switch'>, 'quit' | 'reload'> = { stop: 'quit', quit: 'quit', reload: 'reload', lost: 'reload' };
const OWN = new Set(['pi-idle-compact', 'pi-minimalist']);
// Store.custom() gives back the entries of these types.
const ROUTER = 'virtual-model-state', USAGE = 'usage', LABEL = 'label';
const QUESTIONS = '@andreypopp/pi-infer-questions';

const runs = createRuns();
const sources = new Map<string, Promise<Source | Problem>>();
const imports = new Map<string, Promise<unknown>>();
const streaming = new Set<string>();
// The context that withSession() of a plugin gets, by the agent that opened.
const replaced = new WeakMap<Bound, (path: string) => ReplacedSessionContext>();
// durable gives afterTool also the calls that did not run.
const REFUSED = new Set(['blocked', 'tool_unavailable', 'invalid_arguments']);
const GUARDED = 'koa.tool_call';

const jsonObject = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value));

function manifest(directory: string): Record<string, unknown> | undefined {
  const file = join(directory, 'package.json');
  const parsed: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  return isRecord(parsed) ? parsed : undefined;
}

function packageOf(path: string): { name: string; version: string } | undefined {
  for (let directory = dirname(path); directory !== dirname(directory); directory = dirname(directory)) {
    const found = manifest(directory);
    if (found) return found.pi && typeof found.name === 'string' ? { name: found.name, version: String(found.version) } : undefined;
  }
}

function nameOf(path: string): string {
  const name = basename(path, extname(path));
  return packageOf(path)?.name ?? (name === 'index' ? basename(dirname(path)) : name);
}

const isFunction = <T extends (...args: never[]) => unknown>(value: unknown): value is T => typeof value === 'function';
// What an extension of the user gives has the types of pi's documentation.
const isObject = <T extends object>(value: unknown): value is T => typeof value === 'object' && value !== null;
const isConversation = (id: number): id is ConversationId => Number.isSafeInteger(id);

// `missing` hears each name that `target` does not have. The extension gets undefined for it.
function guarded<T extends object>(target: object, missing: (name: string) => void): T {
  const proxy: unknown = new Proxy(target, {
    get(target, key) {
      if (key in target) return Reflect.get(target, key);
      // JavaScript itself reads these two of any value: await and JSON.stringify().
      if (typeof key === 'string' && key !== 'then' && key !== 'toJSON') missing(key);
      return undefined;
    },
  });
  if (!isObject<T>(proxy)) throw new TypeError('A proxy is an object.');
  return proxy;
}

// Only pi's loader has the jiti with pi's aliases, and it calls each default export as a factory.
// jiti caches by path and text. A file that stays keeps its cache, and jiti then does not load babel.
async function importWithPi(sdk: Sdk, path: string, agentDir: string): Promise<unknown> {
  const text = `import value from ${JSON.stringify(realpathSync(path))};\nexport default pi => pi.events.emit('value', value);\n`;
  const directory = join(agentDir, programName, 'import'), file = join(directory, `${createHash('sha256').update(text).digest('hex')}.ts`), bus = sdk.pi.createEventBus();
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

function importDefault(sdk: Sdk, path: string, agentDir: string): Promise<unknown> {
  const pending = imports.get(path) ?? importWithPi(sdk, path, agentDir);
  imports.set(path, pending);
  return pending;
}

async function providerActions(sdk: Sdk, providers: Set<string>): Promise<Pick<ExtensionRuntime, 'registerProvider' | 'registerNativeProvider' | 'unregisterProvider'>> {
  const models = await sdk.modelRuntime();
  return {
    registerProvider(id, config) {
      models.registerProvider(id, config.streamSimple ? { ...config, streamSimple: runs.wrap(config.streamSimple) } : config);
      providers.add(id);
      if (config.streamSimple) streaming.add(id);
    },
    registerNativeProvider(provider) {
      models.registerNativeProvider(provider);
      providers.add(provider.id);
    },
    unregisterProvider(id) {
      models.unregisterProvider(id);
      providers.delete(id);
    },
  };
}

async function loadSource(sdk: Sdk, path: string, { agentDir, cwd }: Pick<Parameters<LoadPlugins>[0], 'agentDir' | 'cwd'>, builtIn?: ExtensionFactory): Promise<Source | Problem> {
  const name = nameOf(path), bus = sdk.pi.createEventBus(), channels = new Set<string>(), providers = new Set<string>(), virtual = new Set<string>();
  const runtime = sdk.loader.createExtensionRuntime(), models = await sdk.modelRuntime();
  try {
    Object.assign(runtime, await providerActions(sdk, providers), {
      // For a request that no agent makes, such as one of the memory.
      createContext: () => guarded<ExtensionContext>({ cwd, hasUI: false, mode: 'rpc', modelRegistry: new sdk.pi.ModelRegistry(models) }, () => {}),
      registerVirtualModel(definition) { registerRouter(models, definition); virtual.add(routerKey(definition.provider, definition.id)); },
      unregisterVirtualModel(provider, id) { models.unregisterVirtualModel(provider, id); virtual.delete(routerKey(provider, id)); },
    } satisfies Partial<ExtensionRuntime>);
    const factory = builtIn ?? await importDefault(sdk, path, agentDir);
    if (!isFunction<ExtensionFactory>(factory)) throw new Error('The file has no default export that is a function.');
    const template = await sdk.loader.loadExtensionFromFactory(factory, cwd, {
      emit: bus.emit,
      on(channel, handler) { channels.add(channel); return bus.on(channel, handler); },
    }, runtime, path);
    const problems = refusedEvents(name, template).map(message => ({ path, message }));
    if (template.shortcuts.size) problems.push({ path, message: `${name} registers a keyboard shortcut, which koa does not support.` });
    const found = packageOf(path);
    if (found?.name === QUESTIONS && !channels.has('annotate-markdown')) problems.push({ path, message: `pi-infer-questions ${found.version} does not find questions in posts. Version 0.1.8 or newer does.` });
    return { name, path, factory, template, runtime, problems, providers, virtual };
  } catch (error) { return { path, message: `${name}: ${errorText(error)}` }; }
}

async function loadSources(sdk: Sdk, plan: Parameters<LoadPlugins>[0]): Promise<{ loaded: Source[]; durable: string[]; problems: Problem[] }> {
  const { agentDir, cwd } = plan, problems: Problem[] = [], paths: string[] = [], durable = new Set<string>();
  const manager = new sdk.pi.DefaultPackageManager({ cwd, agentDir, settingsManager: sdk.settings(plan), builtinExtensions: ['llama.cpp'] });
  // The other built-in extensions of pi are in durable or in koa-mcp.ts.
  const llama: unknown = sdk.builtInExtensions.find(({ name }) => name === 'llama.cpp');
  // pi does not ask about a local path, or about any package with PI_OFFLINE.
  const absent = manager.listConfiguredPackages().filter(({ installedPath }) => !installedPath).map(({ source }) => source);
  for (const source of absent) problems.push({ path: source, message: `The package ${source} that the settings name is not installed. koa does not load it.` });
  const { extensions } = await manager.resolve(async source => {
    if (!absent.includes(source)) problems.push({ path: source, message: `The version of ${source} that the settings name is not installed. koa does not load it.` });
    return 'skip';
  });
  // With PI_OFFLINE, pi loads another version than the one that the settings name, and does not say so.
  if (sdk.offline()) for (const { source, installedPath } of manager.listConfiguredPackages()) {
    const wanted = /^npm:@?[^@]+@(\d[\w.+-]*)$/.exec(source)?.[1], version = installedPath && manifest(installedPath)?.version;
    if (wanted && version && version !== wanted) problems.push({ path: source, message: `The settings name ${source}, but version ${version} is installed. koa loads that version, because PI_OFFLINE is set.` });
  }
  for (const { path, enabled, metadata: { packageRoot } } of extensions) {
    const name = nameOf(path), koa = packageRoot ? manifest(packageRoot)?.koa : undefined;
    if (!enabled || OWN.has(name)) continue;
    if (packageRoot && isRecord(koa) && Array.isArray(koa.extensions)) for (const entry of koa.extensions) durable.add(join(packageRoot, String(entry)));
    else if (name === 'pi-observational-memory') problems.push({ path, message: 'pi-observational-memory has no entry for koa in its package.json. koa does not load it.' });
    else paths.push(path);
  }
  const loaded: Source[] = [];
  for (const path of paths) {
    const pending = sources.get(path) ?? loadSource(sdk, path, plan, path === 'builtin:llama.cpp' && isRecord(llama) && isFunction<ExtensionFactory>(llama.factory) ? llama.factory : undefined);
    sources.set(path, pending);
    const source = await pending;
    if ('template' in source) { loaded.push(source); problems.push(...source.problems); } else problems.push(source);
  }
  return { loaded, durable: [...durable], problems };
}

export async function userExtensions(sdk: Sdk, plan: { agentDir: string; cwd: string }): Promise<PiExtension[]> {
  return (await loadSources(sdk, { ...plan, trusted: false })).loaded.map(({ template }) => template);
}

function uiContext(sdk: Sdk, dialogs: Dialogs, missing: (name: string) => void): ExtensionUIContext {
  const nothing = () => {};
  const ui: ExtensionUIContext = {
    ...dialogs,
    onTerminalInput: () => nothing,
    setWorkingMessage: nothing, setWorkingVisible: nothing, setWorkingIndicator: nothing, setHiddenThinkingLabel: nothing,
    // The other members do nothing in pi's RPC mode too.
    setWidget(_key: string, content: unknown) { if (Array.isArray(content)) missing('setWidget'); }, setTitle: () => missing('setTitle'), setFooter: nothing, setHeader: nothing, addAutocompleteProvider: nothing, setEditorComponent: nothing,
    setToolsExpanded: nothing,
    pasteToEditor: text => dialogs.setEditorText(text),
    custom: () => Promise.reject(new Error('custom components are not available in koa')),
    getEditorText: () => '',
    getEditorComponent: () => undefined,
    theme: sdk.theme,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: 'Theme switching is not supported in koa' }),
    getToolsExpanded: () => false,
  };
  return guarded(ui, missing);
}

export async function loadPlugins(plan: Parameters<LoadPlugins>[0]): Promise<Plugins> {
  const sdk = await loadSdk(), models = await sdk.modelRuntime(), modelRegistry = new sdk.pi.ModelRegistry(models), settings = sdk.settings(plan);
  const { loaded, durable, problems } = await loadSources(sdk, plan);
  let memory: Memory | undefined;
  for (const path of durable) {
    try {
      const value = await importDefault(sdk, path, plan.agentDir);
      if (!isFunction<Memory>(value)) throw new Error('The file has no default export that is a function.');
      memory ??= value;
    } catch (error) { problems.push({ path, message: `${nameOf(path)}: ${errorText(error)}` }); }
  }

  const agentServers = new Set<ExtensionRuntime['mcpServers']>(), serverListeners = new Set<() => void>();
  const mcpList = () => [...new Map([...loaded.map(({ runtime }) => runtime.mcpServers), ...agentServers].flatMap(registry => registry.list()).map(server => [server.name, server])).values()];
  let listed = mcpList(), startServers: StartServers | undefined;
  const serversChanged = () => {
    const next = mcpList();
    if (isDeepStrictEqual(next, listed)) return;
    listed = next;
    for (const listener of serverListeners) listener();
  };

  return {
    models, problems, memory,
    mcpServers: {
      list: () => listed,
      onChange(listener) { serverListeners.add(listener); return () => { serverListeners.delete(listener); }; },
      onCall(start) { startServers = start; return () => { if (startServers === start) startServers = undefined; }; },
    },
    bind: agent => bind(sdk, { ...agent, models, modelRegistry, settings, trusted: plan.trusted, loaded, agentServers, serversChanged, startServers: async (tool, signal) => startServers?.(tool, signal) }),
  };
}

function bind(sdk: Sdk, plan: BindPlan & {
  models: Plugins['models']; modelRegistry: ExtensionContext['modelRegistry']; settings: ReturnType<Sdk['settings']>; trusted: boolean; loaded: readonly Source[];
  agentServers: Set<ExtensionRuntime['mcpServers']>; serversChanged(): void; startServers: StartServers;
}): Bound {
  const { ui } = plan, bus = sdk.pi.createEventBus();
  let plugins: readonly Plugin[] = plan.loaded.map(source => ({ source, extension: source.template }));
  let state: { type: 'new' } | { type: 'live'; session: Session } | { type: 'closed' } = { type: 'new' };
  let providerSessionId = '', running = false, greeted = false, guidelines: string[] | undefined, forced: string | undefined, scoped: ExtensionContext['scopedModels'] = [], settling = Promise.resolve();
  let model: ExtensionContext['model'], usage: ContextUsage | undefined, compacted: PiCompactionEntry | undefined, unsubscribe = () => {};
  let compaction: { taskId: TaskId; reason: CompactionReason; after: EntryId; fromExtension: boolean; tokensBefore: number } | undefined;
  const servers: ExtensionRuntime['mcpServers'] = sdk.loader.createExtensionRuntime().mcpServers;
  const history = new Map<string, SessionEntry>(), listeners = new Set<(extension: Extension) => void>(), noticed = new Set<string>();
  // By the task of the tool that calls, then by the task of the nested call: durable does not give the output for the model to the caller.
  const nested = new Map<TaskId, Map<TaskId, ToolExecutionResult>>();
  const injected = new Set<number>();   // injected: the times of the messages that plugins sent
  // What a close with 'switch' tells the plugins: the last replacement that they did not cancel.
  let next: { reason: 'new' | 'resume' | 'fork'; targetSessionFile?: string } = { reason: 'resume' };
  let conversationId: ConversationId | undefined, prompts = 0, again = false, outcome: 'completed' | 'error' | 'aborted' = 'completed';
  const edge: SessionEntry[] = plan.parent === undefined ? [] : [custom('koa.edge', { owner: plan.id, at: Date.now(), parent: plan.parent }, 'koa.edge')];

  const once = (text: string) => {
    if (noticed.has(text)) return;
    noticed.add(text);
    ui.notify(text, 'warning');
  };
  const unsupported = (source: Source, name: string) => once(`${source.name} uses ${name}, which koa does not support.`);
  const failed = (source: Source, what: string, error: unknown) => ui.notify(`${source.name}: ${what}: ${errorText(error)}`, 'error');
  const branch = () => [...edge, ...history.values()];

  // The entries of Store.custom() stay; of the others, the newest.
  const passing: string[] = [];
  const remember = (entry: SessionEntry): boolean => {
    if (history.has(entry.id) || (entry.type === 'custom' && /^(pi|koa|om)\./.test(entry.customType))) return false;
    history.set(entry.id, entry);
    if (entry.type !== 'custom' && (entry.type !== 'custom_message' || isKoaType(entry.customType))) passing.push(entry.id);
    if (passing.length > HISTORY) history.delete(passing.shift() ?? '');
    return true;
  };

  // `use` is not called after the close: nothing can be stored then.
  const live = <T>(source: Source, name: string, otherwise: T, use: (session: Session) => T): T => {
    if (state.type === 'live') return use(state.session);
    once(`${source.name} uses ${name} after its session closed. koa cannot store it.`);
    return otherwise;
  };
  // The host acts on the session that is open now, which after a switch is not the session of this context.
  const current = (source: Source, name: string): void => {
    if (state.type === 'closed') throw new Error(`${source.name} uses ${name} of a session that closed. After newSession(), fork() or switchSession(), use the context that withSession() gets.`);
  };
  const act = (source: Source, name: string, use: (session: Session) => Promise<unknown>): void =>
    live(source, name, undefined, session => { use(session).catch(error => failed(source, name, error)); });

  const level = (source: Source, name: string): ThinkingLevel => {
    const current = live(source, name, 'off', session => session.thinking);
    return THINKING.find(known => known === current) ?? 'off';
  };

  const refreshUsage = async (session: Session) => {
    const { tokens, window } = await session.usage();
    usage = window > 0 ? { tokens, contextWindow: window, percent: tokens === null ? null : tokens / window * 100 } : undefined;
  };

  const prompting = (dialogs: Dialogs): Dialogs => {
    const prompt = async <T>(kind: 'select' | 'confirm' | 'input' | 'editor', title: string, ask: () => Promise<T>): Promise<T> => {
      const tell = (type: 'ui_prompt_start' | 'ui_prompt_end') => queueMicrotask(() => { void emit({ type, reason: 'ui_prompt', kind, ...(title ? { title } : {}) }, undefined); });
      if (prompts++ === 0) tell('ui_prompt_start');
      try { return await ask(); } finally { if (--prompts === 0) tell('ui_prompt_end'); }
    };
    return {
      ...dialogs,
      select: (title, ...rest) => prompt('select', title, () => dialogs.select(title, ...rest)), confirm: (title, ...rest) => prompt('confirm', title, () => dialogs.confirm(title, ...rest)),
      input: (title, ...rest) => prompt('input', title, () => dialogs.input(title, ...rest)), editor: (title, ...rest) => prompt('editor', title, () => dialogs.editor(title, ...rest)),
    };
  };

  const ownSection = () => guidelines?.length ? `Guidelines:\n${guidelines.map(rule => `- ${rule}`).join('\n')}` : undefined;
  const systemPrompt = (session: Session): string => { const own = ownSection(); return [session.systemPrompt().text, ...(own ? [`<extensions>\n${own}\n</extensions>`] : [])].join('\n\n'); };
  const noHost = (source: Source, name: string) => once(`${source.name} uses ${name}, but this program has no session host, so koa cannot do it.`);
  const commandActions = (source: Source): CommandActions => {
    const refused = { cancelled: true }, hostFor = (name: string) => { current(source, name); return plan.host; };
    const opened = (use: ((ctx: ReplacedSessionContext) => Promise<void>) | undefined): Opened | undefined => use && (async bound => {
      const context = replaced.get(bound);
      if (!context) throw new Error('The new session has no plugins.');
      await use(context(source.path));
    });
    return {
      getSystemPromptOptions: () => live<BuildSystemPromptOptions>(source, 'ctx.getSystemPromptOptions', { cwd: plan.cwd }, session => session.systemPrompt().options),
      waitForIdle: () => live(source, 'ctx.waitForIdle', Promise.resolve(), async session => (await conversationOf(session)).waitForIdle(BACKGROUND_CONTEXT)),
      async newSession(options) {
        if (options?.setup) once(`${source.name} gives setup() to ctx.newSession. koa cannot call it: it needs pi's session manager, which a durable session does not have.`);
        if (options?.parentSession) once(`${source.name} gives parentSession to ctx.newSession. koa does not store it.`);
        const host = hostFor('ctx.newSession');
        if (host) return host.newSession(opened(options?.withSession));
        noHost(source, 'ctx.newSession');
        return refused;
      },
      async fork(id, options) {
        const entry = Number(id);
        if (!Number.isSafeInteger(entry)) throw new Error(`${id} is not the id of an entry.`);
        const host = hostFor('ctx.fork');
        if (host) return host.fork(entry, { position: options?.position ?? 'before' }, opened(options?.withSession));
        noHost(source, 'ctx.fork');
        return refused;
      },
      async switchSession(file, options) {
        const host = hostFor('ctx.switchSession');
        if (host) return host.switchSession(file, opened(options?.withSession));
        noHost(source, 'ctx.switchSession');
        return refused;
      },
      async navigateTree() {
        once(`${source.name} uses ctx.navigateTree. koa cannot do it: a session has no branches.`);
        return refused;
      },
      async reload() { const host = hostFor('ctx.reload'); if (host) await host.reload(); else noHost(source, 'ctx.reload'); },
    };
  };

  const contextFor = <C extends ExtensionContext>(source: Source, signal: AbortSignal | undefined, dialogs: Dialogs = ui, own: Partial<ExtensionToolContext> | CommandActions = {}): C => {
    const missing = (prefix: string) => (name: string) => unsupported(source, `${prefix}.${name}`);
    const facts = () => state.type === 'live' ? state.session.store.facts() : undefined;
    const sessionManager: Partial<ExtensionContext['sessionManager']> = {
      getSessionId: () => [...source.providers].some(id => streaming.has(id)) ? providerSessionId : plan.id,
      getCwd: () => plan.cwd,
      getSessionFile: () => facts()?.file,
      getSessionName: () => facts()?.name,
      getBranch: () => branch(), getEntries: () => branch(),
      getEntry: id => branch().find(entry => entry.id === id),
      getLabel(id) {
        const found = branch().findLast(entry => entry.type === 'custom' && entry.customType === LABEL && isRecord(entry.data) && entry.data.targetId === id);
        return found?.type === 'custom' && isRecord(found.data) && typeof found.data.label === 'string' ? found.data.label : undefined;
      },
      getLeafEntry: () => branch().at(-1),
      getLeafId: () => branch().at(-1)?.id ?? null,
    };
    const members: Partial<ExtensionContext> = {
      get model() { return state.type === 'live' ? model = state.session.model : model; },
      get thinkingLevel() { return level(source, 'ctx.thinkingLevel'); },
      modelRegistry: plan.modelRegistry, cwd: plan.cwd, hasUI: true, mode: 'rpc', signal,
      ui: uiContext(sdk, prompting({ ...dialogs, setEditorText(text) { live(source, 'ctx.ui.setEditorText', undefined, () => dialogs.setEditorText(text)); } }), missing('ctx.ui')),
      scopedModels: scoped,
      getSystemPrompt: () => forced ?? live(source, 'ctx.getSystemPrompt', '', systemPrompt),
      shutdown() { current(source, 'ctx.shutdown'); if (plan.host) plan.host.shutdown(); else noHost(source, 'ctx.shutdown'); },
      isIdle: () => state.type !== 'live' || !state.session.working,
      isProjectTrusted: () => plan.trusted,
      hasPendingMessages: () => state.type === 'live' && state.session.queued.length > 0,
      getContextUsage: () => usage,
      abort: () => act(source, 'ctx.abort', session => session.abort()),
      compact: options => act(source, 'ctx.compact', async session => {
        const before = compacted;
        try {
          await session.compact(options?.customInstructions);
          if (!compacted || compacted === before) throw new Error('There was nothing to compact.');
        } catch (error) {
          if (!options?.onError) throw error;
          options.onError(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        options?.onComplete?.(compacted);
      }),
      sessionManager: guarded(sessionManager, missing('ctx.sessionManager')),
    };
    return guarded<C>(Object.assign(members, own), missing('ctx'));
  };

  // `take` gets each result and ends the round with true.
  const emit = async <R extends object>(event: { type: EventName; [key: string]: unknown }, signal: AbortSignal | undefined, take: (result: R, source: Source) => boolean | void = () => {}, thrown: (source: Source, error: unknown) => boolean | void = (source, error) => failed(source, event.type, error)) => {
    for (const { source, extension } of plugins) for (const handler of [...extension.handlers.get(event.type) ?? []]) {
      let stop: boolean | void;
      try {
        const result: unknown = await handler(event, contextFor(source, signal));
        stop = isObject<R>(result) ? take(result, source) : false;
      } catch (error) { stop = thrown(source, error); }
      if (stop) return;
    }
  };

  const requests = agentRequests(plan.models, {
    async headers(headers) { await emit({ type: 'before_provider_headers', headers }, undefined); return headers; },
    response: ({ status, headers }) => emit({ type: 'after_provider_response', status, headers }, undefined),
    event: (data, { provider, api, id }) => emit({ type: 'provider_stream_event', provider, api, model: id, data }, undefined),
    wrote: ({ timestamp }) => !injected.has(timestamp),
    store(state) { if (state) save(ROUTER, state).catch(error => ui.notify(`The state of a virtual model is not stored: ${errorText(error)}`, 'error')); },
  });
  const save = async (customType: string, data: unknown): Promise<void> => {
    if (state.type !== 'live') throw new Error('The session is closed.');
    const value = json(data) ?? null, entry = custom(customType, value, `pending:${mintId()}`);
    history.set(entry.id, entry);
    try {
      const id = String(await state.session.append(customType, value));
      if (!history.has(id)) history.set(id, { ...entry, id });
    } finally { history.delete(entry.id); }
  };

  const conversationOf = async ({ harness }: Session) => {
    const found = conversationId === undefined ? undefined : await harness.conversation(conversationId, BACKGROUND_CONTEXT);
    if (!found) throw new Error('The session has no conversation.');
    return found;
  };
  const owesAnswer = (messages: readonly Message[]) => { const role = messages.findLast(({ role }) => role !== 'system')?.role; return role !== undefined && role !== 'assistant'; };
  // The drafts of a round are stored after its last handler, as in pi. The result says if a handler asked for one more request.
  const boundary = async (session: Session, type: 'turn_end' | 'agent_before_settle', facts: object): Promise<boolean> => {
    if (!plugins.some(({ extension }) => extension.handlers.has(type))) return false;
    const { messages } = await (await conversationOf(session)).context(BACKGROUND_CONTEXT), runnable = owesAnswer(messages) || session.queued.length > 0;
    const context = { contextMessages: messages, llmMessages: messages, canContinue: runnable }, drafts: SessionBoundaryDraft[] = [];
    const event = { type, ...facts, outcome, entries: drafts, continue: false, context: guarded(context, name => once(`A plugin reads context.${name} of ${type}, which koa does not have.`)) };
    await emit<AgentBeforeSettleEventResult>(event, undefined, (result, source) => {
      event.continue = result.continue ?? event.continue;
      if (!result.entries) return;
      event.entries = result.entries.filter(draft => {
        if (draft.type === 'context_edit') once(`${source.name} edits an entry in ${type}. koa cannot do it: a durable session keeps what the model has seen.`);
        else if (draft.type === 'compaction') once(`${source.name} returns a compaction from ${type}. koa cannot store it: durable makes each compaction itself. Use ctx.compact() and session_before_compact.`);
        return draft.type === 'custom' || draft.type === 'custom_message';
      });
      context.canContinue = runnable || event.entries.some(({ type }) => type === 'custom_message');
    });
    for (const draft of event.entries) {
      if (draft.type === 'custom') await save(draft.customType, draft.data);
      else if (draft.type === 'custom_message') await session.append(draft.customType, json(draft.details) ?? null, draft.content, draft.display);
    }
    return event.continue;
  };
  // False: the context ends in an answer, so there is nothing to ask the model.
  const continueRun = async (session: Session): Promise<boolean> => {
    const conversation = await conversationOf(session);
    if (!owesAnswer((await conversation.context(BACKGROUND_CONTEXT)).messages)) return session.queued.length > 0;
    try { await conversation.submit({ type: 'continue' }, BACKGROUND_CONTEXT); }
    catch (error) { if (!(error instanceof ConversationBusy)) throw error; }
    return true;
  };

  const newestCompaction = async (api: HookApi | RunEndApi, after: EntryId, context: Context): Promise<EntryRecord | undefined> => {
    let cursor: Awaited<ReturnType<typeof api.entries>>['next'];
    do {
      const page: Awaited<ReturnType<typeof api.entries>> = await api.entries({ minEntryId: after }, 100, cursor, context);
      const found = page.items.find(entry => entry.id > after && entry.kind === CompactionEntry.kind);
      if (found) return found;
      cursor = page.next;
    } while (cursor);
  };
  const announce = (entry: SessionEntry) => {
    if (!compaction || entry.type !== 'compaction' || Number(entry.id) <= compaction.after) return;
    const { reason, fromExtension, tokensBefore } = compaction;
    compaction = undefined;
    settling = settling.then(() => emit({ type: 'session_compact', reason, fromExtension, willRetry: reason === 'overflow', compactionEntry: { ...entry, tokensBefore, fromHook: fromExtension } }, undefined));
  };
  // An extension hears of a compaction before the next request, also when the events of the session are late.
  const settleCompaction = async (api: HookApi | RunEndApi, context: Context) => {
    if (compaction) {
      const { taskId, after } = compaction;
      const [status, inbox] = await Promise.all([api.snapshot(LiveDoc, api.conversationId, context), api.snapshot(InboxDoc, api.conversationId, context)]);
      if (!status?.compactions?.some(status => status.taskId === taskId)) {
        const entry = await newestCompaction(api, after, context);
        if (entry) announce(sessionEntry(entry));
        else if (compaction?.taskId === taskId && !inbox?.items.some(item => item.mode === 'write' && item.entry.kind === CompactionEntry.kind)) compaction = undefined;
      }
    }
    await settling;
  };

  const contextMessages = async (messages: readonly Message[], signal: AbortSignal | undefined): Promise<{ messages: readonly Message[] } | undefined> => {
    if (!plugins.some(({ extension: { handlers } }) => handlers.has('context') || handlers.has('context_with_system'))) return undefined;
    let current: readonly Message[] = structuredClone(messages);
    const visible = { type: 'context' as const, messages: current.filter(({ role }) => role !== 'system') };
    await emit<{ messages?: Message[] }>(visible, signal, ({ messages }) => { visible.messages = messages ?? visible.messages; });
    const kept = new Set<Message>(visible.messages), next = [...visible.messages];
    // A system message stays before the message that it was before.
    current.forEach((message, index) => {
      if (message.role !== 'system') return;
      const follower = current.slice(index + 1).find(later => kept.has(later));
      next.splice(follower ? next.indexOf(follower) : next.length, 0, message);
    });
    if (current[0]?.role === 'system') next.unshift(...next.splice(next.indexOf(current[0]), 1));
    current = next;
    const whole = { type: 'context_with_system' as const, messages: [...current] };
    await emit<{ messages?: Message[] }>(whole, signal, ({ messages }) => { whole.messages = messages ?? whole.messages; });
    return { messages: whole.messages };
  };

  // The events of the session that extensions only observe, with the fields that pi adds.
  const begun = new Set<string>();
  let turn = 0, spoke = false, produced: unknown[] = [], thinking = '';
  const observe = async (event: SessionEvent): Promise<void> => {
    if (state.type !== 'live') return;
    switch (event.type) {
      case 'agent_start': again = false; turn = 0; spoke = false; produced = []; begun.clear(); return;
      case 'message_start':
        begun.add(`${event.message.role}:${event.message.timestamp}`);
        if (event.message.role === 'assistant' && !spoke) { spoke = true; await emit({ type: 'turn_start', turnIndex: turn, timestamp: Date.now() }, undefined); }
        return emit(event, undefined);
      case 'message_update': case 'tool_execution_start': case 'tool_execution_update': case 'tool_execution_end': case 'session_info_changed': return emit(event, undefined);
      case 'turn_end': {
        const { message, toolResults } = event, stopReason = message.role === 'assistant' ? message.stopReason : undefined;
        const idOf = (at: number, role: string) => [...history.values()].findLast(entry => entry.type === 'message' && entry.message.role === role && entry.message.timestamp === at)?.id ?? '';
        outcome = stopReason === 'aborted' ? 'aborted' : stopReason === 'error' ? 'error' : 'completed';
        const facts = {
          turnIndex: turn, message, toolResults, messageEntryId: idOf(message.timestamp, message.role), toolResultEntryIds: toolResults.map(({ timestamp }) => idOf(timestamp, 'toolResult')),
        };
        try { again = await boundary(state.session, 'turn_end', facts); } catch (error) { ui.notify(`turn_end: ${errorText(error)}`, 'error'); }
        turn++;
        spoke = false;
        return;
      }
      case 'agent_settled':
        await emit({ type: 'agent_end', messages: produced }, undefined);
        try {
          if (await boundary(state.session, 'agent_before_settle', {}) || again) {
            again = false;
            // The settlement of the new run is the end of this one, as in pi.
            if (await continueRun(state.session)) return;
            once('A plugin continues a run, but its context ends in an answer. koa has nothing to ask the model.');
          }
        } catch (error) { ui.notify(`agent_before_settle: ${errorText(error)}`, 'error'); }
        return emit(event, undefined);
      case 'thinking_level_changed': {
        const previousLevel = thinking;
        thinking = event.level;
        return emit({ type: 'thinking_level_select', level: event.level, previousLevel }, undefined);
      }
      case 'model_changed': return emit({ type: 'model_select', model: event.model, previousModel: event.previous, source: 'set' }, undefined);
      case 'compaction_end':
        if (event.result) return;
        return emit({ type: 'session_compact_failed', reason: event.reason, aborted: event.aborted, willRetry: event.willRetry, fromExtension: compaction?.fromExtension ?? false, ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}) }, undefined);
      case 'entry': {
        const { entry } = event;
        announce(entry);
        const message = entry.type === 'custom_message' ? { role: 'custom' as const, customType: entry.customType, content: entry.content, display: entry.display, details: entry.details, timestamp: Date.parse(entry.timestamp) } : entry.type === 'message' ? entry.message : undefined;
        // koa stores a message without a model for an abort that left no answer.
        if (!message || message.role === 'bashExecution' || (message.role === 'assistant' && !message.model)) return;
        produced.push(message);
        if (!begun.delete(`${message.role}:${message.timestamp}`)) await emit({ type: 'message_start', message }, undefined);
        return emit({ type: 'message_end', message }, undefined, (result, source) => { if ('message' in result) once(`${source.name} changes a message in message_end. koa cannot use it: durable stores the answer before a plugin can change it.`); });
      }
    }
  };

  // The result is for the caller to store: the messages of the handlers, in order.
  const beforeRun = async (prompt: string, images: ImageContent[]): Promise<PluginMessage[]> => {
    if (state.type !== 'live') return [];
    forced = undefined;
    const { session } = state, options = structuredClone(session.systemPrompt().options), given = new Set(options.promptGuidelines), messages: PluginMessage[] = [];
    const systemPromptOptions = Object.assign(options, {
      selectedTools: options.selectedTools ?? [], hiddenTools: options.hiddenTools ?? [], toolSnippets: options.toolSnippets ?? {}, toolGuidelines: options.toolGuidelines ?? {}, promptGuidelines: options.promptGuidelines ?? [],
      appendSystemPrompt: options.appendSystemPrompt ?? '', sections: options.sections ?? {}, contextFiles: options.contextFiles ?? [], skills: options.skills ?? [],
    });
    const others = () => structuredClone({ ...systemPromptOptions, promptGuidelines: [], forceSystemPrompt: undefined }), before = others();
    await emit<BeforeAgentStartEventResult>({ type: 'before_agent_start', messageType: 'user', prompt, images, get systemPrompt() { return forced ?? systemPrompt(session); }, systemPromptOptions }, undefined, ({ message, systemPrompt }) => {
      if (message) { const details = json(message.details); messages.push({ customType: message.customType, content: message.content ?? '', display: message.display, ...(details === undefined ? {} : { details }) }); }
      forced = systemPrompt ?? forced;
    });
    forced ??= systemPromptOptions.forceSystemPrompt;
    guidelines = [...new Set(systemPromptOptions.promptGuidelines.filter(rule => !given.has(rule)).map(rule => rule.trim()).filter(Boolean))];
    if (!isDeepStrictEqual(others(), before)) once('A plugin changes systemPromptOptions in before_agent_start. koa takes only promptGuidelines and forceSystemPrompt from it.');
    return messages;
  };
  // A run without a user's prompt can be the first one, for example the task of a child.
  const renderSection = async (): Promise<string | undefined> => {
    if (!guidelines && state.type === 'live' && plugins.some(({ extension }) => extension.handlers.has('before_agent_start'))) {
      const { messages } = await (await conversationOf(state.session)).context(BACKGROUND_CONTEXT), asked = messages.findLast(({ role }) => role === 'user');
      if ((await beforeRun(asked ? contentText(asked.content) : '', [])).length) once('A plugin gives a message in before_agent_start, but no prompt of the user started this run. koa cannot store the message.');
    }
    return ownSection();
  };

  // As in pi, the plugins of an agent share them.
  const namespaces = new class extends Map<string, NonNullable<ReturnType<ExtensionRuntime['pendingNamespaces']['get']>>> {
    override set(...[name, entry]: Parameters<ExtensionRuntime['pendingNamespaces']['set']>) {
      entry.ready.catch(error => ui.notify(`The tools of ${name} do not come: ${errorText(error)}`, 'warning'));
      super.set(name, entry);
      changed();
      return this;
    }
    override delete(name: string) { const found = super.delete(name); changed(); return found; }
  }();
  const definitions = () => {
    const byName = new Map<string, { source: Source; definition: ToolDefinition }>();
    for (const { source, extension } of plugins) for (const [name, { definition }] of extension.tools) if (!byName.has(name)) byName.set(name, { source, definition });
    return byName;
  };
  const toolCalls = async (api: ToolExecutionApi, context: Context): Promise<Pick<ExtensionToolContext, 'tools' | 'executeTool'>> => {
    const results = new Map<TaskId, ToolExecutionResult>();
    nested.set(api.taskId, results);
    let made = 0;
    const executeTool: ExtensionToolContext['executeTool'] = async (name, args, { signal, onUpdate } = {}) => {
      let id = api.callId, input: JsonObject = {};
      const failure = (error: string): Outcome => ({ toolCall: { type: 'toolCall', id, name, arguments: input }, result: { content: [{ type: 'text', text: error }], details: {} }, isError: true });
      let stop = () => {};
      try {
        input = jsonObject(args ?? {});
        if (signal?.aborted) return failure('Operation aborted');
        // The key that durable gives: the position of the call.
        id = `${api.callId}/${++made}`;
        // durable refuses a tool that is not there before a hook can wait for its server.
        await plan.startServers(name, AbortSignal.any([context.abortSignal, signal].filter(signal => signal !== undefined)));
        if (signal?.aborted) return failure('Operation aborted');
        const { taskId, result } = await api.executeTool(name, input, context, { wait: false });
        const abort = () => { if (state.type === 'live') state.session.harness.abortTask(taskId, BACKGROUND_CONTEXT).catch(() => {}); };
        const detached = new AbortController();
        stop = () => { signal?.removeEventListener('abort', abort); detached.abort(); };
        if (signal?.aborted) abort();
        signal?.addEventListener('abort', abort, { once: true });
        if (onUpdate) {
          let shown: unknown;
          const watch = await api.watchDoc(LiveDoc, api.conversationId, withAbortSignal(detached.signal, context));
          watch?.start(async call => {
            const slot = call.kind === 'value' ? call.value.nestedTools?.find(slot => slot.taskId === taskId) : undefined, { output, details } = slot ?? {};
            if (detached.signal.aborted || (output === undefined && details === undefined) || isDeepStrictEqual(shown, { output, details })) return;
            shown = { output, details };
            onUpdate({ content: [{ type: 'text', text: output ?? '' }], details });
          });
        }
        const { structuredOutput, structured, isError, details, diagnostics, usage, durationMs } = await result(context);
        const { output, control } = results.get(taskId) ?? {}, content = typeof output === 'string' ? [{ type: 'text' as const, text: output }] : [...output ?? []];
        if (isError && !content.length) content.push({ type: 'text', text: diagnostics.filter(({ severity }) => severity === 'error').map(({ message }) => message).join('\n') });
        return {
          toolCall: { type: 'toolCall', id, name, arguments: input }, isError, ...(durationMs === undefined ? {} : { durationMs }),
          result: { content, details, ...(structured ? { structuredContent: structuredOutput } : {}), ...(usage ? { usage } : {}), ...(control?.terminate ? { terminate: true } : {}) },
        };
      } catch (error) { return failure(context.abortSignal?.aborted || signal?.aborted ? 'Operation aborted' : errorText(error)); }
      finally { stop(); }
    };
    const tools = (await api.agent(context)).callable.map(({ name, description, parameters, structuredOutputSchema }) => ({
      name, label: definitions().get(name)?.definition.label ?? name, description, parameters, ...(structuredOutputSchema ? { outputSchema: structuredOutputSchema } : {}),
      async execute(_id: string, args: unknown, signal?: AbortSignal, onUpdate?: Parameters<ToolDefinition['execute']>[3]) {
        const { result, isError } = await executeTool(name, args, { ...(signal ? { signal } : {}), ...(onUpdate ? { onUpdate } : {}) });
        return { ...result, isError };
      },
    }));
    return { tools, executeTool };
  };
  type HookAgent = Awaited<ReturnType<HookApi['agent']>>;
  const loadoutOf = ({ tools, callable }: HookAgent): Parameters<NonNullable<ToolDefinition['prepareLoadout']>>[0] => {
    const own = definitions(), host = state.type === 'live' ? state.session.tools : [];
    const shown = ({ name, description, parameters }: Pick<ToolRegistration, 'name' | 'description' | 'parameters'>) => ({
      name, label: own.get(name)?.definition.label ?? name, description, parameters, execute: () => Promise.reject(new Error('Only ctx.executeTool() of a running tool can run a tool.')),
    });
    const offered = new Set(tools.map(({ name }) => name)), reached = new Set(callable.map(({ name }) => name));
    return {
      declared: tools.map(shown), callable: callable.map(shown), registered: [...new Map([...host, ...callable, ...tools].map(tool => [tool.name, shown(tool)])).values()],
      getExposure: name => own.get(name)?.definition.exposure ?? (host.find(tool => tool.name === name)?.deferred ? 'deferred' : !offered.has(name) ? 'codemode' : reached.has(name) ? 'direct' : 'model-only'),
      getNamespace: name => own.get(name)?.definition.namespace, getPromptGuidelines: name => own.get(name)?.definition.promptGuidelines ?? [],
    };
  };
  // The hook runs again only for other tools, so equal requests stay equal for the prompt cache.
  let prepared: { key: unknown; descriptions: Map<string, string>; hidden: Set<string> } | undefined;
  const presented = (messages: readonly Message[], agent: HookAgent): readonly Message[] => {
    const hooks = agent.tools.flatMap(({ name }) => { const found = definitions().get(name); return found?.definition.prepareLoadout ? [found] : []; });
    if (!hooks.length) return messages;
    const key = json([agent.tools, agent.callable].map(tools => tools.map(({ name, description, parameters }) => [name, description, parameters])));
    if (!prepared || !isDeepStrictEqual(prepared.key, key)) {
      const next = prepared = { key, descriptions: new Map<string, string>(), hidden: new Set<string>() }, loadout = loadoutOf(agent);
      for (const { source, definition } of hooks) try {
        const { descriptions = {}, hiddenDeclarations = [] } = definition.prepareLoadout?.(loadout) ?? {};
        for (const [name, text] of Object.entries(descriptions)) next.descriptions.set(name, text);
        for (const name of hiddenDeclarations) next.hidden.add(name);
      } catch (error) { failed(source, 'prepareLoadout', error); }
    }
    const { descriptions, hidden } = prepared;
    return messages.map(message => message.role !== 'system' ? message : {
      ...message,
      ...(message.toolsAdded ? { toolsAdded: message.toolsAdded.filter(({ name }) => !hidden.has(name)).map(tool => ({ ...tool, description: descriptions.get(tool.name) ?? tool.description })) } : {}),
      ...(message.toolsRemoved ? { toolsRemoved: message.toolsRemoved.filter(({ name }) => !hidden.has(name)) } : {}),
    });
  };
  const directCallError = (name: string, agent: HookAgent): string | undefined => {
    for (const tool of agent.tools) {
      const found = definitions().get(tool.name);
      try {
        const text = found?.definition.directCallError?.(name, loadoutOf(agent));
        if (text !== undefined) return text;
      } catch (error) { if (found) failed(found.source, 'directCallError', error); }
    }
  };
  const durableTool = ({ name, description, parameters, prepareArguments, outputSchema, executionMode, constrainedSampling, namespace, defaultActive, promptSnippet, promptGuidelines }: ToolDefinition, exposure: Exclude<ToolExposure, 'hidden'>): PromptedTool => ({
    name, description, parameters: jsonObject(parameters),
    // As in pi, the other exposures are never active, and scripts and tool_search reach them.
    ...EXPOSURE[exposure], ...(defaultActive === false && (exposure === 'direct' || exposure === 'model-only') ? { defaultActive } : {}),
    ...(promptSnippet ? { promptSnippet } : {}), ...(promptGuidelines ? { promptGuidelines } : {}),
    ...(executionMode ? { executionMode } : {}), ...(constrainedSampling ? { constrainedSampling } : {}),
    ...(outputSchema ? { structuredOutputSchema: jsonObject(outputSchema) } : {}),
    ...(namespace ? { namespace: { name: namespace.name, description: namespace.description ?? '', ...(namespace.instructions ? { instructions: namespace.instructions } : {}) } } : {}),
    ...(prepareArguments ? { prepareArguments: (args: unknown): JsonValue => json((definitions().get(name)?.definition.prepareArguments ?? prepareArguments)(structuredClone(args))) ?? null } : {}),
    async execute(args, api, context) {
      const found = definitions().get(name);
      if (!found) throw new Error(`The tool ${name} is not registered any more.`);
      let active = true, shown = '';
      try {
        const result = await found.definition.execute(api.callId, args, context.abortSignal, partial => {
          if (!active) return;
          const text = contentText(partial.content);
          if (!text.startsWith(shown) || partial.content.some(({ type }) => type === 'image')) once(`${found.source.name}: ${name} replaces its partial output or sends an image in it. koa shows only text that grows: durable can only add to the output of a call that runs.`);
          if (text.startsWith(shown) && text !== shown) { api.output(text.slice(shown.length)); shown = text; }
          const details = json(partial.details);
          if (details !== undefined) api.details(details, context).catch(() => {});
        }, contextFor<ExtensionToolContext>(found.source, context.abortSignal, ui, await toolCalls(api, context)));
        const details = json(result.details);
        if (result.structuredContent !== undefined && !outputSchema) once(`${found.source.name}: ${name} returns structuredContent without an outputSchema. koa cannot use it: durable takes structured output only with its schema.`);
        return {
          output: result.content, ...(details === undefined ? {} : { details }), ...(result.isError ? { isError: true } : {}), ...(result.usage ? { usage: result.usage } : {}),
          ...(outputSchema && result.structuredContent !== undefined ? { structuredOutput: json(result.structuredContent) } : {}), ...(result.terminate ? { control: { terminate: true } } : {}),
        };
      } finally { active = false; nested.delete(api.taskId); }
    },
  });

  const guard = async (call: ToolHookCall, signal: AbortSignal | undefined): Promise<Decision> => {
    const input = structuredClone(call.arguments);
    let refusal: Decision | undefined;
    await emit<ToolCallEventResult>({ type: 'tool_call', toolCallId: call.id, toolName: call.name, input, ...(call.parent ? { parentToolCallId: call.parent.callId } : {}) }, signal, ({ block, reason, terminate }, source) => {
      if (block) refusal = { block: reason || `${source.name} refused the call`, ...(terminate ? { terminate } : {}) };
      return block;
    }, (source, error) => {
      failed(source, 'tool_call', error);
      refusal = { block: errorText(error) };
      return true;
    });
    return refusal ?? (isDeepStrictEqual(input, call.arguments) ? {} : { arguments: jsonObject(input) });
  };

  const connecting = () => [...namespaces.values()].map(({ namespace: { name, description = '', instructions } }) => ({ name, description, ...(instructions ? { instructions } : {}), pending: true }));
  const build = (): Extension => defineExtension({
    name: 'pi-extensions', namespaces: connecting(),
    tools: [...definitions().values()].flatMap(({ definition }) => {
      const exposure = definition.exposure ?? 'direct';
      return exposure === 'hidden' ? [] : [durableTool(definition, exposure)];
    }),
    sections: [section('extensions', renderSection)],
    hooks: [
      hook(ToolTask, {
        // durable calls this again after each wait of the call, for example for an MCP server that connects.
        async beforeTool(call, api, context) {
          const { block, arguments: changed } = await api.memo<Decision>(GUARDED, context) ?? await api.memo<Decision>(GUARDED, await guard(call, context.abortSignal), context);
          return block !== undefined ? { block } : changed && { arguments: changed };
        },
        async afterTool(call, result, api, context) {
          if (result.isError && result.diagnostics?.some(({ code }) => code !== undefined && REFUSED.has(code))) {
            const missing = !call.parent && result.diagnostics.some(({ code }) => code === 'tool_unavailable') ? directCallError(call.name, await api.agent(context)) : undefined;
            if (missing !== undefined) return { ...result, diagnostics: result.diagnostics.map(diagnostic => diagnostic.code === 'tool_unavailable' ? { ...diagnostic, message: missing } : diagnostic) };
            if (!(await api.memo<Decision>(GUARDED, context))?.terminate) return undefined;
            const ending = { ...result, control: { terminate: true } };
            if (call.parent) nested.get(call.parent.taskId)?.set(api.taskId, ending);
            return ending;
          }
          const content = typeof result.output === 'string' ? [{ type: 'text' as const, text: result.output }] : [...result.output ?? []];
          const event = {
            type: 'tool_result' as const, toolCallId: call.id, toolName: call.name, input: structuredClone(call.arguments), content, details: result.details, isError: result.isError === true,
            ...(result.usage ? { usage: result.usage } : {}), ...(result.structuredOutput === undefined ? {} : { structuredContent: result.structuredOutput }), ...(call.parent ? { parentToolCallId: call.parent.callId } : {}),
          };
          let next: ToolExecutionResult | undefined;
          await emit<ToolResultEventResult>(event, context.abortSignal, ({ content, details, structuredContent, isError, usage }) => {
            // As in pi, new content without new structured content drops the old one.
            if (content !== undefined && structuredContent === undefined) { delete event.structuredContent; }
            Object.assign(event, Object.fromEntries(Object.entries({ content, details, structuredContent, isError, usage }).filter(([, value]) => value !== undefined)));
            const { structuredOutput: _, ...others } = next ?? result;
            next = {
              ...others, output: event.content, isError: event.isError, ...(event.usage ? { usage: event.usage } : {}),
              ...(event.details === undefined ? {} : { details: json(event.details) }), ...(event.structuredContent === undefined ? {} : { structuredOutput: event.structuredContent }),
            };
          });
          if (call.parent) nested.get(call.parent.taskId)?.set(api.taskId, next ?? result);
          return next;
        },
      }),
      hook(GenerationTask, {
        async beforeRequest(request, api, context) {
          await settleCompaction(api, context);
          if (requests.routers.size) for (const entry of (await api.entries({}, 50, undefined, context)).items) if (entry.kind === 'koa.custom') for (const { timestamp } of entry.model ?? []) injected.add(timestamp);
          if (!running) {
            running = true;
            await emit({ type: 'agent_start' }, context.abortSignal);
          }
          const changed = await contextMessages(request.messages, context.abortSignal), messages = presented(changed?.messages ?? request.messages, await api.agent(context));
          if (forced === undefined) return { messages };
          const tools = getCurrentSystemMessage([...messages])?.toolsAdded;
          return { messages: [{ role: 'system', content: forced, ...(tools ? { toolsAdded: tools } : {}), timestamp: Date.now() }, ...messages.filter(({ role }) => role !== 'system')] };
        },
        async beforeProviderRequest(request, _api, context) {
          const event = { type: 'before_provider_request' as const, payload: request.payload };
          let replaced = false;
          await emit(event, context.abortSignal, payload => { event.payload = payload; replaced = true; });
          return replaced ? { payload: event.payload } : undefined;
        },
        async onRunEnd(_end, api, context) {
          running = false;
          forced = undefined;
          requests.runEnded();
          runs.end(providerSessionId);
          await settleCompaction(api, context);
        },
      }),
      hook(CompactionTask, {
        async beforeCompact({ reason, messages, firstKept, instructions }, api, context) {
          const { items: [newest] } = await api.entries({}, 1, undefined, context);
          let result: SessionBeforeCompactResult | undefined;
          const preparation = (name: string) => { for (const { source, extension } of plugins) if (extension.handlers.has('session_before_compact')) unsupported(source, `preparation.${name}`); };
          await emit<SessionBeforeCompactResult>({
            type: 'session_before_compact', reason, willRetry: reason === 'overflow', signal: context.abortSignal, branchEntries: branch(), ...(instructions === undefined ? {} : { customInstructions: instructions }),
            preparation: guarded({ firstKeptEntryId: String(firstKept), messagesToSummarize: [...messages], turnPrefixMessages: [], isSplitTurn: false }, preparation),
          }, context.abortSignal, (next, source) => {
            if (next.compaction && next.compaction.firstKeptEntryId !== String(firstKept)) once(`${source.name} returns another first kept entry of a compaction. koa cannot use it: durable chooses the entry before a plugin hears of the compaction.`);
            else result = next;
            if (next.compaction?.details !== undefined) unsupported(source, 'details of a compaction');
            return next.cancel;
          });
          if (result?.cancel) return { kind: 'decline' };
          compaction = { taskId: api.taskId, reason, after: newest?.id ?? firstKept, fromExtension: result?.compaction !== undefined, tokensBefore: usage?.tokens ?? 0 };
          return result?.compaction ? { kind: 'summary', summary: result.compaction.summary } : undefined;
        },
      }),
    ],
  });
  const shape = () => json([connecting(), [...definitions().values()].map(({ definition: { name, label, description, parameters, exposure, promptSnippet, promptGuidelines, namespace, defaultActive } }) => ({ name, label, description, parameters, exposure, promptSnippet, promptGuidelines, namespace, defaultActive }))]);
  let extension = build(), declared = shape();
  const changed = () => {
    if (state.type === 'live') for (const { source, definition: { name, namespace } } of definitions().values()) if (namespace?.aliases?.length) once(`${source.name}: the namespace of ${name} has aliases. koa cannot use them: a namespace of durable has one name.`);
    const next = shape();
    if (isDeepStrictEqual(next, declared)) return;
    declared = next;
    extension = build();
    for (const listener of listeners) listener(extension);
  };

  // As pi, commands of one name get a number.
  const pluginCommands = () => {
    const all = plugins.flatMap(({ source, extension }) => [...extension.commands.values()].map(command => ({ source, command })));
    return all.map((item, index) => {
      const same = (list: typeof all) => list.filter(({ command }) => command.name === item.command.name).length;
      return { ...item, invocation: same(all) > 1 ? `${item.command.name}:${same(all.slice(0, index)) + 1}` : item.command.name };
    });
  };

  const sendUserMessage = async (session: Session, content: Content, options: Parameters<ReplacedSessionContext['sendUserMessage']>[1]): Promise<void> => {
    const images = typeof content === 'string' ? [] : content.filter(block => block.type === 'image');
    await session.submit({ id: mintId(), type: 'user', mode: options?.deliverAs ?? 'prompt', text: contentText(content, '\n'), images, ...(options?.expandPromptTemplates ? {} : { literal: true as const }) });
  };
  const sendMessage = async (session: Session, { customType, content = '', display, details }: Parameters<ReplacedSessionContext['sendMessage']>[0], options: Parameters<ReplacedSessionContext['sendMessage']>[1]): Promise<void> => {
    const value = json(details), deliverAs = options?.deliverAs ?? 'steer';
    if (deliverAs === 'nextTurn' || (session.working ? options?.triggerTurn === false : !options?.triggerTurn)) await session.append(customType, value ?? null, content, display);
    else await session.submit({ id: mintId(), type: 'custom', mode: session.working ? deliverAs : 'prompt', customType, content, display, ...(value === undefined ? {} : { details: value }) });
  };

  const actions = (source: Source): Partial<ExtensionRuntime> => {
    const tools = () => plugins.flatMap(({ extension }) => [...extension.tools.values()]);
    const hostTools = () => state.type !== 'live' ? [] : state.session.tools.filter(({ name }) => !definitions().has(name)).map(({ name, description, parameters, deferred }) => ({
      name, description, parameters, exposure: deferred ? 'deferred' as const : 'direct' as const, sourceInfo: sdk.pi.createSyntheticSourceInfo(`builtin:${name}`, { source: 'builtin' }),
    }));
    return {
      sendUserMessage: (content, options) => act(source, 'pi.sendUserMessage', session => sendUserMessage(session, content, options)),
      sendMessage: (message, options) => act(source, 'pi.sendMessage', session => sendMessage(session, message, options)),
      appendEntry(customType, data) {
        act(source, 'pi.appendEntry', () => save(customType, data));
      },
      // Session.usage() counts what is in the usage of durable.
      appendUsage(spent) {
        act(source, 'pi.appendUsage', async ({ harness }) => {
          const { provider, model, usage } = spent, conversation = conversationId;
          if (conversation === undefined) throw new Error('The session has no conversation.');
          await harness.commit(tx => recordUsage(tx, conversation, 'models', `${provider}/${model}`, usage), BACKGROUND_CONTEXT);
          await save(USAGE, spent);
        });
      },
      setLabel: (targetId, label) => act(source, 'pi.setLabel', () => save(LABEL, { targetId, label })),
      setModel: async next => {
        if (!plan.modelRegistry.hasConfiguredAuth(next)) return false;
        return live(source, 'pi.setModel', Promise.resolve(false), async session => { await session.setModel(next); return true; });
      },
      getThinkingLevel: () => level(source, 'pi.getThinkingLevel'),
      setThinkingLevel: level => act(source, 'pi.setThinkingLevel', session => session.setThinking(level)),
      setSessionName: name => act(source, 'pi.setSessionName', session => session.setName(name)),
      getSessionName: () => state.type === 'live' ? state.session.store.facts().name : undefined,
      getSettings: () => plan.settings.getSettings(),
      getAllTools: () => [...hostTools(), ...tools().map(({ definition: { name, description, parameters, outputSchema, promptGuidelines, reachesTools, namespace, annotations, exposure = 'direct' }, sourceInfo }) => ({ ...(namespace ? { namespace } : {}), ...(annotations ? { annotations } : {}), name, description, parameters, outputSchema, promptGuidelines, reachesTools, exposure, sourceInfo }))],
      getActiveTools: () => state.type === 'live' ? state.session.tools.flatMap(({ name, active }) => active ? [name] : []) : [],
      setActiveTools: names => act(source, 'pi.setActiveTools', session => session.setActiveTools(names)),
      getCommands() {
        const { prompts, skills }: Pick<Session, 'prompts' | 'skills'> = state.type === 'live' ? state.session : { prompts: [], skills: [] };
        return [
          ...pluginCommands().map(({ invocation, command: { description, sourceInfo } }) => ({ name: invocation, description, source: 'extension' as const, sourceInfo })),
          ...prompts.map(({ name, description, sourceInfo }) => ({ name, description, source: 'prompt' as const, sourceInfo })),
          ...skills.map(({ name, description, sourceInfo }) => ({ name: `skill:${name}`, description, source: 'skill' as const, sourceInfo })),
        ];
      },
      refreshTools: changed,
      // pi names an event of the bus events:<channel>.
      reportError: ({ event, error }) => failed(source, event.replace(/^events:/, 'the event '), error),
    };
  };

  const instantiate = async (): Promise<Plugin[]> => {
    const made: Plugin[] = [];
    for (const source of plan.loaded) {
      const runtime = sdk.loader.createExtensionRuntime(), register = await providerActions(sdk, source.providers);
      const fresh = (id: string) => !source.providers.has(id);
      Object.assign(runtime, register, {
        mcpServers: servers, pendingNamespaces: namespaces,
        createContext: () => contextFor(source, undefined),
        // The template registered the model for all agents. Its router here is that of this agent.
        registerVirtualModel(definition) {
          const key = routerKey(definition.provider, definition.id);
          requests.routers.set(key, definition.route);
          if (!source.virtual.has(key)) { registerRouter(plan.models, definition); source.virtual.add(key); }
        },
        unregisterVirtualModel(provider, id) {
          const key = routerKey(provider, id);
          requests.routers.delete(key);
          if (source.virtual.delete(key)) plan.models.unregisterVirtualModel(provider, id);
        },
        // The provider of the template serves all agents.
        registerProvider: (id, config) => { if (fresh(id)) register.registerProvider(id, config); },
        registerNativeProvider: provider => { if (fresh(provider.id)) register.registerNativeProvider(provider); },
      } satisfies Partial<ExtensionRuntime>);
      try {
        const extension = await sdk.loader.loadExtensionFromFactory(source.factory, plan.cwd, bus, runtime, source.path);
        Object.assign(runtime, register, actions(source));
        made.push({ source, extension });
      } catch (error) { failed(source, 'load', error); }
    }
    return made;
  };

  const readHistory = async ({ store }: Session) => {
    const ids = new Set((await store.items()).flatMap(({ kind, entry }) => kind === 'user' || kind === 'assistant' ? [entry] : []));
    const older = (await Promise.all([store.custom(), store.entries([...ids].slice(-HISTORY))])).flat().sort((a, b) => Number(a.id) - Number(b.id));
    const newer = [...history.values()];
    history.clear();
    passing.length = 0;
    for (const entry of [...older, ...newer]) remember(entry);
  };
  const readProviderSession = async ({ store, harness }: Session): Promise<string> => {
    const conversation = await store.conversation() ?? (await harness.root(BACKGROUND_CONTEXT)).id;
    if (!isConversation(conversation)) throw new Error(`${conversation} is not the id of a conversation.`);
    conversationId = conversation;
    return harness.commit(async tx => (await tx.doc(ProviderDoc, conversation)).sessionId, BACKGROUND_CONTEXT);
  };

  const cancelled = async (event: { type: 'session_before_switch' | 'session_before_fork'; [key: string]: unknown }): Promise<boolean> => {
    let cancel = false;
    await emit<{ cancel?: boolean }>(event, undefined, result => cancel = result.cancel === true);
    return cancel;
  };

  const bound: Bound = {
    models: requests.models,
    get extensions() { return [extension]; },
    onExtension(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    get commands(): Command[] {
      return pluginCommands().map(({ source, invocation, command: { name, description = '' } }) => {
        const current = (): RegisteredCommand | undefined => plugins.find(plugin => plugin.source === source)?.extension.commands.get(name);
        return {
          name: invocation, description,
          async complete(prefix) {
            return (await current()?.getArgumentCompletions?.(prefix) ?? []).map(({ value, label, description }) => ({ value, label, ...(description ? { description } : {}) }));
          },
          async run(args, dialogs) {
            try { await current()?.handler(args, contextFor<ExtensionCommandContext>(source, undefined, dialogs, commandActions(source))); }
            catch (error) { dialogs.notify(`${source.name}: /${name}: ${errorText(error)}`, 'error'); }
          },
        };
      });
    },
    async start(reason) {
      const session = plan.session();
      state = { type: 'live', session };
      model = session.model;
      thinking = session.thinking;
      plan.agentServers.add(servers);
      servers.setChangeListener(() => {
        plan.serversChanged();
        if (greeted) void emit({ type: 'mcp_servers_change', servers: servers.list() }, undefined);
      });
      let started = () => {}, events = new Promise<void>(resolve => { started = resolve; });
      unsubscribe = session.subscribe(event => {
        if (event.type === 'entry') {
          const { entry } = event;
          if (!remember(entry)) return;
          if (entry.type === 'compaction') compacted = entry;
          if (entry.type === 'compaction' || (entry.type === 'message' && entry.message.role === 'assistant')) void refreshUsage(session).catch(() => {});
        }
        events = events.then(() => observe(event));
      });
      [providerSessionId] = await Promise.all([readProviderSession(session), readHistory(session), refreshUsage(session)]);
      const stored = [...history.values()].flatMap(entry => entry.type === 'custom' && entry.customType === ROUTER && isRecord(entry.data) ? [entry.data] : []);
      const answer = [...history.values()].findLast(entry => entry.type === 'message' && entry.message.role === 'assistant' && Boolean(entry.message.model));
      requests.restore(stored.map(({ provider, modelId, state }) => ({ provider: String(provider), modelId: String(modelId), state })), answer?.type === 'message' && answer.message.role === 'assistant' ? answer.message : undefined);
      const patterns = plan.settings.getEnabledModels();
      if (patterns?.length) scoped = (await sdk.pi.resolveModelScopeWithDiagnostics(patterns, plan.models, { signal: AbortSignal.timeout(SCOPE_MS) })).scopedModels;
      plugins = await instantiate();
      greeted = true;
      await emit({ type: 'session_start', reason }, undefined);
      changed();
      for (const { source, extension } of plugins) if (extension !== source.template) for (const text of refusedEvents(source.name, extension)) if (!source.problems.some(({ message }) => message === text)) once(text);
      started();
    },
    async resources(reason) {
      const skillPaths: string[] = [], promptPaths: string[] = [];
      await emit<ResourcesDiscoverResult>({ type: 'resources_discover', cwd: plan.cwd, reason }, undefined, result => {
        const absolute = (paths: string[] = []) => paths.map(name => resolve(plan.cwd, name.replace(/^~(?=\/|$)/, homedir())));
        skillPaths.push(...absolute(result.skillPaths));
        promptPaths.push(...absolute(result.promptPaths));
      });
      return { skillPaths, promptPaths };
    },
    beforePrompt: ({ prompt, images }) => beforeRun(prompt, images),
    async beforeSwitch(event) {
      if (await cancelled({ type: 'session_before_switch', ...event })) return false;
      next = event;
      return true;
    },
    async beforeFork(event) {
      if (await cancelled({ type: 'session_before_fork', ...event })) return false;
      next = { reason: 'fork' };
      return true;
    },
    async input(event) {
      let { text, images } = event, handled = false;
      const next = { type: 'input' as const, ...event };
      await emit<InputEventResult>(next, undefined, result => {
        if (result.action === 'handled') return handled = true;
        if (result.action === 'transform') Object.assign(next, { text: text = result.text, images: images = result.images ?? images });
      });
      if (handled) return { action: 'handled' };
      return text === event.text && images === event.images ? { action: 'continue' } : { action: 'transform', text, ...(images ? { images } : {}) };
    },
    async userBash(event) {
      let answer: UserBashEventResult | undefined, refusal: unknown;
      await emit<UserBashEventResult>({ type: 'user_bash', ...event }, undefined, (result, source) => {
        if (!result.operations === !result.result) throw new Error(`${source.name} gave no valid result for user_bash.`);
        answer = result;
        return true;
      }, (source, error) => { refusal = new Error(`${source.name}: ${errorText(error)}`); return true; });
      if (refusal) throw refusal;
      return answer;
    },
    async cacheWarming(event) {
      let { action } = event;
      await emit<CacheWarmingDecisionEventResult>({ ...event }, undefined, result => { action = result.action ?? action; });
      return action;
    },
    annotate(markdown) {
      if (state.type !== 'live') return undefined;
      let answered: Promise<unknown[]> | undefined;
      bus.emit('annotate-markdown', { markdown, answer(annotations: Promise<unknown[]>) { answered ??= annotations; } });
      return answered;
    },
    async shutdown(reason) {
      if (state.type !== 'live') return;
      unsubscribe();
      state = { type: 'closed' };
      try { if (greeted) await Promise.race([emit({ type: 'session_shutdown', ...(reason === 'switch' ? next : { reason: SHUTDOWN[reason] }) }, undefined), timers.setTimeout(SHUTDOWN_MS, undefined, { ref: false })]); }
      finally {
        runs.end(providerSessionId);
        servers.setChangeListener(undefined);
        plan.agentServers.delete(servers);
        plan.serversChanged();
      }
    },
  };
  replaced.set(bound, path => {
    const source = plugins.find(({ source }) => source.path === path)?.source;
    if (!source) throw new Error('The new session does not have this plugin.');
    const closed = () => Promise.reject(new Error('The session is closed.'));
    return contextFor<ReplacedSessionContext>(source, undefined, ui, {
      ...commandActions(source),
      sendMessage: (message, options) => live(source, 'ctx.sendMessage', closed, session => () => sendMessage(session, message, options))(),
      sendUserMessage: (content, options) => live(source, 'ctx.sendUserMessage', closed, session => () => sendUserMessage(session, content, options))(),
    });
  });
  return bound;
}

function custom(customType: string, data: JsonValue, id: string): SessionEntry {
  return { type: 'custom', customType, data, id, parentId: null, timestamp: new Date().toISOString() };
}
