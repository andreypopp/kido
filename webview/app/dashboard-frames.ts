import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request, type ClientRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";

export class NotStarted extends Error {}

/** How one app of the inventory starts. */
export type AppCommand = { name: string; argv: string[]; cwd: string };

type State = { type: "starting" } | { type: "live"; socket: string } | { type: "restarting" } | { type: "ended"; reason: string };
type Launch = {
  id: string; name: string; state: State;
  child: ChildProcessByStdio<null, Readable, Readable>;
  exited: Promise<void>;
  /** Called at each change of `state`. */
  waiters: Set<() => void>;
  /** Each tells a build stream, whose side of the app ended, to load again. */
  held: Set<() => void>;
};

/** One shared stream of the dashboard's page, and the streams of the frames which it carries. */
type Page = { response: ServerResponse; upstreams: Map<number, { close(): void; upstream?: IncomingMessage }>; paused: boolean };

const hopByHop = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

function forwarded(message: IncomingMessage) {
  const skip = new Set([...hopByHop, ...(message.headers.connection ?? "").split(",").map(value => value.trim().toLowerCase())]);
  return message.rawHeaders.filter((_value, index, all) => !skip.has(all[index - index % 2]!.toLowerCase()));
}

/** Resolves when `done` holds, at the end of `limit`, or when `signal` aborts. */
function changed(launch: Launch, done: () => boolean, limit: number, signal?: AbortSignal) {
  return new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      launch.waiters.delete(check);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const check = () => { if (done()) finish(); };
    const timer = setTimeout(finish, limit);
    launch.waiters.add(check);
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted) finish();
    else check();
  });
}

function move(launch: Launch, state: State) {
  if (launch.state.type === "ended") return;
  launch.state = state;
  if (state.type === "live" || state.type === "ended") {
    for (const reload of launch.held) reload();
    launch.held.clear();
  }
  for (const waiter of [...launch.waiters]) waiter();
}

/** The environment of the app children: the user's own, and the pane of the dashboard. */
/** The user's variables come as `KO_DASHBOARD_ENV_<name>`: one of all would be too long for Linux. */
export function appEnvironment(host: NodeJS.ProcessEnv, pane: { KO_SOCKET: string; KO_PANE: string; KO_PANE_TOKEN: string; path: string }): NodeJS.ProcessEnv {
  const prefix = "KO_DASHBOARD_ENV_";
  const env = Object.fromEntries(Object.entries(host).flatMap(([key, value]) => {
    const name = key.startsWith(prefix) ? key.slice(prefix.length) : "";
    return !name || name === "NODE_OPTIONS" || name === "NODE_PATH" || name.startsWith("KO_APP_") || name.startsWith("KO_DASHBOARD_")
      ? [] : [[name, value]];
  }));
  const { path, ...identity } = pane;
  // The page tools of an app take only a normal path.
  const state = env.XDG_STATE_HOME;
  if (state && isAbsolute(state)) env.XDG_STATE_HOME = resolve(state);
  return { ...env, ...identity, PATH: env.PATH ? `${path}:${env.PATH}` : path };
}

