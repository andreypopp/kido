#!/usr/bin/env node
import { enableCompileCache } from "node:module";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, stat, writeFile } from "node:fs/promises";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, join, resolve } from "node:path";
import { unknownMentions } from "./token.ts";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentSession, SlashCommandSource } from "@earendil-works/pi-coding-agent";
import { bashResult } from "./koa-transcript.ts";
import { later } from "./koa-timer.ts";
import { respond, serveFile, wrongPostType } from "./koa-http.ts";
import { reloadPages, send } from "./koa-feed.ts";
import { events } from "./koa-events.ts";

import { calls } from './koa-calls.ts';
import { bind, refuse, type Access, type Api, type Program } from "./koa-program.ts";
import { dispatcher } from "../webview/app/server.ts";
import { decodeSeenTimes } from './koa-seen.ts';
import { errorText, cleanLine, replaceControlCharacters, utf8Prefix } from "./text.ts";
import { webview, type RootStatus } from "../webview/index.ts";
import { APP_BUILD, assemblePage, readPage, type PageSource } from "./koa-assemble.ts";
import { complete, findFd } from "./koa-complete.ts";
import { exportParts, findSegments, FOLD, lowered, matchesIn } from './page/find.ts';
import { shownInTopic, type Source } from './runs.ts';
import { pickSession, piPackage } from "./koa-child.ts";
import { loadSdk } from "./koa-sdk.ts";
import { parseKoaArgs, restartArgs, startupResult } from "./koa-args.ts";
import { shellComplete } from "./koa-shell.ts";
import { attachments, stepFile, UPLOAD_IDLE_MS } from "./koa-attach.ts";
import { commandCatalog, parseCommand, dispatchCommand } from './koa-commands.ts';
import { installedIdentity } from './koa-identity.ts';
import { bashCommand } from "./prompt.ts";
import { koaEditor, openPathEditor } from "./koa-editor.ts";
import { displayPath, wholePath } from "./path-token.ts";
import { pathPreviews } from './koa-path-preview.ts';
import { findOnPath, apiArgs } from "./runtime-exec.ts";
import { jobView, liveSource } from "./koa-job-view.ts";
import { parseTopicId, parseTopicName, type TopicId, type JobSnapshot } from "./records.ts";
import type { Agent, ResolvedView, Tree } from "./koa-agents.ts";
import { jobRecord, liveRecords } from "./koa-status.ts";
import type { AgentView, Own, TopicModels } from "./koa-view.ts";
import { agentCompletionItems, reconnectBackoff } from "./agents.ts";
import { setTimeout } from 'node:timers/promises';
import { ATTACHMENT_LIMITS, type ViewGone, type QueuedPrompt, type PromptMode, type PageRecord, type State, type ThinkingLevel, type Dialog, type TopicChild, type CompletionCommand, type PromptResult, type SessionStats, type Bash, type View, type Ref } from "./koa-records.ts";

enableCompileCache();

type DialogAnswer = { cancelled: true } | { confirmed: boolean } | { value: string };
function dialogBody(answer: Parameters<Api['dialog']>[0], dialog: Dialog): DialogAnswer {
  if ("cancelled" in answer && answer.cancelled) return { cancelled: true };
  if (dialog.method === "confirm" || dialog.method === "close") {
    if ("confirmed" in answer && answer.confirmed !== undefined) return { confirmed: answer.confirmed };
  } else if ("value" in answer && answer.value !== undefined && (dialog.method !== "select" || dialog.options.includes(answer.value))) return { value: answer.value };
  throw new Error("A valid dialog answer is required");
}

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const thinkingLevelsMatch: Same<ThinkingLevel, import("@earendil-works/pi-agent-core").ThinkingLevel> = true;
const statsMatch: Same<SessionStats, ReturnType<AgentSession['getSessionStats']>> = true;
const commandSourcesMatch: Same<Exclude<CompletionCommand["source"], 'builtin'>, SlashCommandSource> = true;
void [thinkingLevelsMatch, commandSourcesMatch, statsMatch];

const MAX_PENDING_BASH = 16;
const QUIT_REPLY_MS = 1000;
const HOST_STOP_MS = 5000;

