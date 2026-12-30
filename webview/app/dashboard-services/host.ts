import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { checkProject, servicePath, type Approved } from "../dashboard-trust.ts";
import { evaluate, fingerprint, ServiceInputs } from "./compiler.ts";

type Dispose = () => unknown;
type Scope = { path: string; signal: AbortSignal; onDispose(fn: Dispose): void };
type Failure = { kind: "failed"; path: string; error: string };
type Edge = {
  tools(scope: Scope): object;
  report(failures: readonly Failure[]): void;
  timeoutMs?: number;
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
  close?: Dispose;
  closing?: Promise<void>;
  cleaned?: true;
  failure?: Failure;
};

function failure(path: string, error: unknown): Failure {
  let message = "Service failed.";
  try {
    const detail = error && typeof error === "object" ? (error as { message?: unknown }).message : error;
    if (typeof detail === "string") message = detail;
  } catch {}
  return { kind: "failed", path, error: message.slice(0, 1024).replace(/[\p{Cc}\p{Cf}]/gu, " ") };
}

function closeMethod(result: unknown): Dispose | undefined {
  if (result === undefined) return;
  if (!result || typeof result !== "object") throw new Error("Expected main() to return an object or void.");
  if (!("close" in result) || result.close === undefined) return;
  if (typeof result.close !== "function") throw new Error("Expected close to be a function.");
  const close = result.close;
  return () => close.call(result);
}

async function bounded<T>(run: () => T, ms: number, phase: string, signal?: AbortSignal, timedOut?: () => void): Promise<Awaited<T>> {
  signal?.throwIfAborted();
  const deadline = Promise.withResolvers<never>();
  const abort = () => deadline.reject(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => {
    timedOut?.();
    deadline.reject(new Error(`Service ${phase} timed out.`));
  }, ms);
  try { return await Promise.race([deadline.promise, Promise.resolve().then(run)]); }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

export function serviceHost(project: Approved, edge: Edge) {
  const directory = join(project.root, ".koapp", "services");
  const deadline = edge.timeoutMs ?? 4000;
  const entries = new Map<string, Generation>();
  const retiring = new Set<Generation>();
  const quarantined = new Map<string, { target: string; failure: Failure }>();
  const stop = new AbortController();
  let scanning: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let revoked: Failure | undefined;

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

  function clean(gen: Generation): Promise<void> {
    return gen.closing ??= Promise.resolve().then(async () => {
      gen.scope.abort();
      try {
        if (gen.close) await bounded(gen.close, deadline, "close");
      } finally {
        await bounded(async () => {
          const results = await Promise.allSettled(gen.disposers.splice(0).map(fn => Promise.resolve().then(fn)));
          const rejected = results.find(result => result.status === "rejected");
          if (rejected) throw rejected.reason;
        }, deadline, "dispose");
      }
    }).finally(() => { gen.cleaned = true; });
  }

  function quarantine(entry: Entry, error: unknown) {
    if (stop.signal.aborted) return;
    if (!quarantined.has(entry.path) && quarantined.size >= 256) {
      revoked = failure(directory, "Too many services did not stop safely. Start the dashboard again.");
      return;
    }
    const detail = failure(entry.path, error);
    quarantined.set(entry.path, {
      target: entry.target,
      failure: { ...detail, error: `Start the dashboard again. ${detail.error}`.slice(0, 1024) },
    });
  }

  function blocked(entry: Entry): boolean {
    return !!revoked || quarantined.has(entry.path) || [...quarantined.values()].some(item => item.target === entry.target);
  }

  async function retire(gen: Generation) {
    entries.delete(gen.entry.target);
    retiring.add(gen);
    try { await clean(gen); }
    catch (error) { quarantine(gen.entry, error); }
    finally { retiring.delete(gen); }
  }

  async function start(entry: Entry, previous?: ServiceInputs) {
    const inputs = new ServiceInputs(project, entry, previous);
    const gen: Generation = { entry, inputs, scope: new AbortController(), disposers: [] };
    entries.set(entry.target, gen);
    const signal = AbortSignal.any([stop.signal, gen.scope.signal]);
    let startup: Promise<unknown> | undefined;
    let startupTimedOut = false;
    try {
      check();
      const script = await bounded(() => inputs.compile(signal), deadline, "build", signal);
      signal.throwIfAborted();
      const tools = edge.tools({
        path: entry.target, signal,
        onDispose(fn) {
          signal.throwIfAborted();
          gen.disposers.push(fn);
        },
      });
      const result = await bounded(() => {
        signal.throwIfAborted();
        check();
        inputs.check();
        const main = evaluate(script, entry.target, tools);
        startup = Promise.resolve(main());
        return startup;
      }, deadline, "startup", signal, () => { startupTimedOut = true; });
      signal.throwIfAborted();
      gen.close = closeMethod(result);
    } catch (error) {
      try {
        inputs.failed();
        if (startup && (startupTimedOut || stop.signal.aborted)) {
          gen.scope.abort();
          quarantine(entry, error);
          void startup.then(result => closeMethod(result)?.()).catch(() => {});
        } else if (!stop.signal.aborted) gen.failure = failure(entry.path, error);
      } finally {
        try { await clean(gen); }
        catch (error) { quarantine(entry, error); }
      }
    }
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
    await Promise.all([...found.values()].filter(entry => !entries.has(entry.target) && !blocked(entry))
      .map(entry => start(entry, previous.get(entry.target))));
    if (stop.signal.aborted) return;
    try { check(); }
    catch (error) {
      failures.set(directory, revoked ?? failure(directory, error));
      await Promise.all([...entries.values()].map(retire));
    }
    if (!stop.signal.aborted) {
      for (const gen of entries.values()) if (gen.failure) failures.set(gen.failure.path, gen.failure);
      for (const item of quarantined.values()) failures.set(item.failure.path, item.failure);
      if (revoked) failures.set(revoked.path, revoked);
      edge.report([...failures.values()].sort((a, b) => a.path < b.path ? -1 : a.path === b.path ? 0 : 1));
    }
  }

  return {
    get revoked(): boolean { return revoked !== undefined; },
    scan(): Promise<void> {
      if (stop.signal.aborted) return Promise.resolve();
      return scanning ??= Promise.resolve().then(() => stop.signal.aborted ? undefined : sweep()).finally(() => { scanning = undefined; });
    },
    close(): Promise<void> {
      if (closing) return closing;
      const active = [...entries.values(), ...retiring].filter(gen => !gen.cleaned);
      closing = Promise.resolve().then(async () => {
        const results = await Promise.allSettled([...active.map(clean), scanning]);
        if (results.some(result => result.status === "rejected")) throw new Error("Service host cleanup failed.");
      });
      stop.abort();
      return closing;
    },
  };
}
