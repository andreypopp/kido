import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { createRequire } from 'node:module';
import timers from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ExtensionContext, ExtensionFactory, ExtensionRuntime } from '@earendil-works/pi-coding-agent';
import { defineExtension, ProviderDoc, section, type ConversationId, type Extension } from '@earendil-works/pi-durable';
import { createRuns } from './koa-bridge.ts';
import type { Bound, CloseReason, Dirs, LoadPlugins, Memory, Plugins, Problem, Session } from './koa-contract.ts';
import { createActions, createCommands } from './koa-extensions-commands.ts';
import { createCompaction } from './koa-extensions-compaction.ts';
import { createContexts, createHistory, createLink, createNotices, guarded, json, type AgentPlan, type Contexts, type Link, type Notices, type PiExtension, type Plugin, type Source } from './koa-extensions-context.ts';
import { cancelled, createAnswers, createSessionEvents, refusedEvents } from './koa-extensions-events.ts';
import { createPrompt, createRequests } from './koa-extensions-requests.ts';
import { createTools, type StartServers, type Tools } from './koa-extensions-tools.ts';
import { registerRouter, routerKey } from './koa-requests.ts';
import { koaSettings, loadSdk, piCommand, programName, shellCommand, type Sdk } from './koa-sdk.ts';
import { errorText, isRecord, mintId } from './text.ts';

const SHUTDOWN_MS = 5000, SCOPE_MS = 15_000;
const SHUTDOWN: Record<Exclude<CloseReason, 'switch'>, 'quit' | 'reload'> = { stop: 'quit', quit: 'quit', reload: 'reload', lost: 'reload' };
const OWN = new Set(['pi-idle-compact', 'pi-minimalist']);
const QUESTIONS = '@andreypopp/pi-infer-questions', MEMORY = 'pi-observational-memory';

const runs = createRuns();
const sources = new Map<string, Promise<Source | Problem>>();
const imports = new Map<string, Promise<unknown>>();
const streaming = new Set<string>();

function manifest(directory: string): Record<string, unknown> | undefined {
  const file = join(directory, 'package.json');
  const parsed: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  return isRecord(parsed) ? parsed : undefined;
}

