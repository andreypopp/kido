import type { ChildProcess } from "node:child_process";
import type { components } from "../webview/ko-api.d.ts";
import type { NotifyLevel } from "./koa-records.ts";
import { apiCall, KO_TIMEOUT_MS, lineReader, openStream, type CommandEnv } from "./runtime-exec.ts";
import { errorText } from "./text.ts";
import { later } from "./koa-timer.ts";

type Api = components["schemas"];
type Run = { cancelled: boolean; lost: boolean };
type Ended = (end: FloatEnd) => Promise<void>;
type Stage = { type: "idle" } | { type: "opening"; run: Run; done: Promise<{ pane: string } | { error: string }> } | { type: "open"; pane: string; observer: ChildProcess; ended: Ended } | { type: "closing"; pane?: string; done: Promise<void> };
export type FloatEnd = { type: "dead"; cause: Api["Cause"] } | { type: "removed" } | { type: "lost" } | { type: "cancelled" };

const STALE_RETRIES = 3;

const leaves = (node: Api["LeafNode"]): string[] => "children" in node ? node.children.flatMap(leaves) : [node.pane];
const draftNode = (node: Api["LeafNode"]): Api["DraftLeafNode"] => "children" in node ? { split: node.split, children: node.children.map(draftNode) } : { pane: node.pane, cols: node.cols, rows: node.rows };
const draftWindow = (window: Api["Window"]): Api["DraftWindow"] => ({
  id: window.id, name: window.name, vars: window.vars, cols: window.cols, rows: window.rows,
  ...(window.cell_px ? { cell_px: window.cell_px } : {}), ...(window.zoom ? { zoom: window.zoom } : {}),
  tree: draftNode(window.tree),
});

type Spot = { type: "tiled"; window: Api["Window"] } | { type: "float"; float: Api["Float"] };

const FLOAT = { cols: 96, rows: 32 };
type Rect = { x: number; y: number; cols: number; rows: number };

/** One size and one place in the window, whatever the size and the place of the koa pane in it. */
export function floatRect(spot: Spot): Rect {
  if (spot.type === "float") {
    const { x, y, cols, rows } = spot.float;
    return { x: Math.max(1, x + Math.floor((cols - FLOAT.cols) / 2)), y: Math.max(1, y + Math.floor((rows - FLOAT.rows) / 3)), ...FLOAT };
  }
  const { window } = spot;
  const cols = Math.max(1, Math.min(FLOAT.cols, window.cols - 2)), rows = Math.max(1, Math.min(FLOAT.rows, window.rows - 2));
  return { x: Math.max(1, Math.floor((window.cols - cols) / 2)), y: Math.max(1, Math.floor((window.rows - rows) / 3)), cols, rows };
}

export async function placeFloat(pane: Api["CreatePane"], self: string, host: CommandEnv, valid: () => boolean = () => true): Promise<{ pane: string } | { error: string }> {
  for (let attempt = 0; ; attempt++) {
    const read = await apiCall(host, "GET", "/layout");
    if ("error" in read || read.status !== 200) return { error: "could not read the layout" };
    if (!valid()) return { error: "the session changed" };
    const snapshot: Api["LayoutPanes"] = JSON.parse(read.body);
    const sessions = snapshot.layout.sessions.filter(session => session.state === "open");
    let located: { session: typeof sessions[number]; spot: Spot } | undefined;
    search: for (const session of sessions) {
      for (const window of session.windows) {
        if (leaves(window.tree).includes(self)) {
          located = { session, spot: { type: "tiled", window } };
          break search;
        }
      }
      for (const float of session.floats) {
        if (float.pane === self) {
          located = { session, spot: { type: "float", float } };
          break search;
        }
      }
    }
    if (!located) return { error: "the pane is not in the layout" };
    const { session: target, spot } = located;
    const cell_px = spot.type === "tiled" ? spot.window.cell_px : spot.float.cell_px;
    const known = new Set(target.floats.map(float => float.pane));
    const float: Api["DraftFloat"] = { pane: { new: pane }, border: true, ...floatRect(spot), ...(cell_px ? { cell_px } : {}) };
    const draft: Api["DraftLayout"] = { sessions: sessions.map(session => ({ id: session.id, name: session.name, vars: session.vars, windows: session.windows.map(draftWindow), floats: [...session.floats, ...(session.id === target.id ? [float] : [])] })) };
    const put = await apiCall(host, "PUT", "/layout", { revision: snapshot.revision, layout: draft } satisfies Api["PutLayout"]);
    if ("error" in put) return put;
    if (put.status === 200) {
      const placed: Api["Snapshot"] = JSON.parse(put.body);
      const created = placed.layout.sessions.flatMap(session => session.state === "open" && session.id === target.id ? session.floats : []).find(float => !known.has(float.pane));
      return created ? { pane: created.pane } : { error: "the layout has no new float" };
    }
    if (put.status !== 409 || attempt >= STALE_RETRIES) return { error: `the layout was refused (${put.status})` };
  }
}

