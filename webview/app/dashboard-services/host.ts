import { AsyncLocalStorage } from "node:async_hooks";
import { addAbortListener } from "node:events";
import { lstatSync } from "node:fs";
import type { SourceMap } from "node:module";
import { join } from "node:path";
import { checkProject, servicePath, type Approved } from "../dashboard-trust.ts";
import { checkInstallation } from "../installation.ts";
import type { Connect } from "../tools/client.ts";
import { interruptible } from "../tools/interruptible.ts";
import { nodeGuard } from "../tools/node-guard.ts";
import { runDefinition, type Cleanup } from "../tools/service.ts";
import { evaluate, fingerprint, serviceFiles, ServiceInputs, type Entry } from "./compiler.ts";
import { errorText, mapped, redact } from "./errors.ts";
import { ignoreData, logFile, serviceConsole, serviceLog, type Level } from "./log.ts";

type Dispose = () => unknown;
type Scope = { path: string; signal: AbortSignal; onDispose(fn: Dispose): void };
type Failure = { kind: "failed"; path: string; error: string; stack?: string };
export type Row = Failure | { kind: "starting"; path: string; step: string };
type Edge = {
  tools(scope: Scope): { module: object; connect: Connect };
  report(rows: readonly Row[]): void;
  /** Never shown in an error. The host adds the secret of each service credential. */
  secrets?: readonly string[];
  /** For the build, each cleanup and a start() of a stopped service. */
  timeoutMs?: number;
  startMs?: number;
  progressMs?: number;
  /** Milliseconds on a clock which only goes forward. */
  now?(): number;
};
type Generation = {
  entry: Entry;
  inputs: ServiceInputs;
  scope: AbortController;
  disposers: Dispose[];
  since: number;
  /** Set while the service starts. */
  step?: string;
  map?: SourceMap;
  /** The name of its definition. */
  name?: string;
  /** When it became ready. */
  ready?: number;
  /** The sources of its tables which run. */
  sources: Map<string, Promise<void>>;
  /** The start: it never rejects, and it is false if the service failed. */
  run?: Promise<boolean>;
  close?: Cleanup;
  closing?: Promise<void>;
  cleaned?: true;
  cleanupError?: unknown;
  failure?: Failure;
  /** It ended for a cause outside the service, so it starts again. */
  retry?: true;
  /** When it starts again. Set after its cleanup. */
  due?: number;
};

/** `runDefinition` labels the error of `define`, and its cause has the kind. */
function defineConflict(error: unknown): boolean {
  // A service can throw a value whose properties throw.
  try { return (error as { cause?: { kind?: unknown } } | undefined)?.cause?.kind === "conflict"; }
  catch { return false; }
}

