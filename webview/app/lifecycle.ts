import type { Webview } from "../index.ts";
import { parse, UsageError, usesBrowser, type Args, type ArgSpec } from "./args.ts";
import { host, remote, type Link } from "./host.ts";
import { owner, restartCommand, rpcAdmission, serve, stopWatching, type RestartMode } from "./server.ts";

export { UsageError, type Args, type ArgSpec };
export type StopReason = "user" | "shutdown" | "restart" | "failed";
export type Init = {
  view: Webview;
  argv: readonly string[];
  taken: Readonly<Record<string, string | undefined>>;
  env: NodeJS.ProcessEnv;
  cwd: string;
  tty: boolean;
  write(text: string): void;
  stop(reason: "user" | "shutdown"): void;
};
export type Teardown = (reason: StopReason) => void | Promise<void>;
export type Lifecycle<T = unknown> = {
  stop?: Teardown;
  restart?: () => { args: string[]; env: Record<string, string> };
  exit?: () => void;
  value?: T;
};
type Callback = (args: never, ctx: Init) => Promise<void | Lifecycle>;
const inits: { spec: ArgSpec; run: Callback }[] = [];
let registering = true;
type Binding = { type: "own"; browser: boolean } | { type: "attached"; link: Link };
type Tree = {
  binding: Binding;
  env: NodeJS.ProcessEnv;
  cwd: string;
  argv: string[];
  admission: ReturnType<typeof rpcAdmission>;
  teardowns: Teardown[];
  exits: (() => void)[];
  restart?: Lifecycle["restart"];
  values: unknown[];
  view?: Promise<Webview>;
  stopping: boolean;
};
type Halt = { reason: "user" | "shutdown" } | { reason: "failed"; code: number; message: string }
  | { reason: "restart"; mode: RestartMode; command: string[]; args: string[]; env: NodeJS.ProcessEnv };
const trees = new Set<Tree>();
let stopListening: (() => Promise<void>) | undefined;
let replacing = false;

export function onInit<T>(run: (args: Args<{}>, ctx: Init) => Promise<void | Lifecycle<T>>): (signal: AbortSignal) => T;
export function onInit<const S extends ArgSpec, T>(spec: S, run: (args: Args<S>, ctx: Init) => Promise<void | Lifecycle<T>>): (signal: AbortSignal) => T;
export function onInit(spec: ArgSpec | Callback, run?: Callback): (signal: AbortSignal) => unknown {
  if (!registering) throw new Error("onInit must run while the server bundle evaluates");
  const index = inits.length;
  inits.push(typeof spec === "function" ? { spec: {}, run: spec } : { spec, run: run! });
  return signal => {
    const tree = owner(signal) as Tree | undefined;
    if (!tree || !trees.has(tree)) throw new Error("Signal does not belong to a live app tree");
    return tree.values[index];
  };
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const report = (error: unknown) => process.stderr.write(`${message(error)}\n`);
const code = (error: unknown) => error instanceof UsageError ? 124 : 1;
const drain = () => Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(resolve => stream.write("", () => resolve()))));

