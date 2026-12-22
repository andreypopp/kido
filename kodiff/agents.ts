import { hostname } from "node:os";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { components } from "../webview/ko-api.d.ts";
import { editorFloat } from "../webview/editor-float.ts";
import { findOnPath } from "../webview/app/path.ts";
import { createInterface } from "node:readline";
import type { Agents, AgentRow, DeliveryResult } from "./records.ts";

type Schema = components["schemas"];
function call(args: string[], input?: string): Promise<{ ok: boolean; output: string; status?: number }> {
  return new Promise(resolve => {
    const child = spawn("ko", ["api", ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let output = "", errors = "", finished = false;
    const finish = (ok: boolean) => {
      if (finished) return;
      finished = true; clearTimeout(timer);
      const status = ok ? 200 : Number(/ko api: HTTP (\d+)/.exec(errors)?.[1]) || undefined;
      resolve({ ok, output, status });
    };
    const timer = setTimeout(() => { child.kill(); finish(false); }, 5000);
    child.stdout.on("data", chunk => { output += chunk; if (Buffer.byteLength(output) > 4 * 1024 * 1024) { child.kill(); finish(false); } });
    child.stderr.on("data", chunk => { if (errors.length < 4096) errors += chunk; });
    child.on("error", () => finish(false)); child.on("close", code => finish(code === 0));
    child.stdin.on("error", () => {}); child.stdin.end(input);
  });
}
function leaves(node: Schema["LeafNode"]): string[] {
  return "pane" in node ? [node.pane] : node.children.flatMap(leaves);
}
export function agentAccess(from: string | undefined, editorPane?: string) {
  let candidates: Schema["Candidate"][] = [];
  async function openEditor(cwd: string, title: string, argv: string[], kind: "file" | "draft") {
    if (!editorPane) return { type: "refused" as const, message: "Open the editor from a host ko pane." };
    const ko = findOnPath("ko");
    if (!ko) return { type: "refused" as const, message: "ko is not on PATH." };
    const exec = kind === "draft" ? argv : ["sh", "-c", 'k=$1; shift; "$@"; s=$?; if [ "$s" -ne 0 ] && [ "$s" -le 128 ]; then printf \'{"close":"keep"}\' | "$k" api -X PATCH --input - "/panes/$KO_PANE" >/dev/null; fi; exit "$s"', "sh", ko, ...argv];
    const pane: Schema["CreatePane"] = { command: { type: "argv", argv: [ko, "shell", "--", ...exec] }, cwd, parent: editorPane,
      close: kind === "draft" ? "on_exit" : "exit", fixed_title: title, close_confirm: "never" };
    for (let attempt = 0; attempt < 4; attempt++) {
      const read = await call(["/layout"]);
      if (!read.ok) break;
      try {
        const snapshot: Schema["LayoutPanes"] = JSON.parse(read.output);
        const placement = editorFloat(snapshot.layout, editorPane);
        if (!placement) return { type: "refused" as const, message: "The pane is not in the layout." };
        const { session: target, ...geometry } = placement;
        const sessions = snapshot.layout.sessions.filter(session => session.state === "open");
        const float: Schema["DraftFloat"] = { pane: { new: pane }, border: true, ...geometry };
        const layout: Schema["DraftLayout"] = { sessions: sessions.map(current => ({ id: current.id, name: current.name, vars: current.vars,
          windows: current.windows.map(({ focus: _focus, ...window }) => window),
          floats: current.id === target ? [...current.floats, float] : current.floats })) };
        const put = await call(["-X", "PUT", "--input", "-", "/layout"], JSON.stringify({ revision: snapshot.revision, layout } satisfies Schema["PutLayout"]));
        if (put.status === 409) continue;
        if (!put.ok) return { type: "refused" as const, message: "ko could not place the editor float." };
        const placed: Schema["Snapshot"] = JSON.parse(put.output);
        const known = new Set(sessions.find(session => session.id === target)?.floats.map(existing => existing.pane));
        const after = placed.layout.sessions.find(entry => entry.state === "open" && entry.id === target);
        const created = after?.state === "open" && after.floats.find(placed => !known.has(placed.pane));
        if (created) return { type: "opened" as const, pane: created.pane };
        return { type: "refused" as const, message: "The layout returned no editor float." };
      } catch { break; }
    }
    return { type: "refused" as const, message: "ko could not read or update the layout." };
  }
  return {
    openFile(cwd: string, title: string, argv: string[]) { return openEditor(cwd, title, argv, "file"); },
    async openDraft(cwd: string, argv: string[], signal: AbortSignal) {
      if (signal.aborted) return { type: "refused" as const, message: "Open the editor from a host ko pane." };
      const child = spawn("ko", ["api", "--stream", "/client"], { stdio: ["pipe", "pipe", "ignore"] });
      const lines = createInterface({ input: child.stdout });
      type End = { type: "dead"; cause: Schema["Cause"] } | { type: "removed" | "lost" | "cancelled" };
      const ended = Promise.withResolvers<End>();
      const welcome = Promise.withResolvers<boolean>();
      const deaths = new Map<string, Schema["Cause"]>(), seen = new Set<string>();
      let latest = new Set<string>(), pane: string | undefined, finished = false;
      const timer = setTimeout(() => { welcome.resolve(false); child.kill(); }, 5000);
      function finish(end: End) {
        if (finished) return;
        finished = true; clearTimeout(timer); welcome.resolve(false); ended.resolve(end);
      }
      const abort = () => { finish({ type: "cancelled" }); child.kill(); };
      signal.addEventListener("abort", abort, { once: true });
      child.once("error", () => finish({ type: "lost" }));
      child.once("close", () => finish({ type: "lost" }));
      child.stdin.on("error", () => finish({ type: "lost" }));
      lines.on("line", line => {
        let event: Schema["ClientEvent"];
        try { event = JSON.parse(line); } catch { return; }
        if (event.type === "welcome") { clearTimeout(timer); welcome.resolve(true); }
        else if (event.type === "dead") {
          if (event.pane === pane) finish({ type: "dead", cause: event.dead.cause });
          else if (!pane) deaths.set(event.pane, event.dead.cause);
        } else if (event.type === "layout") {
          latest = new Set(event.layout.sessions.flatMap(session => session.state === "open" ? [...session.windows.flatMap(window => leaves(window.tree)), ...session.floats.map(float => float.pane)] : []));
          if (pane && !latest.has(pane)) finish({ type: "removed" });
          else if (!pane) for (const id of latest) seen.add(id);
        }
      });
      child.stdin.write(JSON.stringify({ type: "hello", program: "ko", device: hostname(), remote: false, focused: false, webview: "none", sizing: { type: "disabled" } } satisfies Schema["ClientRequest"]) + "\n");
      const close = async () => {
        clearTimeout(timer); signal.removeEventListener("abort", abort);
        lines.close(); child.stdin.end(); child.kill();
        if (pane) await call(["-X", "DELETE", `/panes/${pane}`]);
      };
      if (!await welcome.promise || finished) {
        await close();
        return { type: "refused" as const, message: "ko did not start the editor observation link." };
      }
      const placed = await openEditor(cwd, "Draft for kodiff", argv, "draft");
      if (placed.type === "refused") { await close(); return placed; }
      pane = placed.pane;
      const cause = deaths.get(pane);
      if (cause) finish({ type: "dead", cause });
      else if (seen.has(pane) && !latest.has(pane)) finish({ type: "removed" });
      return { ...placed, ended: ended.promise, close };
    },
    async list(): Promise<Agents> {
      candidates = [];
      if (!from) return { type: "unavailable", message: "Run kodiff in a ko pane to send to an agent." };
      const [resolved, layoutResult, paneResult] = await Promise.all([
        call([`/prompt/resolve?from=${encodeURIComponent(from)}`]), call(["/layout"]), call([`/panes/${from}`]),
      ]);
      if (!resolved.ok || !layoutResult.ok || !paneResult.ok) return { type: "unavailable", message: "ko could not list the agents." };
      try {
        const layout: Schema["LayoutPanes"] = JSON.parse(layoutResult.output);
        const pane: Schema["Listing"] = JSON.parse(paneResult.output);
        const contains = (node: Schema["LeafNode"]): boolean => "pane" in node ? node.pane === from : node.children.some(contains);
        const windows = layout.layout.sessions.flatMap(session => session.state === "open" ? session.windows : []);
        const own = windows.find(window => contains(window.tree))?.id;
        candidates = JSON.parse(resolved.output);
        if (!Array.isArray(candidates)) throw Error("Invalid candidates");
        const rows: AgentRow[] = candidates.map(candidate => {
          const kind = layout.panes.find(pane => pane.id === candidate.target.pane)?.status?.kind;
          const pane = kind?.pane;
          const state = candidate.target.record || !pane || pane.type === "terminal" || pane.type === "program" ? undefined : pane.status.state;
          return { target: candidate.target.pane + (candidate.target.record ? `/${candidate.target.record}` : ""),
            title: candidate.title, window: own !== undefined && (candidate.window === undefined || candidate.window === own) ? "this" : "other",
            session: layout.layout.sessions.find(session => session.id === candidate.session)?.name ?? candidate.session, ...(state ? { state } : {}) };
        });
        const nearest = rows.find(row => row.target === pane.parent)?.target ?? rows[0]?.target;
        return { type: "agents", rows: [...rows.filter(row => row.window === "this"), ...rows.filter(row => row.window === "other")], ...(nearest ? { nearest } : {}) };
      } catch { candidates = []; return { type: "unavailable", message: "ko returned an invalid agent list." }; }
    },
    async send(target: string, text: string): Promise<DeliveryResult | { type: "sent"; at: number; title: string }> {
      const candidate = candidates.find(candidate => candidate.target.pane + (candidate.target.record ? `/${candidate.target.record}` : "") === target);
      if (!from || !candidate) return { type: "refused", message: "This agent is not available. Choose an agent again." };
      const body: Schema["SendPrompt"] = { from, id: randomUUID(), target: candidate.target, text };
      const input = JSON.stringify(body);
      if (Buffer.byteLength(input) > 1 << 20) return { type: "too_large" };
      const result = await call(["-X", "POST", "--input", "-", "/prompt"], input);
      if (result.ok) return { type: "sent", at: Date.now(), title: candidate.title };
      let error: Schema["Error"] | undefined;
      try { error = JSON.parse(result.output); } catch { error = undefined; }
      if (error?.kind && ["invalid", "refused", "no_agent", "multiple_agents", "not_found"].includes(error.kind)) return { type: "refused", message: error.message ?? error.kind };
      return { type: "uncertain", message: "The review may have arrived; not resent." };
    },
  };
}
