import type { Webview } from "../index.ts";
import { parse, UsageError, usesBrowser, type Args, type ArgSpec } from "./args.ts";
import { host, remote, type Link } from "./host.ts";
import { restartCommand, rpcAdmission, serve, stopWatching, type RestartMode, type RpcTree } from "./server.ts";

export { UsageError, type Args, type ArgSpec };
export type StopReason = "user" | "shutdown" | "restart" | "failed";
export type Init = {
  view: Webview;
  argv: readonly string[];
  taken: Readonly<Record<string, string | undefined>>;
  env: NodeJS.ProcessEnv;
  cwd: string;
  pid: number;
  tty: boolean;
  write(text: string): void;
  stop(reason: "user" | "shutdown"): void;
};
export type Teardown = (reason: StopReason) => void | Promise<void>;
export type Lifecycle<T = unknown> = {
  stop?: Teardown;
  restart?: () => { args: string[]; env: Record<string, string> };
  exit?: () => void;
  fault?: () => void;
  value?: T;
};
type Callback = (args: never, ctx: Init) => Promise<void | Lifecycle>;
const inits: { spec: ArgSpec; run: Callback }[] = [];
let registering = true;
type Binding = { type: "own"; browser: boolean } | { type: "attached"; link: Link; pid: number };
type Tree = RpcTree & {
  binding: Binding;
  env: NodeJS.ProcessEnv;
  argv: string[];
  results: Lifecycle[];
  pending?: Promise<void>;
  view?: Promise<Webview>;
  state: { type: "running" } | { type: "stopping" | "expired"; reason: StopReason };
};
type Answer = { args: string[]; env: NodeJS.ProcessEnv };
type Replacement = { type: "own"; mode: RestartMode; command: string[]; answer?: Answer }
  | { type: "attached"; collected(): void; ready: Promise<void> };
type Halt = { reason: "user" | "shutdown" } | { reason: "failed"; code: number; message: string }
  | { reason: "restart"; replacement: Replacement };
const trees = new Set<Tree>();
const owners = new WeakMap<AbortSignal, Tree>();
let stopListening: (() => Promise<void>) | undefined;
let replacing = false;

export function checkRegistering(name: "onInit" | "onVoice") {
  if (!registering) throw new Error(`${name} must run while the server bundle evaluates`);
}

export function onInit<T>(run: (args: Args<{}>, ctx: Init) => Promise<void | Lifecycle<T>>): (signal: AbortSignal) => T;
export function onInit<const S extends ArgSpec, T>(spec: S, run: (args: Args<S>, ctx: Init) => Promise<void | Lifecycle<T>>): (signal: AbortSignal) => T;
export function onInit(spec: ArgSpec | Callback, run?: Callback): (signal: AbortSignal) => unknown {
  checkRegistering("onInit");
  const index = inits.length;
  inits.push(typeof spec === "function" ? { spec: {}, run: spec } : { spec, run: run! });
  return signal => {
    const tree = owners.get(signal);
    if (!tree || !trees.has(tree)) throw new Error("Signal does not belong to a live app tree");
    return tree.results[index]?.value;
  };
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const report = (error: unknown) => process.stderr.write(`${message(error)}\n`);
const code = (error: unknown) => error instanceof UsageError ? 124 : 1;
const drain = () => Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(resolve => stream.write("", () => resolve()))));

function invoke(hook: (() => void) | undefined) {
  try { hook?.(); } catch (error) { report(error); }
}

function fault(error: unknown): never {
  void stopListening?.();
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  for (const tree of trees) if (tree.binding.type === "own") for (const result of tree.results) invoke(result.fault);
  process.exit(1);
}

export function restart(after?: Promise<void>): void {
  const run = prepareAppRestart("fresh");
  if (after) void after.then(() => {
    try { run(); }
    catch (error) { report(error); }
  }, () => {});
  else run();
}

function restartAnswer(tree: Tree): Answer {
  const { args, env } = tree.results.find(result => result.restart)?.restart?.() ?? { args: tree.argv, env: {} };
  return { args, env: { ...tree.env, ...env } };
}

