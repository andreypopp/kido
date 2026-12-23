
import { enableCompileCache } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";

import { basename, join, resolve } from "node:path";
import { unknownMentions } from "./token.ts";
import { homedir, tmpdir } from "node:os";
import type { AgentSession, SlashCommandSource } from "@earendil-works/pi-coding-agent";
import { bashResult } from "./koa-transcript.ts";
import { later } from "./koa-timer.ts";

import { openFile, snapshotFile } from "./koa-file.ts";
import { reloadPages, send } from "./koa-feed.ts";



import { bind, refuse, type Access, type Api, type PickerRpc, type PickerScope, type Program, type Rpc, type Scope } from "./koa-program.ts";
import { onInit, onVoice, refresh, restart, UsageError, type StopReason, type Voice } from "../webview/app/app.ts";
import { decodeSeenTimes } from './koa-seen.ts';
import { errorText, cleanLine, replaceControlCharacters, utf8Prefix } from "./text.ts";
import type { RootStatus } from "../webview/index.ts";

import { complete, findFd } from "./koa-complete.ts";
import { stepSegments, FOLD, lowered, matchesIn } from './page/find.ts';
import { shownInTopic } from './runs.ts';
import { stepsForItem } from './steps.ts';
import type { Step } from './koa-records.ts';
import { piPackage } from "./koa-child.ts";
import { loadSdk } from "./koa-sdk.ts";
import { shellComplete } from "./koa-shell.ts";
import koSkill from "./skills/ko/SKILL.md" with { type: "text" };
import schema from "./openapi.json" with { type: "json" };
import { ATTACHMENTS, attachments } from "./koa-attach.ts";
import { commandCatalog, parseCommand, dispatchCommand } from './koa-commands.ts';

import { bashCommand } from "./prompt.ts";
import { koaEditor, openPathEditor, stepFileAt } from "./koa-editor.ts";
import { displayPath, wholePath } from "./path-token.ts";
import { pathPreviews } from './koa-path-preview.ts';
import { apiCallSync } from "./runtime-exec.ts";
import { jobView, liveSource } from "./koa-job-view.ts";
import { watchLoop } from "./koa-loop.ts";
import { changeSignal, createVoice } from "./koa-voice.ts";
import { parseTopicId, parseTopicName, type TopicId, type JobSnapshot } from "./records.ts";
import { alive, clearPrompts, commandList, createTree, hostFacts, listSessions, queuedMessages, runBash, submitPrompt, type Agent, type ResolvedView, type RootStart, type Tree } from "./koa-agents.ts";
import { jobRecord, liveRecords } from "./koa-status.ts";
import { createView, type AgentView, type Own } from "./koa-view.ts";
import { agentCompletionItems, reconnectBackoff } from "./agents.ts";
import { setTimeout } from 'node:timers/promises';
import { ATTACHMENT_LIMITS, type QueuedPrompt, type PromptMode, type PageRecord, type State, type StateDraft, type ThinkingLevel, type Dialog, type DialogAnswer, type TopicChild, type CompletionCommand, type PromptResult, type Session, type SessionStats, type Bash, type View, type Ref } from "./koa-records.ts";

function dialogBody(answer: Parameters<Api['dialog']>[0], dialog: Dialog): DialogAnswer {
  if (answer.type === "cancelled") return answer;
  if (dialog.method === "confirm" || dialog.method === "close") {
    if (answer.type === "confirmed" && typeof answer.confirmed === "boolean") return answer;
  } else if (answer.type === "value" && typeof answer.value === "string" && (dialog.method !== "select" || dialog.options.includes(answer.value))) return answer;
  throw new Error("A valid dialog answer is required");
}

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const thinkingLevelsMatch: Same<ThinkingLevel, import("@earendil-works/pi-agent-core").ThinkingLevel> = true;
const statsMatch: Same<SessionStats, ReturnType<AgentSession['getSessionStats']>> = true;
const commandSourcesMatch: Same<Exclude<CompletionCommand["source"], 'builtin'>, SlashCommandSource> = true;
void [thinkingLevelsMatch, commandSourcesMatch, statsMatch];

const MAX_PENDING_BASH = 16;
const QUIT_REPLY_MS = 1000;

function signalOf(args: readonly unknown[]): AbortSignal {
  const signal = args.at(-1);
  if (!(signal instanceof AbortSignal)) throw new Error('RPC has no signal');
  return signal;
}

export function run<K extends keyof Rpc>(name: K, scope: Scope, ...args: Parameters<Rpc[K]>): ReturnType<Rpc[K]> {
  return program(signalOf(args)).run(name, scope, ...args);
}

export function runPicker<K extends keyof PickerRpc>(name: K, scope: PickerScope, ...args: Parameters<PickerRpc[K]>): ReturnType<PickerRpc[K]> {
  return program(signalOf(args)).runPicker(name, scope, ...args);
}

onVoice({
  context: (location, signal) => program(signal).voice.context(location, signal),
  request: (location, text, signal) => program(signal).voice.request(location, text, signal),
});

