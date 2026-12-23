import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionRuntime, ExtensionUIContext, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Sdk } from "./koa-sdk.ts";
import { agentExtension, createJobs, type BackgroundJob, type Jobs, type JobSink } from "./koa-agent.ts";
import type { AgentView, TopicModels } from "./koa-view.ts";
import { openInbox, type Inbox } from "./koa-inbox.ts";
import type { SessionRow, SessionScope } from "./koa-records.ts";
import type { AgentEnd, JobPlace, InProcessMessage, TopicId } from "./records.ts";
import type { AgentRow } from "./agents.ts";
import { errorText, isRecord, contentText } from "./text.ts";
import { createPublisher, deriveRecords, jobRecord, liveRecords, workTopics } from "./koa-status.ts";
import { which } from "./koa-child.ts";
import { setWorkTopics, type Small } from './koa-topics.ts';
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

export type HostFacts = { env: NodeJS.ProcessEnv; cwd: string; pane: string | null; ko: string | null; insideKo: boolean; runtime: string | undefined; place: JobPlace };

export function hostFacts(env: NodeJS.ProcessEnv, cwd: string): HostFacts {
  const ko = which("ko", env.PATH ?? "", cwd) ?? null;
  const name = env.SSH_CONNECTION ? hostname() : "";
  return { env, cwd, pane: env.KO_PANE || null, ko, insideKo: !!env.KO_SOCKET && ko !== null, runtime: env.KO_RUNTIME || undefined, place: name ? { type: "remote", host: name } : process.platform === "darwin" ? { type: "mac" } : { type: "machine" } };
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
  chatMessage(text: string, spoken?: true): void;
  markWork(child: string): void;
  childState(child: string): { reported: boolean; text?: string };
  owedWork(topic: TopicId | undefined): 'subagent' | 'background job' | undefined;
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

export type ResolvedView = { type: "agent"; agent: Agent } | { type: "job"; agent: Agent; job: BackgroundJob };

export type JobsView = {
  output(job: BackgroundJob): void;
  changed(job: BackgroundJob): void;
};

type Records = Pick<ReturnType<typeof createPublisher>, "active" | "changed" | "drain">;

export type Delivery = { type: 'user'; text: string; topic?: string } | { type: 'custom'; message: Parameters<AgentSession['sendCustomMessage']>[0]; mode: 'steer' | 'followUp' };

export type AgentHost = {
  readonly self: Agent;
  readonly facts: HostFacts;
  readonly browser: boolean;
  readonly pathEditor: boolean;
  readonly skillPath: string;
  readonly trusted: string | undefined;
  readonly records: Records;
  readonly jobs: Jobs;
  readonly delivering: boolean;
  deliver(delivery: Delivery, sent: () => void, outcome?: (result: "accepted" | "refused") => void): void;
  extension: Extension | undefined;
  afterModelSelection?: (start: () => void) => void;
  exit: (() => void) | undefined;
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
  readonly topicModels: TopicModels;
  readonly records: Records;
  all(): Agent[];
  find(id: string): Agent | undefined;
  resolveView(id: string): ResolvedView | undefined;
  changed(): void;
  retry(agent: Agent): Promise<void>;
  stop(agent: Agent, cause: AgentEnd): Promise<void>;
  dispose(): Promise<void>;
  exit(): void;
  openInbox(): void;
  freeze(): () => void;
  reloadSettings(): void;
  start(selection: RootStart): Promise<void>;
  newSession(): Promise<{ cancelled: boolean }>;
  switchSession(file: string): Promise<{ cancelled: boolean }>;
};

export type RootStart = { type: 'session'; file: string } | { type: 'fork'; file: string; id: string | undefined } | { type: 'continue' } | { type: 'new'; id: string | undefined };

type TreeOptions = {
  sessionDirectory: string | undefined;
  sdk: Sdk;
  namingDeadlineMs?: number;
  name: string | undefined;
  model: string | undefined;
  runtime: string | undefined;
  agentDir: string;
  browser: boolean;
  pathEditor: boolean;
  skillPath: string;
  jobOutput(job: BackgroundJob): void;
  jobChanged(agent: Agent, job: BackgroundJob): void;
  facts: HostFacts;
  rootView: AgentView;
  makeView(agent: () => Agent, name: string, cwd: string): AgentView;
  beforeStop(agent: Agent): void;
  changed(): void;
  delivered(): void;
  shutdown(): void;
  closeRoot(): "ack" | "refuse";
};

async function sessionManagerFor(sdk: Sdk, selection: RootStart, cwd: string, dir: string | undefined): Promise<SessionManager> {
  const { SessionManager } = sdk.pi;
  const find = async (arg: string) => {
    if (arg.includes("/") || arg.endsWith(".jsonl")) return resolve(cwd, arg);
    const rows = await SessionManager.list(cwd, dir);
    const row = rows.find(row => row.id === arg) ?? rows.find(row => row.id.startsWith(arg));
    if (!row) throw Error(`No session found matching '${arg}'`);
    return row.path;
  };
  switch (selection.type) {
    case 'fork': return SessionManager.forkFrom(await find(selection.file), cwd, dir, selection.id !== undefined ? { id: selection.id } : undefined);
    case 'session': return SessionManager.open(await find(selection.file), dir, cwd);
    case 'continue': return SessionManager.continueRecent(cwd, dir);
    case 'new': {
      if (selection.id) {
        const existing = (await SessionManager.list(cwd, dir)).find(row => row.id === selection.id);
        if (existing) return SessionManager.open(existing.path, dir, cwd);
      }
      return SessionManager.create(cwd, dir, selection.id !== undefined ? { id: selection.id } : undefined);
    }
  }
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

const patched = new WeakSet<object>();
function patchQueue(AgentSession: typeof import("@earendil-works/pi-coding-agent").AgentSession) {
  const prototype = AgentSession.prototype;
  if (patched.has(prototype)) return;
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
  patched.add(prototype);
}

function childSessionDir(agentDir: string, cwd: string): string {
  // Copies pi's unexported getDefaultSessionDirPath in core/session-manager.js.
  return join(agentDir, "ko-subagents", `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

export async function listSessions({ pi }: Sdk, cwd: string, dir: string | undefined, scope: SessionScope, signal: AbortSignal): Promise<SessionRow[]> {
  const rows = await (scope === "current" ? pi.SessionManager.list(cwd, dir, undefined, signal) : pi.SessionManager.listAll(dir, undefined, signal));
  return rows.map(row => ({ path: row.path, id: row.id, cwd: row.cwd, name: row.name, firstMessage: (row.firstMessage.split(/\r?\n/, 1)[0] ?? "").slice(0, 200), modified: row.modified.getTime(), messageCount: row.messageCount }));
}

export function createTree(options: TreeOptions): Tree {
  const { sdk, facts } = options;
  const { pi } = sdk;
  patchQueue(pi.AgentSession);
  const { agentDir } = options;
  const dir = options.sessionDirectory;
  let records: ReturnType<typeof createPublisher>;
  const trustStore = new pi.ProjectTrustStore(agentDir);
  const trustByCwd = new Map<string, boolean>();
  const startupSettings: SettingsManager = pi.SettingsManager.create(facts.cwd, agentDir, { projectTrusted: false });
  const smallModel = (global: unknown): Small | undefined => {
    const koa = isRecord(global) && isRecord(global.koa) ? global.koa : undefined;
    const configured: unknown = koa && isRecord(koa.topics) ? koa.topics.model : undefined;
    const modelName = configured === undefined ? 'openai-codex/gpt-6-luna' : configured;
    if (modelName === 'off') return undefined;
    const parts = typeof modelName === 'string' ? /^([^/]+)\/(.+)$/.exec(modelName) : null;
    return { async complete(context, signal) {
      if (!parts) throw Error(`invalid koa.topics.model: ${JSON.stringify(modelName)}`);
      const runtime = await sdk.modelRuntime(), model = runtime.getModel(parts[1], parts[2]);
      if (!model) throw Error(`unknown topic model ${parts[1]}/${parts[2]}`);
      const reply = await runtime.completeSimple(model, context, { reasoning: 'low', maxRetries: 0, signal });
      signal.throwIfAborted();
      if (reply.stopReason === 'error' || reply.stopReason === 'aborted') throw Error(reply.errorMessage ?? reply.stopReason);
      if (reply.content.some(block => block.type === 'toolCall')) throw Error('Topic model returned a tool call');
      return contentText(reply.content);
    } };
  };
  let small = smallModel(startupSettings.getGlobalSettings());
  let topicWarned = false;
  const reserved = new Map<string, Agent>();
  const plans = new WeakMap<Agent, SpawnPlan>();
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

  const byRecord = (id: string) => {
    const entry = liveRecords(root).children.find(entry => entry.kind === 'agent' && entry.record.id === id);
    return entry?.kind === 'agent' ? entry.agent : undefined;
  };
  const resolveView = (id: string): ResolvedView | undefined => {
    if (id === "" || id === root.id) return { type: "agent", agent: root };
    const agent = find(id);
    if (agent) return { type: "agent", agent };
    const members = all(), owner = members.find(member => member.host.jobs.registry.jobs.has(id));
    const canonical = owner?.host.jobs.job(id);
    if (owner && canonical?.state.type === 'running') return { type: 'job', agent: owner, job: canonical };
    for (const owner of members) {
      const job = owner.host.jobs.job(id);
      if (job?.state.type === 'running') return { type: 'job', agent: owner, job };
    }
    const recorded = byRecord(id);
    if (recorded) return { type: 'agent', agent: recorded };
  };

  class ModelSelectionError extends Error {}
  const finishModelSelection = new WeakMap<AgentSession, () => Promise<void>>();
  const create = (agent: Agent, role: { kind: "root" } | { kind: "child"; plan: SpawnPlan }): Parameters<typeof pi.createAgentSessionRuntime>[0] => async ({ cwd, agentDir, sessionManager, sessionStartEvent, projectTrustContext }) => {
    const modelRuntime = await sdk.modelRuntime();
    const diagnostics: { type: "info" | "warning" | "error"; message: string }[] = [];
    const cached = trustByCwd.get(cwd);
    const needsTrust = pi.hasTrustRequiringProjectResources(cwd);
    const resolveTrust = cached === undefined && needsTrust;
    const projectTrusted = resolveTrust ? false : cached ?? trustStore.get(cwd) ?? !needsTrust;
    const route = role.kind === "root" ? options.runtime : role.plan.runtime;
    const extensionFactory = { name: "koa", hidden: true, factory: agentExtension(agent.host, pi) };
    const services = await pi.createAgentSessionServices({
      cwd, agentDir, modelRuntime,
      settingsManager: pi.SettingsManager.create(cwd, agentDir, { projectTrusted }),
      extensionFlagValues: new Map(route ? [["runtime", route]] : []),
      resourceLoaderReloadOptions: resolveTrust ? {
        resolveProjectTrust: async ({ extensionsResult }: { extensionsResult: unknown }) => {
          const trusted = await sdk.resolveProjectTrusted({
            cwd, trustStore, defaultProjectTrust: startupSettings.getDefaultProjectTrust(), extensionsResult,
            projectTrustContext: projectTrustContext ?? sdk.createProjectTrustContext({ cwd, mode: "rpc", settingsManager: startupSettings, hasUI: false }),
            onExtensionError: (message: string) => diagnostics.push({ type: "warning", message }),
          });
          trustByCwd.set(cwd, trusted);
          return trusted;
        },
      } : undefined,
      resourceLoaderOptions: { extensionFactories: [...sdk.builtInExtensions, extensionFactory] },
    });
    const { settingsManager, resourceLoader } = services;
    diagnostics.push(...services.diagnostics, ...resourceLoader.getExtensions().errors.map(({ path, error }) => ({ type: "error" as const, message: `Failed to load extension "${path}": ${error}` })));
    const modelArg = role.kind === "root" ? options.model : role.plan.model;
    const resolved = modelArg ? pi.resolveCliModel({ cliModel: modelArg, modelRuntime }) : undefined;
    if (resolved?.warning) diagnostics.push({ type: "warning", message: resolved.warning });
    const saved = !modelArg || resolved?.error ? sessionManager.buildSessionContext() : undefined;
    const defaultThinking = settingsManager.getDefaultThinkingLevel() ?? "medium";
    let resumeThinking: AgentSession['thinkingLevel'] | undefined;
    if (saved?.messages.length) {
      resumeThinking = defaultThinking;
      if (sessionManager.getBranch().some(entry => entry.type === "thinking_level_change")) {
        switch (saved.thinkingLevel) {
          case "off": case "minimal": case "low": case "medium": case "high": case "xhigh": case "max":
            resumeThinking = saved.thinkingLevel;
        }
      }
    }
    const patterns = role.kind === "root" ? settingsManager.getEnabledModels() : undefined;
    const scoped = patterns && patterns.length > 0 ? (await pi.resolveModelScopeWithDiagnostics(patterns, modelRuntime, { signal: AbortSignal.timeout(15_000) })).scopedModels : [];
    const created = await pi.createAgentSessionFromServices({
      services, sessionManager, sessionStartEvent, model: resolved?.model, thinkingLevel: resolved?.thinkingLevel,
      scopedModels: scoped.length > 0 ? scoped.map(entry => ({ model: entry.model, thinkingLevel: entry.thinkingLevel })) : undefined,
    });
    const { session } = created;
    if (modelArg && resolved?.error) {
      finishModelSelection.set(session, async () => {
        const retry = pi.resolveCliModel({ cliModel: modelArg, modelRuntime });
        if (!retry.model) throw Error(resolved.error);
        if (retry.warning) agent.view.hooks.notify(retry.warning, "warning");
        await session.setModel(retry.model);
        session.setThinkingLevel(retry.thinkingLevel ?? resumeThinking ?? settingsManager.getModelThinkingLevel(retry.model.provider, retry.model.id) ?? defaultThinking);
      });
    } else if (role.kind === "root" && session.model && resolved?.thinkingLevel !== undefined) {
      session.setThinkingLevel(session.thinkingLevel);
    } else if (created.modelFallbackMessage && saved?.model) {
      const { provider, modelId } = saved.model;
      if (!modelRuntime.getModel(provider, modelId) && (session.model?.provider !== provider || session.model?.id !== modelId)) {
        finishModelSelection.set(session, async () => {
          const model = modelRuntime.getModel(provider, modelId);
          if (!model || !modelRuntime.hasConfiguredAuth(provider)) return;
          await session.setModel(model);
          session.setThinkingLevel(resumeThinking ?? defaultThinking);
        });
      }
    }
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
    const selectModel = finishModelSelection.get(session);
    finishModelSelection.delete(session);
    let startTask: (() => void) | undefined;
    if (selectModel) agent.host.afterModelSelection = start => { startTask = start; };
    try {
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
          reload: async () => { await session.reload(); view.refresh(); tree.reloadSettings(); },
        },
        shutdownHandler: () => { setImmediate(() => { if (agent.parent) void stop(agent, "stopped"); else view.hooks.shutdown(); }); },
        onError: error => view.hooks.notify(`extension ${error.extensionPath}: ${error.event}: ${error.error}`, "error"),
      });
      try { await selectModel?.(); }
      catch (error) {
        if (!agent.parent) {
          agent.unsubscribe?.(); agent.unsubscribe = undefined;
          await runtime.dispose().catch(() => {});
          agent.runtime = undefined;
        }
        throw new ModelSelectionError(errorText(error));
      }
      if (!agent.stopping) startTask?.();
    } finally { delete agent.host.afterModelSelection; }
  };

  const makeHost = (agent: () => Agent, trusted: string | undefined): AgentHost => {
    let deliveries = 0;
    const host: AgentHost = {
      get delivering() { return deliveries > 0; },
      get self() { return agent(); },
      facts, browser: options.browser, pathEditor: options.pathEditor, skillPath: options.skillPath, trusted, get records() { return records; }, jobs: createJobs(pi, { env: facts.env, changed: () => records?.changed(), path: job => jobRecord(agent(), job), sink: () => host.extension, place: facts.place, view: {
        output: job => options.jobOutput(job),
        changed: job => options.jobChanged(agent(), job),
      } }), extension: undefined, exit: undefined,
      deliver(delivery, sent, outcome) {
        const target = agent();
        if (!target.runtime) { outcome?.("refused"); return; }
        const owner = target.session, view = target.view, signal = view.sessionStop;
        const notify = (error: unknown) => view.hooks.notify(errorText(error), 'error');
        const send = async (): Promise<'run' | 'none'> => {
          if (!alive(target, owner) || signal.aborted) return 'none';
          if (delivery.type === 'user') {
            sent();
            const topic = delivery.topic === undefined ? undefined : view.promptTopic(delivery.topic);
            const entry = topic && view.prompts.add(delivery.text, [], undefined, topic);
            let result: Awaited<ReturnType<typeof submitPrompt>>;
            try {
              result = await submitPrompt(view.hooks.notify, owner, delivery.text, { source: 'extension', expandPromptTemplates: false, ...(owner.isStreaming ? { streamingBehavior: 'followUp' } : {}),
                ...(entry ? { accepted: disposition => { if (disposition === 'started') view.prompts.started(entry); }, queued: message => { view.prompts.queued(entry, 'followUp', message); view.publish(); } } : {}) });
            } catch (error) {
              if (topic) view.dropEmptyTopic(topic);
              throw error;
            }
            if (result === 'handled' && topic) view.dropEmptyTopic(topic);
            return result === 'handled' ? 'none' : 'run';
          }
          if (emittingSettled(owner) && await view.waitForSettled() === 'stopped') return 'none';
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
        deliveries++;
        void send().then(
          result => { outcome?.(result === 'run' ? 'accepted' : 'refused'); },
          error => { notify(error); outcome?.('refused'); },
        ).finally(() => { deliveries--; options.delivered(); });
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
      view: parent ? options.makeView(() => agent, name, cwd) : options.rootView,
      host: makeHost(() => agent, trusted),
    };
    return agent;
  };

  const instantiate = async (agent: Agent, sessionManager: SessionManager, role: Parameters<typeof create>[1]) => {
    const runtime = await pi.createAgentSessionRuntime(create(agent, role), { cwd: sessionManager.getCwd(), agentDir, sessionManager });
    if (ended) { await runtime.dispose(); throw Error('koa is stopping'); }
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
    try {
      await bind(agent, agent.session);
      if (agent.stopping) return { error: "this agent is stopping" };
      agent.view.refresh();
    } catch (error) {
      if (error instanceof ModelSelectionError) {
        agent.stopping = true;
        await stopOne(agent, undefined);
        options.changed();
        return { error: error.message };
      }
      agent.view.fail(error);
    }
    return agent;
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
      await bind(agent, agent.session);
      view.refresh();
      options.changed();
    } catch (error) { view.fail(error); }
  };

  const stops = new WeakMap<Agent, Promise<void>>();
  const finishOne = async (agent: Agent, cause: AgentEnd | undefined): Promise<void> => {
    agent.view.cancelDialogs();
    const runtime = agent.runtime;
    try { await runtime?.dispose(); } catch (error) { process.stderr.write(`koa: ${errorText(error)}\n`); }
    agent.unsubscribe?.(); agent.unsubscribe = undefined;
    if (agent.parent) {
      const at = agent.parent.children.indexOf(agent);
      if (at >= 0) agent.parent.children.splice(at, 1);
      records.changed();
      if (cause !== undefined) agent.parent.extension?.markEnded(agent.id, cause);
    }
    agent.view.close();
  };
  const stopOne = (agent: Agent, cause: AgentEnd | undefined): Promise<void> => {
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

  const root: Agent = makeAgent(undefined, undefined, "", facts.cwd, undefined);
  records = createPublisher({ env: facts.env, cwd: facts.cwd, active: !!facts.pane && facts.insideKo, pane: facts.pane ?? "", changed: () => setWorkTopics(root.view.topics, workTopics(root)), derive: (budget, bytes) => deriveRecords(ended ? undefined : root, budget, bytes) });
  records.changed(true);
  const tree: Tree = {
    root, records, all, find, resolveView, changed: () => records?.changed(), retry, stop,
    reloadSettings() { small = smallModel(pi.SettingsManager.create(facts.cwd, agentDir, { projectTrusted: false }).getGlobalSettings()); topicWarned = false; },
    topicModels: { get small() { return small; }, namingDeadlineMs: options.namingDeadlineMs ?? 15000, warning(error) { if (topicWarned) return; topicWarned = true; root.view.hooks.notify('Topic names: ' + errorText(error), 'warning'); } },
    openInbox: () => {
      if (!facts.pane || !facts.ko || !facts.insideKo) { ready(); return; }
      const deliver = async (agent: Agent | undefined, message: InProcessMessage): Promise<"ack" | "refuse"> => {
        if (!agent || agent.stopping || !agent.extension) return "refuse";
        await agent.extension.receive(message);
        return "ack";
      };
      inbox = openInbox(facts.ko, facts.pane, facts.env, {
        user: async (record, text, topic) => {
          const agent = record === '' ? root : byRecord(record);
          if (!agent) return 'refuse';
          return agent.view.serial(() => deliver(agent, { kind: 'user', text, ...(agent === root && topic !== undefined ? { topic } : {}) }));
        },
        message: (target, message) => deliver(target === undefined ? root : find(target), message),
        close: record => {
          if (record === "") return options.closeRoot();
          const agent = byRecord(record);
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
    async start(selection) {
      if (root.runtime) { const old = root.runtime; root.runtime = undefined; await old.dispose().catch(() => {}); }
      await instantiateRoot(selection);
      await bind(root, root.session);
    },
    newSession: () => replace(root, "new", () => root.runtime?.newSession() ?? Promise.reject(new Error("the agent is not started"))),
    switchSession: file => replace(root, "resume", () => root.runtime?.switchSession(file) ?? Promise.reject(new Error("the agent is not started"))),
    exit() {
      for (const agent of all()) agent.host.jobs.registry.exit();
      if (facts.ko) records.exit(facts.ko);
      root.host.exit?.();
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
  const instantiateRoot = async (selection: RootStart) => {
    const sessionManager = await sessionManagerFor(sdk, selection, facts.cwd, dir);
    if (options.name !== undefined) {
      const name = options.name.trim();
      if (!name) throw Error("--name requires a non-empty value");
      sessionManager.appendSessionInfo(name);
    }
    await instantiate(root, sessionManager, { kind: "root" });
  };
  return tree;
}

export function submitPrompt(notify: (message: string, level: "info" | "warning" | "error") => void, session: AgentSession, message: string, options: { images?: ImageContent[]; streamingBehavior?: "steer" | "followUp"; source?: "extension"; expandPromptTemplates?: false; accepted?(disposition: 'started' | 'queued' | 'handled'): void; queued?(message: PiMessage): void }): Promise<"started" | "queued" | "handled"> {
  return new Promise((resolve, reject) => {
    let accepted = false;
    session.prompt(message, { ...options, ...{ [queueIdentity]: options.queued }, source: options.source ?? "rpc", preflightResult: disposition => { accepted = true; options.accepted?.(disposition); resolve(disposition); } })
      .catch(error => { if (accepted) notify(errorText(error), "error"); else reject(error); });
  });
}

export async function runBash(session: AgentSession, command: string, excludeFromContext: boolean, id: string): ReturnType<AgentSession['executeBash']> {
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
