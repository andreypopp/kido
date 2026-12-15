import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionRuntime, Args, ExtensionUIContext, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Sdk } from "./koa-sdk.ts";
import { agentExtension, createJobs, type BackgroundJob, type Jobs, type JobSink } from "./koa-agent.ts";
import { sessionDir } from "./koa-session-dir.ts";
import type { AgentView, TopicModels } from "./koa-view.ts";
import { openInbox, type Inbox } from "./koa-inbox.ts";
import type { SessionRow, SessionScope } from "./koa-records.ts";
import type { AgentEnd, JobPlace, InProcessMessage, TopicId, RootSelection } from "./records.ts";
import type { AgentRow } from "./agents.ts";
import { errorText, isRecord, contentText } from "./text.ts";
import { createPublisher, deriveRecords, jobRecord, liveRecords, lookupTopicAddress } from "./koa-status.ts";
import { findOnPath } from "./runtime-exec.ts";
import { hasTopic, resolveTopic, type Small } from './koa-topics.ts';
import type { CompletionContext } from "./completion-context.ts";

export type Dialogs = Pick<ExtensionUIContext, "select" | "input" | "confirm" | "editor" | "notify" | "setStatus" | "setEditorText">;

function uiContext(sdk: Sdk, dialogs: Dialogs): ExtensionUIContext {
  const nothing = () => {};
  return {
    ...dialogs,
    onTerminalInput: () => nothing,
    setWorkingMessage: nothing, setWorkingVisible: nothing, setWorkingIndicator: nothing, setHiddenThinkingLabel: nothing,
    setWidget: nothing, setFooter: nothing, setHeader: nothing, setTitle: nothing, addAutocompleteProvider: nothing, setEditorComponent: nothing,
    setToolsExpanded: nothing,
    pasteToEditor: text => dialogs.setEditorText(text),
    custom: () => Promise.reject(new Error("custom components are not available in koa")),
    getEditorText: () => "",
    getEditorComponent: () => undefined,
    theme: sdk.theme,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "Theme switching is not supported in koa" }),
    getToolsExpanded: () => false,
  };
}

type HostFacts = { pane: string | null; ko: string | null; insideKo: boolean; runtime: string | undefined; place: JobPlace };

export function hostFacts(env: NodeJS.ProcessEnv): HostFacts {
  const ko = findOnPath("ko", env.PATH);
  const name = env.SSH_CONNECTION ? hostname() : "";
  return { pane: env.KO_PANE || null, ko, insideKo: !!env.KO_SOCKET && ko !== null, runtime: env.KO_RUNTIME || undefined, place: name ? { type: "remote", host: name } : process.platform === "darwin" ? { type: "mac" } : { type: "machine" } };
}

const MAX_DEPTH = 2;

export type SpawnPlan = {
  id: string;
  name: string;
  cwd: string;
  model: string;
  runtime: string | undefined;
  trusted: string | undefined;
  mode: { kind: "fresh" } | { kind: "continue"; file: string } | { kind: "copy"; file: string };
};

export type Extension = JobSink & {
  completionContext(signal: AbortSignal): Promise<CompletionContext>;
  receive(message: InProcessMessage): Promise<void>;
  scope(maxAgeMs: number, ended?: boolean): Promise<{ ok: boolean; rows: AgentRow[] }>;
  paneScopeLive(): boolean;
  chatMessage(text: string): void;
  markWork(child: string): void;
  childState(child: string): { reported: boolean; text?: string };
  childTopic(child: string): TopicId | undefined;
  receiveReport(child: { session: string; name: string }, text: string, interim: boolean): void;
  markEnded(child: string, cause: AgentEnd): void;
};

export type Agent = {
  readonly id: string;
  readonly parent: Agent | undefined;
  readonly children: Agent[];
  readonly view: AgentView;
  readonly host: AgentHost;
  readonly torn: WeakSet<AgentSession>;
  name: string;
  runtime: AgentSessionRuntime | undefined;
  readonly extension: Extension | undefined;
  stopping: boolean;
  unsubscribe: (() => void) | undefined;
  readonly session: AgentSession;
};

type Relationship = "own" | "peer" | "parent" | "relative";
type Scoped = { agent: Agent; relationship: Relationship };

export type Selection = { type: "root"; agent: Agent; root: RootSelection } | { type: "agent"; agent: Agent } | { type: "job"; agent: Agent; job: BackgroundJob };

export type JobsView = {
  output(job: BackgroundJob): void;
  changed(job: BackgroundJob): void;
};

type Records = Pick<ReturnType<typeof createPublisher>, "active" | "changed" | "drain">;

export type Delivery = { type: 'user'; text: string } | { type: 'custom'; message: Parameters<AgentSession['sendCustomMessage']>[0]; mode: 'steer' | 'followUp' };

export type AgentHost = {
  readonly self: Agent;
  readonly facts: HostFacts;
  readonly browser: boolean;
  readonly pathEditor: boolean;
  readonly trusted: string | undefined;
  readonly records: Records;
  readonly jobs: Jobs;
  deliver(delivery: Delivery, sent: () => void, outcome?: (result: "accepted" | "refused") => void): void;
  extension: Extension | undefined;
  notify(message: string, level?: "info" | "warning" | "error"): void;
  panesChanged(): void;
  scope(): Scoped[];
  find(id: string): Agent | undefined;
  spawn(plan: SpawnPlan): Promise<Agent | { error: string }>;
  stop(agent: Agent): Promise<void>;
  stopDescendants(): Promise<void>;
};

