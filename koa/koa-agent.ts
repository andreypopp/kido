import type { BashOperations, ExtensionAPI, ExtensionContext, ExtensionToolContext, FindOperations, GrepToolDetails, GrepToolInput, LsOperations, ReadOperations, ToolDefinition, WriteOperations } from "@earendil-works/pi-coding-agent";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { type WriteStream, createWriteStream, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import type { CompletionContext } from "./completion-context.ts";
import { messageTopic, resolveTopic, spokenMessage, deliveryCount, topicLabel, allTopics, userCount, AGENT } from './koa-topics.ts';
import { agentDetails } from './koa-delivery.ts';
import type { AgentHost, Agent, Extension, JobsView, SpawnPlan } from "./koa-agents.ts";
import { runtimeExec, lineReader, openStream, runCommand, apiCall, apiCallSync, KO_TIMEOUT_MS, type Reply, type CommandEnv, type ExecOptions, type ExecResult } from "./runtime-exec.ts";
import { contentText, mintId, utf8Prefix, utf8Suffix, errorText, cleanLine, isRecord, isString, str } from "./text.ts";
import { dirname, delimiter, extname, join, posix, resolve } from "node:path";
import { Type } from "typebox";
import type { components } from "../webview/ko-api.d.ts";
import { isAgentFailure, jobEndText, parseTopicId, type TopicId, type InProcessMessage, type AgentEnd, type Relation, type AgentRef, type AgentOutcome, type MessageDetails, type SteerDetails, type NoticeDetails, type StreamDetails, type JobRef, type JobEnd, type JobPlace, type JobSnapshot } from "./records.ts";
import { reconnectBackoff, parsePanes, placesOf, koaAgent, peerPanes, runningRows, MIN_ID_PREFIX, VAR_SESSION, VAR_NAME, VAR_ACTIVITY, VAR_TASK, VAR_RUNTIME, type PaneInfo, type AgentRow, type Where } from "./agents.ts";

type Api = components["schemas"];
type PiSdk = typeof import('@earendil-works/pi-coding-agent');

const PEER_RESULT_RULE = "independent peer; no report or ending notice";

const VAR_KO_RUNTIME = "ko.runtime";
const VAR_KEYS = [VAR_SESSION, VAR_NAME, VAR_ACTIVITY];

const ENTRY_WORK = "koa.work";
const ENTRY_REPORT = "koa.report";
const ENTRY_ENDED = "koa.ended";

type SendKind = Api["SendKind"];


const apiBody = (reply: Reply): string | undefined => ("error" in reply || reply.status !== 200 ? undefined : reply.body);

const apiJson = (reply: Reply): unknown => {
  const body = apiBody(reply);
  if (body === undefined) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};

// The server's error body: its kind and message; a transport failure has the kind io.
const apiError = (reply: Reply): { kind: Api["Error"]["kind"]; message: string } => {
  if ("error" in reply) return { kind: "io", message: reply.error };
  try {
    const failure: unknown = JSON.parse(reply.body);
    if (isRecord(failure) && typeof failure.message === "string" && isErrorKind(failure.kind)) return { kind: failure.kind, message: failure.message };
  } catch {}
  return { kind: "io", message: `HTTP ${reply.status}` };
};

function isRuntimeInfo(value: unknown): value is Api["RuntimeInfo"] {
  return isRecord(value) && typeof value.name === "string" && Array.isArray(value.paths) && (value.koa === "host" || value.koa === "runtime") && isRecord(value.state);
}

async function fetchRuntime(host: CommandEnv, name: string): Promise<Api["RuntimeInfo"] | { error: string }> {
  const answer = await apiCall(host, "GET", `/runtimes/${name}`);
  const info = apiJson(answer);
  return isRuntimeInfo(info) ? info : { error: apiError(answer).message };
}

const ERROR_KINDS = ["invalid", "refused", "gone", "io", "precondition_failed", "not_found", "protocol_mismatch", "vt_mismatch"];

function isErrorKind(value: unknown): value is Api["Error"]["kind"] {
  return typeof value === "string" && ERROR_KINDS.includes(value);
}

async function listPanesResult(host: CommandEnv, timeoutMs = KO_TIMEOUT_MS): Promise<{ ok: boolean; panes: PaneInfo[] }> {
  const body = apiBody(await apiCall(host, "GET", "/layout", undefined, timeoutMs));
  if (body === undefined) return { ok: false, panes: [] };
  try {
    const layout: Api["LayoutPanes"] = JSON.parse(body);
    return { ok: true, panes: parsePanes(layout) };
  } catch {
    return { ok: false, panes: [] };
  }
}

const NOTICE_CUSTOM_TYPE = "ko-notice";

export const noticeHeader = (from: string): string => `notice from ${from} (a subagent or background job's report, not the user):`;

const MESSAGE_CUSTOM_TYPE = "ko-message";

const STEER_CUSTOM_TYPE = "ko-steer";

export const RELATION_TEXT: Record<Relation, string> = {
  parent: "your parent, who spawned you",
  child: "your subagent",
  sibling: "another agent in this session, not the user",
  descendant: "a subagent of your subagent",
  sibling_descendant: "a subagent of another agent in this session",
};

export const senderHeader = (from: string, relation: Relation, runtime?: string, returnTo?: { session: string; pane: string }): string =>
  `message from @${from} (${returnTo ? `session ${returnTo.session} in ${returnTo.pane}; ` : ""}${RELATION_TEXT[relation]}${runtime ? `, in runtime ${runtime}` : ""}):`;

const steerHeader = (from: string, returnTo?: { session: string; pane: string }, runtime?: string): string =>
  `${from}${returnTo ? ` (session ${returnTo.session} in ${returnTo.pane})` : ""}${runtime ? ` (in runtime ${runtime})` : ""} is redirecting this work: `;

const MAX_NOTICE_BYTES = 4000;
const MAX_JOB_TITLE_BYTES = 192;

const MAX_REPORT_BYTES = 1000;
const MAX_ENDED_AGENTS = 20;

const MAX_NAME_BYTES = 64;

const MAX_TASK_BYTES = 1044480;

const MAX_MESSAGE_BYTES = 1000000;

// How long a stop waits for the pane to end by itself, and the cap of the whole call: that wait, the
// server's escalation and a margin.
const STOP_WAIT_MS = 5000;

const STOP_CALL_MS = STOP_WAIT_MS + 5000 + 1500;

const RESEND_TRIES = 3;

const STREAM_CUSTOM_TYPE = "ko-stream";

export const PARENT_GUIDANCE =
  "\n\nThe child stays alive after it reports. End it with stop_agent when you need nothing more from it. To continue it, use message_agent.";

const envMs = (env: NodeJS.ProcessEnv, key: string, fallback: number): number => Number(env[key]) || fallback;

const reply = (text: string, details: unknown = {}) => ({ content: [{ type: "text" as const, text }], details });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));


type ChildRuntime = { name: string; mode: "routed" | "inside" };

type PeerData = { role: "peer"; name: string; session: string; cwd: string; runtime?: { name: string } };
type AgentData = ChildData | PeerData;

type ChildData = {
  role: "subagent";
  topic?: TopicId;
  owner: string;
  name: string;
  session: string;
  model: string;
  fork: boolean;
  cwd: string;
  runtime?: { name: string };
};

const NEVER_SLEEP_RULE =
  "Never run `sleep` in bash to wait for anything - an async job, a subagent, a message, or another agent's work settling. What you are waiting for arrives as a notice or message that wakes you after you end your turn; if a build breaks because of another agent's half-done work, report that rather than sleeping until it clears. Ending your turn while you wait is always safe: a running async job or subagent of yours keeps you alive, and its notice starts your next turn.";

const PATH_LINK_RULE =
  "When you name a file or directory, write its path relative to the working directory, or absolute, as one inline code span, with `:LINE` for a line, e.g. `koa/page/page.ts:120`; never a bare file name that depends on a heading. A name without a `/` or an extension starts with `./`, e.g. `./Makefile`. The user clicks such a span to open it in an editor.";

const NOT_THE_USER_RULE =
  "A notice is information, not the user speaking: act on it, do not thank or answer it. A message from another agent says in its first line who sent it and how they stand to you.";

export const SPAWN_RESULT_RULE =
  "its result arrives as a notice when it ends a turn with no unfinished work of its own (service jobs do not count) - you know nothing about it until then, so do not report, assume or predict it, continue other work or answer the user meanwhile, and if nothing else is left, end your turn - the notice wakes you; list_agents lists this agent and stop_agent stops it";

export const SUBAGENT_RESULT_RULE =
  "; ending your turn now sends no report to your parent: your report is the last message of a turn that ends when no non-service job of yours is running and no subagent of yours owes you a report";

const SUBAGENT_INSTRUCTION =
  "While a non-service async job of yours is running, or a subagent of yours still owes you a report, ending your turn sends nothing to your parent. You were spawned as a subagent: your report is the last message of a turn that ends after all of them finish. A message that says you wait is a report too; a later turn of the same work that ends with a new message sends a further report. Your parent is not watching this session and reads nothing else. End your work with a message that stands on its own: what you did, what failed, and what you left undone. " +
  "If you must stop to wait for another agent or for the user, say so in that message; when the work completes later, tell your parent with message_agent. " +
  "Reporting does not end this session: it stays alive until your parent ends it with stop_agent, and the parent can continue it with message_agent. You have no post_message tool, also when your history shows calls of it.";

type ShutdownReason = "quit" | "reload" | "new" | "resume" | "fork";

type JobCall = {
  forward(bytes: Buffer): void;
  resolve(result: { exitCode: number | null }): void;
  reject(error: unknown): void;
  abort: { signal: AbortSignal; listener: () => void } | null;
};
type JobOutput = {
  type: "job";
  name: string;
  origin: { type: "async_bash"; stream: boolean; service: boolean } | { type: "bash"; move: "timeout" | "reload" };
  log: string;
  output: WriteStream;
  logClosed: Promise<void>;
  logged: number;
  stream: { held: number; lines: string[]; dropped: number; cut: boolean; split: SplitState; carry: Buffer; timer: NodeJS.Timeout | null; lastBatch: number };
};
export type Job = {
  env: NodeJS.ProcessEnv;
  topic?: TopicId;
  id: string;
  command: string;
  startedAt: string;
  where: { type: "local"; child: ChildProcess } | { type: "routed"; runtime: string; child: ChildProcess };
  tail: Buffer;
  producedBytes: number;
  mode: { type: "foreground"; call: JobCall | null } | JobOutput;
  state: { type: "running" } | { type: "ended"; end: JobEnd; announced: "pending" | "sending" | "announced"; at: number };
  deadline: NodeJS.Timeout | null;
  stopping: { end: JobEnd; timer: NodeJS.Timeout; discarded: boolean } | null;
  closed: Promise<void>;
};
export type BackgroundJob = Job & { mode: JobOutput };
export const isBackgroundJob = (job: Job): job is BackgroundJob => job.mode.type === "job";
const serviceJob = (job: BackgroundJob): boolean => job.mode.origin.type === "async_bash" && job.mode.origin.service;
const jobPlace = (job: BackgroundJob, local: JobPlace): JobPlace => job.where.type === "routed" ? { type: "runtime", name: job.where.runtime } : local;
const jobReference = (job: BackgroundJob, local: JobPlace): JobRef => ({ id: job.id, name: job.mode.name, service: serviceJob(job), log: job.mode.log, command: job.command, startedAt: Date.parse(job.startedAt), place: jobPlace(job, local) });
const streams = (job: BackgroundJob): boolean => job.mode.origin.type === "async_bash" && job.mode.origin.stream;
const TAIL_BYTES = 4000;
const HELD_BYTES = 64 * 1024;
type JobOperations = {
  exec(command: string, cwd: string, options: Parameters<BashOperations["exec"]>[2] & { onStart?(job: Job): void }): ReturnType<BashOperations["exec"]>;
};
class MovedToJob extends Error {
  readonly job: BackgroundJob;
  readonly reason: "timeout" | "reload";

  constructor(job: BackgroundJob, reason: MovedToJob["reason"]) {
    super("moved to job");
    this.job = job;
    this.reason = reason;
  }
}
export type JobRegistry = {
  env: NodeJS.ProcessEnv;
  maxLines: number;
  session: string;
  stopAll(): string[];
  jobs: Map<string, Job>;
  owner: { onStart(job: BackgroundJob): void; onOutput(job: BackgroundJob): void; onLines(job: BackgroundJob): void; onEnd(job: BackgroundJob): void } | null;
  exit: () => void;
};

function jobRunning(job: Job): boolean {
  return job.state.type !== "ended" && job.where.child.exitCode === null && job.where.child.signalCode === null;
}

function signalJob(job: Job, signal: NodeJS.Signals): boolean {
  const child = job.where.child;
  if (!jobRunning(job) || !child.pid) return false;
  try {
    if (job.where.type === "local") process.kill(-child.pid, signal);
    else child.kill(signal);
    return true;
  } catch (error) {
    if (isRecord(error) && (error.code === "ESRCH" || (job.where.type === "local" && error.code === "EPERM"))) return false;
    throw error;
  }
}


function execCode(end: JobEnd, where: Job["where"]["type"]): number | null {
  if (end.type === "exit") return end.code;
  if (end.type !== "signal") return null;
  const signal = Object.entries(where === "local" ? os.constants.signals : SIGNAL_NUMBERS).find(([name]) => (where === "local" ? name : `SIG${name}`) === end.signal)?.[1];
  return signal === undefined ? null : 128 + signal;
}

function validateJobTimeout(timeout: number | undefined): void {
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2147483647)) throw new Error("Invalid timeout: must be a finite positive number of seconds within the timer limit");
}

const jobKillMs = (env: NodeJS.ProcessEnv): number => envMs(env, "KO_JOB_KILL_MS", 5000);

function armJobDeadline(job: Job, seconds: number, at = performance.now() + seconds * 1000): void {
  if (job.deadline) clearTimeout(job.deadline);
  job.deadline = setTimeout(() => stopJob(job, { type: "timeout", seconds }), Math.max(0, Math.ceil(at - performance.now())));
  job.deadline.unref();
}

function detachJob(job: BackgroundJob): void {
  if (job.mode.stream.timer) clearTimeout(job.mode.stream.timer);
  job.mode.stream.timer = null;
}

function stopJob(job: Job, end: JobEnd = { type: "stopped" }): void {
  if (job.state.type === "ended" || job.stopping) return;
  if (job.deadline) clearTimeout(job.deadline);
  job.deadline = null;
  signalJob(job, "SIGTERM");
  const closeReaders = (): void => {
    if (!job.stopping) return;
    for (const reader of [job.where.child.stdout, job.where.child.stderr]) {
      if (reader && !reader.readableEnded && !reader.destroyed) {
        job.stopping.discarded = true;
        reader.destroy();
      }
    }
  };
  const timer = setTimeout(() => {
    if (job.state.type === "ended") return;
    if (jobRunning(job)) {
      job.where.child.once("exit", closeReaders);
      signalJob(job, "SIGKILL");
    } else closeReaders();
  }, jobKillMs(job.env));
  timer.unref();
  job.stopping = { end, timer, discarded: false };
}

async function waitJobs(jobs: Job[], env: NodeJS.ProcessEnv): Promise<boolean> {
  if (!jobs.length) return true;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, 2 * jobKillMs(env)); });
  try { await Promise.race([Promise.all(jobs.map(job => job.closed)), deadline]); }
  finally { clearTimeout(timer); }
  return jobs.every((job) => job.state.type === "ended");
}

function pruneJobs(registry: JobRegistry): void {
  const eligible = (job: Job) => job.state.type === "ended" && job.state.announced === "announced";
  let retained = [...registry.jobs.values()].filter(eligible).length;
  for (const job of registry.jobs.values()) {
    if (retained <= 20) break;
    if (eligible(job)) {
      registry.jobs.delete(job.id);
      retained--;
    }
  }
}

function createJobRegistry(env: NodeJS.ProcessEnv, session: string, maxLines: number): JobRegistry {
  const jobs = new Map<string, Job>();
  const registry: JobRegistry = {
    env, session, jobs, owner: null, maxLines,
    stopAll() {
      const live = [...jobs.values()].filter((job) => job.state.type !== "ended");
      for (const job of live) {
        if (isBackgroundJob(job)) detachJob(job);
        stopJob(job);
      }
      return live.filter(isBackgroundJob).map((job) => job.mode.name);
    },
    exit() {
      for (const job of jobs.values()) {
        if (job.where.type === "local") try { signalJob(job, "SIGKILL"); } catch {}
      }
    },
  };
  return registry;
}

export type JobSink = {
  jobNotice(text: string, details: NoticeDetails, outcome: (result: "accepted" | "refused") => void): void;
  jobStream(job: BackgroundJob, body: ReturnType<typeof streamBatch>): void;
  jobEnded(): void;
};