async function bounded<T>(run: () => T, ms: number, phase: string, signal?: AbortSignal): Promise<Awaited<T>> {
  signal?.throwIfAborted();
  const deadline = Promise.withResolvers<never>();
  const abort = () => deadline.reject(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => { deadline.reject(new Error(`Service ${phase} timed out.`)); }, ms);
  try { return await Promise.race([deadline.promise, Promise.resolve().then(run)]); }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

// A stop of the host must end before the process stops by itself (closeMs in process.ts).
const hostStopMs = 3000;
const firstWaitMs = 1000;
const longestWaitMs = 30_000;
// A service which was ready this long waits the shortest time again.
const stableMs = 60_000;

export function serviceHost(project: Approved, edge: Edge) {
  const directory = join(project.root, ".koapp", "services");
  const deadline = edge.timeoutMs ?? 4000;
  const startMs = edge.startMs ?? 60_000;
  const progressMs = edge.progressMs ?? 1000;
  const now = edge.now ?? (() => performance.now());
  /** By target: the next wait. It outlives the generations of one file. */
  const waits = new Map<string, number>();
  /** By target: the logged conflict of a table definition. A restart does not log it again. */
  const conflicts = new Map<string, string>();
  const secrets = new Set(edge.secrets);
  ignoreData(project);
  const log = serviceLog(project, secrets);
  const entries = new Map<string, Generation>();
  const retiring = new Set<Generation>();
  const jobs = new Set<Promise<void>>();
  const quarantined = new Map<string, { target: string; failure: Failure }>();
  const stop = new AbortController();
  const current = new AsyncLocalStorage<Generation>();
  let scanFailures = new Map<string, Failure>();
  let scanning: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let revoked: Failure | undefined;
  let stopping = false;

  function failure(path: string, error: unknown, gen?: Generation, prefix?: string): Failure {
    const bundle = gen?.map && { script: gen.entry.target, map: gen.map };
    return { kind: "failed", path, ...errorText(error, { root: project.root, secrets, bundle }, prefix) };
  }

  function note(level: Level, gen: Generation | undefined, text: string) {
    log.write(level, gen ? logFile(gen.entry.path) : "-", gen?.name ?? "-", text);
  }

  /** The head of a stack, before its frames, mostly says what the error text already says. */
  function described({ error, stack }: Failure): string {
    if (!stack) return error;
    const lines = stack.split("\n");
    const at = lines.findIndex(line => line.startsWith("    at "));
    const frames = at < 0 ? [] : lines.slice(at);
    const message = lines.slice(0, at < 0 ? lines.length : at).join(" ").replace(/^\w+(?: \[\w+\])?: /, "");
    return [error, ...(error.includes(message) ? frames : lines)].join("\n");
  }

  /** The entry for an error of the code of a service, also for one which shows no row. */
  function logError(gen: Generation, text: string, error: unknown) {
    note("error", gen, described(failure(gen.entry.path, error, gen, `${text}: `)));
  }

  function check() {
    if (revoked) throw new Error(revoked.error);
    try { checkProject(project); }
    catch (error) {
      revoked = failure(directory, error);
      throw error;
    }
  }

  function discover(failures: Map<string, Failure>): Map<string, Entry> {
    const found = new Map<string, Entry>();
    check();
    if (!lstatSync(directory, { throwIfNoEntry: false })) return found;
    const target = serviceFiles(project, directory, found, (path, error) => { failures.set(path, failure(path, error)); });
    check();
    if (servicePath(project, directory) !== target) throw new Error("Service directory changed during discovery.");
    return found;
  }

  function abort(gen: Generation) {
    current.run(gen, () => gen.scope.abort());
  }

  function clean(gen: Generation): Promise<void> {
    return gen.closing ??= Promise.resolve().then(async () => {
      abort(gen);
      // Their limit runs from the abort, while the start ends.
      const sources = ended(gen);
      await gen.run;
      if (gen.ready !== undefined) note("info", gen, "stop");
      await sources;
      try {
        const { close } = gen;
        // A cleanup which throws has ended, so it stops nothing. Its error is known here.
        if (close) await current.run(gen, () => bounded(() => Promise.resolve().then(close)
          .catch(error => {
            gen.cleanupError = error ?? true;
            logError(gen, "cleanup", error);
          }), deadline, "close"));
      } finally {
        await bounded(async () => {
          const results = await Promise.allSettled(gen.disposers.splice(0).map(fn => Promise.resolve().then(fn)));
          const rejected = results.find(result => result.status === "rejected");
          if (rejected) throw rejected.reason;
        }, deadline, "dispose");
      }
    }).finally(() => { gen.cleaned = true; });
  }

  /** Waits for the sources as for a start() after its abort. */
  async function ended(gen: Generation) {
    if (!gen.sources.size) return;
    try {
      await bounded(() => Promise.all(gen.sources.values()),
        stopping ? Math.min(deadline, hostStopMs) : deadline, "source");
    } catch {
      const labels = [...gen.sources.keys()].join(", ");
      quarantine(gen, new Error(`${labels}: did not end after the service stopped.`));
    }
  }

  /** Stops a service which failed after its start, and starts it again. */
  function restart(gen: Generation) {
    if (now() - gen.ready! >= stableMs) waits.delete(gen.entry.target);
    track(clean(gen).then(() => schedule(gen), error => quarantine(gen, error)));
    publish();
  }

  function quarantine(gen: Generation, error: unknown) {
    const { entry } = gen;
    const row = failure(entry.path, error, gen, "Start the dashboard again. ");
    note("error", gen, described(row));
    if (stop.signal.aborted) return;
    if (!quarantined.has(entry.path) && quarantined.size >= 256) {
      revoked = failure(directory, "Too many services did not stop safely. Start the dashboard again.");
      return;
    }
    quarantined.set(entry.path, { target: entry.target, failure: row });
  }

  function blocked(entry: Entry): boolean {
    return !!revoked || quarantined.has(entry.path) || [...quarantined.values()].some(item => item.target === entry.target);
  }

  async function retire(gen: Generation) {
    entries.delete(gen.entry.target);
    retiring.add(gen);
    try { await clean(gen); }
    catch (error) { quarantine(gen, error); }
    finally { retiring.delete(gen); }
  }

  function lost(gen: Generation, signal: AbortSignal): Failure {
    gen.retry = true;
    const reason = String((signal.reason as { message?: unknown } | undefined)?.message ?? signal.reason);
    const error = new Error(`Connection lost: ${reason.replace(/\.$/, "")}. The service starts again.`);
    error.stack = "";
    const row = failure(gen.entry.path, error);
    note("warn", gen, row.error);
    return row;
  }

  function schedule(gen: Generation) {
    if (!gen.retry) return;
    const { target } = gen.entry;
    const wait = waits.get(target) ?? firstWaitMs;
    waits.set(target, Math.min(wait * 2, longestWaitMs));
    gen.due = now() + wait;
  }

  function track(work: Promise<void>) {
    const job = work.then(publish).finally(() => { jobs.delete(job); });
    jobs.add(job);
  }

  async function execute(gen: Generation): Promise<boolean> {
    const { entry, inputs } = gen;
    const signal = AbortSignal.any([stop.signal, gen.scope.signal]);
    /** A start() which did not end in time. */
    let late: Promise<Cleanup | undefined> | undefined;
    let connection: AbortSignal | undefined;

    function source(label: string, work: () => void | Promise<void>) {
      if (signal.aborted) return;
      gen.sources.set(label, nodeGuard.outside(() => Promise.resolve().then(work)).catch(error => {
        // After an abort of the generation or of its connection, the cause is known already.
        if (signal.aborted || connection?.aborted) return;
        gen.failure = failure(gen.entry.path, error, gen, `${label}: `);
        gen.retry = true;
        note("error", gen, described(gen.failure));
        // A start which goes on now fails, and its path cleans and schedules.
        abort(gen);
        if (gen.ready !== undefined) restart(gen);
      }).finally(() => { gen.sources.delete(label); }));
    }

    function write(label: string, work: () => Promise<void>): Promise<void> {
      // A write which comes after the stop would write while a new start reads.
      if (signal.aborted) return Promise.reject(new Error("The service stops."));
      const run = work();
      const ended = () => { gen.sources.delete(label); };
      gen.sources.set(label, run.then(ended, ended));
      return run;
    }

    async function start(work: () => Promise<Cleanup | undefined>) {
      signal.throwIfAborted();
      gen.step = "Run start()";
      // Promise callbacks run where they are registered: outside each transact() callback.
      const run = nodeGuard.outside(() => Promise.resolve().then(work));
      const expired = Promise.withResolvers<never>();
      const expire = (ms: number, text: string) => setTimeout(() => {
        late = run;
        expired.reject(new Error(text));
      }, ms);
      let timer = expire(startMs, `start(): did not end in ${startMs / 1000} seconds.`);
      const shorten = () => {
        clearTimeout(timer);
        timer = signal.aborted
          ? expire(stopping ? Math.min(deadline, hostStopMs) : deadline, "start(): did not end after the service stopped.")
          : expire(deadline, "start(): did not end after its connection ended.");
      };
      signal.addEventListener("abort", shorten, { once: true });
      connection?.addEventListener("abort", shorten, { once: true });
      if (connection?.aborted) shorten();
      try { gen.close = await Promise.race([expired.promise, run]); }
      finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", shorten);
        connection?.removeEventListener("abort", shorten);
      }
    }

    try {
      check();
      checkInstallation();
      gen.step = "Build";
      const { script, map } = await bounded(() => inputs.compile(signal), deadline, "build", signal);
      gen.map = map;
      signal.throwIfAborted();
      const { module, connect } = edge.tools({
        path: entry.target, signal,
        onDispose(fn) {
          signal.throwIfAborted();
          gen.disposers.push(fn);
        },
      });
      check();
      inputs.check();
      const definition = evaluate(script, entry.target, module, serviceConsole((level, text) => {
        // console.error(error) is the usual line of a log: its frames are positions of the bundle.
        note(level, gen, text.includes(entry.target) ? mapped(text, project.root, { script: entry.target, map }) : text);
      }));
      const step = <T>(label: string, work: () => Promise<T>) => {
        gen.step = label;
        return interruptible(signal, work);
      };
      const { name, title, description } = definition;
      gen.name = name;
      const service = await step("Connect", () => connect(name, {
        title, description, signal, onSecret: secret => { secrets.add(secret); },
        onToolFailure(label, text, failure) {
          if (failure) logError(gen, label, failure.error);
          return redact(text, secrets);
        },
      }));
      connection = service.signal;
      await runDefinition(definition, service, signal, { step, source, write, start });
      signal.throwIfAborted();
      conflicts.delete(entry.target);
      gen.ready = now();
      note("info", gen, "ready");
      addAbortListener(service.signal, () => {
        if (gen.scope.signal.aborted || stop.signal.aborted) return;
        gen.failure = lost(gen, service.signal);
        restart(gen);
      });
      return true;
    } catch (error) {
      inputs.failed();
      if (late) {
        quarantine(gen, error);
        void late.then(cleanup => cleanup?.()).catch(() => {});
      } else if (!signal.aborted) {
        if (connection?.aborted) gen.failure = lost(gen, connection);
        else {
          gen.failure = failure(entry.path, error, gen);
          // A tool or start() can throw a conflict too; only a table is what a migration changes.
          const conflict = !!gen.step?.startsWith("Define table ") && defineConflict(error);
          if (!conflict || conflicts.get(entry.target) !== gen.failure.error) note("error", gen, described(gen.failure));
          if (conflict && connection) {
            conflicts.set(entry.target, gen.failure.error);
            hold(gen, connection);
            return true;
          }
          if (gen.step === "Connect") gen.retry = true;
        }
      }
      return false;
    } finally {
      gen.step = undefined;
    }
  }

  /**
   * The service does not fit its stored tables. It stays connected and not ready, so the broker
   * can end the connection after a migration. That starts it again.
   */
  function hold(gen: Generation, connection: AbortSignal) {
    addAbortListener(connection, () => {
      if (gen.scope.signal.aborted || stop.signal.aborted) return;
      gen.retry = true;
      waits.delete(gen.entry.target);
      track(clean(gen).then(() => schedule(gen), error => quarantine(gen, error)));
    });
  }

  function launch(entry: Entry, previous?: ServiceInputs) {
    const inputs = new ServiceInputs(project, entry, previous);
    const gen: Generation = { entry, inputs, scope: new AbortController(), disposers: [], sources: new Map(), since: now() };
    entries.set(entry.target, gen);
    note("info", gen, "start");
    gen.run = current.run(gen, () => execute(gen));
    track(gen.run.then(async started => {
      if (!started) await clean(gen).then(() => schedule(gen), error => quarantine(gen, error));
    }));
  }

  function publish() {
    if (stop.signal.aborted) return;
    const rows = new Map<string, Row>(scanFailures);
    for (const gen of entries.values()) {
      const { path } = gen.entry;
      if (gen.failure) rows.set(path, gen.failure);
      else if (gen.step !== undefined && now() - gen.since >= progressMs) {
        // The step names a table, and a name can hold a secret.
        rows.set(path, { kind: "starting", path, step: errorText(gen.step, { root: project.root, secrets }).error });
      }
    }
    for (const item of quarantined.values()) rows.set(item.failure.path, item.failure);
    if (revoked) rows.set(revoked.path, revoked);
    if (log.problem && !rows.has(directory)) rows.set(directory, { kind: "failed", path: directory, error: log.problem });
    edge.report([...rows.values()].sort((a, b) => a.path < b.path ? -1 : a.path === b.path ? 0 : 1));
  }

  async function sweep() {
    const failures = new Map<string, Failure>();
    let found: Map<string, Entry>;
    try { found = discover(failures); }
    catch (error) {
      failures.set(directory, revoked ?? failure(directory, error));
      found = new Map();
    }
    const previous = new Map<string, ServiceInputs>();
    const versions = new Map([...found.values()].map(entry => [entry.path, entry.version]));
    const versionOf = (path: string) => {
      const version = versions.get(path) ?? fingerprint(path);
      versions.set(path, version);
      return version;
    };
    await Promise.all([...entries].map(async ([path, gen]) => {
      const entry = found.get(path);
      let changed = !entry || entry.path !== gen.entry.path || gen.inputs.changed(versionOf);
      if (!changed && gen.inputs.hasMissing) {
        try { changed = await bounded(() => gen.inputs.missingResolved(), deadline, "resolution", stop.signal); }
        catch { changed = !stop.signal.aborted; }
      }
      if (changed && !stop.signal.aborted) {
        waits.delete(path);
        conflicts.delete(path);
      }
      if ((changed || gen.due !== undefined && now() >= gen.due) && !stop.signal.aborted) {
        previous.set(path, gen.inputs);
        await retire(gen);
      }
    }));
    if (stop.signal.aborted) return;
    for (const entry of found.values()) {
      if (!entries.has(entry.target) && !blocked(entry)) launch(entry, previous.get(entry.target));
    }
    try { check(); }
    catch (error) {
      failures.set(directory, revoked ?? failure(directory, error));
      await Promise.all([...entries.values()].map(retire));
    }
    // A failure of the discovery comes with each scan, and gets one entry.
    for (const [path, row] of failures) {
      if (scanFailures.get(path)?.error === row.error) continue;
      log.write("error", path === directory ? "-" : logFile(path), "-", described(row));
    }
    scanFailures = failures;
    publish();
  }

  return {
    get revoked(): boolean { return revoked !== undefined; },
    /** The row for an error which no service code caught. */
    fatal(error: unknown): Failure {
      const gen = current.getStore();
      const row = failure(gen?.entry.path ?? directory, error, gen, "Uncaught error, all services stopped: ");
      note("error", gen, described(row));
      return row;
    },
    /** Waits for the starts which run now. */
    async idle(): Promise<void> {
      await Promise.allSettled([...jobs]);
      await log.flush();
    },
    scan(): Promise<void> {
      if (stop.signal.aborted) return Promise.resolve();
      return scanning ??= Promise.resolve().then(() => stop.signal.aborted ? undefined : sweep()).finally(() => { scanning = undefined; });
    },
    close(): Promise<void> {
      if (closing) return closing;
      const active = [...entries.values(), ...retiring].filter(gen => !gen.cleaned);
      stopping = true;
      closing = Promise.resolve().then(async () => {
        const results = await Promise.allSettled([...active.map(clean), scanning]);
        await log.close();
        if (results.some(result => result.status === "rejected") || active.some(gen => gen.cleanupError !== undefined)) {
          throw new Error("Service host cleanup failed.");
        }
      });
      for (const gen of active) abort(gen);
      stop.abort();
      return closing;
    },
  };
}