export type Tree = {
  readonly root: Agent;
  readonly records: Records;
  all(): Agent[];
  find(id: string): Agent | undefined;
  byRecord(id: string): Agent | undefined;
  selected(): Agent;
  view(): Selection;
  resolveView(id: string): Selection | undefined;
  resolveRoot(selection: RootSelection): Selection | undefined;
  select(selection: Selection): void;
  changed(): void;
  retry(agent: Agent): Promise<void>;
  stop(agent: Agent, cause: AgentEnd): Promise<void>;
  dispose(): Promise<void>;
  openInbox(): void;
  freeze(): () => void;
  start(args: Args): Promise<void>;
  newSession(): Promise<{ cancelled: boolean }>;
  switchSession(file: string): Promise<{ cancelled: boolean }>;
  list(scope: SessionScope, signal: AbortSignal): Promise<SessionRow[]>;
};

type TreeOptions = {
  sdk: Sdk;
  namingDeadlineMs?: number;
  args: Args;
  cwd: string;
  agentDir: string;
  browser: boolean;
  pathEditor: boolean;
  jobOutput(job: BackgroundJob): void;
  jobChanged(agent: Agent, job: BackgroundJob): void;
  facts: HostFacts;
  makeView(agent: () => Agent, parent: Agent | undefined, name: string | undefined, cwd: string, topics: TopicModels | undefined): AgentView;
  beforeStop(agent: Agent): void;
  changed(): void;
  select(selection: Selection): void;
  shutdown(): void;
  closeRoot(): "ack" | "refuse";
};

async function sessionManagerFor(sdk: Sdk, parsed: Args, cwd: string, dir: string | undefined): Promise<SessionManager> {
  const { SessionManager } = sdk.pi;
  if (parsed.noSession) return SessionManager.inMemory(cwd, parsed.sessionId !== undefined ? { id: parsed.sessionId } : undefined);
  const find = async (arg: string) => {
    if (arg.includes("/") || arg.endsWith(".jsonl")) return resolve(cwd, arg);
    const rows = await SessionManager.list(cwd, dir);
    const row = rows.find(row => row.id === arg) ?? rows.find(row => row.id.startsWith(arg));
    if (!row) throw Error(`No session found matching '${arg}'`);
    return row.path;
  };
  if (parsed.fork) return SessionManager.forkFrom(await find(parsed.fork), cwd, dir, parsed.sessionId !== undefined ? { id: parsed.sessionId } : undefined);
  if (parsed.session) return SessionManager.open(await find(parsed.session), dir, cwd);
  if (parsed.continue) return SessionManager.continueRecent(cwd, dir);
  if (parsed.sessionId) {
    const existing = (await SessionManager.list(cwd, dir)).find(row => row.id === parsed.sessionId);
    if (existing) return SessionManager.open(existing.path, dir, cwd);
  }
  return SessionManager.create(cwd, dir, parsed.sessionId !== undefined ? { id: parsed.sessionId } : undefined);
}

export function alive(agent: Agent, owner: AgentSession): boolean {
  return agent.runtime?.session === owner && !agent.torn.has(owner);
}

export function emittingSettled(session: AgentSession): boolean {
  // pi 1.5.2 agent-session.js:1968 defers a custom message during settled emission and resolves at once.
  const record: unknown = session;
  if (!isRecord(record) || typeof record._isEmittingAgentSettled !== 'boolean') throw new Error('pi changed: _isEmittingAgentSettled is not a boolean');
  return record._isEmittingAgentSettled;
}

type PiMessage = AgentSession['messages'][number];
type QueueMode = 'steer' | 'followUp';
const queueIdentity = Symbol();
const queuedByPi = new WeakSet<PiMessage>();
export const wasQueued = (message: PiMessage) => queuedByPi.has(message);
type QueueOptions = { streamingBehavior?: QueueMode; [queueIdentity]?: (message: PiMessage) => void };

function piQueue(session: AgentSession, mode: QueueMode): readonly PiMessage[] {
  const agent: object = session.agent;
  const key = mode === 'steer' ? 'steeringQueue' : 'followUpQueue';
  const queue: unknown = Object.getOwnPropertyDescriptor(agent, key)?.value;
  if (!isRecord(queue) || !Array.isArray(queue.messages)) throw new Error('pi changed: queue has no messages');
  return queue.messages;
}

export function queuedMessages(session: AgentSession): PiMessage[] {
  return [...piQueue(session, 'steer'), ...piQueue(session, 'followUp')];
}

export function clearPrompts(session: AgentSession, taken: ReadonlySet<PiMessage>) {
  if (!taken.size) return;
  const remaining = (['steer', 'followUp'] as const).map(mode => ({ mode, messages: piQueue(session, mode).filter(message => !taken.has(message)) }));
  session.clearQueue();
  for (const { mode, messages } of remaining) {
    // pi tracks user queue text separately from the agent's message objects.
    const key = mode === 'steer' ? '_steeringMessages' : '_followUpMessages';
    const texts: unknown = Object.getOwnPropertyDescriptor(session, key)?.value;
    if (!Array.isArray(texts)) throw new Error('pi changed: queue has no text list');
    for (const message of messages) {
      if (message.role === 'user') texts.push(contentText(message.content, ''));
      session.agent[mode](message);
      const restored = piQueue(session, mode).at(-1);
      if (restored) queuedByPi.add(restored);
    }
  }
}

