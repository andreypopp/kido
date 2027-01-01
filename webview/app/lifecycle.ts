import { existsSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { findCommand, parse, UsageError, usesBrowser, type Args, type ArgSpec, type Command } from "./args.ts";
import { embed } from "./embed.ts";
import { checkHost, host, remote, type Link, type Problem } from "./host.ts";
import { appName, appTitle, checkCommand, loadPage, restartCommand, rpcAdmission, saveGeneration, serve, stopWatching, toolEnvironment, watched, type AppView, type RestartMode, type RpcTree } from "./server.ts";
import { viewTitle, type ViewTitle } from "./title.ts";

export { UsageError, type Args, type ArgSpec, type Problem };
export type StopReason = "user" | "shutdown" | "restart" | "failed";
export type Init = {
  view: AppView;
  argv: readonly string[];
  taken: Readonly<Record<string, string | undefined>>;
  env: NodeJS.ProcessEnv;
  cwd: string;
  pid: number;
  tty: boolean;
  write(text: string): void;
  stop(reason: "user" | "shutdown"): void;
  generation: {
    readonly id: string | undefined;
    check(id: string): Promise<Problem[]>;
    prepare(id: string): () => void;
  };
};
export type Check<S extends ArgSpec = {}> = (args: Args<S>, ctx: Pick<Init, "argv" | "taken" | "env" | "cwd">) => Promise<Problem[]>;
export type Teardown = (reason: StopReason) => void | Promise<void>;
export type Lifecycle<T = unknown> = {
  stop?: Teardown;
  restart?: () => { args: string[]; env: Record<string, string>; cwd?: string };
  exit?: () => void;
  fault?: () => void;
  // The link of an app that stops for a restart ended, so no next process comes. stop() can still run.
  abandoned?: () => void | Promise<void>;
  value?: T;
};
type Callback = (args: never, ctx: Init) => Promise<void | Lifecycle>;
const inits: { spec: ArgSpec; run: Callback; check?: Check<never> }[] = [];
let registering = true;
type Binding = { type: "own"; browser: boolean } | { type: "attached"; link: Link; pid: number };
type AppTree = RpcTree & {
  type: "app";
  binding: Binding;
  generation: string | undefined;
  env: NodeJS.ProcessEnv;
  cwd: string;
  argv: string[];
  results: Lifecycle[];
  title?: ViewTitle;
  pageTitle?: string;
  pending?: Promise<void>;
  view?: Promise<AppView>;
  state: { type: "running" } | { type: "stopping" | "expired"; reason: StopReason };
  abandoned?: Promise<void>;
};
type CheckTree = {
  type: "check";
  binding: Binding;
  state: { type: "running" | "holding"; timer: ReturnType<typeof setTimeout> } | { type: "stopping" };
};
type Tree = AppTree | CheckTree;
type Answer = { args: string[]; env: NodeJS.ProcessEnv & { KO_APP_CWD: string } };
type Replacement = { type: "own"; mode: RestartMode; command: string[]; answer?: Answer }
  | { type: "attached"; collected(): void; ready: Promise<void> }
  | { type: "moved"; answer: Answer };
type Halt = { reason: "user" | "shutdown" } | { reason: "failed"; code: number; message: string }
  | { reason: "restart"; replacement: Replacement };
const trees = new Set<Tree>();
const owners = new WeakMap<AbortSignal, AppTree>();
let stopListening: (() => Promise<void>) | undefined;
let replacing = false;

export function checkRegistering(name: "onInit" | "onVoice") {
  if (!registering) throw new Error(`${name} must run while the server bundle evaluates`);
}

export function onInit<T>(run: (args: Args<{}>, ctx: Init) => Promise<void | Lifecycle<T>>): (signal: AbortSignal) => T;
export function onInit<const S extends ArgSpec, T>(spec: S, run: (args: Args<S>, ctx: Init) => Promise<void | Lifecycle<T>>, check?: Check<S>): (signal: AbortSignal) => T;
export function onInit(spec: ArgSpec | Callback, run?: Callback, check?: Check<never>): (signal: AbortSignal) => unknown {
  checkRegistering("onInit");
  const index = inits.length;
  inits.push(typeof spec === "function" ? { spec: {}, run: spec } : { spec, run: run!, check });
  return signal => {
    const tree = owners.get(signal);
    if (!tree || !trees.has(tree)) throw new Error("Signal does not belong to a live app tree");
    return tree.results[index]?.value;
  };
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const report = (error: unknown) => process.stderr.write(`${message(error)}\n`);
const apps = () => [...trees].filter(tree => tree.type === "app");
const live = ({ state }: Tree) => state.type === "running" || state.type === "holding";
const code = (error: unknown) => error instanceof UsageError ? 124 : 1;
const drain = () => Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(resolve => stream.write("", () => resolve()))));