export function prepareAppRestart(mode: RestartMode) {
  if (!trees.size) throw new Error("App has not started");
  const stopHost = stopListening;
  if (stopHost) return () => {
    if (replacing) return;
    replacing = true;
    void stopHost();
    const live = [...trees].filter(tree => tree.state.type === "running");
    const ready = Promise.withResolvers<void>();
    let pending = live.length;
    const replacement: Replacement = {
      type: "attached", ready: ready.promise,
      collected() { if (--pending === 0) ready.resolve(); },
    };
    for (const tree of live) void fell(tree, { reason: "restart", replacement });
  };
  if (!process.execve) throw new Error("Node does not support restarting this app in place");
  const command = restartCommand(mode);
  return () => {
    const tree = trees.values().next().value;
    if (tree?.state.type === "running") {
      const answer = tree.pending ? undefined : restartAnswer(tree);
      void fell(tree, { reason: "restart", replacement: { type: "own", mode, command, answer } });
    }
  };
}

async function finish(tree: Tree, status: number, error: string, output?: string) {
  const { binding } = tree;
  switch (binding.type) {
    case "own":
      if (output) process.stdout.write(output);
      if (error) report(error);
      await drain();
      process.exit(status);
    case "attached": {
      if (output) binding.link.send({ type: "output", data: output });
      binding.link.send({ type: "exit", code: status, message: error });
      await drop(tree, binding.link);
    }
  }
}

async function drop(tree: Tree, link: Link) {
  link.close();
  trees.delete(tree);
  if (!trees.size) {
    await stopListening?.();
    await drain();
    process.exit(0);
  }
}

function stopIfLast() {
  if (stopListening && [...trees].every(tree => tree.state.type !== "running")) void stopListening();
}

async function fell(tree: Tree, halt: Halt) {
  if (tree.state.type !== "running") return;
  const { reason } = halt;
  tree.state = { type: "stopping", reason };
  const { binding, results } = tree;
  const initialized = results.length;
  tree.admission.stop();
  stopIfLast();
  if (reason === "failed" && binding.type === "own") report(halt.message);
  const stoppedWatch = binding.type === "own" ? stopWatching() : undefined;
  const expired = () => tree.state.type === "expired";
  const deadline = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    tree.state = { type: "expired", reason };
    report(new Error("App teardown timed out"));
    deadline.resolve();
  }, 5000);
  const replacement = halt.reason === "restart" ? halt.replacement : undefined;
  let answer: Answer | undefined;
  try {
    if (tree.pending) await Promise.race([deadline.promise, tree.pending.catch(() => {})]);
    if (replacement) {
      try { answer = (replacement.type === "own" ? replacement.answer : undefined) ?? restartAnswer(tree); }
      catch (error) { fault(error); }
      if (replacement.type === "attached") replacement.collected();
    }
    await Promise.race([deadline.promise, (async () => {
      for (const { stop } of results.toReversed()) {
        if (expired()) break;
        try { await stop?.(reason); } catch (error) { report(error); }
      }
    })()]);
  } finally { clearTimeout(timer); }
  if (binding.type === "own") await drain();
  const view = await tree.view?.catch(() => undefined);
  const removeWatch = await stoppedWatch;
  if (replacement?.type !== "own" || replacement.mode !== "prepared") {
    try { removeWatch?.(); } catch (error) { report(error); }
  }
  try { await view?.close(reason !== "restart"); }
  catch (error) { report(error); }
  if (binding.type === "attached") {
    for (const result of expired() ? results : results.slice(initialized)) invoke(result.exit);
  }
  if (halt.reason === "failed") return finish(tree, halt.code, binding.type === "own" ? "" : halt.message);
  if (!replacement || !answer) return finish(tree, 0, "");
  if (replacement.type === "own" && binding.type === "own") {
    for (const result of results.slice(initialized)) invoke(result.exit);
    const args = [...replacement.command, ...(binding.browser && !usesBrowser(answer.args) ? ["--ko-browser"] : []), ...answer.args];
    await drain();
    try { process.execve!(args[0]!, args, answer.env); }
    catch (error) { await finish(tree, 1, message(error)); }
  } else if (replacement.type === "attached" && binding.type === "attached") {
    await replacement.ready;
    const env: Record<string, string> = Object.create(null);
    for (const [name, value] of Object.entries(answer.env)) if (value !== undefined) env[name] = value;
    binding.link.send({ type: "restart", args: answer.args, env });
    await drop(tree, binding.link);
  }
}

