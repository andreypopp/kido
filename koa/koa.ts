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
import { afterReply, respond, readBody, serveFile, wrongPostType } from "./koa-http.ts";
import { reloadPages, type ViewAddress } from "./koa-feed.ts";
import { decodeSeenTimes } from './koa-seen.ts';
import { isRecord, errorText, cleanLine, replaceControlCharacters, utf8Prefix } from "./text.ts";
import { webview, type RootStatus } from "../webview/index.ts";
import { assemblePage, readPage, type PageSource } from "./koa-assemble.ts";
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
import { sameRootSelection, parseTopicId, parseTopicName, type TopicId, type JobSnapshot } from "./records.ts";
import type { Agent, Selection, Tree } from "./koa-agents.ts";
import { jobRecord, liveRecords } from "./koa-status.ts";
import type { AgentView, Own, TopicModels } from "./koa-view.ts";
import { agentCompletionItems, reconnectBackoff } from "./agents.ts";
import { setTimeout } from 'node:timers/promises';
import { ATTACHMENT_LIMITS, type ViewGone, type QueuedPrompt, type PromptMode, type PageRecord, type State, type ThinkingLevel, type Dialog, type TopicChild, type CompletionCommand, type CompletionQuery, type SessionStats, type Bash, type View, type Ref, type RunsReply, metricsRequest } from "./koa-records.ts";

enableCompileCache();

function completeBody(value: unknown): CompletionQuery | { error: string } {
  return isRecord(value) && typeof value.text === "string" && typeof value.pos === "number" && Number.isSafeInteger(value.pos) && value.pos >= 0 && value.pos <= value.text.length ? { text: value.text, pos: value.pos } : { error: "Completion requires text and a cursor offset in that text" };
}

function idBody(value: unknown): { id: string } | { error: string } {
  return isRecord(value) && typeof value.id === "string" ? { id: value.id } : { error: "An id is required" };
}

function modelBody(value: unknown): { provider: string; modelId: string } | { error: string } {
  return isRecord(value) && typeof value.provider === "string" && typeof value.modelId === "string" ? { provider: value.provider, modelId: value.modelId } : { error: "A provider and modelId are required" };
}

function thinkingBody(value: unknown, levels: readonly ThinkingLevel[]): { level: ThinkingLevel } | { error: string } {
  const available = (level: unknown): level is ThinkingLevel => levels.some(value => value === level);
  return isRecord(value) && available(value.level) ? { level: value.level } : { error: "An available thinking level is required" };
}

type DialogAnswer = { cancelled: true } | { confirmed: boolean } | { value: string };
function dialogBody(value: unknown, dialog: Dialog): DialogAnswer | { error: string } {
  if (isRecord(value)) {
    if (value.cancelled === true) return { cancelled: true };
    if ((dialog.method === "confirm" || dialog.method === "close") && typeof value.confirmed === "boolean") return { confirmed: value.confirmed };
    if (dialog.method !== "confirm" && dialog.method !== "close" && typeof value.value === "string" && (dialog.method !== "select" || dialog.options.includes(value.value))) return { value: value.value };
  }
  return { error: "A valid dialog answer is required" };
}

function promptBody(value: unknown): { text: string; mode: PromptMode | "steer"; attachments: string[]; sendId?: string } | { error: string } {
  if (isRecord(value) && typeof value.text === "string" && Array.isArray(value.attachments) && value.attachments.length <= ATTACHMENT_LIMITS.files && value.attachments.every(id => typeof id === "string") && (value.text.trim() || value.attachments.length) && (value.mode === "prompt" || value.mode === "steer" || value.mode === "follow_up")) {
    const { sendId } = value;
    if (sendId !== undefined && (typeof sendId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(sendId))) return { error: 'Invalid send id' };
    return { text: value.text, mode: value.mode, attachments: value.attachments, sendId };
  }
  return { error: "Text or attachments and prompt, steer or follow_up mode are required" };
}

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const thinkingLevelsMatch: Same<ThinkingLevel, import("@earendil-works/pi-agent-core").ThinkingLevel> = true;
const statsMatch: Same<SessionStats, ReturnType<AgentSession['getSessionStats']>> = true;
const commandSourcesMatch: Same<Exclude<CompletionCommand["source"], 'builtin'>, SlashCommandSource> = true;
void [thinkingLevelsMatch, commandSourcesMatch, statsMatch];

const MAX_PENDING_BASH = 16;
const QUIT_REPLY_MS = 1000;
const HOST_STOP_MS = 5000;

