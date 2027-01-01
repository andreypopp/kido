import type { Dialogs, InvocationExtension } from './koa-contract.ts';
import { enableCompileCache } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";

import { basename, join, resolve } from "node:path";
import { unknownMentions } from "./token.ts";
import { homedir, userInfo, tmpdir } from "node:os";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { bashResult } from "./koa-item.ts";
import { later } from "./koa-timer.ts";

import { openFile, snapshotFile } from "./koa-file.ts";
import { send } from "./koa-feed.ts";



import { bind, refuse, type Access, type Api, type PickerRpc, type PickerScope, type Program, type Rpc, type Scope } from "./koa-program.ts";
import { packageCommands } from "./koa-packages.ts";
import { onInit, onVoice, person, UsageError, type ArgSpec, type StopReason, type Voice } from "../webview/app/app.ts";
import { decodeSeenTimes } from './koa-seen.ts';
import { cleanLine, replaceControlCharacters, utf8Prefix } from "./line.ts";
import { errorText, isRecord } from "./text.ts";
import type { RootStatus } from "../webview/index.ts";

import { complete, findFd } from "./koa-complete.ts";
import { stepSegments, FOLD, lowered, matchesIn } from './page/find.ts';
import { shownInTopic } from './runs.ts';
import { stepsForItem } from './steps.ts';
import { textResult } from './koa-item.ts';
import type { Step } from './koa-records.ts';
import { koaDirs, loadSdk, programName } from "./koa-sdk.ts";
import { checkFile, listSessions, lockFile, openStore, storedPlace, type StoredPlace } from "./koa-store.ts";
import { forkSession } from "./koa-fork.ts";
import { importNotice, importSession, selectImport, sourceSession } from "./koa-import.ts";
import { loggedIn, openSession } from "./koa-session.ts";
import { createHostEnv, openEnv, runtimePrompt, shellRun } from "./koa-env.ts";
import { attachRun, runDir, startRun } from "./koa-job-run.ts";
import { withInvocation } from "./koa-native.ts";
import { loadPlugins } from "./koa-plugins.ts";
import { loadMcp } from "./koa-mcp.ts";
import { createLogins } from "./koa-login.ts";
import { askTrust, resolveTrust } from "./koa-context.ts";
import { moveParticipant } from "./koa-generation.ts";
import { writeSkills } from "./koa-skills.ts";
import type { CloseReason, MoveKind } from "./koa-contract.ts";
import { endSessionRuns, QUIT_KILL_MS, type UserCommand } from "./koa-jobs.ts";
import { dropTopics, submitPrompt, takenBack } from "./koa-submit.ts";
import { shellComplete } from "./koa-shell.ts";
import schema from "./openapi.json" with { type: "json" };
import { attachments, inputFiles } from "./koa-attach.ts";
import { commandCatalog, parseCommand, dispatchCommand } from './koa-commands.ts';

import { bashCommand, slashCommand, storedText } from "./prompt.ts";
import { koaEditor, openPathEditor, stepFileAt } from "./koa-editor.ts";
import { displayPath, wholePath } from "./path-token.ts";
import { pathPreviews } from './koa-path-preview.ts';
import { apiCallSync, envMs } from "./runtime-exec.ts";
import { jobView } from "./koa-job-view.ts";
import { watchLoop } from "./koa-loop.ts";
import { changeSignal, createVoice } from "./koa-voice.ts";
import { parseTopicId, parseTopicName, type TopicId, type JobSnapshot } from "./records.ts";
import { createTree, hostFacts, missingDirectory, sessionRows, type Agent, type Kit, type ResolvedView, type RootStart, type Tree } from "./koa-agents.ts";
import { addressOf, jobRecord, liveRecords } from "./koa-status.ts";
import { createView, type AgentView, type Own } from "./koa-view.ts";
import { parseDraftSave, parseDraftText } from './drafts.ts';
import { readerOf, shortName } from './person.ts';
import { dropDraft, readDrafts, saveDrafts, sentFiles } from './koa-drafts.ts';
import { agentCompletionItems, reconnectBackoff } from "./agents.ts";
import { setTimeout } from 'node:timers/promises';
import { ATTACHMENT_LIMITS, type DraftSave, type PageRecord, type PromptMode, type Person, type State, type StateDraft, type ThinkingLevel, type Dialog, type DialogAnswer, type TopicChild, type Session, type Bash, type View, type Ref } from "./koa-records.ts";

const CLOSE_REASONS: Record<StopReason, CloseReason> = { restart: 'reload', user: 'quit', shutdown: 'quit', failed: 'lost' };

type MovedSession = { id: string; file: string };
// KOA_TREE comes from the environment.
function movedSessions(value = '[]'): MovedSession[] {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return []; }
  return Array.isArray(parsed) ? parsed.flatMap(one => isRecord(one) && typeof one.id === 'string' && typeof one.file === 'string' ? [{ id: one.id, file: one.file }] : []) : [];
}

function dialogBody(answer: Parameters<Api['dialog']>[0], dialog: Dialog): DialogAnswer {
  if (answer.type === "cancelled") return answer;
  switch (dialog.method) {
    case "confirm": case "close": if (answer.type === "confirmed" && typeof answer.confirmed === "boolean") return answer; break;
    case "select": case "search": if (answer.type === "value" && dialog.options.includes(answer.value)) return answer; break;
    case "input": case "editor": case "secret": case "paste": if (answer.type === "value" && typeof answer.value === "string") return answer; break;
    case "browser": case "wait": break;
    default: { const unexpected: never = dialog; throw new Error(unexpected); }
  }
  throw new Error("A valid dialog answer is required");
}

type AgentSession = NonNullable<Agent['session']>;
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const thinkingLevelsMatch: Same<ThinkingLevel, import("@earendil-works/pi-agent-core").ThinkingLevel> = true;
void thinkingLevelsMatch;

const MAX_PENDING_BASH = 16;
const QUIT_REPLY_MS = 1000;
const EDITOR_CLOSE_MS = 10_000;
const uploadsOf = (sessionFile: string) => `${sessionFile}.files`;

// As ko names a uid with no account.
function account(): string {
  try { return userInfo().username; } catch { return `uid-${process.getuid?.()}`; }
}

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

export const commands = {
  ...packageCommands,
  import: { usage: 'import FILE', help: 'Import a pi session without opening it. Print the absolute SQLite path.', async run(args, { cwd, write }) {
    const [file] = args;
    if (args.length !== 1 || !file || file.startsWith('-')) throw new UsageError('Usage: import FILE');
    const sdk = await loadSdk(), { dirs } = sdk, settings = sdk.settings({ dirs, cwd, trusted: false });
    for (const { scope, error } of settings.drainErrors()) process.stderr.write(`settings (${scope}): ${errorText(error)}\n`);
    const imported = await selectImport(file, { dirs, cwd, sessionDirectory: settings.getSessionDir() }, { listSessions, importSession }, 'only');
    const notice = importNotice(imported, 'only');
    if (notice) process.stderr.write(`${notice}\n`);
    write(`${imported.file}\n`);
    return 0;
  } },
} satisfies NonNullable<ArgSpec['commands']>;

