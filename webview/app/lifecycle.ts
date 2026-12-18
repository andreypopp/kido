import type { Webview } from "../index.ts";
import { parse, UsageError, type Args, type ArgSpec } from "./args.ts";
import { rpcAdmission, serve } from "./server.ts";

export { UsageError, type Args, type ArgSpec };
export type StopReason = "user" | "shutdown" | "restart" | "failed";
export type Init = { view: Webview; argv: readonly string[] };
export type Teardown = (reason: StopReason) => void | Promise<void>;
type Callback = (args: never, ctx: Init) => Promise<void | Teardown>;
const inits: { spec: ArgSpec; run: Callback }[] = [];
let registering = true;
type Halt = { reason: Exclude<StopReason, 'restart'> } | { reason: 'restart'; file: string; args: readonly string[]; env: Record<string, string> };
let shutdown: ((halt: Halt) => Promise<void>) | undefined;

export function onInit(run: (args: Args<{}>, ctx: Init) => Promise<void | Teardown>): void;
export function onInit<const S extends ArgSpec>(spec: S, run: (args: Args<S>, ctx: Init) => Promise<void | Teardown>): void;
export function onInit(spec: ArgSpec | Callback, run?: Callback): void {
  if (!registering) throw new Error("onInit must run while the server bundle evaluates");
  inits.push(typeof spec === "function" ? { spec: {}, run: spec } : { spec, run: run! });
}

export function stop(reason: "user" | "shutdown"): void {
  if (!shutdown) throw new Error("App has not started");
  void shutdown({ reason });
}

export function restart(file: string, args: readonly string[], env: Record<string, string>): void {
  if (!shutdown) throw new Error("App has not started");
  void shutdown({ reason: 'restart', file, args, env });
}

export async function start(raw = process.argv.slice(2)): Promise<void> {
  registering = false;
  const report = (error: unknown) => process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  const drain = () => Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(resolve => stream.write("", () => resolve()))));
  let parsed: ReturnType<typeof parse>;
  try { parsed = parse(inits.map(({ spec }) => spec), raw); }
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
  const admission = rpcAdmission();
  const teardowns: Teardown[] = [];
  let stopping = false;
  let opening: Promise<Webview>;
  shutdown = async halt => {
    if (stopping) return;
    const { reason } = halt;
    stopping = true;
    admission.stop();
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
    try { await view?.close(reason !== "restart"); }
    catch (error) { report(error); await drain(); }
    if (halt.reason === 'restart') {
      try {
        if (!process.execve) throw Error('this node has no process.execve');
        const args = [...halt.args];
        const end = args.indexOf('--');
        if (view?.url) args.splice(end === -1 ? args.length : end, 0, '--ko-browser');
        process.execve(halt.file, [halt.file, ...args], { ...process.env, ...halt.env });
      } catch (error) { report(error); await drain(); process.exitCode = 1; }
    }
    process.exit();
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => { void shutdown?.({ reason: signal === "SIGINT" ? "user" : "shutdown" }); });
  }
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
    const ctx: Init = { view, argv: parsed.argv };
    for (const [i, init] of inits.entries()) {
      const teardown = await init.run(parsed.args[i] as never, ctx);
      if (stopping) return;
      if (teardown) teardowns.push(teardown);
    }
    admission.ready();
  } catch (error) {
    if (stopping) return;
    process.exitCode = error instanceof UsageError ? 124 : 1;
    report(error);
    await shutdown({ reason: "failed" });
  } finally { inits.length = 0; }
}
