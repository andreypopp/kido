import { createHash } from 'node:crypto';
import { access, open, readdir, rmdir, stat } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join } from 'node:path';
import timers from 'node:timers/promises';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { BashOperations } from '@earendil-works/pi-coding-agent';
import { defineDoc, defineExtension, defineTool, GenerationTask, hook, type ConversationId, type Extension, type ToolExecutionApi, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { bool, obj, opt, str } from '@earendil-works/pi-schema';
import { checkName, noticeHeader, NOT_THE_USER_RULE, quote, SUBAGENT_RESULT_RULE } from './koa-agent.ts';
import type { AttachRun, CloseReason, Input, QuitMarks, Run, RunEnd, Session, StartRun } from './koa-contract.ts';
import { runDir } from './koa-job-run.ts';
import type { Sdk } from './koa-sdk.ts';
import { isClosing } from './koa-session.ts';
import { conversationOf } from './koa-store.ts';
import { jobEndText, parseTopicId, type JobEnd, type JobPlace, type JobRef, type JobSnapshot, type NoticeDetails, type StreamDetails, type TopicId } from './records.ts';
import { envMs } from './runtime-exec.ts';
import { cleanLine } from './line.ts';
import { errorText, utf8Suffix } from './text.ts';

type JobRecord = {
  name: string; command: string; topic?: string; dir: string; runtime?: string; startedAt: number;
  origin: 'async_bash' | 'bash'; service: boolean; stream: boolean; timeoutMs?: number;
  read: number;                                         // the byte of the log up to which the stream is delivered
  stop?: 'pending-user' | 'user' | 'silent';
  end?: JobEnd;
  announced: boolean;
  quit?: true;                                          // a quit of koa stopped it, and the next open tells the owner
  batch?: number;                                       // the end of the stream batch that is being sent
  endedAt?: number;
  size?: number;                                        // the end of its own output in the log
};
type Log = { log: string; logged: number; complete: number; tail: Buffer };   // complete: the end of its last whole line
export type BackgroundJob = JobRecord & Log & { readonly id: string };
export type UserCommand = { id: string; command: string; data: JsonValue };
type StoredJobRecord = Omit<JobRecord, 'stop'> & { stop?: JobRecord['stop'] | { type: 'stopped' } };
type State = { jobs: Record<string, StoredJobRecord>; commands: Record<string, Omit<UserCommand, 'id'> & { startedAt: number; stop?: true }> };

type BashOutcome = Awaited<ReturnType<Sdk['executeBashWithOperations']>>;

export type JobSink = {
  submit(input: Input): ReturnType<Session['submit']>;
  workTopic(ref: string): Promise<TopicId>;
  workStarted(topic: TopicId): Promise<void>;
  movedTopic(command: string, chosen: (topic: TopicId) => void): Promise<TopicId | undefined>;
  fileJob(job: string, topic: TopicId): Promise<void>;
  nameTaken(name: string): boolean;
  jobEnded(): void;
};

export type JobsOptions = {
  library: Pick<Sdk, 'pi' | 'executeBashWithOperations'>;
  root: boolean; bash: boolean;
  env: NodeJS.ProcessEnv; place: JobPlace; runtime: string | undefined;
  startRun: StartRun; attachRun: AttachRun;
  runDir(id: string): string;
  shellRun(command: string): Promise<Omit<Parameters<StartRun>[0], 'dir'>>;
  commandPrefix(): string | undefined;
  sink(): JobSink | undefined;
  path(job: BackgroundJob): string;
  view: { output(job: BackgroundJob): void; changed(job: BackgroundJob): void } | undefined;
  changed(): void;
  warning(error: unknown): void;
};

export type Jobs = {
  readonly extension: Extension;
  readonly jobs: ReadonlyMap<string, BackgroundJob>;
  readonly selectable: boolean;
  attach(session: Session): Promise<void>;
  halt(reason: CloseReason): Promise<void>;   // stores and sends the stop of each command; the supervisor kills it also when koa is gone
  close(reason: CloseReason): Promise<void>;
  runningJobs(): BackgroundJob[];
  running(name: string): boolean;
  liveWork(): boolean;
  job(key: string): BackgroundJob | undefined;
  closeJob(job: BackgroundJob): Promise<void>;
  reference(job: BackgroundJob): JobRef;
  snapshot(job: BackgroundJob): JobSnapshot;
  command(plan: UserCommand & { signal: AbortSignal; onData(text: string): void }): Promise<BashOutcome | undefined>;
  // A command that an earlier koa stored but did not start is never started.
  commands(): readonly (UserCommand & { started: boolean })[];
  commandDone(id: string): Promise<void>;
};

const JobsState = defineDoc<State>({
  kind: 'koa.jobs', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ jobs: {}, commands: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 100,
});

const TAIL_BYTES = 4000;
const HELD_BYTES = 64 * 1024;
const READ_BYTES = 256 * 1024;
const MAX_ENDED = 20;
export const QUIT_KILL_MS = 2000;                              // koa itself has 5 s for its end
const KILLED_MS = 5000;                                 // a busy machine can take seconds to end a killed process
const MAX_TITLE_BYTES = 192;
const MAX_TOLD_COMMAND_BYTES = 120;
const OPEN_WAIT_MS = 1000;
const READ_WAIT_MS = 2000;
const RETRIES = [1, 2, 6, 12], RETRY_LIMIT = 120;         // times KO_JOB_RETRY_MS
const KEEP_RUNS_MS = 7 * 24 * 60 * 60 * 1000;
const LOST = 'This command was interrupted and may still run. Check before you run it again.';

const reply = (text: string, details?: JsonValue): ToolExecutionResult => ({ output: [{ type: 'text', text }], ...(details === undefined ? {} : { details }) });
const refuse = (text: string): ToolExecutionResult => ({ ...reply(text), isError: true });

async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>(resolve => { timer = setTimeout(resolve, ms, false); });
  try { return await Promise.race([work.then(() => true), late]); } finally { clearTimeout(timer); }
}