let queuePatched = false;
function patchQueue(AgentSession: typeof import("@earendil-works/pi-coding-agent").AgentSession) {
  if (queuePatched) return;
  const prototype = AgentSession.prototype;
  // pi's public steer and followUp methods can queue without calling _queuePrompt.
  for (const [mode, key] of [['steer', '_queueSteer'], ['followUp', '_queueFollowUp']] as const) {
    const enqueue: unknown = Object.getOwnPropertyDescriptor(prototype, key)?.value;
    if (typeof enqueue !== 'function') throw new Error('pi changed: AgentSession has no ' + key);
    Object.defineProperty(prototype, key, { value(this: AgentSession, text: string, images?: ImageContent[]) {
      const before = piQueue(this, mode).at(-1), result = enqueue.call(this, text, images);
      const message = piQueue(this, mode).at(-1);
      if (message && message !== before) queuedByPi.add(message);
      return result;
    } });
  }
  const queuePrompt: unknown = Object.getOwnPropertyDescriptor(prototype, '_queuePrompt')?.value;
  if (typeof queuePrompt !== 'function') throw new Error('pi changed: AgentSession has no _queuePrompt');
  // pi inserts the AgentMessage synchronously inside _queuePrompt, before its first await.
  Object.defineProperty(prototype, '_queuePrompt', { value(this: AgentSession, text: string, images: ImageContent[] | undefined, options: QueueOptions) {
    const mode = options.streamingBehavior, bind = options[queueIdentity];
    const before = mode && bind ? piQueue(this, mode).at(-1) : undefined;
    const result = queuePrompt.call(this, text, images, options);
    if (mode && bind) {
      const queued = piQueue(this, mode).at(-1);
      if (queued && queued !== before) bind(queued);
    }
    return result;
  } });
  queuePatched = true;
}