export const program: (signal: AbortSignal) => ReturnType<typeof bind> & { voice: Voice } = onInit({ take: ["OSC7577_TOKEN", "KOA_RELOAD"], options: {
  resume: { type: "flag", short: "r", help: "Select a session" },
  continue: { type: "flag", short: "c", help: "Continue the latest session" },
  session: { type: "value", value: "FILE", help: "Open a session file" },
  fork: { type: "value", value: "FILE", help: "Start from a copy of a session file" },
  name: { type: "value", short: "n", value: "NAME", help: "Name the agent" },
  pi: { type: "value", value: "PATH", help: "Use this pi executable" },
  metrics: { type: "value", value: "PATH", help: "Write rendering metrics" },
  "session-id": { type: "value", value: "ID", help: "Use this id for a new session" },
  model: { type: "value", value: "MODEL", help: "provider/model-id[:thinking]" },
  runtime: { type: "value", value: "NAME", help: "Route tools to a runtime" },
} }, async (args, { view, argv, env, cwd, pid, tty, write, taken, stop }) => {

  const resumeToken = taken.OSC7577_TOKEN;
  enableCompileCache();
  const terminalReporter = view.surface?.type !== 'page';
  const reportResume = (body: string) => {
    if (!resumeToken || !terminalReporter) return;
    const payload = `pid=${pid}:time=${Math.floor(Date.now() / 1000)}:${body}`;
    if (Buffer.byteLength(payload) + 69 > 4096) return;
    write(`\x1b]7577;${payload}:mac=${createHash('sha256').update(payload + ':' + resumeToken).digest('hex')}\x1b\\`);
  };
  const facts = hostFacts(env, cwd);
  const reloaded = taken.KOA_RELOAD === undefined ? undefined : Number(taken.KOA_RELOAD);
  if (args.session !== undefined && args.fork !== undefined) throw new UsageError("--session and --fork conflict");
  const browser = view.url !== undefined;
  const surfaceQuery = view.surface?.type === 'page' ? new URL(view.surface.page.path, 'http://koa').searchParams : undefined;
  const surfaceSession = surfaceQuery?.get('session');
  const file = (surfaceSession && await stat(surfaceSession).then(value => value.isFile(), () => false) ? surfaceSession : undefined) ?? args.session;
  const id = args['session-id'];
  let selection: RootStart | undefined = file !== undefined ? { type: 'session', file }
    : args.fork !== undefined ? { type: 'fork', file: args.fork, id }
    : args.resume && id === undefined ? undefined
    : args.continue ? { type: 'continue' } : { type: 'new', id };
  const metricsMode = env.KOA_METRICS_MODE;
  const metricsFile = args.metrics && resolve(cwd, args.metrics);
  if (metricsMode !== undefined && metricsMode !== 'applied' && metricsMode !== 'frame' && metricsMode !== 'probe') throw new UsageError("KOA_METRICS_MODE requires applied, frame or probe");
  if (metricsMode && !metricsFile) throw new UsageError("KOA_METRICS_MODE requires --metrics");
  const metrics = metricsFile ? metricsMode ?? "frame" : undefined;
  if (metricsFile) await writeFile(metricsFile, "");
  const uploadLifetime = randomUUID();
  if (tty) write('\x1b]0;koa\x1b\\');
  const restartArgs = (file: string | undefined) => {
    if (file === undefined) return [...argv];
    const kept: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === undefined || arg === '--') break;
      const name = arg.split('=', 1)[0];
      if (name === '--session' || name === '--session-id' || name === '--fork') {
        if (arg === name) i++;
      } else if (name !== '--continue' && name !== '-c' && name !== '--resume' && name !== '-r') kept.push(arg);
    }
    return [...kept, `--session=${file}`];
  };
  const teardown: (() => void | Promise<void>)[] = [];

  let pendingStop: { token: string; timer: ReturnType<typeof later>; stop(): void } | undefined;
  const leave = (token: string) => {
    if (pendingStop?.token !== token) return;
    const { timer, stop } = pendingStop;
    pendingStop = undefined;
    clearTimeout(timer);
    setImmediate(stop);
  };
  const prepareStop = (stop: () => void): { token: string } => {
    clearTimeout(pendingStop?.timer);
    const token = randomUUID();
    pendingStop = { token, timer: later(() => leave(token), QUIT_REPLY_MS), stop };
    return { token };
  };
  const loadPi = async (packageRoot: string) => {
    lifetime.signal.throwIfAborted();
    const sdk = await loadSdk(packageRoot);
    lifetime.signal.throwIfAborted();
    const agentDir = sdk.pi.getAgentDir(), configured = env.PI_CODING_AGENT_SESSION_DIR;
    const sessionDirectory = configured ? resolve(cwd, configured.replace(/^~(?=\/|$)/, homedir())) : sdk.pi.SettingsManager.create(cwd, agentDir).getSessionDir();
    return { sdk, packageRoot, agentDir, sessionDirectory };
  };
  let pendingPi: { packageRoot: Promise<string>; settings: ReturnType<typeof loadPi> } | undefined;
  let loaded: Awaited<ReturnType<typeof loadPi>> & { tree: Tree; fd: string | undefined } & Awaited<ReturnType<typeof commandCatalog>> | undefined;
  const active = () => {
    if (!loaded) throw Error(ageError(rootView));
    return loaded;
  };
  const root = () => active().tree.root;
  const dir = mkdtempSync(join(tmpdir(), `koa-${process.pid}-`));
  const removeDir = () => { try { rmSync(dir, { recursive: true, force: true }); } catch (error) { process.stderr.write(`koa: ${errorText(error)}\n`); } };
  teardown.push(() => rm(dir, { recursive: true, force: true }));
  const skillPath = join(dir, "skills");
  mkdirSync(join(skillPath, "ko"), { recursive: true });
  writeFileSync(join(skillPath, "ko/SKILL.md"), koSkill);
  const lifetime = new AbortController();
  const stopping = () => lifetime.signal.aborted;
  const shutdown = async (reason: StopReason) => {
    lifetime.abort();
    clearTimeout(pendingStop?.timer); pendingStop = undefined;
    if (reason === 'user') reportResume('clear=1');
    const tree = loaded?.tree;
    for (const agent of tree?.all() ?? []) agent.view.cancelDialogs();
    await tree?.dispose().catch(error => { process.stderr.write(`koa: ${errorText(error)}\n`); });
    await Promise.allSettled(teardown.reverse().map(async close => close()));
  };
  const background = (work: Promise<unknown>) => { void work.catch(error => { if (!stopping()) process.stderr.write(`koa: ${errorText(error)}\n`); }); };
  const attached = attachments(join(dir, ATTACHMENTS));
  const previews = pathPreviews(facts);
  teardown.push(() => attached.close());
  let metricsWrites: Promise<void> | undefined;
  const appendMetric = (file: string, value: object) => {
    const line = JSON.stringify(value) + "\n";
    const write = (metricsWrites ?? Promise.resolve()).then(() => appendFile(file, line));
    metricsWrites = write.catch(() => {});
    return write;
  };
  if (metricsFile) teardown.push(watchLoop(sample => background(appendMetric(metricsFile, sample))));
    const changes = changeSignal();
    let reportedSession: string | undefined;
    let closeDialog: Extract<Dialog, { method: "close" }> | undefined;
    let rootReport: { state: "idle" | "working" | "done" | "error"; message: string; question?: string; title: string } = { state: "idle", message: "", title: "" };
    let statusWrite: { pending: RootStatus | undefined } | undefined;
    let sentRootLabel: string | undefined;
    const publishRoot = (mode: "status" | "unread" = "status") => {
      const question = closeDialog?.title ?? rootReport.question;
      if (view.surface?.type === "page") {
        const label = loaded && liveRecords(loaded.tree.root).totalLabel;
        if (mode === "unread" && label === sentRootLabel) return;
        sentRootLabel = label;
        const title = cleanLine(rootReport.title, 192), msg = cleanLine(question ?? rootReport.message, 2048);
        const status: RootStatus = { app: "koa", closeable: started, ...(title ? { title } : {}), ...(msg ? { msg } : {}), ...(label ? { label } : {}), ...(question ? { state: "blocked", kind: "question" } : { state: rootReport.state }) };
        if (statusWrite) { statusWrite.pending = status; return; }
        const current = view;
        const writing: { pending: RootStatus | undefined } = { pending: status };
        statusWrite = writing;
        background((async () => {
          try {
            while (writing.pending) {
              const next = writing.pending; writing.pending = undefined;
              await current.status(next).catch(error => {
                sentRootLabel = undefined;
                if (!stopping()) process.stderr.write(`koa: status: ${errorText(error)}\n`);
              });
            }
          } finally { statusWrite = undefined; }
        })());
      } else if (mode === "status") {
        const encoded = Buffer.from(cleanLine(question ?? rootReport.message, 2048)).toString("base64");
        write(`\x1b]7501;state=${question ? "blocked" : rootReport.state}:app=koa${question ? ":kind=question" : ""}${encoded ? `:msg=${encoded}` : ""}\x1b\\`);
      }
    };
    const publishDialogs = () => { for (const agent of active().tree.all()) agent.view.publish(true); publishRoot(); };
    const requestClose = () => {
      if (closeDialog || stopping()) return;
      const busy = active().tree.all().some(agent => !agent.stopping && (!!agent.view.state.turn || agent.view.state.bash.some(command => command.phase !== "completed") || [...agent.host.jobs.registry.jobs.values()].some(job => job.state.type === "running")));
      if (!busy) { stop('user'); return; }
      closeDialog = { id: randomUUID(), method: "close", title: "Close koa?", message: "A turn, a command or a job is still running." };
      publishDialogs();
    };
    let edit: { agent: Agent; opener: string; editor: ReturnType<typeof koaEditor> } | undefined;
    teardown.push(async () => { await edit?.editor.cancel(); });
    const rootName = () => root().view.state.name;
    const nameOf = (agent: Agent) => agent.parent ? agent.name : rootName();
    const chain = (agent: Agent): Agent[] => agent.parent ? [...chain(agent.parent), agent] : [agent];
    let scopeGeneration = 0;
    const rowsOf = new WeakMap<Agent, { extension: NonNullable<Agent['extension']>; generation: number; rows: State['agents'] }>();
    const refreshing = new WeakSet<Agent>();
    const agentsFor = (agent: Agent): State['agents'] => {
      const cached = rowsOf.get(agent);
      return cached && cached.extension === agent.extension ? cached.rows : [];
    };
    const refreshRows = (agent: Agent): void => {
      if (refreshing.has(agent)) return;
      refreshing.add(agent);
      background((async () => {
        try {
          let delay = 0;
          while (!agent.stopping && !stopping()) {
            const extension = agent.extension, cached = rowsOf.get(agent), generation = scopeGeneration;
            if (!extension || cached?.extension === extension && cached.generation === generation) return;
            const result = await extension.scope(0);
            if (agent.extension !== extension || scopeGeneration !== generation) { delay = 0; continue; }
            if (agent.stopping || stopping()) return;
            if (!result.ok) {
              delay = reconnectBackoff(delay, env);
              await setTimeout(delay, undefined, { ref: false, signal: lifetime.signal });
              continue;
            }
            const rows: State['agents'] = result.rows.flatMap(row => row.state === 'running' && row.named ?
              [{ name: row.name, target: row.where.type === 'process' ? { type: 'view', id: row.id } : { type: 'pane', pane: row.where.pane } }] : []);
            const previous = agentsFor(agent);
            rowsOf.set(agent, { extension, generation, rows });
            if (JSON.stringify(previous) !== JSON.stringify(rows)) agent.view.publish();
            return;
          }
        } finally { refreshing.delete(agent); }
      })());
    };
    const invalidateRows = () => {
      scopeGeneration++;
      const active = new Set<Agent>();
      for (const agent of loaded?.tree.all() ?? []) if (agent.view.feed.subscribed()) active.add(agent);
      for (const open of feeds.values()) if (open.feed.subscribed()) active.add(open.view.agent);
      for (const agent of active) refreshRows(agent);
    };
    let rosterRoot: { id: string | undefined; name: string; extension: Agent['extension'] } | undefined;
    const agentViewOf = (agent: Agent) => ({ id: agent.id, path: chain(agent).map(member => ({ id: member.id, name: nameOf(member), type: "agent" as const })), type: agent.parent ? 'subagent' as const : 'root' as const });
    const jobViewOf = (current: JobView, path: View["path"]): Extract<View, { type: 'job' }> => {
      const { agent } = current, id = current.job.id;
      const job: JobSnapshot = agent.host.jobs.snapshot(current.job);
      return { id, path: [...path, { id, name: job.name, type: "job" }], type: "job", job, record: jobRecord(agent, current.job) };
    };
    const pathEditor = !!facts.pane && !browser && !facts.runtime;
    const topicProjection = (agent: Agent) => {
      const { children, topics, snapshot } = liveRecords(agent);
      return { snapshot, topics, children: children.map((entry): TopicChild => {
        const topic = entry.topic;
        const started = entry.kind === 'job' ? Date.parse(entry.job.startedAt) : entry.agent.runtime ? Date.parse(entry.agent.session.sessionManager.getHeader()?.timestamp ?? '') : NaN;
        return { id: entry.record.id, view: entry.kind === 'agent' ? entry.agent.id : entry.job.id, kind: entry.kind, name: entry.record.title ?? '', state: entry.record.state, ...(entry.parent ? { parent: entry.parent } : {}), ...(topic ? { topic } : {}), ...(Number.isFinite(started) ? { started } : {}) };
      }) };
    };
    let rootRepublish = false;
    const republishRoot = () => { if (rootRepublish) return; rootRepublish = true; queueMicrotask(() => { rootRepublish = false; root().view.publish(); }); };
    const compose = (agent: Agent) => (own: Own): StateDraft => {
      const view = agentViewOf(agent);
      const common = { ...own, jobs: [...agent.host.jobs.registry.jobs.values()].filter(job => job.mode.type === 'job' && job.state.type === 'running').map(job => job.id), dialogs: closeDialog ? [closeDialog, ...own.dialogs] : own.dialogs, pathEditor, ...(agent === edit?.agent ? { edit: edit.editor.view() } : {}), agents: agentsFor(agent) };
      if (view.type !== 'root') return { ...common, view: { ...view, type: 'subagent' } };
      const { children, topics, snapshot } = topicProjection(agent);
      return { ...common, ...snapshot, topics: snapshot.topics.map(topic => ({ ...topic, record: topics.get(topic.id)?.record.id })), children, view: { ...view, type: 'root' } };
    };
    const makeView = (place: { type: 'root' } | { type: 'child'; agent: () => Agent; name: string; cwd: string }): AgentView => {
      const first = place.type === 'root';
      const agentRef = first ? () => loaded?.tree.root : place.agent;
      return createView({
        root: first ? () => loaded?.tree.topicModels : undefined,
        sessionEntryToContextMessages: entry => active().sdk.pi.sessionEntryToContextMessages(entry),
        dir: join(dir, randomUUID()), metrics: metricsFile !== undefined, attached, name: first ? args.name : place.name, cwd: first ? cwd : place.cwd, home: homedir(),
        agent: () => { const agent = agentRef(); if (!agent?.runtime) throw new Error("the agent is not started"); return { session: agent.runtime.session, runtime: agent.runtime, extension: agent.extension }; },
        compose: (own) => {
          const agent = agentRef();
          if (!agent) return { ...own, jobs: [], agents: [], pathEditor, topics: [], merged: [], children: [], view: { type: 'root', id: '', path: [] } };
          const state = compose(agent)(own);
          if (agent.parent) republishRoot();
          for (const open of feeds.values()) if (open.view.agent === agent) {
            const { editor: _editor, ...jobState } = own;
            open.feed.state({ ...jobState, dialogs: state.dialogs, pathEditor: state.pathEditor, agents: state.agents, jobs: state.jobs, view: jobViewOf(open.view, state.view.path), type: 'state' });
          }
          return state;
        },
        status: (value, message, dialog) => {
          if (first) {
            if (value === "clear") {
              if (view.surface?.type !== "page") write("\x1b]7501;state=clear\x1b\\");
            } else { rootReport = { ...rootReport, state: value, message, question: dialog }; publishRoot(); }
          }
        },
        title: own => {
          if (!first) return;
          const extension = agentRef()?.extension;
          if (rosterRoot?.id !== own.sessionId || rosterRoot?.name !== own.name || rosterRoot?.extension !== extension) {
            rosterRoot = { id: own.sessionId, name: own.name, extension }; invalidateRows();
          }
          if (own.sessionFile && own.sessionFile !== reportedSession && terminalReporter) {
            const argv = ['koa', ...restartArgs(own.sessionFile)];
            if (argv.length <= 64 && [...argv, cwd].every(value => !/[\x00-\x1f\x7f-\x9f]/u.test(value))) {
              reportResume(`argv=${argv.map(value => Buffer.from(value).toString('base64')).join(',')}:cwd=${Buffer.from(cwd).toString('base64')}`);
              reportedSession = own.sessionFile;
            }
          }
          rootReport.title = `koa - ${own.name} - ${basename(own.cwd)}`;
          if (view.surface?.type !== "page") write(`\x1b]0;${utf8Prefix(replaceControlCharacters(rootReport.title), 2048)}\x1b\\`);
          if (view.surface?.type === "page") publishRoot();
        },
        closed: stopping,
        cancelEditor: () => { if (edit && edit.agent === agentRef()) void edit.editor.cancel(); },
        shutdown: () => { if (first) stop('user'); },
        changed: () => { loaded?.tree.changed(); publishRoot("unread"); changes.fire(); },
      });
    };
    const rootView = makeView({ type: 'root' });
    type JobView = Extract<ResolvedView, { type: "job" }>;
    const feeds = new Map<string, { view: JobView; feed: ReturnType<typeof jobView> }>();
    const retire = (id: string) => {
      const open = feeds.get(id);
      if (!open || open.feed.subscribed()) return;
      open.feed.close();
      feeds.delete(id);
    };
    const jobFeed = (view: JobView) => {
      const id = view.job.id;
      let open = feeds.get(id);
      if (!open) {
        open = { view, feed: jobView(liveSource(view.job), () => retire(id)) };
        feeds.set(id, open);
        view.agent.view.publish();
      }
      return open.feed;
    };
    teardown.push(() => { for (const open of feeds.values()) open.feed.close(); });
    const buildTree = (pi: Awaited<ReturnType<typeof loadPi>>) => createTree({
      ...pi, name: args.name, model: args.model, runtime: args.runtime, facts, browser, pathEditor, skillPath, rootView,
      makeView: (agent, name, cwd) => makeView({ type: 'child', agent, name, cwd }),
      jobOutput: job => feeds.get(job.id)?.feed.output(),
      jobChanged: (agent, job) => {
        if (job.state.type === 'ended') {
          feeds.get(job.id)?.feed.expire(root().id);
          retire(job.id);
        }
        agent.view.publish();
        republishRoot();
      },
      beforeStop: agent => {
        invalidateRows();
        const parent = root().id, inside = (member: Agent) => chain(member).includes(agent);
        for (const member of active().tree.all()) if (inside(member)) member.view.feed.expire(parent);
        for (const open of feeds.values()) if (inside(open.view.agent)) open.feed.expire(parent);
        if (edit && inside(edit.agent)) void edit.editor.cancel();
        for (const [id, open] of [...feeds]) if (inside(open.view.agent)) retire(id);
        root().view.publish();
      },
      changed: invalidateRows,
      delivered: changes.fire,
      shutdown: () => stop('shutdown'),
      closeRoot: () => {
        if (view.surface?.type !== "page") return "refuse";
        setImmediate(requestClose);
        return "ack";
      },
    });
    teardown.push(() => { for (const child of loaded?.tree.all().slice(1) ?? []) child.view.close(); rootView.close(); });
    const ageError = (view: AgentView) => view.life.type === "starting" ? "pi is starting" : view.life.type === "picking" ? "select a session first" : "pi is not ready";
    const checkSession = (view: AgentView, id: unknown) => { if (id !== view.state.sessionId) throw refuse("pi session changed", { kind: "stale" }); };
    const checkFailed = (view: AgentView, id: unknown) => {
      checkSession(view, id);
      if (stopping() || view.life.type !== "failed") throw Error("the agent is already running");
    };
    const access = (agent: Agent, mode: Access, sessionId?: unknown) => {
      const { life } = agent.view;
      const running = agent.view.running() && !agent.stopping;
      switch (mode) {
        case "dialog":
          checkSession(agent.view, sessionId);
          if (stopping() || agent.stopping || life.type === "failed") throw new Error("pi is not running");
          break;
        case "session": case "ready": checkSession(agent.view, sessionId); if (!running) throw new Error(ageError(agent.view)); break;
        case "alive": checkSession(agent.view, sessionId); if (stopping() || agent.stopping || life.type === "failed" || life.type === "picking" || life.type === "switching" || life.type === "reloading") throw new Error("pi is not running"); break;
        case "failed": checkFailed(agent.view, sessionId); break;
        case "any": checkSession(agent.view, sessionId); break;
        default: { const unexpected: never = mode; throw new Error(unexpected); }
      }
    };
    const isRoot = (agent: Agent) => agent === root();
    const rootOnly = (agent: Agent, command: string, topic?: TopicId, sendId?: string): boolean => {
      if (isRoot(agent)) return false;
      agent.view.feed.notify(`/${command}: only in @${rootName()}'s view`, "warning", topic, sendId);
      return true;
    };
    const restartKoa = (agent: Agent, topic?: TopicId, sendId?: string): PromptResult => {
      try {
        const left = Promise.withResolvers<void>();
        restart(left.promise);
        return { disposition: "handled", action: { type: "reload" }, row: false, ...prepareStop(left.resolve) };
      } catch (error) {
        agent.view.feed.notify(`/restart: ${errorText(error)}`, "error", topic, sendId);
        return { disposition: "handled", action: { type: "none" }, row: true };
      }
    };
    const reloadBusy = () => active().tree.all().some(agent => agent.view.reloadBusy()) || !!edit?.editor.busy();
    let started = false;
    const startRoot = async () => {
      const v = rootView, file = v.state.sessionFile;
      const start = file === undefined ? selection : { type: 'session', file } as const;
      v.life = { type: start ? 'starting' : 'picking' }; v.resetSession(); v.newSessionScope(); v.publish(true);
      if (!start) {
        const packageRoot = piPackage(args.pi, env.PATH ?? '', cwd);
        const settings = packageRoot.then(loadPi);
        pendingPi = { packageRoot, settings };
        try { await settings; }
        catch (error) {
          if (v.life.type === 'picking' && !stopping()) { pendingPi = undefined; v.fail(error); }
        }
        return;
      }
      try {
        if (!loaded) {
          const packageRoot = pendingPi?.packageRoot ?? piPackage(args.pi, env.PATH ?? '', cwd);
          const [pi, commands] = await Promise.all([pendingPi?.settings ?? packageRoot.then(loadPi), packageRoot.then(commandCatalog)]);
          const fd = findFd(env.KOA_FD, pi.agentDir, env.PATH ?? "", cwd);
          if (!fd) process.stderr.write("koa: fd not found; file completion is unavailable\n");
          lifetime.signal.throwIfAborted();
          loaded = { ...pi, tree: buildTree(pi), fd, ...commands };
        }
        const { tree } = loaded;
        await tree.start(start);
        if (stopping()) return;
        v.refresh();
        refreshRows(root());
        if (!started) {
          started = true; tree.openInbox(); publishRoot();
          if (reloaded !== undefined) v.feed.notify(reloaded ? `restarted · ${reloaded} ${reloaded === 1 ? "subagent" : "subagents"} ended` : "reloaded", "info", parseTopicId(surfaceQuery?.get('topic')));
        }
      } catch (error) { if (!stopping()) v.fail(error); }
      finally { pendingPi = undefined; }
    };
    const reload = async (agent: Agent, topic?: TopicId, sendId?: string): Promise<PromptResult> => {
      const busy = reloadBusy();
      let failure: unknown;
      if (!busy) {
        const { tree } = active();
        const release = tree.freeze();
        const agents = tree.all();
        for (const member of agents) { member.view.cancelDialogs(); member.view.newSessionScope(); member.view.begin(); member.view.state.statuses = {}; }
        const v = root().view;
        v.life = { type: "reloading" }; v.publish();
        try {
          for (const member of agents) {
            if (!member.runtime || member.stopping) continue;
            await member.session.reload();
            member.view.refresh();
          }
          tree.reloadSettings();
        } catch (error) { failure = error ?? Error("reload failed"); }
        finally { release(); }
        if (v.life.type === "reloading") { v.life = { type: "ready" }; v.publish(); }
        for (const member of agents) member.view.replaySwitching();
      }
      const answer = (row: boolean): PromptResult => ({ disposition: "handled", action: { type: "none" }, row });
      const feed = agent.view.feed;
      if (failure !== undefined) { feed.notify(errorText(failure), "error", topic, sendId); return answer(true); }
      const page = await refresh().catch(() => undefined);

      const blocked = "a turn, a command, a queue, a dialog or an editor is open";


      if (!page) feed.notify("page could not be read · keeping the current page", "warning", topic, sendId);
      else if (page === 'server') {
        feed.notify(busy ? `agents not reloaded: ${blocked} · /restart needed to load the new koa` : "reloaded · /restart needed to load the new koa", busy ? "warning" : "info", topic, sendId);
      } else if (page === 'page') {
        feed.notify(busy ? `new page · agents not reloaded: ${blocked}` : "reloaded · new page", busy ? "warning" : "info", topic, sendId);
        reloadPages();
      } else feed.notify(busy ? `reload: not while ${blocked}` : "reloaded", busy ? "warning" : "info", topic, sendId);
      return answer(busy || !page);
    };
    const ensureAlive = (agent: Agent, owner: AgentSession) => { if (!alive(agent, owner)) throw refuse('pi session changed', { kind: 'stale' }); };
    const owned = ({ agent, valid }: Req, owner: AgentSession) => { ensureAlive(agent, owner); if (!valid()) throw refuse('pi session changed', { kind: 'stale' }); };
    const restoreAttachments = (v: AgentView, prompts: readonly QueuedPrompt[]) => v.attached.restore(prompts.flatMap(prompt => prompt.attachments.map(file => file.id)));
    const preparePrompt = async (req: Req, owner: AgentSession, { text, mode, files, topic, id, spoken }: { text: string; mode: PromptMode | "steer"; files: Awaited<ReturnType<AgentView["attached"]["prepare"]>>; topic?: TopicId; id?: string; spoken?: true }) => {
      const { agent } = req, v = agent.view;
      owned(req, owner);
      const message = [text, ...files.paths].filter(Boolean).join("\n");
      const typed = unknownMentions(text, agentsFor(agent).map(row => row.name), path => existsSync(resolve(v.state.cwd, path)));
      const discovered = typed.length ? (await agent.extension?.scope(0, true))?.rows.map(row => row.name) ?? [] : [];
      const unknown = typed.filter(name => !discovered.includes(name));
      owned(req, owner);
      const warning = unknown.length ? `${unknown.map(name => `@${name}`).join(", ")} ${unknown.length === 1 ? "matches" : "match"} no agent` : undefined;
      return async () => {
        ensureAlive(agent, owner);
        const sending = mode === 'follow_up' ? 'followUp' : 'steer';
        const entry = v.prompts.add(message, files.files, warning, topic, id, spoken);
        try {
          const disposition = await submitPrompt(v.hooks.notify, owner, message, {
            ...(files.images.length ? { images: files.images } : {}), ...(spoken && { expandPromptTemplates: false }), streamingBehavior: sending,
            accepted: result => { if (result === 'started') v.prompts.started(entry, id !== undefined); },
            queued: queued => { v.prompts.queued(entry, sending, queued); v.publish(); },
          });
          if (disposition === 'handled' && topic) v.dropEmptyTopic(topic);
          return disposition;
        } catch (error) {
          if (agent.runtime?.session === owner && !agent.stopping) v.settleBash();
          if (topic) v.dropEmptyTopic(topic);
          throw error;
        }
      };
    };
    const changeQueue = (value: { topic?: TopicId; id?: string }, req: Req, operation: 'clear' | 'remove') => {
      const { agent } = req, v = agent.view, owner = agent.session;
      return v.serial(async () => {
        owned(req, owner);
        const topic = parseTopicId(value.topic), id = operation === 'remove' ? value.id : undefined;
        if (operation === 'remove' && !id) throw new Error('A queue id is required');
        if (value.topic !== undefined && !topic || !agent.parent && id !== undefined && !topic) throw new Error('Invalid queue topic');

        const restored = v.prompts.takeBack(queuedMessages(owner), { id, topic });
        if (!restored) {
          if (id) throw refuse('The queue changed', { kind: 'stale' });
          return { steering: [], followUp: [] };
        }
        let discarded: QueuedPrompt[] = [];
        try {
          clearPrompts(owner, restored.taken);
          const all = [...restored.steering.map(entry => ({ entry, behavior: 'steer' as const })), ...restored.followUp.map(entry => ({ entry, behavior: 'follow_up' as const }))];
          const removed = (entry: QueuedPrompt) => id === undefined ? !topic || entry.topic === topic : entry.id === id;
          const returned = all.filter(({ entry }) => removed(entry)), keep = all.filter(({ entry }) => !removed(entry));
          restoreAttachments(v, all.map(({ entry }) => entry));
          for (const [done, { entry, behavior }] of keep.entries()) {
            try {
              owned(req, owner);
              const send = await preparePrompt(req, owner, { ...entry, mode: behavior, files: await v.attached.prepare(entry.attachments.map(file => file.id)) });
              const disposition = await send();
              if (disposition !== 'handled') v.attached.consume(entry.attachments.map(file => file.id), disposition === 'queued' ? 'queued' : 'used');
            } catch (error) {
              const unsent = all.filter(item => returned.includes(item) || keep.indexOf(item) >= done);
              discarded = unsent.map(({ entry }) => entry);
              throw refuse(errorText(error), { kind: 'unsent', steering: unsent.filter(item => item.behavior === 'steer').map(item => item.entry), followUp: unsent.filter(item => item.behavior === 'follow_up').map(item => item.entry) });
            }
          }
          discarded = returned.map(({ entry }) => entry);
          return { steering: returned.filter(item => item.behavior === 'steer').map(item => item.entry), followUp: returned.filter(item => item.behavior === 'follow_up').map(item => item.entry) };
        } finally {
          v.prompts.endClear();
          for (const entry of discarded) if (entry.topic) v.dropEmptyTopic(entry.topic);
          v.publish();
        }
      });
    };
    type Req = ResolvedView & { valid(): boolean };
    const sendPrompt = async (req: Req, { text, mode, attachments, topic, sendId, spoken }: { text: string; mode: PromptMode | 'steer'; attachments: string[]; topic?: TopicId; sendId?: string; spoken?: true }) => {
      const { agent } = req, v = agent.view, owner = agent.session, files = await v.attached.prepare(attachments);
      const { accepted } = await v.serial(async () => {
        if (topic) v.ensureTopic(topic);
        const submit = await preparePrompt(req, owner, { text, mode, files, topic, id: sendId, spoken });
        return { accepted: submit() };
      });
      const disposition = await accepted;
      if (disposition !== 'handled') v.attached.consume(attachments, disposition === 'queued' ? 'queued' : 'used');
      return disposition;
    };
    type PickerReq = { type: 'picking'; pi: NonNullable<typeof pendingPi> } | { type: 'agent'; agent: Agent };
    const topicRoute = (req: Req, handle: (view: AgentView) => ReturnType<AgentView['nameTopic']>) => {
      const { agent } = req, view = agent.view, owner = agent.session;
      return view.serial(async () => {
        owned(req, owner);
        if (agent.parent) throw new Error('Topics belong to the root view');
        const result = handle(view);
        switch (result.type) {
          case 'changed': case 'unchanged': return {};
          case 'unknown': throw new Error('The topic does not exist');
          case 'refused': switch (result.reason) {
            case 'running': throw new Error('The running topic cannot be archived');
            case 'same': throw new Error('A topic cannot merge into itself');
            case 'stale': throw refuse('The transcript changed', { kind: 'stale' });
            case 'row': throw new Error('The row has no turn');
          }
        }
      });
    };
    const topicId = (value: TopicId): TopicId => {
      const id = parseTopicId(value);
      if (!id) throw new Error('A valid topic id is required');
      return id;
    };
    const api: Program<Req, PickerReq>['api'] = {
      async attach(_req, file, signal) {
        if (stopping()) throw Error('koa is stopping');
        if (typeof file?.stream !== 'function') throw Error('Expected an upload');
        return attached.add(file, signal);
      },
      async detach(_req, { id }) { attached.remove(id); return {}; },
      async attachment(_req, { id }) { return attached.file(id); },
      async image({ agent }, _session, id, key) { return agent.view.feed.imageFile(id, key); },
      async stepFile({ agent }, _session, seq, index) {
        const path = Number.isSafeInteger(seq) && Number.isSafeInteger(index) && seq >= 0 && index >= 0 ? agent.view.feed.itemFile(seq, index) : undefined;

        const { cwd, home } = agent.view.state;
        return stepFileAt(path, cwd, home);
      },
      async pathPreview({ agent }, _session, token, signal) { return previews.file(token, agent.view.state.sessionId, agent, signal); },
      async jobLog(target) {
        if (target.type !== 'job') throw Error('no job is open');
        return snapshotFile(await openFile(target.job.mode.log), basename(target.job.mode.log));
      },
      async history({ agent }, { topic }) { return agent.view.feed.historyEntries(topic); },
      async rows({ agent }, request) {
        return request.type === 'page' ? agent.view.feed.rowsPage(request.scope, request.before) : agent.view.feed.rowsTop(request.scope);
      },
      async runs({ agent, valid }, value, signal) {
        const bad = () => { throw new Error('Invalid run address'); };
        const stale = () => { throw refuse('The transcript changed', { kind: 'stale' }); };
        const { type, epoch } = value, feed = agent.view.feed;
        if (epoch !== feed.epoch) return stale();
        if (type === 'work') {
          const { scope, keys } = value;
          if (!scope || !Array.isArray(keys) || keys.some(key => typeof key !== 'string') || new Set(keys).size !== keys.length) return bad();
          if (agent.parent ? scope.type !== 'agent' : scope.type !== 'session' && scope.type !== 'inbox'
            && (scope.type !== 'topic' || !parseTopicId(scope.topic))) return bad();
          const details = feed.workDetails(scope, keys);
          if (!details || !valid() || epoch !== feed.epoch) return stale();
          return { type, epoch, ...details };
        }
        const state = agent.view.state;
        const selected = value.topic === 'all' ? 'all' : parseTopicId(value.topic);
        if (value.topic !== undefined && !selected) return bad();
        if (agent.parent ? selected !== undefined : !selected) return stale();
        const refs: Ref[] = [], seen = new Set<string>();
        const integer = (part: number) => Number.isSafeInteger(part) && part >= 0;
        for (const ref of value.refs) {
          if (!integer(ref.seq) || !integer(ref.revision) || ref.part !== undefined && !integer(ref.part)) return bad();

          const key = ref.seq + ':' + (ref.part ?? 'all');
          if (seen.has(key)) return bad();
          seen.add(key);
          refs.push({ seq: ref.seq, revision: ref.revision, part: ref.part });
        }
        const snapshot = agent.parent ? undefined : agent.view.topicsState();
        const topics = snapshot?.topics ?? [], aliases = new Map(snapshot?.merged);
        const resolve = (topic: NonNullable<ReturnType<typeof parseTopicId>>) => {
          for (let next = aliases.get(topic); next; next = aliases.get(topic)) topic = next;
          return topic;
        };
        const visibility = selected === 'all'
          ? type === 'details' ? undefined : new Set(topics.filter(topic => !topic.archived).map(topic => topic.id))
          : selected && resolve(selected);
        const context = { fold: FOLD, cwd: displayPath(state.cwd, state.home), topicName: (id: NonNullable<ReturnType<typeof parseTopicId>>) => topics.find(topic => topic.id === resolve(id))?.name ?? 'New topic' };
        const counts: number[] = [], groups: { seq: number; text: string }[][] = [], details: { ref: Ref; steps: Step[] }[] = [];
        const needle = type === 'find' ? lowered(value.query) : '';
        const data = feed.iterateRuns(epoch, refs);
        if (data.type === 'invalid') return bad();
        if (data.type === 'stale') return stale();
        let visited = 0;
        for (const group of data.groups) {
          if (!group.current()) return stale();
          let count = 0;
          const parts: { seq: number; text: string }[] = [], steps: Step[] = [];
          for (const raw of group.items) {
            if (visited++ % 64 === 63) {
              await new Promise<void>(resolve => setImmediate(resolve));
              if (signal.aborted || !valid() || !group.current()) return stale();
            }
            const item = visibility ? shownInTopic(raw, visibility) : raw;
            for (const step of stepsForItem(item, group.ref.part)) {
              if (type === 'details') steps.push(step);
              else for (const segment of stepSegments(step, context, type)) {
                if (type === 'find') count += matchesIn(segment, needle).length;
                else parts.push({ seq: step.source.seq, text: segment.text });
              }
            }
          }
          if (type === 'find') counts.push(count);
          else if (type === 'copy') groups.push(parts);
          else details.push({ ref: group.ref, steps });
        }
        if (!valid() || epoch !== feed.epoch || data.groups.some(group => !group.current())) return stale();
        return type === 'find' ? { type, epoch, counts } : type === 'copy' ? { type, epoch, groups } : { type, epoch, groups: details };
      },
      async seen({ agent }, value) {
        const times = decodeSeenTimes(value.topics);
        if (!times) throw new Error('Invalid seen times');
        const view = agent.view;
        if (value.sessionId !== view.state.sessionId || !view.running()) throw refuse('pi session changed', { kind: 'stale' });
        view.acceptSeen(times);
        return {};
      },
      async jobEarlier(req, value, signal) {
        const reader = req.type !== 'job' || req.job.id !== value.id ? undefined : feeds.get(value.id)?.feed;
        if (!reader) throw new Error('that job is not open');
        const chunk = await reader.earlier(value.epoch, value.before, AbortSignal.any([signal, lifetime.signal]));
        if (!chunk || !req.valid()) throw refuse('that view changed', { kind: 'stale' });
        return chunk;
      },
      async jobStop(req, value) {
        if (req.type !== 'job' || value.id !== req.job.id) throw new Error('that job is not open');
        req.agent.host.jobs.stop(req.job);
        return {};
      },
      async complete({ agent, valid }, query, requestSignal) {
        if (!Number.isSafeInteger(query.pos) || query.pos < 0 || query.pos > query.text.length) throw new Error('Completion requires a cursor offset in the text');
        const v = agent.view;
        const bang = bashCommand(query.text), owner = agent.session, ownerSession = v.state.sessionId;
        const signal = AbortSignal.any([requestSignal, lifetime.signal, v.sessionStop, ...(bang ? [AbortSignal.timeout(2000)] : [])]);
        const { fd, catalog, completion } = active();
        const result = bang ? await shellComplete(query.text, query.pos, await (agent.extension?.completionContext(signal) ?? Promise.resolve({ type: 'unavailable' as const })), facts.ko ?? 'ko', env, signal, bang) : await complete(query.text, query.pos, { cwd: v.state.cwd, fd, env, signal, agents: async token => {
          const rows = (await agent.extension?.scope(0))?.rows ?? [];
          return agentCompletionItems(rows, rows, token);
        }, commands: async () => {
          if (v.life.type !== 'ready') return [];
          return [...completion, ...commandList(agent.session).filter(value => !catalog.some(builtin => builtin.name === value.name))];
        } });
        if (signal.aborted || owner !== agent.session || ownerSession !== v.state.sessionId || !valid()) throw refuse('pi session changed', { kind: 'stale' });
        return result;
      },
      async models({ agent }) { return { models: agent.session.modelRuntime.getAvailableSnapshot().map(({ id, provider }) => ({ id, provider })) }; },
      async prompt(req, value, signal) {
        const { agent } = req, v = agent.view, { text, sendId } = value;
        const builtin = parseCommand(text, active().catalog);
        const extension = !builtin && text.startsWith('/') && agent.session.extensionRunner.getCommand(text.slice(1).split(' ', 1)[0]);
        const prompt = builtin || extension ? { ...value, attachments: [] } : value;
        if (prompt.attachments.length > ATTACHMENT_LIMITS.files || !text.trim() && !prompt.attachments.length) throw new Error('Text or attachments are required');
        if (sendId !== undefined && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(sendId)) throw new Error('Invalid send id');
        const topic = parseTopicId(value.topic);
        if (!agent.parent && !topic && !builtin && !extension) throw refuse('A topic is required', { kind: 'topic_required' });
        if (agent.parent && value.topic !== undefined) throw new Error('A subagent has no topics');
        const bash = bashCommand(prompt.text);
        if (bash) {
          const refusal = prompt.attachments.length ? 'a command takes no attachments' : v.state.bash.some(item => item.phase !== 'completed') ? 'a command is already running' : v.state.bash.length >= MAX_PENDING_BASH ? 'too many commands wait for the turn to end' : !bash.command.trim() ? 'a command is required' : undefined;
          if (refusal) throw new Error(refusal);
          const { command: shellCommand, excludeFromContext } = bash;
          if (topic) v.prepareCommand(topic, shellCommand);
          const owner = agent.session, ownerSession = v.state.sessionId;
          let running: (Bash & { phase: 'running' | 'cancelling' }) | undefined;
          v.background((async () => {
            try {
              const id = v.nextBash();
              running = { id, ...(prompt.sendId ? { sendId: prompt.sendId } : {}), ...(topic ? { topic } : {}), command: shellCommand, excludeFromContext, phase: 'running', started: Date.now(), output: { text: '', cut: 0 } };
              v.state.bash.push(running); v.publish();
              const result = await runBash(owner, shellCommand, excludeFromContext, id);
              if (owner !== agent.session || ownerSession !== v.state.sessionId || !running || !v.state.bash.includes(running)) return;
              v.completeCommand(topic, prompt.sendId, running.started);
              const completed: Bash = { id: running.id, ...(prompt.sendId ? { sendId: prompt.sendId } : {}), ...(topic ? { topic } : {}), command: shellCommand, excludeFromContext, phase: 'completed', started: running.started, ended: Date.now(), result: bashResult(result) };
              v.state.bash = v.state.bash.map(item => item === running ? completed : item);
              v.clearBashTimer(); v.publish();
              v.settleBash();
            } catch (error) {
              if (running && v.state.bash.includes(running)) { v.state.bash = v.state.bash.filter(item => item !== running); v.settleBash(); v.publish(); v.feed.notify(errorText(error), 'error', topic, prompt.sendId); }
              else if (owner === agent.session && ownerSession === v.state.sessionId) throw error;
            }
          })());
          return { disposition: 'handled', action: { type: 'none' }, row: true };
        }
        if (builtin) {
          if (["new", "resume", "reload", "restart", "quit"].includes(builtin.command.name) && rootOnly(agent, builtin.command.name, topic, prompt.sendId)) {
            return { disposition: 'handled', action: { type: 'none' }, row: true }; }
          let row = false;
          const action = await dispatchCommand(builtin, {
            packageRoot: active().packageRoot, session: agent.session,
            lastAssistantText: () => v.feed.lastAssistantText(topic),
            notify: (text, level) => { row = true; v.feed.notify(text, level, topic, prompt.sendId); },
            outcome: result => { row = true; v.feed.command(result, topic, prompt.sendId); },
            stats: () => { row = true; v.feed.command({ type: 'session', stats: v.sessionStats(), name: v.state.name, model: v.state.model, thinking: v.state.thinking }, topic, prompt.sendId); },
            thinking: async level => {
              const parsed = v.state.levels.find(available => available === level.toLowerCase());
              if (!parsed) { row = true; v.feed.notify(`Unknown thinking level: ${level}`, 'warning', topic, prompt.sendId); return; }
              agent.session.setThinkingLevel(parsed); row = true; v.announce(topic, prompt.sendId);
            },
            setModel: async model => { await v.setModel(model); row = true; v.announce(topic, prompt.sendId); },
            compact: instructions => {
              if (v.compaction || v.compactRequest && !v.compactRequest.ended) return;
              row = true;
              const request = { ended: false, topic, sendId: prompt.sendId }; v.compactRequest = request;
              v.background(agent.session.compact(instructions).catch(error => { if (!request.ended) v.finishCompaction({ type: 'failed', message: errorText(error) }); }).finally(() => { if (v.compactRequest === request) v.compactRequest = undefined; }));
            },
          });
          if (action.type === 'quit') return { disposition: 'handled', action, row, ...await api.quit(req, value, signal) };
          if (action.type === 'reload') return reload(agent, topic, prompt.sendId);
          if (action.type === 'restart') return restartKoa(agent, topic, prompt.sendId);
          return { disposition: 'handled', action, row };
        }
        const disposition = await sendPrompt(req, { ...prompt, topic });
        return disposition === 'handled' ? { disposition, action: { type: 'none' }, row: false } : { disposition };
      },
      async abort(req, value) {
        owned(req, req.agent.session);
        if (await req.agent.view.abort(value.target) !== 'done') throw new Error('No command is running');
        return {};
      },
      topicsName(req, value) {
        const name = parseTopicName(value.name);
        if (!name) throw new Error('A valid topic name is required');
        return topicRoute(req, view => view.nameTopic(topicId(value.topic), name));
      },
      topicsArchive(req, value) { return topicRoute(req, view => view.archiveTopic(topicId(value.topic), value.archived)); },
      topicsMerge(req, value) { return topicRoute(req, view => view.mergeTopic(topicId(value.from), topicId(value.into))); },
      topicsTurn(req, { epoch, seq, topic }) {
        if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('A non-negative row number is required');
        return topicRoute(req, view => view.moveMessage(epoch, seq, topicId(topic)));
      },
      queueClear(req, value) { return changeQueue(value, req, 'clear'); },
      async queueRemove(req, value) { await changeQueue(value, req, 'remove'); return {}; },
      async model({ agent }, { provider, modelId }) {
        const found = agent.session.modelRuntime.getAvailableSnapshot().find(entry => entry.provider === provider && entry.id === modelId);
        if (!found) throw new Error(`Model not found: ${provider}/${modelId}`);
        await agent.view.setModel(found);
        return { id: found.id, provider: found.provider };
      },
      async thinking({ agent }, value) {
        if (!agent.view.state.levels.includes(value.level)) throw new Error('An available thinking level is required');

        agent.session.setThinkingLevel(value.level);
        return {};
      },
      async dialog({ agent }, value) {
        const dialog = agent.view.state.dialogs.find(dialog => dialog.id === value.id);
        if (!dialog) throw new Error("Dialog is not open");
        const answer = dialogBody(value, dialog);

        agent.view.removeDialog(dialog.id, answer);
        return {};
      },
      async editorPath({ agent, valid }, value, signal) {
        let input: string | { path: string };
        if (value.type === "attachment") {
          const ref = value.attachment;
          const path = Number.isSafeInteger(ref.seq) && Number.isSafeInteger(ref.index) && ref.seq >= 0 && ref.index >= 0 ? agent.view.feed.attachmentPath(ref.seq, ref.index) : undefined;
          if (path === undefined) throw new Error("An attached file is required");
          input = wholePath(path);
        } else if (value.type === "text" && typeof value.text === "string") input = value.text;
        else throw new Error("A valid editor path is required");
        const text = typeof input === "string" ? input : input.path;
        const self = facts.pane;
        if (!pathEditor || !self) return { type: "warning", text: `${text}: cannot open an editor here` };
        const context = await agent.extension?.completionContext(AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(5000)])) ?? { type: 'unavailable' as const };
        if (signal.aborted || !valid()) throw refuse("the session changed", { kind: 'stale' });
        return openPathEditor(input, context, active().agentDir, self, facts, valid, (path, place, name) => previews.add(path, place, agent.view.state.sessionId, name, agent));
      },
      async editorOpen({ agent }, { opener, text }) {
        if (!opener) throw new Error('An opener is required');
        if (edit?.editor.busy() && (edit.agent !== agent || edit.opener !== opener)) throw new Error('The editor is busy');
        if (!edit?.editor.busy()) {
          const editor = koaEditor({
            facts,
            agentDir: active().agentDir, cwd: () => agent.view.state.cwd, session: () => agent.view.state.sessionId, name: () => agent.view.state.name,
            replace: text => { agent.view.state.editor = { id: randomUUID(), text, opener }; agent.view.publish(); },
            notify: (text, level) => agent.view.feed.notify(text, level),
            changed: () => { if (edit?.editor === editor && !editor.busy()) edit = undefined; agent.view.publish(); },
          });
          edit = { agent, opener, editor };
        }
        const { editor } = edit, result = await editor.open(text);
        if (edit?.editor === editor && !editor.busy()) { edit = undefined; agent.view.publish(); }
        if ("error" in result) throw new Error(result.error);
        return result;
      },
      async editorAck({ agent }, { id }) {
        if (agent.view.state.editor?.id === id) { delete agent.view.state.editor; agent.view.publish(); }
        return {};
      },
      async quit({ agent }) {
        if (!isRoot(agent)) throw new Error(`/quit: only in @${rootName()}'s view`);
        return prepareStop(() => stop('user'));
      },
      async leave(_req, { token }) { leave(token); return {}; },
      async metrics(_req, value) {
        const file = metricsFile;
        if (!file) throw new Error('Metrics are disabled');
        const { view, samples, observations } = value;
        if (samples.length > 50 || observations.length > 200) throw new Error('Invalid metrics');
        const agent = view === undefined ? root() : active().tree.resolveView(view)?.agent;
        await appendMetric(file, { type: 'metrics', at: Date.now(), samples, observations, view, ...agent?.view.feed.metrics });
        return {};
      },
    };
    const switchSession = async (target: PickerReq, file: string | undefined, signal: AbortSignal) => {
      if (target.type === 'picking') {
        if (file !== undefined && !await stat(file).then(value => value.isFile(), () => false)) throw Error('That session file is gone');
        signal.throwIfAborted();
        if (stopping() || rootView.life.type !== 'picking' || pendingPi !== target.pi) throw refuse('pi session changed', { kind: 'stale' });
        selection = file !== undefined ? { type: 'session', file } : { type: 'new', id: undefined };
        await startRoot();
        return { cancelled: false };
      }
      const { tree } = active();
      if (rootView.state.bash.some(item => item.phase !== 'completed')) target.agent.session.abortBash();
      return file ? tree.switchSession(file) : tree.newSession();
    };
    function enter(session: Partial<Session>, scope: Scope): Req;
    function enter(session: Session, scope: PickerScope): PickerReq;
    function enter(session: Partial<Session>, scope: Scope | PickerScope): Req | PickerReq {
      if (scope.scope === 'picker') {
        if (!stopping() && rootView.life.type === 'picking' && pendingPi) {
          if (session.view) throw refuse('that view is gone', { kind: 'view_gone', view: session.view });
          checkSession(rootView, session.sessionId);
          return { type: 'picking', pi: pendingPi };
        }
        const { agent } = enter(session, { scope: 'agent', access: scope.access });
        if (!isRoot(agent)) throw new Error(`Session selection: only in @${rootName()}'s view`);
        return { type: 'agent', agent };
      }
      const { tree } = active();
      if (scope.scope === 'root') return { type: 'agent', agent: tree.root, valid: () => !tree.root.stopping };
      const id = session.view ?? tree.root.id, target = tree.resolveView(id);
      if (!target || target.agent.stopping) throw refuse('that view is gone', { kind: 'view_gone', view: id });
      const { agent } = target, entrySession = agent.view.state.sessionId;
      const valid = () => agent.view.state.sessionId === entrySession && !agent.stopping && tree.all().includes(agent) && (target.type !== 'job' || target.job.state.type === 'running');
      if (target.type === 'job' && scope.scope === 'agent') throw new Error('a job view takes no agent action');
      if (!valid()) throw refuse('pi session changed', { kind: 'stale' });
      access(agent, scope.access, session.sessionId);
      return { ...target, valid };
    }
    const voice = createVoice({
      root: rootView, tree: () => active().tree, changes, noteMs: Number(env.KOA_VOICE_NOTE_MS) || 15000, stopping, unavailable: () => ageError(rootView),
      skill: text => active().sdk.pi.parseSkillBlock(text),
      send: (agent, text, topic, sendId) => sendPrompt(enter({ sessionId: agent.view.state.sessionId, view: agent.id }, { scope: 'agent', access: 'session' }),
        { text, mode: 'steer', attachments: [], topic, sendId, spoken: true }),
    });
    const instance = bind<Req, PickerReq>({
      enter,
      picker: {
        async sessionsList(target, request, signal) {
          const scan = AbortSignal.any([signal, lifetime.signal]);
          const { sdk, sessionDirectory } = target.type === 'picking' ? await target.pi.settings : active();
          scan.throwIfAborted();
          const targetCwd = target.type === 'picking' ? cwd : target.agent.session.sessionManager.getCwd();
          return { rows: await listSessions(sdk, targetCwd, sessionDirectory, request.scope, scan) };
        },
        sessionsSwitch(target, { path }, signal) {
          if (typeof path !== 'string' || !path) throw new Error('A session path is required');
          return switchSession(target, path, signal);
        },
        sessionsNew: (target, _request, signal) => switchSession(target, undefined, signal),
      },
      async agentStart(session) {
        if (!loaded) {
          if (session.view) throw refuse('that view is gone', { kind: 'view_gone', view: session.view });
          checkFailed(rootView, session.sessionId);
          await startRoot();
        } else {
          const { agent } = enter(session, { scope: 'agent', access: 'failed' });
          if (isRoot(agent)) await startRoot(); else await loaded.tree.retry(agent);
        }
        return {};
      },
      closeDialog(value) {
        if (!closeDialog || value.id !== closeDialog.id) return;
        const answer = dialogBody(value, closeDialog);

        if (answer.type === 'confirmed' && answer.confirmed) return prepareStop(() => stop('user'));
        closeDialog = undefined; publishDialogs();
        return {};
      },
      api,
      events: (subscriber, view, request) => {
        send(subscriber, JSON.stringify({ type: 'hello', process: uploadLifetime, schema: schema.info.version, ...(metrics ? { metrics } : {}) } satisfies PageRecord), 'live');
        const tree = loaded?.tree;
        const id = view ?? tree?.root.id ?? '';
        const open = (feed: AgentView['feed']) => {
          if (request.type === 'rows') feed.openRows(subscriber, id, request.cursor ?? undefined);
          else feed.openEvents(subscriber, id);
        };
        if (!tree && !id) { open(rootView.feed); return; }
        const target = tree?.resolveView(id);
        if (!target || target.agent.stopping) {
          send(subscriber, JSON.stringify({ type: 'view_gone', view: id, parent: tree?.root.id ?? '' } satisfies PageRecord), 'end');
          return;
        }
        if (facts.insideKo && !root().extension?.paneScopeLive()) scopeGeneration++;
        refreshRows(target.agent);
        if (target.type === 'job') jobFeed(target).open(subscriber, id, request.type === 'events' ? request.cursor ?? undefined : undefined);
        else open(target.agent.view.feed);
      },
    });
    const show = (supported: boolean) => { if (!stopping() && !supported) write("koa: this client does not show webviews; the page is still served\n"); };
    view.on("supported", show);
    teardown.push(() => view.off("supported", show));
    show(view.supported);
    background(startRoot());
    return { value: { ...instance, voice }, stop: shutdown, exit() { loaded?.tree.exit(); removeDir(); }, fault() {
      if (tty && facts.pane && facts.ko) { try { apiCallSync(facts, "PATCH", `/panes/${facts.pane}`, { close: "keep" }, 2000, facts.ko); } catch {} }
    }, restart: () => ({
      args: restartArgs(rootView.state.sessionFile),
      env: { KOA_RELOAD: String(loaded?.tree.all().filter(member => member.parent).length ?? 0),
        ...(resumeToken ? { OSC7577_TOKEN: resumeToken } : {}) },
    }) };
});