function invoke(hook: (() => void) | undefined) {
  try { hook?.(); } catch (error) { report(error); }
}

function fault(error: unknown): never {
  void stopListening?.();
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  for (const tree of apps()) if (tree.binding.type === "own") {
    try { tree.title?.restore(text => { writeSync(1, text); }); } catch {}
    for (const result of tree.results) invoke(result.fault);
  }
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

const validGeneration = (id: string | undefined) => id !== undefined && /^[A-Za-z0-9._-]{1,64}$/.test(id);

function takeGeneration(env: NodeJS.ProcessEnv) {
  const id = env.KO_APP_GENERATION;
  delete env.KO_APP_GENERATION;
  delete env.KO_APP_CWD;
  return validGeneration(id) ? id : undefined;
}

// The shell's title, which a restarted app must not read from its own pane.
function takeShellTitle(env: NodeJS.ProcessEnv) {
  const title = env.KO_APP_SHELL_TITLE;
  delete env.KO_APP_SHELL_TITLE;
  return title;
}

function takePort(env: NodeJS.ProcessEnv) {
  const port = Number(env.KO_APP_PORT);
  delete env.KO_APP_PORT;
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

function generationAnswer(tree: AppTree, id: string): Answer {
  if (!validGeneration(id)) throw new Error(`Invalid generation: ${id}`);
  if (tree.pending) throw new Error("App has not started");
  return restartAnswer(tree, id);
}

const ownArgs = ({ browser }: { browser: boolean }, args: string[]) => browser && !usesBrowser(args) ? ["--ko-browser", ...args] : args;

function restartAnswer(tree: AppTree, generation = tree.generation): Answer {
  const { args, env, cwd = tree.cwd } = tree.results.find(result => result.restart)?.restart?.() ?? { args: tree.argv, env: {} };
  // The stub can be in a deleted directory, where ko webview attach fails, so the launcher gets one that exists.
  const directory = [tree.cwd, cwd, homedir()].find(path => existsSync(path)) ?? "/";
  return { args, env: { ...tree.env, ...env, KO_APP_CWD: directory, ...(generation === undefined ? {} : { KO_APP_GENERATION: generation }) } };
}

export function prepareAppRestart(mode: RestartMode) {
  if (!trees.size) throw new Error("App has not started");
  const stopHost = stopListening;
  if (stopHost) return () => {
    if (replacing) return;
    replacing = true;
    void stopHost();
    for (const tree of trees) if (tree.type === "check") void release(tree);
    const live = apps().filter(tree => tree.state.type === "running");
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
    const [tree] = apps();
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
  if (stopListening && [...trees].every(tree => !live(tree))) void stopListening();
}

async function release(tree: CheckTree, status = 0, output?: string) {
  if (tree.state.type === "stopping") return;
  clearTimeout(tree.state.timer);
  tree.state = { type: "stopping" };
  stopIfLast();
  await finish(tree, status, "", output);
}

async function abandon(tree: AppTree) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    (async () => {
      await tree.pending?.catch(() => {});
      for (const { abandoned } of tree.results.toReversed()) {
        try { await abandoned?.(); } catch (error) { report(error); }
      }
    })(),
    new Promise<void>(resolve => { timer = setTimeout(() => { report(new Error("App teardown timed out")); resolve(); }, 5000); }),
  ]);
  clearTimeout(timer);
}