async function main(): Promise<void> {
  const resumeToken = process.env.OSC7577_TOKEN;
  delete process.env.OSC7577_TOKEN;
  let terminalReporter = false;
  const reportResume = (body: string) => {
    if (!resumeToken || !terminalReporter) return;
    const payload = `pid=${process.pid}:time=${Math.floor(Date.now() / 1000)}:${body}`;
    if (Buffer.byteLength(payload) + 69 > 4096) return;
    process.stdout.write(`\x1b]7577;${payload}:mac=${createHash('sha256').update(payload + ':' + resumeToken).digest('hex')}\x1b\\`);
  };
  process.stderr.on("error", () => {});
  process.stdout.on("error", () => {});
  const pane = process.env.KO_PANE, ko = findOnPath("ko");
  let crashed = false;
  process.on("uncaughtException", error => {
    if (crashed) return;
    crashed = true;
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    if (process.stdout.isTTY && pane && ko) { try { spawnSync(ko, apiArgs("PATCH", `/panes/${pane}`, { close: "keep" }), { input: JSON.stringify({ close: "keep" }), timeout: 2000, stdio: ["pipe", "ignore", "ignore"] }); } catch {} }
    process.exit(1);
  });
  const reloaded = process.env.KOA_RELOAD === undefined ? undefined : Number(process.env.KOA_RELOAD);
  delete process.env.KOA_RELOAD;
  const location = pathToFileURL(process.argv[1] ?? "");
  const parsed = parseKoaArgs(process.argv.slice(2));
  if (parsed.values.help) {
    process.stdout.write(`Usage: koa [options] [messages...]

Session:
  --continue, -c         Continue the latest session
  --resume, -r           Select a session
  --session FILE         Resume a session file
  --session-id ID        Set a new session id
  --fork FILE            Fork a session file
  --no-session           Do not save the session
  --session-dir DIR      Set the session directory

Model:
  --name, -n NAME        Set the agent name
  --model MODEL          Select a model
  --provider PROVIDER    Select a provider
  --thinking LEVEL       Set the thinking level
  --models MODELS        Set the model scope

Tools and context:
  --tools, -t TOOLS      Select tools
  --exclude-tools TOOLS  Exclude tools
  --no-tools             Disable tools
  --no-builtin-tools     Disable built-in tools
  --extension, -e PATH   Load an extension (repeatable)
  --no-extensions        Disable extension discovery
  --skill PATH           Load skills (repeatable)
  --no-skills            Disable skill discovery
  --prompt-template PATH Load prompt templates (repeatable)
  --no-prompt-templates  Disable prompt template discovery
  --no-context-files     Disable context files
  --no-mcp               Disable MCP
  --system-prompt TEXT   Set the system prompt
  --append-system-prompt TEXT
                        Append to the system prompt (repeatable)

Trust and network:
  --approve, -a          Approve the project
  --no-approve           Do not approve the project
  --offline              Disable network access

Koa:
  --help, -h             Show this help
  --browser              Open the page in a browser
  --pi PATH              Use this pi executable
  --metrics PATH         Write rendering metrics
  --metrics-mode MODE    Select applied, frame or probe metrics
  --runtime NAME         Route tools to a runtime

Use --option=value for a value that starts with -.
Everything after -- is message text.
`);
    return;
  }
  const browser = !!parsed.values.browser;
  const metricsFile = parsed.values.metrics;
  const metricsMode = parsed.values['metrics-mode'];
  if (metricsMode !== undefined && metricsMode !== 'applied' && metricsMode !== 'frame' && metricsMode !== 'probe') throw new Error("--metrics-mode requires applied, frame or probe");
  if (metricsMode && !metricsFile) throw new Error("--metrics-mode requires --metrics");
  const executable = parsed.values.pi ?? "pi";
  const pass = restartArgs(parsed, undefined);
  const metrics = metricsFile ? metricsMode ?? "frame" : undefined;
  type Served = { html: string; instance: string; hash: string };
  const source = await readPage(location), instance = randomUUID();
  let served: Served = { html: assemblePage(source, instance, metrics), instance, hash: source.hash };
  const swapPage = (source: PageSource) => {
    const instance = randomUUID();
    served = { html: assemblePage(source, instance, metrics), instance, hash: source.hash };
    reloadPages();
  };
  const identity = await installedIdentity(location).catch(() => undefined);


  const uploadIdleMs = Number(process.env.KOA_UPLOAD_IDLE_MS ?? UPLOAD_IDLE_MS);
  if (!Number.isFinite(uploadIdleMs) || uploadIdleMs <= 0) throw Error("KOA_UPLOAD_IDLE_MS must be positive");
  const packageRoot = await piPackage(executable, process.env.PATH ?? '');
  if (!packageRoot) throw Error(`cannot find pi's package from ${executable}`);
  const sdk = await loadSdk(packageRoot);
  const checked = startupResult(sdk.pi.parseArgs(pass));
  if ('error' in checked) throw Error(checked.error);
  let initialMessages: string[] = reloaded !== undefined ? [] : checked.messages;
  const resume = reloaded === undefined && checked.resume;
  const koaAgents = await import('./koa-agents.ts');
  const { createView } = await import('./koa-view.ts');
  const agentDir = sdk.pi.getAgentDir();
  const { catalog, completion } = await commandCatalog(packageRoot);
  let restoredSession: string | undefined;
  if (resume && browser && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error("--resume requires a terminal; use --session FILE");
  if (metricsFile) await writeFile(metricsFile, "");
  let reloading = false;
  const teardown: (() => void | Promise<void>)[] = [];
  let shutdownPromise: Promise<void> | undefined;
  let stopHost: (() => Promise<void>) | undefined;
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
  const shutdown = () => shutdownPromise ??= (async () => {
    clearTimeout(pendingStop?.timer); pendingStop = undefined;
    const stopped = Promise.resolve(stopHost?.()).catch(error => { process.stderr.write(`koa: ${errorText(error)}\n`); });
    await Promise.race([stopped, new Promise<void>(resolve => { later(resolve, HOST_STOP_MS).unref(); })]);
    await Promise.allSettled(teardown.reverse().map(async close => close()));
  })();
  const flushed = () => Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(resolve => { const timer = later(resolve, QUIT_REPLY_MS); stream.write("", () => { clearTimeout(timer); resolve(); }); })));
  const quit = (cause: 'user' | 'shutdown' = 'user') => { if (cause === 'user') reportResume('clear=1'); return shutdown().then(flushed).then(() => process.exit(process.exitCode ?? 0)); };
  const start = async () => {
    let metricsWrites: Promise<void> | undefined;
    const dir = mkdtempSync(join(tmpdir(), `koa-${process.pid}-`));
    const removeDir = () => { try { rmSync(dir, { recursive: true, force: true }); } catch (error) { process.stderr.write(`koa: ${errorText(error)}\n`); } };
    process.once("exit", removeDir);
    teardown.push(() => { removeDir(); process.off("exit", removeDir); });
    const fd = findFd(process.env.KOA_FD, agentDir, process.env.PATH ?? "");
    if (!fd) process.stderr.write("koa: fd not found; file completion is unavailable\n");
    const lifetime = new AbortController();
    teardown.push(() => lifetime.abort());
    let stopping = false;
    teardown.push(() => { stopping = true; });
    const background = (work: Promise<unknown>) => { void work.catch(error => { if (!stopping) process.stderr.write(`koa: ${errorText(error)}\n`); }); };
    const attached = attachments(join(dir, "attachments"), uploadIdleMs);
    const previews = pathPreviews();
    teardown.push(() => attached.close());
    const root = () => tree.root;
    let view: Awaited<ReturnType<typeof webview>> | undefined;
    let reportedSession: string | undefined;
    let closeDialog: Extract<Dialog, { method: "close" }> | undefined;
    let rootReport: { state: "idle" | "working" | "done" | "error"; message: string; question?: string; title: string } = { state: "idle", message: "", title: "" };
    let statusWrite: { pending: RootStatus | undefined } | undefined;
    const publishRoot = () => {
      if (!view) return;
      const question = closeDialog?.title ?? rootReport.question;
      if (view.surface?.type === "page") {
        const title = cleanLine(rootReport.title, 192), msg = cleanLine(question ?? rootReport.message, 2048);
        const status: RootStatus = { app: "koa", closeable: started, ...(title ? { title } : {}), ...(msg ? { msg } : {}), ...(question ? { state: "blocked", kind: "question" } : { state: rootReport.state }) };
        if (statusWrite) { statusWrite.pending = status; return; }
        const current = view;
        const writing: { pending: RootStatus | undefined } = { pending: status };
        statusWrite = writing;
        background((async () => {
          try {
            while (writing.pending) {
              const next = writing.pending; writing.pending = undefined;
              await current.status(next).catch(error => { if (!stopping) process.stderr.write(`koa: status: ${errorText(error)}\n`); });
            }
          } finally { statusWrite = undefined; }
        })());
      } else {
        const encoded = Buffer.from(cleanLine(question ?? rootReport.message, 2048)).toString("base64");
        process.stdout.write(`\x1b]7501;state=${question ? "blocked" : rootReport.state}:app=koa${question ? ":kind=question" : ""}${encoded ? `:msg=${encoded}` : ""}\x1b\\`);
      }
    };
    const publishDialogs = () => { for (const agent of tree.all()) agent.view.publish(true); publishRoot(); };
    const requestClose = () => {
      if (closeDialog || stopping) return;
      const busy = tree.all().some(agent => !agent.stopping && (!!agent.view.state.turn || agent.view.state.bash.some(command => command.phase !== "completed") || [...agent.host.jobs.registry.jobs.values()].some(job => job.state.type === "running")));
      if (!busy) { background(quit()); return; }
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
          while (!agent.stopping && !stopping) {
            const extension = agent.extension, cached = rowsOf.get(agent), generation = scopeGeneration;
            if (!extension || cached?.extension === extension && cached.generation === generation) return;
            const result = await extension.scope(0);
            if (agent.extension !== extension || scopeGeneration !== generation) { delay = 0; continue; }
            if (agent.stopping || stopping) return;
            if (!result.ok) {
              delay = reconnectBackoff(delay);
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
      for (const agent of tree.all()) if (agent.view.feed.subscribed()) active.add(agent);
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
    const facts = koaAgents.hostFacts(process.env);
    const pathEditor = !!facts.pane && !browser && !facts.runtime;
    const topicProjection = (agent: Agent) => {
      const { children, topics, snapshot, keep } = liveRecords(agent);
      return { snapshot, topics, keep, children: children.map((entry): TopicChild => {
        const topic = entry.topic;
        const started = entry.kind === 'job' ? Date.parse(entry.job.startedAt) : entry.agent.runtime ? Date.parse(entry.agent.session.sessionManager.getHeader()?.timestamp ?? '') : NaN;
        return { id: entry.record.id, view: entry.kind === 'agent' ? entry.agent.id : entry.job.id, kind: entry.kind, name: entry.record.title ?? '', state: entry.record.state, ...(entry.parent ? { parent: entry.parent } : {}), ...(topic ? { topic } : {}), ...(Number.isFinite(started) ? { started } : {}) };
      }) };
    };
    let rootRepublish = false;
    const republishRoot = () => { if (rootRepublish) return; rootRepublish = true; queueMicrotask(() => { rootRepublish = false; root().view.publish(); }); };
    const compose = (agent: Agent) => (own: Own): State => {
      const view = agentViewOf(agent);
      const common = { ...own, jobs: [...agent.host.jobs.registry.jobs.values()].filter(job => job.mode.type === 'job' && job.state.type === 'running').map(job => job.id), dialogs: closeDialog ? [closeDialog, ...own.dialogs] : own.dialogs, pathEditor, ...(agent === edit?.agent ? { edit: edit.editor.view() } : {}), agents: agentsFor(agent) };
      if (view.type !== 'root') return { ...common, view: { ...view, type: 'subagent' } };
      const { children, topics, snapshot } = topicProjection(agent);
      return { ...common, ...snapshot, topics: snapshot.topics.map(topic => ({ ...topic, record: topics.get(topic.id)?.record.id })), children, view: { ...view, type: 'root' } };
    };
    const makeView = (agentRef: () => Agent, parent: Agent | undefined, name: string | undefined, cwd: string, topics: TopicModels | undefined): AgentView => {
      const first = !parent;
      return createView({
        root: topics,
        sessionEntryToContextMessages: sdk.pi.sessionEntryToContextMessages,
        dir: join(dir, randomUUID()), metrics: metricsFile !== undefined, attached, name, cwd: first ? process.cwd() : cwd, home: homedir(),
        agent: () => { const agent = agentRef(); if (!agent.runtime) throw new Error("the agent is not started"); return { session: agent.runtime.session, runtime: agent.runtime, extension: agent.extension }; },
        compose: (own) => {
          const agent = agentRef(), state = compose(agent)(own);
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
              if (view && view.surface?.type !== "page") process.stdout.write("\x1b]7501;state=clear\x1b\\");
            } else { rootReport = { ...rootReport, state: value, message, question: dialog }; publishRoot(); }
          }
        },
        title: own => {
          if (!first) return;
          const extension = agentRef().extension;
          if (rosterRoot?.id !== own.sessionId || rosterRoot?.name !== own.name || rosterRoot?.extension !== extension) {
            rosterRoot = { id: own.sessionId, name: own.name, extension }; invalidateRows();
          }
          if (own.sessionFile && own.sessionFile !== reportedSession && terminalReporter) {
            const args = restartArgs(parsed, own.sessionFile), end = args.indexOf('--');
            const argv = ['koa', ...args.slice(0, end === -1 ? undefined : end)], cwd = process.cwd();
            if (argv.length <= 64 && [...argv, cwd].every(value => !/[\x00-\x1f\x7f-\x9f]/u.test(value))) {
              reportResume(`argv=${argv.map(value => Buffer.from(value).toString('base64')).join(',')}:cwd=${Buffer.from(cwd).toString('base64')}`);
              reportedSession = own.sessionFile;
            }
          }
          rootReport.title = `koa - ${own.name} - ${basename(own.cwd)}`;
          if (view && view.surface?.type !== "page") process.stdout.write(`\x1b]0;${utf8Prefix(replaceControlCharacters(rootReport.title), 2048)}\x1b\\`);
          if (view?.surface?.type === "page") publishRoot();
        },
        closed: () => stopping,
        cancelEditor: () => { if (edit?.agent === agentRef()) void edit.editor.cancel(); },
        shutdown: () => { if (first) background(quit()); },
        changed: () => tree?.changed(),
      });
    };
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
    const tree: Tree = koaAgents.createTree({
      sdk, args: sdk.pi.parseArgs(restartArgs(parsed, undefined)), cwd: process.cwd(), agentDir, facts, browser, pathEditor, makeView,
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
        for (const member of tree.all()) if (inside(member)) member.view.feed.expire(parent);
        for (const open of feeds.values()) if (inside(open.view.agent)) open.feed.expire(parent);
        if (edit && inside(edit.agent)) void edit.editor.cancel();
        for (const [id, open] of [...feeds]) if (inside(open.view.agent)) retire(id);
        root().view.publish();
      },
      changed: invalidateRows,
      shutdown: () => background(quit('shutdown')),
      closeRoot: () => {
        if (view?.surface?.type !== "page") return "refuse";
        setImmediate(requestClose);
        return "ack";
      },
    });
    teardown.push(() => { for (const agent of tree.all()) agent.view.close(); });
    stopHost = async () => { stopping = true; for (const agent of tree.all()) agent.view.cancelDialogs(); await tree.dispose(); };
    const ageError = (agent: Agent) => agent.view.life.type === "starting" ? "pi is starting" : "pi is not ready";
    const checkSession = (agent: Agent, id: unknown) => { if (id !== agent.view.state.sessionId) throw refuse("pi session changed", { kind: "stale" }); };
    const access = (agent: Agent, mode: Access, sessionId?: unknown) => {
      const { life } = agent.view;
      const running = agent.view.running() && !agent.stopping;
      switch (mode) {
        case "dialog":
          checkSession(agent, sessionId);
          if (stopping || agent.stopping || life.type === "failed") throw new Error("pi is not running");
          break;
        case "session": case "ready": checkSession(agent, sessionId); if (!running) throw new Error(ageError(agent)); break;
        case "alive": checkSession(agent, sessionId); if (stopping || agent.stopping || life.type === "failed" || life.type === "switching" || life.type === "reloading") throw new Error("pi is not running"); break;
        case "failed": checkSession(agent, sessionId); if (stopping || life.type !== "failed") throw new Error("the agent is already running"); break;
        case "any": checkSession(agent, sessionId); break;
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
      const source = existsSync(new URL("page/page.ts", location));
      const found = source ? process.execPath : findOnPath("koa");
      if (!found) {
        agent.view.feed.notify("/restart: koa was not found on PATH", "error", topic, sendId);
        return { disposition: "handled", action: { type: "none" }, row: true };
      }
      const restart = () => {
        if (reloading) return;
        reloading = true;
        const ended = tree.all().filter(agent => agent.parent).length;
        void shutdown().then(() => Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(resolve => { const timer = later(resolve, QUIT_REPLY_MS); stream.write("", () => { clearTimeout(timer); resolve(); }); })))).then(() => { if (!process.execve) throw Error("this node has no process.execve"); process.execve(found, [found, ...(source ? [fileURLToPath(location)] : []), ...restartArgs(parsed, root().view.state.sessionFile, true)], { ...process.env, KOA_RELOAD: String(ended), ...(resumeToken ? { OSC7577_TOKEN: resumeToken } : {}) }); }).catch(error => { process.stderr.write(`koa: reload: ${errorText(error)}\n`); process.exitCode = 1; });
      };

      return { disposition: "handled", action: { type: "reload" }, row: false, ...prepareStop(restart) };
    };
    const reloadBusy = () => tree.all().some(agent => agent.view.reloadBusy()) || !!edit?.editor.busy();
    const startRoot = async () => {
      const v = root().view;
      v.life = { type: "starting" }; v.resetSession(); v.newSessionScope(); v.publish(true);
      try {
        await tree.start(sdk.pi.parseArgs(restartArgs(parsed, v.state.sessionFile ?? restoredSession)));
        restoredSession = undefined;
        v.refresh();
        refreshRows(root());
        if (!started) { started = true; tree.openInbox(); publishRoot(); }
        return true;
      } catch (error) { v.fail(error); return false; }
    };
    let started = false;
    const reload = async (agent: Agent, topic?: TopicId, sendId?: string): Promise<PromptResult> => {
      const busy = reloadBusy();
      let failure: unknown;
      if (!busy) {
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
        } catch (error) { failure = error ?? Error("reload failed"); }
        finally { release(); }
        if (v.life.type === "reloading") { v.life = { type: "ready" }; v.publish(); }
        for (const member of agents) member.view.replaySwitching();
      }
      const answer = (row: boolean): PromptResult => ({ disposition: "handled", action: { type: "none" }, row });
      const feed = agent.view.feed;
      if (failure !== undefined) { feed.notify(errorText(failure), "error", topic, sendId); return answer(true); }
      const page = await readPage(location).catch(() => undefined);
      const now = await installedIdentity(location).catch(() => undefined);
      const blocked = "a turn, a command, a queue, a dialog or an editor is open";
      if (identity !== undefined && now !== undefined && now !== identity) {
        feed.notify(busy ? `agents not reloaded: ${blocked} · /restart needed to load the new koa` : "reloaded · /restart needed to load the new koa", busy ? "warning" : "info", topic, sendId);
      } else if (!page) feed.notify("page could not be read · keeping the current page", "warning", topic, sendId);
      else if (identity !== undefined && now === identity && page.hash !== served.hash) {
        feed.notify(busy ? `new page · agents not reloaded: ${blocked}` : "reloaded · new page", busy ? "warning" : "info", topic, sendId);
        swapPage(page);
      } else feed.notify(busy ? `reload: not while ${blocked}` : "reloaded", busy ? "warning" : "info", topic, sendId);
      return answer(busy || !page);
    };
    const alive = (agent: Agent, owner: AgentSession) => { if (!koaAgents.alive(agent, owner)) throw refuse('pi session changed', { kind: 'stale' }); };
    const owned = ({ agent, valid }: Req, owner: AgentSession) => { alive(agent, owner); if (!valid()) throw refuse('pi session changed', { kind: 'stale' }); };
    const restoreAttachments = (v: AgentView, prompts: readonly QueuedPrompt[]) => v.attached.restore(prompts.flatMap(prompt => prompt.attachments.map(file => file.id)));
    const preparePrompt = async (agent: Agent, session: AgentSession, text: string, requested: PromptMode | "steer", files: Awaited<ReturnType<AgentView["attached"]["prepare"]>>, validate: () => void, topic?: TopicId, id?: string) => {
      const v = agent.view;
      validate();
      const message = [text, ...files.paths].filter(Boolean).join("\n");
      const typed = unknownMentions(text, agentsFor(agent).map(row => row.name), path => existsSync(resolve(v.state.cwd, path)));
      const discovered = typed.length ? (await agent.extension?.scope(0, true))?.rows.map(row => row.name) ?? [] : [];
      const unknown = typed.filter(name => !discovered.includes(name));
      validate();
      const warning = unknown.length ? `${unknown.map(name => `@${name}`).join(", ")} ${unknown.length === 1 ? "matches" : "match"} no agent` : undefined;
      return async () => {
        alive(agent, session);
        const sending = requested === 'follow_up' ? 'followUp' : 'steer';
        const entry = v.prompts.add(message, files.files, warning, topic, id);
        try {
          const disposition = await koaAgents.submitPrompt(v.hooks.notify, session, message, {
            ...(files.images.length ? { images: files.images } : {}), streamingBehavior: sending,
            accepted: result => { if (result === 'started') v.prompts.started(entry, id !== undefined); },
            queued: queued => { v.prompts.queued(entry, sending, queued); v.publish(); },
          });
          if (disposition === 'handled' && topic) v.dropEmptyTopic(topic, topicProjection(root()).keep);
          return disposition;
        } catch (error) {
          if (agent.runtime?.session === session && !agent.stopping) v.settleBash();
          if (topic) v.dropEmptyTopic(topic, topicProjection(root()).keep);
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

        const restored = v.prompts.takeBack(koaAgents.queuedMessages(owner), { id, topic });
        if (!restored) {
          if (id) throw refuse('The queue changed', { kind: 'stale' });
          return { steering: [], followUp: [] };
        }
        let discarded: QueuedPrompt[] = [];
        try {
          koaAgents.clearPrompts(owner, restored.taken);
          const all = [...restored.steering.map(entry => ({ entry, behavior: 'steer' as const })), ...restored.followUp.map(entry => ({ entry, behavior: 'follow_up' as const }))];
          const removed = (entry: QueuedPrompt) => id === undefined ? !topic || entry.topic === topic : entry.id === id;
          const returned = all.filter(({ entry }) => removed(entry)), keep = all.filter(({ entry }) => !removed(entry));
          restoreAttachments(v, all.map(({ entry }) => entry));
          for (const [done, { entry, behavior }] of keep.entries()) {
            try {
              owned(req, owner);
              const send = await preparePrompt(agent, owner, entry.text, behavior, await v.attached.prepare(entry.attachments.map(file => file.id)),
                () => owned(req, owner), entry.topic, entry.id);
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
          for (const entry of discarded) if (entry.topic) v.dropEmptyTopic(entry.topic, topicProjection(root()).keep);
          v.publish();
        }
      });
    };
    type Req = ResolvedView & { valid(): boolean };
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
    const api: Program<Req>['api'] = {
      async history({ agent }) { return agent.view.feed.historyEntries(); },
      async items({ agent }, { before, topic }) { return agent.view.feed.page(before, topic); },
      async runs({ agent, valid }, value, signal) {
        const bad = () => { throw new Error('Invalid run address'); };
        const stale = () => { throw refuse('The transcript changed', { kind: 'stale' }); };
        const { type, epoch } = value;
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
        const feed = agent.view.feed;
        if (epoch !== feed.epoch) return stale();
        if (type === 'details') {
          const result = feed.readRuns(epoch, refs);
          if (result.type === 'invalid') return bad();
          if (result.type === 'stale' || !valid()) return stale();
          return result;
        }
        const snapshot = agent.parent ? undefined : topicProjection(agent).snapshot;
        const topics = snapshot?.topics ?? [], aliases = new Map(snapshot?.merged);
        const resolve = (topic: NonNullable<ReturnType<typeof parseTopicId>>) => {
          for (let next = aliases.get(topic); next; next = aliases.get(topic)) topic = next;
          return topic;
        };
        const visibility = selected === 'all' ? new Set(topics.filter(topic => !topic.archived).map(topic => topic.id)) : selected && resolve(selected);
        const context = { owners: new Map<string, Source>(), fold: FOLD, cwd: displayPath(state.cwd, state.home), topicName: (id: NonNullable<ReturnType<typeof parseTopicId>>) => topics.find(topic => topic.id === resolve(id))?.name ?? 'New topic' };
        const counts: number[] = [], groups: { seq: number; text: string }[][] = [], needle = type === 'find' ? lowered(value.query) : '';
        const data = feed.iterateRuns(epoch, refs);
        if (data.type === 'invalid') return bad();
        if (data.type === 'stale') return stale();
        let visited = 0;
        for (const group of data.groups) {
          if (!group.current()) return stale();
          let count = 0;
          const parts: { seq: number; text: string }[] = [];
          for (const raw of group.items) {
            if (visited++ % 64 === 63) {
              await new Promise<void>(resolve => setImmediate(resolve));
              if (signal.aborted || !valid() || !group.current()) return stale();
            }
            const item = visibility ? shownInTopic(raw, visibility) : raw;
            if (type === 'find') for (const segment of findSegments(item, context)) count += matchesIn(segment, needle).length;
            else for (const part of exportParts(item, context)) parts.push({ seq: item.seq, text: part.text });
          }
          if (type === 'find') counts.push(count); else groups.push(parts);
        }
        if (!valid() || epoch !== feed.epoch || data.groups.some(group => !group.current())) return stale();
        return type === 'find' ? { type, epoch, counts } : { type, epoch, groups };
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
        const result = bang ? await shellComplete(query.text, query.pos, await (agent.extension?.completionContext(signal) ?? Promise.resolve({ type: 'unavailable' as const })), 'ko', signal, bang) : await complete(query.text, query.pos, { cwd: v.state.cwd, fd, signal, agents: async token => {
          const rows = (await agent.extension?.scope(0))?.rows ?? [];
          return agentCompletionItems(rows, rows, token);
        }, commands: async () => {
          if (v.life.type !== 'ready') return [];
          return [...completion, ...koaAgents.commandList(agent.session).filter(value => !catalog.some(builtin => builtin.name === value.name))];
        } });
        if (signal.aborted || owner !== agent.session || ownerSession !== v.state.sessionId || !valid()) throw refuse('pi session changed', { kind: 'stale' });
        return result;
      },
      async sessionsList({ agent }, { scope }, signal) {
        if (!isRoot(agent)) throw new Error(`/resume: only in @${rootName()}'s view`);
        return { rows: await tree.list(scope, AbortSignal.any([signal, lifetime.signal])) };
      },
      async sessionsSwitch({ agent }, { path }) {
        if (!path) throw new Error('A session path is required');
        if (!isRoot(agent)) throw new Error(`/resume: only in @${rootName()}'s view`);
        return switchSession(path);
      },
      async sessionsNew({ agent }) {
        if (!isRoot(agent)) throw new Error(`/new: only in @${rootName()}'s view`);
        return switchSession(undefined);
      },
      async models({ agent }) { return { models: agent.session.modelRuntime.getAvailableSnapshot().map(({ id, provider }) => ({ id, provider })) }; },
      async prompt(req, value, signal) {
        const { agent } = req, v = agent.view, { text, sendId } = value;
        const builtin = parseCommand(text, catalog);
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
              const result = await koaAgents.runBash(owner, shellCommand, excludeFromContext, id);
              if (owner !== agent.session || ownerSession !== v.state.sessionId || !running || !v.state.bash.includes(running)) return;
              v.completeCommand(topic, prompt.sendId);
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
            packageRoot, session: agent.session,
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
        const owner = agent.session;
        const files = await v.attached.prepare(prompt.attachments);
        let accepted: 'started' | 'queued' | 'handled' | undefined;
        const decision = await v.serial(async () => {
          if (topic) v.ensureTopic(topic);
          const submit = await preparePrompt(agent, owner, prompt.text, prompt.mode, files, () => owned(req, owner), topic, prompt.sendId);
          return { accepted: submit().then(value => { accepted = value; }) };
        });
        await decision.accepted;
        const disposition = accepted;
        if (!disposition) throw new Error('The prompt was not sent');
        if (disposition === 'handled') return { disposition: 'handled', action: { type: 'none' }, row: false };
        v.attached.consume(prompt.attachments, disposition === "queued" ? "queued" : "used");
        return { disposition };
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
        if ("attachment" in value) {
          const ref = value.attachment;
          const path = Number.isSafeInteger(ref.seq) && Number.isSafeInteger(ref.index) && ref.seq >= 0 && ref.index >= 0 ? agent.view.feed.attachmentPath(ref.seq, ref.index) : undefined;
          if (path === undefined) throw new Error("An attached file is required");
          input = wholePath(path);
        } else input = value.text;
        const text = typeof input === "string" ? input : input.path;
        const self = process.env.KO_PANE;
        if (!pathEditor || !self) return { type: "warning", text: `${text}: cannot open an editor here` };
        const context = await agent.extension?.completionContext(AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(5000)])) ?? { type: 'unavailable' as const };
        if (signal.aborted || !valid()) throw refuse("the session changed", { kind: 'stale' });
        return openPathEditor(input, context, agentDir, self, valid, (path, place, name) => previews.add(path, place, agent.view.state.sessionId, name, agent));
      },
      async editorOpen({ agent }, { opener, text }) {
        if (!opener) throw new Error('An opener is required');
        if (edit?.editor.busy() && (edit.agent !== agent || edit.opener !== opener)) throw new Error('The editor is busy');
        if (!edit?.editor.busy()) {
          const editor = koaEditor({
            agentDir, cwd: () => agent.view.state.cwd, session: () => agent.view.state.sessionId, name: () => agent.view.state.name,
            replace: text => { agent.view.state.editor = { id: randomUUID(), text, opener }; agent.view.publish(); },
            notify: (text, level) => agent.view.feed.notify(text, level),
            changed: () => { if (edit?.editor === editor && !editor.busy()) edit = undefined; agent.view.publish(); },
          });
          edit = { agent, opener, editor };
        }
        const { editor } = edit, result = await editor.open(text);
        if (edit?.editor === editor && !editor.busy()) edit = undefined;
        if ("error" in result) throw new Error(result.error);
        return result;
      },
      async editorAck({ agent }, { id }) {
        if (agent.view.state.editor?.id === id) { delete agent.view.state.editor; agent.view.publish(); }
        return {};
      },
      async agentStart({ agent }) {
        if (isRoot(agent)) await startRoot(); else await tree.retry(agent);
        return {};
      },
      async quit({ agent }) {
        if (!isRoot(agent)) throw new Error(`/quit: only in @${rootName()}'s view`);
        return prepareStop(() => background(quit()));
      },
      async leave(_req, { token }) { leave(token); return {}; },
      async metrics(_req, value) {
        const file = metricsFile;
        if (!file) throw new Error('Metrics are disabled');
        const { view, samples, observations } = value;
        if (samples.length > 50 || observations.length > 200) throw new Error('Invalid metrics');
        const agent = view === undefined ? root() : tree.resolveView(view)?.agent;
        const line = JSON.stringify({ type: 'metrics', at: Date.now(), samples, observations, view, ...agent?.view.feed.metrics }) + '\n';
        const write = (metricsWrites ?? Promise.resolve()).then(() => appendFile(file, line));
        metricsWrites = write.catch(() => {});
        await write;
        return {};
      },
    };
    const switchSession = (file: string | undefined) => {
      const v = root().view;
      if (v.state.bash.some(item => item.phase !== 'completed')) root().session.abortBash();
      return file ? tree.switchSession(file) : tree.newSession();
    };
    bind<Req>({
      enter(session, scope) {
        if (scope.scope === 'root') return { type: 'agent', agent: root(), valid: () => !root().stopping };
        const id = session.view ?? root().id, target = tree.resolveView(id);
        if (!target || target.agent.stopping) throw refuse('that view is gone', { kind: 'view_gone', view: id });
        const { agent } = target, entrySession = agent.view.state.sessionId;
        const valid = () => agent.view.state.sessionId === entrySession && !agent.stopping && tree.all().includes(agent) && (target.type !== 'job' || target.job.state.type === 'running');
        if (target.type === 'job' && scope.scope === 'agent') throw new Error('a job view takes no agent action');
        if (!valid()) throw refuse('pi session changed', { kind: 'stale' });
        access(agent, scope.access, session.sessionId);
        return { ...target, valid };
      },
      closeDialog(value) {
        if (!closeDialog || value.id !== closeDialog.id) return;
        const answer = dialogBody(value, closeDialog);

        if ('confirmed' in answer && answer.confirmed) return prepareStop(() => background(quit()));
        closeDialog = undefined; publishDialogs();
        return {};
      },
      api,
      events: (subscriber, view, instance, cursor) => {
        if (instance !== null && instance !== served.instance) {
          send(subscriber, JSON.stringify({ type: 'reload' } satisfies PageRecord), 'end');
          return;
        }
        const id = view ?? root().id, target = tree.resolveView(id);
        if (!target || target.agent.stopping) {
          send(subscriber, JSON.stringify({ type: 'view_gone', view: id, parent: root().id } satisfies PageRecord), 'end');
          return;
        }
        if (facts.insideKo && !root().extension?.paneScopeLive()) scopeGeneration++;
        refreshRows(target.agent);
        const feed = target.type === 'job' ? jobFeed(target) : target.agent.view.feed;
        feed.open(subscriber, id, instance !== null, cursor ?? undefined);
      },
    });
    const rpc = dispatcher({ 'koa-api': { calls, streams: {}, bytes: {} }, 'koa-events': { calls: {}, streams: { events }, bytes: {} } }, APP_BUILD);
    const handle = async (request: IncomingMessage, response: ServerResponse) => {
      try {
        if (wrongPostType(request)) { respond(response, 415, "{}"); return; }
        if (rpc(request, response)) return;
        const url = new URL(request.url ?? "/", "http://koa");
        if (await attached.handle(request, response, () => { if (stopping) throw new Error("koa is stopping"); })) return;
        const view = url.searchParams.get("view") ?? undefined;
        const id = view ?? root().id, target = tree.resolveView(id);
        if (!target || target.agent.stopping) {
          respond(response, 404, JSON.stringify({ kind: 'view_gone', view: id, error: 'that view is gone' } satisfies ViewGone));
          return;
        }
        const { agent } = target;
        const accessScoped = () => access(agent, "alive", url.searchParams.get("sessionId") ?? undefined);
        if (request.method === 'GET' && url.pathname.startsWith('/path-previews/')) {
          if (target.type === 'job') { respond(response, 409, '{}'); return; }
          accessScoped(); await previews.serve(url.pathname.slice('/path-previews/'.length), agent.view.state.sessionId, response, agent); return;
        }
        if (target.type !== 'job' && await stepFile(request, response, agent.view.feed.itemFile, agent.view.state.cwd, agent.view.state.home, accessScoped)) return;
        if (request.method === 'GET' && url.pathname.startsWith('/images/')) access(agent, 'any', url.searchParams.get('sessionId') ?? undefined);
        if (target.type !== 'job' && agent.view.feed.handle(request, response)) return;
        if (request.method === "GET" && url.pathname === "/") {
          respond(response, 200, served.html, "text/html; charset=utf-8");
          return;
        }
        if (request.method === 'GET' && url.pathname === '/job/log') {
          access(agent, 'any', url.searchParams.get('sessionId') ?? undefined);
          if (target.type !== 'job') { respond(response, 409, JSON.stringify({ error: 'no job is open' })); return; }
          await serveFile(response, target.job.mode.log, basename(target.job.mode.log), 404);
          return;
        }
        respond(response, 404, '{}');
      } catch (error) { respond(response, 409, JSON.stringify({ error: errorText(error) })); }
    };
    const server = createServer((request, response) => { background(handle(request, response)); });
    const onSignal = () => background(quit('shutdown'));
    const onInterrupt = () => background(quit('user'));
    process.stdout.on("error", onSignal);
    teardown.push(() => { for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.off(signal, signal === 'SIGINT' ? onInterrupt : onSignal); });
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, signal === 'SIGINT' ? onInterrupt : onSignal);
    const opened = await webview(server, { target: browser ? "browser" : "pane" });
    if (!opened) throw new Error("koa requires a Kido pane or --browser");
    view = opened;
    terminalReporter = opened.surface?.type !== 'page';
    const surfaceQuery = opened.surface?.type === 'page' ? new URL(opened.surface.page.path, 'http://koa').searchParams : undefined;
    const surfaceSession = surfaceQuery?.get('session');
    if (surfaceSession && await stat(surfaceSession).then(value => value.isFile(), () => false)) { restoredSession = surfaceSession; initialMessages = []; }
    teardown.push(() => opened.close(!reloading).catch(error => { process.stderr.write(`koa: close: ${errorText(error)}\n`); }));
    opened.on("end", () => background(quit('shutdown')));
    if (opened.ended) { await quit('shutdown'); return; }
    if (resume && !restoredSession) {
      if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("--resume requires a terminal; use --session FILE");
      const result = await pickSession(executable, pass, fileURLToPath(new URL('./koa-resume.ts', location)), 10000);
      if (result.type === 'cancel') { process.stderr.write('No session selected\n'); await quit('shutdown'); return; }
      if (result.type === 'selected') restoredSession = result.path;
    }
    if (!stopping) {
      root().view.status("idle", "");
      background((async () => {
        if (!await startRoot()) return;
        if (reloaded !== undefined) root().view.feed.notify(reloaded ? `restarted · ${reloaded} ${reloaded === 1 ? "subagent" : "subagents"} ended` : "reloaded", "info", parseTopicId(surfaceQuery?.get('topic')));
        const messages = initialMessages; initialMessages = [];
        for (const text of messages) {
          const v = root().view;
          if (!v.running()) break;
          const waiter = v.wait('agent_settled');
          try {
            const send = async () => (await koaAgents.submitPrompt(v.hooks.notify, root().session, text, {})) === 'handled' ? 'none' as const : 'run' as const;
            if (await send() !== 'none') await waiter.done;
          } finally { waiter.cancel(); }
        }
      })());
    }
    root().view.title();
    const show = (supported: boolean) => { if (stopping) return; if (supported) { if (opened.surface?.type !== "page") background(opened.show()); } else process.stdout.write("koa: this client does not show webviews; the page is still served\n"); };
    opened.on("supported", show); show(opened.supported);
    if (opened.url) process.stderr.write(`koa: ${opened.url}\n`);
  };
  try { await start(); } catch (error) { await shutdown(); throw error; }
}

main().catch(error => { process.stderr.write(`koa: ${errorText(error)}\n`); process.exitCode = 1; });
