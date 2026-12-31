import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { findOnPath } from "../path.ts";
import type { PageTools, PageToolsRoute } from "../server.ts";
import { servicePort, type ServicePort } from "./client.ts";
import { paneClient } from "./pane-client.ts";
import { pageToolsMarker, pageToolsPath } from "./page-entry.ts";
import { control, isPageErrorKind, isPageMessage, pageBodyLimit, pageEntries, pageError, pageOperationLimit,
  type PageOperation, type PageOutcome, type PageRecord } from "./page-wire.ts";

type Handle = { owner: string; port: ServicePort; raw: string; timer?: ReturnType<typeof setTimeout>; running: number;
  readOnly?: boolean; ended: AbortController; disconnected?: () => void };
type Stream = { response: ServerResponse; lost: AbortController;
  /** The last watch update which waits for the stream. */
  turn: Promise<unknown>;
  drain?: Promise<unknown> };
type Document = { stream?: Stream; operations: Map<number, AbortController>; ordinary: number };
// Only for a page which went away: it runs without a stream, and not while a statement of a transaction does.
const leaseMs = 90_000;
const bodyMs = 10_000;

/** Tool calls of the route at the port, in arrival order. The sum is the number of a connection (socket.ts). */
function places(limit: number) {
  let used = 0;
  const waiting: (() => void)[] = [];
  return async function enter(signal: AbortSignal) {
    signal.throwIfAborted();
    if (used < limit) used++;
    else await new Promise<void>((resolve, reject) => {
      const go = () => {
        signal.removeEventListener("abort", stop);
        resolve();
      };
      const stop = () => {
        waiting.splice(waiting.indexOf(go), 1);
        reject(pageError("cancelled"));
      };
      waiting.push(go);
      signal.addEventListener("abort", stop, { once: true });
    });
    return () => {
      const next = waiting.shift();
      if (next) next();
      else used--;
    };
  };
}

const jsonHeaders = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const eventHeaders = { "Content-Type": "text/event-stream", "Cache-Control": "no-store" };
const retiredEvent = "event: retired\ndata:\n\n";

function reply(response: ServerResponse, status: number, body: unknown) {
  if (response.destroyed) return;
  response.writeHead(status, jsonHeaders);
  response.end(JSON.stringify(body));
}

export function pageTools(env: Readonly<NodeJS.ProcessEnv>, name: string, signal: AbortSignal): PageTools | undefined {
  const { KO_SOCKET, KO_PANE, KO_PANE_TOKEN, HOME, XDG_STATE_HOME, PATH } = env;
  if (!KO_SOCKET || !KO_PANE || !KO_PANE_TOKEN || !PATH) return;
  const explicit = findOnPath("ko", PATH.split(delimiter).filter(isAbsolute).join(delimiter));
  const stateHome = XDG_STATE_HOME || (HOME && isAbsolute(HOME) ? join(HOME, ".local/state") : "");
  if (!explicit || !isAbsolute(stateHome) || resolve(stateHome) !== stateHome) return;
  const scope = new AbortController();
  let ko: string;
  let client: ReturnType<typeof paneClient>;
  try {
    ko = realpathSync(explicit);
    client = paneClient({ ko, KO_SOCKET, KO_PANE, KO_PANE_TOKEN }, { stateHome, name, signal: AbortSignal.any([signal, scope.signal]) });
  } catch { return; }
  return {
    ko,
    close() { scope.abort(); return client.close(); },
    build(build: string, previous?: Promise<void>) {
      return pageToolsRoute(build, KO_PANE, async signal => servicePort(await client.get(signal)), previous);
    },
  };
}