function validateTimeout(timeout: number | undefined): void {
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2147483647)) throw new Error('Invalid timeout: must be a finite positive number of seconds within the timer limit');
}

// The Linux numbers: a runtime reports a signal by name.
const LINUX_SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15 };

function exitCode(end: Extract<RunEnd, { type: 'exit' | 'signal' }>, routed: boolean): number | null {
  if (end.type === 'exit') return end.code;
  const signal = Object.entries(routed ? LINUX_SIGNALS : os.constants.signals).find(([name]) => name === end.signal)?.[1];
  return signal === undefined ? null : 128 + signal;
}

// Output text for the model: escape sequences gone; a carriage return that is
// not followed by a line feed starts the line over.
type SplitState = { mode: 'text' | 'esc' | 'intermediate' | 'csi' | 'string' | 'string-esc'; line: string; cr: boolean };

export const newSplit = (): SplitState => ({ mode: 'text', line: '', cr: false });

export function splitLines(state: SplitState, text: string): string[] {
  const lines: string[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    switch (state.mode) {
      case 'esc':
        if (ch === '[') state.mode = 'csi';
        else if (ch === ']' || ch === 'P' || ch === 'X' || ch === '^' || ch === '_') state.mode = 'string';
        else if (code >= 0x20 && code <= 0x2f) state.mode = 'intermediate';
        else state.mode = 'text';
        continue;
      case 'intermediate':
        if (code < 0x20 || code > 0x2f) state.mode = 'text';
        continue;
      case 'csi':
        if (code >= 0x40 && code <= 0x7e) state.mode = 'text';
        continue;
      case 'string':
        if (ch === '\x07' || ch === '\x9c') state.mode = 'text';
        else if (ch === '\x1b') state.mode = 'string-esc';
        continue;
      case 'string-esc':
        state.mode = ch === '\\' ? 'text' : 'string';
        continue;
      case 'text':
        break;
    }
    if (ch === '\x1b') { state.mode = 'esc'; continue; }
    if (ch === '\x9b') { state.mode = 'csi'; continue; }
    if (state.cr) {
      state.cr = false;
      if (ch !== '\n') state.line = '';
    }
    if (ch === '\r') state.cr = true;
    else if (ch === '\n') {
      lines.push(state.line);
      state.line = '';
    } else if (ch === '\t' || code >= 0x20) state.line += ch;
  }
  return lines;
}

type Library = JobsOptions['library']['pi'];

export function streamBatch(truncateTail: Library['truncateTail'], lines: string[], log: string, alreadyDropped = 0, cut = false) {
  const tail = truncateTail(lines.join('\n'));
  const omitted = tail.totalLines - tail.outputLines + alreadyDropped;
  const notes: string[] = [];
  if (omitted > 0) notes.push(`... ${omitted} lines omitted (log: ${log})`);
  if (cut || tail.lastLinePartial) notes.push(`... long lines were truncated (log: ${log})`);
  return { content: [...notes, tail.content].join('\n'), batch: tail.content, omitted, cut: cut || tail.lastLinePartial };
}

async function readRange(path: string, from: number, to: () => number, onBytes: (bytes: Buffer) => void): Promise<void> {
  if (from >= to()) return;
  const file = await open(path);
  try {
    for (let at = from; at < to();) {
      const { bytesRead, buffer } = await file.read(Buffer.alloc(Math.min(READ_BYTES, to() - at)), 0, null, at);
      if (bytesRead === 0) return;
      at += bytesRead;
      onBytes(buffer.subarray(0, bytesRead));
    }
  } finally { await file.close(); }
}

async function readBatch(library: Library, path: string, from: number, to: number) {
  const split = newSplit(), decoder = new TextDecoder();
  let lines: string[] = [], dropped = 0, cut = false;
  const suffix = (line: string): string => {
    if (Buffer.byteLength(line) > HELD_BYTES) cut = true;
    return utf8Suffix(line, HELD_BYTES);
  };
  await readRange(path, from, () => to, bytes => {
    lines.push(...splitLines(split, decoder.decode(bytes, { stream: true })));
    split.line = suffix(split.line);
    let held = 0, first = lines.length;
    while (first > 0 && lines.length - first < library.DEFAULT_MAX_LINES && (held += Buffer.byteLength(lines[first - 1] ?? '') + 1) <= HELD_BYTES) first--;
    if (first === lines.length && first > 0) lines[--first] = suffix(lines[first] ?? '');
    dropped += first;
    lines = lines.slice(first);
  });
  if (split.line) lines.push(split.line);
  return lines.length ? streamBatch(library.truncateTail, lines, path, dropped, cut) : undefined;
}

function take(log: Log, bytes: Buffer): void {
  log.tail = Buffer.concat([log.tail.subarray(Math.max(0, log.tail.length + bytes.length - HELD_BYTES)), bytes.subarray(-HELD_BYTES)]);
  const newline = bytes.lastIndexOf(0x0a);
  if (newline >= 0) log.complete = log.logged + newline + 1;
  log.logged += bytes.length;
}

// Reads a log as it grows. present() reads up to its size now. drain() is the last read: a process that the command left can still write.
function follow(run: Run, log: Log, onBytes: (bytes: Buffer) => void): { present(): Promise<void>; drain(): Promise<void> } {
  let size = log.logged, line = Promise.resolve();
  const grow = (bytes: number): void => {
    size = bytes;
    line = line.then(() => readRange(run.log, log.logged, () => size, bytes => { take(log, bytes); onBytes(bytes); })).catch(() => {});
  };
  const off = run.onLog(grow);
  const present = async (): Promise<void> => {
    const found = await stat(run.log).catch(() => undefined);
    if (found) grow(found.size);
    await line;
  };
  return { present, drain() { off(); return present(); } };
}

