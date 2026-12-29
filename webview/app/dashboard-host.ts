import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { webview, type Webview } from "../index.ts";
import type { components } from "../ko-api.d.ts";
import { appView } from "./dashboard-launch.ts";
import type { Approved } from "./dashboard-trust.ts";
import type { DashboardSnapshot } from "./dashboard-types.ts";
import { renderDashboard } from "./dashboard/document.ts";
import { dispatcher, rpcAdmission } from "./server.ts";

type NewWindow = components["schemas"]["NewWindow"];
type Placement = components["schemas"]["Placement"];
type Init = { type: "init"; project: Approved; owner: string; session: string };
const limit = 65536;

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
  if (!record(value) || value.type !== "init" || typeof value.owner !== "string"
      || typeof value.session !== "string" || !record(value.project)) return false;
  const { project } = value;
  return project.type === "approved" && (project.external === undefined || directory(project.external)) && directory(project);
}

export function supervisor(socket: Socket, owner: string, deadlines = { init: 3000, partial: 3000, open: 12000 }) {
  const life = new AbortController();
  const { promise: ready, resolve, reject } = Promise.withResolvers<Init>();
  const unavailable = new Error("Dashboard authorization ended.");
  const refused = new Error("Cannot open this app.");
  let starting = true;
  let pending: ReturnType<typeof Promise.withResolvers<Placement>> | undefined;
  let timeout = setTimeout(fail, deadlines.init);
  let partial: NodeJS.Timeout | undefined;
  const line = Buffer.alloc(limit);
  let used = 0;

  function fail() {
    if (life.signal.aborted) return;
    clearTimeout(timeout);
    clearTimeout(partial);
    life.abort(unavailable);
    reject(unavailable);
    pending?.reject(unavailable);
    pending = undefined;
    socket.pause();
  }
  socket.on("error", fail).on("close", fail).on("end", fail);
  socket.on("data", (chunk: Buffer) => {
    if (life.signal.aborted) return;
    const lf = chunk.indexOf(10);
    if (used + chunk.length > limit || (lf !== -1 && lf !== chunk.length - 1)) { fail(); return; }
    chunk.copy(line, used);
    used += chunk.length;
    if (lf === -1) {
      if (used === limit || (!starting && !pending)) { fail(); return; }
      partial ??= setTimeout(fail, deadlines.partial);
      return;
    }
    clearTimeout(partial);
    partial = undefined;
    try {
      const bytes = line.subarray(0, used - 1);
      if (!isUtf8(bytes)) { fail(); return; }
      const value: unknown = JSON.parse(bytes.toString());
      used = 0;
      if (starting && init(value) && value.owner === owner) {
        starting = false;
        clearTimeout(timeout);
        resolve(value);
      } else if (pending && record(value) && value.type === "opened" && record(value.placement)) {
        clearTimeout(timeout);
        pending.resolve(value.placement as Placement);
        pending = undefined;
      } else if (pending && record(value) && value.type === "error") {
        clearTimeout(timeout);
        pending.reject(refused);
        pending = undefined;
      } else fail();
    } catch { fail(); }
  });
  return {
    ready, signal: life.signal, stop: fail,
    async open(body: NewWindow, signal?: AbortSignal): Promise<Placement> {
      life.signal.throwIfAborted();
      if (starting || pending) throw refused;
      const bytes = Buffer.from(JSON.stringify({ type: "open", body }) + "\n");
      if (bytes.length > limit) throw refused;
      signal?.throwIfAborted();
      pending = Promise.withResolvers<Placement>();
      const { promise } = pending;
      timeout = setTimeout(fail, deadlines.open);
      socket.write(bytes, error => { if (error) fail(); });
      return promise;
    },
  };
}

async function host() {
  const { HOME, KO_SOCKET, KO_PANE, KO_PANE_TOKEN, KO_DASHBOARD_KO: ko } = process.env;
  if (!process.stdout.isTTY || !path(ko) || !path(KO_SOCKET) || !KO_PANE || !/^pane_(0|[1-9][0-9]{0,19})$/.test(KO_PANE)
    || !KO_PANE_TOKEN || !/^[0-9a-f]{32}$/.test(KO_PANE_TOKEN)) throw new Error();
  const socket = new Socket({ fd: 3, readable: true, writable: true, allowHalfOpen: true });
  const edge = supervisor(socket, KO_PANE);
  const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
  for (const signal of signals) process.on(signal, edge.stop);
  let view: Webview | null = null;
  let showing: Promise<void> | undefined;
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
      services: { kind: "unavailable", reason: "This build does not run services." },
    } satisfies DashboardSnapshot;
    edge.signal.throwIfAborted();
    const admission = rpcAdmission();
    edge.signal.addEventListener("abort", admission.stop, { once: true });
    let opening = false;
    const dispatch = dispatcher({ dashboard: { streams: {}, bytes: {}, calls: {
      snapshot: { values: 0, uploads: false, async run() { return snapshot; } },
      open: { values: 1, uploads: false, async run(id: string, signal: AbortSignal) {
        if (opening) throw new Error("An app is already opening.");
        opening = true;
        try {
          await inventory.open(id, signal);
        } catch { throw new Error("Cannot open this app."); }
        finally { opening = false; }
      } },
    } } }, build, undefined, { admission, bindCall() {}, restarting: () => false, end: edge.stop, voices: new Set(), stopScope: "build" });
    const server = createServer((request, response) => {
      response.setHeader("Cache-Control", "no-store");
      if (edge.signal.aborted) response.writeHead(503).end();
      else if (dispatch(request, response)) return;
      else if (request.url === "/" && request.method === "GET") response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(document);
      else response.writeHead(404).end();
    });
    view = await webview(server, { target: "pane", ko, timeoutMs: 1000, env: { HOME, PATH: dirname(ko), KO_SOCKET, KO_PANE, KO_PANE_TOKEN } });
    if (edge.signal.aborted) return;
    if (view?.surface?.type !== "terminal") throw new Error();
    admission.ready();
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
    try { await showing; await view?.close(); }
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