export function pageToolsRoute(build: string, pane: string, connect: (signal: AbortSignal) => Promise<ServicePort>, previous?: Promise<void>): PageToolsRoute {
  const key = randomBytes(32);
  const stop = new AbortController();
  const watches = new Map<string, Handle>();
  const transactions = new Map<string, Handle>();
  const documents = new Map<string, Document>();
  const cleanup = new Set<Promise<void>>();
  const running = new Set<Promise<void>>();
  let sequence = 0n;
  // Only one transaction which can write holds the lock, so a call which waits never blocks the one it waits for.
  const calls = { ordinary: places(4), reading: places(3), writing: places(1) };
  const sign = (id: string) => createHmac("sha256", key).update(id).digest();
  function validOwner(owner: string | undefined): owner is string {
    if (!owner || !/^[0-9a-f]{96}$/.test(owner)) return false;
    return timingSafeEqual(sign(owner.slice(0, 32)), Buffer.from(owner.slice(32), "hex"));
  }
  function documentOf(owner: string) {
    let document = documents.get(owner);
    if (!document) documents.set(owner, document = { operations: new Map(), ordinary: 0 });
    return document;
  }
  function write(stream: Stream, record: PageRecord) {
    if (!stream.response.writableEnded && !stream.response.destroyed) stream.response.write(`data: ${JSON.stringify(record)}\n\n`);
  }
  /** One listener for all which wait for the stream. */
  async function accepted(stream: Stream) {
    if (!stream.response.writableNeedDrain) return;
    await (stream.drain ??= once(stream.response, "drain", { signal: stream.lost.signal }).then(() => { stream.drain = undefined; }));
  }
  function prune(owner: string) {
    const document = documents.get(owner);
    if (document && !document.stream && !document.operations.size && !held(owner).length) documents.delete(owner);
  }
  function failure(error: unknown, aborted: boolean) {
    const kind = error instanceof Error && "kind" in error ? error.kind : undefined;
    if (!isPageErrorKind(kind)) return { error: aborted ? "cancelled" : "unavailable" } as const;
    // Only a text of the broker: the client has the text of the kind itself.
    const message = error instanceof Error && isPageMessage(error.message) && error.message !== pageError(kind).message
      ? error.message : undefined;
    return { error: kind, message };
  }
  /** One `next` at a time, and one update of all watches between two drains. So the broker merges the later changes. */
  async function push(stream: Stream, id: string, handle: Handle, after?: string) {
    const signal = AbortSignal.any([stream.lost.signal, handle.ended.signal]);
    try {
      await accepted(stream);
      while (!signal.aborted) {
        const result = await handle.port.data({ type: "next", watch: handle.raw, ...after === undefined ? {} : { after } }, signal);
        if (signal.aborted) return;
        if (result.type === "idle") continue;
        if (result.type !== "reset" && result.type !== "patch") throw pageError("unavailable");
        after = result.type === "reset" ? result.version : result.to;
        const turn = stream.turn.then(async () => {
          await accepted(stream);
          if (signal.aborted) return;
          write(stream, { watch: id, update: { ...result, watch: id } });
          await accepted(stream);
        });
        stream.turn = turn.catch(() => undefined);
        await turn;
      }
    } catch (error) {
      if (signal.aborted) return;
      discard(watches, id, handle);
      write(stream, { watch: id, ...failure(error, false) });
    }
  }
  function release(map: Map<string, Handle>, id: string, handle: Handle) {
    map.delete(id);
    clearTimeout(handle.timer);
    handle.ended.abort();
    if (handle.disconnected) handle.port.signal.removeEventListener("abort", handle.disconnected);
    prune(handle.owner);
  }
  function discard(map: Map<string, Handle>, id: string, handle: Handle) {
    release(map, id, handle);
    const { port, raw } = handle;
    if (port.signal.aborted) return;
    const task = (map === watches ? port.data({ type: "unwatch", watch: raw }) : port.transaction({ type: "rollback", tx: raw }))
      .then(() => undefined, () => port.close()).catch(() => undefined);
    cleanup.add(task);
    void task.then(() => cleanup.delete(task));
  }
  function arm(map: Map<string, Handle>, id: string, handle: Handle) {
    clearTimeout(handle.timer);
    if (documents.get(handle.owner)?.stream || handle.running) return;
    handle.timer = setTimeout(() => discard(map, id, handle), leaseMs).unref();
  }
  function keep(map: Map<string, Handle>, id: string, handle: Handle) {
    map.set(id, handle);
    handle.disconnected = () => {
      release(map, id, handle);
      const stream = documents.get(handle.owner)?.stream;
      if (map === watches && stream) write(stream, { watch: id, error: "unavailable" });
    };
    handle.port.signal.addEventListener("abort", handle.disconnected, { once: true });
    arm(map, id, handle);
  }
  function owned(map: Map<string, Handle>, id: string, owner: string, missing: "refused" | "expired" = "refused") {
    const handle = map.get(id);
    if (!handle) throw pageError(missing);
    if (handle.owner !== owner) throw pageError("refused");
    if (handle.port.signal.aborted) {
      release(map, id, handle);
      throw pageError("unavailable");
    }
    return handle;
  }
  async function dispatch({ lane, op, ...input }: PageOperation, owner: string, signal: AbortSignal): Promise<PageOutcome> {
    if (lane === "data" && op.type === "unwatch") {
      const handle = owned(watches, op.watch, owner);
      release(watches, op.watch, handle);
      const result = await handle.port.data({ ...op, watch: handle.raw });
      if (result.type !== "unwatched") { await handle.port.close(); throw pageError("unavailable"); }
      return { ...result, watch: op.watch };
    }
    if (lane === "transaction" && op.type !== "begin") {
      const handle = owned(transactions, op.tx, owner, op.type === "commit" ? "expired" : "refused");
      release(transactions, op.tx, handle);
      return handle.port.transaction({ ...op, tx: handle.raw });
    }
    if (lane === "data" && op.type === "watch") {
      const port = await connect(signal);
      const result = await port.data(op, signal);
      if (result.type !== "reset") throw pageError("unavailable");
      const id = String(++sequence);
      const handle = { owner, port, raw: result.watch, running: 0, ended: new AbortController() };
      if (stop.signal.aborted || signal.aborted) { discard(watches, id, handle); throw pageError("cancelled"); }
      if (port.signal.aborted) throw pageError("unavailable");
      keep(watches, id, handle);
      return { ...result, watch: id };
    }
    if (lane === "transaction") {
      const port = await connect(signal);
      const result = await port.transaction(op, signal);
      if (result.type !== "begun") throw pageError("unavailable");
      const id = randomUUID().replaceAll("-", "");
      const handle = { owner, port, raw: result.tx, running: 0, readOnly: op.type === "begin" && op.read_only, ended: new AbortController() };
      if (stop.signal.aborted || signal.aborted) { discard(transactions, id, handle); throw pageError("cancelled"); }
      if (port.signal.aborted) throw pageError("unavailable");
      keep(transactions, id, handle);
      return { ...result, tx: id };
    }
    const id = "tx" in input ? input.tx : undefined;
    const tx = id ? owned(transactions, id, owner, "expired") : undefined;
    if (tx) {
      clearTimeout(tx.timer);
      tx.running++;
    }
    try {
      const port = tx?.port ?? await connect(signal);
      if (lane !== "invoke") return await port.data(op, signal, tx?.raw);
      if (op.type !== "call") return await port.invoke(op, signal, tx?.raw);
      const place = !tx ? calls.ordinary : tx.readOnly ? calls.reading : calls.writing;
      // The end of its transaction also removes a call which waits.
      const leave = await place(tx ? AbortSignal.any([signal, tx.ended.signal]) : signal);
      try { return await port.invoke(op, signal, tx?.raw); }
      finally { leave(); }
    } finally {
      if (tx && --tx.running === 0 && transactions.get(id!) === tx) arm(transactions, id!, tx);
    }
  }
  function start(document: Document, stream: Stream, owner: string, id: number, operation: PageOperation) {
    const free = control(operation);
    if (!free && document.ordinary >= pageOperationLimit) {
      return write(stream, { id, error: "busy", message: "The page has 16,384 operations which did not end. Wait for one to end." });
    }
    const cancel = new AbortController();
    document.operations.set(id, cancel);
    if (!free) document.ordinary++;
    const signal = AbortSignal.any([stream.lost.signal, stop.signal, cancel.signal]);
    const task = (async () => {
      try {
        await previous;
        signal.throwIfAborted();
        const result = await dispatch(operation, owner, signal);
        write(stream, { id, reply: result });
        // The reply holds the first rows: updates follow it.
        if (operation.op.type === "watch" && result.type === "reset") {
          const handle = watches.get(result.watch);
          if (handle) void push(stream, result.watch, handle, result.version);
        }
      } catch (error) {
        write(stream, { id, ...failure(error, signal.aborted) });
      } finally {
        document.operations.delete(id);
        if (!free) document.ordinary--;
        prune(owner);
      }
    })();
    running.add(task);
    void task.then(() => running.delete(task));
  }
  function held(owner: string) {
    return [watches, transactions].flatMap(map => [...map].filter(([, handle]) => handle.owner === owner)
      .map(([id, handle]) => ({ map, id, handle })));
  }
  function attach(response: ServerResponse, owner: string) {
    const document = documentOf(owner);
    const old = document.stream;
    const stream: Stream = { response, lost: new AbortController(), turn: Promise.resolve() };
    document.stream = stream;
    old?.lost.abort();
    old?.response.end();
    response.once("close", () => {
      stream.lost.abort();
      if (document.stream !== stream) return;
      document.stream = undefined;
      for (const { map, id, handle } of held(owner)) arm(map, id, handle);
      prune(owner);
    });
    response.writeHead(200, eventHeaders);
    const mine = held(owner);
    for (const { handle } of mine) clearTimeout(handle.timer);
    const live = mine.filter(({ map }) => map === watches);
    const open = { watches: live.map(({ id }) => id), transactions: mine.filter(({ map }) => map === transactions).map(({ id }) => id) };
    response.write(`event: open\ndata: ${JSON.stringify(open)}\n\n`);
    // Without `after`, the broker sends the rows complete: no update is lost.
    for (const { id, handle } of live) void push(stream, id, handle);
  }

  function header(request: IncomingMessage, name: string, required = true) {
    const entries = request.headersDistinct[name] ?? [];
    return entries.length === 1 ? entries[0] : !required && entries.length === 0 ? "" : undefined;
  }
  function native(request: IncomingMessage) {
    const origin = header(request, "origin", false), site = header(request, "sec-fetch-site", false);
    return header(request, "host") === "localhost" && header(request, "ko-pane") === pane
      && (origin === "" || origin === "null" || origin === `ko://${pane}`)
      && (site === "" || site === "none" || site === "same-origin");
  }

  return {
    path: pageToolsPath,
    document(request: IncomingMessage, html: string) {
      if (!native(request)) return html;
      const id = randomBytes(16).toString("hex");
      return html.replace(pageToolsMarker, `const __APP_TOOLS_OWNER__ = "${id}${sign(id).toString("hex")}";`);
    },
    async retire() {
      stop.abort();
      for (const [id, handle] of watches) discard(watches, id, handle);
      for (const [id, handle] of transactions) discard(transactions, id, handle);
      await Promise.allSettled([...running, previous]);
      // After the results of the operations which it stopped.
      for (const { stream } of documents.values()) stream?.response.end(retiredEvent);
      await Promise.allSettled(cleanup);
    },
    async request(request: IncomingMessage, response: ServerResponse) {
      const url = new URL(request.url ?? "", "http://localhost");
      if (url.pathname !== pageToolsPath || request.method === "POST" && url.search) return reply(response, 404, { error: "invalid" });
      if (request.method !== "POST" && request.method !== "GET") return reply(response, 405, { error: "invalid" });
      if (!native(request)) return reply(response, 403, { error: "refused" });
      const events = request.method === "GET";
      const owner = events ? url.searchParams.get("o") ?? undefined : header(request, "x-app-tools-owner");
      if ((events ? url.searchParams.get("b") : header(request, "x-app-build")) !== build || stop.signal.aborted) {
        // EventSource cannot read a status.
        if (events) return void response.writeHead(200, eventHeaders).end(retiredEvent);
        return reply(response, 409, { error: "unavailable" });
      }
      if (!validOwner(owner)) return reply(response, 403, { error: "refused" });
      if (events) return attach(response, owner);
      if (header(request, "content-type") !== "application/json") return reply(response, 415, { error: "invalid" });
      const disconnected = new AbortController();
      const abort = () => disconnected.abort();
      response.once("close", abort);
      const scope = AbortSignal.any([disconnected.signal, stop.signal]);
      const socket = request.socket;
      const timeout = () => { if (!request.complete) socket.destroy(); };
      scope.addEventListener("abort", timeout, { once: true });
      const late = setTimeout(timeout, bodyMs).unref();
      try {
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
          bytes += chunk.length;
          if (bytes > pageBodyLimit) return reply(response, 413, { error: "invalid" });
          chunks.push(chunk);
        }
        clearTimeout(late);
        scope.throwIfAborted();
        let input: unknown;
        try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes))); }
        catch { return reply(response, 400, { error: "invalid" }); }
        const entries = pageEntries(input);
        if (!entries) return reply(response, 400, { error: "invalid" });
        const document = documents.get(owner);
        const stream = document?.stream;
        // Nothing started, so the page sends the same entries again.
        if (!document || !stream) return reply(response, 503, { error: "unavailable" });
        if (entries.some(entry => "operation" in entry && document.operations.has(entry.id))) return reply(response, 409, { error: "invalid" });
        for (const entry of entries) {
          if ("cancel" in entry) document.operations.get(entry.id)?.abort();
          else start(document, stream, owner, entry.id, entry.operation);
        }
        reply(response, 200, null);
      } catch {
        reply(response, 200, { error: "unavailable" });
      } finally {
        clearTimeout(late);
        response.off("close", abort);
        scope.removeEventListener("abort", timeout);
      }
    },
  };
}