// The jobs of one agent live as long as the agent: a reload replaces the extension that delivers their notices, not them.
export function createJobs(sdk: Pick<PiSdk, 'DEFAULT_MAX_LINES' | 'truncateTail'>, options: { env: NodeJS.ProcessEnv; changed(): void; path: (job: BackgroundJob) => string; sink: () => JobSink | undefined; view: JobsView | undefined; place: JobPlace }) {
  const { env } = options;
  const registry = createJobRegistry(env, "", sdk.DEFAULT_MAX_LINES);
  let working = false;
  const recordOf = (record: string): BackgroundJob | undefined => {
    return [...registry.jobs.values()].find((job): job is BackgroundJob => isBackgroundJob(job) && job.state.type === "running" && options.path(job) === record);
  };
  const interval = (): number => envMs(env, "KO_STREAM_INTERVAL_MS", 5000);
  const untilDue = (stream: BackgroundJob["mode"]["stream"]): number => stream.lastBatch + interval() - performance.now();
  const background = (): BackgroundJob[] => [...registry.jobs.values()].filter(isBackgroundJob);
  const flush = (job: BackgroundJob): void => {
    const stream = job.mode.stream;
    const sink = options.sink();
    if (!sink || !stream.lines.length) return;
    const batch = streamBatch(sdk.truncateTail, stream.lines, job.mode.log, stream.dropped, stream.cut);
    stream.lastBatch = performance.now();
    sink.jobStream(job, batch);
    stream.lines = [];
    stream.dropped = 0;
    stream.cut = false;
    stream.held = Buffer.byteLength(stream.split.line) + stream.carry.length;
  };
  const schedule = (job: BackgroundJob): void => {
    const stream = job.mode.stream;
    if (working || !stream.lines.length || stream.timer || !options.sink()) return;
    stream.timer = setTimeout(() => {
      stream.timer = null;
      if (working) return;
      try { flush(job); } catch { schedule(job); }
    }, Math.max(0, untilDue(stream)));
    stream.timer.unref();
  };
  const announce = (): void => {
    const job = background().find(job => job.state.type === "ended" && job.state.announced !== "announced"), sink = options.sink();
    if (!job || !sink || job.state.type !== "ended" || job.state.announced !== "pending") return;
    detachJob(job);
    const state = job.state;
    state.announced = "sending";
    const outcome = (result: "accepted" | "refused"): void => {
      state.announced = result === "accepted" ? "announced" : "pending";
      if (result === "refused") return;
      pruneJobs(registry);
      announce();
    };
    try {
      if (state.end.type === "stopped") { sink.jobEnded(); outcome("accepted"); }
      else {
        if (streams(job)) flush(job);
        const tail = jobTail(job);
        sink.jobNotice(`job ${quote(job.mode.name)} (${job.id}) ${jobEndText(state.end)}\n--- last ${TAIL_BYTES} bytes of its output ---\n${tail}\nlog: ${job.mode.log}`, { kind: "job", job: { ...jobReference(job, options.place), end: state.end }, tail, ...(job.topic ? { topic: job.topic } : {}) }, outcome);
      }
    } catch { outcome("refused"); }
  };
  const changed = (job: BackgroundJob): void => { options.view?.changed(job); options.changed(); };
  const ended = (job: BackgroundJob): void => {
    changed(job);
    detachJob(job);
    announce();
  };
  registry.owner = { onStart: changed, onOutput: job => options.view?.output(job), onLines(job) { if (streams(job)) schedule(job); }, onEnd: ended };
  return {
    registry, changed,
    selectable: options.view !== undefined,
    set working(value: boolean) { working = value; },
    finishWorking(): void {
      working = false;
      for (const job of background()) if (streams(job)) schedule(job);
    },
    flushStreams(): void {
      for (const job of background()) {
        if (!streams(job)) continue;
        detachJob(job);
        if (untilDue(job.mode.stream) <= 0) flush(job);
      }
    },
    detach(): void { for (const job of background()) detachJob(job); },
    owns: (record: string): boolean => recordOf(record) !== undefined,
    job(key: string): BackgroundJob | undefined {
      const job = registry.jobs.get(key) ?? [...registry.jobs.values()].find(job => isBackgroundJob(job) && options.path(job) === key);
      return job && isBackgroundJob(job) ? job : undefined;
    },
    reference: (job: BackgroundJob): JobRef => jobReference(job, options.place),
    snapshot(job: BackgroundJob): JobSnapshot {
      const { id, name, ...facts } = jobReference(job, options.place);
      return { ...facts, name: cleanLine(name, MAX_JOB_TITLE_BYTES) };
    },
    stop(job: BackgroundJob): void { stopJob(job); },
    close(record: string): boolean {
      const job = recordOf(record);
      if (!job) return false;
      stopJob(job);
      return true;
    },
    // What ended or streamed while no extension was bound is delivered once by the one that binds next.
    drain(): void {
      announce();
      for (const job of background()) {
        if (job.state.type !== "ended" && streams(job)) schedule(job);
      }
    },
  };
}

export type Jobs = ReturnType<typeof createJobs>;

function writeJobOutput(job: BackgroundJob, bytes: Buffer): void {
  const output = job.mode.output;
  job.mode.logged += bytes.length;
  if (output.destroyed || output.write(bytes)) return;
  const child = job.where.child;
  child.stdout?.pause();
  child.stderr?.pause();
  const resume = (): void => {
    output.removeListener("drain", resume);
    output.removeListener("error", resume);
    child.stdout?.resume();
    child.stderr?.resume();
  };
  output.once("drain", resume);
  output.once("error", resume);
}

function trimStream(registry: JobRegistry, job: BackgroundJob): void {
  const stream = job.mode.stream;
  let removed = 0;
  while (stream.lines.length - removed > registry.maxLines || (stream.held > HELD_BYTES && stream.lines.length > removed)) {
    if (stream.lines.length - removed === 1 && !stream.split.line) {
      const old = stream.lines[removed] ?? "";
      stream.lines[removed] = utf8Suffix(old, HELD_BYTES - stream.carry.length - 1);
      stream.held -= Buffer.byteLength(old) - Buffer.byteLength(stream.lines[removed] ?? "");
      stream.cut = true;
      break;
    }
    stream.held -= Buffer.byteLength(stream.lines[removed] ?? "") + 1;
    removed++;
  }
  if (removed) {
    stream.lines = stream.lines.slice(removed);
    stream.dropped += removed;
  }
  if (stream.held > HELD_BYTES) {
    const before = Buffer.byteLength(stream.split.line);
    stream.split.line = utf8Suffix(stream.split.line, HELD_BYTES - stream.carry.length);
    stream.held -= before - Buffer.byteLength(stream.split.line);
    stream.cut = true;
  }
}

function jobData(registry: JobRegistry, job: Job, bytes: Buffer): void {
  job.tail = Buffer.concat([job.tail.subarray(Math.max(0, job.tail.length + bytes.length - HELD_BYTES)), bytes.subarray(-HELD_BYTES)]);
  job.producedBytes += bytes.length;
  if (!isBackgroundJob(job)) {
    if (job.mode.type === "foreground") job.mode.call?.forward(bytes);
    return;
  }
  writeJobOutput(job, bytes);
  registry.owner?.onOutput(job);
  if (!streams(job) || job.stopping?.end.type === "stopped") return;
  const stream = job.mode.stream;
  const before = Buffer.byteLength(stream.split.line) + stream.carry.length;
  const decoded = utf8Complete(stream.carry, bytes);
  const lines = splitLines(stream.split, decoded.text);
  stream.lines.push(...lines);
  stream.held += lines.reduce((bytes, line) => bytes + Buffer.byteLength(line) + 1, 0) + Buffer.byteLength(stream.split.line) + decoded.carry.length - before;
  stream.carry = decoded.carry;
  trimStream(registry, job);
  registry.owner?.onLines(job);
}

function jobTail(job: Job): string {
  return utf8Suffix(splitLines(newSplit(), job.tail.subarray(-4 * TAIL_BYTES).toString("utf8") + "\n").join("\n"), TAIL_BYTES);
}

function detachCall(job: Job): JobCall | null {
  if (job.mode.type !== "foreground") return null;
  const call = job.mode.call;
  job.mode.call = null;
  if (call?.abort) call.abort.signal.removeEventListener("abort", call.abort.listener);
  return call;
}

async function finishJob(registry: JobRegistry, job: Job, result: ExecResult): Promise<void> {
  if (job.deadline) clearTimeout(job.deadline);
  if (isBackgroundJob(job)) {
    if (streams(job)) {
      if (job.mode.stream.split.line) {
        job.mode.stream.lines.push(job.mode.stream.split.line);
        job.mode.stream.held++;
      }
      job.mode.stream.split.line = "";
      trimStream(registry, job);
    }
    job.mode.output.end();
    await job.mode.logClosed;
  }
  if (job.stopping) clearTimeout(job.stopping.timer);
  job.state = { type: "ended", end: job.stopping?.end ?? result.end, announced: "pending", at: Date.now() };
  if (isBackgroundJob(job)) {
    registry.jobs.delete(job.id);
    registry.jobs.set(job.id, job);
    try { registry.owner?.onEnd(job); } catch {}
    pruneJobs(registry);
  } else {
    const call = detachCall(job);
    registry.jobs.delete(job.id);
    if (call?.abort?.signal.aborted) call.reject(new Error("aborted"));
    else if (job.state.end.type === "failed") call?.reject(new Error(job.state.end.message));
    else if (job.state.end.type === "timeout") call?.reject(new Error(`timeout:${job.state.end.seconds}`));
    else call?.resolve({ exitCode: execCode(result.end, job.where.type) });
  }
}

function failJob(registry: JobRegistry, job: Job, error: unknown): Promise<void> {
  return finishJob(registry, job, { end: { type: "failed", message: errorText(error) } });
}

function observeJob(registry: JobRegistry, where: Job["where"], command: string, options: Parameters<JobOperations["exec"]>[2], completion: Promise<ExecResult>) {
  let id: string;
  do { id = "j" + randomBytes(6).readUIntBE(0, 6).toString(36).padStart(7, "0").slice(-7); } while (registry.jobs.has(id));
  const job: Job = {
    env: registry.env,
    id, command, startedAt: new Date().toISOString(), where, tail: Buffer.alloc(0), producedBytes: 0,
    mode: { type: "foreground", call: null }, state: { type: "running" }, deadline: null, stopping: null, closed: Promise.resolve(),
  };
  registry.jobs.set(id, job);
  const result = new Promise<{ exitCode: number | null }>((resolve, reject) => {
    const listener = stopJob.bind(null, job, { type: "stopped" });
    job.mode = { type: "foreground", call: { forward: options.onData, resolve, reject, abort: options.signal ? { signal: options.signal, listener } : null } };
    options.signal?.addEventListener("abort", listener, { once: true });
    if (options.signal?.aborted) listener();
  });
  job.closed = completion.then(finishJob.bind(null, registry, job), failJob.bind(null, registry, job));
  if (options.timeout !== undefined) armJobDeadline(job, options.timeout);
  try { options.onStart?.(job); }
  catch (error) { detachCall(job)?.reject(error); stopJob(job); }
  return { job, result };
}

function promoteJob(registry: JobRegistry, job: Job, origin: JobOutput["origin"], name = job.id): BackgroundJob {
  if (isBackgroundJob(job)) return job;
  const dir = join(os.tmpdir(), "koa");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log = join(dir, `${registry.session}-${job.id}.log`);
  const output = createWriteStream(log, { fd: openSync(log, "wx", 0o600) });
  const logClosed = new Promise<void>((done) => { output.once("finish", done); output.once("error", () => done()); });
  output.on("error", (error) => stopJob(job, { type: "failed", message: error.message }));
  const call = detachCall(job);
  const mode: JobOutput = {
    type: "job", name, origin, log, output, logClosed, logged: 0,
    stream: { held: 0, lines: [], dropped: 0, cut: false, split: newSplit(), carry: Buffer.alloc(0), timer: null, lastBatch: performance.now() },
  };
  const moved = Object.assign(job, { mode });
  if (job.producedBytes > job.tail.length) writeJobOutput(moved, Buffer.from(`--- earlier output is cut; this log starts with the last ${HELD_BYTES / 1024} KiB before the move ---\n`));
  writeJobOutput(moved, job.tail);
  call?.resolve({ exitCode: null });
  registry.owner?.onStart(moved);
  return moved;
}

function getShellEnv(agentDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const bin = join(agentDir, "bin");
  const key = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const path = env[key] ?? "";
  return { ...env, [key]: path.split(delimiter).filter(Boolean).includes(bin) ? path : [bin, path].filter(Boolean).join(delimiter) };
}

function localCompletion(child: ChildProcess): Promise<ExecResult> {
  return new Promise((resolve) => {
    let failure: string | undefined;
    child.on("error", (error) => { failure = error.message; });
    child.on("close", (code, signal) => resolve({ end: failure ? { type: "failed", message: failure } : signal ? { type: "signal", signal } : { type: "exit", code: code ?? 1 } }));
  });
}