export function createFloat(options: { host: CommandEnv; label: string; changed(): void; notify(text: string, level: NotifyLevel): void }) {
  let stage: Stage = { type: "idle" };
  const observe = (run: Run): Promise<{ child: ChildProcess; deaths: Map<string, Api["Cause"]>; seen: Set<string>; latest: Set<string> }> => new Promise((resolve, reject) => {
    const watch = { child: openStream("ko", "/client", options.host.env, "pipe", options.host.cwd), deaths: new Map<string, Api["Cause"]>(), seen: new Set<string>(), latest: new Set<string>() };
    let welcomed = false;
    const timer = later(() => { watch.child.kill(); reject(new Error("ko did not answer the observer")); }, KO_TIMEOUT_MS);
    watch.child.stdin?.write(JSON.stringify({ type: "hello", program: "ko", device: `koa-${options.label.toLowerCase().replace(/ /g, "-")}`, remote: false, focused: false, webview: "none", sizing: { type: "disabled" } } satisfies Api["ClientRequest"]) + "\n");
    watch.child.stdout?.on("data", lineReader({ partial: Buffer.alloc(0) }, line => {
      let event: Api["ClientEvent"];
      try { event = JSON.parse(line); } catch { return; }
      if (event.type === "welcome" && !welcomed) { welcomed = true; clearTimeout(timer); resolve(watch); }
      else if (event.type === "dead") {
        if (stage.type === "open" && stage.pane === event.pane) void end(stage, { type: "dead", cause: event.dead.cause });
        else if (stage.type === "opening" && stage.run === run) watch.deaths.set(event.pane, event.dead.cause);
      } else if (event.type === "layout") {
        watch.latest = new Set(event.layout.sessions.flatMap(session => session.state === "open" ? [...session.windows.flatMap(window => leaves(window.tree)), ...session.floats.map(float => float.pane)] : []));
        watch.latest.forEach(pane => watch.seen.add(pane));
        if (stage.type === "open" && stage.observer === watch.child && !watch.latest.has(stage.pane)) void end(stage, { type: "removed" });
      }
    }));
    watch.child.on("error", error => { clearTimeout(timer); reject(error); });
    watch.child.on("close", () => {
      clearTimeout(timer);
      if (!welcomed) reject(new Error("the observer ended before it started"));
      else if (stage.type === "open" && stage.observer === watch.child) void end(stage, { type: "lost" });
      else if (stage.type === "opening" && stage.run === run) run.lost = true;
    });
  });
  const release = async (held: { observer?: ChildProcess; pane?: string }) => {
    held.observer?.stdin?.end(); held.observer?.kill();
    if (!held.pane) return;
    const reply = await apiCall(options.host, "DELETE", `/panes/${held.pane}`);
    if ("error" in reply) options.notify(`${options.label} pane not closed: ${reply.error}`, "warning");
    else if (![200, 404, 410].includes(reply.status)) {
      let message = `HTTP ${reply.status}`;
      try { const body: Api["Error"] = JSON.parse(reply.body); message = body.message; } catch {}
      options.notify(`${options.label} pane not closed: ${message}`, "warning");
    }
  };
  const end = (open: Extract<Stage, { type: "open" }>, how: FloatEnd): Promise<void> => {
    const done = (async () => {
      try { await open.ended(how); } catch (error) { options.notify(`${options.label} cleanup failed: ${errorText(error)}`, "warning"); }
      try { await release(open); } catch (error) { options.notify(`${options.label} cleanup failed: ${errorText(error)}`, "warning"); }
      stage = { type: "idle" }; options.changed();
    })();
    stage = { type: "closing", pane: open.pane, done };
    return done;
  };
  const start = async (run: Run, self: string, create: Api["CreatePane"], ended: Ended): Promise<{ pane: string } | { error: string }> => {
    let observer: ChildProcess | undefined, pane: string | undefined;
    const proceed = () => { if (run.cancelled) throw new Error(`The ${options.label.toLowerCase()} was cancelled`); if (run.lost) throw new Error(`${options.label} link lost`); };
    try {
      proceed();
      const watch = await observe(run);
      observer = watch.child;
      proceed();
      const placed = await placeFloat(create, self, options.host);
      if ("error" in placed) throw new Error(placed.error);
      pane = placed.pane;
      proceed();
      const open = { type: "open" as const, pane, observer, ended };
      stage = open;
      options.changed();
      const cause = watch.deaths.get(pane);
      if (cause) void end(open, { type: "dead", cause });
      else if (watch.seen.has(pane) && !watch.latest.has(pane)) void end(open, { type: "removed" });
      return { pane };
    } catch (error) {
      const done = release({ observer, pane }).catch(() => {}).then(() => { stage = { type: "idle" }; });
      stage = { type: "closing", done };
      await done;
      return { error: errorText(error) };
    }
  };
  return {
    view: () => (stage.type === "open" || stage.type === "closing") && stage.pane ? { type: stage.type, pane: stage.pane } : undefined,
    busy: (): boolean => stage.type !== "idle",
    closing: (): Promise<void> | undefined => stage.type === "closing" ? stage.done : undefined,
    open(self: string, create: Api["CreatePane"], ended: Ended): Promise<{ pane: string } | { error: string }> {
      if (stage.type === "open") return Promise.resolve({ pane: stage.pane });
      if (stage.type === "opening") return stage.done;
      if (stage.type === "closing") return Promise.resolve({ error: `The ${options.label.toLowerCase()} is busy` });
      const run: Run = { cancelled: false, lost: false };
      const done = start(run, self, create, ended);
      stage = { type: "opening", run, done };
      return done;
    },
    async cancel(): Promise<void> {
      if (stage.type === "opening") { stage.run.cancelled = true; await stage.done; }
      else if (stage.type === "open") await end(stage, { type: "cancelled" });
      else if (stage.type === "closing") await stage.done;
    },
  };
}
