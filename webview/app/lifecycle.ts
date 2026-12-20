import type { Webview } from "../index.ts";
import { parse, UsageError, usesBrowser, type Args, type ArgSpec } from "./args.ts";
import { restartCommand, rpcAdmission, serve, stopWatching, type RestartMode } from "./server.ts";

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
};
export type Teardown = (reason: StopReason) => void | Promise<void>;
export type Lifecycle = { stop?: Teardown; restart?: () => { args: string[]; env: Record<string, string> } };
type Callback = (args: never, ctx: Init) => Promise<void | Lifecycle>;
const inits: { spec: ArgSpec; run: Callback }[] = [];
let registering = true;
type Halt = { reason: Exclude<StopReason, "restart"> } | { reason: "restart"; mode: RestartMode; command: string[]; env: NodeJS.ProcessEnv };
let shutdown: ((halt: Halt) => Promise<void>) | undefined;
let prepare: ((mode: RestartMode) => () => void) | undefined;
export function onInit(run: (args: Args<{}>, ctx: Init) => Promise<void | Lifecycle>): void;
export function onInit<const S extends ArgSpec>(spec: S, run: (args: Args<S>, ctx: Init) => Promise<void | Lifecycle>): void;
export function onInit(spec: ArgSpec | Callback, run?: Callback): void {
  if (!registering) throw new Error("onInit must run while the server bundle evaluates");
  inits.push(typeof spec === "function" ? { spec: {}, run: spec } : { spec, run: run! });
}

export function stop(reason: "user" | "shutdown"): void {
  if (!shutdown) throw new Error("App has not started");
  void shutdown({ reason });
}

const report = (error: unknown) => process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);

export function restart(after?: Promise<void>): void {
  const run = prepareAppRestart("fresh");
  if (after) void after.then(() => {
    try { run(); }
    catch (error) { report(error); }
  }, () => {});
  else run();
}

export function prepareAppRestart(mode: RestartMode) {
  if (!prepare) throw new Error("App has not started");
  return prepare(mode);
}

export async function start(raw = process.argv.slice(2), presentation: "app" | "placeholder" = "app"): Promise<void> {
  registering = false;
  const drain = () => Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(resolve => stream.write("", () => resolve()))));
  let parsed: ReturnType<typeof parse>;
  try { parsed = parse(inits.map(({ spec }) => spec), presentation === "app" ? raw : usesBrowser(raw) ? ["--ko-browser"] : []); }
  catch (error) {
    process.exitCode = error instanceof UsageError ? 124 : 1;
    report(error);
    await drain();
    process.exit();
  }
  if (parsed.type === "help") {
    process.stdout.write(`${parsed.text}\n`);
    await drain();
    process.exit(0);
  }
  let stopping = false;
  let restartAnswer: Lifecycle["restart"];
  prepare = mode => {
    if (!process.execve) throw new Error("Node does not support restarting this app in place");
    const command = restartCommand(mode);
    return () => {
      if (stopping) return;
      const { args, env } = restartAnswer?.() ?? { args: presentation === "app" ? parsed.argv : raw, env: {} };
      void shutdown?.({ reason: "restart", mode, command: [...command, ...(parsed.browser && !usesBrowser(args) ? ["--ko-browser"] : []), ...args],
        env: { ...process.env, ...env } });
    };
  };
  const admission = rpcAdmission();
  const teardowns: Teardown[] = [];
  let opening: Promise<Webview>;
  shutdown = async halt => {
    if (stopping) return;
    const { reason } = halt;
    stopping = true;
    admission.stop();
    const removeWatch = stopWatching();
    let expired = false;
    const deadline = Promise.withResolvers<void>();
    const timer = setTimeout(() => { expired = true; report(new Error("App teardown timed out")); deadline.resolve(); }, 5000);
    try {
      await Promise.race([deadline.promise, (async () => {
        for (const teardown of teardowns.reverse()) {
          if (expired) break;
          try { await teardown(reason); }
          catch (error) { report(error); }
        }
      })()]);
    } finally { clearTimeout(timer); }
    await drain();
    const view = await opening.catch(() => undefined);
    if (halt.reason !== "restart" || halt.mode !== "prepared") {
      try { removeWatch?.(); } catch (error) { report(error); await drain(); }
    }
    try { await view?.close(reason !== "restart"); }
    catch (error) { report(error); await drain(); }
    if (halt.reason === "restart") {
      try {
        process.execve!(halt.command[0]!, halt.command, halt.env);
      } catch (error) { report(error); await drain(); process.exitCode = 1; }
    }
    process.exit();
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => { void shutdown?.({ reason: signal === "SIGINT" ? "user" : "shutdown" }); });
  }
  const prepared = inits.map(({ spec, run }) => {
    const values: Record<string, string | undefined> = Object.create(null);
    for (const name of spec.take ?? []) {
      values[name] = process.env[name];
      delete process.env[name];
    }
    return { run, taken: values };
  });
  opening = serve({ target: parsed.browser ? "browser" : undefined, admission: admission.wait });
  try {
    const view = await opening;
    view.on("end", () => stop("shutdown"));
    if (view.ended) stop("shutdown");
    if (stopping) return;
    if (view.url) {
      await view.show();
      if (stopping) return;
      process.stdout.write(`${view.url}\n`);
    }
    const ctx: Omit<Init, "taken"> = { view, argv: parsed.argv, env: process.env, cwd: process.cwd(), tty: !!process.stdout.isTTY, write: text => { process.stdout.write(text); } };
    let answer: Lifecycle["restart"];
    for (const [i, init] of prepared.entries()) {
      const lifecycle = await init.run(parsed.args[i] as never, { ...ctx, taken: init.taken });
      if (stopping) return;
      if (lifecycle?.restart) {
        if (answer) throw new Error("A restart callback is already registered");
        answer = lifecycle.restart;
      }
      if (lifecycle?.stop) teardowns.push(lifecycle.stop);
    }
    restartAnswer = answer;
    admission.ready();
  } catch (error) {
    if (stopping) return;
    process.exitCode = error instanceof UsageError ? 124 : 1;
    report(error);
    await shutdown({ reason: "failed" });
  } finally { inits.length = 0; }
}
