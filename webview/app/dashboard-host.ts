import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";
import { webview, type Webview } from "../index.ts";
import type { components } from "../ko-api.d.ts";
import { appView, wireId } from "./dashboard-launch.ts";
import { appLauncher, NotStarted, type PaneFacts } from "./dashboard-place.ts";
import type { Approved } from "./dashboard-trust.ts";
import type { AppList, DashboardSnapshot, DashboardTable, LaunchPlace, LogEntry, LogTarget, Opened, PlaceState } from "./dashboard-types.ts";
import { readLog } from "./dashboard-services/log.ts";
import { renderDashboard } from "./dashboard/document.ts";
import { dispatcher, rpcAdmission } from "./server.ts";
import { viewTitle } from "./title.ts";
import { isServiceRow } from "./tools/wire.ts";
import { errorBytes, stackBytes, stackLines } from "./dashboard-services/errors.ts";

type NewWindow = components["schemas"]["NewWindow"];
type Placement = components["schemas"]["Placement"];
type Init = { type: "init"; project: Approved; owner: string; session: string; services: true };
type Services = DashboardSnapshot["services"];
type Pending = { kind: "open"; reply: ReturnType<typeof Promise.withResolvers<Placement>> }
  | { kind: "services"; reply: ReturnType<typeof Promise.withResolvers<Services>> }
  | { kind: "tables"; reply: ReturnType<typeof Promise.withResolvers<DashboardTable[]>> }
  | { kind: "panes"; reply: ReturnType<typeof Promise.withResolvers<PaneFacts[]>> }
  | { kind: "place" | "close"; reply: ReturnType<typeof Promise.withResolvers<boolean>> };
type Canceled = Pick<AbortSignal, "throwIfAborted">;
const limit = 65536;
const servicesLimit = 4194304;