function childSessionDir(agentDir: string, cwd: string): string {
  // Copies pi's unexported getDefaultSessionDirPath in core/session-manager.js.
  return join(agentDir, "ko-subagents", `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

export function createTree(options: TreeOptions): Tree {
  const { sdk, facts } = options;
  let parsed = options.args;
  const { pi } = sdk;
  patchQueue(pi.AgentSession);
  if (parsed.offline || process.env.PI_OFFLINE) { process.env.PI_OFFLINE = "1"; process.env.PI_SKIP_VERSION_CHECK = "1"; }
  const { agentDir } = options;
  const dir = sessionDir(parsed, options.cwd);
  let records: ReturnType<typeof createPublisher>;
  let modelRuntimeCache: Awaited<ReturnType<typeof pi.ModelRuntime.create>> | undefined;
  const getModelRuntime = async () => modelRuntimeCache ??= await pi.ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), signal: AbortSignal.timeout(15_000) });
  const trustStore = new pi.ProjectTrustStore(agentDir);
  const trustByCwd = new Map<string, boolean>();
  const startupSettings: SettingsManager = pi.SettingsManager.create(options.cwd, agentDir, { projectTrusted: false });
  const global: unknown = startupSettings.getGlobalSettings();
  const koa = isRecord(global) && isRecord(global.koa) ? global.koa : undefined;
  const configured: unknown = koa && isRecord(koa.topics) ? koa.topics.model : undefined;
  const modelName = configured === undefined ? 'openai-codex/gpt-6-luna' : configured;
  const parts = typeof modelName === 'string' ? /^([^/]+)\/(.+)$/.exec(modelName) : null;
  const setting: { type: 'off' } | { type: 'model'; provider: string; id: string } | { type: 'invalid'; value: unknown } = modelName === 'off' ? { type: 'off' } : parts ? { type: 'model', provider: parts[1], id: parts[2] } : { type: 'invalid', value: modelName };
  const selected = setting.type === 'off' ? undefined : setting;
  const small: Small | undefined = selected === undefined ? undefined : { async complete(context, signal) {
    if (selected.type === 'invalid') throw Error(`invalid koa.topics.model: ${JSON.stringify(selected.value)}`);
    const runtime = await getModelRuntime(), model = runtime.getModel(selected.provider, selected.id);
    if (!model) throw Error(`unknown topic model ${selected.provider}/${selected.id}`);
    const reply = await runtime.completeSimple(model, context, { reasoning: 'low', maxRetries: 0, signal });
    signal.throwIfAborted();
    if (reply.stopReason === 'error' || reply.stopReason === 'aborted') throw Error(reply.errorMessage ?? reply.stopReason);
    if (reply.content.some(block => block.type === 'toolCall')) throw Error('Topic model returned a tool call');
    return contentText(reply.content);
  } };
  let topicWarned = false;
  const paths = (values: string[] | undefined) => values?.map(value => sdk.isLocalPath(value) ? sdk.resolvePath(value, options.cwd) : value);
  const reserved = new Map<string, Agent>();
  const plans = new WeakMap<Agent, SpawnPlan>();
  let selection: Selection | undefined;
  let ended = false;
  let frozen: Promise<void> | undefined;
  let inbox: Inbox | undefined;
  let ready: () => void = () => {};
  const started = new Promise<void>(resolveStarted => { ready = resolveStarted; });
  const gate = async () => { await started; while (frozen) await frozen; };

  const all = (): Agent[] => {
    const walk = (agent: Agent): Agent[] => [agent, ...agent.children.flatMap(walk)];
    return root ? walk(root) : [];
  };
  const find = (id: string): Agent | undefined => all().find(agent => agent.runtime !== undefined && !agent.stopping && agent.id === id);
  const jobOwner = (record: string): Agent | undefined => all().find(agent => agent.host.jobs.owns(record));
  const depth = (agent: Agent): number => agent.parent ? depth(agent.parent) + 1 : 0;
  const scopeOf = (self: Agent): Scoped[] => {
    const rows = new Map<Agent, Relationship>();
    const live = (agents: Agent[]) => agents.filter(agent => agent.runtime !== undefined && !agent.stopping);
    for (const child of live(self.children)) rows.set(child, "own");
    if (self.parent) for (const sibling of live(self.parent.children)) if (sibling !== self) rows.set(sibling, "peer");
    let ancestor = self.parent;
    for (let first = true; ancestor; first = false, ancestor = ancestor.parent) {
      rows.set(ancestor, first ? "parent" : "relative");
      if (ancestor.parent) for (const sibling of live(ancestor.parent.children)) if (!rows.has(sibling) && sibling !== self) rows.set(sibling, "relative");
    }
    return [...rows].map(([agent, relationship]) => ({ agent, relationship }));
  };

  const view = (): Selection => {
    selection ??= { type: "root", agent: root, root: { type: "all" } };
    if (selection.type === "root" && selection.root.type === "topic") {
      const topic = resolveTopic(root.view.topics, selection.root.topic);
      if (!hasTopic(root.view.topics, topic)) selection = { type: "root", agent: root, root: { type: "all" } };
      else if (topic !== selection.root.topic) selection = { type: "root", agent: root, root: { type: "topic", topic } };
    }
    return selection;
  };
  const select = (next: Selection): void => {
    selection = next;
    records.changed();
  };
  const resolveRoot = (selection: RootSelection): Selection | undefined => {
    if (selection.type === "all") return { type: "root", agent: root, root: selection };
    const topic = resolveTopic(root.view.topics, selection.topic);
    if (hasTopic(root.view.topics, topic)) return { type: "root", agent: root, root: { type: "topic", topic } };
  };
  const resolveView = (id: string): Selection | undefined => {
    if (id === "" || id === root.id) return { type: "root", agent: root, root: { type: "all" } };
    const topic = lookupTopicAddress(root, view(), id);
    if (topic.type === 'topic') return topic.id ? resolveRoot({ type: 'topic', topic: topic.id }) : undefined;
    const agent = tree.byRecord(id) ?? find(id);
    if (agent) return { type: "agent", agent };
    for (const owner of all()) {
      const job = owner.host.jobs.job(id);
      if (job?.state.type === "running") return { type: "job", agent: owner, job };
    }
  };

  const create = (agent: Agent, role: { kind: "root" } | { kind: "child"; plan: SpawnPlan }): Parameters<typeof pi.createAgentSessionRuntime>[0] => async ({ cwd, agentDir, sessionManager, sessionStartEvent, projectTrustContext }) => {
    const modelRuntime = await getModelRuntime();
    const diagnostics: { type: "info" | "warning" | "error"; message: string }[] = [];
    const cached = trustByCwd.get(cwd);
    const needsTrust = pi.hasTrustRequiringProjectResources(cwd);
    const override = role.kind === "root" ? parsed.projectTrustOverride : undefined;
    const resolveTrust = override === undefined && cached === undefined && needsTrust;
    const projectTrusted = resolveTrust ? false : cached ?? override ?? trustStore.get(cwd) ?? !needsTrust;
    const flags = role.kind === "root" ? parsed.unknownFlags : new Map<string, boolean | string>(role.plan.runtime ? [["runtime", role.plan.runtime]] : []);
    const extensionFactory = { name: "koa", hidden: true, factory: agentExtension(agent.host) };
    const services = await pi.createAgentSessionServices({
      cwd, agentDir, modelRuntime,
      settingsManager: pi.SettingsManager.create(cwd, agentDir, { projectTrusted }),
      extensionFlagValues: flags,
      resourceLoaderReloadOptions: resolveTrust ? {
        resolveProjectTrust: async ({ extensionsResult }: { extensionsResult: unknown }) => {
          const trusted = await sdk.resolveProjectTrusted({
            cwd, trustStore, trustOverride: override, defaultProjectTrust: startupSettings.getDefaultProjectTrust(), extensionsResult,
            projectTrustContext: projectTrustContext ?? sdk.createProjectTrustContext({ cwd, mode: "rpc", settingsManager: startupSettings, hasUI: false }),
            onExtensionError: (message: string) => diagnostics.push({ type: "warning", message }),
          });
          trustByCwd.set(cwd, trusted);
          return trusted;
        },
      } : undefined,
      resourceLoaderOptions: role.kind === "root" ? {
        additionalExtensionPaths: paths(parsed.extensions),
        additionalSkillPaths: paths(parsed.skills),
        additionalPromptTemplatePaths: paths(parsed.promptTemplates),
        noExtensions: parsed.noExtensions,
        disabledBuiltinExtensions: parsed.noMcp ? ["mcp"] : undefined,
        noSkills: parsed.noSkills, noPromptTemplates: parsed.noPromptTemplates, noContextFiles: parsed.noContextFiles,
        systemPrompt: parsed.systemPrompt, appendSystemPrompt: parsed.appendSystemPrompt,
        extensionFactories: [...sdk.builtInExtensions, extensionFactory],
      } : { extensionFactories: [...sdk.builtInExtensions, extensionFactory] },
    });
    const { settingsManager, resourceLoader } = services;
    diagnostics.push(...services.diagnostics, ...resourceLoader.getExtensions().errors.map(({ path, error }) => ({ type: "error" as const, message: `Failed to load extension "${path}": ${error}` })));
    let model: ReturnType<typeof modelRuntime.getModel>;
    let thinkingLevel = role.kind === "root" ? parsed.thinking : undefined;
    const modelArg = role.kind === "root" ? parsed.model : role.plan.model;
    if (modelArg) {
      const resolved = pi.resolveCliModel({ cliProvider: role.kind === "root" ? parsed.provider : undefined, cliModel: modelArg, cliThinking: thinkingLevel, inlineApiKey: role.kind === "root" && Boolean(parsed.apiKey), modelRuntime });
      if (resolved.error) throw Error(resolved.error);
      if (resolved.warning) diagnostics.push({ type: "warning", message: resolved.warning });
      model = resolved.model;
      if (!thinkingLevel && resolved.thinkingLevel) thinkingLevel = resolved.thinkingLevel;
    } else if (role.kind === "root" && parsed.provider) throw Error(`--provider requires --model (for example: --provider ${parsed.provider} --model <pattern>)`);
    if (role.kind === "root" && parsed.apiKey && model) await modelRuntime.setRuntimeApiKey(model.provider, parsed.apiKey);
    const patterns = role.kind === "root" ? parsed.models ?? settingsManager.getEnabledModels() : undefined;
    const scoped = patterns && patterns.length > 0 ? (await pi.resolveModelScopeWithDiagnostics(patterns, modelRuntime, { signal: AbortSignal.timeout(15_000) })).scopedModels : [];
    const created = await pi.createAgentSessionFromServices({
      services, sessionManager, sessionStartEvent, model, thinkingLevel,
      scopedModels: scoped.length > 0 ? scoped.map(entry => ({ model: entry.model, thinkingLevel: entry.thinkingLevel })) : undefined,
      ...(role.kind === "root" ? {
        tools: parsed.tools ? [...parsed.tools] : undefined,
        excludeTools: parsed.excludeTools ? [...parsed.excludeTools] : undefined,
        noTools: parsed.noTools ? "all" as const : parsed.noBuiltinTools ? "builtin" as const : undefined,
      } : {}),
    });
    if (role.kind === "root" && created.session.model && (parsed.thinking !== undefined || thinkingLevel !== undefined)) created.session.setThinkingLevel(created.session.thinkingLevel);
    for (const diagnostic of diagnostics) agent.view.hooks.notify(diagnostic.message, diagnostic.type);
    return { ...created, services, diagnostics };
  };

  const replace = async <T extends { cancelled: boolean }>(agent: Agent, kind: "new" | "resume" | "fork", run: () => Promise<T>): Promise<T> => {
    const before = agent.session;
    agent.view.hooks.replacing();
    try {
      const result = await run();
      agent.view.hooks.replaced(result.cancelled ? undefined : kind);
      return result;
    } catch (error) { agent.view.hooks.replaceFailed(error, agent.torn.has(before)); throw error; }
  };

  const bind = async (agent: Agent, session: AgentSession) => {
    const { view } = agent;
    agent.unsubscribe?.();
    view.hooks.rebind(session);
    agent.unsubscribe = session.subscribe(view.hooks.onEvent);
    const runtime = agent.runtime;
    if (!runtime) throw new Error("the agent has no runtime");
    const rootOnly = (what: string) => Promise.reject(new Error(`${what} is not available in a subagent`));
    await session.bindExtensions({
      uiContext: uiContext(sdk, view.hooks.ui),
      mode: "rpc",
      commandContextActions: {
        waitForIdle: () => session.agent.waitForIdle(),
        newSession: opts => agent.parent ? rootOnly("new session") : replace(agent, "new", () => runtime.newSession(opts)),
        fork: async (entryId, opts) => agent.parent ? rootOnly("fork") : { cancelled: (await replace(agent, "fork", () => runtime.fork(entryId, opts))).cancelled },
        navigateTree: async (targetId, opts) => {
          const result = await session.navigateTree(targetId, opts);
          if (!result.cancelled) view.hooks.treeNavigated(result.editorText);
          return { cancelled: result.cancelled };
        },
        switchSession: (file, opts) => agent.parent ? rootOnly("resume") : replace(agent, "resume", () => runtime.switchSession(file, opts)),
        reload: async () => { await session.reload(); view.refresh(); },
      },
      shutdownHandler: () => { setImmediate(() => { if (agent.parent) void stop(agent, "stopped"); else view.hooks.shutdown(); }); },
      onError: error => view.hooks.notify(`extension ${error.extensionPath}: ${error.event}: ${error.error}`, "error"),
    });
  };

  const makeHost = (agent: () => Agent, trusted: string | undefined): AgentHost => {
    const host: AgentHost = {
      get self() { return agent(); },
      facts, browser: options.browser, pathEditor: options.pathEditor, trusted, get records() { return records; }, jobs: createJobs({ changed: () => records?.changed(), path: job => jobRecord(agent(), job), sink: () => host.extension, place: facts.place, view: {
        output: job => options.jobOutput(job),
        changed: job => options.jobChanged(agent(), job),
      } }), extension: undefined,
      deliver(delivery, sent, outcome) {
        const target = agent();
        if (!target.runtime) { outcome?.("refused"); return; }
        const owner = target.session, view = target.view, signal = view.sessionStop;
        const notify = (error: unknown) => view.hooks.notify(errorText(error), 'error');
        const send = async (): Promise<'run' | 'none'> => {
          if (!alive(target, owner) || signal.aborted) return 'none';
          if (delivery.type === 'user') {
            sent();
            const result = await submitPrompt(view.hooks.notify, owner, delivery.text, { source: 'extension', expandPromptTemplates: false, ...(owner.isStreaming ? { streamingBehavior: 'followUp' } : {}) });
            return result === 'handled' ? 'none' : 'run';
          }
          if (emittingSettled(owner) && await view.wait('agent_settled').done === 'stopped') return 'none';
          if (!alive(target, owner) || signal.aborted) return 'none';
          return new Promise<'run' | 'none'>((resolve, reject) => {
            let state: 'waiting' | 'accepted' | 'refused' = 'waiting';
            let unsubscribe = () => {};
            const finish = (result: 'run' | 'none'): void => {
              if (state !== 'waiting') return;
              state = result === 'run' ? 'accepted' : 'refused';
              unsubscribe();
              signal.removeEventListener('abort', stopped);
              resolve(result);
            };
            const stopped = () => finish('none');
            signal.addEventListener('abort', stopped, { once: true });
            if (!owner.isStreaming) unsubscribe = owner.subscribe(event => {
              if (event.type === 'message_start' && event.message.role === 'custom' && event.message.details === delivery.message.details && event.message.customType === delivery.message.customType && event.message.content === delivery.message.content) finish('run');
            });
            const failed = (error: unknown): void => {
              if (state !== 'waiting') { if (state === 'accepted') notify(error); return; }
              state = 'refused';
              unsubscribe();
              signal.removeEventListener('abort', stopped);
              reject(error);
            };
            try {
              sent();
              void owner.sendCustomMessage(delivery.message, { deliverAs: delivery.mode, triggerTurn: true }).then(() => finish('run'), failed);
            } catch (error) { failed(error); }
          });
        };
        void send().then(
          result => { outcome?.(result === 'run' ? 'accepted' : 'refused'); },
          error => { notify(error); outcome?.('refused'); },
        );
      },
      notify: (message, level = "info") => agent().view.hooks.notify(message, level),
      panesChanged: () => options.changed(),
      scope: () => scopeOf(agent()),
      find,
      spawn: plan => spawn(agent(), plan),
      stop: target => stop(target, "stopped"),
      stopDescendants: () => stopDescendants(agent()),
    };
    return host;
  };

  const makeAgent = (parent: Agent | undefined, id: string | undefined, name: string, cwd: string, trusted: string | undefined): Agent => {
    const agent: Agent = {
      get id() { return agent.runtime?.session.sessionId ?? id ?? ""; },
      get session() { if (!agent.runtime) throw new Error("the agent is not started"); return agent.runtime.session; },
      parent, children: [], name, runtime: undefined, get extension() { return agent.host.extension; }, stopping: false, unsubscribe: undefined, torn: new WeakSet(),
      view: options.makeView(() => agent, parent, parent ? name : undefined, cwd, parent ? undefined : { small, namingDeadlineMs: options.namingDeadlineMs ?? 15000, warning(error) { if (topicWarned) return; topicWarned = true; agent.view.hooks.notify('Topic names: ' + errorText(error), 'warning'); } }),
      host: makeHost(() => agent, trusted),
    };
    return agent;
  };

  const instantiate = async (agent: Agent, sessionManager: SessionManager, role: Parameters<typeof create>[1]) => {
    const runtime = await pi.createAgentSessionRuntime(create(agent, role), { cwd: sessionManager.getCwd(), agentDir, sessionManager });
    agent.runtime = runtime;
    runtime.setRebindSession(session => bind(agent, session));
    runtime.setBeforeSessionInvalidate(() => agent.torn.add(runtime.session));
    return runtime;
  };

  const spawn = async (parent: Agent, plan: SpawnPlan): Promise<Agent | { error: string }> => {
    if (ended || parent.stopping) return { error: "this agent is stopping" };
    if (depth(parent) + 1 > MAX_DEPTH) return { error: `refusing to spawn at depth ${depth(parent) + 1}: maximum nesting is ${MAX_DEPTH} (root 0, subagent 1, subagent 2)` };
    if (all().some(agent => agent.id === plan.id) || reserved.has(plan.id)) return { error: `session ${plan.id} is live in this process` };
    const agent = makeAgent(parent, plan.id, plan.name, plan.cwd, plan.trusted);
    reserved.set(plan.id, agent);
    try {
      const { SessionManager } = pi;
      const sessionManager = plan.mode.kind === "continue" ? SessionManager.open(plan.mode.file, dirname(plan.mode.file))
        : plan.mode.kind === "copy" ? SessionManager.forkFrom(plan.mode.file, plan.cwd, childSessionDir(agentDir, plan.cwd), { id: plan.id })
        : SessionManager.create(plan.cwd, childSessionDir(agentDir, plan.cwd), { id: plan.id });
      sessionManager.appendCustomEntry("koa.edge", { owner: plan.id, at: Date.now(), parent: parent.id });
      await instantiate(agent, sessionManager, { kind: "child", plan });
    } catch (error) {
      reserved.delete(plan.id);
      agent.view.close();
      return { error: errorText(error) };
    }
    reserved.delete(plan.id);
    if (ended || parent.stopping) {
      await agent.runtime?.dispose().catch(() => {});
      agent.view.close();
      return { error: "this agent is stopping" };
    }
    plans.set(agent, plan);
    parent.children.push(agent);
    records.changed();
    options.changed();
    await attach(agent);
    return agent;
  };

  const attach = async (agent: Agent): Promise<void> => {
    try { await bind(agent, agent.session); agent.view.refresh(); }
    catch (error) { agent.view.fail(error); }
  };

  const retry = async (agent: Agent): Promise<void> => {
    const plan = plans.get(agent);
    if (!plan || !agent.parent || agent.stopping) throw new Error("this agent cannot start again");
    const { view } = agent;
    const file = agent.runtime?.session.sessionFile;
    const old = agent.runtime;
    agent.runtime = undefined;
    options.changed();
    agent.unsubscribe?.(); agent.unsubscribe = undefined;
    await old?.dispose().catch(() => {});
    const gone = () => agent.stopping || !agent.parent?.children.includes(agent);
    if (gone()) return;
    view.life = { type: "starting" }; view.resetSession(); view.newSessionScope(); view.publish(true);
    try {
      const sessionManager = file ? pi.SessionManager.open(file, dirname(file)) : pi.SessionManager.create(plan.cwd, childSessionDir(agentDir, plan.cwd), { id: plan.id });
      const made = await instantiate(agent, sessionManager, { kind: "child", plan });
      if (gone()) {
        agent.runtime = undefined;
        await made.dispose().catch(() => {});
        return;
      }
      await attach(agent);
      options.changed();
    } catch (error) { view.fail(error); }
  };

  const stops = new WeakMap<Agent, Promise<void>>();
  const finishOne = async (agent: Agent, cause: AgentEnd): Promise<void> => {
    agent.view.cancelDialogs();
    const runtime = agent.runtime;
    try { await runtime?.dispose(); } catch (error) { process.stderr.write(`koa: ${errorText(error)}\n`); }
    agent.unsubscribe?.(); agent.unsubscribe = undefined;
    if (agent.parent) {
      const at = agent.parent.children.indexOf(agent);
      if (at >= 0) agent.parent.children.splice(at, 1);
      records.changed();
      agent.parent.extension?.markEnded(agent.id, cause);
    }
    agent.view.close();
  };
  const stopOne = (agent: Agent, cause: AgentEnd): Promise<void> => {
    const running = stops.get(agent) ?? finishOne(agent, cause);
    stops.set(agent, running);
    return running;
  };
  const marked = (agent: Agent): Agent[] => [...agent.children.flatMap(marked), agent];
  const stop = async (agent: Agent, cause: AgentEnd): Promise<void> => {
    if (!agent.parent) { agent.stopping = true; options.shutdown(); return; }
    if (agent.stopping) return;
    const subtree = marked(agent);
    for (const member of subtree) member.stopping = true;
    records.changed();
    options.beforeStop(agent);
    for (const member of subtree) await stopOne(member, cause);
  };
  const stopDescendants = async (agent: Agent): Promise<void> => {
    for (const child of [...agent.children]) await stop(child, "stopped");
  };

  const root: Agent = makeAgent(undefined, undefined, "", options.cwd, undefined);
  records = createPublisher({ active: !!facts.pane && facts.insideKo, pane: facts.pane ?? "", derive: (budget, bytes) => deriveRecords(root, view(), budget, bytes) });
  records.changed(true);
  const tree: Tree = {
    root, records, all, find, selected: () => view().agent, view, resolveView, resolveRoot, select, changed: () => records?.changed(), retry, stop,
    byRecord: id => { const entry = liveRecords(root, view()).children.find(entry => entry.kind === 'agent' && entry.record.id === id); return entry?.kind === 'agent' ? entry.agent : undefined; },
    openInbox: () => {
      if (!facts.pane || !facts.ko || !facts.insideKo) { ready(); return; }
      const deliver = async (agent: Agent | undefined, message: InProcessMessage): Promise<"ack" | "refuse"> => {
        if (!agent || agent.stopping || !agent.extension) return "refuse";
        await agent.extension.receive(message);
        return "ack";
      };
      inbox = openInbox(facts.ko, facts.pane, {
        user: async (record, text) => {
          const agent = record === '' ? root : tree.byRecord(record);
          if (!agent) return 'refuse';
          return agent.view.serial(() => deliver(agent, { kind: 'user', text }));
        },
        message: (target, message) => deliver(target === undefined ? root : find(target), message),
        select: record => {
          const next = resolveView(record);
          if (next) options.select(next);
        },
        close: record => {
          if (record === "") return options.closeRoot();
          const agent = tree.byRecord(record);
          const parent = agent?.parent;
          if (!agent) {
            const owner = jobOwner(record);
            if (owner) owner.host.jobs.close(record);
            else records.changed(true);
            return "ack";
          }
          if (!parent || agent.stopping) return "ack";
          const child = agent.id;
          void stop(agent, "stopped").then(() => parent.extension?.receive({ kind: "system", child, text: `the user stopped subagent @${agent.name}` })).catch(() => {});
          return "ack";
        },
        stop: () => { setImmediate(options.shutdown); },
      }, gate);
      ready();
    },
    freeze: () => {
      let release: () => void = () => {};
      const mine = new Promise<void>(resolveFrozen => { release = resolveFrozen; });
      const previous = frozen;
      frozen = previous ? previous.then(() => mine) : mine;
      return () => { release(); if (frozen === mine) frozen = undefined; };
    },
    async start(args) {
      parsed = args;
      if (root.runtime) { const old = root.runtime; root.runtime = undefined; await old.dispose().catch(() => {}); }
      await instantiateRoot();
      await bind(root, root.session);
    },
    newSession: () => replace(root, "new", () => root.runtime?.newSession() ?? Promise.reject(new Error("the agent is not started"))),
    switchSession: file => replace(root, "resume", () => root.runtime?.switchSession(file) ?? Promise.reject(new Error("the agent is not started"))),
    list: async (scope, signal) => {
      const cwd = root.session.sessionManager.getCwd();
      const rows = await (scope === "current" ? pi.SessionManager.list(cwd, dir, undefined, signal) : pi.SessionManager.listAll(dir, undefined, signal));
      return rows.map(row => ({ path: row.path, id: row.id, cwd: row.cwd, name: row.name, firstMessage: (row.firstMessage.split(/\r?\n/, 1)[0] ?? "").slice(0, 200), modified: row.modified.getTime(), messageCount: row.messageCount }));
    },
    async dispose() {
      ended = true;
      inbox?.close();
      for (const agent of all()) agent.stopping = true;
      records.changed(true);
      for (const agent of all().reverse()) {
        agent.view.cancelDialogs();
        try { await agent.runtime?.dispose(); } catch (error) { process.stderr.write(`koa: ${errorText(error)}\n`); }
      }
      await records.drain();
      records.close();
    },
  };
  const instantiateRoot = async () => {
    const sessionManager = await sessionManagerFor(sdk, parsed, options.cwd, dir);
    if (parsed.name !== undefined) {
      const name = parsed.name.trim();
      if (!name) throw Error("--name requires a non-empty value");
      sessionManager.appendSessionInfo(name);
    }
    await instantiate(root, sessionManager, { kind: "root" });
  };
  process.on("exit", () => {
    for (const agent of all()) agent.host.jobs.registry.exit();
    if (facts.ko) records.exit(facts.ko);
  });
  return tree;
}

export function submitPrompt(notify: (message: string, level: "info" | "warning" | "error") => void, session: AgentSession, message: string, options: { images?: ImageContent[]; streamingBehavior?: "steer" | "followUp"; source?: "extension"; expandPromptTemplates?: false; accepted?(disposition: 'started' | 'queued' | 'handled'): void; queued?(message: PiMessage): void }): Promise<"started" | "queued" | "handled"> {
  return new Promise((resolve, reject) => {
    let accepted = false;
    session.prompt(message, { ...options, ...{ [queueIdentity]: options.queued }, source: options.source ?? "rpc", preflightResult: disposition => { accepted = true; options.accepted?.(disposition); resolve(disposition); } })
      .catch(error => { if (accepted) notify(errorText(error), "error"); else reject(error); });
  });
}

export async function runBash(session: AgentSession, command: string, excludeFromContext: boolean, id: string) {
  const event = await session.extensionRunner.emitUserBash({ type: "user_bash", command, excludeFromContext, cwd: session.sessionManager.getCwd() });
  if (event?.result) { session.recordBashResult(command, event.result, { excludeFromContext }); return event.result; }
  return session.executeBash(command, undefined, { excludeFromContext, id, operations: event?.operations });
}

export function commandList(session: AgentSession) {
  return [
    ...session.extensionRunner.getRegisteredCommands().map(entry => ({ name: entry.invocationName, description: entry.description, source: "extension" as const })),
    ...session.promptTemplates.map(template => ({ name: template.name, description: template.description, source: "prompt" as const })),
    ...session.resourceLoader.getSkills().skills.map(skill => ({ name: `skill:${skill.name}`, description: skill.description, source: "skill" as const })),
  ];
}
