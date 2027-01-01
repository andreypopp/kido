import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createServer, request, STATUS_CODES, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { Socket } from "node:net";
import type { components } from "./ko-api.d.ts";

export type Surface = components["schemas"]["Surface"];
type RootSet = Extract<components["schemas"]["StatusReport"], { type: "set" }>;
export type RootStatus = RootSet extends infer T ? T extends RootSet ? Omit<T, "id" | "type"> : never : never;
type StatusLine = components["schemas"]["ServeStatus"];
export type Remote = {
  /** The app has no pane of its own: nothing writes the status, the title or the inbox of `KO_PANE`. */
  embedded?: true;
  serve(socket: string): void;
  onStatus(listener: (line: StatusLine) => void): void;
  onEnd(listener: () => void): void;
  show(path: string): void;
  hide(): void;
};
type Options = { ko?: string; target?: "pane" | "browser" | Remote; port?: number; timeoutMs?: number; env?: NodeJS.ProcessEnv; cwd?: string };

export type Webview = {
  readonly url?: string;
  readonly supported: boolean;
  readonly surface: Surface | undefined;
  readonly ended: boolean;
  readonly shown: boolean;
  on(event: "supported", listener: (supported: boolean) => void): void;
  on(event: "end", listener: () => void): void;
  on(event: "close", listener: () => void): void;
  off(event: "supported", listener: (supported: boolean) => void): void;
  off(event: "end", listener: () => void): void;
  off(event: "close", listener: () => void): void;
  status(status: RootStatus): Promise<void>;
  show(path?: string): Promise<void>;
  hide(): Promise<void>;
  close(leave?: boolean): Promise<void>;
};

function stderrTail(child: ChildProcess): () => string {
  let text = "";
  child.stderr?.on("data", bytes => { text = (text + bytes).slice(-16384); });
  return () => text;
}

let privateDirs: Set<string> | undefined;