export function frames({ command, env, build, limits = { start: 60_000, proxy: 30_000, kill: 1000 } }: {
  command(id: string): Promise<AppCommand>;
  env: NodeJS.ProcessEnv;
  /** The build of the dashboard's page, which its control requests name. */
  build: string;
  limits?: { start: number; proxy: number; kill: number };
}) {
  const byApp = new Map<string, Launch>();
  const byLaunch = new Map<string, Launch>();
  const running = new Set<Launch>();
  const pages = new Map<string, Page>();
  let stopped = false;

  async function start(appId: string): Promise<Launch> {
    const { name, argv, cwd } = await command(appId);
    const dir = await mkdtemp(join(tmpdir(), "koapp-frame-"));
    let control: Server | undefined;
    let current: Socket | undefined;
    const sockets = new Set<Socket>();
    const remove = () => {
      control?.close();
      for (const socket of sockets) socket.destroy();
      return rm(dir, { recursive: true, force: true });
    };
    try {
      let launch: Launch;
      control = createServer(socket => {
        current = socket;
        sockets.add(socket);
        socket.on("error", () => {});
        createInterface({ input: socket }).on("line", line => {
          if (current !== socket) return;
          try {
            const { socket: path, restarting } = JSON.parse(line) as { socket?: unknown; restarting?: unknown };
            if (typeof path === "string") move(launch, { type: "live", socket: path });
            else if (restarting === true) move(launch, { type: "restarting" });
          } catch {}
        });
        socket.once("close", () => {
          sockets.delete(socket);
          if (current === socket && launch.state.type === "live") move(launch, { type: "restarting" });
        });
      });
      const path = join(dir, "control.sock");
      await new Promise<void>((resolve, reject) => control!.once("error", reject).listen(path, resolve));
      if (stopped) throw new NotStarted(`${name} did not start.`);
      const child = spawn(argv[0]!, argv.slice(1), { cwd, env: { ...env, KO_APP_EMBED: path }, stdio: ["ignore", "pipe", "pipe"] });
      let errors = "";
      child.stderr.setEncoding("utf8").on("data", part => { errors = (errors + part).slice(-4096); });
      child.stdout.resume();
      const exited = new Promise<void>(resolve => {
        const end = (error?: Error) => {
          running.delete(launch);
          move(launch, { type: "ended", reason: errors.trim() || error?.message || `${name} ended.` });
          child.stdout.destroy();
          child.stderr.destroy();
          void remove().finally(resolve);
        };
        child.once("error", end);
        // `close` has all of the error text; a process of the app can hold the pipes open after `exit`.
        child.once("exit", () => {
          const late = setTimeout(end, 500);
          child.once("close", () => { clearTimeout(late); end(); });
        });
      });
      launch = { id: randomUUID(), name, state: { type: "starting" }, child, exited, waiters: new Set(), held: new Set() };
      const old = byApp.get(appId);
      if (old) byLaunch.delete(old.id);
      byApp.set(appId, launch);
      byLaunch.set(launch.id, launch);
      running.add(launch);
      return launch;
    } catch (error) {
      await remove();
      throw error;
    }
  }

  async function end(launch: Launch) {
    if (!running.has(launch)) return launch.exited;
    launch.child.kill("SIGTERM");
    const timer = setTimeout(() => { launch.child.kill("SIGKILL"); }, limits.kill);
    await launch.exited;
    clearTimeout(timer);
  }

  async function forward(launch: Launch, path: string, incoming: IncomingMessage, response: ServerResponse) {
    const closed = new AbortController();
    response.once("close", () => closed.abort());
    await changed(launch, () => launch.state.type === "live" || launch.state.type === "ended", limits.proxy, closed.signal);
    if (response.destroyed) return;
    const { state } = launch;
    if (state.type !== "live") {
      const [status, text] = state.type === "ended" ? [502, state.reason] : [503, `${launch.name} does not answer.`];
      response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end(text);
      return;
    }
    const app = request({ socketPath: state.socket, path, method: incoming.method, headers: forwarded(incoming), agent: false }, upstream => {
      response.writeHead(upstream.statusCode ?? 502, forwarded(upstream));
      response.flushHeaders();
      upstream.pipe(response);
      upstream.on("error", () => response.destroy());
    });
    app.on("error", () => response.destroy());
    response.once("close", () => app.destroy());
    incoming.pipe(app);
  }

  function send(page: Page, message: object) {
    if (page.response.write(`data: ${JSON.stringify(message)}\n\n`) || page.paused) return;
    page.paused = true;
    for (const { upstream } of page.upstreams.values()) upstream?.pause();
    page.response.once("drain", () => {
      page.paused = false;
      for (const { upstream } of page.upstreams.values()) upstream?.resume();
    });
  }

  async function relay(page: Page, n: number, launch: Launch, path: string, headers: Record<string, string>) {
    const closed = new AbortController();
    let app: ClientRequest | undefined;
    const entry: { close(): void; upstream?: IncomingMessage } = { close() {
      closed.abort();
      app?.destroy();
      page.upstreams.delete(n);
    } };
    page.upstreams.set(n, entry);
    const finish = () => {
      send(page, { id: n, end: true });
      entry.close();
    };
    await changed(launch, () => launch.state.type === "live" || launch.state.type === "ended", limits.proxy, closed.signal);
    if (closed.signal.aborted) return;
    const { state } = launch;
    // A build stream stays open over a restart of the app, and then tells its page to load again.
    const builds = path.startsWith("/@rpc/@dev?");
    const reload = () => {
      send(page, { id: n, text: "event: reload\ndata:\n\n" });
      finish();
    };
    if (state.type !== "live") {
      // The frame of an app which ended loads again, and shows why.
      const ended = state.type === "ended";
      send(page, { id: n, status: ended ? builds ? 200 : 502 : 503 });
      if (ended && builds) reload();
      else finish();
      return;
    }
    app = request({ socketPath: state.socket, path, headers, agent: false }, upstream => {
      const events = upstream.headers["content-type"]?.startsWith("text/event-stream");
      const status = upstream.statusCode === 200 && !events ? 415 : upstream.statusCode ?? 502;
      send(page, { id: n, status });
      if (status !== 200) { finish(); return; }
      entry.upstream = upstream;
      upstream.setEncoding("utf8").on("data", (text: string) => send(page, { id: n, text }));
      if (page.paused) upstream.pause();
      upstream.on("error", () => {});
      upstream.once("close", () => {
        if (closed.signal.aborted) return;
        const now = launch.state;
        if (!builds) finish();
        else if (now.type === "ended" || now.type === "live" && now.socket !== state.socket) reload();
        else {
          launch.held.add(reload);
          closed.signal.addEventListener("abort", () => launch.held.delete(reload));
        }
      });
    });
    app.on("error", () => { if (!closed.signal.aborted && !entry.upstream) finish(); });
    app.end();
  }

  function open(id: string, response: ServerResponse) {
    pages.get(id)?.response.destroy();
    const page: Page = { response, upstreams: new Map(), paused: false };
    pages.set(id, page);
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    response.flushHeaders();
    response.once("close", () => {
      for (const upstream of page.upstreams.values()) upstream.close();
      if (pages.get(id) === page) pages.delete(id);
    });
  }

  /** The opens and closes of a page. */
  async function control(page: Page | undefined, incoming: IncomingMessage, response: ServerResponse) {
    const refuse = (status: number) => { response.writeHead(status, { "Cache-Control": "no-store" }).end(); };
    if (incoming.headers["x-app-build"] !== build) return refuse(409);
    if (incoming.headers["content-type"] !== "application/json") return refuse(415);
    let body = "";
    for await (const chunk of incoming.setEncoding("utf8")) {
      body += chunk;
      if (body.length > 65536) return refuse(413);
    }
    if (!page) return refuse(404);
    // The identity of the dashboard's page, as its request has it.
    const headers: Record<string, string> = { accept: "text/event-stream" };
    for (const name of ["host", "origin", "ko-pane", "ko-person", "sec-fetch-site", "referer"]) {
      const value = incoming.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    for (const op of JSON.parse(body) as { open?: number; path?: string; close?: number }[]) {
      if (op.close !== undefined) page.upstreams.get(op.close)?.close();
      if (op.open === undefined) continue;
      const match = /^\/@app\/([^/?]+)(\/.*)$/.exec(op.path ?? "");
      const launch = match && byLaunch.get(match[1]!);
      if (launch) void relay(page, op.open, launch, match[2]!, headers).catch(() => page.response.destroy());
      else {
        send(page, { id: op.open, status: 404 });
        send(page, { id: op.open, end: true });
      }
    }
    refuse(204);
  }

  function streams(incoming: IncomingMessage, response: ServerResponse) {
    const id = new URL(incoming.url!, "http://localhost").searchParams.get("page");
    if (!id) response.writeHead(400).end();
    else if (incoming.method === "GET") open(id, response);
    else if (incoming.method === "POST") void control(pages.get(id), incoming, response).catch(() => response.destroy());
    else response.writeHead(405).end();
    return true;
  }

  return {
    /** Starts the app if it does not run, waits until it serves and gives the ID of the launch. */
    async show(appId: string, signal?: AbortSignal): Promise<string> {
      let launch = byApp.get(appId);
      if (!launch || !running.has(launch)) launch = await start(appId);
      const serves = () => launch.state.type === "live" || launch.state.type === "ended";
      await changed(launch, serves, limits.start, signal);
      if (launch.state.type === "live") return launch.id;
      const reason = launch.state.type === "ended" ? launch.state.reason : `${launch.name} did not start in time.`;
      await end(launch);
      throw new NotStarted(reason);
    },
    /** Takes the requests of the frames. */
    proxy(incoming: IncomingMessage, response: ServerResponse): boolean {
      if (!incoming.url?.startsWith("/@app/")) return false;
      if (incoming.url.startsWith("/@app/@streams?")) return streams(incoming, response);
      const match = /^\/@app\/([^/?]+)(\/.*)$/.exec(incoming.url);
      const launch = match && byLaunch.get(match[1]!);
      if (!launch) response.writeHead(404, { "Cache-Control": "no-store" }).end();
      else void forward(launch, match[2]!, incoming, response).catch(() => response.destroy());
      return true;
    },
    async stop(appId: string): Promise<void> {
      const launch = byApp.get(appId);
      if (!launch) return;
      byApp.delete(appId);
      byLaunch.delete(launch.id);
      await end(launch);
    },
    /** Why the app of a frame ended by itself. */
    failed(appId: string): string | undefined {
      const state = byApp.get(appId)?.state;
      return state?.type === "ended" ? state.reason : undefined;
    },
    async stopAll(): Promise<void> {
      stopped = true;
      await Promise.all([...running].map(end));
    },
  };
}