async function fell(tree: AppTree, halt: Halt) {
  if (tree.state.type !== "running") {
    if (tree.state.reason === "restart" && (halt.reason === "user" || halt.reason === "shutdown")) tree.abandoned ??= abandon(tree);
    return;
  }
  const { reason } = halt;
  tree.state = { type: "stopping", reason };
  const { binding, results } = tree;
  const initialized = results.length;
  tree.admission.stop();
  if (reason === "restart") embed?.restarting();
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
      try { answer = (replacement.type === "attached" ? undefined : replacement.answer) ?? restartAnswer(tree); }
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
  try { await tree.title?.end(); }
  catch (error) { report(error); }
  const shell = await tree.title?.shell();
  if (answer && shell !== undefined) answer.env.KO_APP_SHELL_TITLE = shell;
  if (binding.type === "attached") {
    for (const result of expired() ? results : results.slice(initialized)) invoke(result.exit);
  }
  if (halt.reason === "failed") return finish(tree, halt.code, binding.type === "own" ? "" : halt.message);
  if (!replacement || !answer) return finish(tree, 0, "");
  if (replacement.type === "attached") await replacement.ready;
  if (tree.abandoned) {
    await tree.abandoned;
    return finish(tree, 0, "");
  }
  if (replacement.type === "own" && binding.type === "own") {
    for (const result of results.slice(initialized)) invoke(result.exit);
    const args = [...replacement.command, ...ownArgs(binding, answer.args)];
    await drain();
    if (embed) answer.env.KO_APP_EMBED = embed.path;
    try { process.execve!(args[0]!, args, answer.env); }
    catch (error) { await finish(tree, 1, message(error)); }
  } else if (replacement.type !== "own" && binding.type === "attached") {
    const env: Record<string, string> = Object.create(null);
    for (const [name, value] of Object.entries(answer.env)) if (value !== undefined) env[name] = value;
    binding.link.send({ type: "restart", args: answer.args, env });
    await drop(tree, binding.link);
  }
}

function take({ take = [] }: ArgSpec, env: NodeJS.ProcessEnv) {
  const taken: Record<string, string | undefined> = Object.create(null);
  for (const name of take) {
    taken[name] = env[name];
    delete env[name];
  }
  return taken;
}

async function inspect(binding: Binding, raw: string[], env: NodeJS.ProcessEnv, cwd: string) {
  const answer = (problems: Problem[]) => JSON.stringify(problems) + "\n";
  const tree: CheckTree = { type: "check", binding, state: { type: "running", timer: setTimeout(() => {
    void release(tree, 1, answer([{ path: process.argv[1]!, message: "The check did not end in 60 s" }]));
  }, 60_000) } };
  trees.add(tree);
  if (binding.type === "attached") binding.link.onEnd(() => { void release(tree); });
  takeGeneration(env);
  takeShellTitle(env);
  const problems: Problem[] = [];
  const failed = (error: unknown) => { problems.push({ path: process.argv[1]!, message: message(error) }); };
  try {
    await loadPage();
    const parsed = parse(inits.map(({ spec }) => spec), raw);
    const prepared = inits.map(({ spec, check }) => ({ check, taken: take(spec, env) }));
    if (parsed.type === "run") for (const [i, { check, taken }] of prepared.entries()) {
      try { problems.push(...await check?.(parsed.args[i] as never, { argv: parsed.argv, taken, env, cwd }) ?? []); }
      catch (error) { failed(error); }
    }
  } catch (error) { failed(error); }
  if (tree.state.type === "stopping") return;
  const output = answer(problems);
  if (problems.length) return release(tree, 1, output);
  if (binding.type === "own" || apps().some(live)) return release(tree, 0, output);
  binding.link.send({ type: "output", data: output });
  clearTimeout(tree.state.timer);
  tree.state = { type: "holding", timer: setTimeout(() => { void release(tree); }, 5 * 60_000) };
}