function localJob(sdk: Pick<PiSdk, 'getAgentDir' | 'SHELL_COMMAND_ENV_VAR'>, registry: JobRegistry, shell: ReturnType<PiSdk['getShellConfig']>, command: string, cwd: string, options: Parameters<JobOperations["exec"]>[2]): ReturnType<BashOperations["exec"]> {
  if (options.signal?.aborted) return Promise.reject(new Error("aborted"));
  const stdin = shell.commandTransport === "stdin";
  const env = options.env ?? getShellEnv(sdk.getAgentDir(), registry.env);
  const child = spawn(shell.shell, stdin || shell.commandTransport === "env" ? shell.args : [...shell.args, command], { cwd, env: shell.commandTransport === "env" ? { ...env, [sdk.SHELL_COMMAND_ENV_VAR]: command } : env, detached: true, stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"] });
  if (stdin) { child.stdin?.on("error", () => {}); child.stdin?.end(command); }
  const observed = observeJob(registry, { type: "local", child }, command, options, localCompletion(child));
  const data = jobData.bind(null, registry, observed.job);
  child.stdout?.on("data", data);
  child.stderr?.on("data", data);
  return observed.result;
}

async function routedJob(registry: JobRegistry, r: Routed, command: string, cwd: string, options: Parameters<JobOperations["exec"]>[2]): ReturnType<BashOperations["exec"]> {
  const shell = (await abortable(r.facts(), options.signal)).programs.get("bash") ?? "sh";
  if (options.signal?.aborted) throw new Error("aborted");
  const runtime = r.name;
  let start: Parameters<JobOperations["exec"]>[2] | null = options;
  let observed: ReturnType<typeof observeJob> | undefined;
  void runtimeExec(r.ko, runtime, {
    env: registry.env,
    argv: [shell, "-lc", command], cwd: toRuntime(r, cwd),
    onSpawn(child, completion) {
      if (start) observed = observeJob(registry, { type: "routed", runtime, child }, command, start, completion);
      start = null;
    },
    onStdout: (data) => { if (observed) jobData(registry, observed.job, data); },
    onStderr: (data) => { if (observed) jobData(registry, observed.job, data); },
  });
  if (!observed) throw new Error("the runtime exec did not start");
  return observed.result;
}


const KO_SKILL_RULE = "The user runs the ko terminal multiplexer, and this pi runs in one of its panes. When the user talks about windows, tabs, panes, sessions, splits, floats or the sidebar, read the ko skill first.";

function normalizeAddress(to: string): { wanted: string; mention: boolean } {
  const raw = to.replace(/^@/, "");
  const id = raw.match(/^(?:.* )?\(session ([^\s()]+)\)$/)?.[1];
  return { wanted: id ?? raw, mention: id !== undefined };
}



function isPlacement(value: unknown): value is Api["Placement"] {
  return isRecord(value) && isString(value.pane) && isString(value.session) && isString(value.window);
}

// The complete UTF-8 of the carry and the bytes, and the incomplete tail that waits for the next bytes.
function utf8Complete(carry: Buffer, bytes: Buffer): { text: string; carry: Buffer } {
  const all = Buffer.concat([carry, bytes]);
  let end = all.length;
  for (let i = all.length - 1; i >= Math.max(0, all.length - 3); i--) {
    const byte = all[i] ?? 0;
    if ((byte & 0xc0) === 0x80) continue;
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    if (all.length - i < need) end = i;
    break;
  }
  return { text: all.subarray(0, end).toString("utf8"), carry: Buffer.from(all.subarray(end)) };
}

type Addressable = { id: string; where: Where; name: string; named: boolean; state: "running" | "ended" };

const paneOf = (row: { where: Where }): string => (row.where.type === "pane" ? row.where.pane : "");

function isPosted(value: unknown): value is Api["Posted"] {
  return isRecord(value) && typeof value.seq === "number" && (value.state === "queued" || value.state === "delivered" || value.state === "acked");
}

function matchesId(row: { id: string; where: Where }, wanted: string, prefix = false): boolean {
  return prefix ? wanted.length >= MIN_ID_PREFIX && row.id.startsWith(wanted) : row.id === wanted || (paneOf(row) !== "" && paneOf(row) === wanted);
}

// Go-style %q: escapes quotes, backslashes and control characters but keeps
// non-ASCII agent names readable.
function quote(s: string): string {
  let out = '"';
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += "\\x" + code.toString(16).padStart(2, "0");
    else out += ch;
  }
  return out + '"';
}

// Output text for the model: escape sequences gone; a carriage return that is
// not followed by a line feed starts the line over.
type SplitState = {
  mode: "text" | "esc" | "intermediate" | "csi" | "string" | "string-esc";
  line: string;
  cr: boolean;
};

export const newSplit = (): SplitState => ({ mode: "text", line: "", cr: false });

export function splitLines(state: SplitState, text: string): string[] {
  const lines: string[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    switch (state.mode) {
      case "esc":
        if (ch === "[") state.mode = "csi";
        else if (ch === "]" || ch === "P" || ch === "X" || ch === "^" || ch === "_") state.mode = "string";
        else if (code >= 0x20 && code <= 0x2f) state.mode = "intermediate";
        else state.mode = "text";
        continue;
      case "intermediate":
        if (code < 0x20 || code > 0x2f) state.mode = "text";
        continue;
      case "csi":
        if (code >= 0x40 && code <= 0x7e) state.mode = "text";
        continue;
      case "string":
        if (ch === "\x07" || ch === "\x9c") state.mode = "text";
        else if (ch === "\x1b") state.mode = "string-esc";
        continue;
      case "string-esc":
        state.mode = ch === "\\" ? "text" : "string";
        continue;
      case "text":
        break;
    }
    if (ch === "\x1b") {
      state.mode = "esc";
      continue;
    }
    if (ch === "\x9b") {
      state.mode = "csi";
      continue;
    }
    if (state.cr) {
      state.cr = false;
      if (ch !== "\n") state.line = "";
    }
    if (ch === "\r") state.cr = true;
    else if (ch === "\n") {
      lines.push(state.line);
      state.line = "";
    } else if (ch === "\t" || code >= 0x20) state.line += ch;
  }
  return lines;
}

export function streamBatch(truncateTail: PiSdk['truncateTail'], lines: string[], log: string, alreadyDropped = 0, cut = false) {
  const tail = truncateTail(lines.join("\n"));
  const omitted = tail.totalLines - tail.outputLines + alreadyDropped;
  const notes: string[] = [];
  if (omitted > 0) notes.push(`... ${omitted} lines omitted (log: ${log})`);
  if (cut || tail.lastLinePartial) notes.push(`... long lines were truncated (log: ${log})`);
  return { content: [...notes, tail.content].join("\n"), batch: tail.content, omitted, cut: cut || tail.lastLinePartial };
}

function checkName(name: string): string | null {
  if (name === "" || name === "." || name === ".." || name.includes("/") || /\p{Cc}/u.test(name)) {
    return `refusing agent name ${quote(name)}: it must be one path-safe name without control characters, not an empty, dot or slashed path`;
  }
  if (Buffer.byteLength(name, "utf8") > MAX_NAME_BYTES) return `refusing agent name ${quote(name.slice(0, 20))}…: it is over ${MAX_NAME_BYTES} bytes`;
  return null;
}

type ModelRow = { provider: string; model: string };

function validateModelRows(argument: string, rows: ModelRow[]): string | null {
  const configured = (id: string): boolean => rows.some((r) => `${r.provider}/${r.model}` === id);
  if (configured(argument)) return null;
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  let model = argument;
  const at = argument.lastIndexOf(":");
  if (at >= 0) {
    const level = argument.slice(at + 1);
    if (!levels.includes(level)) return `unknown thinking level ${quote(level)}; valid levels: ${levels.join(", ")}`;
    model = argument.slice(0, at);
  }
  if (configured(model)) return null;
  const providers: string[] = [];
  for (const row of rows) if (!providers.includes(row.provider)) providers.push(row.provider);
  const configuredList = providers
    .map((p) => `${p}/{${rows.filter((r) => r.provider === p).map((r) => r.model).join(",")}}`)
    .join(", ");
  return `model ${quote(argument)} is not a model of a configured provider; configured: ${configuredList}`;
}

async function gitCommonDir(cwd: string, treeEnv: NodeJS.ProcessEnv): Promise<string | undefined> {
  const env = { ...treeEnv };
  delete env.GIT_DIR;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_WORK_TREE;
  const result = await runCommand("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeoutMs: 1000, env, cwd });
  if (!result.ok) return undefined;
  try { return realpathSync(result.out.trim()); } catch { return undefined; }
}

function realpathOf(path: string): string | undefined {
  try { return realpathSync(path); } catch { return undefined; }
}

// ---- the routed mode: pi on the host, its built-in tools in a runtime ----

const GREP_MAX_LINE_LENGTH = 500;

const GREP_DEFAULT_LIMIT = 100;

const CONTEXT_FILE_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

// The Linux numbers: an exec session reports a signal by name.
const SIGNAL_NUMBERS: Record<Exclude<Api["ExitSignal"], "OTHER">, number> = { HUP: 1, INT: 2, QUIT: 3, ILL: 4, TRAP: 5, ABRT: 6, BUS: 7, FPE: 8, KILL: 9, USR1: 10, SEGV: 11, USR2: 12, PIPE: 13, ALRM: 14, TERM: 15 };

type PathMap = Api["PathMap"];

type Routed = {
  env: NodeJS.ProcessEnv;
  name: string;
  ko: string;
  hostCwd: string;
  paths: PathMap[];
  cwd: string;
  contextFiles: Array<{ path: string; content: string }>;
  facts: () => Promise<Facts>;
  ready: (signal?: AbortSignal) => Promise<void>;
};

type Facts = { programs: Map<string, string>; home: string };

type Run = { out: Buffer; err: Buffer; exitCode: number | null };

// Resolves or rejects as the signal aborts, without ending the work it waits for.
function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const onAbort = (): void => reject(new Error("aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal?.removeEventListener("abort", onAbort));
  });
}

async function execRun(r: Pick<Routed, "ko" | "name" | "env">, opts: Omit<ExecOptions, "env">): Promise<Run> {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const { end } = await runtimeExec(r.ko, r.name, {
    env: r.env,
    ...opts,
    onStdout: (data) => {
      out.push(data);
      opts.onStdout?.(data);
    },
    onStderr: (data) => {
      err.push(data);
      opts.onStderr?.(data);
    },
  });
  return { out: Buffer.concat(out), err: Buffer.concat(err), exitCode: execCode(end, "routed") };
}

const commandFailure = (run: Pick<Run, "err" | "exitCode">, program: string): Error => new Error(run.err.toString("utf8").trim() || `${program} exited with ${run.exitCode}`);

async function execChecked(r: Pick<Routed, "ko" | "name" | "env">, opts: Omit<ExecOptions, "env">): Promise<Run> {
  const run = await execRun(r, opts);
  if (run.exitCode !== 0) throw commandFailure(run, opts.argv[0] ?? "command");
  return run;
}

// The runtime directory of the longest host prefix of `paths` that holds `path`, whole components only.
export function mapHostPath(paths: PathMap[], path: string): string | undefined {
  let best: { base: string; runtime: string } | undefined;
  for (const entry of paths) {
    const base = entry.host.replace(/\/+$/, "");
    if ((path === base || path.startsWith(base + "/")) && (!best || base.length > best.base.length)) best = { base, runtime: entry.runtime };
  }
  return best && posix.join(best.runtime, path.slice(best.base.length));
}

const toRuntime = (r: Pick<Routed, "paths">, path: string): string => mapHostPath(r.paths, path) ?? path;

// Prints the directory, then the nearest-first context file of each directory up to the root, as
// path NUL content NUL records.
const CONTEXT_SCRIPT = `d=\${1:-$(pwd)}
printf '%s\\0' "$d"
while :; do
  for f in ${CONTEXT_FILE_NAMES.join(" ")}; do
    if [ -f "$d/$f" ] && [ -r "$d/$f" ]; then printf '%s\\0' "$d/$f"; cat "$d/$f"; printf '\\0'; break; fi
  done
  [ "$d" = / ] || [ "$d" = . ] && break
  d=$(dirname -- "$d")
done`;

async function readRuntimeContext(ko: string, name: string, env: NodeJS.ProcessEnv, cwd: string | undefined): Promise<{ cwd: string; contextFiles: Routed["contextFiles"] }> {
  const run = await execChecked({ ko, name, env }, { argv: ["sh", "-c", CONTEXT_SCRIPT, "sh", ...(cwd === undefined ? [] : [cwd])], ...(cwd === undefined ? {} : { cwd }) });
  const [dir = "", ...records] = run.out.toString("utf8").split("\0");
  const contextFiles: Routed["contextFiles"] = [];
  for (let at = 0; at + 1 < records.length; at += 2) contextFiles.unshift({ path: records[at] ?? "", content: (records[at + 1] ?? "").replace(/^\uFEFF/, "") });
  return { cwd: dir, contextFiles };
}

async function probeFacts(ko: string, name: string, env: NodeJS.ProcessEnv): Promise<Facts> {
  const run = await execRun({ ko, name, env }, { argv: ["sh", "-c", 'printf "%s\\n" "$HOME"; for p in bash fd rg; do command -v "$p" 2>/dev/null; done'] }).catch(() => undefined);
  const [home = "", ...found] = (run?.out.toString("utf8") ?? "").split("\n");
  return { home, programs: new Map(found.filter((line) => line.startsWith("/")).map((path) => [posix.basename(path), path])) };
}

async function homed<T extends string | undefined>(r: Routed, path: T, signal: AbortSignal | undefined): Promise<T | string> {
  if (path === undefined || (path !== "~" && !path.startsWith("~/"))) return path;
  const { home } = await abortable(r.facts(), signal);
  return home ? home + path.slice(1) : path;
}

const ROUTED_TOOLS = ["bash", "read", "write", "edit", "ls", "find", "grep", "async_bash"];

const readOperations = (r: Routed): ReadOperations => ({
  readFile: async (path) => (await execChecked(r, { argv: ["cat", toRuntime(r, path)] })).out,
  access: async () => {},
  detectImageMimeType: async (path) => IMAGE_TYPES[extname(path).toLowerCase()] ?? null,
});

const writeOperations = (r: Routed): WriteOperations => ({
  mkdir: async () => {},
  writeFile: async (path, content) => {
    await execChecked(r, { argv: ["sh", "-c", 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', "sh", toRuntime(r, path)], input: Buffer.from(content, "utf8") });
  },
});

// One `ls -1Ap` answers exists, stat and readdir of a directory and the stat of each of its entries.
const lsOperations = (r: Routed): LsOperations => {
  const script = 'if [ ! -e "$1" ]; then exit 2; elif [ ! -d "$1" ]; then exit 3; fi; exec ls -1Ap -- "$1"';
  const entries = new Map<string, boolean>();
  const listed = new Map<string, Promise<Run>>();
  const list = (path: string): Promise<Run> => {
    let run = listed.get(path);
    if (!run) {
      run = execRun(r, { argv: ["sh", "-c", script, "sh", toRuntime(r, path)] }).then((found) => {
        for (const line of found.exitCode === 0 ? found.out.toString("utf8").split("\n").filter(Boolean) : []) {
          entries.set(posix.join(path, line.replace(/\/$/, "")), line.endsWith("/"));
        }
        return found;
      });
      listed.set(path, run);
    }
    return run;
  };
  return {
    exists: async (path) => (await list(path)).exitCode !== 2,
    stat: async (path) => {
      const known = entries.get(path);
      if (known !== undefined) return { isDirectory: () => known };
      const { exitCode } = await list(path);
      if (exitCode === 0 || exitCode === 3) return { isDirectory: () => exitCode === 0 };
      throw new Error(`Path not found: ${path}`);
    },
    readdir: async (path) => {
      const run = await list(path);
      if (run.exitCode !== 0) throw commandFailure(run, "ls");
      return run.out.toString("utf8").split("\n").filter(Boolean).map((line) => line.replace(/\/$/, ""));
    },
  };
};

const findOperations = (r: Routed): FindOperations => ({
  exists: async (path) => (await execRun(r, { argv: ["test", "-e", toRuntime(r, path)] })).exitCode === 0,
  glob: async (pattern, cwd, { limit }) => {
    const root = toRuntime(r, cwd);
    const fd = (await r.facts()).programs.get("fd");
    const argv = fd
      ? [fd, "--glob", "--color=never", "--hidden", "--no-require-git", "--exclude", ".git", "--exclude", "node_modules", "--max-results", String(limit), ...(pattern.includes("/") ? ["--full-path"] : []), "--", pattern.includes("/") && !pattern.startsWith("/") && !pattern.startsWith("**/") ? `**/${pattern}` : pattern, root]
      : ["find", root, "(", "-name", ".git", "-o", "-name", "node_modules", ")", "-prune", "-o", ...(pattern.includes("/") ? ["-path", pattern.startsWith("/") ? pattern : `*/${pattern.replace(/^\*\*\//, "")}`] : ["-name", pattern]), "-print"];
    const found: string[] = [];
    const stderr: Buffer[] = [];
    const stop = new AbortController();
    const onLine = lineReader({ partial: Buffer.alloc(0) }, (line) => {
      if (found.length < limit) found.push(line);
      if (found.length >= limit) stop.abort();
    });
    const ended = await runtimeExec(r.ko, r.name, { env: r.env, argv, signal: stop.signal, onStdout: onLine, onStderr: (data) => stderr.push(data) }).catch((error: unknown) => {
      if (stop.signal.aborted) return undefined;
      throw error;
    });
    const exitCode = ended ? execCode(ended.end, "routed") : null;
    if (ended && exitCode !== 0 && found.length === 0 && stderr.length > 0) throw commandFailure({ err: Buffer.concat(stderr), exitCode }, argv[0] ?? "find");
    return found.filter((path) => path !== root).map((path) => (path.startsWith(root) ? cwd + path.slice(root.length) : path));
  },
});

type GrepHit = { file: string; line: number; text: string; match: boolean };

function ripgrepHit(line: string): GrepHit | undefined {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(event) || (event.type !== "match" && event.type !== "context") || !isRecord(event.data)) return undefined;
  const field = (value: unknown): string | undefined => (isRecord(value) ? (typeof value.text === "string" ? value.text : typeof value.bytes === "string" ? Buffer.from(value.bytes, "base64").toString("utf8") : undefined) : undefined);
  const file = field(event.data.path);
  const text = field(event.data.lines);
  if (file === undefined || text === undefined || typeof event.data.line_number !== "number") return undefined;
  return { file, line: event.data.line_number, text: text.replace(/\r?\n$/, ""), match: event.type === "match" };
}

function grepHit(line: string): GrepHit | undefined {
  const at = line.indexOf("\0");
  const found = at < 0 ? null : /^(\d+)([:-])(.*)$/s.exec(line.slice(at + 1));
  return found ? { file: line.slice(0, at), line: Number(found[1]), text: found[3] ?? "", match: found[2] === ":" } : undefined;
}

async function routedGrep(sdk: Pick<PiSdk, 'truncateHead' | 'truncateLine' | 'formatSize' | 'DEFAULT_MAX_BYTES'>, r: Routed, params: GrepToolInput, signal: AbortSignal | undefined): Promise<{ content: Array<{ type: "text"; text: string }>; details: GrepToolDetails | undefined }> {
  const given = (params.path ?? ".").replace(/^@/, "");
  const root = given.startsWith("/") ? toRuntime(r, given) : posix.resolve(r.cwd, given);
  const limit = Math.max(1, params.limit ?? GREP_DEFAULT_LIMIT);
  const context = params.context && params.context > 0 ? params.context : 0;
  const rg = (await abortable(r.facts(), signal)).programs.get("rg");
  const argv = rg
    ? [rg, "--no-config", "--json", "--hidden", "--color=never", ...(params.ignoreCase ? ["--ignore-case"] : []), ...(params.literal ? ["--fixed-strings"] : []), ...(params.glob ? ["--glob", params.glob] : []), ...(context ? ["--context", String(context)] : []), "--", params.pattern, root]
    : ["grep", "-rnHI", "--null", "--color=never", "--exclude-dir=.git", "--exclude-dir=node_modules", ...(params.ignoreCase ? ["-i"] : []), ...(params.literal ? ["-F"] : ["-E"]), ...(params.glob ? [`--include=${params.glob.replace(/^\*\*\//, "")}`] : []), ...(context ? ["-C", String(context)] : []), "-e", params.pattern, "--", root];
  const stop = new AbortController();
  const onAbort = (): void => stop.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const hits: GrepHit[] = [];
  const stderr: Buffer[] = [];
  const state = { matches: 0, limitReached: false, linesTruncated: false };
  const onLine = lineReader({ partial: Buffer.alloc(0) }, (line) => {
    const hit = state.limitReached ? undefined : rg ? ripgrepHit(line) : grepHit(line);
    if (!hit) return;
    const { text, wasTruncated } = sdk.truncateLine(hit.text.replace(/\r/g, ""), GREP_MAX_LINE_LENGTH);
    if (wasTruncated) state.linesTruncated = true;
    hits.push({ ...hit, text });
    if (hit.match && ++state.matches >= limit) {
      state.limitReached = true;
      stop.abort();
    }
  });
  let exitCode: number | null = 0;
  try {
    exitCode = execCode((await runtimeExec(r.ko, r.name, { env: r.env, argv, signal: stop.signal, onStdout: onLine, onStderr: (data) => stderr.push(data) })).end, "routed");
  } catch (error) {
    if (signal?.aborted || !state.limitReached) throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  if (exitCode !== 0 && exitCode !== 1 && hits.length === 0) throw commandFailure({ err: Buffer.concat(stderr), exitCode }, argv[0] ?? "grep");
  if (state.matches === 0) return { content: [{ type: "text", text: "No matches found" }], details: undefined };
  const prefix = root.endsWith("/") ? root : `${root}/`;
  const output = hits.map((hit) => {
    const name = hit.file.startsWith(prefix) ? hit.file.slice(prefix.length) : posix.basename(hit.file);
    const separator = hit.match ? ":" : "-";
    return `${name}${separator}${hit.line}${separator} ${hit.text}`;
  });
  const truncation = sdk.truncateHead(output.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
  const details: GrepToolDetails = {};
  const notices: string[] = [];
  if (state.limitReached) {
    notices.push(`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`);
    details.matchLimitReached = limit;
  }
  if (truncation.truncated) {
    notices.push(`${sdk.formatSize(sdk.DEFAULT_MAX_BYTES)} limit reached`);
    details.truncation = truncation;
  }
  if (state.linesTruncated) {
    notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
    details.linesTruncated = true;
  }
  return { content: [{ type: "text", text: truncation.content + (notices.length ? `\n\n[${notices.join(". ")}]` : "") }], details: Object.keys(details).length ? details : undefined };
}

export const agentExtension = (host: AgentHost, sdk: PiSdk) => (pi: ExtensionAPI): void => {
  const { env } = host.facts;
  const {
    SessionManager, parseSessionEntries, getAgentDir, getShellConfig,
    createBashToolDefinition, createEditTool, createEditToolDefinition, createFindTool, createFindToolDefinition,
    createGrepToolDefinition, createLsTool, createLsToolDefinition, createReadTool, createReadToolDefinition,
    createWriteTool, createWriteToolDefinition,
  } = sdk;
  pi.registerFlag("runtime", { description: "Run the built-in tools and ! commands in a configured runtime or an ad-hoc runtime of this session by name", type: "string" });
  pi.on("project_trust", async (event) => {
    const trusted = host.trusted;
    const want = trusted ? realpathOf(trusted) : undefined;
    if (want !== undefined && realpathOf(event.cwd) === want) return { trusted: "yes" };
    return { trusted: "undecided" };
  });
  let ko: string | null = null;
  let session: ExtensionContext | null = null;
  let ownSessionId: string | null = null;
  let pane: string | null = null;
  let active = false;
  let routed: Routed | { refusal: string } | null = null;
  const liveRunRule = (rule: string): string => rule + (host.self.parent ? SUBAGENT_RESULT_RULE : "");

  const written = new Map<string, string>();


  const insideKo = (): boolean => host.facts.insideKo;
  const offersSkill = (): boolean => insideKo() && !routed;

  const varsPath = (): string => `/panes/${pane}/vars`;

  const varPath = (key: string): string => `${varsPath()}/${key}`;

  const wantedVars = new Map<string, unknown>();
  let varRetry: NodeJS.Timeout | undefined;
  let varsStopped = false;
  let varFlush: Promise<void> | undefined;
  const drainVars = async (): Promise<void> => {
    for (;;) {
      const next = [...wantedVars].find(([key, value]) => written.get(key) !== JSON.stringify(value));
      if (!next || varsStopped || host.self.stopping) return;
      const [key, value] = next;
      const reply = await apiCall(host.facts, "PUT", varPath(key), value, 2000);
      if ("error" in reply || reply.status >= 500) {
        if (!varRetry && !varsStopped && !host.self.stopping) {
          varRetry = setTimeout(() => { varRetry = undefined; void flushVars(); }, 1000);
          varRetry.unref();
        }
        return;
      }
      if (reply.status !== 200) return;
      written.set(key, JSON.stringify(value));
    }
  };
  const flushVars = (): Promise<void> => (varFlush ??= drainVars().finally(() => { varFlush = undefined; }));
  const stopVars = async (): Promise<void> => {
    varsStopped = true;
    clearTimeout(varRetry);
    varRetry = undefined;
    wantedVars.clear();
    await varFlush;
  };

  const writeVars = async (entries: Array<[string, unknown]>): Promise<void> => {
    if (!pane || host.self.parent || varsStopped || host.self.stopping) return;
    for (const [key, value] of entries) wantedVars.set(key, value);
    await flushVars();
  };

  const varKeys = (): string[] => (routed && !("refusal" in routed) ? [...VAR_KEYS, VAR_RUNTIME, VAR_KO_RUNTIME] : VAR_KEYS);

  // The server deletes the names only while koa.session still holds this
  // session's id (412 otherwise), so a new owner of the pane keeps its variables.
  const unsetVarsBody = (): Api["DeleteVars"] => ({ names: varKeys(), if: { name: VAR_SESSION, value: ownSessionId } });

  const unsetVars = async (): Promise<void> => {
    if (!pane || !ownSessionId) return;
    for (const key of varKeys()) written.delete(key);
    await apiCall(host.facts, "DELETE", varsPath(), unsetVarsBody(), 2000);
  };

  // An uncaught crash exits without session_shutdown, so this runs at exit and
  // leaves a killed process (SIGKILL, SIGTERM) with the variables still set.
  const unsetVarsSync = (): void => {
    if (!pane || !ownSessionId) return;
    apiCallSync(host.facts, "DELETE", varsPath(), unsetVarsBody());
  };

  // ---- the registry: custom entries of the own session ----

  const append = (customType: string, data: Record<string, unknown>): void => {
    pi.appendEntry(customType, { owner: ownSessionId, at: Date.now(), ...data });
  };

  const agentOf = (data: Record<string, unknown>): AgentData | undefined => {
    const { name, session: id, cwd } = data;
    if (typeof name !== "string" || typeof id !== "string" || typeof cwd !== "string") return undefined;
    const recorded = data.runtime;
    const runtime = { ...(isRecord(recorded) && typeof recorded.name === "string" ? { runtime: { name: recorded.name } } : {}) };
    switch (data.role) {
      case "peer": return { role: "peer", name, session: id, cwd, ...runtime };
      case "subagent": {
        const { model } = data, topic = parseTopicId(data.topic);
        if (typeof model !== "string" || data.topic !== undefined && topic === undefined) return undefined;
        return { role: "subagent", ...(topic === undefined ? {} : { topic }), owner: ownSessionId ?? "", name, session: id, model, fork: data.fork === true, cwd, ...runtime };
      }
      default: return undefined;
    }
  };

  type Mark = { work: number; report: number; text?: string; reports: { text: string; at: number }[]; end?: { index: number; cause: AgentEnd } };
  type Marks = Map<string, Mark>;
  type Registry = { leaf: string | null; index: number; agents: Map<string, { agent: AgentData; index: number }>; child: Map<string, ChildData>; marks: Marks; spawned: Map<string, number> };
  const agentKey = (role: AgentData['role'], name: string, id: string) => `${role}:${role === 'peer' ? id : name}`;
  const newRegistry = (): Registry => ({ leaf: null, index: 0, agents: new Map(), child: new Map(), marks: new Map(), spawned: new Map() });
  let registry = newRegistry();
  const syncRegistry = () => {
    const manager = session?.sessionManager;
    const leaf = manager?.getLeafId() ?? null;
    if (leaf === registry.leaf) return registry;
    const suffix: ReturnType<NonNullable<typeof manager>['getEntry']>[] = [];
    let id = leaf;
    while (id !== null && id !== registry.leaf) {
      const entry = manager?.getEntry(id);
      if (!entry) { id = null; break; }
      suffix.push(entry);
      id = entry.parentId;
    }
    if (id !== registry.leaf) registry = newRegistry();
    registry.leaf = leaf;
    for (const entry of suffix.reverse()) {
      const index = registry.index++;
      if (entry?.type !== 'custom' || !isRecord(entry.data) || entry.data.owner !== ownSessionId) continue;
      const { customType, data } = entry;
      if (customType === AGENT) {
        if (data.role === 'subagent' && typeof data.name === 'string') registry.spawned.set(data.name, index);
        const agent = agentOf(data);
        if (!agent) continue;
        const key = agentKey(agent.role, agent.name, agent.session);
        const prior = registry.agents.get(key)?.agent;
        registry.agents.set(key, { agent, index });
        if (agent.role === 'subagent') {
          if (prior && registry.child.get(prior.session) === prior) registry.child.delete(prior.session);
          registry.child.set(agent.session, agent);
        }
      } else if (typeof data.child === 'string' && (customType === ENTRY_WORK || customType === ENTRY_REPORT || customType === ENTRY_ENDED)) {
        const mark: Mark = registry.marks.get(data.child) ?? { work: -1, report: -1, reports: [] };
        if (customType === ENTRY_WORK) mark.work = index;
        else if (customType === ENTRY_REPORT) {
          mark.report = data.interim ? -1 : index;
          mark.text = str(data.text);
          mark.reports.push({ text: mark.text, at: Number(data.at) || 0 });
        } else mark.end = { index, cause: data.cause === 'stopped' || data.cause === 'its session ended on an error' ? data.cause : 'koa restarted' };
        registry.marks.set(data.child, mark);
      }
    }
    return registry;
  };
  const agents = () => [...syncRegistry().agents.values()].map(({ agent }) => agent);
  const children = () => agents().filter((agent): agent is ChildData => agent.role === 'subagent');
  const peers = () => agents().filter((agent): agent is PeerData => agent.role === 'peer');
  const childBySession = (id: string) => syncRegistry().child.get(id);
  const pendingPeers = new Map<string, string>();
  const pendingByPane = (recorded: ReadonlyMap<string, PeerData>) => new Map([...pendingPeers].flatMap(([id, pane]) => {
    const peer = recorded.get(id);
    return peer ? [[pane, peer] as const] : [];
  }));
  const paneAgents = (panes: PaneInfo[], me: PaneInfo | undefined, pending: ReadonlyMap<string, PeerData>) =>
    runningRows(panes, me).flatMap(({ pane: p, row: running }) => {
      const peer = pending.get(p.pane), agent = koaAgent(p.kind);
      if (p.pane === pane || !(agent || peer) || p.parent) return [];
      const row: AgentRow = {
        ...running, id: agent?.session || peer?.session || p.pane, name: p.name || peer?.name || p.title,
        named: p.name !== '' || !!peer, parent: '', depth: 0, cwd: p.cwd,
        ...(p.runtime ? { runtime: p.runtime } : {}), canMessage: p.inbox, kind: 'agent',
        relationship: running.relationship === 'peer' ? (isRoot() ? 'peer' : 'relative') : running.relationship,
      };
      return [{ pane: p, row }];
    });
  let recordsPeers = false;

  let peerClient: ChildProcess | undefined;
  let peerRetry: NodeJS.Timeout | undefined;
  let peerStopped = true, paneScopeLive = false;
  const stopPeerClient = (): void => {
    peerStopped = true; paneScopeLive = false;
    clearTimeout(peerRetry);
    peerRetry = undefined;
    peerClient?.kill();
    peerClient = undefined;
  };
  const startPeerClient = (): void => {
    if (!ko || !recordsPeers) return;
    peerStopped = false;
    let delay = 0;
    const connect = (): void => {
      if (peerStopped || !ko) return;
      let layout: Api["LayoutPanes"] | undefined;
      let welcomed = false;
      let refused = false, signature: string | undefined;

      const recordPeers = (checkLinks: boolean): void => {
        if (!layout) return;
        const panes = parsePanes(layout);
        const me = panes.find((p) => p.pane === pane);
        const recorded = new Map(peers().map(peer => [peer.session, peer]));
        if (me) {
          for (const p of peerPanes(panes, me)) {
            const id = koaAgent(p.kind)?.session;
            if (p.parent || p.dead || !id || id === ownSessionId) continue;
            const facts: PeerData = { role: "peer", name: p.name || p.title, session: id, cwd: p.cwd, ...(p.kind?.type === "host" && p.runtime ? { runtime: { name: p.runtime } } : {}) };
            const previous = recorded.get(id);
            if (previous?.name === facts.name && previous.cwd === facts.cwd && previous.runtime?.name === facts.runtime?.name) continue;
            append(AGENT, facts);
          }
        }
        if (checkLinks) {
          const next = JSON.stringify(paneAgents(panes, me, pendingByPane(recorded)).flatMap(({ pane: p, row }) =>
            p.session === me?.session && row.named && row.relationship !== 'other' ? [[row.id, row.name, row.where, row.relationship]] : []));
          paneScopeLive = true;
          if (next !== signature) { signature = next; host.panesChanged(); }
        }
      };
      const receive = (event: Api["ClientEvent"]): void => {
        if (peerStopped) return;
        if (event.type === "welcome") { welcomed = true; layout = signature = undefined; paneScopeLive = false; delay = 0; }
        else if (event.type === "refused") { refused = !welcomed; }
        else if (event.type === "layout" && welcomed) {
          const rows = new Map(layout?.panes.map((row) => [row.id, row]));
          for (const row of event.panes) rows.set(row.id, row);
          const placed = placesOf(event);
          layout = { ...event, panes: [...rows.values()].filter((row) => placed.has(row.id)) };
          recordPeers(true);
        }
        else if (layout && "pane" in event) {
          const row = layout.panes.find((p) => p.id === event.pane);
          if (!row) return;
          let checkLinks = event.type === 'dead' || (event.type === 'var' || event.type === 'var_deleted') && event.name === VAR_NAME;
          switch (event.type) {
            case "status": {
              const before = row.status?.kind ?? null, after = event.status?.kind ?? null;
              checkLinks = koaAgent(before)?.session !== koaAgent(after)?.session;
              row.status = event.status;
              if (!checkLinks && before?.type === after?.type) return;
              break;
            }
            case "pwd": row.cwd = event.pwd; break;
            case "title": row.title = event.title; break;
            case "dead": row.dead = event.dead; break;
            case "var": row.vars[event.name] = event.value; if (event.name === VAR_ACTIVITY) return; break;
            case "var_deleted": delete row.vars[event.name]; if (event.name === VAR_ACTIVITY) return; break;
            default: return;
          }
          recordPeers(checkLinks);
        }
      };
      const child = openStream(ko, "/client", env);
      peerClient = child;
      const hello: Api["ClientRequest"] = { type: "hello", program: "ko", device: os.hostname(), remote: false, webview: "none", focused: false, sizing: { type: "disabled" } };
      child.stdin?.write(JSON.stringify(hello) + "\n");
      child.stdout?.on("data", lineReader({ partial: Buffer.alloc(0) }, (line) => {
        try { receive(JSON.parse(line)); } catch {}
      }));
      child.on("close", () => {
        if (peerClient === child) { peerClient = undefined; paneScopeLive = false; }
        if (peerStopped || refused) return;
        delay = reconnectBackoff(delay, env);
        peerRetry = setTimeout(connect, delay);
        peerRetry.unref();
      });
    };
    connect();
  };

  const childMarks = (): Marks => syncRegistry().marks;
  const childReports = (child: ChildData) => childMarks().get(child.session)?.reports ?? [];

  const childReported = (child: ChildData, marks = childMarks()): boolean => {
    const mark = marks.get(child.session);
    return !mark || mark.work === -1 || mark.report > mark.work;
  };

  const markChildWork = (child: ChildData): void => append(ENTRY_WORK, { child: child.session });

  const childState = (child: string): { reported: boolean; text?: string } => {
    const mark = childMarks().get(child);
    const reported = !mark || mark.work === -1 || mark.report > mark.work;
    return { reported, ...(mark && mark.work !== -1 && reported && mark.text !== undefined ? { text: mark.text } : {}) };
  };

  // ---- the panes and the tree ----

  type Snapshot = { rows: AgentRow[]; all: AgentRow[]; elsewhere: AgentRow[]; panes: PaneInfo[]; ok: boolean; me: PaneInfo | undefined };

  const nameOfAgent = (a: Agent): string => (a.parent ? a.name : a.view.state.name);
  const depthOf = (a: Agent): number => (a.parent ? depthOf(a.parent) + 1 : 0);
  const isRoot = (): boolean => !host.self.parent;

  const endCause = (child: ChildData): AgentEnd => {
    const current = syncRegistry(), end = current.marks.get(child.session)?.end;
    return end && end.index > (current.spawned.get(child.name) ?? -1) ? end.cause : 'koa restarted';
  };

  let layoutRead: { at: number; value: { ok: boolean; panes: PaneInfo[] } } | undefined;
  const layout = async (maxAgeMs: number): Promise<{ ok: boolean; panes: PaneInfo[] }> => {
    if (!host.facts.insideKo) return { ok: true, panes: [] };
    if (layoutRead && Date.now() - layoutRead.at < maxAgeMs) return layoutRead.value;
    const value = await listPanesResult(host.facts);
    if (value.ok) layoutRead = { at: Date.now(), value };
    return value;
  };

  const discovery = async (maxAgeMs = 0, liveOnly = false): Promise<Snapshot> => {
    const { ok, panes } = await layout(maxAgeMs);
    const byPane = new Map(panes.map((p) => [p.pane, p]));
    const me = panes.find((p) => p.pane === pane);
    const marks = childMarks();
    const registry = children();
    const registryPeers = peers();
    if (ok) for (const [id, paneId] of pendingPeers) {
      const row = byPane.get(paneId);
      if (!row || row.dead || koaAgent(row.kind)?.session === id) pendingPeers.delete(id);
    }
    const reportOf = (child: ChildData): string | undefined => marks.get(child.session)?.text;
    const all: AgentRow[] = [];
    const elsewhere: AgentRow[] = [];
    const live = new Set<string>();
    const self = host.self;
    all.push({
      id: self.id, name: nameOfAgent(self), named: true, where: { type: "process" }, status: "running", activity: "", parent: self.parent?.id ?? "",
      depth: depthOf(self), self: true, cwd: self.view.state.cwd, canMessage: false, kind: self.parent ? "subagent" : "agent", relationship: "own", state: "running",
    });
    live.add(self.id);
    for (const { agent, relationship } of host.scope()) {
      const child = relationship === "own" ? childBySession(agent.id) : undefined;
      const row: AgentRow = {
        id: agent.id, name: nameOfAgent(agent), named: true, where: { type: "process" },
        status: agent.view.state.dialogs.length ? "blocked" : agent.view.root.value, activity: "", parent: agent.parent?.id ?? "",
        depth: depthOf(agent), self: false, cwd: agent.view.state.cwd, canMessage: true, kind: agent.parent ? "subagent" : "agent",
        relationship, state: "running",
      };
      if (child) {
        row.model = child.model;
        row.reported = childReported(child, marks);
        const report = reportOf(child);
        if (report !== undefined) row.report = utf8Prefix(report, MAX_REPORT_BYTES);
        if (child.runtime) row.runtime = child.runtime.name;
      }
      live.add(agent.id);
      all.push(row);
    }
    for (const child of liveOnly ? [] : registry) {
      if (live.has(child.session)) continue;
      const report = reportOf(child);
      all.push({
        id: child.session, name: child.name, named: true, where: { type: "process" }, status: "ended", activity: "",
        parent: ownSessionId ?? "", depth: depthOf(host.self) + 1, self: false, cwd: child.cwd,
        ...(child.runtime ? { runtime: child.runtime.name } : {}),
        canMessage: false, kind: "subagent", relationship: "own", state: "ended", ended: endCause(child),
        model: child.model, reported: childReported(child, marks),
        ...(report === undefined ? {} : { report: utf8Prefix(report, MAX_REPORT_BYTES) }),
      });
    }
    const pending = pendingPeers.size ? pendingByPane(new Map(registryPeers.map(peer => [peer.session, peer]))) : new Map();
    for (const { pane: p, row } of paneAgents(panes, me, pending)) (me && p.session === me.session ? all : elsewhere).push(row);
    const liveSessions = new Set(all.concat(elsewhere).filter((row) => row.state === "running").map((row) => row.id));
    const savedSessions = new Set(registryPeers.length && !liveOnly ? sessionFiles(session?.sessionManager.getSessionDir()).map((file) => file.id) : []);
    for (const peer of registryPeers) {
      if (liveSessions.has(peer.session)) continue;
      if (!savedSessions.has(peer.session)) continue;
      all.push({ id: peer.session, name: peer.name, named: true, where: { type: "pane", pane: "" }, status: "ended", activity: "", parent: "", depth: 0, self: false, cwd: peer.cwd, canMessage: false, kind: "agent", relationship: "peer", state: "ended", ended: "its pane is gone" });
    }
    const rows = all.filter((a) => !a.self && a.relationship !== "other");
    return { rows, all, elsewhere, panes, ok, me };
  };

  const toolRow = (a: AgentRow) => {
    const { named: _named, self: _self, ...rest } = a;
    return rest;
  };

  const agentName = (a: AgentRow): string => a.name || a.id;

  type Resolution<T extends Addressable = AgentRow> = { agent: T } | { error: string; failure: Extract<AgentOutcome, { ok: false }>['failure'] };

  const decide = <T extends Addressable>(candidates: T[], wanted: string, by: "name" | "id"): Resolution<T> | null => {
    const only = candidates[0];
    if (candidates.length === 1 && only) return { agent: only };
    if (candidates.length > 1) {
      const list = candidates
        .map((a) => `${a.id} (${a.name || a.id})`)
        .sort()
        .join(", ");
      return { error: `"${wanted}" matches several by ${by}: ${list}`, failure: "ambiguous" };
    }
    return null;
  };

  const matchAddress = <T extends Addressable>(rows: T[], { wanted, mention }: ReturnType<typeof normalizeAddress>): Resolution<T> | null => {
    const live = rows.filter((a) => a.state !== "ended");
    const either = <R>(f: (group: T[]) => R | null): R | null => f(live) ?? f(rows);
    const named = either((group) => decide(group.filter((a) => a.named && a.name && a.name.toLowerCase() === wanted.toLowerCase()), wanted, "name"));
    if (!mention && named) return named;
    const exact = either((group) => decide(group.filter((a) => matchesId(a, wanted)), wanted, "id"));
    if (exact) return exact;
    return either((group) => decide(group.filter((a) => matchesId(a, wanted, true)), wanted, "id"));
  };

  const resolveIn = (snapshot: Snapshot, address: ReturnType<typeof normalizeAddress>): Resolution => {
    const { wanted, mention } = address;
    const known = [...snapshot.all, ...snapshot.elsewhere];
    if (wanted.length < MIN_ID_PREFIX &&
        !known.some((a) => matchesId(a, wanted) || (!mention && a.named && a.name.toLowerCase() === wanted.toLowerCase())) &&
        known.some((a) => a.id.startsWith(wanted))) {
      return { error: `id prefixes need at least ${MIN_ID_PREFIX} characters`, failure: "error" };
    }
    const first = matchAddress(snapshot.all, address);
    if (first) return first;
    const second = matchAddress(snapshot.elsewhere, address);
    if (second && "agent" in second) return { error: `${wanted} (${second.agent.id}) is in another session, not this one`, failure: "not_found" };
    if (second) return { error: `${second.error}, none in this session`, failure: second.failure };
    return { error: `no agent session matches "${wanted}"`, failure: "not_found" };
  };

  // ---- sending ----

  // The answer of a post: the state of the message, or why there is none (a transport failure is io).
  type SendOutcome = Api["Posted"] | { state: Api["Error"]["kind"]; message: string };

  const postOnce = async (target: string, kind: SendKind, text: string, id: string, data?: unknown): Promise<SendOutcome> => {
    const body: Api["SendMessage"] = { id, kind, text, ...(data === undefined ? {} : { data }) };
    const answer = await apiCall(host.facts, "POST", `/panes/${target}/messages`, body);
    const posted = apiJson(answer);
    if (isPosted(posted)) return posted;
    const failure = apiError(answer);
    return { state: failure.kind, message: "error" in answer || answer.status !== 200 ? failure.message : "ko answered with no state" };
  };

  // One id for one intent: a delivered or io answer sends the same id again, so the pane reads it once.
  const sendIntent = async (target: string, kind: SendKind, text: string, opts: { id?: string; data?: unknown; once?: boolean } = {}): Promise<SendOutcome> => {
    const id = opts.id ?? mintId();
    let last = await postOnce(target, kind, text, id, opts.data);
    for (let again = 1; !opts.once && again < RESEND_TRIES && (last.state === "delivered" || last.state === "io"); again++) {
      await sleep(envMs(env, "KO_RESEND_MS", 1000));
      last = await postOnce(target, kind, text, id, opts.data);
    }
    return last;
  };

  const relationOf = (sender: Agent, recipient: Agent): Relation => {
    const chain = (a: Agent): Agent[] => (a.parent ? [a, ...chain(a.parent)] : [a]);
    if (recipient.parent === sender) return "parent";
    if (sender.parent === recipient) return "child";
    if (sender.parent === recipient.parent) return "sibling";
    return chain(sender).includes(recipient) ? "descendant" : "sibling_descendant";
  };

  // The data of a message to a pane: a sender that is not its pane's root names itself; a routed sender names its runtime.
  const sendData = (extra: { to?: string }): Api["Data"] | undefined => {
    const data: Record<string, unknown> = { ...extra };
    if (!isRoot() && ownSessionId) data.from = { session: ownSessionId, name: nameOfAgent(host.self) };
    if (routed && !("refusal" in routed)) data.runtime = routed.name;
    return Object.keys(data).length ? data : undefined;
  };

  const deliveryText = (name: string, kind: string, result: SendOutcome, working = false, steerable = false): { ok: boolean; text: string } => {
    switch (result.state) {
      case "queued":
        return { ok: true, text: `queued for ${name}: it is not receiving messages now and reads this when its message stream returns` };
      case "delivered":
        return { ok: true, text: `sent to ${name}: written to its message stream, not yet confirmed` };
      case "acked":
        return kind === "message" && working
          ? { ok: true, text: `queued for ${name}: it is running and reads this when its current turn ends${steerable ? "; to reach it now, use message_agent with mode steer" : ""}` }
          : { ok: true, text: `delivered to ${name}` };
      case "refused":
        return { ok: false, text: `${name} refused the ${kind}: ${result.message}` };
      case "gone":
        return { ok: false, text: `${name} is dead: ${result.message}` };
      default:
        return { ok: false, text: result.message };
    }
  };

  // ---- delivering to this agent ----

  let settled = true;
  let userReply: 'none' | 'needed' | 'posted' = 'none';
  let turnEndedByControl = false;
  let workGeneration = 0;
  const queuedInput: { type: "user" | typeof MESSAGE_CUSTOM_TYPE | typeof STEER_CUSTOM_TYPE; text: string; work: boolean }[] = [];

  type Ending =
    | { kind: "awaiting-first-turn" }
    | { kind: "aborted" }
    | { kind: "error"; text: string; notified: boolean; id: string }
    | { kind: "ended"; text: string };
  let ending: Ending = { kind: "ended", text: "" };

  const beginWork = (): void => {
    settled = false;
    if (ending.kind === "awaiting-first-turn") ending = { kind: "ended", text: "" };
  };

  const fileJob = (job: { id: string; topic?: TopicId }, topic: TopicId): void => { job.topic = topic; host.self.view.fileJob(job.id, topic); };
  const workStarted = (): void => {
    turnEndedByControl = false;
    workGeneration++;
    beginWork();
  };

  const trimErrorMessage = (msg: string): string => (msg.length > 400 ? `${msg.slice(0, 400)}…` : msg);

  const childTopic = (session: string | undefined) => !host.self.parent && session ? childBySession(session)?.topic : undefined;
  const deliver = (text: string, topic?: string): void => {
    host.deliver({ type: 'user', text, ...(topic !== undefined ? { topic } : {}) }, () => {
      queuedInput.push({ type: 'user', text, work: true });
      workStarted();
    });
  };

  const jobStream = (job: BackgroundJob, body: ReturnType<typeof streamBatch>): void => {
    host.deliver({ type: 'custom', mode: 'steer', message: {
      customType: STREAM_CUSTOM_TYPE,
      content: `job ${JSON.stringify(job.mode.name)} output (job ${job.id})\n${body.content}`,
      display: true,
      details: { ...(job.topic ? { topic: job.topic } : {}), from: job.mode.name, job: host.jobs.reference(job), batch: body.batch, omitted: body.omitted, cut: body.cut } satisfies StreamDetails,
    } }, () => {});
  };

  const deliverNotice = (text: string, details: NoticeDetails, outcome: (result: "accepted" | "refused") => void): void => {
    const from = 'job' in details ? details.job.name : details.agent.name;
    host.deliver({ type: 'custom', mode: 'steer', message: { customType: NOTICE_CUSTOM_TYPE, content: `${noticeHeader(from)}\n${text}`, display: true, details: { from, ...details } satisfies NoticeDetails } }, () => {}, outcome);
  };

  const childRef = (child: { name: string; session: string }): AgentRef => ({ name: child.name, session: child.session });

  const deliverAgentMessage = (agent: AgentRef, relation: Relation, text: string, work: boolean, runtime?: string, returnTo?: { session: string; pane: string }): void => {
    const from = agent.name, header = senderHeader(from, relation, runtime, returnTo);
    host.deliver({ type: 'custom', mode: 'followUp', message:
      { customType: MESSAGE_CUSTOM_TYPE, content: `${header}\n${text}`, display: true, details: { ...(childTopic(agent.session) ? { topic: childTopic(agent.session) } : {}), from, work, agent, body: text, inbound: { form: 'message', relation, ...(runtime ? { runtime } : {}) } } satisfies MessageDetails },
    }, () => { queuedInput.push({ type: MESSAGE_CUSTOM_TYPE, text, work }); });
  };

  type Held = { agent: AgentRef; relation: Relation | undefined; text: string; runtime?: string; returnTo?: { session: string; pane: string } };

  // A message from an agent that has a relation gets the sender header; any other is plain text.
  const deliverMessage = (held: Held): void => {
    if (!held.text) return;
    if (!held.relation) {
      deliver(held.text);
      return;
    }
    deliverAgentMessage(held.agent, held.relation, held.text, held.relation === "parent", held.runtime, held.returnTo);
  };

  const interrupted: Held[] = [];

  const reportNotice = (child: Pick<ChildData, "name">, text: string): string => {
    const budget = MAX_NOTICE_BYTES - Buffer.byteLength(PARENT_GUIDANCE, "utf8");
    if (Buffer.byteLength(text, "utf8") <= budget) return text + PARENT_GUIDANCE;
    const suffix = `\n\nfull report: read_report(${JSON.stringify(child.name)})`;
    return utf8Prefix(text, budget - Buffer.byteLength(suffix, "utf8")) + suffix + PARENT_GUIDANCE;
  };

  const receive = async (m: InProcessMessage): Promise<void> => {
    switch (m.kind) {
      case "user":
        if (m.text) {
          deliver(m.text, m.topic);
        }
        return;
      case "message":
        deliverMessage({ agent: m.agent, relation: m.relation, text: m.text, runtime: m.runtime, returnTo: m.returnTo });
        return;
      case "steer": {
        if (!m.text) return;
        const from = m.agent.name;
        host.deliver({ type: 'custom', mode: 'steer', message:
          { customType: STEER_CUSTOM_TYPE, content: steerHeader(from, m.returnTo, m.runtime) + m.text, display: true, details: { ...(childTopic(m.agent.session) ? { topic: childTopic(m.agent.session) } : {}), from, work: m.relation === "parent", agent: m.agent, body: m.text, inbound: { form: 'steer', ...(m.relation ? { relation: m.relation } : {}) } } satisfies SteerDetails },
        }, () => { queuedInput.push({ type: STEER_CUSTOM_TYPE, text: m.text, work: m.relation === 'parent' }); workStarted(); });
        return;
      }
      case "interrupt": {
        turnEndedByControl = true;
        const busy = !settled;
        // pi's extension abort returns void before the active tool and run end.
        session?.abort();
        const held: Held = { agent: m.agent, relation: m.relation, text: m.text, runtime: m.runtime, returnTo: m.returnTo };
        if (busy) interrupted.push(held);
        else deliverMessage(held);
        return;
      }
      case "notice":
        if (m.text) deliverNotice(m.text, { inbound: { form: 'notice' }, agent: m.agent, body: m.text, ...(childTopic(m.agent.session) ? { topic: childTopic(m.agent.session) } : {}) }, () => {});
        return;
      case "system":
        if (m.text) host.deliver({ type: 'custom', mode: 'steer', message: { customType: NOTICE_CUSTOM_TYPE, content: m.text, display: true, details: { ...(childTopic(m.child) ? { topic: childTopic(m.child) } : {}) } } }, () => {});
        return;
    }
  };

  const jobRegistry = (): JobRegistry => host.jobs.registry;
  const backgroundJobs = (): BackgroundJob[] => [...host.jobs.registry.jobs.values()].filter(isBackgroundJob);
  const jobNamed = (wanted: string): BackgroundJob | undefined => {
    const matches = backgroundJobs().reverse().filter((job) => job.mode.name.toLowerCase() === wanted.toLowerCase());
    return matches.find((job) => job.state.type === "running") ?? matches[0];
  };
  const localExec: JobOperations = {
    async exec(command, cwd, options) {
      return localJob(sdk, jobRegistry(), getShellConfig(pi.getSettings().shellPath), command, cwd, options);
    },
  };
  const bashOperations = (r: Routed): JobOperations => ({
    exec: (command, cwd, options) => routedJob(jobRegistry(), r, command, cwd, options),
  });
  type BashCall = { type: "bash"; cancel(reason?: ShutdownReason): void; move(reason: "timeout" | "reload"): boolean };
  type PendingCall = BashCall | { type: "async_bash"; cancel(reason?: ShutdownReason): void };
  const calls = new Set<PendingCall>();
  const handoff = (ops: JobOperations): BashOperations => ({
    exec(command, cwd, options) {
      validateJobTimeout(options.timeout);
      const started = performance.now();
      const moveMs = envMs(env, "KO_JOB_MOVE_MS", 60000);
      const controller = new AbortController();
      const abort = (): void => controller.abort();
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      return new Promise((resolve, reject) => {
        let job: Job | undefined;
        let pendingReload = false;
        let moveTimer: NodeJS.Timeout | undefined;
        const cleanup = (): void => {
          clearTimeout(moveTimer);
          options.signal?.removeEventListener("abort", abort);
          calls.delete(call);
        };
        const call: BashCall = {
          type: "bash", cancel: abort,
          move(reason: "timeout" | "reload"): boolean {
            if (!job && reason === "reload") { pendingReload = true; cleanup(); }
            if (!job || isBackgroundJob(job) || job.state.type === "ended" || controller.signal.aborted) return false;
            try {
              const moving = job;
              if (!host.self.parent) {
                const topic = host.self.view.jobTopic(command, topic => {
                  if (moving.state.type !== 'running' || !isBackgroundJob(moving)) return;
                  fileJob(moving, host.self.view.workTopic(topic));
                  host.jobs.changed(moving);
                });
                if (topic) fileJob(moving, topic);
              }
              const moved = promoteJob(jobRegistry(), moving, { type: "bash", move: reason });
              if (options.timeout !== undefined && !job.deadline) armJobDeadline(job, options.timeout, started + options.timeout * 1000);
              cleanup();
              reject(new MovedToJob(moved, reason));
              return true;
            } catch (error) {
              cleanup();
              controller.abort();
              reject(error);
              return false;
            }
          },
        };
        calls.add(call);
        void ops.exec(command, cwd, {
          ...options, signal: controller.signal,
          timeout: options.timeout !== undefined && options.timeout * 1000 < moveMs ? options.timeout : undefined,
          onStart(startedJob) {
            job = startedJob;
            if (pendingReload) { call.move("reload"); return; }
            if (options.timeout === undefined || options.timeout * 1000 >= moveMs) {
              moveTimer = setTimeout(() => call.move("timeout"), Math.max(0, Math.ceil(started + moveMs - performance.now())));
              moveTimer.unref();
            }
          },
        }).then(resolve, reject).finally(cleanup);
      });
    },
  });
  const executeBash = async (definition: ReturnType<typeof createBashToolDefinition>, ...args: Parameters<ReturnType<typeof createBashToolDefinition>["execute"]>) => {
    try {
      return await definition.execute(...args);
    } catch (error) {
      if (!(error instanceof MovedToJob)) throw error;
      const why = error.reason === "timeout" ? `still running after ${envMs(env, "KO_JOB_MOVE_MS", 60000) / 1000} s` : "still running";
      const details: NonNullable<Awaited<ReturnType<typeof definition.execute>>["details"]> & { job: JobRef } = { job: host.jobs.reference(error.job) };
      return { content: [{ type: "text" as const, text: `${why}; it continues as job ${error.job.id}; a notice arrives when it ends; output so far:\n${jobTail(error.job)}\nlog: ${error.job.mode.log}` }], details };
    }
  };
  const registerLocalBash = (ctx: ExtensionContext): void => {
    if (routed || !pi.getAllTools().some((tool) => tool.name === "bash" && tool.sourceInfo.path.startsWith("builtin:"))) return;
    const definition = createBashToolDefinition(ctx.cwd);
    pi.registerTool({
      ...definition,
      async execute(id, params, signal, onUpdate, context) {
        const settings = pi.getSettings();
        return executeBash(createBashToolDefinition(context.cwd, {
          operations: handoff(localExec), shellPath: settings.shellPath, commandPrefix: settings.shellCommandPrefix,
          spawnHook({ env: session, ...context }) {
            const shellEnv = getShellEnv(getAgentDir(), env);
            for (const key of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"]) {
              if (session[key] === undefined) delete shellEnv[key];
              else shellEnv[key] = session[key];
            }
            return { ...context, env: shellEnv };
          },
        }), id, params, signal, onUpdate, context);
      },
    });
  };

  // ---- the tree: what this agent still owes ----

  const liveChildren = (): ChildData[] => children().filter((child) => host.find(child.session));

  const workJobs = (): BackgroundJob[] => backgroundJobs().filter(job => !serviceJob(job));
  const jobOwed = (job: BackgroundJob): boolean => job.state.type !== 'ended';

  const ownLiveWork = (): boolean => {
    if (workJobs().some(jobOwed)) return true;
    const marks = childMarks();
    return liveChildren().some((child) => !childReported(child, marks));
  };

  const owedWork = (topic: TopicId | undefined): 'subagent' | 'background job' | undefined => {
    const { view, parent } = host.self, marks = childMarks();
    const mine = (work: TopicId | undefined) => !!parent || work !== undefined && resolveTopic(view.topics, work) === topic;
    const childOwed = (child: ChildData) => {
      const agent = host.find(child.session);
      return !!agent && !agent.stopping && (agent.host.delivering || !childReported(child, marks)
        && agent.view.life.type !== 'failed' && !agent.view.state.aborted && agent.view.root.value !== 'error');
    };
    if (liveChildren().some(child => mine(child.topic) && childOwed(child))) return 'subagent';
    if (workJobs().some(job => mine(job.topic) && (jobOwed(job) || job.state.type === 'ended' && job.state.announced !== 'announced'))) return 'background job';
  };

  let completionStop = new AbortController();
  let completionResolve: ((signal: AbortSignal) => Promise<CompletionContext>) | undefined;
  const setCompletionContext = (resolve?: (signal: AbortSignal) => Promise<CompletionContext>) => {
    completionStop.abort();
    completionStop = new AbortController();
    completionResolve = resolve;
  };
  const completionContext = async (signal: AbortSignal): Promise<CompletionContext> => {
    if (!completionResolve) return { type: "unavailable" };
    const current = AbortSignal.any([signal, completionStop.signal]);
    try {
      const context = await completionResolve(current);
      return current.aborted ? { type: "unavailable" } : context;
    } catch { return { type: "unavailable" }; }
  };

  // ---- spawning ----

  const validateModel = (model: string | undefined, registry: ExtensionContext["modelRegistry"]): string | null =>
    model ? validateModelRows(model, registry.getAvailable().map((m) => ({ provider: m.provider, model: m.id }))) : null;

  const nameClaims = new Set<string>();
  const claimName = (name: string): boolean => {
    const key = name.toLowerCase();
    if (nameClaims.has(key)) return false;
    nameClaims.add(key);
    return true;
  };
  const releaseName = (name: string): void => {
    nameClaims.delete(name.toLowerCase());
  };

  const restartLocks = new Map<string, Promise<unknown>>();

  const withRestartLock = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const previous = restartLocks.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    restartLocks.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  };

  const trustedCwd = async (cwd: string): Promise<string | undefined> => {
    if (!session?.isProjectTrusted()) return undefined;
    const [mine, theirs] = await Promise.all([gitCommonDir(session.cwd, env), gitCommonDir(cwd, env)]);
    return mine !== undefined && mine === theirs ? cwd : undefined;
  };

  type Plan = {
    name?: string;
    session: string;
    model: string;
    cwd: string;
    runtime?: ChildRuntime;
    runtimeInfo?: Api["RuntimeInfo"];
    task: string;
    mode: { kind: "fresh" } | { kind: "continue"; file: string } | { kind: "copy"; file: string };
    koSession: string;
  };

  const taskVar = (task: string): unknown => ({ text: task, from: { session: ownSessionId, name: pi.getSessionName() ?? "", pane } });

  const taskTooLarge = (task: string): boolean => Buffer.byteLength(JSON.stringify(taskVar(task)), "utf8") > MAX_TASK_BYTES;

  const sessionFiles = (sessionDir?: string): { id: string; path: string }[] => {
    const directories = new Set(sessionDir ? [sessionDir] : []);
    const roots = [join(getAgentDir(), "sessions"), join(getAgentDir(), "ko-subagents"), ...(sessionDir ? [dirname(sessionDir)] : [])];
    for (const root of new Set(roots)) {
      try {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (entry.isDirectory() || entry.isSymbolicLink()) directories.add(join(root, entry.name));
        }
      } catch {}
    }
    const files: { id: string; path: string }[] = [];
    for (const directory of directories) {
      try {
        for (const file of readdirSync(directory)) {
          const id = /_([^_]+)\.jsonl$/.exec(file)?.[1];
          if (id) files.push({ id, path: join(directory, file) });
        }
      } catch {}
    }
    return files;
  };

  const formatModel = (provider: string, id: string, thinking?: string): string => `${provider}/${id}${thinking === undefined ? "" : `:${thinking}`}`;
  const callerModel = (ctx: ExtensionContext): string | undefined => ctx.model ? formatModel(ctx.model.provider, ctx.model.id, pi.getThinkingLevel()) : undefined;

  const readSavedSession = (file: { id: string; path: string }, registry: ExtensionContext["modelRegistry"]): { cwd: string; model: string | undefined; name: string | undefined } | { error: string } => {
    let content: string;
    try { content = readFileSync(file.path, "utf8"); }
    catch (error) { return { error: `could not read session file ${file.path}: ${error instanceof Error ? error.message : String(error)}` }; }
    let header: unknown;
    try { header = JSON.parse(content.split("\n", 1)[0] ?? ""); }
    catch { return { error: `invalid session header: ${file.path}` }; }
    if (!isRecord(header) || header.type !== "session" || header.id !== file.id || typeof header.cwd !== "string") return { error: `invalid session header: ${file.path}` };
    try {
      const entries = parseSessionEntries(content);
      const manager = SessionManager.inMemory(header.cwd, undefined, entries);
      const branch = manager.getBranch();
      const change = branch.findLast((entry) => entry.type === "model_change" && typeof entry.provider === "string" && typeof entry.modelId === "string");
      // pi 1.5.0 does not export getBranchSelection from core/virtual-models.js.
      const virtual = change?.type === "model_change" && registry.find(change.provider, change.modelId)?.api === "pi-virtual";
      let model: { provider: string; modelId: string } | undefined;
      let thinking: string | undefined;
      for (const entry of branch) {
        if (entry.type === "thinking_level_change") thinking = entry.thinkingLevel;
        if (entry.type === "model_change" && typeof entry.provider === "string" && typeof entry.modelId === "string") model = entry;
        if (entry.type === "message" && entry.message.role === "assistant" && entry.message.api !== "pi-virtual" && typeof entry.message.provider === "string" && typeof entry.message.model === "string") {
          model = virtual && change?.type === "model_change" ? change : { provider: entry.message.provider, modelId: entry.message.model };
        }
      }
      return { cwd: header.cwd, model: model ? formatModel(model.provider, model.modelId, thinking) : undefined, name: manager.getSessionName() };
    } catch { return { error: `invalid session file: ${file.path}` }; }
  };

  const createPane = async (plan: Plan): Promise<{ placement: Api["Placement"] } | { error: string }> => {
    if (!ko) return { error: "ko is not on PATH" };
    const start: Api["KoaStart"] = plan.mode.kind === "continue" ? { type: "resume", session: plan.mode.file }
      : plan.mode.kind === "copy" ? { type: "fork", session: plan.mode.file, session_id: plan.session }
      : { type: "new", session_id: plan.session };
    const body: Api["NewWindow"] = {
      ...(plan.name ? { name: plan.name } : {}),
      cwd: plan.cwd,
      ...(plan.runtime ? { runtime: plan.runtime.name } : {}),
      command: { type: "koa", start, ...(plan.name && plan.mode.kind !== "continue" ? { name: plan.name } : {}), model: plan.model, browser: host.browser },
      session: plan.koSession,
      ...(plan.task ? { vars: { [VAR_TASK]: taskVar(plan.task) } } : {}),
    };
    const answer = await apiCall(host.facts, "POST", "/panes", body, envMs(env, "KO_SPAWN_TIMEOUT_MS", 5000));
    const placement = apiJson(answer);
    return isPlacement(placement) ? { placement } : { error: apiError(answer).message };
  };

  const recordPeer = (plan: Plan, placement: Api["Placement"]): void => {
    if (!recordsPeers) return;
    append(AGENT, { role: "peer", name: plan.name ?? "", session: plan.session, cwd: plan.cwd, ...(plan.runtime?.mode === "routed" ? { runtime: { name: plan.runtime.name } } : {}) });
    pendingPeers.set(plan.session, placement.pane);
    host.panesChanged();
  };

  // The in-process child of this agent: its registry entry follows the child's creation, its task follows both.
  const startChild = async (plan: SpawnPlan & { fork: boolean }, task: string, topic: TopicId | undefined): Promise<Agent | { error: string }> => {
    const made = await host.spawn(plan);
    if ("error" in made) return made;
    if (!ownSessionId) return { error: "this session has no id" };
    append(AGENT, { role: "subagent", ...(topic === undefined ? {} : { topic }), name: plan.name, session: plan.id, model: plan.model, cwd: plan.cwd, ...(plan.runtime ? { runtime: { name: plan.runtime } } : {}), fork: plan.fork });
    if (topic) host.self.view.workStarted(topic);
    if (task) await made.extension?.receive({ kind: "user", text: task });
    return made;
  };

  const restartPeer = (peer: PeerData, task: string): Promise<{ placement: Api["Placement"] } | { running: AgentRow } | { error: string }> =>
    withRestartLock(peer.session, async () => {
      const snapshot = await discovery();
      if (!snapshot.ok) return { error: "could not read the layout" };
      const row = snapshot.all.find((a) => a.id === peer.session);
      if (row && row.state === "running") return { running: row };
      const files = sessionFiles(session?.sessionManager.getSessionDir()).filter((file) => file.id === peer.session);
      if (files.length > 1) return { error: `several session files have id ${peer.session}` };
      const file = files[0];
      if (!session) return { error: "no active session" };
      if (!file) return { error: `session file is missing for ${peer.session}` };
      const saved = readSavedSession(file, session.modelRegistry);
      if ("error" in saved) return saved;
      const model = saved.model ?? callerModel(session);
      if (!model) return { error: "caller has no model; specify model" };
      const plan: Plan = { name: saved.name, session: peer.session, cwd: saved.cwd, runtime: peer.runtime ? { name: peer.runtime.name, mode: "routed" } : undefined, model, task, mode: { kind: "continue", file: file.path }, koSession: snapshot.me?.session ?? "" };
      const made = await createPane(plan);
      if ("error" in made) return made;
      recordPeer(plan, made.placement);
      return made;
    });

  const resumeChild = (child: ChildData, task: string): Promise<Agent | { running: Agent } | { error: string }> =>
    withRestartLock(child.session, async () => {
      const live = host.find(child.session);
      if (live) return { running: live };
      if (!session) return { error: "no active session" };
      const files = sessionFiles(session.sessionManager.getSessionDir()).filter((file) => file.id === child.session);
      if (files.length > 1) return { error: `several session files have id ${child.session}` };
      const file = files[0];
      const saved = file ? readSavedSession(file, session.modelRegistry) : undefined;
      if (saved && "error" in saved) return saved;
      const model = saved?.model ?? child.model;
      return startChild({ id: child.session, name: child.name, cwd: child.cwd, model, runtime: child.runtime?.name, trusted: await trustedCwd(child.cwd), mode: file ? { kind: "continue", file: file.path } : { kind: "fresh" }, fork: false }, task, child.topic);
    });

  // ---- the task and the endings that happened while this agent was away ----

  const deliverTask = async (): Promise<void> => {
    if (!pane || !isRoot()) return;
    const { ok, panes } = await listPanesResult(host.facts);
    if (startupCancelled || !ok) return;
    const task = panes.find((p) => p.pane === pane)?.task;
    if (!isRecord(task)) return;
    const text = str(task.text);
    const from = isRecord(task.from) ? task.from : {};
    if (text.trim()) deliverAgentMessage({ name: str(from.name) || str(from.session) || "another agent", ...(typeof from.session === "string" ? { session: from.session } : {}), ...(typeof from.pane === "string" ? { pane: from.pane } : {}) }, "sibling", text, false);
    if (!startupCancelled) await apiCall(host.facts, "DELETE", varPath(VAR_TASK));
  };

  pi.on("input", (event) => {
    if (event.source !== "extension" && event.streamingBehavior) queuedInput.push({ type: "user", text: event.text, work: true });
  });

  pi.on("message_start", (event) => {
    const m = event?.message;
    if (!ownSessionId) return;
    const details = isRecord(m) && isRecord(m.details) ? m.details : undefined;
    if (m?.role === "user" || (m?.role === "custom" && (m.customType === MESSAGE_CUSTOM_TYPE || m.customType === STEER_CUSTOM_TYPE) && typeof details?.body === "string")) {
      const type = m.role === "user" ? "user" : m.role === "custom" ? m.customType : undefined;
      const text = m.role === "user" ? contentText(m.content, "") : details?.body;
      const index = queuedInput.findIndex(input => input.type === type && (input.type === "user" && typeof text === "string" ? text.startsWith(input.text) : input.text === text && input.work === (details?.work === true)));
      if (index !== -1) queuedInput.splice(index, 1);
    }
    if (m?.role === "user" || details?.work === true) host.self.parent?.extension?.markWork(ownSessionId);
  });

  // ---- tools ----

  const rowsOf = (snapshot: Snapshot, which: "all" | "peers" | "subagents"): AgentRow[] =>
    snapshot.rows.filter((row) => which === "all" || (which === "peers" ? row.relationship === "peer" : row.relationship === "own"));

  if (!host.self.parent) {
    pi.on('tool_execution_start', ({ toolName }) => {
      if (toolName === 'post_message' && userReply === 'needed') userReply = 'posted';
    });
    pi.registerTool({
      name: 'post_message', label: 'Post Message',
      description: 'Post a message to the user in a topic. Give its ID or name; a new name makes a topic. A post into an archived topic restores it. A post does not end the turn.',
      parameters: Type.Object({ topic: Type.String({ description: 'The topic ID or name. A new name makes a topic.' }), message: Type.String({ description: 'The message to the user. Must not be empty.' }) }, { additionalProperties: false }),
      async execute(call, params) {
        const { view } = host.self;
        let posted: string;
        try { posted = view.post(call, params.topic, params.message); }
        catch (error) { return { ...reply(errorText(error)), isError: true }; }
        view.background((async () => pi.events.emit('annotate-markdown', { markdown: params.message, answer: (annotations: Promise<unknown>) => view.annotatePost(call, annotations) }))());
        return reply(posted);
      },
    });
    pi.registerTool({
      name: 'list_topics', label: 'List Topics', description: 'List the topics, including archived topics, with their IDs and names.',
      parameters: Type.Object({}, { additionalProperties: false }),
      async execute() { return reply(host.self.view.topicsState().topics.map(row => topicLabel(host.self.view.topics, row.id)).join('\n')); },
    });
  }

  pi.registerTool({
    name: "list_agents",
    label: "List Agents",
    description:
      `List the agents you can message: your subagents, your peers, each ancestor and its peers in your own tree, and the root agents of the other agent panes of this session. Recorded peers with a session file also list after they end. which selects all (default), peers or subagents. Only the newest ${MAX_ENDED_AGENTS} ended agents in that selection are listed. The result gives the number of older ended agents not listed. An own subagent's row says whether it has reported on its last work and starts its last report; read_report gives the whole text. Bash jobs are in list_async_bash.`,
    promptSnippet: "list_agents(which?) - discover the agents you can message, and your own subagents to stop with stop_agent",
    parameters: Type.Object(
      {
        which: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("peers"), Type.Literal("subagents")], { description: "all (default), peers, or subagents (your own)." })),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params) {
      const rows = rowsOf(await discovery(), params.which ?? "all");
      const ended = rows.filter(row => row.state === "ended");
      const registrations = syncRegistry().agents;
      const position = (row: AgentRow) => registrations.get(agentKey(row.kind === "subagent" ? "subagent" : "peer", row.name, row.id))?.index ?? 0;
      const omitted = new Set(ended.length > MAX_ENDED_AGENTS
        ? ended.sort((a, b) => position(a) - position(b)).slice(0, -MAX_ENDED_AGENTS)
        : []);
      const listed = rows.filter(row => !omitted.has(row)).map(toolRow);
      const result = reply(JSON.stringify(listed), listed);
      if (omitted.size) result.content.push({ type: "text", text: `Older ended agents not listed: ${omitted.size}. They still resolve by name or ID.` });
      return result;
    },
  });

  pi.registerTool({
    name: "read_report",
    label: "Read Report",
    description: "The whole last report of one of your subagents, or all of its reports in order, as they reached you.",
    promptSnippet: "read_report(agent, which?) - the whole report of one of your subagents",
    parameters: Type.Object(
      {
        agent: Type.String({ description: "A subagent of yours: its exact name, session id, a unique id prefix of at least eight characters, or an @-mention." }),
        which: Type.Optional(Type.Union([Type.Literal("last"), Type.Literal("all")], { description: "last (default) or all of its reports, in order." })),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params) {
      const snapshot = await discovery();
      const mine: Snapshot = { ...snapshot, all: snapshot.all.filter((a) => a.relationship === "own" && !a.self), elsewhere: [] };
      const resolved = resolveIn(mine, normalizeAddress(params.agent));
      if ("error" in resolved) return reply(`could not read a report of ${params.agent}: ${resolved.error}`);
      const child = childBySession(resolved.agent.id);
      if (!child) return reply(`could not read a report of ${params.agent}: it is not a subagent of this session`);
      const reports = childReports(child);
      if (reports.length === 0) return reply(`${child.name} has not reported`);
      if (params.which !== "all") return reply(reports.at(-1)?.text ?? "");
      return reply(reports.map((r, i) => `--- report ${i + 1} of ${reports.length}, ${new Date(r.at).toISOString()} ---\n${r.text}`).join("\n\n"));
    },
  });

  pi.registerTool({
    name: "list_async_bash",
    label: "List Async Bash",
    description:
      "List your own async_bash jobs: all running, all with an undelivered ending notice, and the newest 20 announced endings, newest first, with the job id that stop_async_bash takes and the log that holds the output.",
    promptSnippet: "list_async_bash() - your own async_bash jobs, with their output logs",
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute() {
      let announced = 0;
      const listed = backgroundJobs().reverse().filter(job => job.state.type !== "ended" || job.state.announced !== "announced" || announced++ < 20).map((job) => ({
        job: job.id, name: job.mode.name, ...(serviceJob(job) ? { service: true } : {}), command: job.command, state: job.state.type === "ended" ? "ended" : jobRunning(job) ? "running" : "ending",
        ...(job.state.type === "ended" ? { end: jobEndText(job.state.end) } : {}),
        startedAt: job.startedAt, log: job.mode.log,
        ...(job.where.type === "routed" ? { runtime: job.where.runtime } : {}),
      }));
      return reply(JSON.stringify(listed), listed);
    },
  });

  pi.registerTool({
    name: "message_agent",
    label: "Message Agent",
    description:
      "Send text to an agent by name, session id, or unique id prefix. message (default) queues for any agent until its current turn ends; to an ended subagent of yours or a recorded peer it resumes that agent in its own session, with its history and its last model and thinking level, and the message is its next turn. A peer stays independent. steer joins the current turn of any agent in your scope. interrupt-and-steer aborts the current turn of any agent in your scope, then starts a new turn with the text.",
    promptSnippet: "message_agent(to, message, mode?) - send a message to another agent in this session",
    parameters: Type.Object(
      {
        to: Type.String({
          description: `Who to message: an agent's exact name, session id, a unique id prefix of at least ${MIN_ID_PREFIX} characters, or an @-mention from the prompt such as @impl (session 9702ddd1). An agent of another pane that sent you a message is addressed as pane_N/<its whole session id>, from the header of its message.`,
        }),
        message: Type.String({ description: "The message text to deliver." }),
        mode: Type.Optional(Type.Union([Type.Literal("message"), Type.Literal("steer"), Type.Literal("interrupt-and-steer")], {
          description: "message queues until the turn ends, and resumes an ended subagent of yours or a recorded peer with its history (default). steer joins the current turn of any agent in your scope. interrupt-and-steer aborts its current turn, then starts a new turn with the text.",
        })),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params) {
      const refuse = (message: string, failure: Extract<AgentOutcome, { ok: false }>['failure'] = 'error', to = params.to) => reply(`could not message ${params.to}: ${message}`, { to, outcome: { ok: false, failure, message } satisfies AgentOutcome });
      if (!params.message) return refuse('the message is empty; nothing sent');
      if (!params.message.isWellFormed()) return refuse('the message is not valid UTF-8');
      if (Buffer.byteLength(params.message, "utf8") > MAX_MESSAGE_BYTES) return refuse(`the message is over ${MAX_MESSAGE_BYTES} bytes`);
      const mode = params.mode ?? "message";
      const delivery = mode === "interrupt-and-steer" ? "interrupt" as const : mode;
      const kind: SendKind = delivery;
      const sender: AgentRef = { name: nameOfAgent(host.self), ...(ownSessionId ? { session: ownSessionId } : {}), ...(pane ? { pane } : {}) };
      const explicit = /^(pane_\d+)\/([0-9A-Za-z_-]{8,64})$/.exec(params.to.replace(/^@/, ""));
      if (explicit?.[1] && explicit[2]) {
        const result = await sendIntent(explicit[1], kind, params.message, { data: sendData({ to: explicit[2] }) });
        const sent = deliveryText(params.to, mode, result);
        const outcome: AgentOutcome = sent.ok ? { ok: true } : { ok: false, failure: isAgentFailure(result.state) ? result.state : 'error', message: 'message' in result ? result.message : sent.text };
        return reply(sent.ok ? sent.text : `could not message ${params.to}: ${sent.text}`, { to: params.to, agent: { name: params.to, session: explicit[2], pane: explicit[1] } satisfies AgentRef, outcome });
      }
      const snapshot = await discovery();
      const resolved = resolveIn(snapshot, normalizeAddress(params.to));
      if ("error" in resolved) return refuse(snapshot.ok || resolved.failure !== "not_found" ? resolved.error : "could not read the layout", resolved.failure);
      let target = resolved.agent;
      const name = agentName(target);
      if (target.self) return reply(`${name} is this agent`, { to: name, outcome: { ok: false, failure: 'error', message: `${name} is this agent` } satisfies AgentOutcome });
      const known = agents().find((c) => c.session === target.id);
      if (target.state === "ended") {
        if (!known || mode !== "message") return refuse(`${name} is no longer running`, 'not_running', name);
        if (known.role === "peer") {
          const restarted = await restartPeer(known, params.message);
          if ("error" in restarted) return refuse(restarted.error, 'error', name);
          if ("placement" in restarted) return reply(`restarted ${name} in pane ${restarted.placement.pane}; ${PEER_RESULT_RULE}`, { to: name, agent: { name, session: known.session, pane: restarted.placement.pane } satisfies AgentRef, outcome: { ok: true } satisfies AgentOutcome });
          target = restarted.running;
        } else {
          markChildWork(known);
          const resumed = await resumeChild(known, params.message);
          if ("error" in resumed) return refuse(resumed.error, 'error', name);
          if (!("running" in resumed)) return reply(`restarted ${name} (session ${known.session}); ${liveRunRule(SPAWN_RESULT_RULE)}`, { to: name, agent: { name, session: known.session } satisfies AgentRef, outcome: { ok: true } satisfies AgentOutcome });
          const live = (await discovery()).all.find((row) => row.id === known.session);
          if (!live) return refuse(`${name} is no longer running`, 'not_running', name);
          target = live;
        }
      }
      if (target.where.type === "process") {
        const recipient = host.find(target.id);
        if (!recipient?.extension) return refuse(`${name} is no longer running`, 'not_running', name);
        if (known?.role === "subagent") markChildWork(known);
        await recipient.extension.receive({ kind: delivery, text: params.message, agent: sender, relation: relationOf(host.self, recipient), ...(routed && !("refusal" in routed) ? { runtime: routed.name } : {}) });
        return reply(`delivered to ${name}`, { to: name, agent: { name, session: target.id } satisfies AgentRef, outcome: { ok: true } satisfies AgentOutcome });
      }
      const data = sendData({});
      const result = await sendIntent(paneOf(target), kind, params.message, data === undefined ? {} : { data });
      const sent = deliveryText(name, mode, result, target.status === "working", true);
      const outcome: AgentOutcome = sent.ok ? { ok: true } : { ok: false, failure: isAgentFailure(result.state) ? result.state : 'error', message: 'message' in result ? result.message : sent.text };
      return reply(sent.ok ? sent.text : `could not message ${params.to}: ${sent.text}`, { to: name, agent: { name, session: target.id, pane: paneOf(target) } satisfies AgentRef, outcome });
    },
  });

  pi.registerTool({
    name: "spawn_agent",
    label: "Spawn Agent",
    description:
      "Start a subagent of this agent, in this process. Resume a saved session or fork a copy of it; fork alone copies this session. Returns the pi session id for later resume_from. Children report by notice and stay alive. A toplevel agent is a pane of its own: an independent peer with no report, notice, depth limit or descendant controls; fork is allowed, but an existing child cannot become a peer.",
    promptSnippet:
      "spawn_agent(task, name, model?, cwd?, resume_from?, fork?, toplevel?, runtime?) - start, resume or copy a subagent; returns its pi session id; toplevel starts an independent peer in a pane of its own, not a child; runtime works in a configured runtime or an ad-hoc runtime of this session",
    promptGuidelines: [
      "A subagent's result arrives on its own as a notice when it finishes; never poll list_agents for it; list_agents lists the agent and stop_agent stops it.",
      "Trust but verify: a child's report says what it intended to do, not what it did - check the diff before relaying success.",
      NOT_THE_USER_RULE,
    ],
    parameters: Type.Object(
      {
        ...(!host.self.parent ? { topic: Type.Optional(Type.String({ description: 'ID or name of the work topic. Work restores an archived topic. Required except with resume_from of your own recorded subagent, which keeps its topic.' })) } : {}),
        task: Type.String({
          description:
            "First task. State the files, changes and required result. Empty only when resuming without fork: starts no turn and owes no report.",
        }),
        name: Type.String({ description: "Agent name, 1 to 64 bytes, no control characters and no slash. Unique among this caller's children; for toplevel, unique among live agents in the session. Resume an ended child with its existing name. A recorded peer stays a peer when resumed." }),
        model: Type.Optional(
          Type.String({
            description:
              'Model as provider/model-id[:thinking]. Default: saved session’s last model and thinking level with resume_from, else caller’s current model and thinking level. A saved session with no model uses the caller’s. Required if neither has a model. Bare aliases are refused; see pi --list-models.',
          }),
        ),
        cwd: Type.Optional(Type.String({ description: "Existing working directory. Default: saved session's directory with resume_from, else caller's. Continue requires its recorded directory; fork can copy into another directory." })),
        resume_from: Type.Optional(Type.String({ description: "Pi session id or unique prefix of at least eight characters. Continuing a live session is refused; fork copies it." })),
        toplevel: Type.Optional(Type.Boolean({ description: "Start an independent peer, with no parent, reports or notices. Depth does not apply. Fork is allowed; an existing child cannot become a peer." })),
        fork: Type.Optional(
          Type.Boolean({
            description:
              "Copy resume_from, or this session when omitted. A copy requires a task. Defaults to false.",
          }),
        ),
        runtime: Type.Optional(
          Type.String({
            description:
              "Run the agent's tools in a configured runtime or an ad-hoc runtime of this session by name. Its pi runs here, so resume_from and fork work; a runtime that runs pi itself refuses them. Omitted: the runtime of the caller.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const refuse = (text: string) => reply(`could not spawn agent: ${text}`, { outcome: { ok: false, failure: "error", message: text } satisfies AgentOutcome });
      if (!ownSessionId) return refuse("this session has no id");
      const name = params.name;
      if (!name) return refuse("name is required");
      const nameError = checkName(name);
      if (nameError) return refuse(nameError);
      const task = params.task.trim().length > 0 ? params.task : "";
      if (!task && (!params.resume_from || params.fork)) return refuse("task is required unless resuming without fork");
      const modelError = validateModel(params.model, ctx.modelRegistry);
      if (modelError) return refuse(modelError);
      let source: { id: string; path: string; cwd: string; model: string | undefined; name: string | undefined } | undefined;
      if (params.resume_from) {
        const wanted = params.resume_from;
        const files = sessionFiles(ctx.sessionManager.getSessionDir());
        const exact = files.filter((file) => file.id === wanted);
        if (!exact.length && wanted.length < MIN_ID_PREFIX) return refuse(`session prefixes need at least ${MIN_ID_PREFIX} characters`);
        const matches = exact.length ? exact : files.filter((file) => file.id.startsWith(wanted));
        if (matches.length !== 1) return refuse(matches.length
          ? `${quote(wanted)} matches several sessions by id: ${matches.slice(0, 5).map((file) => file.id).sort().join(", ")}`
          : `unknown session ${quote(wanted)}`);
        const file = matches[0];
        if (!file) return refuse(`unknown session ${quote(wanted)}`);
        const saved = readSavedSession(file, ctx.modelRegistry);
        if ("error" in saved) return refuse(saved.error);
        source = { ...file, ...saved };
      }
      const model = params.model ?? source?.model ?? callerModel(ctx);
      if (!model) return refuse("caller has no model; specify model");
      const forkFile = params.fork ? source?.path ?? ctx.sessionManager.getSessionFile() : undefined;
      if (params.fork && !forkFile) return refuse("caller has no session file to copy");
      const mode: Plan["mode"] = forkFile ? { kind: "copy", file: forkFile } : source ? { kind: "continue", file: source.path } : { kind: "fresh" };
      const recordedPeer = mode.kind === "continue" && source ? peers().find((p) => p.session === source.id) : undefined;
      const toplevel = !!params.toplevel || !!recordedPeer;
      const runtime = params.runtime ?? recordedPeer?.runtime?.name;
      let childRuntime: ChildRuntime | undefined;
      let runtimeInfo: Api["RuntimeInfo"] | undefined;
      if (runtime && host.facts.runtime) {
        if (runtime !== host.facts.runtime) return refuse(`this agent runs inside runtime ${host.facts.runtime}; its children run there too`);
      } else if (runtime) {
        if (!ko) return refuse("ko is not on PATH");
        const info = await fetchRuntime(host.facts, runtime);
        if ("error" in info) return refuse(info.error);
        runtimeInfo = info;
        childRuntime = { name: info.name, mode: info.koa === "runtime" ? "inside" : "routed" };
        if (childRuntime.mode === "inside" && !toplevel) return refuse(`runtime ${info.name} runs koa inside it: a subagent of this agent cannot go there; use toplevel: true`);
      } else if (routed) {
        if ("refusal" in routed) return refuse(routed.refusal);
        childRuntime = { name: routed.name, mode: "routed" };
      }
      if (childRuntime?.mode === "inside" && (params.resume_from || params.fork)) return refuse("a saved session is a file of this filesystem: resume_from and fork need a runtime whose koa runs on the host");
      const cwd = resolve(ctx.cwd, params.cwd ?? source?.cwd ?? ctx.cwd);
      if (mode.kind === "continue" && source && cwd !== resolve(source.cwd)) return refuse(`a continued session runs in its recorded directory ${source.cwd}; fork copies it into another`);
      let directoryExists = false;
      try { directoryExists = statSync(cwd).isDirectory(); } catch {}
      if (!directoryExists) return refuse(`cwd is not a directory: ${cwd}`);
      const childSession = mode.kind === "continue" && source ? source.id : randomBytes(16).toString("hex");
      const taken = () => refuse(`the name ${quote(name)} is already taken by ${toplevel ? "a live agent in this session" : "one of this session's agents; message it instead"}`);
      return withRestartLock(childSession, async () => {
        const snapshot = await discovery();
        const live = snapshot.all.some((a) => a.id === childSession && a.state === "running") || snapshot.panes.some((p) => p.sessionVar === childSession && !p.dead);
        if (mode.kind === "continue" && live) return refuse(`session ${childSession} is live in this process or in a pane`);
        if (mode.kind === "continue" && !toplevel && host.scope().some(({ agent, relationship }) => agent.id === childSession && relationship !== "own")) return refuse(`session ${childSession} is an ancestor or a relative of this session`);
        const existing = mode.kind === "continue" ? childBySession(childSession) : undefined;
        if (existing && (toplevel || existing.name !== name)) return refuse("resume this child with its existing name and without toplevel");
        if (!host.self.parent && !params.topic && !existing) return refuse('topic is required, except with resume_from of your own recorded subagent\n' + allTopics(host.self.view.topics).map(row => topicLabel(host.self.view.topics, row.id)).join('\n'));
        let topic = existing?.topic;
        const requested = params.topic ?? topic;
        try { if (!host.self.parent && typeof requested === 'string') topic = host.self.view.workTopic(requested, 'resolve'); }
        catch (error) { return refuse(errorText(error)); }
        if (!claimName(name)) return taken();
        try {
          const wanted = name.toLowerCase();
          const holds = toplevel
            ? snapshot.all.some((a) => a.state === "running" && a.name.toLowerCase() === wanted)
            : !existing && (children().some((c) => c.name.toLowerCase() === wanted) || snapshot.all.some((a) => a.relationship === "own" && a.name.toLowerCase() === wanted));
          if (holds || jobNamed(wanted)?.state.type === "running") return taken();
          if (toplevel) {
            if (!ko) return refuse("ko is not on PATH");
            if (!pane) return refuse("this session has no pane");
            if (!snapshot.me) return refuse("could not read the layout");
            const plan: Plan = { name: mode.kind === "continue" ? source?.name : name, session: childSession, model, cwd, runtime: childRuntime, runtimeInfo, task, mode, koSession: snapshot.me.session };
            if (taskTooLarge(task)) return refuse(`the task does not fit the ${MAX_TASK_BYTES} byte limit of a pane variable`);
            const made = await createPane(plan);
            if ("error" in made) return refuse(made.error);
            recordPeer(plan, made.placement);
            if (topic) host.self.view.workStarted(topic);
            const { window, pane: childPane } = made.placement;
            const inRuntime = childRuntime?.name ?? host.facts.runtime;
            return reply(
              `spawned ${name} (session ${childSession}, window ${window}, pane ${childPane}${inRuntime ? `, in runtime ${inRuntime}` : ""})${mode.kind === "copy" ? `, forked from session ${source?.id ?? ownSessionId}` : ""}; session id is what resume_from takes later; ${PEER_RESULT_RULE}`,
              { session: childSession, name, agent: { name, session: childSession, pane: childPane } satisfies AgentRef, window, pane: childPane, fork: mode.kind === "copy", outcome: { ok: true } satisfies AgentOutcome },
            );
          }
          const made = await startChild({ id: childSession, name, cwd, model, runtime: childRuntime?.name, trusted: await trustedCwd(cwd), mode, fork: mode.kind === "copy" }, task, topic);
          if ("error" in made) return refuse(made.error);
          const inRuntime = childRuntime?.name ?? host.facts.runtime;
          return reply(
            `spawned ${name} (session ${childSession}${inRuntime ? `, in runtime ${inRuntime}` : ""})${mode.kind === "copy" ? `, forked from session ${source?.id ?? ownSessionId}` : ""}; session id is what resume_from takes later; ${task ? liveRunRule(SPAWN_RESULT_RULE) : SPAWN_RESULT_RULE}`,
            { session: childSession, name, agent: { name, session: childSession } satisfies AgentRef, fork: mode.kind === "copy", outcome: { ok: true } satisfies AgentOutcome },
          );
        } finally { releaseName(name); }
      });
    },
  });

  pi.registerTool({
    name: "stop_agent",
    label: "Stop Agent",
    description:
      "Stop one agent in your scope: a subagent (with its own subagents), a peer, an ancestor or a pi the user started. A subagent of your process ends at once; another pane's agent is asked to shut down and then its pane is killed. force kills the pane of an agent that is not receiving messages and does not apply to a subagent. The result is the only signal: a subagent you stop sends no ending notice. Stopping an ancestor ends you with it.",
    promptSnippet: "stop_agent(agent, force?) - end one agent in your scope",
    parameters: Type.Object(
      {
        agent: Type.String({
          description: `An address: session id, unique id prefix of at least ${MIN_ID_PREFIX} characters, name, or an @-mention such as @impl (session 9702ddd1).`,
        }),
        force: Type.Optional(
          Type.Boolean({
            description: "For an agent that is not receiving messages, kill its pane without asking it first. Destructive and irreversible.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params) {
      const snapshot = await discovery();
      const resolved = resolveIn(snapshot, normalizeAddress(params.agent));
      if ("error" in resolved) return { ...reply(`${quote(params.agent)}: error: ${resolved.error}`), isError: true };
      const target = resolved.agent;
      const name = agentName(target);
      if (target.self) return { ...reply(`refusing to stop ${name}: it is this agent`), isError: true };
      const child = target.relationship === "own" ? childBySession(target.id) : undefined;
      const reportedText = child ? (childReported(child) ? "; it had reported" : "; it had not reported on its last work") : "";
      if (target.state === "ended") {
        if (target.relationship === "own" && target.where.type === "process") host.records.changed(true);
        return reply(`${name} had already ended: ${target.ended ?? "its pane is gone"}`);
      }
      if (target.where.type === "process") {
        if (params.force) return { ...reply(`${name} runs in this process: force applies to a pane`), isError: true };
        const victim = host.find(target.id);
        if (!victim) return reply(`${name} had already ended`);
        const endsThis = (a: Agent | undefined): boolean => a !== undefined && (a === victim || endsThis(a.parent));
        if (endsThis(host.self)) {
          // Stopping an ancestor ends this agent: its own tool call cannot wait for that.
          setImmediate(() => { void host.stop(victim); });
          return reply(`stopping ${name}; this agent ends with it`);
        }
        await host.stop(victim);
        return reply(`stopped ${name}${reportedText}`);
      }
      if (!params.force && !target.canMessage) {
        return { ...reply(`${name} is not receiving messages; pass force to kill its pane`), isError: true };
      }
      let requestFailure = "";
      if (!params.force) {
        const request = await sendIntent(paneOf(target), "stop", "");
        if (request.state !== "acked" && request.state !== "refused") requestFailure = "message" in request ? request.message : request.state;
      }
      const stopped = await apiCall(host.facts, "POST", `/panes/${paneOf(target)}/stop`, { wait_ms: params.force ? 0 : STOP_WAIT_MS } satisfies Api["StopPane"], STOP_CALL_MS);
      if ("error" in stopped || stopped.status !== 200) {
        const failure = apiError(stopped);
        if (failure.kind === "not_found") return reply(`${name} had already ended: its pane was removed`);
        return { ...reply(`could not stop ${name}: ${failure.message}`), isError: true };
      }
      return reply(`stopped ${name}${reportedText}${requestFailure ? `; the stop request failed: ${requestFailure}` : ""}`);
    },
  });

  pi.registerTool({
    name: "async_bash",
    label: "Async Bash",
    description:
      "Run a shell command in the background, for a command whose result you do not need for your next step - this session keeps working while it runs. Exactly one notice arrives when the command ends, carrying its exit status and a tail of its output. Use service=true for a server that keeps running. Its full output is in the log file; read it meanwhile. With stream=true the new lines arrive in batches. list_async_bash lists it and stop_async_bash stops it. If your next step needs the result and you have nothing else to do meanwhile, use bash with a timeout instead.",
    promptSnippet:
      "async_bash(command, name, stream?, service?) - run a command in the background; a notice with its exit status arrives when it ends, read its output log meanwhile; list_async_bash lists it and stop_async_bash stops it",
    promptGuidelines: [
      "Use async_bash when you can do other work while a command runs, when someone (the user, your parent or a child) may need an answer from you meanwhile, when you start several independent jobs at once, or for a server that keeps running. Once a command is in async_bash, its notice is the only way you learn that it ended: never run `sleep` in bash to wait for it, and never loop over its log. If you have nothing else to do, end your turn; the notice wakes you.",
      "Use async_bash instead of background bash jobs (`nohup`, a trailing `&`, `setsid`, `disown`).",
      "list_async_bash lists an async_bash job and stop_async_bash stops it by its job id.",
      NOT_THE_USER_RULE,
    ],
    parameters: Type.Object(
      {
        ...(!host.self.parent ? { topic: Type.String({ description: 'ID or name of the work topic. Work restores an archived topic.' }) } : {}),
        command: Type.String({
          description:
            'The command to run in the background, as a shell command line (e.g. "make -j8 && ./run"), run through the configured pi shell.',
        }),
        name: Type.String({ description: "A name for the job; it must be unused by this session's running jobs and children. An ended job releases its name." }),
        service: Type.Optional(Type.Boolean({ description: "A process meant to keep running, such as a server; not a build or a test. Does not hold your report. Off by default." })),
        stream: Type.Optional(
          Type.Boolean({
            description:
              "Send the command's output to this session in batches while it runs, instead of only at the end. Off by default.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, _signal, _update, ctx) {
      if (routed && "refusal" in routed) return reply(`could not start background command: ${routed.refusal}`);
      if (!host.self.parent && !params.topic) return { ...reply("topic is required"), isError: true };
      let topic: TopicId | undefined;
      try { if (!host.self.parent && typeof params.topic === 'string') topic = host.self.view.workTopic(params.topic, 'resolve'); }
      catch (error) { return { ...reply(errorText(error)), isError: true }; }
      if (!params.name) return reply("could not start background command: --name is required");
      const nameError = checkName(params.name);
      if (nameError) return reply(`could not start background command: ${nameError}`);
      const taken = `could not start background command: the name ${quote(params.name)} is already taken by one of this session's running jobs or children; choose another name`;
      if (!claimName(params.name)) return reply(taken);
      const controller = new AbortController();
      const abort = (): void => controller.abort(new Error("the tool call"));
      const pending: PendingCall = { type: "async_bash", cancel(reason) { controller.abort(new Error(`session ${reason ?? "shutdown"}`)); } };
      calls.add(pending);
      _signal?.addEventListener("abort", abort, { once: true });
      if (_signal?.aborted) abort();
      const cleanup = (): void => {
        calls.delete(pending);
        _signal?.removeEventListener("abort", abort);
      };
      try {
        const wanted = params.name.toLowerCase();
        if (jobNamed(wanted)?.state.type === "running" || children().some((child) => child.name.toLowerCase() === wanted)) return reply(taken);
        const runtime = routed ? await liveRouted(controller.signal) : undefined;
        const operations = runtime ? bashOperations(runtime) : localExec;
        const job = await new Promise<BackgroundJob>((resolve, reject) => {
          void operations.exec(params.command, runtime?.cwd ?? ctx.cwd, {
            signal: controller.signal, onData: () => {},
            onStart(job) {
              if (topic) fileJob(job, topic);
              cleanup();
              resolve(promoteJob(jobRegistry(), job, { type: "async_bash", stream: !!params.stream, service: !!params.service }, params.name));
            },
          }).catch(reject);
        });
        if (topic) host.self.view.workStarted(topic);
        const progress = params.stream ? "batches of its new lines arrive meanwhile, capped; the log holds its whole output" : "read the log to check its output meanwhile";
        const lifecycle = serviceJob(job)
          ? "it does not hold your report; a notice with its exit status still arrives when it ends"
          : liveRunRule("a notice with its exit status and an output tail arrives when it ends and starts your next turn; you stay alive while it runs, so ending your turn now is safe - do not sleep or poll for it, and end your turn if nothing else is left");
        return reply(`started job ${job.id} (${job.mode.name}); list_async_bash lists it and stop_async_bash stops it; ${lifecycle}; ${progress}; log: ${job.mode.log}`, { job: host.jobs.reference(job), stream: !!params.stream });
      } catch (error) {
        const message = controller.signal.aborted ? `start cancelled by ${errorText(controller.signal.reason)}; no job was started` : errorText(error);
        return { ...reply(`could not start background command: ${message}`), isError: true };
      } finally { cleanup(); releaseName(params.name); }
    },
  });

  pi.registerTool({
    name: "stop_async_bash",
    label: "Stop Async Bash",
    description: "Stop one of your async_bash jobs by job id or name. A name selects a running job, or the newest ended job. Its output stays in its log.",
    promptSnippet: "stop_async_bash(job) - stop one of your async_bash jobs",
    parameters: Type.Object({ job: Type.String({ description: "A job id from list_async_bash or its name." }) }, { additionalProperties: false }),
    async execute(_toolCallId, params) {
      const jobs = backgroundJobs();
      const job = jobs.find((job) => job.id === params.job) ?? jobNamed(params.job);
      if (!job) return { ...reply(`${quote(params.job)}: error: no async_bash job matches`), isError: true };
      if (job.state.type === "ended") return reply(`job ${job.id} (${job.mode.name}) had already ended: ${jobEndText(job.state.end)}; log: ${job.mode.log}`);
      stopJob(job);
      detachJob(job);
      if (!await waitJobs([job], jobRegistry().env)) return reply(`stop requested for job ${job.id} (${job.mode.name}); it still runs; log: ${job.mode.log}`);
      return reply(`stopped job ${job.id} (${job.mode.name});${job.stopping?.discarded ? " processes that left the job's process group may still run;" : ""} log: ${job.mode.log}`);
    },
  });

  const liveRouted = async (signal: AbortSignal | undefined): Promise<Routed> => {
    if (!routed) throw new Error("this session routes no tools");
    if ("refusal" in routed) throw new Error(routed.refusal);
    await routed.ready(signal);
    return routed;
  };

  const route = <D extends Pick<ToolDefinition, "name" | "label" | "description" | "parameters"> & { execute: (...args: never[]) => Promise<unknown> }>(
    local: D,
    execute: (r: Routed, id: string, params: Parameters<D["execute"]>[1], signal: AbortSignal | undefined, onUpdate: Parameters<D["execute"]>[3], context: ExtensionToolContext) => ReturnType<D["execute"]>,
  ): void =>
    pi.registerTool({
      ...local,
      async execute(id: string, params: Parameters<D["execute"]>[1], signal: AbortSignal | undefined, onUpdate: Parameters<D["execute"]>[3], context: ExtensionToolContext) {
        return execute(await liveRouted(signal), id, params, signal, onUpdate, context);
      },
    });

  const registerRouted = (cwd: string): void => {
    route(createBashToolDefinition(cwd), (r, id, params, signal, onUpdate, context) => executeBash(createBashToolDefinition(r.cwd, { operations: handoff(bashOperations(r)), exposeSessionEnvironment: false }), id, params, signal, onUpdate, { ...context, cwd: r.cwd }));
    route(createReadToolDefinition(cwd), async (r, id, params, signal, onUpdate) => createReadTool(r.cwd, { operations: readOperations(r) }).execute(id, { ...params, path: await homed(r, params.path, signal) }, signal, onUpdate));
    route(createWriteToolDefinition(cwd), async (r, id, params, signal, onUpdate) => createWriteTool(r.cwd, { operations: writeOperations(r) }).execute(id, { ...params, path: await homed(r, params.path, signal) }, signal, onUpdate));
    route(createEditToolDefinition(cwd), async (r, id, params, signal, onUpdate) =>
      createEditTool(r.cwd, { operations: { readFile: readOperations(r).readFile, writeFile: writeOperations(r).writeFile, access: async () => {} } }).execute(id, { ...params, path: await homed(r, params.path, signal) }, signal, onUpdate),
    );
    route(createLsToolDefinition(cwd), async (r, id, params, signal, onUpdate) => createLsTool(r.cwd, { operations: lsOperations(r) }).execute(id, { ...params, path: await homed(r, params.path, signal) }, signal, onUpdate));
    route(createFindToolDefinition(cwd), async (r, id, params, signal, onUpdate) => createFindTool(r.cwd, { operations: findOperations(r) }).execute(id, { ...params, path: await homed(r, params.path, signal) }, signal, onUpdate));
    route(createGrepToolDefinition(cwd), async (r, _id, params, signal) => routedGrep(sdk, r, { ...params, path: await homed(r, params.path, signal) }, signal));
  };

  pi.on("user_bash", async () => {
    if (!routed) return { operations: localExec };
    const r = await liveRouted(undefined);
    const operations = bashOperations(r);
    return { operations: { exec: (command, _hostCwd, options) => operations.exec(command, r.cwd, options) } };
  });

  const runtimeText = (r: Routed): string => {
    const others = pi.getAllTools().map((tool) => tool.name).filter((name) => !ROUTED_TOOLS.includes(name));
    return `The tools ${ROUTED_TOOLS.join(", ")} and the user's ! commands run in runtime ${r.name}, at ${r.cwd}. Every other tool${others.length ? ` (${others.join(", ")})` : ""} runs on the host, at ${r.hostCwd}, not in the runtime.`;
  };

  pi.on("resources_discover", () => {
    if (offersSkill()) return { skillPaths: [host.skillPath] };
  });

  pi.on('context', event => {
    if (host.self.parent) return;
    const topics = host.self.view.topics, keptUsers = new Map<number, number>(), keptDeliveries = new Map<number, number>();
    const deliveries = new Map<typeof event.messages[number], NonNullable<ReturnType<typeof agentDetails>>>();
    for (const message of event.messages) {
      const at = message.timestamp;
      if (message.role === 'user') keptUsers.set(at, (keptUsers.get(at) ?? 0) + 1);
      else if (message.role === 'custom' && message.display) {
        const details = agentDetails(message.details);
        if (details) { deliveries.set(message, details); keptDeliveries.set(at, (keptDeliveries.get(at) ?? 0) + 1); }
      }
    }
    const users = new Map([...keptUsers].map(([at, count]) => [at, Math.max(0, userCount(topics, at) - count)]));
    const delivered = new Map([...keptDeliveries].map(([at, count]) => [at, Math.max(0, deliveryCount(topics, at) - count)]));
    const nextIndex = (indices: Map<number, number>, at: number) => {
      const index = indices.get(at) ?? 0;
      indices.set(at, index + 1);
      return index;
    };
    return { messages: event.messages.flatMap(message => {
      let topic: TopicId | undefined, spoken: true | undefined;
      if (message.role === 'user') {
        const key = { type: 'user' as const, at: message.timestamp, index: nextIndex(users, message.timestamp) };
        topic = messageTopic(topics, key); spoken = spokenMessage(topics, key);
      } else if (message.role === 'custom') {
        const details = deliveries.get(message);
        if (details) {
          const index = nextIndex(delivered, message.timestamp);
          topic = details.topic ?? messageTopic(topics, { type: 'delivery', at: message.timestamp, index });
        } else topic = isRecord(message.details) ? parseTopicId(message.details.topic) : undefined;
      }
      return topic ? [{ role: 'custom' as const, customType: 'koa.topic-label', content: '[' + topicLabel(topics, topic) + (spoken ? ' (spoken)' : '') + ']', display: false, timestamp: message.timestamp }, message] : [message];
    }) };
  });

  pi.on("before_agent_start", async (event) => {
    event.systemPromptOptions.promptGuidelines.push(NEVER_SLEEP_RULE);
    if (!host.self.parent) event.systemPromptOptions.promptGuidelines.push('You talk to the user in a chat with topics, as Zulip has. A topic is one line of work, and the user reads one topic at a time. The user sees only what you post with post_message(topic, message). Your plain text is not a message: the user finds it only as an "output" step when they open your work, so never put an answer, a question or a result there. A hidden line [topic ID: NAME] stands before each message of the user, and before each report of a subagent and each notice of a job, and names its topic. A new input can arrive before it gets its topic. If it has no topic line yet, choose the topic of your answer. A message marked (spoken) is a transcript of the user\'s speech and can have wrong words: when its meaning is not clear, or before an action that cannot be undone, ask first. Input can arrive from any topic while you work. Decide for each thing you have to say which topic it belongs to, and post it there; you can post several messages into different topics in one turn. Answer the user\'s message in its topic. Give a topic by its ID or by its name; list_topics lists the topics. A name that no topic has makes a new topic, so use one only for a new subject. A post or work in an archived topic restores it. Post when you have something for the user: an answer, a question, a result, or a short note before long work. A turn that has nothing for the user needs no post. Put a question for the user at the end of a post, and make that post your last post of the turn. After your last post, end the turn with no more text. Give spawn_agent and async_bash the topic of the work, so that their reports and notices come back with it. Use one subagent for one topic; for work in another topic, spawn a new subagent. A subagent has no topics and cannot post: you post what the user must know from its report.');
    if (host.pathEditor) event.systemPromptOptions.promptGuidelines.push(PATH_LINK_RULE);
    if (offersSkill()) event.systemPromptOptions.promptGuidelines.push(KO_SKILL_RULE);
    if (host.self.parent) event.systemPromptOptions.promptGuidelines.push(SUBAGENT_INSTRUCTION);
    if (!routed || "refusal" in routed) return;
    const r = routed;
    try {
      await r.ready();
    } catch (error) {
      session?.ui?.notify(errorText(error), "error");
      return;
    }
    const options = event.systemPromptOptions;
    options.cwd = r.cwd;
    options.contextFiles = [...options.contextFiles.filter((file) => resolve(dirname(file.path)) === resolve(getAgentDir())), ...r.contextFiles];
    options.sections.runtime = runtimeText(r);
  });

  const startRouted = async (ctx: ExtensionContext): Promise<void> => {
    routed = null;
    const flag = pi.getFlag("runtime");
    const name = !host.facts.runtime && typeof flag === "string" ? flag : "";
    if (!name) return;
    registerRouted(ctx.cwd);
    const refuse = (message: string): void => {
      routed = { refusal: message };
      ctx.ui?.notify(message, "error");
    };
    if (!ko) return refuse(`runtime ${name}: ko is not on PATH`);
    const info = await fetchRuntime(host.facts, name);
    if ("error" in info) return refuse(info.error);
    if (info.koa === "runtime") return refuse(`runtime ${name} runs koa inside it: start koa in a pane of that runtime`);
    const found = mapHostPath(info.paths, ctx.cwd) ?? info.cwd;
    const program = ko;
    let facts: Promise<Facts> | undefined;
    let attempt: Promise<void> | undefined;
    const r: Routed = { name, ko: program, env, hostCwd: ctx.cwd, paths: info.paths, facts: () => (facts ??= probeFacts(program, name, env)), cwd: found ?? "", contextFiles: [], ready: (signal) => abortable((attempt ??= load()), signal) };
    const announce = (): void => ctx.ui?.notify(runtimeText(r), "info");
    const load = async (): Promise<void> => {
      try {
        const started = await readRuntimeContext(program, name, env, found);
        r.cwd = started.cwd;
        r.contextFiles = started.contextFiles;
        if (found === undefined) {
          announce();
          await markRouted();
        }
      } catch (error) {
        const message = `runtime ${name}: ${errorText(error)}`;
        if (found === undefined) {
          attempt = undefined;
          throw new Error(message);
        }
        ctx.ui?.notify(`${message}; its context files are not read`, "warning");
      }
    };
    routed = r;
    if (found !== undefined) announce();
    void r.ready().catch((error: unknown) => ctx.ui?.notify(errorText(error), "error"));
  };

  const markRouted = async (): Promise<void> => {
    if (active && routed && !("refusal" in routed) && routed.cwd) await writeVars([[VAR_RUNTIME, { name: routed.name, cwd: routed.cwd }], [VAR_KO_RUNTIME, routed.name]]);
  };

  // ---- the session ----

  let startup: NodeJS.Immediate | undefined;
  let starting: Promise<void> | undefined;
  let startupCancelled = false;

  pi.on("session_start", async (_event, ctx) => {
    let completionReady = false;
    setCompletionContext(async signal => {
      const current = session;
      if (!completionReady || !current || current !== ctx || signal.aborted) return { type: "unavailable" };
      const r = routed ? await liveRouted(signal) : undefined;
      if (signal.aborted || session !== current) return { type: "unavailable" };
      return r ? { type: "runtime", name: r.name, cwd: toRuntime(r, r.cwd) } : { type: "host", cwd: current.cwd };
    });
    ko = host.facts.insideKo ? host.facts.ko : null;
    session = ctx;
    ownSessionId = ctx.sessionManager.getSessionId() || null;
    registry = newRegistry();
    pane = host.facts.pane;
    recordsPeers = !host.self.parent && !host.facts.runtime;
    if (isRoot()) host.exit = unsetVarsSync;
    written.clear();
    ending = { kind: "ended", text: "" };
    settled = true;
    turnEndedByControl = false;
    userReply = 'none';

    const stopped = () => startupCancelled || host.self.stopping || session !== ctx;
    await startRouted(ctx);
    if (stopped()) return;
    completionReady = true;
    active = !!(ctx.hasUI && ownSessionId && ko && pane);
    varsStopped = false;
    if (active) {
      await writeVars([
        [VAR_SESSION, ownSessionId ?? ""],
        [VAR_NAME, pi.getSessionName() ?? ""],
      ]);
      if (stopped()) return;
      await markRouted();
      if (stopped()) return;
      startPeerClient();
    }
    host.jobs.registry.session = ownSessionId ?? "";
    host.jobs.finishWorking();
    host.jobs.drain();
    registerLocalBash(ctx);
    if (!active) return;
    // Pi 1.5.0 subscribes interactive status after session_start returns.
    const start = () => {
      if (stopped()) return;
      startup = setImmediate(() => {
        startup = undefined;
        starting = deliverTask().catch((error: unknown) => ctx.ui.notify(errorText(error), "error"));
      });
    };
    if (host.afterModelSelection) host.afterModelSelection(start);
    else start();
  });

  pi.on("session_info_changed", async () => {
    await writeVars([[VAR_NAME, pi.getSessionName() ?? ""]]);
  });

  const running = (): void => {
    host.jobs.working = true;
    beginWork();
  };
  pi.on("agent_start", () => {
    workStarted();
    running();
  });
  pi.on("turn_start", running);
  pi.on("tool_execution_start", running);
  pi.on("tool_call", running);
  pi.on("turn_end", async (event) => {
    if (event?.toolResults?.length) { host.jobs.flushStreams(); return; }
    if (event.message.role !== "assistant" || event.message.stopReason !== "stop" || event.message.content.some(part => part.type === "toolCall")) return;
    ending = { kind: "ended", text: contentText(event.message.content, "") };
    if (queuedInput.length > 0) await reportIfPending();
  });

  pi.on("agent_end", (event) => {
    host.jobs.finishWorking();
    const assistants = (event?.messages ?? []).filter((m) => m?.role === "assistant");
    const last = assistants[assistants.length - 1];
    if (!last) {
      ending = { kind: "ended", text: "" };
      return;
    }
    const text = contentText(last.content, "");
    ending =
      last.stopReason === "error"
        ? { kind: "error", text: last.errorMessage || "no error message given", notified: false, id: mintId() }
        : last.stopReason === "aborted"
          ? { kind: "aborted" }
          : { kind: "ended", text };
  });

  const reportIfPending = async (): Promise<void> => {
    const parent = host.self.parent?.extension;
    if (!parent || !ownSessionId || host.self.stopping) return;
    if (turnEndedByControl) return;
    if (ending.kind === "aborted") return;
    const self: AgentRef = { name: nameOfAgent(host.self), session: ownSessionId };
    if (ending.kind === "error") {
      if (ending.notified) return;
      ending.notified = true;
      await parent.receive({ kind: "notice", text: `subagent stopped on an error: ${trimErrorMessage(ending.text)}\nmessage it to retry, or stop_agent to end it`, agent: self });
      return;
    }
    const prior = parent.childState(ownSessionId);
    if (prior.text === undefined && prior.reported) return;
    const last = ending.kind === "ended" ? ending.text : "";
    const text = utf8Prefix(last || `subagent ${quote(self.name)} ended its turn with no message`, MAX_MESSAGE_BYTES);
    if (prior.text !== undefined && (!last || text === prior.text)) return;
    const generation = workGeneration;
    if (ownLiveWork()) return;
    if (turnEndedByControl || generation !== workGeneration || parent.childState(ownSessionId).text !== prior.text) return;
    parent.receiveReport({ session: ownSessionId, name: self.name }, text, queuedInput.some(input => input.work));
  };

  pi.on("agent_settled", async (event: { aborted?: boolean }, ctx: { isIdle(): boolean }) => {
    if (!ctx.isIdle()) return;
    if (!event?.aborted) queuedInput.length = 0;
    host.jobs.finishWorking();
    host.jobs.drain();
    settled = true;
    if (event?.aborted) ending = { kind: "aborted" };
    const remind = userReply === 'needed' && ending.kind === 'ended' && !turnEndedByControl && !host.self.stopping;
    userReply = 'none';
    if (remind) host.deliver({ type: 'custom', mode: 'followUp', message: {
      customType: 'koa.post-reminder', display: false,
      content: "You ended your turn without post_message after the user's message. The user sees only posts: post your answer in the user's topic now.",
    } }, () => {});
    for (const held of interrupted.splice(0)) deliverMessage(held);
    await reportIfPending();
  });

  pi.on("session_shutdown", async (event?: { reason?: ShutdownReason }) => {
    setCompletionContext();
    startupCancelled = true;
    stopPeerClient();
    pendingPeers.clear();
    clearImmediate(startup);
    await starting;
    await stopVars();
    const reason = event?.reason;
    if (reason === "reload") for (const call of [...calls]) {
      if (call.type === "bash") call.move("reload");
      else call.cancel(reason);
    }
    if (reason === "reload") host.jobs.detach();
    else {
      for (const call of calls) call.cancel(reason);
      if (reason === "new" || reason === "resume" || reason === "fork") await host.stopDescendants();
      host.jobs.registry.stopAll();
      await waitJobs([...host.jobs.registry.jobs.values()], host.jobs.registry.env);
      if (active && isRoot()) await unsetVars();
    }
    host.exit = undefined;
    await host.records.drain();
    host.extension = undefined;
    active = false;
    session = null;
  });

  host.extension = {
    jobEnded: () => { if (settled) void reportIfPending().catch((error: unknown) => session?.ui?.notify(errorText(error), "error")); },
    completionContext, receive, childState, owedWork, childTopic: (child: string) => childTopic(child), scope: async (maxAgeMs, ended = false) => { const { ok, rows } = await discovery(maxAgeMs, !ended); return { ok, rows }; }, paneScopeLive: () => paneScopeLive, jobNotice: (text, details, outcome) => deliverNotice(text, details, outcome), jobStream,
    chatMessage: (text, spoken) => {
      if (userReply !== 'none' || spoken || !/^[!/]/.test(text.trimStart())) userReply = 'needed';
    },
    markWork: (child) => { const known = childBySession(child); if (known) markChildWork(known); },
    receiveReport: (child, text, interim) => {
      append(ENTRY_REPORT, { child: child.session, name: child.name, text, interim });
      deliverNotice(reportNotice(child, text), { inbound: { form: 'report', relation: 'child' }, agent: childRef(child), body: text, ...(childTopic(child.session) ? { topic: childTopic(child.session) } : {}) }, () => {});
    },
    markEnded: (child, cause) => append(ENTRY_ENDED, { child, cause }),
  } satisfies Extension;
};