async function withRequestSignal(response: ServerResponse, lifetime: AbortSignal, work: (signal: AbortSignal) => Promise<void>) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  response.once("close", abort);
  const signal = AbortSignal.any([controller.signal, lifetime]);
  try { await work(signal); }
  catch (error) { if (!signal.aborted) throw error; }
  finally { response.off("close", abort); }
}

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
  const shutdown = () => shutdownPromise ??= (async () => {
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
    let editorOwner: Agent | undefined;
    const edits = koaEditor({
      agentDir, cwd: () => (editorOwner ?? tree.selected()).view.state.cwd, session: () => (editorOwner ?? tree.selected()).view.state.sessionId, name: () => (editorOwner ?? tree.selected()).view.state.name,
      replace: text => { const owner = editorOwner ?? tree.selected(); owner.view.state.editor = { id: randomUUID(), text }; owner.view.publish(); },
      notify: (text, level) => (editorOwner ?? tree.selected()).view.feed.notify(text, level), changed: () => (editorOwner ?? tree.selected()).view.publish(),
    });
    teardown.push(() => edits.cancel());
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
      const active = new Set([tree.selected()]);
      for (const agent of tree.all()) if (agent.view.feed.subscribed()) active.add(agent);
      for (const open of feeds.values()) if (open.feed.subscribed()) active.add(open.selection.agent);
      for (const agent of active) refreshRows(agent);
    };
    let rosterRoot: { id: string | undefined; name: string; extension: Agent['extension'] } | undefined;
    const agentViewOf = (agent: Agent) => ({ id: agent.id, path: chain(agent).map(member => ({ id: member.id, name: nameOf(member), type: "agent" as const })), type: agent.parent ? 'subagent' as const : 'root' as const });
    const jobViewOf = (current: Viewed, path: View["path"]): Extract<View, { type: 'job' }> => {
      const { agent } = current, id = viewedId(current);
      const job: JobSnapshot = agent.host.jobs.snapshot(current.job);
      return { id, path: [...path, { id, name: job.name, type: "job" }], type: "job", job, record: jobRecord(agent, current.job) };
    };
    const facts = koaAgents.hostFacts(process.env);
    const pathEditor = !!facts.pane && !browser && !facts.runtime;
    const topicProjection = (agent: Agent, selected = tree.view()) => {
      const { children, topics, snapshot, keep } = liveRecords(agent, selected);
      return { snapshot, topics, keep, children: children.map((entry): TopicChild => {
        const topic = entry.topic;
        const started = entry.kind === 'job' ? Date.parse(entry.job.startedAt) : entry.agent.runtime ? Date.parse(entry.agent.session.sessionManager.getHeader()?.timestamp ?? '') : NaN;
        return { id: entry.record.id, view: entry.kind === 'agent' ? entry.agent.id : entry.job.id, kind: entry.kind, name: entry.record.title ?? '', state: entry.record.state, ...(entry.parent ? { parent: entry.parent } : {}), ...(topic ? { topic } : {}), ...(Number.isFinite(started) ? { started } : {}) };
      }) };
    };
    let rootRepublish = false;
    const republishRoot = () => { if (rootRepublish) return; rootRepublish = true; queueMicrotask(() => { rootRepublish = false; root().view.publish(); }); };
    const compose = (agent: Agent) => (own: Own): State => {
      const view = agentViewOf(agent), selected = tree.view();
      const common = { ...own, jobs: [...agent.host.jobs.registry.jobs.values()].filter(job => job.mode.type === 'job' && job.state.type === 'running').map(job => job.id), dialogs: closeDialog ? [closeDialog, ...own.dialogs] : own.dialogs, pathEditor, ...(agent === tree.selected() ? { edit: edits.view() } : {}), agents: agentsFor(agent) };
      if (view.type !== 'root') return { ...common, view: { ...view, type: 'subagent' } };
      const { children, topics, snapshot } = topicProjection(agent, selected);
      return { ...common, ...snapshot, topics: snapshot.topics.map(topic => ({ ...topic, record: topics.get(topic.id)?.record.id })), children, view: { ...view, type: 'root', selection: selected.type === 'root' ? selected.root : { type: 'all' } } };
    };
    const builtinCommands = catalog.map(command => command.name);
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
          for (const open of feeds.values()) if (open.selection.agent === agent) open.feed.state({ ...own, dialogs: state.dialogs, pathEditor: state.pathEditor, agents: state.agents, jobs: state.jobs, view: jobViewOf(open.selection, state.view.path), type: "state" });
          return { ...state, builtinCommands };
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
        cancelEditor: () => { if (tree.selected() === agentRef()) void edits.cancel(); },
        shutdown: () => { if (first) background(quit()); },
        changed: () => tree?.changed(),
      });
    };
    type Viewed = Extract<Selection, { type: "job" }>;
    const feeds = new Map<string, { selection: Viewed; feed: ReturnType<typeof jobView> }>();
    const viewedId = (current: Viewed) => current.job.id;
    const retire = (id: string) => {
      const open = feeds.get(id), current = tree.view();
      if (!open || open.feed.subscribed() || current.type === "job" && viewedId(current) === id) return;
      open.feed.close();
      feeds.delete(id);
    };
    const jobFeed = (selection: Viewed) => {
      const id = viewedId(selection);
      let open = feeds.get(id);
      if (!open) {
        open = { selection, feed: jobView(liveSource(selection.job), () => retire(id)) };
        feeds.set(id, open);
        selection.agent.view.publish();
      }
      return open.feed;
    };
    const feedOf = (selection: Selection) => selection.type !== "job" ? selection.agent.view.feed : jobFeed(selection);
    const sameView = (a: Selection, b: Selection): boolean => a.agent === b.agent && (a.type === "root" ? b.type === "root" && sameRootSelection(a.root, b.root) : a.type === "agent" ? b.type === "agent" : b.type === "job" && a.job === b.job);
    teardown.push(() => { for (const open of feeds.values()) open.feed.close(); });
    const switchView = (next: Selection) => {
      const previous = tree.view();
      if (sameView(next, previous) || next.agent.stopping || !next.agent.runtime) return;
      void edits.cancel();
      const responses = previous.type === 'job' || next.type === 'job' || previous.agent !== next.agent ? feedOf(previous).release() : undefined;
      tree.select(next);
      const incoming = feedOf(next);
      next.agent.view.publish(true);
      if (previous.agent !== next.agent) previous.agent.view.publish();
      if (responses) {
        if (facts.insideKo && !root().extension?.paneScopeLive()) scopeGeneration++;
        refreshRows(next.agent); incoming.show({ release: () => responses });
      }
      if (previous.type === "job") retire(viewedId(previous));
    };
    const tree: Tree = koaAgents.createTree({
      sdk, args: sdk.pi.parseArgs(restartArgs(parsed, undefined)), cwd: process.cwd(), agentDir, facts, browser, pathEditor, makeView,
      jobOutput: job => feeds.get(job.id)?.feed.output(),
      jobChanged: (agent, job) => {
        if (job.state.type === 'ended') {
          const open = feeds.get(job.id);
          open?.feed.expire(root().id);
          const current = tree.view();
          if (current.type === 'job' && current.job === job) switchView({ type: "root", agent: root(), root: { type: "all" } });
          if (open) { open.feed.close(); feeds.delete(job.id); }
        }
        agent.view.publish();
        republishRoot();
      },
      beforeStop: agent => {
        invalidateRows();
        const parent = root().id, inside = (member: Agent) => chain(member).includes(agent);
        for (const member of tree.all()) if (inside(member)) member.view.feed.expire(parent);
        for (const open of feeds.values()) if (inside(open.selection.agent)) open.feed.expire(parent);
        if (inside(tree.selected())) switchView({ type: "root", agent: root(), root: { type: "all" } });
        for (const [id, open] of [...feeds]) if (inside(open.selection.agent)) retire(id);
        root().view.publish();
      },
      changed: invalidateRows,
      select: switchView,
      shutdown: () => background(quit('shutdown')),
      closeRoot: () => {
        if (view?.surface?.type !== "page") return "refuse";
        setImmediate(requestClose);
        return "ack";
      },
    });
    teardown.push(() => { for (const agent of tree.all()) agent.view.close(); });
    stopHost = async () => { stopping = true; for (const agent of tree.all()) agent.view.cancelDialogs(); await tree.dispose(); };
    type Access = "ready" | "session" | "alive" | "dialog" | "failed" | "any";
    const ageError = (agent: Agent) => agent.view.life.type === "starting" ? "pi is starting" : "pi is not ready";
    const checkSession = (agent: Agent, id: unknown) => { if (id !== agent.view.state.sessionId) throw new Error("pi session changed"); };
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
    const restartKoa = (agent: Agent, response: ServerResponse, topic?: TopicId, sendId?: string) => {
      const source = existsSync(new URL("page/page.ts", location));
      const found = source ? process.execPath : findOnPath("koa");
      if (!found) {
        agent.view.feed.notify("/restart: koa was not found on PATH", "error", topic, sendId);
        respond(response, 200, JSON.stringify({ disposition: "handled", action: { type: "none" }, row: true }));
        return;
      }
      const restart = () => {
        if (reloading) return;
        reloading = true;
        const ended = tree.all().filter(agent => agent.parent).length;
        void shutdown().then(() => Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(resolve => { const timer = later(resolve, QUIT_REPLY_MS); stream.write("", () => { clearTimeout(timer); resolve(); }); })))).then(() => { if (!process.execve) throw Error("this node has no process.execve"); process.execve(found, [found, ...(source ? [fileURLToPath(location)] : []), ...restartArgs(parsed, root().view.state.sessionFile, true)], { ...process.env, KOA_RELOAD: String(ended), ...(resumeToken ? { OSC7577_TOKEN: resumeToken } : {}) }); }).catch(error => { process.stderr.write(`koa: reload: ${errorText(error)}\n`); process.exitCode = 1; });
      };
      afterReply(response, QUIT_REPLY_MS, restart);
      respond(response, 200, JSON.stringify({ disposition: "handled", action: { type: "reload" }, row: false }));
    };
    const reloadBusy = () => tree.all().some(agent => agent.view.reloadBusy()) || edits.busy();
    const startRoot = async () => {
      const v = root().view;
      v.life = { type: "starting" }; v.resetSession(); v.newSessionScope(); v.publish(true);
      try {
        await tree.start(sdk.pi.parseArgs(restartArgs(parsed, v.state.sessionFile ?? restoredSession)));
        restoredSession = undefined;
        v.refresh();
        if (tree.view().type === "job") switchView({ type: "root", agent: root(), root: { type: "all" } }); else tree.select({ type: "root", agent: root(), root: { type: "all" } });
        refreshRows(root());
        if (!started) { started = true; tree.openInbox(); publishRoot(); }
        return true;
      } catch (error) { v.fail(error); return false; }
    };
    let started = false;
    const reload = async (agent: Agent, response: ServerResponse, topic?: TopicId, sendId?: string) => {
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
      const answer = (row: boolean) => respond(response, 200, JSON.stringify({ disposition: "handled", action: { type: "none" }, row }));
      const feed = agent.view.feed;
      if (failure !== undefined) { feed.notify(errorText(failure), "error", topic, sendId); answer(true); return; }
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
      answer(busy || !page);
    };
    const alive = (agent: Agent, owner: AgentSession) => { if (!koaAgents.alive(agent, owner)) throw new Error('pi session changed'); };
    const owned = ({ agent, valid }: Req, owner: AgentSession) => { alive(agent, owner); if (!valid()) throw new Error('pi session changed'); };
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
    const changeQueue = (value: unknown, response: ServerResponse, req: Req, action: 'clear' | 'remove') => {
      const { agent } = req, v = agent.view, owner = agent.session;
      return v.serial(async () => {
        owned(req, owner);
        const topic = isRecord(value) ? parseTopicId(value.topic) : undefined;
        if (!isRecord(value) || value.topic !== undefined && !topic || !agent.parent && action === 'remove' && !topic) {
          respond(response, 400, JSON.stringify({ error: 'Invalid queue topic' })); return;
        }
        const id = action === 'remove' && typeof value.id === 'string' && value.id ? value.id : undefined;
        if (action === 'remove' && !id) { respond(response, 400, JSON.stringify({ error: 'A queue id is required' })); return; }
        const restored = v.prompts.takeBack(koaAgents.queuedMessages(owner), { id, topic });
        if (!restored) {
          if (id) respond(response, 409, JSON.stringify({ error: 'The queue changed' }));
          else respond(response, 200, JSON.stringify({ steering: [], followUp: [] }));
          return;
        }
        let discarded: QueuedPrompt[] = [];
        try {
          koaAgents.clearPrompts(owner, restored.taken);
          const all = [...restored.steering.map(entry => ({ entry, behavior: 'steer' as const })), ...restored.followUp.map(entry => ({ entry, behavior: 'follow_up' as const }))];
          const removed = (entry: QueuedPrompt) => action === 'clear' ? !topic || entry.topic === topic : entry.id === id;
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
              respond(response, 409, JSON.stringify({ error: errorText(error), unsent: { steering: unsent.filter(item => item.behavior === 'steer').map(item => item.entry), followUp: unsent.filter(item => item.behavior === 'follow_up').map(item => item.entry) } })); return;
            }
          }
          discarded = returned.map(({ entry }) => entry);
          respond(response, 200, JSON.stringify(action === 'remove' ? {} : { steering: returned.filter(item => item.behavior === 'steer').map(item => item.entry), followUp: returned.filter(item => item.behavior === 'follow_up').map(item => item.entry) }));
        } finally {
          v.prompts.endClear();
          for (const entry of discarded) if (entry.topic) v.dropEmptyTopic(entry.topic, topicProjection(root()).keep);
          v.publish();
        }
      });
    };
    type Req = { address: ViewAddress; selection: Selection; agent: Agent; valid(): boolean };
    type Route = { method: 'GET' | 'POST'; handle(value: unknown, response: ServerResponse, req: Req): void | Promise<void> } & ({ scope: 'root' } | { scope: 'agent' | 'view' | 'job'; access: Access });
    const topicRoute = (handle: (value: Record<string, unknown>, response: ServerResponse, view: AgentView) => ReturnType<AgentView['nameTopic']> | undefined): Route => ({
      method: 'POST', access: 'session', scope: 'agent', handle: (value, response, req) => {
        const { agent } = req, view = agent.view, owner = agent.session;
        return view.serial(async () => {
          owned(req, owner);
          if (agent.parent) { respond(response, 409, JSON.stringify({ error: 'Topics belong to the root view' })); return; }
          if (!isRecord(value)) { respond(response, 400, JSON.stringify({ error: 'A topic request is required' })); return; }
          const result = handle(value, response, view);
          if (!result) return;
          switch (result.type) {
            case 'changed': case 'unchanged': respond(response, 200, '{}'); break;
            case 'unknown': respond(response, 404, JSON.stringify({ error: 'The topic does not exist' })); break;
            case 'refused': switch (result.reason) {
              case 'running': respond(response, 409, JSON.stringify({ error: 'The running topic cannot be archived' })); break;
              case 'same': respond(response, 400, JSON.stringify({ error: 'A topic cannot merge into itself' })); break;
              case 'stale': respond(response, 409, JSON.stringify({ error: 'The transcript changed' })); break;
              case 'row': respond(response, 400, JSON.stringify({ error: 'The row has no turn' })); break;
            }
          }
        });
      },
    });
    const topicId = (value: unknown, response: ServerResponse): TopicId | undefined => {
      const id = parseTopicId(value);
      if (!id) respond(response, 400, JSON.stringify({ error: 'A valid topic id is required' }));
      return id;
    };
    const routes: Record<string, Route> = {
      '/runs': { method: 'POST', access: 'any', scope: 'agent', handle: async (value, response, { agent, valid }) => {
        const bad = () => respond(response, 400, JSON.stringify({ error: 'Invalid run address' }));
        const stale = () => respond(response, 409, JSON.stringify({ error: 'The transcript changed' }));
        if (!isRecord(value) || typeof value.epoch !== 'string' || !Array.isArray(value.refs)) return bad();
        const { type, epoch, query } = value;
        if (type !== 'details' && type !== 'copy' && (type !== 'find' || typeof query !== 'string')) return bad();
        const state = agent.view.state;
        const selected = value.topic === 'all' ? 'all' : parseTopicId(value.topic);
        if (value.topic !== undefined && !selected) return bad();
        if (agent.parent ? selected !== undefined : !selected) return stale();
        const refs: Ref[] = [], seen = new Set<string>();
        const integer = (part: unknown): part is number => typeof part === 'number' && Number.isSafeInteger(part) && part >= 0;
        for (const ref of value.refs) {
          if (!isRecord(ref) || !integer(ref.seq) || !integer(ref.revision) || ref.part !== undefined && !integer(ref.part)
            || Object.keys(ref).some(key => key !== 'seq' && key !== 'revision' && key !== 'part')) return bad();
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
          respond(response, 200, JSON.stringify(result satisfies RunsReply)); return;
        }
        const snapshot = agent.parent ? undefined : topicProjection(agent).snapshot;
        const topics = snapshot?.topics ?? [], aliases = new Map(snapshot?.merged);
        const resolve = (topic: NonNullable<ReturnType<typeof parseTopicId>>) => {
          for (let next = aliases.get(topic); next; next = aliases.get(topic)) topic = next;
          return topic;
        };
        const visibility = selected === 'all' ? new Set(topics.filter(topic => !topic.archived).map(topic => topic.id)) : selected && resolve(selected);
        const context = { owners: new Map<string, Source>(), fold: FOLD, cwd: displayPath(state.cwd, state.home), topicName: (id: NonNullable<ReturnType<typeof parseTopicId>>) => topics.find(topic => topic.id === resolve(id))?.name ?? 'New topic' };
        const counts: number[] = [], groups: { seq: number; text: string }[][] = [], needle = typeof query === 'string' ? lowered(query) : '';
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
              if (!valid() || !group.current()) return stale();
            }
            const item = visibility ? shownInTopic(raw, visibility) : raw;
            if (type === 'find') for (const segment of findSegments(item, context)) count += matchesIn(segment, needle).length;
            else for (const part of exportParts(item, context)) parts.push({ seq: item.seq, text: part.text });
          }
          if (type === 'find') counts.push(count); else groups.push(parts);
        }
        if (!valid() || epoch !== feed.epoch || data.groups.some(group => !group.current())) return stale();
        const result: RunsReply = type === 'find' ? { type, epoch, counts } : { type, epoch, groups };
        respond(response, 200, JSON.stringify(result));
      } },
      "/seen": { method: "POST", scope: "root", handle: (value, response) => {
        if (!isRecord(value) || typeof value.sessionId !== 'string') { respond(response, 400, '{}'); return; }
        const times = decodeSeenTimes(value.topics);
        if (!times) { respond(response, 400, '{}'); return; }
        const view = root().view;
        if (value.sessionId !== view.state.sessionId || !view.running()) { respond(response, 409, '{}'); return; }
        view.acceptSeen(times);
        respond(response, 200, '{}');
      } },
      "/view": { method: "POST", access: "any", scope: "view", handle: (value, response) => {
        let next: Selection | undefined;
        if (isRecord(value) && value.type === "root" && isRecord(value.selection)) {
          const topic = parseTopicId(value.selection.topic);
          if (value.selection.type === "all") next = tree.resolveRoot({ type: "all" });
          else if (value.selection.type === "topic" && topic) next = tree.resolveRoot({ type: "topic", topic });
          else { respond(response, 400, "{}"); return; }
        } else if (isRecord(value) && value.type === "record" && typeof value.id === "string") next = tree.resolveView(value.id);
        else { respond(response, 400, "{}"); return; }
        if (!next || next.agent.stopping || !next.agent.runtime) { respond(response, 409, JSON.stringify({ error: "that view is not available" })); return; }
        switchView(next);
        respond(response, 200, "{}");
      } },
      "/job/earlier": { method: "POST", access: "any", scope: "job", handle: async (value, response, { selection, valid }) => {
        if (!isRecord(value) || typeof value.id !== "string" || typeof value.epoch !== "string" || typeof value.before !== "number") { respond(response, 400, JSON.stringify({ error: "A job id, epoch and offset are required" })); return; }
        const reader = selection.type !== "job" || viewedId(selection) !== value.id ? undefined : feeds.get(value.id)?.feed;
        if (!reader) { respond(response, 409, JSON.stringify({ error: "that job is not open" })); return; }
        const { epoch, before } = value;
        await withRequestSignal(response, lifetime.signal, async signal => {
          const chunk = await reader.earlier(epoch, before, signal).catch(error => { if (signal.aborted) throw error; return error instanceof Error ? error : new Error(String(error)); });
          if (signal.aborted) return;
          if (chunk instanceof Error) respond(response, 404, JSON.stringify({ error: errorText(chunk) }));
          else respond(response, chunk && valid() ? 200 : 409, JSON.stringify(chunk ?? { error: "that view changed" }));
        });
      } },
      "/job/stop": { method: "POST", access: "any", scope: "job", handle: (value, response, { selection }) => {
        if (selection.type !== "job" || !isRecord(value) || value.id !== selection.job.id) { respond(response, 409, JSON.stringify({ error: "that job is not open" })); return; }
        selection.agent.host.jobs.stop(selection.job);
        respond(response, 200, "{}");
      } },
      "/job/log": { method: "GET", access: "any", scope: "job", handle: async (_value, response, { selection }) => {
        if (selection.type !== "job") { respond(response, 409, JSON.stringify({ error: "no job is open" })); return; }
        const log = selection.job.mode.log;
        await serveFile(response, log, basename(log), 404);
      } },
      "/complete": { method: "POST", access: "alive", scope: "agent", handle: async (value, response, { agent, valid }) => {
        const query = completeBody(value);
        if ("error" in query) { respond(response, 400, JSON.stringify(query)); return; }
        const v = agent.view;
        await withRequestSignal(response, lifetime.signal, async requestSignal => {
          const bang = bashCommand(query.text), owner = agent.session, ownerSession = v.state.sessionId;
          const signal = AbortSignal.any([requestSignal, v.sessionStop, ...(bang ? [AbortSignal.timeout(2000)] : [])]);
          const result = bang ? await shellComplete(query.text, query.pos, await (agent.extension?.completionContext(signal) ?? Promise.resolve({ type: 'unavailable' as const })), 'ko', signal, bang) : await complete(query.text, query.pos, { cwd: v.state.cwd, fd, signal, agents: async token => {
            const rows = (await agent.extension?.scope(0))?.rows ?? [];
            return agentCompletionItems(rows, rows, token);
          }, commands: async () => {
            if (v.life.type !== "ready") return [];
            return [...completion, ...koaAgents.commandList(agent.session).filter(value => !catalog.some(builtin => builtin.name === value.name))];
          } });
          if (!requestSignal.aborted) respond(response, signal.aborted || owner !== agent.session || ownerSession !== v.state.sessionId || !valid() ? 409 : 200, JSON.stringify(result));
        });
      } },
      "/sessions/list": { method: "POST", access: "ready", scope: "agent", handle: async (value, response, { agent }) => {
        if (!isRecord(value) || (value.scope !== "current" && value.scope !== "all")) { respond(response, 400, "{}"); return; }
        if (!isRoot(agent)) { respond(response, 409, JSON.stringify({ error: `/resume: only in @${rootName()}'s view` })); return; }
        const scope = value.scope;
        await withRequestSignal(response, lifetime.signal, async signal => {
          const rows = await tree.list(scope, signal);
          if (!signal.aborted) respond(response, 200, JSON.stringify({ rows }));
        });
      } },
      "/sessions/switch": { method: "POST", access: "session", scope: "agent", handle: (value, response, { agent }) => {
        if (!isRecord(value) || typeof value.path !== "string" || !value.path) { respond(response, 400, "{}"); return; }
        if (!isRoot(agent)) { respond(response, 409, JSON.stringify({ error: `/resume: only in @${rootName()}'s view` })); return; }
        return switchSession(value.path, response);
      } },
      "/sessions/new": { method: "POST", access: "session", scope: "agent", handle: (_value, response, { agent }) => {
        if (!isRoot(agent)) { respond(response, 409, JSON.stringify({ error: `/new: only in @${rootName()}'s view` })); return; }
        return switchSession(undefined, response);
      } },
      "/models": { method: "GET", access: "ready", scope: "agent", handle: (_value, response, { agent }) => respond(response, 200, JSON.stringify({ models: agent.session.modelRuntime.getAvailableSnapshot() })) },
      "/prompt": { method: "POST", access: "session", scope: "agent", handle: async (value, response, req) => {
        const { agent } = req, v = agent.view;
        const text = isRecord(value) && typeof value.text === 'string' ? value.text : '';
        const builtin = parseCommand(text, catalog);
        const extension = !builtin && text.startsWith('/') && agent.session.extensionRunner.getCommand(text.slice(1).split(' ', 1)[0]);
        const prompt = promptBody((builtin || extension) && isRecord(value) ? { ...value, attachments: [] } : value);
        if ("error" in prompt) { respond(response, 400, JSON.stringify(prompt)); return; }
        const topic = isRecord(value) ? parseTopicId(value.topic) : undefined;
        if (!agent.parent && !topic && !builtin && !extension) { respond(response, 400, JSON.stringify({ kind: 'topic_required', error: 'A topic is required' })); return; }
        if (agent.parent && isRecord(value) && value.topic !== undefined) { respond(response, 400, JSON.stringify({ error: 'A subagent has no topics' })); return; }
        const bash = bashCommand(prompt.text);
        if (bash) {
          const refusal = prompt.attachments.length ? 'a command takes no attachments' : v.state.bash.some(item => item.phase !== 'completed') ? 'a command is already running' : v.state.bash.length >= MAX_PENDING_BASH ? 'too many commands wait for the turn to end' : !bash.command.trim() ? 'a command is required' : undefined;
          if (refusal) { respond(response, 409, JSON.stringify({ error: refusal })); return; }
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
          respond(response, 200, JSON.stringify({ disposition: 'handled', action: { type: 'none' }, row: true })); return;
        }
        if (builtin) {
          if (["new", "resume", "reload", "restart", "quit"].includes(builtin.command.name) && rootOnly(agent, builtin.command.name, topic, prompt.sendId)) {
            respond(response, 200, JSON.stringify({ disposition: 'handled', action: { type: 'none' }, row: true })); return; }
          let row = false;
          const action = await dispatchCommand(builtin, {
            packageRoot, session: agent.session,
            lastAssistantText: () => v.feed.lastAssistantText(topic),
            notify: (text, level) => { row = true; v.feed.notify(text, level, topic, prompt.sendId); },
            outcome: result => { row = true; v.feed.command(result, topic, prompt.sendId); },
            stats: () => { row = true; v.feed.command({ type: 'session', stats: v.sessionStats(), name: v.state.name, model: v.state.model, thinking: v.state.thinking }, topic, prompt.sendId); },
            thinking: async level => {
              const parsed = thinkingBody({ level: level.toLowerCase() }, v.state.levels);
              if ('error' in parsed) { row = true; v.feed.notify(`Unknown thinking level: ${level}`, 'warning', topic, prompt.sendId); return; }
              agent.session.setThinkingLevel(parsed.level); row = true; v.announce(topic, prompt.sendId);
            },
            setModel: async model => { await v.setModel(model); row = true; v.announce(topic, prompt.sendId); },
            compact: instructions => {
              if (v.compaction || v.compactRequest && !v.compactRequest.ended) return;
              row = true;
              const request = { ended: false, topic, sendId: prompt.sendId }; v.compactRequest = request;
              v.background(agent.session.compact(instructions).catch(error => { if (!request.ended) v.finishCompaction({ type: 'failed', message: errorText(error) }); }).finally(() => { if (v.compactRequest === request) v.compactRequest = undefined; }));
            },
          });
          if (action.type === 'quit') { await routes['/quit']?.handle({}, response, req); return; }
          if (action.type === 'reload') { await reload(agent, response, topic, prompt.sendId); return; }
          if (action.type === 'restart') { restartKoa(agent, response, topic, prompt.sendId); return; }
          respond(response, 200, JSON.stringify({ disposition: 'handled', action, row })); return;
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
        if (disposition === 'handled') { respond(response, 200, JSON.stringify({ disposition: 'handled', action: { type: 'none' }, row: false })); return; }
        v.attached.consume(prompt.attachments, disposition === "queued" ? "queued" : "used");
        respond(response, 200, JSON.stringify({ disposition }));
      } },
      "/abort": { method: "POST", access: "session", scope: "agent", handle: async (value, response, req) => {
        owned(req, req.agent.session);
        if (!isRecord(value) || value.target !== 'command' && value.target !== 'turn') { respond(response, 400, JSON.stringify({ error: 'An abort target is required' })); return; }
        const result = await req.agent.view.abort(value.target);
        respond(response, result === 'done' ? 200 : 409, result === 'done' ? '{}' : JSON.stringify({ error: 'No command is running' }));
      } },
      '/topics/name': topicRoute((value, response, view) => {
        const id = topicId(value.topic, response); if (!id) return;
        const name = parseTopicName(value.name);
        if (!name) { respond(response, 400, JSON.stringify({ error: 'A valid topic name is required' })); return; }
        return view.nameTopic(id, name);
      }),
      '/topics/archive': topicRoute((value, response, view) => {
        const id = topicId(value.topic, response); if (!id) return;
        const archived = value.archived;
        if (typeof archived !== 'boolean') { respond(response, 400, JSON.stringify({ error: 'An archived state is required' })); return; }
        return view.archiveTopic(id, archived);
      }),
      '/topics/merge': topicRoute((value, response, view) => {
        const source = topicId(value.from, response); if (!source) return;
        const target = topicId(value.into, response); if (!target) return;
        return view.mergeTopic(source, target);
      }),
      '/topics/turn': topicRoute((value, response, view) => {
        const id = topicId(value.topic, response); if (!id) return;
        const { epoch, seq } = value;
        if (typeof epoch !== 'string' || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) { respond(response, 400, JSON.stringify({ error: 'An epoch and a non-negative row number are required' })); return; }
        return view.moveMessage(epoch, seq, id);
      }),
      "/queue/clear": { method: "POST", access: "session", scope: "agent", handle: (value, response, req) => changeQueue(value, response, req, 'clear') },
      "/queue/remove": { method: "POST", access: "session", scope: "agent", handle: (value, response, req) => changeQueue(value, response, req, 'remove') },
      "/model": { method: "POST", access: "session", scope: "agent", handle: (value, response, { agent }) => {
        const model = modelBody(value);
        if ("error" in model) throw new Error(model.error);
        const found = agent.session.modelRuntime.getAvailableSnapshot().find(entry => entry.provider === model.provider && entry.id === model.modelId);
        if (!found) throw new Error(`Model not found: ${model.provider}/${model.modelId}`);
        return agent.view.setModel(found).then(() => respond(response, 200, JSON.stringify(found)));
      } },
      "/thinking": { method: "POST", access: "session", scope: "agent", handle: (value, response, { agent }) => {
        const thinking = thinkingBody(value, agent.view.state.levels);
        if ("error" in thinking) throw new Error(thinking.error);
        agent.session.setThinkingLevel(thinking.level);
        respond(response, 200, "{}");
      } },
      "/dialog": { method: "POST", access: "dialog", scope: "agent", handle: async (value, response, { agent }) => {
        const id = idBody(value);
        if ("error" in id) throw new Error(id.error);
        const dialog = agent.view.state.dialogs.find(dialog => dialog.id === id.id);
        if (!dialog) throw new Error("Dialog is not open");
        const answer = dialogBody(value, dialog);
        if ("error" in answer) throw new Error(answer.error);
        agent.view.removeDialog(dialog.id, answer); respond(response, 200, "{}");
      } },
      "/editor/path": { method: "POST", access: "session", scope: "agent", handle: async (value, response, { agent, valid }) => {
        if (!isRecord(value)) { respond(response, 400, JSON.stringify({ error: "A path is required" })); return; }
        let input: string | { path: string };
        if ("attachment" in value) {
          const ref = value.attachment;
          const path = isRecord(ref) && Number.isSafeInteger(ref.seq) && Number.isSafeInteger(ref.index) && Number(ref.seq) >= 0 && Number(ref.index) >= 0 ? agent.view.feed.attachmentPath(Number(ref.seq), Number(ref.index)) : undefined;
          if (path === undefined) { respond(response, 400, JSON.stringify({ error: "An attached file is required" })); return; }
          input = wholePath(path);
        } else if (typeof value.text === "string") input = value.text;
        else { respond(response, 400, JSON.stringify({ error: "A path text is required" })); return; }
        const text = typeof input === "string" ? input : input.path;
        const self = process.env.KO_PANE;
        if (!pathEditor || !self) { respond(response, 200, JSON.stringify({ type: "warning", text: `${text}: cannot open an editor here` })); return; }
        const context = await agent.extension?.completionContext(AbortSignal.timeout(5000)) ?? { type: 'unavailable' as const };
        if (!valid()) { respond(response, 409, JSON.stringify({ error: "the session changed" })); return; }
        const result = await openPathEditor(input, context, agentDir, self, valid, (path, place, name) => previews.add(path, place, agent.view.state.sessionId, name, agent));
        respond(response, 200, JSON.stringify(result));
      } },
      "/editor/open": { method: "POST", access: "session", scope: "agent", handle: async (value, response, { agent }) => {
        if (!isRecord(value) || typeof value.text !== "string") { respond(response, 400, JSON.stringify({ error: "A draft text is required" })); return; }
        if (agent !== tree.selected()) { respond(response, 409, JSON.stringify({ error: "the editor opens only for the agent that the pane shows" })); return; }
        editorOwner = agent;
        const result = await edits.open(value.text);
        respond(response, "error" in result ? 409 : 200, JSON.stringify(result));
      } },
      "/editor/ack": { method: "POST", access: "session", scope: "agent", handle: (value, response, { agent }) => {
        const id = idBody(value);
        if ("error" in id) throw new Error(id.error);
        if (agent.view.state.editor?.id === id.id) { delete agent.view.state.editor; agent.view.publish(); }
        respond(response, 200, "{}");
      } },
      "/agent/start": { method: "POST", access: "failed", scope: "agent", handle: async (_value, response, { agent }) => {
        if (isRoot(agent)) await startRoot(); else await tree.retry(agent);
        respond(response, 200, "{}");
      } },
      "/quit": { method: "POST", access: "any", scope: "agent", handle: (_value, response, { agent }) => {
        if (!isRoot(agent)) { respond(response, 409, JSON.stringify({ error: `/quit: only in @${rootName()}'s view` })); return; }
        afterReply(response, QUIT_REPLY_MS, () => background(quit()));
        respond(response, 200, "{}");
      } },
    };
    const switchSession = async (file: string | undefined, response: ServerResponse) => {
      const v = root().view;
      try {
        if (v.state.bash.some(item => item.phase !== 'completed')) root().session.abortBash();
        respond(response, 200, JSON.stringify(await (file ? tree.switchSession(file) : tree.newSession())));
      } catch (error) { if (root().view.life.type !== 'failed') { throw error; } respond(response, 409, JSON.stringify({ error: errorText(error) })); }
    };
    const handle = async (request: IncomingMessage, response: ServerResponse) => {
      try {
        if (wrongPostType(request)) { respond(response, 415, "{}"); return; }
        const url = new URL(request.url ?? "/", "http://koa");
        if (metricsFile && request.method === "POST" && url.pathname === "/metrics") {
          const bytes = await readBody(request, 1 << 20);
          if (!bytes) { respond(response, 413, "{}"); return; }
          let body: unknown;
          try { body = JSON.parse(bytes.toString("utf8")); } catch { respond(response, 400, "{}"); return; }
          const accepted = metricsRequest(body);
          if (!accepted) { respond(response, 400, "{}"); return; }
          const line = JSON.stringify({ type: "metrics", at: Date.now(), ...accepted, ...tree.selected().view.feed.metrics }) + "\n";
          const file = metricsFile;
          const write = (metricsWrites ?? Promise.resolve()).then(() => appendFile(file, line));
          metricsWrites = write.catch(() => {});
          try { await write; } catch (error) { respond(response, 500, JSON.stringify({ error: errorText(error) })); return; }
          respond(response, 200, "{}"); return;
        }
        if (request.method === "GET") {
          const stale = url.pathname === "/events" && url.searchParams.has("koa") && url.searchParams.get("koa") !== served.instance;
          if (stale) { const record: PageRecord = { type: "reload" }; respond(response, 200, `data: ${JSON.stringify(record)}\n\n`, "text/event-stream"); return; }
        }
        if (await attached.handle(request, response, () => { if (stopping) throw new Error("koa is stopping"); })) return;
        const initial = tree.view(), initialSession = initial.agent.view.state.sessionId, route = routes[url.pathname];
        let value: unknown = request.method === "GET" ? { sessionId: url.searchParams.get("sessionId") ?? undefined } : undefined;
        if (request.method === "POST" && route?.method === "POST") {
          const bytes = await readBody(request, 1 << 20);
          if (bytes === undefined) { respond(response, 413, "{}"); return; }
          try { value = JSON.parse(bytes.toString("utf8")); } catch { respond(response, 400, JSON.stringify({ error: "A JSON body is required" })); return; }
        }
        if (url.pathname === "/dialog" && request.method === "POST" && closeDialog && isRecord(value) && value.id === closeDialog.id) {
          const answer = dialogBody(value, closeDialog);
          if ("error" in answer) throw new Error(answer.error);
          if ("confirmed" in answer && answer.confirmed) afterReply(response, QUIT_REPLY_MS, () => background(quit()));
          else { closeDialog = undefined; publishDialogs(); }
          respond(response, 200, "{}");
          return;
        }
        const view: unknown = request.method === "GET" ? url.searchParams.get("view") ?? undefined : isRecord(value) ? value.view : undefined;
        const address: ViewAddress | undefined = view === undefined ? { type: "selected" } : typeof view === "string" ? { type: "named", id: view } : undefined;
        if (!address) { respond(response, 400, JSON.stringify({ error: "A view must be a string" })); return; }
        const named = address.type === "named" ? tree.resolveView(address.id) : undefined;
        if (address.type === "named" && (!named || named.agent.stopping)) { respond(response, 404, JSON.stringify({ kind: "view_gone", view: address.id, error: "that view is gone" } satisfies ViewGone)); return; }
        const selection = named ?? initial;
        const { agent } = selection, entrySession = address.type === "selected" ? initialSession : agent.view.state.sessionId;
        const valid = () => agent.view.state.sessionId === entrySession && (address.type === "selected" ? tree.view() === selection : !agent.stopping && tree.all().includes(agent));
        const accessScoped = () => access(agent, "alive", url.searchParams.get("sessionId") ?? undefined);
        if (request.method === 'GET' && url.pathname.startsWith('/path-previews/')) {
          if (selection.type === 'job') { respond(response, 409, '{}'); return; }
          accessScoped(); await previews.serve(url.pathname.slice('/path-previews/'.length), agent.view.state.sessionId, response, agent); return;
        }
        if (await stepFile(request, response, agent.view.feed.itemFile, agent.view.state.cwd, agent.view.state.home, accessScoped)) return;
        if (request.method === "GET" && ["/images/", "/history", "/items"].some(path => url.pathname.startsWith(path))) access(agent, "any", url.searchParams.get("sessionId") ?? undefined);
        if (selection.type !== "job" ? agent.view.feed.handle(request, response, address) : request.method === "GET" && url.pathname === "/events" && jobFeed(selection).handle(request, response, address)) {
          if (request.method === "GET" && url.pathname === "/events") refreshRows(agent);
          return;
        }
        if (request.method === "GET" && url.pathname === "/") {
          respond(response, 200, served.html, "text/html; charset=utf-8");
          return;
        }
        if (!route || route.method !== request.method) { respond(response, 404, "{}"); return; }
        if (route.scope === "root") { await route.handle(value, response, { address, selection, agent: root(), valid: () => !root().stopping }); return; }
        if (selection.type === "job" && route.scope === "agent") { respond(response, 409, JSON.stringify({ error: "a job view takes no agent action" })); return; }
        if (!valid()) throw new Error("pi session changed");
        access(agent, route.access, isRecord(value) ? value.sessionId : undefined);
        await route.handle(value, response, { address, selection, agent, valid });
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
