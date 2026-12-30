import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import fs from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { components } from "../../ko-api.d.ts";
import { checkSignal, socketPath } from "./socket.ts";
import { encodeFrame, isInstance, isSession, type ClientHello, type ServerHello } from "./wire.ts";

export type PaneFacts = { ko: string; KO_SOCKET: string; KO_PANE: string; KO_PANE_TOKEN: string };

type Schemas = components["schemas"];
type Hello = Extract<ClientHello, { type: "hello" }>;
type Welcome = Extract<ServerHello, { type: "welcome" }>;

/** No broker listens: the socket or its directory does not exist, or the socket refuses. */
export class NoBrokerError extends Error {
  constructor() { super("No service broker runs in this session."); }
}

function absolute(path: string) {
  return typeof path === "string" && isAbsolute(path) && path.isWellFormed() && !path.includes("\0");
}

function paneId(value: unknown): value is Schemas["PaneId"] {
  return typeof value === "string" && /^pane_(0|[1-9][0-9]{0,19})$/.test(value)
    && BigInt(value.slice(5)) <= 18_446_744_073_709_551_615n;
}

function invalid(): never {
  throw new Error("Invalid ko pane discovery response.");
}

function object(value: unknown) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hostSession(value: unknown, pane: string) {
  const { layout, panes, revision } = (object(value) ? value : invalid()) as Schemas["LayoutPanes"];
  if (!object(layout) || !Array.isArray(layout.sessions) || !Array.isArray(panes)
      || !Number.isInteger(revision) || revision < 0) invalid();
  const rows = panes.filter(row => {
    if (!object(row) || !paneId(row.id)) invalid();
    return row.id === pane;
  });
  if (rows.length > 1) invalid();
  const row = rows[0];
  if (row && ((row.dead !== null && !object(row.dead))
      || ("runtime" in row && typeof row.runtime !== "string"))) invalid();

  const sessions = new Set<string>();
  let found: string | undefined;
  const record = (id: string, session: string) => {
    if (id !== pane) return;
    if (found !== undefined) invalid();
    found = session;
  };
  for (const session of layout.sessions) {
    if (!object(session) || !isSession(session.id) || sessions.has(session.id)
        || !Array.isArray(session.windows)) invalid();
    sessions.add(session.id);
    if (session.state === "closed") {
      if (!session.windows.every(name => typeof name === "string")) invalid();
      continue;
    }
    if (session.state !== "open" || !Array.isArray(session.floats)) invalid();
    const nodes: Schemas["LeafNode"][] = session.windows.map(window => object(window) ? window.tree : invalid());
    for (const float of session.floats) {
      if (!object(float) || !paneId(float.pane)) invalid();
      record(float.pane, session.id);
    }
    while (nodes.length > 0) {
      const node = nodes.pop()!;
      if (!object(node)) invalid();
      if ("children" in node) {
        if ("pane" in node || (node.split !== "h" && node.split !== "v")
            || !Array.isArray(node.children) || node.children.length === 0) invalid();
        for (const child of node.children) nodes.push(child);
      } else {
        if (!paneId(node.pane) || "split" in node) invalid();
        record(node.pane, session.id);
      }
    }
  }
  return row && row.dead === null && !("runtime" in row) ? found : undefined;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const refused = Symbol("ko pane refused");

async function query(facts: Readonly<PaneFacts>, route: "/version" | "/layout", deadline: number, signal?: AbortSignal): Promise<unknown> {
  checkSignal(signal);
  const remaining = deadline - performance.now();
  const timeout = () => new Error("Ko pane discovery timed out.");
  if (remaining <= 0) throw timeout();
  const failed = () => new Error("Ko pane discovery request failed.");
  const { ko, ...env } = facts;
  const stop = new AbortController();
  const child = (() => {
    try {
      return spawn(ko, ["api", route], {
        env, stdio: ["ignore", "pipe", "ignore"], signal: stop.signal, killSignal: "SIGKILL",
      });
    } catch { throw failed(); }
  })();
  const chunks: Buffer[] = [];
  let bytes = 0;
  let failure: Error | undefined;
  const fail = (error: Error) => {
    failure ??= error;
    stop.abort();
    child.stdout.destroy();
  };
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  child.on("error", () => { failure ??= failed(); });
  child.stdout.on("error", () => fail(failed()));
  const limit = route === "/layout" ? 32 * 1024 * 1024 : 65_536;
  child.stdout.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > limit) fail(new Error("Ko pane discovery response exceeds the byte limit."));
    else chunks.push(chunk);
  });
  using _abort = signal && addAbortListener(signal, () => fail(new Error("Service operation cancelled.")));
  const timer = setTimeout(() => fail(timeout()), remaining);
  try {
    const code = await closed;
    checkSignal(signal);
    if (failure) throw failure;
    if (performance.now() >= deadline) throw timeout();
    if (code !== 0 && code !== 1) throw failed();
    let body: unknown;
    try { body = JSON.parse(decoder.decode(Buffer.concat(chunks, bytes))); }
    catch {
      if (code === 0) invalid();
      throw failed();
    }
    if (code === 0) return body;
    if (object(body)) {
      const { kind, message } = body as Schemas["Error"];
      if (kind === "refused" && typeof message === "string") return refused;
    }
    throw failed();
  } finally { clearTimeout(timer); }
}