async function invocationExtension(value: string | undefined, launch: string, original: string | undefined): Promise<InvocationExtension | undefined> {
  if (value === undefined) return undefined;
  const path = resolve(launch, value);
  if (original !== undefined) return { named: original, target: path };
  try {
    const target = realpathSync(path);
    if ((await stat(target)).isFile()) return { named: path, target };
  } catch (error) { throw new UsageError(`--extension: ${errorText(error)}`); }
  throw new UsageError('--extension requires a regular file');
}

export const program: (signal: AbortSignal) => ReturnType<typeof bind> & { voice: Voice } = onInit({ take: ["OSC7577_TOKEN", "KOA_RELOAD", "KOA_MOVE_NOTICE", "KOA_UPLOADS", "KOA_CWD", "KOA_TREE", "KOA_EXTENSION_NAME"], commands, title: false, options: {
  isolated: { type: "flag", help: "Run this pane in its own process" },
  extension: { type: "value", short: "e", value: "PATH", help: "Load a local koa extension file for this session only" },
  resume: { type: "flag", short: "r", help: "Select a session" },
  continue: { type: "flag", short: "c", help: "Continue the latest session" },
  session: { type: "value", value: "FILE", help: "Open a session file" },
  fork: { type: "value", value: "FILE", help: "Start from a copy of a session file" },
  import: { type: "value", value: "FILE", help: "Import and open a pi session" },
  name: { type: "value", short: "n", value: "NAME", help: "Name the agent" },
  metrics: { type: "value", value: "PATH", help: "Write rendering metrics" },
  "session-id": { type: "value", value: "ID", help: "Use this id for a new session" },
  model: { type: "value", value: "MODEL", help: "provider/model-id[:thinking]" },
  runtime: { type: "value", value: "NAME", help: "Route tools to a runtime" },
} }, async (args, ctx) => {
  const { view, argv, cwd: launch, pid, tty, write, taken, stop } = ctx;
  const resumeToken = taken.OSC7577_TOKEN;
  enableCompileCache();
  const terminalReporter = view.surface?.type !== 'page';
  const reportResume = (body: string) => {
    if (!resumeToken || !terminalReporter) return;
    const payload = `pid=${pid}:time=${Math.floor(Date.now() / 1000)}:${body}`;
    if (Buffer.byteLength(payload) + 69 > 4096) return;
    write(`\x1b]7577;${payload}:mac=${createHash('sha256').update(payload + ':' + resumeToken).digest('hex')}\x1b\\`);
  };
  const reloaded = taken.KOA_RELOAD;
  const sources = (['session', 'fork', 'import'] as const).filter(name => args[name] !== undefined);
  if (sources.length > 1) throw new UsageError(`--${sources[0]} and --${sources[1]} conflict`);
  const browser = view.url !== undefined;
  const surfaceQuery = view.surface?.type === 'page' ? new URL(view.surface.page.path, 'http://koa').searchParams : undefined;
  const surfaceSession = surfaceQuery?.get('session');
  const file = (surfaceSession && await stat(surfaceSession).then(value => value.isFile(), () => false) ? surfaceSession : undefined) ?? args.session;
  const handover = reloaded !== undefined && taken.KOA_EXTENSION_NAME !== undefined && file === args.session;
  const invocation = surfaceSession && !handover ? undefined : await invocationExtension(args.extension, launch, taken.KOA_EXTENSION_NAME);
  const id = args['session-id'];
  let unread: unknown;
  // The arguments name or made the session of the page's address: it works in the launch directory, else in its own.
  const byArguments = async (path: string, stored: StoredPlace) => stored.id === id
    || stored.imported !== undefined && args.import !== undefined && await sourceSession(resolve(launch, args.import)).catch(() => undefined) === stored.imported
    || args.session !== undefined && (resolve(launch, args.session) === path || stored.id.startsWith(args.session));
  const placeOf = async (path: string) => {
    const stored = await storedPlace(path).catch(error => { unread = error; });
    return stored && !await byArguments(path, stored) ? stored.cwd : launch;
  };
  const firstPlace = async () => { unread = undefined; return taken.KOA_CWD ?? (file !== undefined && file === surfaceSession ? await placeOf(file) : launch); };
  let cwd = await firstPlace(), facts = hostFacts(ctx.env, cwd);
  const { env } = facts;
  // The directory of the selection. A session that the picker chose has its own.
  let selected: string | undefined = cwd;
  let selection: RootStart | undefined = file !== undefined ? { type: 'session', file }
    : args.fork !== undefined ? { type: 'fork', file: args.fork, id }
    : args.import !== undefined ? { type: 'import', file: args.import }
    : args.resume && id === undefined ? undefined
    : args.continue ? { type: 'continue' } : { type: 'new', id };
  const metricsMode = env.KOA_METRICS_MODE;
  const metricsFile = args.metrics && resolve(launch, args.metrics);
  if (metricsMode !== undefined && metricsMode !== 'applied' && metricsMode !== 'frame' && metricsMode !== 'probe') throw new UsageError("KOA_METRICS_MODE requires applied, frame or probe");
  if (metricsMode && !metricsFile) throw new UsageError("KOA_METRICS_MODE requires --metrics");
  const metrics = metricsFile ? metricsMode ?? "frame" : undefined;
  if (metricsFile) await writeFile(metricsFile, "");
  const uploadLifetime = taken.KOA_UPLOADS ?? randomUUID();
  if (tty) write('\x1b]0;koa\x1b\\');
  const restartArgs = (file: string | undefined) => {
    const kept: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === undefined || arg === '--') break;
      const name = arg.split('=', 1)[0];
      if (name === '-e' || name === '--extension' || file !== undefined && (name === '--session' || name === '--session-id' || name === '--fork' || name === '--import')) {
        if (arg === name) i++;
      } else if (file === undefined || name !== '--continue' && name !== '-c' && name !== '--resume' && name !== '-r') kept.push(arg);
    }
    return file === undefined ? kept : [...kept, `--session=${file}`];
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
  const loadLibrary = async () => {
    lifetime.signal.throwIfAborted();
    const library = await loadSdk();
    lifetime.signal.throwIfAborted();
    const { dirs } = library, sessionDirectory = library.settings({ dirs, cwd, trusted: false }).getSessionDir();
    const kit: Kit = {
      library, sandbox, openStore, listSessions, forkSession, importSession, resolveTrust, loadPlugins, loadMcp,
      openSession,
      openEnv, createHostEnv, shellRun, runtimePrompt, startRun, attachRun, runDir,
    };
    const logins = createLogins({
      runtime: () => library.modelRuntime(), openUrl: async url => (await library.mcp()).openBrowser(url), offline: () => library.offline(), loggedIn,
      deviceId: () => library.settings({ dirs, cwd, trusted: false }).getOrCreateDeviceId(),
    });
    return { kit, dirs, sessionDirectory, logins, ...commandCatalog(library.slashCommands) };
  };
  let pendingLibrary: ReturnType<typeof loadLibrary> | undefined;
  let loaded: Awaited<ReturnType<typeof loadLibrary>> & { tree: Tree; fd: string | undefined } | undefined;
  const active = () => {
    if (!loaded) throw Error(ageError(rootView));
    return loaded;
  };
  const root = () => active().tree.root;
  const dir = mkdtempSync(join(tmpdir(), `koa-${process.pid}-`));
  const removeDir = () => { try { rmSync(dir, { recursive: true, force: true }); } catch (error) { process.stderr.write(`koa: ${errorText(error)}\n`); } };
  teardown.push(() => rm(dir, { recursive: true, force: true }));
  const lifetime = new AbortController();
  const sandbox = new CodemodeSandbox();
  // A koa that holds the lock of a session has its commands, so they end only with the lock or when our own tree holds it.
  const endMoved = async ({ id, file }: MovedSession, first: boolean): Promise<boolean> => {
    const lock = lockFile(realpathSync(file));
    if (!lock && !(first && loaded?.tree.all().some(agent => agent.id === id && agent.file !== undefined && agent.view.life.type !== 'failed'))) return false;
    try { await endSessionRuns(join(koaDirs(env, homedir()).state, 'runs'), id, attachRun, QUIT_KILL_MS); }
    finally { lock?.close(); }
    return true;
  };
  const closeTree = async (why: CloseReason) => {
    const closing = loaded?.tree.close(why);
    // A koa that ends before its tree is open still owns the commands of the sessions that the koa before it had.
    const moved = why === 'quit' && !started ? movedSessions(taken.KOA_TREE) : [];
    const ends = await Promise.allSettled([closing, ...moved.map(async session => {
      if (await endMoved(session, true)) return;
      // Our own half-open tree can be the holder.
      await closing?.catch(() => {});
      await endMoved(session, false);
    })]);
    for (const end of ends) if (end.status === 'rejected') process.stderr.write(`koa: ${errorText(end.reason)}\n`);
  };
  const stopping = () => lifetime.signal.aborted;
  const shutdown = async (reason: StopReason) => {
    lifetime.abort();
    clearTimeout(pendingStop?.timer); pendingStop = undefined;
    if (reason === 'user') reportResume('clear=1');
    for (const agent of loaded?.tree.all() ?? []) agent.view.cancelDialogs();
    attached.close();
    await closeTree(CLOSE_REASONS[reason]);
    await Promise.allSettled(teardown.reverse().map(async close => close()));
  };
  const background = (work: Promise<unknown>) => { void work.catch(error => { if (!stopping()) process.stderr.write(`koa: ${errorText(error)}\n`); }); };
  const attached = attachments(() => {
    const { sessionFile } = rootView.state;
    if (!sessionFile) throw Error(ageError(rootView));
    return uploadsOf(sessionFile);
  });
  const previews = pathPreviews(facts);
  let metricsWrites: Promise<void> | undefined;
  const appendMetric = (file: string, value: object) => {
    const line = JSON.stringify(value) + "\n";
    const write = (metricsWrites ?? Promise.resolve()).then(() => appendFile(file, line));
    metricsWrites = write.catch(() => {});
    return write;
  };
  const steps: { rows?: number; asked?: number; feed?: number } = {};
  const mark = (step: keyof typeof steps) => {
    if (!metricsFile || steps[step] !== undefined) return;
    steps[step] = Date.now();
    const { rows, asked, feed } = steps;
    if (rows !== undefined && asked !== undefined && feed !== undefined) background(appendMetric(metricsFile, { type: 'start', rowsToRequestMs: asked - rows, rowsToFeedMs: feed - rows }));
  };
  const asked = view.asked.then(() => { mark('asked'); });
  if (metricsFile) teardown.push(watchLoop(sample => background(appendMetric(metricsFile, sample))));
    const changes = changeSignal();
    let reportedSession: string | undefined;
    let closeDialog: Extract<Dialog, { method: "close" }> | undefined;
    let rootReport: { state: "idle" | "working" | "done" | "error"; message: string; question?: string; title: string } = { state: "idle", message: "", title: "" };
    let statusWrite: { pending: RootStatus | undefined } | undefined;
    let sentRootLabel: string | undefined = '{}';
    const publishRoot = (mode: "status" | "unread" = "status") => {
      const question = closeDialog?.title ?? rootReport.question;
      if (view.surface?.type === "page") {
        const live = loaded && liveRecords(loaded.tree.root), label = live?.totalLabel, labels = live?.labels;
        const marks = { ...(label && { label }), ...(labels && { labels }) }, sent = JSON.stringify(marks);
        if (mode === "unread" && sent === sentRootLabel) return;
        sentRootLabel = sent;
        const title = cleanLine(rootReport.title, 192), msg = cleanLine(question ?? rootReport.message, 2048);
        const status: RootStatus = { app: "koa", closeable: started, ...(title ? { title } : {}), ...(msg ? { msg } : {}), ...marks, ...(question ? { state: "blocked", kind: "question" } : { state: rootReport.state }) };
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
      const busy = active().tree.all().some(agent => !agent.stopping && (!!agent.view.state.turn || agent.view.state.bash.some(command => command.phase !== "completed") || agent.host.jobs.runningJobs().length > 0));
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
      const { children, snapshot } = liveRecords(agent);
      return { snapshot, children: children.map((entry): TopicChild => {
        const topic = entry.topic;
        const started = entry.kind === 'job' ? entry.job.startedAt : entry.agent.started;
        return { id: entry.record.id, view: entry.kind === 'agent' ? entry.agent.id : entry.job.id, kind: entry.kind, name: entry.record.title ?? '', state: entry.record.state, ...(entry.parent ? { parent: entry.parent } : {}), ...(topic ? { topic } : {}), ...(started === undefined ? {} : { started }) };
      }) };
    };
    let rootRepublish = false;
    const republishRoot = () => { if (rootRepublish) return; rootRepublish = true; queueMicrotask(() => { rootRepublish = false; root().view.publish(); }); };
    const compose = (agent: Agent) => (own: Own): StateDraft => {
      const view = agentViewOf(agent);
      const common = { ...own, jobs: agent.host.jobs.runningJobs().map(job => job.id), dialogs: closeDialog ? [closeDialog, ...own.dialogs] : own.dialogs, pathEditor, ...(agent === edit?.agent ? { edit: edit.editor.view() } : {}), agents: agentsFor(agent) };
      if (view.type !== 'root') return { ...common, view: { ...view, type: 'subagent' } };
      const { children, snapshot } = topicProjection(agent);
      return { ...common, ...snapshot, topics: snapshot.topics.map(topic => ({ ...topic, record: addressOf(agent.view.topics, topic.id) })), children, view: { ...view, type: 'root' } };
    };
    const makeView = (place: { type: 'root' } | { type: 'child'; agent: () => Agent; name: string; cwd: string }): AgentView => {
      const first = place.type === 'root';
      const agentRef = first ? () => loaded?.tree.root : place.agent;
      return createView({
        root: first ? () => loaded?.tree.topicModels : undefined,
        dir: join(dir, randomUUID()), metrics: metricsFile !== undefined, attached, name: first ? undefined : place.name, cwd: first ? cwd : place.cwd, home: homedir(),
        ...(first && { owner: () => ({ login: account(), owner: true }) }),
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
            const argv = [programName, ...restartArgs(own.sessionFile)];
            if (argv.length <= 64 && [...argv, own.cwd].every(value => !/[\x00-\x1f\x7f-\x9f]/u.test(value))) {
              reportResume(`argv=${argv.map(value => Buffer.from(value).toString('base64')).join(',')}:cwd=${Buffer.from(own.cwd).toString('base64')}`);
              reportedSession = own.sessionFile;
            }
          }
          rootReport.title = `koa - ${own.name} - ${basename(own.cwd)}`;
          if (view.surface?.type !== "page") write(`\x1b]0;${utf8Prefix(replaceControlCharacters(rootReport.title), 2048)}\x1b\\`);
          if (view.surface?.type === "page") publishRoot();
        },
        closed: stopping,
        abortCommand: () => { for (const { id, phase } of agentRef()?.view.state.bash ?? []) if (phase === 'cancelling') commands.get(id)?.abort(); },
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
        open = { view, feed: jobView(view.job, () => retire(id)) };
        feeds.set(id, open);
        view.agent.view.publish();
      }
      return open.feed;
    };
    teardown.push(() => { for (const open of feeds.values()) open.feed.close(); });
    const buildTree = ({ kit, dirs, sessionDirectory }: Awaited<ReturnType<typeof loadLibrary>>) => createTree({
      kit, dirs, sessionDirectory, ...(invocation && { invocation }), name: args.name, model: args.model, runtime: args.runtime, reloaded: reloaded !== undefined, facts, browser, pathEditor, skills: writeSkills(kit.library.pi, dirs), rootView,
      ...(taken.KOA_MOVE_NOTICE && (reloaded === 'reload' || reloaded === 'restart') && file === args.session && { moveNotice: { id: taken.KOA_MOVE_NOTICE, kind: reloaded } }),
      makeView: (agent, name, cwd) => makeView({ type: 'child', agent, name, cwd }),
      jobOutput: job => feeds.get(job.id)?.feed.output(),
      jobChanged: (agent, job) => {
        if (job.end) {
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
      pageAsked() { mark('rows'); return view.supported ? asked : undefined; },
      editors: () => edit?.editor.busy() ? [nameOf(edit.agent)] : [],
      changed: invalidateRows,
      delivered: changes.fire,
      shutdown: () => stop('shutdown'),
      resumed: agent => continueWork(agent),
      closeRoot: () => {
        if (view.surface?.type !== "page") return "refuse";
        setImmediate(requestClose);
        return "ack";
      },
    });
    teardown.push(() => { for (const child of loaded?.tree.all().slice(1) ?? []) child.view.close(); rootView.close(); });
    const ageError = (view: AgentView) => view.life.type === "starting" ? "koa is starting" : view.life.type === "picking" ? "select a session first" : view.life.type === "failed" ? view.life.message : "koa is not ready";
    const checkSession = (view: AgentView, id: unknown) => { if (id !== view.state.sessionId) throw refuse("the session changed", { kind: "stale" }); };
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
          if (stopping() || agent.stopping || life.type === "failed") throw new Error("the agent is not running");
          break;
        case "session": case "ready": checkSession(agent.view, sessionId); if (!running) throw new Error(ageError(agent.view)); break;
        case "alive": checkSession(agent.view, sessionId); if (stopping() || agent.stopping || life.type === "failed" || life.type === "picking" || life.type === "switching" || life.type === "reloading") throw new Error("the agent is not running"); break;
        case "failed": checkFailed(agent.view, sessionId); break;
        case "any": checkSession(agent.view, sessionId); break;
        default: { const unexpected: never = mode; throw new Error(unexpected); }
      }
    };
    const isRoot = (agent: Agent) => agent === root();
    const rootOnly = (agent: Agent, command: string, topic?: TopicId, sendId?: string): boolean => {
      if (isRoot(agent)) return false;
      agent.view.feed.answer(textResult(`/${command}: only in @${rootName()}'s view`, 'warning'), topic, sendId);
      return true;
    };
    let switching = false;
    let started = false, retries = false;
    const startRoot = async () => {
      const v = rootView, file = v.state.sessionFile;
      const start = file === undefined ? selection : { type: 'session', file } as const;
      v.life = { type: start ? 'starting' : 'picking' };
      if (!start) {
        try { v.detach(); await (pendingLibrary = loadLibrary()); }
        catch (error) {
          if (v.life.type === 'picking' && !stopping()) { pendingLibrary = undefined; v.fail(error); }
        }
        return;
      }
      moves.join();
      try {
        v.detach();
        if (unread && retries) { selected = cwd = await firstPlace(); facts = hostFacts(env, cwd); }
        retries = true;
        if (unread) throw unread;
        if (!loaded) {
          const library = await (pendingLibrary ?? loadLibrary());
          const fd = findFd(env.KOA_FD, env.PATH ?? "", cwd);
          if (!fd) process.stderr.write("koa: fd not found; file completion is unavailable\n");
          lifetime.signal.throwIfAborted();
          loaded = { ...library, tree: buildTree(library), fd };
        }
        const { tree } = loaded;
        const { continued, notices } = await tree.start(start, file === undefined ? selected : v.state.cwd);
        if (stopping()) return;
        refreshRows(root());
        if (!started) {
          started = true; tree.openInbox(); publishRoot(); loaded.kit.library.refreshModels();
          if (reloaded !== undefined) v.feed.answer(textResult((reloaded === 'restart' ? 'restarted' : 'reloaded') + (continued.length ? ` · ${continued.length} ${continued.length === 1 ? 'agent continues' : 'agents continue'}` : ''), 'info'), parseTopicId(surfaceQuery?.get('topic')));
        }
        for (const { text, level } of notices) v.feed.notice(text, level);
      } catch (error) { if (!stopping()) v.fail(error); }
      finally { pendingLibrary = undefined; }
    };
    const live = (agent: Agent): AgentSession => {
      if (!agent.session) throw Error(ageError(agent.view));
      return agent.session;
    };
    const owned = ({ agent, valid }: Req, owner: AgentSession) => { if (agent.stopping || agent.session !== owner || !valid()) throw refuse('the session changed', { kind: 'stale' }); };
    const unknownAgents = async (agent: Agent, text: string): Promise<string | undefined> => {
      const typed = unknownMentions(text, agentsFor(agent).map(row => row.name), path => existsSync(resolve(agent.view.state.cwd, path)));
      const discovered = typed.length ? (await agent.extension?.scope(0, true))?.rows.map(row => row.name) ?? [] : [];
      const unknown = typed.filter(name => !discovered.includes(name));
      return unknown.length ? `${unknown.map(name => `@${name}`).join(', ')} ${unknown.length === 1 ? 'matches' : 'match'} no agent` : undefined;
    };
    const commands = new Map<string, AbortController>();
    const commandOrigin = (data: unknown): { topic?: TopicId; sendId?: string } => {
      const saved = isRecord(data) ? data : {}, topic = typeof saved.topic === 'string' ? parseTopicId(saved.topic) : undefined;
      return { ...(typeof saved.sendId === 'string' ? { sendId: saved.sendId } : {}), ...(topic ? { topic } : {}) };
    };
    const runUserCommand = async (agent: Agent, { id, command, data }: UserCommand) => {
      const v = agent.view, session = live(agent), controller = new AbortController();
      const saved = isRecord(data) ? data : {}, owner = commandOrigin(data), { topic } = owner;
      const excludeFromContext = saved.excludeFromContext === true, started = typeof saved.startedAt === 'number' ? saved.startedAt : Date.now();
      const running: Bash & { phase: 'running' | 'cancelling' } = { id, ...owner, command, excludeFromContext, phase: 'running', started, output: { text: '', cut: 0 } };
      const shown = () => agent.session === session && v.state.bash.includes(running);
      commands.set(id, controller);
      v.state.bash.push(running); v.publish();
      try {
        const result = await agent.host.jobs.command({ id, command, data, signal: controller.signal, onData: text => v.bashOutput(id, text) });
        if (!result || !shown()) return;
        const ended = Date.now(), completed: Bash = { id, ...owner, command, excludeFromContext, phase: 'completed', started, ended, result: bashResult(result) };
        v.state.bash = v.state.bash.map(item => item === running ? completed : item);
        v.publish();
        await session.recordCommand({ id, role: 'bashExecution', command, ...result, excludeFromContext, timestamp: ended, ...owner });
        await agent.host.jobs.commandDone(id);
      } catch (error) {
        if (agent.session !== session || stopping()) return;
        v.state.bash = v.state.bash.filter(item => item.id !== id);
        v.publish();
        v.feed.answer(textResult(errorText(error), 'error'), topic, owner.sendId);
      } finally { commands.delete(id); }
    };
    const continueWork = (agent: Agent) => {
      if (agent.session) for (const command of agent.host.jobs.commands()) {
        if (commands.has(command.id)) continue;
        if (command.started) { background(runUserCommand(agent, command)); continue; }
        const { session, host: { jobs } } = agent;
        background((async () => {
          await session.recordCommand({
            id: command.id, role: 'bashExecution', command: command.command, output: 'koa ended before this command started, so it did not run', exitCode: undefined,
            cancelled: true, truncated: false, excludeFromContext: true, timestamp: Date.now(), ...commandOrigin(command.data),
          });
          await jobs.commandDone(command.id);
        })());
      }
    };
    const acted = (agent: Agent, by: Person | undefined, text: string) => root().view.acted(by, text, agent.view.hooks.notify);
    const changeQueue = (value: { topic?: TopicId; id?: string }, req: Req, operation: 'clear' | 'remove', by: Person | undefined) => {
      const { agent } = req, v = agent.view, owner = live(agent);
      return v.serial(async () => {
        owned(req, owner);
        const topic = parseTopicId(value.topic), id = operation === 'remove' ? value.id : undefined;
        if (operation === 'remove' && !id) throw new Error('A queue id is required');
        if (value.topic !== undefined && !topic || !agent.parent && id !== undefined && !topic) throw new Error('Invalid queue topic');
        const { steering, followUp } = v.own().queue;
        const chosen = [...steering, ...followUp].filter(prompt => id === undefined ? !topic || prompt.topic === topic : prompt.id === id);
        const taken = new Set((await owner.withdraw(chosen.map(prompt => prompt.id))).map(input => input.id));
        if (id && !taken.size) throw refuse('The queue changed', { kind: 'stale' });
        const returned = { steering: steering.filter(prompt => taken.has(prompt.id)), followUp: followUp.filter(prompt => taken.has(prompt.id)) };
        const prompts = [...returned.steering, ...returned.followUp];
        for (const { person: writer, text } of prompts) if (readerOf(writer) !== readerOf(by)) {
          const of = root().view.writerOf(writer);
          if (of) acted(agent, by, `removed a waiting message of ${shortName(of, root().view.people ?? [])}: ${cleanLine(text.trimStart().split('\n')[0] ?? '', 80)}`);
        }
        v.attached.restore(prompts.flatMap(prompt => prompt.attachments));
        await dropTopics(v, prompts);
        v.publish();
        return returned;
      });
    };
    type Req = ResolvedView & { valid(): boolean };
    const sendPrompt = async (req: Req, { text, mode, attachments, topic, sendId, draft, spoken }: { text: string; mode: PromptMode | 'steer'; attachments: string[]; topic?: TopicId; sendId?: string; draft?: DraftSave & { key: string }; spoken?: true }, writer: Person | undefined) => {
      const { agent } = req, v = agent.view, owner = live(agent), files = await v.attached.prepare(attachments), warning = await unknownAgents(agent, text);
      const id = sendId ?? randomUUID(), message = [text, ...files.paths].filter(Boolean).join('\n');
      return v.serial(async () => {
        owned(req, owner);
        const stamped = v.stamp(writer), reader = readerOf(writer);
        root().view.join(reader);
        const disposition = await submitPrompt({ session: owner, view: v, topic, draft: draft && { ...draft, reader }, taken: id => takenBack(owner, id), clear: draft => dropDraft(owner, draft), sent: () => { if (warning) v.feed.answer(textResult(warning, 'warning'), topic); }, input: {
          type: 'user', id, sendId: id, mode: mode === 'follow_up' ? 'followUp' : 'steer', text, ...inputFiles(files), ...(topic ? { topic } : {}), ...(message === text ? {} : { modelText: message }),
          ...(spoken && { spoken, literal: true as const }), ...(stamped && { person: stamped }),
        } });
        v.attached.consume(attachments, disposition === 'queued' ? 'queued' : 'used');
        return disposition;
      }).finally(changes.fire);
    };
    type PickerReq = { type: 'picking'; library: NonNullable<typeof pendingLibrary> } | { type: 'agent'; agent: Agent };
    const topicRoute = (req: Req, handle: (view: AgentView) => ReturnType<AgentView['nameTopic']>) => {
      const { agent } = req, view = agent.view, owner = live(agent);
      return view.serial(async () => {
        owned(req, owner);
        if (agent.parent) throw new Error('Topics belong to the root view');
        const result = await handle(view);
        switch (result.type) {
          case 'changed': case 'unchanged': return {};
          case 'unknown': throw new Error('The topic does not exist');
          case 'refused': switch (result.reason) {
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
      async stepFile({ agent, valid }, _session, seq, index) {
        const path = Number.isSafeInteger(seq) && Number.isSafeInteger(index) && seq >= 0 && index >= 0 ? await agent.view.feed.itemFile(seq, index) : undefined;
        if (!valid()) throw refuse('the session changed', { kind: 'stale' });
        const { cwd, home } = agent.view.state;
        return stepFileAt(path, cwd, home);
      },
      async pathPreview({ agent }, _session, token, signal) { return previews.file(token, agent.view.state.sessionId, agent, signal); },
      async jobLog(target) {
        if (target.type !== 'job') throw Error('no job is open');
        return snapshotFile(await openFile(target.job.log), basename(target.job.log));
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
          const details = await feed.workDetails(scope, keys);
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
        const data = await feed.iterateRuns(epoch, refs);
        if (data.type === 'invalid') return bad();
        if (data.type === 'stale') return stale();
        let visited = 0;
        for (const group of data.groups) {
          if (!group.current()) return stale();
          let count = 0;
          const parts: { seq: number; text: string }[] = [], steps: Step[] = [];
          for await (const raw of group.items) {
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
      async seen({ agent }, value, signal) {
        const times = decodeSeenTimes(value.topics);
        if (!times) throw new Error('Invalid seen times');
        const view = agent.view;
        checkSession(view, value.sessionId);
        if (!view.running()) throw new Error(ageError(view));
        await view.acceptSeen(times, readerOf(person(signal)));
        return {};
      },
      async noticesRead({ agent }, { epoch, before }) {
        if (!Number.isSafeInteger(before) || before < 0) throw new Error('A non-negative notice id is required');
        agent.view.feed.notices.read(epoch, before);
        return {};
      },
      async jobEarlier(req, value, signal) {
        const reader = req.type !== 'job' || req.job.id !== value.id ? undefined : feeds.get(value.id)?.feed;
        if (!reader) throw new Error('that job is not open');
        const chunk = await reader.earlier(value.epoch, value.before, AbortSignal.any([signal, lifetime.signal]));
        if (!chunk || !req.valid()) throw refuse('that view changed', { kind: 'stale' });
        return chunk;
      },
      async jobStop(req, value, signal) {
        if (req.type !== 'job' || value.id !== req.job.id) throw new Error('that job is not open');
        const running = req.job.end === undefined;
        await req.agent.host.jobs.closeJob(req.job);
        if (running) acted(req.agent, person(signal), `stopped the job "${req.job.name}"`);
        return {};
      },
      async complete({ agent, valid }, query, requestSignal) {
        if (!Number.isSafeInteger(query.pos) || query.pos < 0 || query.pos > query.text.length) throw new Error('Completion requires a cursor offset in the text');
        const v = agent.view;
        const bang = bashCommand(query.text), owner = agent.session, ownerSession = v.state.sessionId;
        const signal = AbortSignal.any([requestSignal, lifetime.signal, v.sessionStop, ...(bang ? [AbortSignal.timeout(2000)] : [])]);
        const { fd, catalog, completion, logins } = active(), builtin = parseCommand(query.text, catalog)?.command.action;
        const login = builtin === 'login' || builtin === 'logout' ? builtin : undefined;
        const result = bang ? await shellComplete(query.text, query.pos, await (agent.extension?.completionContext(signal) ?? Promise.resolve({ type: 'unavailable' as const })), facts.ko ?? 'ko', env, signal, bang) : await complete(query.text, query.pos, { cwd: v.state.cwd, env, signal,
          fd: login ? undefined : fd,   // a key after /login must not reach the arguments of a process
          agents: async token => {
          const rows = (await agent.extension?.scope(0))?.rows ?? [];
          return agentCompletionItems(rows, rows, token);
        }, commands: async () => {
          if (v.life.type !== 'ready') return [];
          return [...completion, ...[
            ...agent.commands.map(({ name, description }) => ({ name, description, source: 'extension' as const })),
            ...agent.session?.prompts.map(({ name, description }) => ({ name, description, source: 'prompt' as const })) ?? [],
            ...agent.session?.skills.map(({ name, description }) => ({ name: `skill:${name}`, description, source: 'skill' as const })) ?? [],
          ].filter(value => !catalog.some(builtin => builtin.name === value.name))];
        }, args: async (command, prefix) => login ? logins.complete(login, prefix) : catalog.some(builtin => builtin.name === command) ? [] : await agent.commands.find(({ name }) => name === command)?.complete?.(prefix) ?? [] });
        if (signal.aborted || owner !== agent.session || ownerSession !== v.state.sessionId || !valid()) throw refuse('the session changed', { kind: 'stale' });
        return result;
      },
      async models({ agent }) { return { models: live(agent).models.getAvailableSnapshot().map(({ id, provider }) => ({ id, provider })) }; },
      async drafts(req, _session, signal) {
        const owner = live(req.agent), { drafts, missing } = await readDrafts(owner, readerOf(person(signal)), ({ path }) => existsSync(path));
        owned(req, owner);
        const files = Object.values(drafts).flatMap(({ attachments }) => attachments);
        await attached.adopt(files, since => sentFiles(owner, since));
        attached.drafted(files);
        return { drafts, missing };
      },
      async draftsSave(req, value, signal) {
        const owner = live(req.agent), reader = readerOf(person(signal)), save = parseDraftSave(value);
        if (!save) throw new Error('A save of a page is required');
        await attached.adopt(await attached.find(Object.values(value.drafts).flatMap(({ draft }) => draft?.attachments ?? [])), since => sentFiles(owner, since));
        owned(req, owner);
        const edits = Object.entries(value.drafts).map(([key, { draft, base }]) => {
          const text = draft === null ? null : parseDraftText(draft);
          if (key !== (req.agent.parent ? 'agent' : 'new') && !(parseTopicId(key) && !req.agent.parent) || text === undefined) throw new Error('A valid draft is required');
          return { key, draft: text && { ...text, attachments: attached.take(draft?.attachments ?? []) }, base };
        });
        // Before the commit: koa can end directly after it, and then deletes the uploads that no draft names.
        const added = attached.drafted(edits.flatMap(({ draft }) => draft?.attachments ?? []));
        const { others, kept, dropped } = await saveDrafts(owner, reader, save, edits).catch(error => { attached.undrafted(added); throw error; });
        attached.undrafted([...dropped, ...added.filter(({ id }) => !kept.some(file => file.id === id))]);
        return { others };
      },
      async prompt(req, value, signal) {
        const { agent } = req, v = agent.view, { text, sendId } = value;
        const owner = live(agent), typed = slashCommand(text);
        const builtin = parseCommand(text, active().catalog), extension = builtin ? undefined : agent.commands.find(({ name }) => name === typed?.[1]);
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
          if (topic) await v.prepareCommand(topic, shellCommand);
          owned(req, owner);
          background(runUserCommand(agent, { id: randomUUID(), command: shellCommand, data: { excludeFromContext, startedAt: Date.now(), ...(topic ? { topic } : {}), ...(sendId ? { sendId } : {}) } }));
          return { disposition: 'handled', action: { type: 'none' }, row: true };
        }
        if (builtin) {
          if (["new", "resume", "reload", "restart", "quit", "trust"].includes(builtin.command.name) && rootOnly(agent, builtin.command.name, topic, prompt.sendId)) {
            return { disposition: 'handled', action: { type: 'none' }, row: true }; }
          let row = false;
          const told = (text: string, level: 'info' | 'warning' | 'error') => v.feed.answer(textResult(text, level), topic, prompt.sendId);
          const said = (...args: Parameters<typeof told>) => { row = told(...args); };
          const action = await dispatchCommand(builtin, {
            models: () => owner.models.getAvailableSnapshot(), findModel: active().kit.library.findExactModelReferenceMatch,
            name: () => v.state.name, setName: name => owner.setName(name),
            lastAssistantText: () => v.feed.lastAssistantText(topic),
            notify: said,
            outcome: result => { row = v.feed.answer(result, topic, prompt.sendId); },
            stats: async () => ({ type: 'session', stats: await v.sessionStats(), name: v.state.name, model: v.state.model, thinking: v.state.thinking }),
            thinking: async level => {
              const parsed = v.state.levels.find(available => available === level.toLowerCase());
              if (!parsed) { said(`Unknown thinking level: ${level}`, 'warning'); return; }
              await owner.setThinking(parsed); row = v.announce(topic, prompt.sendId);
            },
            setModel: async model => { await v.setModel(model); row = v.announce(topic, prompt.sendId); },
            login: (command, args) => v.background(active().logins.run(command, args, { ...v.hooks.login, notify: (text, level) => { told(text, level ?? 'info'); } }, AbortSignal.any([v.dialogStop, lifetime.signal]))),
            trust: () => v.background(askTrust({ dirs: active().dirs, cwd: v.state.cwd, ui: { ...v.hooks.ui, notify: (text, level) => { told(text, level ?? 'info'); } } }).catch(error => { told(`/trust: ${errorText(error)}`, 'error'); })),
            compact: instructions => {
              if (v.compaction || v.compactRequest && !v.compactRequest.ended) return;
              const request = { ended: false }; v.compactRequest = request;
              v.background(owner.compact(instructions).catch(error => { if (!request.ended) v.finishCompaction({ type: 'failed', message: errorText(error) }); }).finally(() => { if (v.compactRequest === request) v.compactRequest = undefined; }));
            },
          });
          if (action.type === 'quit') return { disposition: 'handled', action, row, ...await api.quit(req, value, signal) };
          if (action.type === 'reload' || action.type === 'restart') {
            owned(req, owner);
            background(moves.request(action.type));
            return { disposition: 'handled', action: { type: 'none' }, row: false };
          }
          return { disposition: 'handled', action, row };
        }
        if (extension) {
          // What the command says until it ends is its answer; later it is a notice.
          let ran = false;
          const answered = (text: string, level: 'info' | 'warning' | 'error') => { v.feed.answer(textResult(text, level), topic, sendId); };
          const ui: Dialogs = { ...v.hooks.ui, notify: (text, level = 'info', source) => ran ? v.hooks.ui.notify(text, level, source) : answered(text, level) };
          background(extension.run(typed?.[2] ?? '', ui).catch(error => answered(`/${extension.name}: ${errorText(error)}`, 'error')).finally(() => { ran = true; }));
          return { disposition: 'handled', action: { type: 'none' }, row: false };
        }
        return { disposition: await sendPrompt(req, { ...prompt, topic }, person(signal)) };
      },
      async abort(req, value, signal) {
        owned(req, live(req.agent));
        const running = value.target === 'command' || !!req.agent.view.state.turn;
        if (await req.agent.view.abort(value.target) !== 'done') throw new Error('No command is running');
        if (running) acted(req.agent, person(signal), value.target === 'command' ? 'stopped the command' : 'stopped the turn');
        return {};
      },
      topicsName(req, value, signal) {
        const name = parseTopicName(value.name);
        if (!name) throw new Error('A valid topic name is required');
        return topicRoute(req, view => view.nameTopic(topicId(value.topic), name, person(signal)));
      },
      async childClose({ agent, valid }, { record, child }, signal) {
        const { tree } = active();
        if (!valid()) throw refuse('the session changed', { kind: 'stale' });
        if (agent !== tree.root) throw new Error('Close children from the root view');
        await tree.closeChild(record, child, what => acted(agent, person(signal), what));
        return {};
      },
      topicsArchive(req, value, signal) { return topicRoute(req, view => view.archiveTopic(topicId(value.topic), value.archived, value.exact, person(signal))); },
      topicsMerge(req, value, signal) { return topicRoute(req, view => view.mergeTopic(topicId(value.from), topicId(value.into), person(signal))); },
      topicsTurn(req, { epoch, seq, topic }, signal) {
        if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('A non-negative row number is required');
        return topicRoute(req, view => view.moveMessage(epoch, seq, topicId(topic), person(signal)));
      },
      queueClear(req, value, signal) { return changeQueue(value, req, 'clear', person(signal)); },
      async queueRemove(req, value, signal) { await changeQueue(value, req, 'remove', person(signal)); return {}; },
      async model({ agent }, { provider, modelId }) {
        const found = live(agent).models.getAvailableSnapshot().find(entry => entry.provider === provider && entry.id === modelId);
        if (!found) throw new Error(`Model not found: ${provider}/${modelId}`);
        await agent.view.setModel(found);
        return { id: found.id, provider: found.provider };
      },
      async thinking({ agent }, value) {
        if (!agent.view.state.levels.includes(value.level)) throw new Error('An available thinking level is required');
        await live(agent).setThinking(value.level);
        return {};
      },
      async dialog({ agent }, value, signal) {
        const dialog = agent.view.state.dialogs.find(dialog => dialog.id === value.id);
        if (!dialog) throw new Error("Dialog is not open");
        const answer = dialogBody(value, dialog);

        agent.view.removeDialog(dialog.id, answer);
        if (answer.type !== 'cancelled') acted(agent, person(signal), `answered "${dialog.title}"`);
        return {};
      },
      async editorPath({ agent, valid }, value, signal) {
        let input: string | { path: string };
        if (value.type === "attachment") {
          const ref = value.attachment;
          const path = Number.isSafeInteger(ref.seq) && Number.isSafeInteger(ref.index) && ref.seq >= 0 && ref.index >= 0 ? await agent.view.feed.attachmentPath(ref.seq, ref.index) : undefined;
          if (!valid()) throw refuse('the session changed', { kind: 'stale' });
          if (path === undefined) throw new Error("An attached file is required");
          input = wholePath(path);
        } else if (value.type === "text" && typeof value.text === "string") input = value.text;
        else throw new Error("A valid editor path is required");
        const text = typeof input === "string" ? input : input.path;
        const self = facts.pane;
        if (!pathEditor || !self) return { type: "warning", text: `${text}: cannot open an editor here` };
        const context = await agent.extension?.completionContext(AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(5000)])) ?? { type: 'unavailable' as const };
        if (signal.aborted || !valid()) throw refuse("the session changed", { kind: 'stale' });
        return openPathEditor(input, context, active().dirs, self, facts, valid, (path, place, name) => previews.add(path, place, agent.view.state.sessionId, name, agent));
      },
      async editorOpen({ agent, valid }, { opener, text }) {
        if (!opener) throw new Error('An opener is required');
        const closing = edit?.editor.closing();
        if (closing) {
          await Promise.race([closing, setTimeout(EDITOR_CLOSE_MS, undefined, { ref: false })]);
          if (stopping() || agent.stopping || !valid()) throw refuse('the session changed', { kind: 'stale' });
        }
        if (edit?.editor.busy() && (edit.agent !== agent || edit.opener !== opener)) throw new Error('The editor is busy');
        if (!edit?.editor.busy()) {
          const editor = koaEditor({
            facts,
            dirs: active().dirs, cwd: () => agent.view.state.cwd, session: () => agent.view.state.sessionId, name: () => agent.view.state.name,
            replace: text => { agent.view.state.editor = { id: randomUUID(), text: storedText(text), opener }; agent.view.publish(); },
            notify: (text, level) => agent.view.feed.notice(text, level),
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
      if (switching || moves.moving) throw Error('A reload or session change is in progress');
      switching = true;
      try {
        if (target.type === 'picking') {
          if (file !== undefined && !await stat(file).then(value => value.isFile(), () => false)) throw Error('That session file is gone');
          const place = file === undefined ? undefined : (await storedPlace(file)).cwd;
          if (place !== undefined && !existsSync(place)) throw Error(missingDirectory(place, file));
          signal.throwIfAborted();
          if (stopping() || rootView.life.type !== 'picking' || pendingLibrary !== target.library) throw refuse('the session changed', { kind: 'stale' });
          if (moves.moving) throw Error('A reload is in progress');
          selection = file !== undefined ? { type: 'session', file } : { type: 'new', id: undefined };
          selected = undefined;
          await startRoot();
          return { cancelled: false };
        }
        const { tree } = active();
        return await (file ? tree.switchSession(file) : tree.newSession());
      } finally { switching = false; }
    };
    function enter(session: Partial<Session>, scope: Scope): Req;
    function enter(session: Session, scope: PickerScope): PickerReq;
    function enter(session: Partial<Session>, scope: Scope | PickerScope): Req | PickerReq {
      if (scope.scope === 'picker') {
        if (!stopping() && rootView.life.type === 'picking' && pendingLibrary) {
          if (session.view) throw refuse('that view is gone', { kind: 'view_gone', view: session.view });
          checkSession(rootView, session.sessionId);
          return { type: 'picking', library: pendingLibrary };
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
      const valid = () => agent.view.state.sessionId === entrySession && !agent.stopping && tree.all().includes(agent) && (target.type !== 'job' || target.job.end === undefined);
      if (target.type === 'job' && scope.scope === 'agent') throw new Error('a job view takes no agent action');
      if (!valid()) throw refuse('the session changed', { kind: 'stale' });
      access(agent, scope.access, session.sessionId);
      return { ...target, valid };
    }
    const voice = createVoice({
      root: rootView, tree: () => active().tree, changes, noteMs: envMs(env, 'KOA_VOICE_NOTE_MS', 15_000), stopping, unavailable: () => ageError(rootView),
      skill: text => active().kit.library.pi.parseSkillBlock(text),
      send: async (agent, text, topic, sendId, signal) => sendPrompt(enter({ sessionId: agent.view.state.sessionId, view: agent.id }, { scope: 'agent', access: 'session' }),
        { text, mode: 'steer', attachments: [], topic, sendId, spoken: true }, person(signal)),
    });
    const instance = bind<Req, PickerReq>({
      enter,
      picker: {
        async sessionsList(target, request, signal) {
          const scan = AbortSignal.any([signal, lifetime.signal]);
          const { kit, dirs, sessionDirectory } = target.type === 'picking' ? await target.library : active();
          scan.throwIfAborted();
          return { rows: await sessionRows(kit, { dirs, cwd: target.type === 'picking' ? cwd : target.agent.cwd, sessionDirectory }, request.scope, scan) };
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
          if (request.type === 'rows') { mark('feed'); void feed.openRows(subscriber, id, request.cursor ?? undefined); }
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
        else {
          if (!target.agent.parent) target.agent.view.join(subscriber.reader);
          open(target.agent.view.feed);
        }
      },
    });
    const show = (supported: boolean) => { if (!stopping() && !supported) write("koa: this client does not show webviews; the page is still served\n"); };
    view.on("supported", show);
    teardown.push(() => view.off("supported", show));
    show(view.supported);
    let answering: { type: 'check' } | { type: 'move'; kind: MoveKind; notify: boolean } | undefined;
    const moves = moveParticipant({
      lifetime: lifetime.signal, tell: rootView.feed.notice,
      check(id) {
        answering = { type: 'check' };
        try { return ctx.generation.check(id); } finally { answering = undefined; }
      },
      prepare(id, handover) {
        answering = { type: 'move', ...handover };
        try { return ctx.generation.prepare(id); } finally { answering = undefined; }
      },
      label: () => [facts.pane, rootView.state.name && '@' + rootView.state.name, rootView.state.sessionFile ?? rootView.state.cwd].filter(Boolean).join(' '),
      tree() {
        if (switching) throw Error('the session is changing');
        if (!rootView.running()) throw Error(ageError(rootView));
        return active().tree;
      },
      endLogin: () => active().logins.end(),
    });
    background(startRoot());
    return { value: { ...instance, voice }, stop: shutdown, abandoned: () => closeTree('quit'), exit() { loaded?.tree.exit(); removeDir(); }, fault() {
      if (tty && facts.pane && facts.ko) { try { apiCallSync(facts, "PATCH", `/panes/${facts.pane}`, { close: "keep" }, 2000, facts.ko); } catch {} }
    }, restart: () => {
      const extension = rootView.state.sessionFile && loaded?.tree.invocation;
      const handover = answering?.type === 'move' ? answering : undefined;
      const sessions = answering?.type === 'check' ? undefined : started || handover ? JSON.stringify(loaded?.tree.all().flatMap(({ id, file }) => file ? [{ id, file }] : [])) : taken.KOA_TREE;
      return {
        cwd: rootView.state.cwd,
        args: [...restartArgs(rootView.state.sessionFile), ...extension ? [`--extension=${extension.target}`] : []],
        env: { KOA_RELOAD: handover?.kind ?? 'restart', ...(handover?.notify && { KOA_MOVE_NOTICE: root().id }), KOA_UPLOADS: uploadLifetime, KOA_CWD: rootView.state.cwd,
          ...(sessions ? { KOA_TREE: sessions } : {}), ...(extension && { KOA_EXTENSION_NAME: extension.named }),
          ...(resumeToken ? { OSC7577_TOKEN: resumeToken } : {}), ...(env.PI_CODING_AGENT_DIR === undefined ? {} : { PI_CODING_AGENT_DIR: env.PI_CODING_AGENT_DIR }) },
      };
    } };
}, async (args, { taken, cwd: launch }) => {
  const cwd = taken.KOA_CWD ?? launch;
  const sdk = await loadSdk(), { dirs } = sdk, invocation = await invocationExtension(args.extension, launch, taken.KOA_EXTENSION_NAME);
  const { trusted, projects } = await resolveTrust({ dirs, cwd });
  const ordinary = await loadPlugins({ dirs, cwd, trusted, projects });
  const sources = invocation ? await withInvocation(sdk, dirs, ordinary, invocation) : ordinary;
  const mcp = await loadMcp({ dirs, cwd, trusted, models: ordinary.models });
  const problems = [...sources.problems, ...mcp.problems];
  await mcp.close();
  return args.session === undefined ? problems : [...problems, ...await checkFile(args.session)];
});