function fault(error: unknown): never {
  void stopListening?.();
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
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

export function prepareAppRestart(mode: RestartMode) {
  if (!trees.size) throw new Error("App has not started");
  if (!stopListening && !process.execve) throw new Error("Node does not support restarting this app in place");
  const command = restartCommand(mode);
  const answer = (tree: Tree): Halt => {
    const { args, env } = tree.restart?.() ?? { args: tree.argv, env: {} };
    return { reason: "restart", mode, command, args, env: { ...tree.env, ...env } };
  };
  return () => {
    if (replacing) return;
    const live = [...trees].filter(tree => !tree.stopping);
    if (stopListening) {
      replacing = true;
      void stopListening();
      try {
        const plans = live.map(tree => ({ tree, halt: answer(tree) }));
        for (const { tree, halt } of plans) void fell(tree, halt);
      } catch (error) { fault(error); }
    } else if (live[0]) void fell(live[0], answer(live[0]));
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
  if (stopListening && [...trees].every(tree => tree.stopping)) void stopListening();
}

async function fell(tree: Tree, halt: Halt) {
  if (tree.stopping) return;
  tree.stopping = true;
  const { reason } = halt;
  tree.admission.stop();
  stopIfLast();
  if (reason === "failed" && tree.binding.type === "own") report(halt.message);
  const removeWatch = tree.binding.type === "own" ? stopWatching() : undefined;
  let expired = false;
  const deadline = Promise.withResolvers<void>();
  const timer = setTimeout(() => { expired = true; report(new Error("App teardown timed out")); deadline.resolve(); }, 5000);
  try {
    await Promise.race([deadline.promise, (async () => {
      for (const teardown of tree.teardowns.reverse()) {
        if (expired) break;
        try { await teardown(reason); }
        catch (error) { report(error); }
      }
    })()]);
  } finally { clearTimeout(timer); }
  if (tree.binding.type === "own") await drain();
  const view = await tree.view?.catch(() => undefined);
  if (halt.reason !== "restart" || halt.mode !== "prepared") {
    try { removeWatch?.(); } catch (error) { report(error); }
  }
  try { await view?.close(reason !== "restart"); }
  catch (error) { report(error); }
  if (halt.reason === "failed") return finish(tree, halt.code, tree.binding.type === "own" ? "" : halt.message);
  if (halt.reason !== "restart") return finish(tree, 0, "");
  switch (tree.binding.type) {
    case "own": {
      const args = [...halt.command, ...(tree.binding.browser && !usesBrowser(halt.args) ? ["--ko-browser"] : []), ...halt.args];
      await drain();
      try { process.execve!(args[0]!, args, halt.env); }
      catch (error) { await finish(tree, 1, message(error)); }
      return;
    }
    case "attached": {
      const { link } = tree.binding;
      const env: Record<string, string> = Object.create(null);
      for (const [name, value] of Object.entries(halt.env)) if (value !== undefined) env[name] = value;
      link.send({ type: "restart", args: halt.args, env });
      await drop(tree, link);
    }
  }
}

async function grow(binding: Binding, raw: string[], env: NodeJS.ProcessEnv, cwd: string, presentation: "app" | "placeholder" = "app") {
  const tree: Tree = { binding, env, cwd, argv: raw, admission: rpcAdmission(), teardowns: [], exits: [], values: [], stopping: false };
  trees.add(tree);
  const stop = (reason: "user" | "shutdown") => { void fell(tree, { reason }); };
  if (binding.type === "attached") binding.link.onEnd(() => stop("shutdown"));
  if (tree.stopping) return;
  try {
    const parsed = parse(inits.map(({ spec }) => spec), presentation === "app" ? raw : binding.type === "own" && binding.browser ? ["--ko-browser"] : [], binding.type);
    if (parsed.type === "help") {
      tree.stopping = true;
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
      admission: tree.admission.wait, tree, env });
    const view = await tree.view;
    if (binding.type === "own") {
      view.on("end", () => stop("shutdown"));
      if (view.ended) stop("shutdown");
      if (tree.stopping) return;
      if (view.url) {
        await view.show();
        if (tree.stopping) return;
        process.stdout.write(`${view.url}\n`);
      }
    }
    if (tree.stopping) return;
    const ctx: Omit<Init, "taken"> = { view, argv: parsed.argv, env, cwd: tree.cwd, stop,
      tty: binding.type === "own" ? !!process.stdout.isTTY : view.surface?.type === "terminal",
      write: binding.type === "own" ? text => { process.stdout.write(text); } : data => binding.link.send({ type: "output", data }) };
    let answer: Lifecycle["restart"];
    for (const [i, init] of prepared.entries()) {
      const lifecycle = await init.run(parsed.args[i] as never, { ...ctx, taken: init.taken });
      if (tree.stopping) return;
      if (lifecycle?.restart) {
        if (answer) throw new Error("A restart callback is already registered");
        answer = lifecycle.restart;
      }
      if (lifecycle?.stop) tree.teardowns.push(lifecycle.stop);
      if (lifecycle?.exit) tree.exits.push(lifecycle.exit);
      tree.values[i] = lifecycle?.value;
    }
    tree.restart = answer;
    tree.admission.ready();
  } catch (error) {
    if (!tree.stopping) await fell(tree, { reason: "failed", code: code(error), message: message(error) });
  }
}

export async function start(raw = process.argv.slice(2), presentation: "app" | "placeholder" = "app"): Promise<void> {
  registering = false;
  const end = raw.indexOf("--");
  const path = raw.slice(0, end === -1 ? raw.length : end).find(word => word.startsWith("--ko-host="))?.slice("--ko-host=".length);
  process.on("exit", () => { for (const tree of trees) for (const exit of tree.exits) exit(); });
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
    process.on("uncaughtException", fault);
    stopListening = host(path, (link, args, env, cwd) => { void grow({ type: "attached", link }, args, env, cwd); }, () => {
      void stopListening?.().then(() => process.exit(0));
    });
  } else await grow({ type: "own", browser: usesBrowser(raw) }, raw, process.env, process.cwd(), presentation);
}