const removable = (startedAt: number): boolean => Date.now() - startedAt >= KEEP_RUNS_MS;
const jobTail = (job: Log): string => utf8Suffix(splitLines(newSplit(), job.tail.subarray(-4 * TAIL_BYTES).toString('utf8') + '\n').join('\n'), TAIL_BYTES);

class Moved extends Error {
  readonly job: BackgroundJob;
  constructor(job: BackgroundJob) { super('moved to a job'); this.job = job; }
}
class Detached extends Error {}
class Interrupted extends Error { constructor(message = LOST) { super(message); } }

export function createJobs(options: JobsOptions): Jobs {
  const { env, runtime, root, library } = options, { pi } = library;
  const jobs = new Map<string, BackgroundJob>();
  type Held = { run: Run; closed: Promise<void>; timer: NodeJS.Timeout | undefined; lastBatch: number };
  const held = new Map<string, Held>();
  const commands = new Map<string, UserCommand & { started: boolean; stop?: true }>();
  type Shell = { run: Promise<Run | undefined> | undefined; seeking: boolean; left: boolean; leave(): void; done: Promise<void>; abort: AbortController };
  const shells = new Map<string, Shell>();
  const claims = new Set<string>(), over = new AbortController();
  const retryMs = envMs(env, 'KO_JOB_RETRY_MS', 5000);
  let graceMs = envMs(env, 'KO_JOB_KILL_MS', 5000), halted: CloseReason | undefined, moves = false;   // moves: the next koa runs a call that failed at the close again
  const interval = (): number => envMs(env, 'KO_STREAM_INTERVAL_MS', 5000);
  let session: Session | undefined, conversation: ConversationId | undefined, working = false, closing = false;

  const queue = () => {
    let line = Promise.resolve();
    return (work: () => Promise<void>): Promise<void> => {
      const next = line.then(work);
      line = next.catch(() => {});
      return next;
    };
  };
  const lifecycle = queue(), deliver = queue();
  const warn = (error: unknown): void => { if (!closing) options.warning(error); };
  const commit = async (change: (state: State) => void): Promise<void> => {
    if (!session || conversation === undefined) throw new Error('the session has not started');
    const at = conversation;
    await session.harness.commit(async tx => { change(await tx.doc(JobsState, at)); }, BACKGROUND_CONTEXT);
  };
  const edit = async (job: BackgroundJob, change: (record: StoredJobRecord) => void): Promise<void> => {
    await commit(({ jobs }) => { const record = jobs[job.id]; if (record) change(record); });
    change(job);
  };

  const topicOf = (job: BackgroundJob): { topic?: TopicId } => { const topic = parseTopicId(job.topic); return topic ? { topic } : {}; };
  const reference = ({ id, name, service, log, command, startedAt, ...job }: BackgroundJob): JobRef => ({ id, name, service, log, command, startedAt, place: job.runtime ? { type: 'runtime', name: job.runtime } : options.place });
  const changed = (job: BackgroundJob): void => { options.view?.changed(job); options.changed(); };
  const running = (): BackgroundJob[] => [...jobs.values()].filter(job => job.end === undefined);
  const jobNamed = (wanted: string): BackgroundJob | undefined => {
    const matches = [...jobs.values()].reverse().filter(job => job.name.toLowerCase() === wanted.toLowerCase());
    return matches.find(job => job.end === undefined) ?? matches[0];
  };

  // ---- delivery: batches of a stream, then the ends in their order ----

  const sendStream = async (job: BackgroundJob, sink: JobSink, last: number): Promise<void> => {
    for (const to of job.batch === undefined ? [last] : [job.batch, last]) {
      if (to <= job.read) continue;
      if (job.batch !== to) await edit(job, record => { record.batch = to; });
      const body = await readBatch(pi, job.log, job.read, to);
      if (job.stop || job.end?.type === 'stopped') return;
      if (body) await sink.submit({
        id: `job:${job.id}:${to}`, mode: 'steer', type: 'custom', customType: 'ko-stream', display: true, ...topicOf(job),
        content: `job ${JSON.stringify(job.name)} output (job ${job.id})\n${body.content}`,
        details: { ...topicOf(job), from: job.name, job: reference(job), batch: body.batch, omitted: body.omitted, cut: body.cut } satisfies StreamDetails,
      });
      await edit(job, record => { record.read = to; delete record.batch; });
    }
  };
  const announce = (): Promise<void> => deliver(async () => {
    const pending = [...jobs.values()].flatMap(job => job.end && !job.announced ? [{ job, end: job.end }] : []);
    for (const { job, end } of pending) {
      const sink = options.sink();
      if (closing || halted || !sink) return;
      if (job.stream && end.type !== 'stopped') await sendStream(job, sink, job.logged);
      const tail = jobTail(job);
      const outcome = end.type === 'stopped' ? 'The user stopped this job. Do not restart it unless the user asks.'
        : `${jobEndText(end)}\n--- last ${TAIL_BYTES} bytes of its output ---\n${tail}`;
      await sink.submit({
        id: `job:${job.id}:end`, mode: 'steer', type: 'custom', customType: 'ko-notice', display: true, ...topicOf(job),
        content: `${noticeHeader(job.name)}\njob ${quote(job.name)} (${job.id}) ${outcome}\nlog: ${job.log}`,
        details: { from: job.name, kind: 'job', job: { ...reference(job), end }, tail, ...topicOf(job) } satisfies NoticeDetails,
      });
      await edit(job, record => { record.announced = true; });
      options.changed();
      const old = [...jobs.values()].filter(({ end, announced }) => end !== undefined && announced).slice(0, -MAX_ENDED);
      if (!old.length) continue;
      await commit(state => { for (const { id } of old) delete state.jobs[id]; });
      for (const { id } of old) jobs.delete(id);
    }
  });
  const untilDue = ({ lastBatch }: Held): number => lastBatch + interval() - performance.now();
  const waits = (job: BackgroundJob): boolean => job.stream && job.end === undefined && job.stop === undefined && job.complete > job.read;
  const flush = async (job: BackgroundJob, one: Held): Promise<void> => {
    clearTimeout(one.timer);
    one.timer = undefined;
    one.lastBatch = performance.now();
    try {
      await deliver(async () => {
        const sink = options.sink();
        if (!closing && sink && waits(job)) await sendStream(job, sink, job.complete);
      });
    } catch (error) { warn(error); }
    schedule(job);
  };
  const schedule = (job: BackgroundJob): void => {
    const one = held.get(job.id);
    if (!one || one.timer || working || closing || !waits(job)) return;
    one.timer = setTimeout(() => {
      one.timer = undefined;
      if (!working) void flush(job, one);
    }, Math.max(0, untilDue(one)));
    one.timer.unref();
  };

  // ---- the life of a job ----

  const endOf = (job: BackgroundJob, end: RunEnd): JobEnd => {
    if ((job.stop === 'user' || job.stop === 'silent') && end.type !== 'lost') return { type: 'stopped' };
    switch (end.type) {
      case 'timeout': return { type: 'timeout', seconds: (job.timeoutMs ?? 0) / 1000 };
      case 'lost': return { type: 'failed', message: LOST };
      default: return end;
    }
  };
  const finish = async (job: BackgroundJob, end: RunEnd): Promise<void> => {
    clearTimeout(held.get(job.id)?.timer);
    if (job.end === undefined) {
      const ended = endOf(job, end);
      const silent = ended.type === 'stopped' && job.stop === 'silent', at = Date.now(), size = job.logged;
      await edit(job, record => {
        record.end = ended;
        record.endedAt = at;
        record.size = size;
        delete record.stop;
        if (silent) record.announced = true;
      });
      jobs.delete(job.id);
      jobs.set(job.id, job);
      changed(job);
      if (silent) options.sink()?.jobEnded();
    }
    held.delete(job.id);
  };
  const watch = (job: BackgroundJob, run: Run, drain: () => Promise<void>): void => {
    const closed = run.ended.then(async end => {
      await drain();
      await lifecycle(() => finish(job, end));
    });
    held.set(job.id, { run, closed, timer: undefined, lastBatch: performance.now() });
    void closed.then(announce).catch(warn);
  };
  const grown = (job: BackgroundJob): void => { options.view?.output(job); schedule(job); };
  const add = async (id: string, run: Run, log: Log, drain: () => Promise<void>, facts: Pick<JobRecord, 'name' | 'command' | 'startedAt' | 'origin' | 'service' | 'stream' | 'topic' | 'timeoutMs'>): Promise<BackgroundJob> => {
    const { topic, timeoutMs, ...rest } = facts;
    const record: JobRecord = { ...rest, dir: run.dir, read: 0, announced: false, ...(topic ? { topic } : {}), ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(runtime ? { runtime } : {}) };
    await commit(state => { state.jobs[id] = record; });
    const job: BackgroundJob = Object.assign(log, { id, ...record });
    jobs.set(id, job);
    watch(job, run, drain);
    changed(job);
    if (halted) void stopSilently(job, halted === 'quit' ? 'quit' : 'silent').catch(options.warning);
    return job;
  };
  const requestStop = (job: BackgroundJob, cause: 'user' | 'silent' | 'quit'): Promise<void> => lifecycle(async () => {
    const run = held.get(job.id)?.run;
    if (job.end || run?.end) return;
    if (!job.stop) await edit(job, record => {
      record.stop = cause !== 'user' ? 'silent' : run ? 'user' : 'pending-user';
      if (cause === 'quit') record.quit = true;
    });
    run?.stop(graceMs);
  });
  const stopSilently = async (job: BackgroundJob, cause: 'silent' | 'quit'): Promise<JobEnd | undefined> => {
    await requestStop(job, cause);
    const one = held.get(job.id);
    if (one?.run.end && (!job.stop || job.stop === 'pending-user')) return endOf(job, one.run.end);
    if (one) await within(one.closed, graceMs + KILLED_MS);
    return job.end;
  };

  // A supervisor that does not answer says nothing about its command, so only the limit makes it lost.
  const seek = async (dir: string): Promise<Run | undefined> => {
    const limit = Date.now() + RETRY_LIMIT * retryMs;
    for (let tries = 0; ; tries++) {
      try { return await options.attachRun(dir); } catch { if (Date.now() >= limit) return undefined; }
      await timers.setTimeout((RETRIES[tries] ?? 12) * retryMs, undefined, { ref: false, signal: over.signal });
    }
  };
  const adopt = async (job: BackgroundJob): Promise<void> => {
    const run = await seek(job.dir), size = run && (await stat(run.log).catch(() => undefined))?.size || 0;
    if (closing) { run?.detach(); return; }
    if (!run) {
      await lifecycle(() => finish(job, { type: 'lost' }));
      void announce().catch(warn);
      return;
    }
    job.logged = Math.max(0, Math.min(size - HELD_BYTES, job.stream ? job.read : Infinity));
    const { present, drain } = follow(run, job, () => grown(job));
    await lifecycle(async () => {
      watch(job, run, drain);
      if (!job.stop || run.end) return;
      if (job.stop === 'pending-user') await edit(job, record => { record.stop = 'user'; });
      run.stop(graceMs);
    });
    await present();
  };

  // ---- the tools ----

  // A task number is unique only in its session, and the directory names both.
  const jobId = (dir: string): string => 'j' + BigInt('0x' + createHash('sha256').update(dir).digest('hex')).toString(36).slice(-7);
  const jobOf = (dir: string): BackgroundJob | undefined => [...jobs.values()].find(job => job.dir === dir);
  // A runtime that starts can take minutes, and shellRun() does not hear an abort.
  const shellRun = (command: string, signal: AbortSignal | undefined): ReturnType<JobsOptions['shellRun']> => new Promise((resolve, reject) => {
    const abort = (): void => reject(new Error('aborted'));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    options.shellRun(command).then(resolve, reject).finally(() => signal?.removeEventListener('abort', abort));
  });
  // The run of a call. A repeat of the call finds it, also when the runtime does not answer now.
  const runOf = async (dir: string, api: ToolExecutionApi, context: Context, command: string, timeout?: number): Promise<{ run: Run; startedAt: number }> => {
    const startedAt = await api.memo('koa.started', Date.now(), context);
    const found = await options.attachRun(dir).catch(() => { throw new Interrupted(); });
    if (found) return { run: found, startedAt };
    if (removable(startedAt)) throw new Interrupted();
    return { run: await options.startRun({ dir, ...await shellRun(command, context.abortSignal), ...(timeout === undefined ? {} : { timeoutMs: timeout * 1000 }) }), startedAt };
  };
  const giveUp = async (run: Run, { abortSignal }: Context): Promise<never> => {
    if (abortSignal && isClosing(abortSignal)) run.detach();
    else {
      run.stop(graceMs);
      await within(run.ended, graceMs + KILLED_MS);
    }
    throw new Error('aborted');
  };
  const codeOf = (end: RunEnd, timeout: number | undefined): { exitCode: number | null } => {
    switch (end.type) {
      case 'failed': throw new Interrupted(end.message);
      case 'timeout': throw new Error(`timeout:${timeout}`);
      case 'lost': throw new Interrupted();
      default: return { exitCode: exitCode(end, runtime !== undefined) };
    }
  };
  const moveMs = (): number => envMs(env, 'KO_JOB_MOVE_MS', 60000);
  const foreground = (api: ToolExecutionApi, context: Context, asked: string, timeout: number | undefined): BashOperations => ({
    async exec(command, _cwd, { onData }) {
      const dir = options.runDir(String(api.taskId)), { run, startedAt } = await runOf(dir, api, context, command, timeout);
      const log: Log = { log: run.log, logged: 0, complete: 0, tail: Buffer.alloc(0) };
      let job: BackgroundJob | undefined, timer: NodeJS.Timeout | undefined;
      const { present, drain } = follow(run, log, bytes => { if (job) grown(job); else onData(bytes); });
      const left = startedAt + moveMs() - Date.now();
      const next = await Promise.race([
        run.ended.then(async end => { await drain(); return end; }),
        new Promise<{ type: 'move' }>(resolve => { timer = setTimeout(resolve, left > 0 ? left : 250, { type: 'move' }); }),
        new Promise<{ type: 'abort' }>(resolve => {
          const abort = (): void => resolve({ type: 'abort' });
          context.abortSignal?.addEventListener('abort', abort, { once: true });
          if (context.abortSignal?.aborted) abort();
        }),
      ]);
      clearTimeout(timer);
      if (next.type === 'move') {
        await within(present(), READ_WAIT_MS);
        const added = Promise.withResolvers<BackgroundJob>(), name = jobId(dir), sink = options.sink();
        const topic = root ? await sink?.movedTopic(asked, topic => {
          void added.promise.then(async job => {
            if (job.end !== undefined) return;
            await sink.fileJob(job.id, topic);
            await edit(job, record => { record.topic = topic; });
            changed(job);
            await sink.workStarted(topic);
          }).catch(options.warning);
        }) : undefined;
        if (topic) await sink?.fileJob(name, topic);
        job = await add(name, run, log, drain, { name, command: asked, startedAt, origin: 'bash', service: false, stream: false, topic, timeoutMs: timeout === undefined ? undefined : timeout * 1000 });
        added.resolve(job);
        throw new Moved(job);
      }
      void session?.harness.waitForTask(api.taskId, BACKGROUND_CONTEXT).then(() => run.remove()).catch(() => {});
      return next.type === 'abort' ? giveUp(run, context) : codeOf(next, timeout);
    },
  });
  const movedResult = (job: BackgroundJob): ToolExecutionResult => {
    const text = `still running after ${moveMs() / 1000} s; it continues as job ${job.id}; a notice arrives when it ends; output so far:\n${jobTail(job)}\nlog: ${job.log}`;
    return { ...reply(text, { job: reference(job) }), structuredOutput: { output: text, truncated: false, wall_time_seconds: moveMs() / 1000, job: job.id } };
  };

  const pibash = pi.createBashToolDefinition('.', { exposeSessionEnvironment: !runtime });
  const bash = Object.assign(defineTool({
    name: 'bash', description: pibash.description, parameters: pibash.parameters, constrainedSampling: pibash.constrainedSampling,
    structuredOutputSchema: { ...pibash.outputSchema, properties: { output: { type: 'string', description: 'Combined stdout and stderr, possibly truncated' }, truncated: { type: 'boolean' }, full_output_path: { type: 'string', description: 'Full output, when truncated' }, full_output_error: { type: 'string', description: 'Why the full output could not be saved, when truncated and saving failed' }, exit_code: { type: 'number', description: 'Absent when the command continues as a job' }, wall_time_seconds: { type: 'number' }, job: { type: 'string', description: 'The job id, when the command continues as a job' } }, required: ['output', 'truncated', 'wall_time_seconds'] },
    // pi's text has its own bound of the output, and lines about it.
    outputLimits: { retain: 'tail', maxBytes: pi.DEFAULT_MAX_BYTES + 8192, maxLines: pi.DEFAULT_MAX_LINES + 16 },
    replay: 'safe',
    async execute({ command, timeout }, api, context): Promise<ToolExecutionResult> {
      const moved = jobOf(options.runDir(String(api.taskId)));
      if (moved) return movedResult(moved);
      try {
        validateTimeout(timeout);
        const operations = foreground(api, context, command, timeout);
        const { content, details, structuredContent, isError } = await pi.createBashTool('.', {
          commandPrefix: runtime ? undefined : options.commandPrefix(),
          operations: { exec: (line, cwd, exec) => operations.exec(line, cwd, { ...exec, onData: bytes => { api.output(bytes); exec.onData(bytes); } }) },
        }).execute(api.callId, { command, timeout });
        return JSON.parse(JSON.stringify({ output: content, details, structuredOutput: structuredContent, isError }));
      } catch (error) {
        if (error instanceof Moved) return movedResult(error.job);
        if (context.abortSignal?.aborted || moves) throw error;
        const { text } = api.retainedOutput();
        return refuse(error instanceof Interrupted && text ? `${text}\n\n${error.message}` : errorText(error));
      }
    },
  }), { promptSnippet: pibash.promptSnippet, promptGuidelines: pibash.promptGuidelines });

  const asyncBash = Object.assign(defineTool({
    name: 'async_bash', replay: 'safe',
    description: 'Run a shell command in the background, for a command whose result you do not need for your next step - this session keeps working while it runs. Exactly one notice arrives when the command ends, carrying its exit status and a tail of its output. Use service=true for a server that keeps running. Its full output is in the log file; read it meanwhile. With stream=true the new lines arrive in batches. list_async_bash lists it and stop_async_bash stops it. If your next step needs the result and you have nothing else to do meanwhile, use bash with a timeout instead.',
    parameters: obj({
      ...(root ? { topic: str({ description: 'ID or name of the work topic. Work restores an archived topic.' }) } : {}),
      command: str({ description: 'The command to run in the background, as a shell command line (e.g. "make -j8 && ./run"), run through the configured pi shell.' }),
      name: str({ description: "A name for the job; it must be unused by this session's running jobs and children. An ended job releases its name." }),
      service: opt(bool({ description: 'A process meant to keep running, such as a server; not a build or a test. Does not hold your report. Off by default.' })),
      stream: opt(bool({ description: "Send the command's output to this session in batches while it runs, instead of only at the end. Off by default." })),
    }),
    async execute(params: { topic?: string; command: string; name: string; service?: boolean; stream?: boolean }, api, context): Promise<ToolExecutionResult> {
      const { command, name, service = false, stream = false } = params, dir = options.runDir(String(api.taskId)), id = jobId(dir);
      const started = (job: BackgroundJob): ToolExecutionResult => {
        const progress = job.stream ? 'batches of its new lines arrive meanwhile, capped; the log holds its whole output' : 'read the log to check its output meanwhile';
        const lifecycle = job.service
          ? 'it does not hold your report; a notice with its exit status still arrives when it ends'
          : 'a notice with its exit status and an output tail arrives when it ends and starts your next turn; you stay alive while it runs, so ending your turn now is safe - do not sleep or poll for it, and end your turn if nothing else is left' + (root ? '' : SUBAGENT_RESULT_RULE);
        return reply(`started job ${job.id} (${job.name}); list_async_bash lists it and stop_async_bash stops it; ${lifecycle}; ${progress}; log: ${job.log}`, { job: reference(job), stream: job.stream });
      };
      const known = jobOf(dir);
      if (known) return started(known);
      const sink = options.sink();
      if (!sink) throw new Error('the agent has not started');
      if (root && !params.topic) return refuse('topic is required');
      let topic: TopicId | undefined;
      try { if (root && params.topic) topic = await sink.workTopic(params.topic); }
      catch (error) { if (moves) throw error; return refuse(errorText(error)); }
      if (!name) return reply('could not start background command: --name is required');
      const nameError = checkName(name), wanted = name.toLowerCase();
      if (nameError) return reply(`could not start background command: ${nameError}`);
      if (claims.has(wanted) || jobNamed(name)?.end === undefined && jobNamed(name) || sink.nameTaken(name)) return reply(`could not start background command: the name ${quote(name)} is already taken by one of this session's running jobs or children; choose another name`);
      claims.add(wanted);
      try {
        const { run, startedAt } = await runOf(dir, api, context, command);
        if (context.abortSignal?.aborted) return await giveUp(run, context);
        let job: BackgroundJob | undefined;
        const log: Log = { log: run.log, logged: 0, complete: 0, tail: Buffer.alloc(0) };
        const { drain } = follow(run, log, () => { if (job) grown(job); });
        if (topic) await sink.fileJob(id, topic);
        job = await add(id, run, log, drain, { name, command, startedAt, origin: 'async_bash', service, stream, topic, timeoutMs: undefined });
        schedule(job);
        if (topic) await sink.workStarted(topic);
        return started(job);
      } catch (error) {
        if (context.abortSignal?.aborted || moves) throw error;
        return refuse(error instanceof Interrupted ? LOST : `could not start background command: ${errorText(error)}`);
      } finally { claims.delete(wanted); }
    },
  }), {
    promptSnippet: 'async_bash(command, name, stream?, service?) - run a command in the background; a notice with its exit status arrives when it ends, read its output log meanwhile; list_async_bash lists it and stop_async_bash stops it',
    promptGuidelines: [
      'Use async_bash when you can do other work while a command runs, when someone (the user, your parent or a child) may need an answer from you meanwhile, when you start several independent jobs at once, or for a server that keeps running. Once a command is in async_bash, its notice is the only way you learn that it ended: never run `sleep` in bash to wait for it, and never loop over its log. If you have nothing else to do, end your turn; the notice wakes you.',
      'Use async_bash instead of background bash jobs (`nohup`, a trailing `&`, `setsid`, `disown`).',
      'list_async_bash lists an async_bash job and stop_async_bash stops it by its job id.',
      NOT_THE_USER_RULE,
    ],
  });

  const listAsyncBash = Object.assign(defineTool({
    name: 'list_async_bash', replay: 'safe', parameters: obj({}),
    description: 'List your own async_bash jobs: all running, all with an undelivered ending notice, and the newest 20 announced endings, newest first, with the job id that stop_async_bash takes and the log that holds the output.',
    async execute(): Promise<ToolExecutionResult> {
      const listed = [...jobs.values()].reverse().map(job => ({
        job: job.id, name: job.name, ...(job.service ? { service: true } : {}), command: job.command, state: job.end === undefined ? 'running' : 'ended',
        ...(job.end === undefined ? {} : { end: jobEndText(job.end) }), startedAt: new Date(job.startedAt).toISOString(), log: job.log, ...(job.runtime ? { runtime: job.runtime } : {}),
      }));
      return reply(JSON.stringify(listed), listed);
    },
  }), { promptSnippet: 'list_async_bash() - your own async_bash jobs, with their output logs' });

  const stopAsyncBash = Object.assign(defineTool({
    name: 'stop_async_bash', replay: 'safe', parameters: obj({ job: str({ description: 'A job id from list_async_bash or its name.' }) }),
    description: 'Stop one of your async_bash jobs by job id or name. A name selects a running job, or the newest ended job. Its output stays in its log.',
    async execute(params: { job: string }): Promise<ToolExecutionResult> {
      const job = jobs.get(params.job) ?? jobNamed(params.job);
      if (!job) return refuse(`${quote(params.job)}: error: no async_bash job matches`);
      const already = job.end, end = already ?? await stopSilently(job, 'silent');
      if (!end) return reply(`stop requested for job ${job.id} (${job.name}); ${held.has(job.id) ? 'it still runs' : 'koa has no contact with it now, and stops it when it has contact again'}; log: ${job.log}`);
      if (end.type === 'failed' && end.message === LOST) return refuse(LOST);
      if (end.type !== 'stopped' || already) return reply(`job ${job.id} (${job.name}) had already ended: ${jobEndText(end)}; log: ${job.log}`);
      return reply(`stopped job ${job.id} (${job.name}); log: ${job.log}`);
    },
  }), { promptSnippet: 'stop_async_bash(job) - stop one of your async_bash jobs' });

  const bang = (id: string): string => `bang-${id}`;
  const stopLater = (id: string): Promise<void> => commit(state => { const command = state.commands[id]; if (command) command.stop = true; });
  const commandDone = async (id: string): Promise<void> => {
    await commit(state => { delete state.commands[id]; });
    commands.delete(id);
    const run = await shells.get(id)?.run?.catch(() => undefined);
    shells.delete(id);
    await run?.remove().catch(() => {});
  };

  const begunShells = (): Shell[] => [...shells.values()].filter(shell => shell.run && !shell.seeking);
  const halt = async (reason: CloseReason): Promise<void> => {
    halted = reason;
    if (reason === 'quit') graceMs = Math.min(graceMs, envMs(env, 'KO_JOB_KILL_MS', QUIT_KILL_MS));
    const begun = begunShells();
    for (const { abort } of begun) abort.abort();
    await Promise.all([
      ...running().map(job => stopSilently(job, reason === 'quit' ? 'quit' : 'silent')), ...begun.map(({ done }) => done),
      ...[...shells].filter(([, shell]) => !begun.includes(shell)).map(async ([id, shell]) => { if (shell.seeking) await stopLater(id); shell.leave(); }),
    ]);
  };

  const extension = defineExtension({
    name: 'koa-jobs', tools: [...(options.bash ? [bash] : []), asyncBash, listAsyncBash, stopAsyncBash],
    hooks: [hook(GenerationTask, {
      beforeRequest() { working = true; },
      async afterTools() {
        for (const job of running()) {
          const one = held.get(job.id);
          if (one && waits(job) && untilDue(one) <= 0) await flush(job, one);
        }
      },
      onRunEnd() {
        working = false;
        for (const job of running()) schedule(job);
      },
    })],
  });

  return {
    extension, jobs, reference, halt,
    selectable: options.view !== undefined,
    async attach(next) {
      session = next;
      conversation = (await conversationOf(next)).id;
      const state = await next.harness.snapshot(JobsState, conversation, BACKGROUND_CONTEXT);
      for (const [id, { startedAt, ...command }] of Object.entries(state?.commands ?? {})) {
        const found = await access(options.runDir(bang(id))).then(() => true, () => false);
        commands.set(id, { id, ...command, started: found || removable(startedAt) });
      }
      const adopted: Promise<void>[] = [];
      const stored = Object.entries(state?.jobs ?? {}).sort(([, a], [, b]) => (a.endedAt ?? Infinity) - (b.endedAt ?? Infinity) || a.startedAt - b.startedAt);
      for (const [id, record] of stored) {
        const { stop, ...facts } = structuredClone(record);
        const intent = typeof stop === 'string' ? stop : stop?.type === 'stopped' ? 'silent' : undefined;
        const job: BackgroundJob = { id, ...facts, ...(intent === undefined ? {} : { stop: intent }), log: join(record.dir, 'log'), logged: 0, complete: record.read, tail: Buffer.alloc(0) };
        jobs.set(id, job);
        if (job.end !== undefined) {
          const end = job.size ?? 0;
          job.logged = Math.max(0, end - HELD_BYTES);
          await readRange(job.log, job.logged, () => end, bytes => take(job, bytes)).catch(() => {});
          job.logged = end;
          continue;
        }
        adopted.push(adopt(job).catch(warn));
      }
      await within(Promise.all(adopted), OPEN_WAIT_MS);
      void announce().catch(warn);
      options.changed();
    },
    async close(reason) {
      const begun = begunShells();
      moves = reason === 'reload' || reason === 'lost';
      if (!moves) await halt(reason);
      for (const shell of shells.values()) if (!begun.includes(shell)) shell.leave();
      closing = true;
      over.abort();
      await lifecycle(async () => {
        for (const { run, timer } of held.values()) { clearTimeout(timer); run.detach(); }
      });
      await Promise.all(begun.map(async ({ run, leave }) => { const found = await run?.catch(() => undefined); leave(); found?.detach(); }));
      await deliver(async () => {});
    },
    runningJobs: running,
    running: name => claims.has(name.toLowerCase()) || running().some(job => job.name.toLowerCase() === name.toLowerCase()),
    liveWork: () => [...jobs.values()].some(job => !job.service && !job.announced),
    job: key => jobs.get(key) ?? [...jobs.values()].find(job => options.path(job) === key),
    closeJob: job => requestStop(job, 'user'),
    snapshot(job) {
      const { id: _, name, ...facts } = reference(job);
      return { ...facts, name: cleanLine(name, MAX_TITLE_BYTES) };
    },
    commands: () => [...commands.values()],
    async command({ id, command, data, signal, onData }) {
      const stored = commands.has(id), abort = new AbortController(), all = AbortSignal.any([signal, abort.signal]);
      const left = Promise.withResolvers<never>(), done = Promise.withResolvers<void>();
      left.promise.catch(() => {});
      const shell: Shell = { run: undefined, seeking: false, left: false, leave() { shell.left = true; left.reject(new Detached()); }, done: done.promise, abort };
      shells.set(id, shell);
      const exec: BashOperations['exec'] = async (line, _cwd, { onData }) => {
        const dir = options.runDir(bang(id)), cut = (message: string): { exitCode: null } => { onData(Buffer.from(`${message}\n`)); return { exitCode: null }; };
        if (stored) {
          shell.seeking = true;
          const later = (): void => { if (shell.seeking && !shell.left) stopLater(id).catch(options.warning); };
          signal.addEventListener('abort', later, { once: true });
          shell.run = seek(dir).then(run => { shell.seeking = false; if (shell.left) run?.detach(); return run; });
          shell.run.catch(() => {});
        } else {
          const plan = await Promise.race([shellRun(line, all), left.promise]);
          if (shell.left) throw new Detached();
          shell.run = options.startRun({ dir, ...plan });
        }
        const run = await Promise.race([shell.run, left.promise]);
        if (!run) return cut(LOST);
        const log: Log = { log: run.log, logged: 0, complete: 0, tail: Buffer.alloc(0) };
        const { drain } = follow(run, log, onData);
        const kill = (): void => run.stop(graceMs);
        all.addEventListener('abort', kill, { once: true });
        if (all.aborted) kill();
        if (commands.get(id)?.stop) abort.abort();
        const end = await Promise.race([run.ended.then(async end => { await drain(); return end; }), left.promise]);
        return end.type === 'lost' || end.type === 'failed' ? cut((log.logged ? '\n' : '') + (end.type === 'lost' ? LOST : end.message)) : codeOf(end, undefined);
      };
      try {
        if (!stored) {
          const startedAt = Date.now();
          await commit(state => { state.commands[id] = { command, data, startedAt }; });
          commands.set(id, { id, command, data, started: true });
        }
        const prefix = options.commandPrefix();
        return await library.executeBashWithOperations(prefix ? `${prefix}\n${command}` : command, '.', { exec }, { signal: all, onChunk: onData });
      } catch (error) {
        if (error instanceof Detached) return undefined;
        await commandDone(id);
        throw error;
      } finally { done.resolve(); }
    },
    commandDone,
  };
}

