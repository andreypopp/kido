import { realpathSync } from "node:fs";
import { Socket } from "node:net";
import { isAbsolute, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { checkProject, type Approved } from "../dashboard-trust.ts";
import { endOwnGroup } from "../signals.ts";
import { hostTools } from "../tools/client.ts";
import { socketPath } from "../tools/socket.ts";
import { isInstance, isSecret, isSession, isUuid } from "../tools/wire.ts";
import { fatalLine, initInput, output, type Rows } from "./control.ts";
import { serviceHost } from "./host.ts";

const closeMs = 3900;

function record(value: unknown, ...keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) throw new Error();
  return value as Record<string, unknown>;
}

function path(value: unknown): string {
  if (typeof value !== "string" || !value.isWellFormed() || value.includes("\0")
      || !isAbsolute(value) || resolve(value) !== value) throw new Error();
  return value;
}

function decimal(value: unknown): string {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]{0,19})$/.test(value)
      || BigInt(value) > 18_446_744_073_709_551_615n) throw new Error();
  return value;
}

function directory({ root, device, inode }: Record<string, unknown>) {
  return { root: path(root), device: decimal(device), inode: decimal(inode) };
}

function bootstrap(value: unknown) {
  const init = record(value, "type", "project", "binding");
  if (init.type !== "init") throw new Error();
  const raw = record(init.project, "type", "root", "device", "inode",
    ...(init.project && Object.hasOwn(init.project, "external") ? ["external"] : []));
  if (raw.type !== "approved") throw new Error();
  const project: Approved = {
    type: "approved", ...directory(raw),
    ...(Object.hasOwn(raw, "external") && { external: directory(record(raw.external, "root", "device", "inode")) }),
  };
  const { socket, stateHome, instance, session, database, grant } =
    record(init.binding, "socket", "stateHome", "instance", "session", "database", "grant");
  if (!isInstance(instance) || !isSession(session) || !isUuid(database) || !isSecret(grant)) throw new Error();
  const binding = { socket: socketPath(path(socket)), stateHome: path(stateHome), instance, session, database, grant };
  if (realpathSync.native(process.cwd()) !== project.root) throw new Error();
  checkProject(project);
  return { project, binding };
}

// A service can leave child processes. The broker ends the group too, but the end of the pane can
// kill the broker before it gets there.
function exit(code: number): never {
  endOwnGroup();
  process.exit(code);
}

function run() {
  const control = new Socket({ fd: 3, readable: true, writable: true, allowHalfOpen: true });
  const writer = output((line, done) => { control.write(line, done); }, fail);
  const input = initInput(activate, fail);
  let scanTimer: NodeJS.Timeout | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let host: ReturnType<typeof serviceHost> | undefined;
  let stopping = false;
  let failed = false;
  let root = "";
  let dying = false;

  function fail() { stop(true); }

  function uncaught(error: unknown) {
    if (dying) return;
    dying = true;
    failed = true;
    if (!host) { fail(); return; }
    // fatal() also logs the error.
    const row = host.fatal(error);
    if (stopping) fail();
    else writer.fatal(fatalLine(root, row), fail);
  }

  function stop(fatal: boolean) {
    failed ||= fatal;
    if (stopping) return;
    stopping = true;
    input.stop();
    clearTimeout(scanTimer);
    clearInterval(heartbeat);
    writer.stop();
    control.pause();
    const grace = setTimeout(() => exit(1), closeMs);
    void (async () => {
      try { await host?.close(); }
      catch { failed = true; }
      clearTimeout(grace);
      control.destroy();
      exit(failed ? 1 : 0);
    })();
  }

  function activate(value: unknown) {
    const { project, binding } = bootstrap(value);
    let report: Rows | undefined;
    root = project.root;
    const worker = serviceHost(project, {
      tools: scope => hostTools(binding, scope),
      secrets: [binding.grant],
      report: rows => { report = rows; },
    });
    host = worker;
    async function scan() {
      if (stopping) return;
      try {
        checkProject(project);
        await worker.scan();
        if (stopping) return;
        if (worker.revoked) { fail(); return; }
        checkProject(project);
        if (report !== undefined) writer.report(project.root, report);
        report = undefined;
        if (!stopping) scanTimer = setTimeout(() => { void scan(); }, 250);
      } catch { fail(); }
    }
    writer.start(() => {
      heartbeat = setInterval(writer.alive, 1000);
      void scan();
    });
  }

  control.on("error", fail).on("close", fail).on("end", () => stop(!host));
  // No service code runs before the watchdog does.
  const watchdog = new Worker(new URL("./watchdog.ts", import.meta.url));
  watchdog.on("error", fail).on("exit", fail).once("message", () => {
    watchdog.unref();
    if (!stopping) control.on("data", input.read);
  });
  for (const signal of ["SIGINT", "SIGHUP", "SIGTERM"] as const) process.on(signal, () => stop(false));
  process.on("uncaughtException", uncaught);
  process.on("unhandledRejection", uncaught);
}

if (import.meta.main) {
  try { run(); }
  catch { process.exit(1); }
}