// The entries of a package for koa, or undefined.
function koaEntries(directory: string): string[] | undefined {
  const koa = manifest(directory)?.koa;
  return isRecord(koa) && Array.isArray(koa.extensions) ? koa.extensions.map(entry => join(directory, String(entry))) : undefined;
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
const isConversation = (id: number): id is ConversationId => Number.isSafeInteger(id);

// Only pi's loader has the jiti with pi's aliases, and it calls each default export as a factory.
// jiti caches by path and text. A file that stays keeps its cache, and jiti then does not load babel.
async function importWithPi(sdk: Sdk, path: string, { cache }: Dirs): Promise<unknown> {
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

function importDefault(sdk: Sdk, path: string, dirs: Dirs): Promise<unknown> {
  const pending = imports.get(path) ?? importWithPi(sdk, path, dirs);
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

async function loadSource(sdk: Sdk, path: string, { dirs, cwd }: Pick<Parameters<LoadPlugins>[0], 'dirs' | 'cwd'>, builtIn?: ExtensionFactory): Promise<Source | Problem> {
  const name = nameOf(path), bus = sdk.pi.createEventBus(), channels = new Set<string>(), providers = new Set<string>(), virtual = new Set<string>();
  const runtime = sdk.loader.createExtensionRuntime(), models = await sdk.modelRuntime();
  try {
    Object.assign(runtime, await providerActions(sdk, providers), {
      // For a request that no agent makes, such as one of the memory.
      createContext: () => guarded<ExtensionContext>({ cwd, hasUI: false, mode: 'rpc', modelRegistry: new sdk.pi.ModelRegistry(models) }, () => {}),
      registerVirtualModel(definition) { registerRouter(models, definition); virtual.add(routerKey(definition.provider, definition.id)); },
      unregisterVirtualModel(provider, id) { models.unregisterVirtualModel(provider, id); virtual.delete(routerKey(provider, id)); },
    } satisfies Partial<ExtensionRuntime>);
    const factory = builtIn ?? await importDefault(sdk, path, dirs);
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

// A path of the user is not a package to install. koa installs only for all projects.
const toInstall = (dirs: Dirs, { source, scope }: { source: string; scope: 'user' | 'project' }): string =>
  /^(?:npm|git|https?|ssh):/.test(source) ? ` To install it: ${scope === 'project' ? piCommand(dirs, 'install', '-l', source) : shellCommand(programName, 'install', source)}` : '';

// For a source that is not installed, so it has no package.json that gives the name.
const namesMemory = (source: string): boolean => /^npm:pi-observational-memory(@|$)|^(git|https?|ssh):.*[/:]pi-observational-memory(\.git)?\/?([@#]|$)/.test(source);
const skipped = (what: string): string => `The memory is a part of koa, so koa does not load ${what}.`;
const skippedPackage = ({ source, scope }: { source: string; scope: string }): string => scope === 'project' ? skipped(`${source} of the settings of this project`)
  : `${skipped(`${source} of your settings`)} To remove it: ${shellCommand(programName, 'remove', source)}`;

async function loadSources(sdk: Sdk, plan: Parameters<LoadPlugins>[0]): Promise<{ loaded: Source[]; durable: string[]; problems: Problem[]; notices: string[] }> {
  const { dirs, cwd } = plan, settings = sdk.settings(plan), problems: Problem[] = [], paths: string[] = [], durable = new Set<string>(), notices = new Set<string>();
  const manager = new sdk.pi.DefaultPackageManager({ cwd, agentDir: dirs.config, settingsManager: settings, builtinExtensions: ['llama.cpp'] });
  // The other built-in extensions of pi are in durable or in koa-mcp.ts.
  const llama: unknown = sdk.builtInExtensions.find(({ name }) => name === 'llama.cpp');
  // pi does not ask about a local path, or about any package with PI_OFFLINE.
  const configured = manager.listConfiguredPackages(), absent = configured.filter(({ installedPath }) => !installedPath);
  for (const found of absent) if (namesMemory(found.source)) notices.add(skippedPackage(found)); else problems.push({ path: found.source, message: `The package ${found.source} that the settings name is not installed. koa does not load it.${toInstall(dirs, found)}` });
  const { extensions } = await manager.resolve(async source => {
    const found = configured.find(one => one.source === source);
    if (found && namesMemory(source)) notices.add(skippedPackage(found));
    else if (!absent.some(one => one.source === source)) problems.push({ path: source, message: `The version of ${source} that the settings name is not installed. koa does not load it.${found ? toInstall(dirs, found) : ''}` });
    return 'skip';
  });
  // With PI_OFFLINE, pi loads another version than the one that the settings name, and does not say so.
  if (sdk.offline()) for (const found of configured) {
    const { source, installedPath } = found, wanted = /^npm:@?[^@]+@(\d[\w.+-]*)$/.exec(source)?.[1], version = installedPath && manifest(installedPath)?.version;
    if (!wanted || !version || version === wanted) continue;
    if (namesMemory(source)) notices.add(skippedPackage(found)); else problems.push({ path: source, message: `The settings name ${source}, but version ${version} is installed. koa loads that version, because PI_OFFLINE is set.${toInstall(dirs, found)}` });
  }
  for (const { path, enabled, metadata } of extensions) {
    const name = nameOf(path), { packageRoot } = metadata, entries = packageRoot ? koaEntries(packageRoot) : undefined;
    if (!enabled || OWN.has(name)) continue;
    if ((packageRoot ? manifest(packageRoot)?.name : name) === MEMORY) notices.add(metadata.origin === 'package' ? skippedPackage(metadata) : skipped(path));
    else if (entries) for (const entry of entries) durable.add(entry);
    else paths.push(path);
  }
  // The last one, so that a memory of the settings wins. It is beside pi: koapp runs a checkout from its cache, which has no node_modules.
  if (koaSettings(settings).memory !== false) for (const entry of koaEntries(dirname(createRequire(join(sdk.pi.getPackageDir(), 'package.json')).resolve(`${MEMORY}/package.json`))) ?? []) durable.add(entry);
  const loaded: Source[] = [];
  for (const path of paths) {
    const pending = sources.get(path) ?? loadSource(sdk, path, plan, path === 'builtin:llama.cpp' && isRecord(llama) && isFunction<ExtensionFactory>(llama.factory) ? llama.factory : undefined);
    sources.set(path, pending);
    const source = await pending;
    if ('template' in source) { loaded.push(source); problems.push(...source.problems); } else problems.push(source);
  }
  return { loaded, durable: [...durable], problems, notices: [...notices] };
}

export async function userExtensions(sdk: Sdk, plan: { dirs: Dirs; cwd: string }): Promise<PiExtension[]> {
  return (await loadSources(sdk, { ...plan, trusted: false })).loaded.map(({ template }) => template);
}

export async function loadPlugins(plan: Parameters<LoadPlugins>[0]): Promise<Plugins> {
  const sdk = await loadSdk(), models = await sdk.modelRuntime(), modelRegistry = new sdk.pi.ModelRegistry(models), settings = sdk.settings(plan);
  const { loaded, durable, problems, notices } = await loadSources(sdk, plan);
  let memory: Memory | undefined;
  for (const path of durable) {
    if (memory) break;
    try {
      const value = await importDefault(sdk, path, plan.dirs);
      if (!isFunction<Memory>(value)) throw new Error('The file has no default export that is a function.');
      memory = value;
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
    models, problems, notices, memory,
    mcpServers: {
      list: () => listed,
      onChange(listener) { serverListeners.add(listener); return () => { serverListeners.delete(listener); }; },
      onCall(start) { startServers = start; return () => { if (startServers === start) startServers = undefined; }; },
    },
    bind: agent => bind(sdk, { ...agent, models, modelRegistry, settings, trusted: plan.trusted, loaded, agentServers, serversChanged, startServers: async (tool, signal) => startServers?.(tool, signal) }),
  };
}

// The one extension of durable with the tools, sections and hooks of all plugins of an agent. A change of the tools makes a new one.
function createInstalled({ ui, link, notices: { once }, tools: { definitions, registrations }, sections, hooks }: {
  ui: AgentPlan['ui']; link: Link; notices: Notices; tools: Tools; sections: NonNullable<Extension['sections']>; hooks: NonNullable<Extension['hooks']>;
}) {
  const listeners = new Set<(extension: Extension) => void>();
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
  const connecting = () => [...namespaces.values()].map(({ namespace: { name, description = '', instructions } }) => ({ name, description, ...(instructions ? { instructions } : {}), pending: true }));
  const build = (): Extension => defineExtension({
    name: 'pi-extensions', namespaces: connecting(),
    tools: registrations(), sections, hooks,
  });
  const shape = () => json([connecting(), [...definitions().values()].map(({ definition: { name, label, description, parameters, exposure, promptSnippet, promptGuidelines, namespace, defaultActive } }) => ({ name, label, description, parameters, exposure, promptSnippet, promptGuidelines, namespace, defaultActive }))]);
  let extension = build(), declared = shape();
  const changed = () => {
    if (link.state.type === 'live') for (const { source, definition: { name, namespace } } of definitions().values()) if (namespace?.aliases?.length) once(`${source.name}: the namespace of ${name} has aliases. koa cannot use them: a namespace of durable has one name.`);
    const next = shape();
    if (isDeepStrictEqual(next, declared)) return;
    declared = next;
    extension = build();
    for (const listener of listeners) listener(extension);
  };

  return { namespaces, changed, extension: () => extension, onExtension(listener: (extension: Extension) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; } };
}

// The second call of each factory: the instances of one agent.
async function instantiate(sdk: Sdk, { plan, bus, servers, namespaces, routers, contextFor, actions, failed }: {
  plan: Pick<AgentPlan, 'cwd' | 'models'> & { loaded: readonly Source[] }; bus: ReturnType<Sdk['pi']['createEventBus']>; servers: ExtensionRuntime['mcpServers']; namespaces: ExtensionRuntime['pendingNamespaces'];
  routers: ReturnType<typeof createRequests>['routers']; contextFor: Contexts['contextFor']; actions: ReturnType<typeof createActions>; failed: Notices['failed'];
}): Promise<Plugin[]> {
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
        routers.set(key, definition.route);
        if (!source.virtual.has(key)) { registerRouter(plan.models, definition); source.virtual.add(key); }
      },
      unregisterVirtualModel(provider, id) {
        const key = routerKey(provider, id);
        routers.delete(key);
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
}

async function readProviderSession({ store, harness }: Session, link: Link): Promise<string> {
  const conversation = await store.conversation() ?? (await harness.root(BACKGROUND_CONTEXT)).id;
  if (!isConversation(conversation)) throw new Error(`${conversation} is not the id of a conversation.`);
  link.conversationId = conversation;
  return harness.commit(async tx => (await tx.doc(ProviderDoc, conversation)).sessionId, BACKGROUND_CONTEXT);
}

function bind(sdk: Sdk, plan: AgentPlan & {
  loaded: readonly Source[];
  agentServers: Set<ExtensionRuntime['mcpServers']>; serversChanged(): void; startServers: StartServers;
}): Bound {
  const { ui } = plan, bus = sdk.pi.createEventBus(), servers: ExtensionRuntime['mcpServers'] = sdk.loader.createExtensionRuntime().mcpServers;
  let loaded: readonly Plugin[] = plan.loaded.map(source => ({ source, extension: source.template }));
  let providerSessionId = '', greeted = false, unsubscribe = () => {};
  // What a close with 'switch' tells the plugins: the last replacement that they did not cancel.
  let next: { reason: 'new' | 'resume' | 'fork'; targetSessionFile?: string } = { reason: 'resume' };
  const plugins = () => loaded, endRun = () => runs.end(providerSessionId);
  const notices = createNotices(ui), link = createLink(notices), history = createHistory(plan, link), { save, entries, branch } = history;
  const contexts = createContexts(sdk, {
    plan, plugins, link, branch, notices, systemPrompt: source => prompt.text(source),
    sessionId: source => [...source.providers].some(id => streaming.has(id)) ? providerSessionId : plan.id,
  }), { contextFor, emit } = contexts;
  const prompt = createPrompt({ plugins, link, emit, notices });
  const compaction = createCompaction({ plugins, branch, notices, emit, tokens: contexts.tokens });
  const events = createSessionEvents({ plugins, link, entries, save, notices, emit, compaction });
  const tools = createTools({ plugins, link, notices, contextFor, emit, startServers: plan.startServers });
  const requests = createRequests(plan.models, { plugins, entries, save, notices, emit, prompt, presented: tools.presented, compaction, endRun });
  const installed = createInstalled({ ui, link, notices, tools, sections: [section('extensions', prompt.renderSection)], hooks: [tools.calls, requests.generations, compaction.summaries] });
  const commands = createCommands({ plugins, plan, link, notices, contextFor });
  const actions = createActions(sdk, { plugins, plan, link, save, notices, definitions: tools.definitions, named: commands.named, changed: installed.changed });

  const bound: Bound = {
    models: requests.models,
    get extensions() { return [installed.extension()]; },
    onExtension: installed.onExtension,
    get commands() { return commands.commands(); },
    async start(reason) {
      const session = plan.session();
      link.state = { type: 'live', session };
      contexts.opened(session);
      events.opened(session);
      plan.agentServers.add(servers);
      servers.setChangeListener(() => {
        plan.serversChanged();
        if (greeted) void emit({ type: 'mcp_servers_change', servers: servers.list() }, undefined);
      });
      let started = () => {}, observed = new Promise<void>(resolve => { started = resolve; });
      unsubscribe = session.subscribe(event => {
        if (event.type === 'entry') {
          if (!history.remember(event.entry)) return;
          contexts.stored(event.entry, session);
        }
        observed = observed.then(() => events.observe(event));
      });
      [providerSessionId] = await Promise.all([readProviderSession(session, link), history.read(session), contexts.refreshUsage(session)]);
      requests.restore();
      const patterns = plan.settings.getEnabledModels();
      if (patterns?.length) contexts.scope((await sdk.pi.resolveModelScopeWithDiagnostics(patterns, plan.models, { signal: AbortSignal.timeout(SCOPE_MS) })).scopedModels);
      loaded = await instantiate(sdk, { plan, bus, servers, namespaces: installed.namespaces, routers: requests.routers, contextFor, actions, failed: notices.failed });
      greeted = true;
      await emit({ type: 'session_start', reason }, undefined);
      installed.changed();
      for (const { source, extension } of loaded) if (extension !== source.template) for (const text of refusedEvents(source.name, extension)) if (!source.problems.some(({ message }) => message === text)) notices.once(text);
      started();
    },
    ...createAnswers(emit, plan.cwd),
    beforePrompt: ({ prompt: text, images }) => prompt.beforeRun(text, images),
    async beforeSwitch(event) {
      if (await cancelled(emit, { type: 'session_before_switch', ...event })) return false;
      next = event;
      return true;
    },
    async beforeFork(event) {
      if (await cancelled(emit, { type: 'session_before_fork', ...event })) return false;
      next = { reason: 'fork' };
      return true;
    },
    annotate(markdown) {
      if (link.state.type !== 'live') return undefined;
      let answered: Promise<unknown[]> | undefined;
      bus.emit('annotate-markdown', { markdown, answer(annotations: Promise<unknown[]>) { answered ??= annotations; } });
      return answered;
    },
    async shutdown(reason) {
      if (link.state.type !== 'live') return;
      unsubscribe();
      link.state = { type: 'closed' };
      try { if (greeted) await Promise.race([emit({ type: 'session_shutdown', ...(reason === 'switch' ? next : { reason: SHUTDOWN[reason] }) }, undefined), timers.setTimeout(SHUTDOWN_MS, undefined, { ref: false })]); }
      finally {
        endRun();
        servers.setChangeListener(undefined);
        plan.agentServers.delete(servers);
        plan.serversChanged();
      }
    },
  };
  commands.follow(bound);
  return bound;
}