async function grow(binding: Binding, raw: string[], env: NodeJS.ProcessEnv, cwd: string, presentation: "app" | "placeholder" = "app") {
  const tree: Tree = { binding, env, argv: raw, admission: rpcAdmission(), results: [], state: { type: "running" },
    bindCall(signal) { owners.set(signal, tree); }, voices: new Set() };
  trees.add(tree);
  const stop = (reason: "user" | "shutdown") => { void fell(tree, { reason }); };
  if (binding.type === "attached") binding.link.onEnd(() => stop("shutdown"));
  const stopping = () => tree.state.type !== "running";
  if (stopping()) return;
  try {
    const parsed = parse(inits.map(({ spec }) => spec), presentation === "app" ? raw : binding.type === "own" && binding.browser ? ["--ko-browser"] : []);
    if (parsed.type === "help") {
      tree.state = { type: "stopping", reason: "shutdown" };
      stopIfLast();
      await finish(tree, 0, "", `${parsed.text}\n`);
      return;
    }
    if (presentation === "app") tree.argv = parsed.argv;
    const prepared = inits.map(({ spec, run }) => {
      const taken: Record<string, string | undefined> = Object.create(null);
      for (const name of spec.take ?? []) {
        taken[name] = env[name];
        delete env[name];
      }
      return { run, taken };
    });
    tree.view = serve({ target: binding.type === "attached" ? remote(binding.link) : binding.browser || !env.KO_PANE ? "browser" : "pane",
      tree, env, cwd });
    const view = await tree.view;
    if (binding.type === "own") {
      view.on("end", () => stop("shutdown"));
      if (view.ended) stop("shutdown");
      if (stopping()) return;
      if (view.url) {
        await view.show();
        if (stopping()) return;
        process.stdout.write(`${view.url}\n`);
      }
    }
    if (stopping()) return;
    const ctx: Omit<Init, "taken"> = { view, argv: parsed.argv, env, cwd, stop,
      pid: binding.type === "own" ? process.pid : binding.pid,
      tty: binding.type === "own" ? !!process.stdout.isTTY : view.surface?.type === "terminal",
      write: binding.type === "own" ? text => { process.stdout.write(text); } : data => binding.link.send({ type: "output", data }) };
    for (const [i, init] of prepared.entries()) {
      tree.pending = Promise.resolve().then(async () => {
        const result = await init.run(parsed.args[i] as never, { ...ctx, taken: init.taken });
        if (tree.state.type === "expired") {
          try { void Promise.resolve(result?.stop?.(tree.state.reason)).catch(report); }
          catch (error) { report(error); }
          invoke(result?.exit);
          return;
        }
        if (result?.restart && tree.results.some(result => result.restart)) throw new Error("A restart callback is already registered");
        tree.results.push(result ?? {});
      });
      try { await tree.pending; } finally { tree.pending = undefined; }
      if (stopping()) return;
    }
    tree.admission.ready();
  } catch (error) {
    if (!stopping()) await fell(tree, { reason: "failed", code: code(error), message: message(error) });
  }
}

export async function start(raw = process.argv.slice(2), presentation: "app" | "placeholder" = "app"): Promise<void> {
  registering = false;
  const path = raw[0]?.match(/^--ko-host=(.+)$/s)?.[1];
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  process.on("uncaughtException", fault);
  process.on("exit", () => { for (const tree of trees) for (const result of tree.results) invoke(result.exit); });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => {
      if (stopListening) {
        const closed = stopListening();
        if (!trees.size) void closed.then(() => process.exit(0));
      }
      for (const tree of trees) void fell(tree, { reason: !stopListening && signal === "SIGINT" ? "user" : "shutdown" });
    });
  }
  if (path !== undefined) {
    stopListening = host(path, (link, args, env, cwd, pid) => { void grow({ type: "attached", link, pid }, args, env, cwd); }, () => {
      void stopListening?.().then(() => process.exit(0));
    });
  } else await grow({ type: "own", browser: usesBrowser(raw) }, raw, process.env, process.cwd(), presentation);
}