export function webview(server: Server, options: Options & { target: "browser" }): Promise<Webview>;
export function webview(server: Server, options?: Options): Promise<Webview | null>;
export async function webview(server: Server, options: Options = {}): Promise<Webview | null> {
  const env = options.env ?? process.env;
  const { cwd } = options;
  const timeoutMs = options.timeoutMs === undefined ? 5000 : options.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) throw new Error("timeoutMs must be a positive timer duration");
  const dir = mkdtempSync(join(tmpdir(), "kido-webview-"));
  chmodSync(dir, 0o700);
  if (!privateDirs) {
    const live = privateDirs = new Set<string>();
    process.on("exit", () => { for (const dir of live) try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  }
  const live = privateDirs;
  live.add(dir);
  const socketPath = join(dir, "webview.sock");
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); };
  server.on("connection", track);
  const closeServer = () => new Promise<void>(resolve => {
    const timer = setTimeout(() => { for (const socket of sockets) socket.destroy(); resolve(); }, Math.min(timeoutMs, 1000));
    server.close(() => { clearTimeout(timer); resolve(); });
    server.closeIdleConnections();
  });
  const events = new EventEmitter();
  const children = new Map<ChildProcess, { kind: "command" | "bridge"; cancel(): void; stopping?: Promise<void> }>();
  const stop = (child: ChildProcess): Promise<void> => {
    const record = children.get(child);
    if (!record) return Promise.resolve();
    if (record.stopping) return record.stopping;
    const work = new Promise<void>(resolve => {
      let ended = false;
      const finish = () => {
        if (ended) return;
        ended = true; clearTimeout(timer); child.off("close", finish); child.unref();
        child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy(); resolve();
      };
      const timer = setTimeout(() => { child.kill("SIGKILL"); finish(); }, 1000);
      if (child.exitCode !== null || child.signalCode !== null) finish();
      else { child.once("close", finish); child.kill("SIGTERM"); }
    });
    record.stopping = work;
    return work;
  };
  const own = (child: ChildProcess, kind: "command" | "bridge", cancel: () => void) => {
    children.set(child, { kind, cancel });
    child.once("close", () => children.delete(child));
  };
  const transport = options.target === "browser"
    ? { kind: "browser" as const, listener: Object.assign(createServer(), { httpAllowHalfOpen: true }), sockets: new Set<Socket>(), responses: new Set<ServerResponse>(), url: "" }
    : typeof options.target === "object" ? { kind: "remote" as const, remote: options.target }
    : { kind: "pane" as const, restart: undefined as ReturnType<typeof setTimeout> | undefined };
  const ko = options.ko ?? "ko";
  const embedded = transport.kind === "remote" && transport.remote.embedded === true;
  let supported = transport.kind === "browser";
  let surface: Surface | undefined;
  let ended = false;
  const end = () => { if (!ended && !closed) { ended = true; events.emit("end"); } };
  const consume = () => {};
  const watchLifetime = () => {
    process.stdin.on("data", consume);
    process.stdin.once("end", end);
    if (process.stdin.readableEnded) end();
  };
  let shown: { path: string | undefined } | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  let action = Promise.resolve();
  const setSupported = (value: boolean) => {
    if (supported === value) return;
    supported = value;
    if (!closed) events.emit("supported", value);
  };
  const acceptStatus = (value: StatusLine): boolean => {
    if (value?.type === "surface") {
      if (value.surface?.type !== "terminal" && value.surface?.type !== "page") return false;
      const first = surface === undefined;
      surface = value.surface;
      if (transport.kind === "pane" && first && surface.type === "page") watchLifetime();
      return false;
    }
    if (!surface || value?.type !== "supported" || typeof value.supported !== "boolean") return false;
    setSupported(value.supported);
    return true;
  };
  const deadline = (ms: number, fail: () => void) => {
    const timer = setTimeout(fail, Math.max(0, ms));
    return () => clearTimeout(timer);
  };
  const command = (executable: string, args: string[], stdio: "ignore" | ["ignore", "inherit", "pipe"] | ["pipe", "ignore", "pipe"], budget = timeoutMs, input?: string) => new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, { stdio, env, cwd });
    const stderr = stderrTail(child);
    child.stdin?.on("error", () => {});
    if (input !== undefined) child.stdin?.end(input);
    let ended = false;
    let failure: Error | undefined;
    const finish = (error?: Error) => {
      if (ended) return;
      ended = true; cancelDeadline();
      if (failure || error) reject(failure ?? error); else resolve();
    };
    const cancel = () => { cancelDeadline(); failure = new Error("webview is closed"); void stop(child).then(() => finish(failure)); };
    own(child, "command", cancel);
    const cancelDeadline = deadline(budget, () => { failure = new Error(closed ? "webview is closed" : "webview command timed out"); void stop(child).then(() => finish(failure)); });
    child.once("error", finish);
    child.once("close", code => finish(code === 0 ? undefined : new Error(stderr() || `webview command exited with ${code}`)));
  });
  let inbox: ChildProcess | undefined;
  let inboxRestart: ReturnType<typeof setTimeout> | undefined;
  let inboxBackoff = 0;
  const answered = new Map<string, components["schemas"]["StreamRequest"]["type"]>();
  const panePath = () => {
    const pane = env.KO_PANE;
    if (!pane) throw new Error("webview pane API requires KO_PANE");
    return `/panes/${pane}`;
  };
  const openInbox = () => {
    if (closed) throw new Error("webview is closed");
    if (transport.kind === "browser" || embedded || inbox || inboxRestart) return;
    const child = spawn(ko, ["api", "--stream", `${panePath()}/messages`], { stdio: ["pipe", "pipe", "ignore"], env, cwd });
    inbox = child;
    own(child, "bridge", () => { void stop(child); });
    child.stdin.on("error", () => {});
    child.on("error", () => {});
    const lines = createInterface({ input: child.stdout });
    child.once("close", () => {
      lines.close();
      if (inbox === child) inbox = undefined;
      if (!closed) {
        inboxBackoff = Math.min(inboxBackoff ? inboxBackoff * 2 : 100, 5000);
        inboxRestart = setTimeout(() => { inboxRestart = undefined; openInbox(); }, inboxBackoff);
      }
    });
    lines.on("line", line => {
      let message: components["schemas"]["Message"];
      try { message = JSON.parse(line); } catch { return; }
      if (!message || typeof message.id !== "string") return;
      if (closed) return;
      inboxBackoff = 0;
      const previous = answered.get(message.id);
      const accepted = message.kind === "close" && message.from?.type === "user" && message.text === "" && !("data" in message) && events.listenerCount("close") > 0;
      const type = previous ?? (accepted ? "ack" : "refuse");
      answered.set(message.id, type);
      if (answered.size > 4096) answered.delete(answered.keys().next().value!);
      child.stdin.write(JSON.stringify({ type, id: message.id } satisfies components["schemas"]["StreamRequest"]) + "\n");
      if (!previous && accepted) events.emit("close");
    });
  };
  const cleanup = () => {
    closed = true;
    clearTimeout(inboxRestart);
    if (transport.kind === "browser") {
      transport.listener.close();
      for (const socket of transport.sockets) socket.destroy();
    } else if (transport.kind === "pane" && transport.restart) clearTimeout(transport.restart);
    for (const record of children.values()) record.cancel();
    server.close();
    for (const socket of sockets) socket.destroy();
    server.off("connection", track);
    rmSync(dir, { recursive: true, force: true });
    live.delete(dir);
    if (transport.kind === "pane") {
      process.stdin.off("data", consume); process.stdin.off("end", end);
      if (surface?.type === "page") process.stdin.pause();
    }
    events.removeAllListeners();
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (error: Error) => { cancelDeadline(); server.off("error", fail); reject(error); };
      const cancelDeadline = deadline(timeoutMs, () => fail(new Error("webview listener readiness timed out")));
      server.once("error", fail);
      try { server.listen(socketPath, () => { cancelDeadline(); server.off("error", fail); resolve(); }); }
      catch (error) { fail(error as Error); }
    });
  } catch (error) { await closeServer(); cleanup(); throw error; }
  if (transport.kind === "browser") {
    const { listener, sockets } = transport;
    let port: number, wanted = options.port ?? 0;
    const check = (req: IncomingMessage) => {
      const hosts = req.headersDistinct.host ?? [], origins = req.headersDistinct.origin ?? [];
      if (hosts.length !== 1 || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(hosts[0]!)) return 421;
      return origins.length && (origins.length !== 1 || origins[0] !== `http://${hosts[0]}`) ? 403 : undefined;
    };
    const pageHeaders = (pairs: string[]) => pairs.filter((_value, index) => !pairs[index - index % 2]!.toLowerCase().startsWith("kido-"));
    const headers = (message: IncomingMessage) => {
      const skip = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', ...(message.headers.connection ?? '').split(',').map(value => value.trim().toLowerCase())]);
      return pageHeaders(message.rawHeaders).filter((_value, index, values) => !skip.has(values[index - index % 2]!.toLowerCase()));
    };
    const track = (socket: Socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); socket.on("error", () => socket.destroy()); };
    listener.on("connection", track);
    listener.on("request", (req, res) => {
      const socket = req.socket;
      transport.responses.add(res);
      const finish = () => {
        transport.responses.delete(res);
        if (closed && ![...transport.responses].some(other => other.socket === socket)) socket.end();
      };
      res.once("finish", finish); res.once("close", finish);
      const status = check(req);
      if (status) { res.writeHead(status, { Connection: "close" }); res.end(); return; }
      const app = request({ socketPath, path: req.url, method: req.method, headers: headers(req), agent: false }, upstream => {
        res.writeHead(upstream.statusCode ?? 502, headers(upstream));
        res.flushHeaders();
        upstream.pipe(res);
        upstream.on("error", () => res.destroy());
      });
      app.on("socket", track);
      const eof = () => { if (app.writableFinished) app.socket?.end(); else app.once("finish", () => app.socket?.end()); };
      req.socket.once("end", eof);
      res.once("close", () => req.socket.off("end", eof));
      app.on("error", () => res.destroy());
      req.on("aborted", () => app.destroy());
      res.on("close", () => { if (!res.writableFinished) app.destroy(); });
      req.pipe(app);
    });
    listener.on("upgrade", (req, socket, head) => {
      const status = check(req);
      if (status) { socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); return; }
      const app = request({ socketPath, path: req.url, method: req.method, headers: pageHeaders(req.rawHeaders), agent: false });
      app.on("socket", track);
      socket.on("close", () => app.destroy());
      app.on("error", () => socket.destroy());
      app.on("response", response => { response.destroy(); socket.destroy(); });
      app.on("upgrade", (response, upstream, bytes) => {
        socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n${response.rawHeaders.reduce((text, value, index) => text + (index % 2 ? `${value}\r\n` : `${value}: `), "")}\r\n`);
        if (bytes.length) socket.write(bytes);
        if (head.length) upstream.write(head);
        upstream.on("error", () => socket.destroy());
        upstream.on("close", () => socket.destroy());
        socket.on("close", () => upstream.destroy());
        socket.pipe(upstream); upstream.pipe(socket);
      });
      app.end();
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (error: Error) => {
          if (wanted) { wanted = 0; listener.listen(0, "127.0.0.1"); return; }
          cancelDeadline(); listener.off("error", fail); reject(error);
        };
        const cancelDeadline = deadline(timeoutMs, () => { wanted = 0; fail(new Error("webview readiness timed out")); });
        listener.on("error", fail);
        listener.once("listening", () => { cancelDeadline(); listener.off("error", fail); resolve(); });
        listener.listen(wanted, "127.0.0.1");
      });
      const address = listener.address();
      if (!address || typeof address === "string") throw new Error("missing browser listener address");
      port = address.port; transport.url = `http://127.0.0.1:${port}/`;
    } catch (error) { await closeServer(); cleanup(); throw error; }
  } else if (transport.kind === "remote") {
    try {
      await new Promise<void>((resolve, reject) => {
        const cancel = deadline(timeoutMs, () => reject(new Error("webview readiness timed out")));
        transport.remote.onStatus(line => {
          if (!closed && acceptStatus(line)) { cancel(); resolve(); }
        });
        transport.remote.onEnd(() => {
          cancel();
          end();
          reject(new Error("webview link ended before supported"));
        });
        try { transport.remote.serve(socketPath); }
        catch (error) { cancel(); reject(error); }
      });
    } catch (error) { await closeServer(); cleanup(); throw error; }
  } else {
    const pane = transport;
    const start = (initial: boolean) => new Promise<boolean>((resolve, reject) => {
      if (closed) { resolve(false); return; }
      const bridge = spawn(ko, ["webview", "serve", "--socket", socketPath], { stdio: "pipe", env, cwd });
      let ready = false, ended = false;
      let failure: Error | undefined;
      const stderr = stderrTail(bridge);
      bridge.stdin.on("error", () => {});
      const lines = createInterface({ input: bridge.stdout });
      const cancelDeadline = deadline(timeoutMs, () => {
        failure = new Error("webview readiness timed out");
        void stop(bridge).then(() => end(null, failure));
      });
      const end = (code: number | null, error?: Error & { code?: string }) => {
        if (ended) return;
        ended = true; cancelDeadline(); lines.close(); setSupported(false);
        if (!ready && initial) {
          if (code === 6 || error?.code === "ENOENT") resolve(false);
          else if (code === 124) reject(new Error(`This ko is too old for this app. Upgrade ko.\n${stderr()}`));
          else reject(new Error(failure?.message || stderr() || error?.message || "ko webview serve exited before supported"));
        } else {
          if (!closed) pane.restart = setTimeout(() => { void start(false); }, 100);
          resolve(false);
        }
      };
      own(bridge, "bridge", () => { void stop(bridge).then(() => end(null)); });
      lines.on("line", line => {
        let value: StatusLine;
        try { value = JSON.parse(line); } catch { return; }
        if (acceptStatus(value)) { ready = true; cancelDeadline(); resolve(true); }
      });
      bridge.once("error", error => end(null, error)); bridge.once("close", code => end(code));
    });
    try {
      if (!await start(true)) { await closeServer(); cleanup(); return null; }
    } catch (error) { await closeServer(); cleanup(); throw error; }
  }
  return {
    get url() { return transport.kind === "browser" ? transport.url : undefined; },
    get supported() { return supported; },
    get surface() { return surface; },
    get ended() { return ended; },
    get shown() { return surface?.type === "page" || shown !== undefined; },
    on(event, listener) { if (event === "close") openInbox(); events.on(event, listener); },
    status(status) {
      if (closed) return Promise.reject(new Error("webview is closed"));
      if (transport.kind === "browser" || embedded) return Promise.resolve();
      try {
        const body = { ...status, type: "set", id: "" } satisfies RootSet;
        return command(ko, ["api", "-X", "POST", "--input", "-", `${panePath()}/status`], ["pipe", "ignore", "pipe"], timeoutMs, JSON.stringify(body));
      } catch (error) { return Promise.reject(error); }
    },
    off(event, listener) { events.off(event, listener); },
    show(path) {
      if (closed) return Promise.reject(new Error("webview is closed"));
      if (surface?.type === "page") return Promise.resolve();
      if (transport.kind === "browser") {
        path ??= "/";
        if (!path.startsWith("/")) return Promise.reject(new Error("browser webview path must start with /"));
      }
      action = action.catch(() => {}).then(async () => {
        if (closed) throw new Error("webview is closed");
        if (shown && shown.path === path) return;
        if (transport.kind === "browser") await command(process.platform === "darwin" ? "open" : "xdg-open", [`${transport.url.slice(0, -1)}${path}`], "ignore");
        else if (transport.kind === "remote") transport.remote.show(path ?? "/");
        else {
          if (!process.stdout.isTTY) throw new Error("webview.show requires a TTY on stdout");
          await command(ko, ["webview", "enter", ...(path === undefined ? [] : ["--path", path])], ["ignore", "inherit", "pipe"]);
        }
        if (!closed) shown = { path };
      });
      return action;
    },
    hide() {
      if (closed) return Promise.reject(new Error("webview is closed"));
      if (transport.kind === "browser" || surface?.type === "page") return Promise.resolve();
      action = action.catch(() => {}).then(async () => {
        if (closed) throw new Error("webview is closed");
        if (!shown) return;
        if (transport.kind === "remote") transport.remote.hide();
        else await command(ko, ["webview", "leave"], ["ignore", "inherit", "pipe"]);
        shown = undefined;
      });
      return action;
    },
    close(leave = true) {
      if (closing) return closing;
      closed = true; clearTimeout(inboxRestart); events.removeAllListeners();
      if (transport.kind === "pane" && transport.restart) clearTimeout(transport.restart);
      if (transport.kind === "browser") for (const record of children.values()) if (record.kind === "command") record.cancel();
      const until = Date.now() + timeoutMs;
      const expire = deadline(timeoutMs, () => { for (const record of children.values()) record.cancel(); });
      closing = (async () => {
        try {
          if (transport.kind === "browser") {
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, Math.min(timeoutMs, 1000));
              transport.listener.close(() => { clearTimeout(timer); resolve(); });
              transport.listener.closeIdleConnections();
            });
          } else {
            if (inbox) await stop(inbox);
            await action.catch(() => {});
            if (surface?.type !== "page" && leave && shown && Date.now() < until) {
              if (transport.kind === "remote") transport.remote.hide();
              else await command(ko, ["webview", "leave"], ["ignore", "inherit", "pipe"], until - Date.now()).catch(() => {});
            }
            await Promise.all([...children.keys()].map(child => new Promise<void>(resolve => {
              const cancelDeadline = deadline(until - Date.now(), () => { void stop(child).then(resolve); });
              child.once("close", () => { cancelDeadline(); resolve(); }); child.stdin?.end();
              if (child.exitCode !== null || child.signalCode !== null) { cancelDeadline(); resolve(); }
            })));
          }
        } finally {
          shown = undefined;
          await Promise.all([...children.keys()].map(stop)); expire(); await closeServer(); cleanup();
        }
      })();
      return closing;
    },
  };
}
