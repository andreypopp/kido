import { AsyncLocalStorage } from "node:async_hooks";
import { addAbortListener } from "node:events";
import { lstatSync, readdirSync } from "node:fs";
import type { SourceMap } from "node:module";
import { join } from "node:path";
import { checkProject, servicePath, type Approved } from "../dashboard-trust.ts";
import type { Connect } from "../tools/client.ts";
import { interruptible } from "../tools/interruptible.ts";
import { nodeGuard } from "../tools/node-guard.ts";
import { runDefinition, type Cleanup } from "../tools/service.ts";
import { evaluate, fingerprint, ServiceInputs } from "./compiler.ts";
import { errorText } from "./errors.ts";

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
};
type Entry = {
  path: string;
  target: string;
  version: string;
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
  /** The start: it never rejects, and it is false if the service failed. */
  run?: Promise<boolean>;
  close?: Cleanup;
  closing?: Promise<void>;
  cleaned?: true;
  failure?: Failure;
};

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

export function serviceHost(project: Approved, edge: Edge) {
  const directory = join(project.root, ".koapp", "services");
  const deadline = edge.timeoutMs ?? 4000;
  const startMs = edge.startMs ?? 60_000;
  const progressMs = edge.progressMs ?? 1000;
  const secrets = new Set(edge.secrets);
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
    const target = servicePath(project, directory);
    const items = readdirSync(target, { withFileTypes: true });
    for (const item of items.sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)) {
      if (item.name.startsWith(".") || !/\.[cm]?[jt]s$/.test(item.name) || /\.d\.[cm]?ts$/.test(item.name)) continue;
      if (!item.isFile() && !item.isSymbolicLink()) continue;
      const path = join(directory, item.name);
      try {
        const version = fingerprint(path);
        const file = servicePath(project, path);
        if (!lstatSync(file)?.isFile() || fingerprint(path) !== version || servicePath(project, path) !== file) {
          throw new Error("Expected a stable, regular service file.");
        }
        if (!found.has(file)) found.set(file, { path, target: file, version });
      } catch (error) { failures.set(path, failure(path, error)); }
    }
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
      await gen.run;
      try {
        const { close } = gen;
        if (close) await current.run(gen, () => bounded(close, deadline, "close"));
      } finally {
        await bounded(async () => {
          const results = await Promise.allSettled(gen.disposers.splice(0).map(fn => Promise.resolve().then(fn)));
          const rejected = results.find(result => result.status === "rejected");
          if (rejected) throw rejected.reason;
        }, deadline, "dispose");
      }
    }).finally(() => { gen.cleaned = true; });
  }

  function quarantine(gen: Generation, error: unknown) {
    const { entry } = gen;
    if (stop.signal.aborted) return;
    if (!quarantined.has(entry.path) && quarantined.size >= 256) {
      revoked = failure(directory, "Too many services did not stop safely. Start the dashboard again.");
      return;
    }
    quarantined.set(entry.path, { target: entry.target, failure: failure(entry.path, error, gen, "Start the dashboard again. ") });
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

  async function execute(gen: Generation): Promise<boolean> {
    const { entry, inputs } = gen;
    const signal = AbortSignal.any([stop.signal, gen.scope.signal]);
    /** A start() which did not end in time. */
    let late: Promise<Cleanup | undefined> | undefined;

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
      const stopped = () => {
        clearTimeout(timer);
        timer = expire(stopping ? Math.min(deadline, hostStopMs) : deadline, "start(): did not end after the service stopped.");
      };
      signal.addEventListener("abort", stopped, { once: true });
      try { gen.close = await Promise.race([expired.promise, run]); }
      finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stopped);
      }
    }

    try {
      check();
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
      const definition = evaluate(script, entry.target, module);
      const step = <T>(label: string, work: () => Promise<T>) => {
        gen.step = label;
        return interruptible(signal, work);
      };
      const { name, title, description } = definition;
      const service = await step("Connect", () => connect(name, {
        title, description, signal, onSecret: secret => { secrets.add(secret); },
      }));
      await runDefinition(definition, service, signal, { step, start });
      signal.throwIfAborted();
      addAbortListener(service.signal, () => {
        if (!gen.scope.signal.aborted) void clean(gen).catch(error => quarantine(gen, error));
      });
      return true;
    } catch (error) {
      inputs.failed();
      if (late) {
        quarantine(gen, error);
        void late.then(cleanup => cleanup?.()).catch(() => {});
      } else if (!signal.aborted) gen.failure = failure(entry.path, error, gen);
      return false;
    } finally {
      gen.step = undefined;
    }
  }

  function launch(entry: Entry, previous?: ServiceInputs) {
    const inputs = new ServiceInputs(project, entry, previous);
    const gen: Generation = { entry, inputs, scope: new AbortController(), disposers: [], since: performance.now() };
    entries.set(entry.target, gen);
    gen.run = current.run(gen, () => execute(gen));
    const job = gen.run.then(async started => {
      if (!started) await clean(gen).catch(error => quarantine(gen, error));
      publish();
    }).finally(() => { jobs.delete(job); });
    jobs.add(job);
  }

  function publish() {
    if (stop.signal.aborted) return;
    const rows = new Map<string, Row>(scanFailures);
    for (const gen of entries.values()) {
      const { path } = gen.entry;
      if (gen.failure) rows.set(path, gen.failure);
      else if (gen.step !== undefined && performance.now() - gen.since >= progressMs) {
        rows.set(path, { kind: "starting", path, step: gen.step });
      }
    }
    for (const item of quarantined.values()) rows.set(item.failure.path, item.failure);
    if (revoked) rows.set(revoked.path, revoked);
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
    scanFailures = failures;
    publish();
  }

  return {
    get revoked(): boolean { return revoked !== undefined; },
    /** The row for an error which no service code caught. */
    fatal(error: unknown): Failure {
      const gen = current.getStore();
      return failure(gen?.entry.path ?? directory, error, gen, "Uncaught error, all services stopped: ");
    },
    /** Waits for the starts which run now. */
    async idle(): Promise<void> {
      await Promise.allSettled([...jobs]);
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
        if (results.some(result => result.status === "rejected")) throw new Error("Service host cleanup failed.");
      });
      for (const gen of active) abort(gen);
      stop.abort();
      return closing;
    },
  };
}