export async function quitJobs(session: Session, conversation: ConversationId): Promise<QuitMarks> {
  const state = await session.harness.snapshot(JobsState, conversation, BACKGROUND_CONTEXT);
  const found = Object.entries(state?.jobs ?? {}).filter(([, job]) => job.quit);
  return {
    told: found.map(([, job]) => `job ${job.name}: ${cleanLine(job.command, MAX_TOLD_COMMAND_BYTES)}`),
    async clear(tx) {
      const { jobs } = await tx.doc(JobsState, conversation);
      for (const [id] of found) delete jobs[id]?.quit;
    },
  };
}

// For a session that cannot open. Gives the directories of the commands that can still run.
export async function endSessionRuns(root: string, session: string, attachRun: AttachRun, graceMs = 5000): Promise<string[]> {
  const dir = dirname(runDir(root, session, 'any')), left = new Set((await readdir(dir).catch(() => [])).map(id => join(dir, id)));
  let late = false;
  await within(Promise.all([...left].map(async dir => {
    const found = await attachRun(dir).then(run => ({ run }), () => undefined);
    if (!found) return;
    const { run } = found;
    if (!run) { left.delete(dir); return; }
    if (late) { run.detach(); return; }
    run.stop(graceMs);
    if ((await run.ended).type !== 'lost') left.delete(dir);
  })), graceMs + KILLED_MS);
  late = true;
  return [...left];
}

export async function removeOldRuns(root: string, attachRun: AttachRun): Promise<void> {
  const list = (dir: string): Promise<string[]> => readdir(dir).catch(() => []);
  for (const session of await list(root)) {
    for (const id of await list(join(root, session))) {
      const dir = join(root, session, id), found = await stat(dir).catch(() => undefined);
      if (!found || Date.now() - found.mtimeMs < KEEP_RUNS_MS) continue;
      const run = await attachRun(dir).catch(() => undefined);
      await run?.remove().catch(() => run.detach());
    }
    await rmdir(join(root, session)).catch(() => {});
  }
}