async function grow(binding: Binding, raw: string[], env: NodeJS.ProcessEnv, cwd: string, presentation: "app" | "placeholder" = "app") {
  const port = takePort(env);
  const saved = takeShellTitle(env);
  const restarted = env.KO_APP_CWD !== undefined;
  const tree: AppTree = { type: "app", binding, generation: takeGeneration(env), env, cwd, argv: raw, admission: rpcAdmission(), results: [], state: { type: "running" },
    bindCall(signal) { owners.set(signal, tree); },
    restarting: () => tree.state.type !== "running" && tree.state.reason === "restart",
    end() { stop("user"); }, voices: new Set(),
    titled(title) { tree.pageTitle = title; tree.title?.page(title); } };
  trees.add(tree);
  for (const other of trees) if (other.type === "check" && other.state.type === "holding") void release(other);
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
    const toolsEnv = toolEnvironment(env);
    const prepared = inits.map(({ spec, run }) => ({ run, taken: take(spec, env) }));
    tree.view = serve({ target: binding.type === "attached" ? remote(binding.link) : embed?.remote ?? (binding.browser || !env.KO_PANE ? "browser" : "pane"),
      port, tree, env, cwd, toolsEnv });
    const view = await tree.view;
    if (binding.type === "own") {
      view.on("end", () => stop("shutdown"));
      if (view.ended) stop("shutdown");
      if (stopping()) return;
      if (view.url) {
        if (new URL(view.url).port !== String(port)) await view.show();
        if (stopping()) return;
        process.stdout.write(`${view.url}\n`);
      }
    }
    if (stopping()) return;
    const write: Init["write"] = binding.type === "own" ? text => { process.stdout.write(text); } : data => binding.link.send({ type: "output", data });
    const terminal = view.surface?.type === "terminal";
    if (inits.every(({ spec }) => spec.title !== false) && !(terminal && binding.type === "own" && !process.stdout.isTTY)) {
      const title = viewTitle({ view, name: appTitle(), env, write, saved, waits: restarted && watched() });
      if (title) {
        tree.title = title;
        if (tree.pageTitle !== undefined) title.page(tree.pageTitle);
        const status = view.status;
        view.status = report => {
          const work = title.release();
          return work ? work.then(() => status(report)) : status(report);
        };
      }
    }
    const stubCwd = binding.type === "attached" ? tree.cwd : undefined;
    const generation: Init["generation"] = {
      id: tree.generation,
      async check(id) {
        const answer = generationAnswer(tree, id);
        const command = checkCommand(answer.env.PATH, stubCwd);
        return command ? checkHost([...command, "--ko-check", ...binding.type === "own" ? ownArgs(binding, answer.args) : answer.args], answer.env, answer.env.KO_APP_CWD) : [];
      },
      prepare(id) {
        const answer = generationAnswer(tree, id), command = restartCommand("fresh", answer.env.PATH, stubCwd);
        if (view.url) answer.env.KO_APP_PORT = new URL(view.url).port;
        return () => {
          if (stopping()) return;
          if (binding.type === "attached") try { saveGeneration(id, answer.env, cwd); } catch (error) { report(error); }
          void fell(tree, { reason: "restart", replacement: binding.type === "own" ? { type: "own", mode: "fresh", command, answer } : { type: "moved", answer } });
        };
      },
    };
    const ctx: Omit<Init, "taken"> = { view, argv: parsed.argv, env, cwd, stop, generation,
      pid: binding.type === "own" ? process.pid : binding.pid,
      tty: binding.type === "own" ? !!process.stdout.isTTY : view.surface?.type === "terminal",
      write };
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
    tree.title?.arm();
    tree.admission.ready();
  } catch (error) {
    if (!stopping()) await fell(tree, { reason: "failed", code: code(error), message: message(error) });
  }
}

// The signals keep their default: a command has no page and no teardown.
async function runCommand({ usage, help, run }: Command, args: string[], env: NodeJS.ProcessEnv) {
  let status = 0;
  try {
    takeGeneration(env);
    takePort(env);
    takeShellTitle(env);
    for (const { spec } of inits) take(spec, env);
    if (args.includes("--help") || args.includes("-h")) process.stdout.write(`Usage: ${usage}\n${help}\n`);
    else status = await run(args, { env, cwd: process.cwd(), write: text => { process.stdout.write(text); } });
  } catch (error) {
    status = code(error);
    const name = appName();
    report(name === undefined || status === 124 ? error : `${name}: ${message(error)}`);
  }
  await drain();
  process.exit(status);
}

export async function start(raw = process.argv.slice(2), presentation: "app" | "placeholder" = "app"): Promise<void> {
  registering = false;
  const path = raw[0]?.match(/^--ko-host=(.+)$/s)?.[1];
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  const command = presentation === "app" ? findCommand(inits.map(({ spec }) => spec), raw[0]) : undefined;
  if (command) return runCommand(command, raw.slice(1), process.env);
  process.on("uncaughtException", fault);
  process.on("exit", () => { for (const tree of apps()) for (const result of tree.results) invoke(result.exit); });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => {
      if (stopListening) {
        const closed = stopListening();
        if (!trees.size) void closed.then(() => process.exit(0));
      }
      for (const tree of trees) if (tree.type === "check") void release(tree);
      else void fell(tree, { reason: !stopListening && signal === "SIGINT" ? "user" : "shutdown" });
    });
  }
  if (path !== undefined) {
    stopListening = host(path, (link, args, env, cwd, pid) => {
      const binding = { type: "attached", link, pid } as const;
      void (args[0] === "--ko-check" ? inspect(binding, args.slice(1), env, cwd) : grow(binding, args, env, cwd));
    }, () => {
      void stopListening?.().then(() => process.exit(0));
    });
  } else if (raw[0] === "--ko-check") await inspect({ type: "own", browser: usesBrowser(raw) }, raw.slice(1), process.env, process.cwd());
  else await grow({ type: "own", browser: usesBrowser(raw) }, raw, process.env, process.cwd(), presentation);
}
