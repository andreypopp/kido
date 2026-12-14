import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { components } from "../webview/ko-api.d.ts";
import type { Agents, AgentRow, Sent } from "./records.ts";

type Schema = components["schemas"];
function call(args: string[], input?: string): Promise<{ ok: boolean; output: string }> {
  return new Promise(resolve => {
    const child = spawn("ko", ["api", ...args], { stdio: ["pipe", "pipe", "ignore"] });
    let output = "", finished = false;
    const finish = (ok: boolean) => {
      if (finished) return;
      finished = true; clearTimeout(timer);
      resolve({ ok, output });
    };
    const timer = setTimeout(() => { child.kill(); finish(false); }, 5000);
    child.stdout.on("data", chunk => { output += chunk; if (Buffer.byteLength(output) > 4 * 1024 * 1024) { child.kill(); finish(false); } });
    child.on("error", () => finish(false)); child.on("close", code => finish(code === 0));
    child.stdin.on("error", () => {}); child.stdin.end(input);
  });
}
export function agents(from: string | undefined) {
  let candidates: Schema["Candidate"][] = [];
  return {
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
    async send(target: string, text: string): Promise<Exclude<Sent, { type: "sent" }> | { type: "sent"; at: number; title: string }> {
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