export function paneDiscovery(facts: Readonly<PaneFacts>) {
  const { ko, KO_SOCKET, KO_PANE, KO_PANE_TOKEN } = facts;
  if (!absolute(ko) || !absolute(KO_SOCKET) || !KO_SOCKET.endsWith("/socket")
      || KO_SOCKET.endsWith("//socket") || KO_SOCKET.endsWith("/./socket") || KO_SOCKET.includes(",")
      || Buffer.byteLength(KO_SOCKET) > 103 || !paneId(KO_PANE) || !isInstance(KO_PANE_TOKEN)) {
    throw new Error("Invalid ko pane discovery facts.");
  }
  const explicit = { ko, KO_SOCKET, KO_PANE, KO_PANE_TOKEN };
  const uid = process.getuid!();
  let binding: { instance: string; session: string; database?: string } | undefined | null;
  const checkActive = () => {
    if (binding === null) throw new Error("Ko pane discovery scope has ended.");
    return binding;
  };
  const retire = () => {
    binding = null;
    throw new Error("Ko pane discovery identity changed or is no longer live.");
  };

  return {
    async discover(signal?: AbortSignal): Promise<{
      socket: ReturnType<typeof socketPath>;
      hello: Readonly<Hello>;
      accept(welcome: Welcome): void;
    }> {
      const deadline = performance.now() + 5000;
      const probe = async (route: "/version" | "/layout") => {
        checkActive();
        const value = await query(explicit, route, deadline, signal);
        checkActive();
        if (value === refused) retire();
        return value;
      };
      const version = async () => {
        const value = await probe("/version");
        const current = checkActive();
        const { instance } = (object(value) ? value : invalid()) as Schemas["ServerVersion"];
        if (!isInstance(instance)) invalid();
        if (current && current.instance !== instance) retire();
        return instance;
      };
      const instance = await version();
      const layout = await probe("/layout");
      checkActive();
      const session = hostSession(layout, KO_PANE);
      if (session === undefined || (binding && binding.session !== session)) return retire();
      if (instance !== await version()) retire();
      checkActive();
      checkSignal(signal);
      if (binding && (binding.instance !== instance || binding.session !== session)) retire();
      const current = binding ??= { instance, session };
      const directory = `/tmp/koapp-${uid}`;
      const socket = socketPath(`${directory}/${instance}-${session}.sock`);
      try {
        const dir = await fs.lstat(directory);
        if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) !== 0) throw new Error();
        const node = await fs.lstat(socket);
        if (!node.isSocket() || node.uid !== uid) throw new Error();
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") throw new NoBrokerError();
        throw new Error("Service broker socket is not available in a private directory.");
      }
      checkActive();
      checkSignal(signal);
      const hello = Object.freeze<Hello>({
        type: "hello", version: 1, instance, session, pane: KO_PANE, token: KO_PANE_TOKEN,
        ...(current.database === undefined ? {} : { database: current.database }),
      });
      let pending = true;
      return {
        socket,
        hello,
        accept(welcome: Welcome): void {
          if (!pending) throw new Error("Ko pane discovery attempt has ended.");
          pending = false;
          const live = checkActive()!;
          checkSignal(signal);
          if (!object(welcome)) invalid();
          const { type, version, instance, session, database, connection } = welcome;
          if (type !== "welcome") invalid();
          encodeFrame("serverHello", { type, version, instance, session, database, connection });
          if (live.instance !== instance || live.session !== session
              || (live.database !== undefined && live.database !== database)) {
            throw new Error("Service broker welcome does not match the pane binding.");
          }
          live.database ??= database;
        },
      };
    },
  };
}