function fields(value: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function path(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && !value.includes("\0");
}

function directory(value: unknown): value is Omit<Approved, "type" | "external"> {
  return record(value) && path(value.root) && [value.device, value.inode].every(n =>
    typeof n === "string" && /^(0|[1-9][0-9]{0,19})$/.test(n));
}

function init(value: unknown): value is Init {
  if (!record(value) || value.type !== "init" || !wireId(value.owner, "pane_")
      || !wireId(value.session, "session_") || !record(value.project)
      || value.services !== true || !fields(value, "type", "owner", "session", "project", "services")) return false;
  const { project } = value;
  const { external } = project;
  return project.type === "approved" && fields(project, "type", "root", "device", "inode", ...(external === undefined ? [] : ["external"]))
    && directory(project) && (external === undefined || record(external) && fields(external, "root", "device", "inode") && directory(external));
}

const controls = /[\p{Cc}\p{Cf}]/u;

export function isErrorLine(value: unknown): value is string {
  return typeof value === "string" && !!value && value.isWellFormed() && !controls.test(value)
    && Buffer.byteLength(value) <= errorBytes;
}

export function isStack(value: unknown): value is string {
  return typeof value === "string" && !!value && value.isWellFormed() && !controls.test(value.replaceAll("\n", ""))
    && value.split("\n").length <= stackLines && Buffer.byteLength(value) <= stackBytes;
}

function serviceSnapshot(value: Record<string, unknown>): Services | undefined {
  const directory = ".koapp/services";
  if (value.type === "services_unavailable" && fields(value, "type")) {
    return { kind: "unavailable", reason: "The service snapshot is too large." };
  }
  if (value.type !== "services" || !fields(value, "type", "rows", "failures")
    || !Array.isArray(value.rows) || value.rows.length > 128 || !value.rows.every(isServiceRow)
    || !Array.isArray(value.failures) || value.failures.length > 2048) return;
  if (new Set(value.rows.map(row => row.connection)).size !== value.rows.length) return;
  const rows: Extract<Services, { kind: "live" }>["rows"][number][] = value.rows.map(row => ({
    kind: row.ready ? "ready" : "connected", key: row.connection, id: row.id, name: row.name,
    title: row.title, description: row.description, connectedAt: Date.parse(row.connected_at), tools: row.tools,
  }));
  for (const failure of value.failures) {
    if (!record(failure) || typeof failure.path !== "string" || !failure.path.isWellFormed() || controls.test(failure.path)) return;
    if (failure.path !== directory) {
      const name = failure.path.slice(directory.length + 1);
      if (!failure.path.startsWith(`${directory}/`) || !name || name === "." || name === ".." || name.length > 512 || name.includes("/")) return;
    }
    const { path, stack } = failure;
    if (failure.kind === "starting" && fields(failure, "kind", "path", "step") && isErrorLine(failure.step)) {
      rows.push({ kind: "starting", path, step: failure.step });
    } else if (failure.kind === "failed" && isErrorLine(failure.error)
      && fields(failure, "kind", "path", "error", ...(stack === undefined ? [] : ["stack"]))
      && (stack === undefined || isStack(stack))) {
      rows.push({ kind: "failed", path, error: failure.error, ...(stack !== undefined && { stack: stack as string }) });
    } else return;
  }
  if (Buffer.byteLength(JSON.stringify({ type: "report", failures: value.failures })) + 1 > limit) return;
  return { kind: "live", rows };
}

function tableName(value: unknown): value is DashboardTable {
  return record(value) && fields(value, "service", "name") && [value.service, value.name].every(name =>
    typeof name === "string" && !!name && name.isWellFormed() && !controls.test(name));
}

function paneFacts(value: unknown): value is PaneFacts {
  return record(value) && fields(value, "pane", "state", "beside", "serving", "closeable", "children")
    && wireId(value.pane, "pane_") && (value.state === "starting" || value.state === "live")
    && [value.beside, value.serving, value.closeable, value.children].every(flag => typeof flag === "boolean");
}

export function supervisor(socket: Socket, owner: string, deadlines: { init: number; partial: number; open: number; services?: number } = { init: 3000, partial: 3000, open: 12000 }) {
  const life = new AbortController();
  const { promise: ready, resolve, reject } = Promise.withResolvers<Init>();
  const unavailable = new Error("Dashboard authorization ended.");
  const refused = new Error("Cannot open this app.");
  let grant: Init | undefined;
  let pending: Pending | undefined;
  let timeout = setTimeout(fail, deadlines.init);
  let partial: NodeJS.Timeout | undefined;
  let line = Buffer.alloc(limit);
  let used = 0;

  function fail() {
    if (life.signal.aborted) return;
    clearTimeout(timeout);
    clearTimeout(partial);
    life.abort(unavailable);
    reject(unavailable);
    pending?.reply.reject(unavailable);
    pending = undefined;
    socket.pause();
  }
  socket.on("error", fail).on("close", fail).on("end", fail);
  socket.on("data", (chunk: Buffer) => {
    if (life.signal.aborted) return;
    const lf = chunk.indexOf(10);
    const frameLimit = pending?.kind === "services" || pending?.kind === "tables" ? servicesLimit : limit;
    if ((grant && !pending) || used + chunk.length > frameLimit || (lf !== -1 && lf !== chunk.length - 1)) { fail(); return; }
    chunk.copy(line, used);
    used += chunk.length;
    if (lf === -1) {
      if (used === frameLimit) { fail(); return; }
      partial ??= setTimeout(fail, deadlines.partial);
      return;
    }
    clearTimeout(partial);
    partial = undefined;
    try {
      const bytes = line.subarray(0, used - 1);
      if (!isUtf8(bytes) || bytes.includes(13)) { fail(); return; }
      const value: unknown = JSON.parse(bytes.toString());
      used = 0;
      if (!grant && init(value) && value.owner === owner) {
        grant = value;
        resolve(value);
      } else if (pending?.kind === "services" && grant && record(value)) {
        const snapshot = bytes.length < limit || value.type === "services" ? serviceSnapshot(value) : undefined;
        if (!snapshot) { fail(); return; }
        pending.reply.resolve(snapshot);
      } else if (pending?.kind === "open" && grant && record(value)) {
        const { placement } = value;
        if (value.type === "opened" && fields(value, "type", "placement") && record(placement)
          && fields(placement, "session", "window", "pane") && placement.session === grant.session
          && wireId(placement.window, "window_") && wireId(placement.pane, "pane_")) {
          pending.reply.resolve({ session: grant.session, window: placement.window, pane: placement.pane });
        } else if (value.type === "error" && fields(value, "type")) pending.reply.reject(refused);
        else { fail(); return; }
      } else if (pending?.kind === "tables" && grant && record(value)) {
        if (value.type === "tables" && fields(value, "type", "tables") && Array.isArray(value.tables) && value.tables.every(tableName)) {
          pending.reply.resolve(value.tables);
        } else if (value.type === "error" && fields(value, "type") && bytes.length < limit) {
          pending.reply.reject(new Error("Cannot read the tables."));
        } else { fail(); return; }
      } else if (pending?.kind === "panes" && record(value) && value.type === "panes" && fields(value, "type", "panes")
        && Array.isArray(value.panes) && value.panes.every(paneFacts)) {
        pending.reply.resolve(value.panes);
      } else if ((pending?.kind === "place" || pending?.kind === "close") && record(value)
        && (value.type === "done" || value.type === "error") && fields(value, "type")) {
        pending.reply.resolve(value.type === "done");
      } else { fail(); return; }
      clearTimeout(timeout);
      pending = undefined;
    } catch { fail(); }
  });
  // One exchange at a time on the socket, in the order of the calls.
  let turn: Promise<unknown> = Promise.resolve();
  function exchange(kind: Pending["kind"], request: object, deadline: number, signal?: Canceled) {
    const done = turn.then(async () => {
      life.signal.throwIfAborted();
      if (!grant) throw unavailable;
      const bytes = Buffer.from(JSON.stringify(request) + "\n");
      if (bytes.length > limit) throw refused;
      signal?.throwIfAborted();
      const reply = Promise.withResolvers<never>();
      if ((kind === "services" || kind === "tables") && line.length !== servicesLimit) line = Buffer.alloc(servicesLimit);
      pending = { kind, reply } as unknown as Pending;
      timeout = setTimeout(fail, deadline);
      socket.write(bytes, error => { if (error) fail(); });
      return reply.promise;
    });
    turn = done.catch(() => {});
    return done;
  }
  return {
    ready, signal: life.signal, stop: fail,
    open(body: NewWindow, signal?: Canceled) {
      return exchange("open", { type: "open", body }, deadlines.open, signal) as Promise<Placement>;
    },
    services(signal?: Canceled) {
      return exchange("services", { type: "services" }, deadlines.services ?? 5000, signal) as Promise<Services>;
    },
    tables() {
      return exchange("tables", { type: "tables" }, deadlines.services ?? 5000) as Promise<DashboardTable[]>;
    },
    panes(signal?: Canceled) {
      return exchange("panes", { type: "panes" }, deadlines.open, signal) as Promise<PaneFacts[]>;
    },
    place(pane: string, over: string | undefined, signal?: Canceled) {
      return exchange("place", { type: "place", pane, over }, deadlines.open, signal) as Promise<boolean>;
    },
    close(pane: string, signal?: Canceled) {
      return exchange("close", { type: "close", pane }, deadlines.open, signal) as Promise<boolean>;
    },
  };
}

function logTarget(value: unknown): value is LogTarget {
  return record(value) && (fields(value, "file") && typeof value.file === "string"
    || fields(value, "name") && typeof value.name === "string");
}

export function dashboardCalls(edge: ReturnType<typeof supervisor>, snapshot: DashboardSnapshot, inventory: Awaited<ReturnType<typeof appView>>,
  launcher: ReturnType<typeof appLauncher>,
  entries: (target: LogTarget) => Promise<LogEntry[]> = async () => []) {
  let logRead: Promise<unknown> = Promise.resolve();
  let opening: Promise<Opened> | undefined;
  let reading: { reply: Promise<Services>; subscribe(signal: AbortSignal): void } | undefined;
  let listing: Promise<AppList> | undefined;
  let tabling: Promise<DashboardTable[]> | undefined;
  // A page which loads again starts with the last good list.
  let current = snapshot;
  return {
    snapshot: { values: 0, uploads: false, async run() { return current; } },
    apps: { values: 0, uploads: false, run(): Promise<AppList> {
      return listing ??= inventory.list()
        .then(({ apps, issues }): AppList => {
          current = { ...current, apps, issues };
          return { apps, issues };
        }, (error: Error): AppList => ({ error: error.message }))
        .finally(() => { listing = undefined; });
    } },
    services: { values: 0, uploads: false, async run(signal: AbortSignal): Promise<Services> {
      signal.throwIfAborted();
      if (!reading) {
        // A read which waits for its turn goes only if a caller still wants it.
        const wanted = new Set<AbortSignal>();
        const reply = edge.services({ throwIfAborted() {
          if (!wanted.size) throw new Error("Service read canceled.");
        } }).catch((): Services => ({ kind: "disconnected", reason: "The service feed ended." }))
          .finally(() => { reading = undefined; });
        reading = { reply, subscribe(signal) {
          wanted.add(signal);
          signal.addEventListener("abort", () => { wanted.delete(signal); }, { once: true });
        } };
      }
      reading.subscribe(signal);
      return reading.reply;
    } },
    tables: { values: 0, uploads: false, async run(signal: AbortSignal): Promise<DashboardTable[]> {
      signal.throwIfAborted();
      return tabling ??= edge.tables().finally(() => { tabling = undefined; });
    } },
    logs: { values: 1, uploads: false, async run(target: unknown, signal: AbortSignal): Promise<LogEntry[]> {
      if (!logTarget(target)) throw new Error("Cannot read the log.");
      // One read at a time.
      const reply = logRead.then(() => {
        signal.throwIfAborted();
        edge.signal.throwIfAborted();
        return entries(target);
      });
      logRead = reply.catch(() => {});
      return reply.catch(() => { throw new Error("Cannot read the log."); });
    } },
    open: { values: 2, uploads: false, async run(id: string, place: LaunchPlace, signal: AbortSignal): Promise<Opened> {
      if (place !== "beside" && place !== "tab") throw new Error("Cannot open this app.");
      if (opening) throw new Error("An app is already opening.");
      signal.throwIfAborted();
      // A launch which started belongs to the host: a page which loads again must not cut it in half.
      return opening = launcher.open(id, place, edge.signal)
        .catch((error: unknown) => { throw new Error(error instanceof NotStarted ? error.message : "Cannot open this app."); })
        .finally(() => { opening = undefined; });
    } },
    place: { values: 0, uploads: false, async run(signal: AbortSignal): Promise<PlaceState> {
      return launcher.state(AbortSignal.any([signal, edge.signal])).catch(() => { throw new Error("Cannot read the app panes."); });
    } },
  } as const;
}

async function host() {
  const { HOME, KO_SOCKET, KO_PANE, KO_PANE_TOKEN, KO_DASHBOARD_KO: ko } = process.env;
  if (!process.stdout.isTTY || !path(ko) || !path(KO_SOCKET) || !wireId(KO_PANE, "pane_")
    || !KO_PANE_TOKEN || !/^[0-9a-f]{32}$/.test(KO_PANE_TOKEN)) throw new Error();
  const socket = new Socket({ fd: 3, readable: true, writable: true, allowHalfOpen: true });
  const edge = supervisor(socket, KO_PANE);
  const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
  for (const signal of signals) process.on(signal, edge.stop);
  let view: Webview | null = null;
  let showing: Promise<void> | undefined;
  let title: ReturnType<typeof viewTitle>;
  // The terminal can be gone when the shell's title goes back.
  process.stdout.on("error", () => {});
  try {
    const { project, owner, session } = await edge.ready;
    edge.signal.throwIfAborted();
    const build = randomUUID();
    const asset = join(import.meta.dirname, "../../build/koapp/share/koapp-dashboard/index.html");
    const template = await readFile(asset, { encoding: "utf8", signal: edge.signal });
    const document = renderDashboard(template, build);
    edge.signal.throwIfAborted();
    const inventory = await appView(project, { owner, session, postIfCurrent: edge.open });
    const snapshot = {
      project: project.root, apps: inventory.apps, issues: inventory.issues,
      services: { kind: "connecting" },
    } satisfies DashboardSnapshot;
    edge.signal.throwIfAborted();
    const admission = rpcAdmission();
    edge.signal.addEventListener("abort", admission.stop, { once: true });
    const launcher = appLauncher(edge, inventory);
    const dispatch = dispatcher({ dashboard: { streams: {}, bytes: {}, calls: dashboardCalls(edge, snapshot, inventory, launcher, target => readLog(project, target)) } },
      build, undefined, { admission, bindCall() {}, restarting: () => false, end: edge.stop, voices: new Set(), stopScope: "build" });
    const server = createServer((request, response) => {
      response.setHeader("Cache-Control", "no-store");
      if (edge.signal.aborted) response.writeHead(503).end();
      else if (dispatch(request, response)) return;
      else if (request.url === "/" && request.method === "GET") response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(document);
      else response.writeHead(404).end();
    });
    const env = { HOME, PATH: dirname(ko), KO_SOCKET, KO_PANE, KO_PANE_TOKEN };
    view = await webview(server, { target: "pane", ko, timeoutMs: 1000, env });
    if (edge.signal.aborted) return;
    if (view?.surface?.type !== "terminal") throw new Error();
    admission.ready();
    title = viewTitle({ view, name: `${basename(project.root)}: dashboard`, env, write: text => { process.stdout.write(text); } });
    title?.arm();
    const show = () => {
      if (view?.supported && !showing && !edge.signal.aborted) {
        showing = view.show("/").catch(() => { process.exitCode = 1; edge.stop(); });
      }
    };
    view.on("supported", show);
    show();
    await new Promise<void>(resolve => edge.signal.aborted ? resolve() : edge.signal.addEventListener("abort", () => resolve(), { once: true }));
  } catch (error) {
    if (!edge.signal.aborted) throw error;
  } finally {
    edge.stop();
    try { await showing; await view?.close(); await title?.end(); }
    finally {
      socket.destroy();
      for (const signal of signals) process.off(signal, edge.stop);
    }
  }
}

if (import.meta.main) {
  try { await host(); }
  catch { process.stderr.write("Cannot start the dashboard. Check the checkout build and terminal.\n"); process.exitCode = 1; }
}
