import { existsSync } from 'node:fs';
import { readerOf } from './person.ts';
import { rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { scheduler } from 'node:timers/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { CodemodeSandbox } from '@earendil-works/pi-codemode';
import type { SessionStartEvent } from '@earendil-works/pi-coding-agent';
import { defineTool, hook, section, ToolTask, type Extension } from '@earendil-works/pi-durable';
import { CLOSE_MS } from './extension/host.ts';
import type { Command } from './extension/index.ts';
import type { AttachRun, CloseReason, Dirs, Drain, ForkSession, ImportSession, Installed, InvocationExtension, ListSessions, LoadMcp, LoadPlugins, MovableTree, MoveKind, Notice, OpenSession, OpenStore, Plugins, Problem, ResolveTrust, RootUi, Session, SessionFacts, StartRun, Store, Trust } from './koa-contract.ts';
import { koaDirs, koaSettings, programName, type Sdk } from './koa-sdk.ts';
import { agentExtension, gitCommonDir, quitChildren, writeEdge, type AgentPart } from './koa-agent.ts';
import { createJobs, endSessionRuns, QUIT_KILL_MS, quitJobs, removeOldRuns, type BackgroundJob, type Jobs, type JobSink } from './koa-jobs.ts';
import { openInbox, type Inbox } from './koa-inbox.ts';
import { importNotice, selectImport } from './koa-import.ts';
import { messageDraft } from './extension/entries.ts';
import { withInvocation, withParent, type Guards } from './koa-native.ts';
import { allSessions, conversationOf, rootSessionFile, sessionFile, type SessionDirectories } from './koa-store.ts';
import { activeTools } from './koa-tools.ts';
import { dashboardTools, noDashboard, RUNTIME, type DashboardAgent } from './koa-dashboard-tools.ts';
import { placeOf, placeText, readPlace, samePlace, writePlace, type Place } from './koa-place.ts';
import { setWorkTopics, type Small } from './koa-topics.ts';
import type { AgentView, TopicModels } from './koa-view.ts';
import type { SessionRow, SessionScope } from './koa-records.ts';
import type { AgentEnd, InProcessMessage, JobPlace, TopicId } from './records.ts';
import type { AgentRow } from './agents.ts';
import { createPublisher, deriveRecords, jobRecord, liveRecords, liveWork, workTopics } from './koa-status.ts';
import type { CompletionContext } from './completion-context.ts';
import { which } from './koa-child.ts';
import { contentText, errorText, isRecord } from './text.ts';

const background = BACKGROUND_CONTEXT;
type Environment = typeof import('./koa-env.ts');
export type Kit = {
  library: Sdk; sandbox: CodemodeSandbox;
  openStore: OpenStore; listSessions: ListSessions; forkSession: ForkSession; importSession: ImportSession;
  openSession: OpenSession; resolveTrust: ResolveTrust; loadPlugins: LoadPlugins; loadMcp: LoadMcp;
  openEnv: Environment['openEnv']; createHostEnv: Environment['createHostEnv']; shellRun: Environment['shellRun']; runtimePrompt: Environment['runtimePrompt'];
  startRun: StartRun; attachRun: AttachRun; runDir(root: string, session: string, id: string): string;
};

export type HostFacts = { env: NodeJS.ProcessEnv; cwd: string; pane: string | null; ko: string | null; insideKo: boolean; runtime: string | undefined; place: JobPlace };

// koa's own agent directory is in the environment of its process, for pi and the bridge, and a program that koa starts for the user must not get it.
export function hostFacts({ PI_CODING_AGENT_DIR: agentDir, ...env }: NodeJS.ProcessEnv, cwd: string): HostFacts {
  if (agentDir !== undefined && agentDir !== koaDirs(env, homedir()).config) env.PI_CODING_AGENT_DIR = agentDir;
  const ko = which('ko', env.PATH ?? '', cwd) ?? null;
  const name = env.SSH_CONNECTION ? hostname() : '';
  return { env, cwd, pane: env.KO_PANE || null, ko, insideKo: !!env.KO_SOCKET && ko !== null, runtime: env.KO_RUNTIME || undefined, place: name ? { type: 'remote', host: name } : process.platform === 'darwin' ? { type: 'mac' } : { type: 'machine' } };
}

const MAX_DEPTH = 2;
const BUSY_MS = 5000, HANDOVER_BUSY_MS = 60_000, FORK_MS = 2000;
const HANDOVER_STEP_MS = 2500, STOP_STEP_MS = 10_000, HANDOVER_CLOSE_MS = CLOSE_MS + 500;
const STOPPING = 'this agent is stopping';
const CONTEXT_MS = 60_000;

const within = async (ms: number, work: Promise<unknown>): Promise<void> => {
  const cut = new AbortController();
  try { await Promise.race([work, scheduler.wait(ms, { signal: cut.signal }).then(() => { throw Error('an agent did not close in time'); })]); }
  finally { cut.abort(); }
};
const PAGE_ASKS_MS = 250, PAGE_OPENS_MS = 1000;
const comes = async (work: Promise<void>, ms: number): Promise<boolean> => {
  const cut = new AbortController();
  try { return await Promise.race([work.then(() => true), scheduler.wait(ms, { signal: cut.signal }).then(() => false)]); }
  finally { cut.abort(); }
};
const goesOn = (reason: CloseReason): boolean => reason === 'reload' || reason === 'lost';
const ROUTED_TOOLS = ['bash', 'read', 'write', 'edit', 'ls', 'find', 'grep', 'async_bash'];

export type SpawnPlan = {
  id: string; name: string; cwd: string; model: string | undefined; runtime: string | undefined; topic: TopicId | undefined;
  override: boolean;
  mode: { kind: 'fresh' } | { kind: 'continue'; file: string } | { kind: 'copy'; file: string };
};

export type AgentExtension = JobSink & {
  completionContext(signal: AbortSignal): Promise<CompletionContext>;
  receive(message: InProcessMessage, id: string): Promise<void>;
  scope(maxAgeMs: number, ended?: boolean): Promise<{ ok: boolean; rows: AgentRow[] }>;
  paneScopeLive(): boolean;
  markWork(child: string): Promise<void>;
  childState(child: string): { owes: boolean; report: number | undefined; work: number } | undefined;
  owedWork(topic: TopicId | undefined): 'subagent' | 'background job' | undefined;
  settling(): boolean;                                  // from the first request of a run to the end of what its end starts: a reminder, a report
  unanswered(): 'aborted' | 'error' | undefined;        // how the newest run ended when it gave no answer, also over a restart
  childTopic(child: string): TopicId | undefined;
  receiveReport(child: { session: string; name: string }, text: string, facts: { interim: boolean; entry: number; work: number }): Promise<void>;
  markEnded(child: string, cause: AgentEnd): Promise<void>;
};

export type Agent = {
  readonly id: string; readonly cwd: string; readonly file: string | undefined; readonly started: number | undefined;
  readonly parent: Agent | undefined; readonly children: Agent[];
  readonly view: AgentView; readonly host: AgentHost;
  readonly extension: AgentExtension | undefined;
  readonly session: Session | undefined;
  readonly commands: readonly Command[];
  name: string; stopping: boolean;
};

type Relationship = 'own' | 'peer' | 'parent' | 'relative';
type Scoped = { agent: Agent; relationship: Relationship };
export type ResolvedView = { type: 'agent'; agent: Agent } | { type: 'job'; agent: Agent; job: BackgroundJob };
type Records = Pick<ReturnType<typeof createPublisher>, 'active' | 'changed' | 'drain'>;

export type AgentHost = {
  readonly moves: boolean;   // koa closes and the next one goes on with the work
  readonly self: Agent; readonly facts: HostFacts; readonly browser: boolean; readonly pathEditor: boolean;
  readonly kit: Kit; readonly dirs: Dirs; readonly sessionDirectory: string | undefined;
  readonly trusted: boolean;
  readonly routed: boolean; readonly runtime: { name: string; cwd: string } | undefined; readonly refusal: string | undefined;
  readonly records: Records; readonly jobs: Jobs;
  exit: (() => void) | undefined;
  annotate(markdown: string): Promise<unknown[]> | undefined;
  notify(message: string, level?: 'info' | 'warning' | 'error'): void;
  panesChanged(): void;
  delivered(): void;
  scope(): Scoped[];
  find(id: string): Agent | undefined;
  reach(id: string): Promise<Agent | { error: string }> | undefined;
  spawn(plan: SpawnPlan, opened: (agent: Agent) => Promise<void>): Promise<Agent | { error: string }>;
  stop(agent: Agent): Promise<string>;                  // the text about work that can still run, or ''
};

export type Tree = MovableTree & {
  readonly invocation: InvocationExtension | undefined;
  readonly root: Agent; readonly topicModels: TopicModels;
  all(): Agent[]; resolveView(id: string): ResolvedView | undefined;
  changed(): void; retry(agent: Agent): Promise<void>; stop(agent: Agent, cause: AgentEnd): Promise<string>;
  start(selection: RootStart, cwd: string | undefined): Promise<{ continued: string[]; notices: Notice[] }>;
  newSession(): Promise<{ cancelled: boolean }>; switchSession(file: string): Promise<{ cancelled: boolean }>;
  closeChild(record: string, child: string, stopped?: (what: string) => void): Promise<void>;
  openInbox(): void; exit(): void;
};

export type RootStart = { type: 'session'; file: string } | { type: 'fork'; file: string; id?: string } | { type: 'import'; file: string } | { type: 'continue' } | { type: 'new'; id?: string };

export type TreeOptions = {
  invocation?: InvocationExtension;
  kit: Kit;
  sessionDirectory: string | undefined; dirs: Dirs;
  namingDeadlineMs?: number;
  name: string | undefined; model: string | undefined; runtime: string | undefined;
  browser: boolean; pathEditor: boolean; skills: { ko: string; app: string; extension: string };
  facts: HostFacts;
  reloaded: boolean;                                    // by /reload or /restart, not after a crash
  moveNotice?: { id: string; kind: MoveKind };
  rootView: AgentView;
  makeView(agent: () => Agent, name: string, cwd: string): AgentView;
  jobOutput(job: BackgroundJob): void;
  jobChanged(agent: Agent, job: BackgroundJob): void;
  editors(): string[];
  pageAsked(): Promise<void> | undefined;               // the first request of the page; undefined: no client shows pages
  beforeStop(agent: Agent): void;
  changed(): void;
  delivered(): void;                                    // a report, a notice of a job or the end of a run reached its place: the owed work can be another
  shutdown(): void;
  resumed(agent: Agent): void;                          // after each resume, also of a new subagent
  closeRoot(): 'ack' | 'refuse';
};

export async function sessionRows(kit: Pick<Kit, 'listSessions'>, dirs: SessionDirectories, scope: SessionScope, signal: AbortSignal): Promise<SessionRow[]> {
  const rows = await kit.listSessions(allSessions(dirs), signal);
  return rows.filter(row => !row.empty && (scope === 'all' || resolve(row.cwd) === resolve(dirs.cwd))).sort((a, b) => b.at - a.at)
    .map(row => ({ path: row.file, id: row.id, cwd: row.cwd, ...(row.name ? { name: row.name } : {}), firstMessage: (row.first.split(/\r?\n/, 1)[0] ?? '').slice(0, 200) || '(no messages)', modified: row.at, messageCount: row.messages }));
}


type Routing = { type: 'host' } | { type: 'runtime'; env: { readonly name: string; readonly cwd: string } } | { type: 'refused'; message: string };
type Member = Omit<{ -readonly [Key in keyof Agent]: Agent[Key] }, 'parent' | 'children' | 'extension' | 'commands'> & Pick<Agent, 'extension' | 'commands'> & {
  parent: Member | undefined; children: Member[];
  part: AgentPart; jobs: Jobs; routing: Routing; trusted: boolean; grants: boolean; guards: Guards; moved: { at: number; text: string; hidden: Hidden[] } | undefined; old: readonly string[]; plan: SpawnPlan | undefined; ready: PromiseWithResolvers<void>;
};
type Hidden = { id: string; text: string };
type Opening = { waitsForPage?: boolean; reason: SessionStartEvent['reason']; model: string | undefined; runtime: string | undefined };

// The text of pi's MissingSessionCwdError.
export const missingDirectory = (cwd: string, file: string | undefined): string => `Stored session working directory does not exist: ${cwd}${file ? `\nSession file: ${file}` : ''}`;

export function createTree(options: TreeOptions): Tree {
  const { kit, facts, dirs, sessionDirectory } = options, { library } = kit;
  const brokerTools = dashboardTools(facts, options.browser);
  let invocation = options.invocation;
  const notices: Notice[] = [];
  const note = (text: string, level: Notice['level'] = 'warning'): void => { if (!notices.some(known => known.text === text)) notices.push({ text, level }); };
  const showNotices = (): void => { for (const { text, level } of notices.splice(0)) root.view.hooks.notify(text, level); };
  const settingsOf = (cwd: string, trusted: boolean) => {
    const settings = library.settings({ dirs, cwd, trusted });
    for (const { scope, error } of settings.drainErrors()) note(`settings (${scope}): ${errorText(error)}`);
    return settings;
  };
  const smallModel = (): Small | undefined => {
    const { topics } = koaSettings(settingsOf(facts.cwd, false)), configured: unknown = isRecord(topics) ? topics.model : undefined, modelName = configured === undefined ? 'openai-codex/gpt-6-luna' : configured;
    if (modelName === 'off') return undefined;
    const parts = typeof modelName === 'string' ? /^([^/]+)\/(.+)$/.exec(modelName) : null;
    return { async complete(context, signal) {
      if (!parts) throw Error(`invalid koa.topics.model: ${JSON.stringify(modelName)}`);
      const runtime = await library.modelRuntime(), model = runtime.getModel(parts[1], parts[2]);
      if (!model) throw Error(`unknown topic model ${parts[1]}/${parts[2]}`);
      const reply = await runtime.completeSimple(model, context, { reasoning: 'low', maxRetries: 0, signal });
      signal.throwIfAborted();
      if (reply.stopReason === 'error' || reply.stopReason === 'aborted') throw Error(reply.errorMessage ?? reply.stopReason);
      if (reply.content.some(block => block.type === 'toolCall')) throw Error('Topic model returned a tool call');
      return contentText(reply.content);
    } };
  };
  const small = smallModel();
  let topicWarned = false;
  let ended = false, handover = false, leaving = false, closing: Promise<void> | undefined, quitting: Promise<void> | undefined, inbox: Inbox | undefined;
  const stopped = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const running = () => { if (ended) throw Error('koa is stopping'); };
  const untilStopped = async <T>(work: Promise<T>): Promise<T> => { await Promise.race([work, stopped.promise]); running(); return work; };
  type Opened = Member | { error: string };
  const opening = new Map<string, { name: string; made: Promise<Opened> }>(), opened = () => [...opening.values()].map(({ made }) => made);
  let records: ReturnType<typeof createPublisher>;

  // ---- the members ----

  const walk = (agent: Member): Member[] => [agent, ...agent.children.flatMap(walk)];
  const all = (): Member[] => walk(root);
  const isLive = (agent: Member): boolean => agent.session !== undefined && !agent.stopping;
  const find = (id: string): Member | undefined => all().find(agent => isLive(agent) && agent.id === id);
  const depth = (agent: Member): number => agent.parent ? depth(agent.parent) + 1 : 0;
  const scopeOf = (self: Member): Scoped[] => {
    const rows = new Map<Agent, Relationship>();
    for (const child of self.children.filter(child => !child.stopping)) rows.set(child, 'own');
    if (self.parent) for (const sibling of self.parent.children.filter(child => !child.stopping)) if (sibling !== self) rows.set(sibling, 'peer');
    let ancestor = self.parent;
    for (let first = true; ancestor; first = false, ancestor = ancestor.parent) {
      rows.set(ancestor, first ? 'parent' : 'relative');
      if (ancestor.parent) for (const sibling of ancestor.parent.children.filter(child => !child.stopping)) if (!rows.has(sibling) && sibling !== self) rows.set(sibling, 'relative');
    }
    return [...rows].map(([agent, relationship]) => ({ agent, relationship }));
  };
  const byRecord = (id: string): Member | undefined => {
    const entry = liveRecords(root).children.find(entry => entry.kind === 'agent' && entry.record.id === id);
    return entry?.kind === 'agent' ? all().find(agent => agent === entry.agent) : undefined;
  };
  const resolveView = (id: string): ResolvedView | undefined => {
    if (id === '' || id === root.id) return { type: 'agent', agent: root };
    const agent = all().find(agent => agent.id === id && !agent.stopping);
    if (agent) return { type: 'agent', agent };
    for (const owner of all()) {
      const job = owner.jobs.job(id);
      if (job && job.end === undefined) return { type: 'job', agent: owner, job };
    }
    const recorded = byRecord(id);
    if (recorded) return { type: 'agent', agent: recorded };
  };

  const runDirOf = (agent: Member, id: string): string => kit.runDir(join(dirs.state, 'runs'), agent.id, id);
  const makeJobs = (agent: Member, shellRun: Parameters<typeof createJobs>[0]['shellRun'], prefix: () => string | undefined, bash: boolean): Jobs => createJobs({
    library, root: !agent.parent, bash, env: facts.env, place: facts.place, runtime: agent.routing.type === 'runtime' ? agent.routing.env.name : undefined,
    startRun: kit.startRun, attachRun: kit.attachRun, runDir: id => runDirOf(agent, id), shellRun, commandPrefix: prefix, warning: error => agent.view.hooks.notify(errorText(error), 'warning'),
    sink: () => { const { extension, ready } = agent; return extension && { ...extension, submit: async input => { await ready.promise; return extension.submit(input); } }; }, path: job => jobRecord(agent, job), changed: () => { records?.changed(); options.delivered(); },
    view: { output: job => options.jobOutput(job), changed: job => options.jobChanged(agent, job) },
  });
  const readiness = () => { const ready = Promise.withResolvers<void>(); ready.promise.catch(() => {}); return ready; };
  const unprepared = () => Promise.reject(new Error('the agent is not started'));

  const makeMember = (parent: Member | undefined, plan: SpawnPlan | undefined, view: (agent: () => Agent) => AgentView): Member => {
    let agent: Member;
    const host: AgentHost = {
      get self() { return agent; }, facts, browser: options.browser, pathEditor: options.pathEditor, kit, dirs, sessionDirectory,
      get trusted() { return agent.trusted; }, get routed() { return agent.routing.type !== 'host'; },
      get runtime() { return agent.routing.type === 'runtime' ? { name: agent.routing.env.name, cwd: agent.routing.env.cwd } : undefined; },
      get moves() { return handover; },
      get refusal() { return agent.routing.type === 'refused' ? agent.routing.message : undefined; },
      get records() { return records; }, get jobs() { return agent.jobs; }, exit: undefined,
      annotate: markdown => agent.session?.annotate(markdown),
      notify: (message, level = 'info') => agent.view.hooks.notify(message, level),
      panesChanged: () => options.changed(), delivered: () => options.delivered(), scope: () => scopeOf(agent), find, reach,
      spawn: (next, opened) => spawn(agent, next, opened), stop: target => stop(target, 'stopped'),
    };
    const base = {
      id: plan?.id ?? '', cwd: plan?.cwd ?? facts.cwd, file: undefined, started: undefined, parent, children: [], name: plan?.name ?? '', stopping: false, session: undefined, host,
      get extension() { return agent.session && agent.part.sink; },
      get commands() { return agent.session ? [...agent.session.commands, ...(mcp?.value ? [mcp.value.command] : [])] : []; },
      routing: { type: 'host' as const }, trusted: false, grants: false, guards: { sources: [], problems: [] }, moved: undefined, old: [], plan, ready: readiness(),
    };
    agent = Object.create(null, Object.getOwnPropertyDescriptors(base));
    agent.view = view(() => agent);
    agent.part = agentExtension(host);
    agent.jobs = makeJobs(agent, unprepared, () => undefined, false);
    return agent;
  };

  // ---- one open agent ----

  const trust = new Map<string, Promise<Trust>>(), plugins = new Map<string, Promise<Plugins>>(), loadedProblems = new Set<readonly Problem[]>();
  const once = <T>(map: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> => {
    const found = map.get(key) ?? make();
    map.set(key, found);
    found.catch(() => { if (map.get(key) === found) map.delete(key); });
    return found;
  };

  let mcp: { value?: Awaited<ReturnType<LoadMcp>>; loaded: Promise<void>; installed: Installed } | undefined;
  const loadMcp = (cwd: string, trusted: boolean, models: Plugins['models']): NonNullable<typeof mcp> => {
    const listeners = new Set<(extension: Extension) => void>(), tell = (extension: Extension) => { for (const listener of [...listeners]) listener(extension); };
    const server: NonNullable<typeof mcp> = {
      loaded: kit.loadMcp({ dirs, cwd, trusted, models }).then(async value => {
        if (ended) return value.close();
        server.value = value;
        value.onExtension(tell);
        for (const extension of value.extensions) tell(extension);
      }).catch(error => { if (!ended) root.view.hooks.notify('MCP: ' + errorText(error), 'error'); }),
      installed: { get extensions() { return server.value?.extensions ?? []; }, get codemode() { return server.value?.codemode ?? false; }, onExtension(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; } },
    };
    return server;
  };

  const openStore = async (file: string, create?: SessionFacts): Promise<Store> => {
    const from = Date.now(), limit = !options.reloaded ? BUSY_MS : HANDOVER_BUSY_MS;
    for (let told = false; ;) {
      const store = await kit.openStore(file, create);
      if (!('type' in store)) {
        if (!ended) return store;
        await store.storage.close(background);
        throw Error('koa is stopping');
      }
      const waited = Date.now() - from;
      if (ended || waited >= limit) throw Error('This session is open in another koa.');
      if (!told && waited >= BUSY_MS) { told = true; root.view.hooks.notify('The koa before the reload still uses a session file. Waiting for it.', 'info'); }
      await scheduler.wait(50);
    }
  };

  // A session in another place takes the new place, but nothing of its old turn goes on there. Gives the directories of the calls that it cut.
  const settle = async (agent: Member, session: Session, here: Place, reason: Opening['reason']): Promise<string[]> => {
    const { place, from, at, old = [] } = await readPlace(session, (await conversationOf(session)).id);
    const tell = (from: Place | null | undefined, at: number, hidden: Hidden[]) => { agent.moved = { at, text: `This session was in ${placeText(from)} and is now in ${placeText(here)}.${session.waits ? ' Its last turn does not go on.' : ''}`, hidden }; };
    Object.assign(agent, { moved: undefined, old });
    if (place && samePlace(place, here)) {
      const left = hidden(session).filter(({ id }) => old.includes(id));
      if (at !== undefined && (session.waits || left.length)) tell(from, at, left);
      return [];
    }
    // A reload stays in its place, also when the koa before it stored none.
    if (!place && options.reloaded && reason === 'reload') return [];
    const calls = (await session.harness.inspect(background)).tasks.flatMap(({ record }) => record.kind === ToolTask.definition.name ? [runDirOf(agent, String(record.id))] : []), now = Date.now(), left = hidden(session);
    agent.old = session.queued.flatMap(({ type, id }) => type === 'user' ? [id] : []);
    if (!await session.interrupt(writePlace({ place: here, from: place ?? null, at: now, old: [...agent.old] }))) return [];
    tell(place, now, left);
    return calls;
  };
  // The page has a row only for a prompt with a sendId. The text of another one, as the task of a subagent, goes into the notice to its sender.
  const hidden = ({ queued }: Session): Hidden[] => queued.flatMap(input => input.type === 'user' && input.sendId === undefined ? [{ id: input.id, text: input.text }] : []);
  const movedText = ({ text, hidden }: NonNullable<Member['moved']>): string => [text, ...hidden.map(({ text }) => `This message did not start, send it again if you need it:\n${text}`)].join('\n\n');
  const stays = (agent: Member | undefined): boolean => !!agent?.moved && !agent.session?.running;
  const tellMoved = async ({ id, name, parent, moved, session }: Member): Promise<void> => {
    if (!moved || !session) return;
    if (parent) await parent.part.sink.receive({ kind: 'system', child: id, text: `subagent @${name}: ${movedText(moved)}` }, `place:${id}:${moved.at}`);
    await session.withdraw(moved.hidden.map(({ id }) => id));
  };
  // Gives the commands that can still run in the old place.
  const stopRuns = async (agent: Member, dirs: string[]): Promise<number> => {
    const jobs = new Set([...agent.jobs.jobs.values()].map(({ dir }) => dir)), left = new Set(dirs.filter(dir => !jobs.has(dir)));
    await within(STOP_STEP_MS, Promise.all([...left].map(async dir => {
      const run = await kit.attachRun(dir);
      run?.stop(5000);
      if ((await run?.ended)?.type !== 'lost') left.delete(dir);
    }))).catch(() => {});
    return left.size;
  };

  // A call that durable runs again does not ask beforeTool, and these would work on the host.
  const refusing = (cwd: string, message: string) => [library.pi.createGrepToolDefinition(cwd), library.pi.createFindToolDefinition(cwd), library.pi.createLsToolDefinition(cwd)]
    .map(({ name, description, parameters }) => defineTool({ name, description, parameters, replay: 'safe', execute: async () => { throw Error(message); } }));

  // Subagents that open together share one git for each directory. A later open asks again.
  const repositories = new Map<string, ReturnType<typeof gitCommonDir>>();
  const repository = (cwd: string) => once(repositories, cwd, () => gitCommonDir(cwd, facts.env).finally(() => { repositories.delete(cwd); }));
  // granted: the directory, when the parent gives its trust and it is of the same repository. problem: why nobody can tell.
  const grant = async (parent: Member, cwd: string): Promise<{ granted?: string; problem?: string }> => {
    if (!parent.grants || !existsSync(cwd)) return {};
    if (cwd === parent.cwd) return { granted: cwd };
    if (!which('git', facts.env.PATH ?? '', cwd)) return { problem: 'git is not on PATH' };
    const found = await Promise.all([repository(cwd), repository(parent.cwd)]), [theirs, mine] = found.map(one => 'dir' in one ? one.dir : undefined);
    if (found.some(one => 'dir' in one && one.dir === undefined)) return {};
    for (const one of found) if ('problem' in one) return one;
    return mine === theirs ? { granted: cwd } : {};
  };

  const openAgent = async (agent: Member, store: Store, plan: Opening): Promise<Session> => {
    const { view } = agent, own = store.facts(), { cwd } = own;
    let session: Session | undefined, tools: DashboardAgent | undefined, cut: string[] = [];
    try {
      Object.assign(agent, { id: own.id, cwd, file: own.file, routing: { type: 'host' }, ready: readiness() });
      if (!agent.parent) {
        await untilStopped(view.show(store));
        // The load of the extensions blocks the event loop, so a page that has no rows by then gets them only after it.
        const asked = plan.waitsForPage ? options.pageAsked() : undefined;
        if (asked && await untilStopped(comes(asked, PAGE_ASKS_MS))) await untilStopped(comes(view.feed.pageHasRows(), PAGE_OPENS_MS));
      }
      // The parent's trust of now counts, not the one of the spawn.
      const { granted, problem } = agent.parent ? await untilStopped(grant(agent.parent, cwd)) : {};
      const { trusted, projects, grants } = granted === undefined ? await untilStopped(once(trust, cwd, () => kit.resolveTrust({ dirs, cwd, ui: view.hooks.ui }))) : await kit.resolveTrust({ dirs, cwd, granted, ui: view.hooks.ui });
      if (problem && !trusted) note(`subagent @${agent.name} does not get the trust of its parent for ${cwd}, so the extensions of the project do not load for it: ${problem}`);
      const key = JSON.stringify([cwd, trusted, projects]), known = plugins.has(key), loaded = await untilStopped(once(plugins, key, () => kit.loadPlugins({ dirs, cwd, trusted, projects })));
      if (known) await untilStopped(loaded.models.refresh({ allowNetwork: false }));
      const sources = !agent.parent && invocation ? await untilStopped(withInvocation(library, dirs, loaded, invocation)) : loaded;
      const { native, problems: found, guards } = withParent(sources, agent.parent?.guards, granted !== undefined), problems = found.map(({ path, message, level }): Notice => ({ text: path ? `${path}: ${message}` : message, level: level ?? 'warning' })), modelsError = loaded.models.getError();
      if (!agent.parent) { if (modelsError) note(`models.json error: ${modelsError}`); for (const { text, level } of problems) note(text, level); for (const { text, level } of loaded.notices) note(text, level); }
      const settings = settingsOf(cwd, trusted);
      loadedProblems.add(sources.problems);
      Object.assign(agent, { trusted, grants, guards });
      mcp ??= loadMcp(cwd, trusted, loaded.models);
      const host = kit.createHostEnv({ cwd, env: facts.env, shell: library.pi.getShellConfig(settings.getShellPath()), session: () => ({
        PI_SESSION_ID: own.id, PI_SESSION_FILE: own.file, PI_PROVIDER: agent.session?.model?.provider, PI_MODEL: agent.session?.model?.id, PI_REASONING_LEVEL: agent.session?.thinking,
      }) });
      let place: Parameters<Environment['shellRun']>[0] = host, routed: Extension[] = [], prompt: Partial<Parameters<OpenSession>[0]['prompt']> = {}, readContext: (() => Promise<unknown>) | undefined;
      const wanted = facts.runtime ? undefined : plan.runtime;
      if (wanted) try {
        if (!facts.ko) throw Error(`runtime ${wanted}: ko is not on PATH`);
        const opened = await untilStopped(kit.openEnv({ ko: facts.ko, runtime: wanted, cwd, env: facts.env })), runtime = opened.env;
        const text = (tools: string[]) => runtime.cwd ? kit.runtimePrompt(runtime, runtime.cwd, cwd, { runtime: ROUTED_TOOLS.filter(name => tools.includes(name)), host: tools.filter(name => !ROUTED_TOOLS.includes(name)) }) : undefined;
        agent.routing = { type: 'runtime', env: runtime };
        place = runtime;
        const told = new Set<string>();
        const tell = (line: string, level: 'info' | 'warning' | 'error') => { if (!ended && !told.has(line)) { told.add(line); view.hooks.notify(line, level); } };
        const announce = () => { const line = text([...activeTools(settings).filter(name => ROUTED_TOOLS.includes(name)), 'async_bash']); if (line) tell(line, 'info'); };
        const read = async (signal?: AbortSignal) => {
          const limit = signal && AbortSignal.timeout(CONTEXT_MS);
          try {
            const { problem, ...found } = await runtime.context(signal && limit ? AbortSignal.any([signal, limit]) : undefined);
            if (problem) { tell(problem, 'warning'); return undefined; }
            announce();
            await agent.part.placed();
            return found;
          } catch (error) {
            if (!signal?.aborted) tell(limit?.aborted ? `runtime ${wanted}: its context files did not come in ${CONTEXT_MS / 1000} s; the next request asks again` : errorText(error), 'error');
            return undefined;
          }
        };
        routed = [...opened.extensions, { name: 'koa.runtime-prompt', sections: [section('runtime', async ({ agent: { tools, callable } }, { abortSignal }) => {
          if (!runtime.cwd) await read(abortSignal ?? new AbortController().signal);
          return text([...new Set([...tools, ...callable].map(({ name }) => name))]);
        })] }];
        prompt = { context: read };
        announce();
        readContext = read;
      } catch (error) {
        running();
        const message = errorText(error);
        agent.routing = { type: 'refused', message };
        routed = [{ name: 'koa.refusal', tools: refusing(cwd, message), hooks: [hook(ToolTask, { beforeTool: (call, api) => ROUTED_TOOLS.includes(call.name) && !existsSync(runDirOf(agent, String(api.taskId))) ? { block: message } : undefined })] }];
        view.hooks.notify(message, 'error');
      }
      tools = agent.routing.type === 'host' ? brokerTools(own.id) : noDashboard(RUNTIME);
      const part = agent.part = agentExtension(agent.host, tools);
      void readContext?.();
      agent.jobs = makeJobs(agent, async command => { if (agent.routing.type === 'refused') throw Error(agent.routing.message); return kit.shellRun(place, command); }, () => settings.getShellCommandPrefix(), activeTools(settings).includes('bash'));
      const here = placeOf(cwd, facts.runtime, plan.runtime);
      session = await kit.openSession({
        opened: async session => { cut = await settle(agent, session, here, plan.reason); },
        store, models: loaded.models, plugins: { native, get bridge() { return loaded.bridge; } }, extensions: [agent.part.extension, agent.jobs.extension], installed: [mcp.installed], ...(plan.model ? { model: plan.model } : {}), root: !agent.parent, ...(agent.parent ? { parent: agent.parent.id } : {}), rootUi,
        dirs, trusted, ui: view.hooks.ui, stopped: view.stopped, reason: plan.reason, skillPaths: agent.routing.type !== 'host' ? [] : [...facts.insideKo ? [options.skills.ko, options.skills.app] : [], options.skills.extension], sandbox: kit.sandbox,
        env: place, data: tools.data, routed, prompt: { ...prompt, get guidelines() { return part.guidelines; } },
      });
      if (plan.model) {
        const { model, error } = library.pi.resolveCliModel({ cliModel: plan.model, modelRuntime: session.models });
        if (!model) throw Error(error ?? `unknown model ${plan.model}`);
      }
      running();
      await tellEnded(session);
      const conversation = await conversationOf(session);
      if (!(await readPlace(session, conversation.id)).place) await session.harness.commit(tx => writePlace({ place: here })(tx, conversation.id), background);
      if (agent.parent) await writeEdge(session, conversation, { owner: own.id, parent: agent.parent.id, ...(plan.runtime ? { runtime: plan.runtime } : {}) });
      // A fork begins after the entries that it copied.
      const copied = (await store.storage.conversation(conversation.id, background))?.parent;
      const [first] = (await conversation.entries({ order: 'ascending', ...(copied && { minEntryId: copied.at }) }, 1, undefined, background)).items;
      agent.started = first && isRecord(first.data) && typeof first.data.at === 'number' ? first.data.at : first?.model?.[0]?.timestamp ?? Date.now();
      agent.session = session;
      await agent.part.attach(session);
      await view.attach(session, plan.waitsForPage, agent.parent ? undefined : topic => Array.from(liveWork(agent)).filter(child => child.topic === topic).map(child => {
        const owner = child.owner === agent ? '' : ` of ${child.owner.name} (${child.owner.id})`;
        return child.kind === 'agent' ? `subagent ${child.agent.name} (${child.agent.id})${owner}`
          : `${child.job.service ? 'service' : 'job'} ${child.job.name} (${child.job.id})${owner}`;
      }));
      // The root shows the notices of its own directory.
      if (agent.parent) for (const { text, level } of [...problems, ...cwd === root.cwd ? [] : loaded.notices.filter(({ level }) => level === 'warning')]) view.hooks.notify(text, level);
      if (agent.moved) view.hooks.notify((agent.parent ? agent.moved.text : movedText(agent.moved)) + (session.queued.some(input => input.type === 'user' && input.sendId !== undefined) ? '\nWaiting prompts stay in the queue. Press Option-Up in their chat to get them back, then send them.' : ''), 'warning');
      await agent.jobs.attach(session);
      if (cut.length) void stopRuns(agent, cut).then(left => { if (left) view.hooks.notify('A command of the stopped turn can still run in the old place.', 'warning'); });
      running();
      view.publish();
      for (const drain of drains) drain.cover();
      return session;
    } catch (error) {
      // The caller shows the failure of a root, with the rows that its store gave.
      const shown = !agent.parent && !agent.session;
      agent.session = undefined;
      const closingTools = tools?.close();
      try { if (!shown) view.detach(); }
      finally { await Promise.allSettled([closingTools, session ? session.close('lost') : store.storage.close(background)]); }
      throw error;
    }
  };

  // Before resume(): a prompt that waited starts there.
  const tellEnded = async (session: Session): Promise<void> => {
    const { id } = await conversationOf(session);
    const marks = [await quitJobs(session, id), await quitChildren(session, id)], told = marks.flatMap(mark => mark.told);
    if (!told.length) return;
    const content = ['koa closed, and these ended with it. koa starts none of them again, so start what you still need.', ...told].join('\n');
    await session.harness.commit(async tx => {
      for (const mark of marks) await mark.clear(tx);
      await tx.appendEntry(id, messageDraft({ customType: 'koa.ended-at-quit', content, display: false }, Date.now()));
    }, background);
  };

  const resume = async (...agents: Member[]): Promise<void> => {
    for (const agent of agents) { agent.session?.resume(); agent.ready.resolve(); options.resumed(agent); }
    await Promise.all(agents.map(agent => agent.part.resumed()));
    follow(agents.map(agent => () => tellMoved(agent)));
  };

  const closeAgent = async (agent: Member, reason: CloseReason): Promise<void> => {
    const { session, view } = agent, limit = goesOn(reason) ? HANDOVER_STEP_MS : STOP_STEP_MS;
    const attempt = async (work: () => Promise<unknown>, ms = limit): Promise<boolean> => {
      try { await within(ms, work()); return true; } catch (error) { process.stderr.write(`koa: ${errorText(error)}\n`); return false; }
    };
    view.cancelDialogs();
    if (session) void session.drain().safe.catch(() => {});
    await attempt(async () => {
      const closing = [agent.jobs.close(reason), agent.part.close(reason)];
      agent.ready.reject(Error('the agent is stopping'));
      const failed = (await Promise.allSettled(closing)).find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    });
    await attempt(async () => { view.detach(); });
    if (session && !await attempt(() => session.close(reason), Math.max(limit, HANDOVER_CLOSE_MS))) await attempt(() => session.store.storage.close(background));
    agent.session = undefined;
  };

  // koa has a limit for its own end, so each command and each run gets its stop before any close waits.
  const halt = (agents: Member[], reason: CloseReason): void => {
    for (const { jobs, session } of agents) for (const work of [jobs.halt(reason), session?.halt()]) work?.catch(error => { process.stderr.write(`koa: ${errorText(error)}\n`); });
  };

  // ---- children ----

  const childStore = async ({ id, cwd, mode }: SpawnPlan, parent: Member): Promise<Store> => {
    if (mode.kind === 'continue') return openStore(mode.file);
    const file = sessionFile(dirs.state, 'subagent', cwd, id), own = { id, cwd, parent: parent.id };
    if (existsSync(file)) return openStore(file);
    if (mode.kind === 'fresh') return openStore(file, own);
    // The koa before a reload can still give this file its name.
    for (const deadline = Date.now() + FORK_MS; !existsSync(file);) {
      running();
      try { await kit.forkSession({ source: mode.file, target: file, facts: own }); }
      catch (error) { if (existsSync(file)) break; if (ended || Date.now() >= deadline) throw error; await scheduler.wait(50); }
    }
    return openStore(file);
  };

  const launch = async (parent: Member, plan: SpawnPlan, opened?: (agent: Agent) => Promise<void>): Promise<Member | { error: string }> => {
    if (ended || leaving || parent.stopping) return { error: STOPPING };
    if (depth(parent) + 1 > MAX_DEPTH) return { error: `refusing to spawn at depth ${depth(parent) + 1}: maximum nesting is ${MAX_DEPTH} (root 0, subagent 1, subagent 2)` };
    const agent = makeMember(parent, plan, self => options.makeView(self, plan.name, plan.cwd));
    if (plan.mode.kind !== 'continue') agent.started = Date.now();
    parent.children.push(agent);
    records.changed();
    options.changed();
    let store: Store | undefined;
    // A spawn that runs again after a crash can find the file with the work of its child.
    const found = plan.mode.kind === 'continue' || existsSync(sessionFile(dirs.state, 'subagent', plan.cwd, plan.id));
    try {
      store = await childStore(plan, parent);
      await openAgent(agent, store, { reason: opened || !options.reloaded ? 'startup' : 'reload', model: plan.override || plan.mode.kind !== 'continue' ? plan.model : undefined, runtime: plan.runtime });
      if (agent.stopping) throw Error(STOPPING);
      await opened?.(agent);
    } catch (error) {
      if (!opened && !agent.stopping && !ended) {
        agent.view.fail(error);
        records.changed();
        options.changed();
        return { error: errorText(error) };
      }
      agent.stopping = true;
      if (agent.session) await closeAgent(agent, ended ? 'lost' : 'stop');
      // A child that never started leaves no file. After a close, the next koa opens it again.
      if (store && !found && !ended && !parent.part.doc().children[plan.id]) {
        const { file } = store.facts();
        await Promise.allSettled(['', '-wal', '-shm', '.lock'].map(suffix => rm(file + suffix, { force: true })));
      }
      parent.children = parent.children.filter(child => child !== agent);
      agent.view.close();
      records.changed();
      options.changed();
      return { error: errorText(error) };
    }
    records.changed();
    options.changed();
    return agent;
  };
  const place = (parent: Member, plan: SpawnPlan, opened?: (agent: Agent) => Promise<void>): Promise<Member | { error: string }> => {
    const join = async (made: Member | { error: string }): Promise<Member | { error: string }> => {
      if ('error' in made) return made;
      try { await opened?.(made); return made; } catch (error) { return { error: errorText(error) }; }
    };
    const before = opening.get(plan.id);
    if (before) return before.made.then(join);
    const live = all().find(agent => agent.id === plan.id);
    if (live?.parent === parent && live.view.life.type === 'failed') return again(live, plan.override ? plan.model : undefined).then(join);
    if (live) return join(live.parent === parent && isLive(live) ? live : { error: `session ${plan.id} is live in this process` });
    const made = launch(parent, plan, opened).finally(() => { opening.delete(plan.id); });
    opening.set(plan.id, { name: plan.name, made });
    return made;
  };
  const spawn = async (parent: Member, plan: SpawnPlan, opened: (agent: Agent) => Promise<void>): Promise<Agent | { error: string }> => {
    const made = await place(parent, plan, opened);
    if ('error' in made) return made;
    if (made.stopping) return { error: STOPPING };
    showNotices();
    await resume(made);
    return made;
  };

  const belowText = (parent: Member): string => depth(parent) + 1 < MAX_DEPTH ? 'Commands of its own subagents can still run.' : '';
  const failedText = (parent: Member, name: string, error: string): string => [`subagent @${name} could not start again: ${error}`, belowText(parent)].filter(Boolean).join('\n');
  const tellFailed = (parent: Member, { id, name }: Pick<Member, 'id' | 'name'>, error: string) => (): Promise<void> =>
    parent.part.sink.receive({ kind: 'system', child: id, text: `${failedText(parent, name, error)}\nmessage it to try again, or stop_agent to end it` }, `lost:${id}:${randomUUID()}`);
  const follow = (steps: (() => Promise<void>)[]): void => { for (const step of steps) void step().catch(error => { if (!ended) root.view.hooks.notify(errorText(error), 'error'); }); };

  type Reopened = { agents: Member[]; continued: string[]; after: (() => Promise<void>)[] };
  const reopenChildren = async (parent: Member): Promise<Reopened> => {
    const rows = Object.entries(parent.part.doc().children).filter(([, row]) => !row.ended);
    const reopened = await Promise.all(rows.map(async ([id, row]): Promise<Reopened> => {
      const agent = await place(parent, { id, name: row.name, cwd: row.cwd, model: row.model || undefined, override: false, runtime: row.runtime, topic: undefined, mode: { kind: 'continue', file: row.file } });
      if ('error' in agent) {
        if (ended || agent.error === STOPPING) return { agents: [], continued: [], after: [] };
        note(failedText(parent, row.name, agent.error));
        return { agents: [], continued: [], after: [tellFailed(parent, { id, name: row.name }, agent.error)] };
      }
      const below = await reopenChildren(agent), works = !stays(agent) && (row.owes || agent.session?.working || !!agent.session?.queued.some(({ id }) => !agent.old.includes(id)));
      return { agents: [...below.agents, agent], continued: [...(works ? [row.name] : []), ...below.continued], after: below.after };
    }));
    const own = rows.flatMap(([id, row]) => row.owes && find(id) && !stays(parent.children.find(child => child.id === id)) ? [row.name] : []), after = reopened.flatMap(one => one.after);
    if (own.length && !options.reloaded) after.push(async () => {
      await parent.session?.append('koa.continued', { agents: own }, `koa stopped and started again. These subagents continue their work: ${own.map(name => `@${name}`).join(', ')}. Their reports arrive as notices.`, false);
    });
    return { agents: reopened.flatMap(one => one.agents), continued: reopened.flatMap(one => one.continued), after };
  };

  // The parent stores it before a close waits, so a koa that starts in this time does not open the agent again.
  const markEnded = async ({ id, parent }: Member, cause: AgentEnd): Promise<void> => {
    await parent?.part.sink.markEnded(id, cause).catch(error => { process.stderr.write(`koa: ${errorText(error)}\n`); });
  };
  const stops = new WeakMap<Member, Promise<string>>();
  // Gives the text about the work of a failed subagent that can still run.
  const stopOne = (agent: Member, cause: AgentEnd, reason: CloseReason): Promise<string> => {
    const now = stops.get(agent) ?? (async () => {
      const starting = opening.get(agent.id);
      if (starting) {
        agent.view.cancelDialogs();
        await within(STOP_STEP_MS, starting.made).catch(() => {});
      }
      const failed = !agent.session, still: string[] = [];
      await markEnded(agent, cause);
      await closeAgent(agent, reason);
      if (failed) {
        const left = await endSessionRuns(join(dirs.state, 'runs'), agent.id, kit.attachRun);
        if (left.length) still.push(`Commands of @${agent.name} can still run: ${left.join(', ')}`);
      }
      const { parent } = agent;
      if (parent && agent.view.life.type === 'failed') still.push(belowText(parent));
      if (parent) {
        parent.children = parent.children.filter(child => child !== agent);
        records.changed();
        agent.view.close();
      }
      return still.filter(Boolean).join('\n');
    })();
    stops.set(agent, now);
    return now;
  };
  const stop = async (target: Agent, cause: AgentEnd): Promise<string> => {
    const agent = all().find(member => member === target);
    if (!agent) return '';
    if (!agent.parent) { agent.stopping = true; options.shutdown(); return ''; }
    if (agent.stopping) return await stops.get(agent) ?? '';
    const subtree = walk(agent).reverse();
    for (const member of subtree) member.stopping = true;
    records.changed();
    options.beforeStop(agent);
    halt(subtree, 'stop');
    await markEnded(agent, cause);
    const still: string[] = [];
    for (const member of subtree) still.push(await stopOne(member, cause, 'stop'));
    const text = still.filter(Boolean).join('\n');
    if (text && !leaving) root.view.hooks.notify(`@${agent.name} is stopped. ${text}`, 'warning');
    return text;
  };

  // A start that fails leaves the agent as failed: its row, what it owes and its queue stay.
  const again = (agent: Member, model?: string): Promise<Opened> => {
    const before = opening.get(agent.id), { plan } = agent, file = agent.file ?? (plan?.mode.kind === 'continue' ? plan.mode.file : undefined);
    if (before) return before.made;
    if (!agent.parent || !plan || !file || agent.stopping || leaving || ended) return Promise.resolve({ error: 'this agent cannot start again' });
    const open = async (): Promise<Opened> => {
      agent.view.life = { type: 'starting' };
      try {
        options.changed();
        await closeAgent(agent, 'lost');
        if (agent.stopping) throw Error(STOPPING);
        await openAgent(agent, await openStore(file), { reason: 'startup', model, runtime: plan.runtime });
        const { agents, after } = await reopenChildren(agent);
        if (agent.stopping) throw Error(STOPPING);
        await resume(...agents, agent);
        follow(after);
        return agent;
      } catch (error) {
        if (!agent.stopping && !ended) agent.view.fail(error);
        return { error: errorText(error) };
      } finally {
        showNotices();
        records.changed();
        options.changed();
      }
    };
    const made = open().finally(() => { opening.delete(agent.id); });
    opening.set(agent.id, { name: agent.name, made });
    return made;
  };
  const reach = (id: string): Promise<Opened> | undefined => {
    const before = opening.get(id), agent = before ? undefined : all().find(agent => agent.id === id && agent.view.life.type === 'failed' && !agent.stopping);
    return before?.made ?? (agent && again(agent));
  };
  const retry = async (target: Agent): Promise<void> => {
    const agent = all().find(member => member === target);
    if (!agent?.parent) throw new Error('this agent cannot start again');
    const made = await again(agent);
    if ('error' in made && !agent.stopping && !ended) await tellFailed(agent.parent, agent, made.error)();
  };

  // ---- the root's session ----

  const root = makeMember(undefined, undefined, () => options.rootView);
  const rootUi: RootUi = { get ended() { return ended; }, notify: (...said) => { root.view.hooks.ui.notify(...said); } };
  records = createPublisher({ env: facts.env, cwd: facts.cwd, active: !!facts.pane && facts.insideKo, pane: facts.pane ?? '', changed: () => setWorkTopics(root.view.topics, workTopics(root)), derive: (budget, bytes) => deriveRecords(ended ? undefined : root, budget, bytes) });
  records.changed(true);

  const newFile = (id: string, cwd = facts.cwd): string => rootSessionFile({ dirs, cwd, sessionDirectory }, id);
  const newStore = (id: string = randomUUID(), cwd = facts.cwd): Promise<Store> => openStore(newFile(id, cwd), { id, cwd });
  const saved = () => kit.listSessions(allSessions({ dirs, sessionDirectory }), AbortSignal.timeout(15000));
  const locate = async (wanted: string): Promise<string> => {
    if (wanted.includes('/') || wanted.endsWith('.sqlite') || wanted.endsWith('.jsonl')) return resolve(facts.cwd, wanted);
    const rows = await saved(), row = rows.find(row => row.id === wanted) ?? rows.find(row => row.id.startsWith(wanted));
    if (!row) throw Error(`No session found matching '${wanted}'`);
    return row.file;
  };
  const selectStore = async (selection: RootStart): Promise<Store> => {
    switch (selection.type) {
      case 'session': return openStore(await locate(selection.file));
      case 'continue': {
        const [row] = await sessionRows(kit, { dirs, cwd: facts.cwd, sessionDirectory }, 'current', AbortSignal.timeout(15000));
        return row ? openStore(row.path) : newStore();
      }
      case 'new': {
        const row = selection.id === undefined ? undefined : (await saved()).find(row => row.id === selection.id);
        return row ? openStore(row.file) : newStore(selection.id);
      }
      case 'fork': {
        const id = selection.id ?? randomUUID(), target = newFile(id);
        await kit.forkSession({ source: await locate(selection.file), target, facts: { id, cwd: facts.cwd } });
        return openStore(target);
      }
      case 'import': {
        const imported = await selectImport(selection.file, { dirs, cwd: facts.cwd, sessionDirectory }, kit, 'open');
        const notice = importNotice(imported, 'open');
        if (imported.type === 'new' && notice) note(notice);
        const store = await openStore(imported.file);
        if (imported.type === 'existing' && notice) note(notice);
        return store;
      }
    }
  };

  const openRoot = async (store: Store, reason: SessionStartEvent['reason'], first: boolean): Promise<{ continued: string[] }> => {
    const session = await openAgent(root, store, { reason, waitsForPage: first, model: first && options.reloaded ? undefined : options.model, runtime: options.runtime });
    if (first && !options.reloaded && options.name !== undefined) await session.setName(options.name.trim());
    if (mcp) {
      await untilStopped(mcp.loaded);
      for (const { path, message } of mcp.value?.problems ?? []) note(path ? `${path}: ${message}` : message);
    }
    const { agents, continued, after } = await reopenChildren(root);
    running();
    const notice = options.moveNotice;
    if (first && reason === 'reload' && notice?.id === root.id) {
      await session.append('koa.move', { kind: notice.kind }, notice.kind === 'restart' ? 'koa restarted without waiting.' : 'koa reloaded.', false);
      options.moveNotice = undefined;
    }
    if (first) root.view.ready();
    await resume(...agents, root);
    follow(after);
    void root.part.started().catch(error => { if (!ended) root.view.hooks.notify(errorText(error), 'error'); });
    return { continued };
  };

  let turn: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
    const next = turn.then(run, run);
    turn = next.catch(() => undefined);
    return next;
  };
  type Replaced = { cancelled: boolean };
  const replace = (kind: 'new' | 'resume', select: () => Promise<Store>): Promise<Replaced> => exclusive(async () => {
    running();
    const { view, session } = root, before = view.life;
    if (!session) throw Error('the agent is not started');
    const show = (life: typeof before) => { view.life = life; view.publish(); };
    show({ type: 'switching' });
    const still: string[] = [];
    let store: Store;
    try {
      store = await select();
      const { cwd, file } = store.facts();
      if (!existsSync(cwd)) {
        await store.storage.close(background);
        throw Error(`${missingDirectory(cwd, file)}\nCurrent working directory: ${root.cwd}`);
      }
    } catch (error) { if (!ended) show(before); throw error; }
    invocation = undefined;
    view.cancelDialogs();
    try {
      leaving = true;
      for (const child of [...root.children]) { const text = await stop(child, 'stopped'); if (text) still.push(`@${child.name} is stopped. ${text}`); }
      await closeAgent(root, 'switch');
      leaving = false;
      await openRoot(store, kind, false);
    } catch (error) { if (!ended) view.fail(error); throw error; } finally { leaving = false; }
    const messages = store.facts().messages;
    view.hooks.notify(kind === 'new' ? 'new session' : `session: ${view.state.name} · ${messages} messages`, 'info');
    for (const text of still) view.hooks.notify(text, 'warning');
    showNotices();
    options.changed();
    return { cancelled: false };
  });

  // ---- a move to another process ----

  const drains = new Set<{ cover(): void }>();
  const dialogs = (): string[] => [...all().filter(agent => agent.view.state.dialogs.length).map(agent => agent.parent ? agent.name : agent.view.state.name), ...options.editors()];
  const drain = (): Drain => {
    const covered = new Map<Session, { agent: Member; drain: Drain }>();
    const one = { cover() { for (const agent of all()) if (agent.session && !covered.has(agent.session)) covered.set(agent.session, { agent, drain: agent.session.drain() }); } };
    drains.add(one);
    one.cover();
    const safe = (async () => {
      for (let seen = -1; seen !== covered.size || opening.size;) {
        seen = covered.size;
        await Promise.all([...opened(), ...[...covered.values()].map(({ drain }) => drain.safe)]);
        one.cover();
      }
    })();
    return {
      safe,
      holds: () => [...dialogs(), ...[...opening.values()].map(({ name }) => `@${name} is starting`), ...[...covered.values()].filter(({ agent }) => agent.session).flatMap(({ agent, drain }) => drain.holds().map(what => agent.parent ? `${agent.name}: ${what}` : what))],
      release() { drains.delete(one); for (const { drain } of covered.values()) drain.release(); },
    };
  };

  const close = (reason: CloseReason): Promise<void> => {
    if (!closing) return closing = closeAll(reason);
    return handover && !goesOn(reason) ? quitting ??= endRuns(closing) : closing;
  };
  // The user ends koa while it closes for the next one, which then does not come. The stop must go out before the limit of koa's own end.
  const endRuns = async (closed: Promise<void>): Promise<void> => {
    const stopAll = () => Promise.all(all().map(({ id }) => endSessionRuns(join(dirs.state, 'runs'), id, kit.attachRun, QUIT_KILL_MS)));
    // ko kills a koa that is its own process 250 ms after the hangup, so the first stops do not wait for the close.
    const first = stopAll();
    first.catch(() => {});
    await within(HANDOVER_STEP_MS, closed).catch(() => {});
    // A command can have started during the close.
    await Promise.all([first, stopAll()]);
    await closed;
  };
  const closeAll = async (reason: CloseReason): Promise<void> => {
    handover = goesOn(reason);
    // Before `ended`: a tool that fails from now on must not settle.
    if (handover) drain();
    ended = true;
    stopped.resolve();
    started.resolve();
    inbox?.close();
    for (const agent of all()) {
      agent.view.cancelDialogs();
      if (handover) { agent.view.life = { type: 'reloading' }; agent.view.publish(); } else agent.stopping = true;
    }
    if (!handover) halt(all(), reason);
    if (reason === 'reload') records.close(); else records.changed(true);
    await within(handover ? HANDOVER_STEP_MS : STOP_STEP_MS, Promise.allSettled([turn, ...opened()])).catch(() => {});
    const end = async (agent: Member): Promise<void> => {
      await Promise.allSettled(agent.children.map(end));
      await (agent.parent ? stopOne(agent, 'koa restarted', reason) : closeAgent(agent, reason));
    };
    await (handover ? Promise.allSettled(all().map(agent => closeAgent(agent, reason))) : end(root));
    if (mcp) await Promise.race([mcp.loaded, scheduler.wait(1000)]);
    await mcp?.value?.close().catch(error => { process.stderr.write(`koa: ${errorText(error)}\n`); });
    await records.drain();
    records.close();
  };

  const closeRecord = async (record: string, child?: string, stopped?: (what: string) => void): Promise<void> => {
    const entry = liveRecords(root).children.find(item => item.record.id === record);
    if (!entry?.record.closeable) {
      if (child === undefined) records.changed(true);
      return;
    }
    if (entry.kind === 'job') {
      if (child !== undefined && child !== entry.job.id) return;
      await entry.owner.host.jobs.closeJob(entry.job);
      stopped?.(`stopped the job "${entry.job.name}"`);
      return;
    }
    const { agent, owner: parent } = entry;
    if (child !== undefined && child !== agent.id) return;
    void stop(agent, 'stopped').then(still => (stopped?.(`stopped @${agent.name}`), parent.extension?.receive({ kind: 'system', child: agent.id, text: [`the user stopped subagent @${agent.name}`, still].filter(Boolean).join('\n') }, `stopped:${agent.id}:${randomUUID()}`))).catch(() => {});
  };
  return {
    async closeChild(record, child, stopped) { if (record && child) await closeRecord(record, child, stopped); },
    get invocation() { return invocation; },
    working: () => all().some(agent => agent.session?.working || agent.host.jobs.runningJobs().length > 0),
    checkDirectory() { if (!existsSync(root.cwd)) throw Error(missingDirectory(root.cwd, root.file)); },
    root, all, resolveView, problems: () => [...[...loadedProblems].flat(), ...mcp?.value?.problems ?? []], changed: () => records.changed(), retry, stop, dialogs, drain, close,
    topicModels: { get small() { return small; }, namingDeadlineMs: options.namingDeadlineMs ?? 15000, warning(error) { if (topicWarned) return; topicWarned = true; root.view.hooks.notify('Topic names: ' + errorText(error), 'warning'); } },
    // Without `given` the session works in its stored directory.
    start: (selection, given) => exclusive(async () => {
      running();
      const check = (cwd: string) => { if (!existsSync(cwd)) throw Error(selection.type !== 'session' ? `The working directory of koa does not exist: ${cwd}`
        : `${missingDirectory(cwd, selection.file)}\nTo open it in another directory, run this there: ${programName} --session '${selection.file.replaceAll("'", "'\\''")}'`); };
      if (given !== undefined) check(given);
      if (options.name !== undefined && !options.name.trim()) throw Error('--name requires a non-empty value');
      if (root.session) await closeAgent(root, 'lost');
      void removeOldRuns(join(dirs.state, 'runs'), kit.attachRun).catch(() => {});
      const store = await selectStore(selection), { cwd } = { ...store.facts(), ...(given === undefined ? {} : { cwd: given }) };
      try { check(cwd); } catch (error) { await store.storage.close(background); throw error; }
      const launched: Store = Object.create(store, { facts: { value: () => ({ ...store.facts(), cwd }) } });
      const { continued } = await openRoot(launched, options.reloaded ? 'reload' : 'startup', true);
      return { continued, notices: notices.splice(0) };
    }),
    newSession: () => replace('new', () => newStore(undefined, root.cwd)),
    switchSession: async given => { const file = resolve(facts.cwd, given); return file === root.file ? { cancelled: true } : replace('resume', () => openStore(file)); },
    openInbox() {
      started.resolve();
      if (!facts.pane || !facts.ko || !facts.insideKo) return;
      const deliver = async (agent: Member | undefined, message: InProcessMessage, id: string): Promise<'ack' | 'refuse'> => {
        if (agent) await reach(agent.id);
        if (!agent || agent.stopping || !agent.extension) return 'refuse';
        try { await agent.extension.receive(message, id); }
        catch (error) {
          // ko tells the sender only that koa refused it, or nothing when the text waited for koa.
          if (!ended && (message.kind === 'user' || (message.kind === 'message' || message.kind === 'interrupt') && !message.relation)) agent.view.hooks.notify(`koa did not take this prompt: ${errorText(error)}\n${message.text}`, 'error');
          return 'refuse';
        }
        return 'ack';
      };
      inbox = openInbox(facts.ko, facts.pane, facts.env, {
        async user(record, text, topic, id, images, person) {
          const agent = record === '' ? root : byRecord(record);
          if (agent) root.view.join(readerOf(person));
          return agent ? agent.view.serial(() => deliver(agent, { kind: 'user', text, ...(agent === root && topic !== undefined ? { topic } : {}), ...(images?.length ? { images } : {}), ...(person && { person }) }, id)) : 'refuse';
        },
        async message(target, message, id) {
          if (target !== undefined) await reach(target);
          return deliver(target === undefined ? root : find(target), message, id);
        },
        async close(record) {
          if (record === '') return options.closeRoot();
          await closeRecord(record);
          return 'ack';
        },
        stop: () => { setImmediate(options.shutdown); },
      }, () => started.promise);
    },
    exit() {
      if (facts.ko) records.exit(facts.ko);
      root.host.exit?.();
    },
  };
}
