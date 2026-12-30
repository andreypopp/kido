import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { findOnPath } from "../path.ts";
import type { PageTools, PageToolsRoute } from "../server.ts";
import { servicePort, type ServicePort } from "./client.ts";
import { paneClient } from "./pane-client.ts";
import { pageToolsMarker, pageToolsPath } from "./page-entry.ts";
import { isPageErrorKind, isPageMessage, pageBodyLimit, pageCallLimit, pageError, pageOperation, pageWatchLimit, type PageOperation, type PageOutcome } from "./page-wire.ts";

type Handle = { owner: string; port: ServicePort; raw: string; timer?: ReturnType<typeof setTimeout>; pulling?: boolean; running: number; disconnected?: () => void };
// Only for a page which went away. It does not run while a request of the handle does.
const leaseMs = 90_000;
const bodyMs = 10_000;
const maxTransactions = 8;

const jsonHeaders = { "Content-Type": "application/json", "Cache-Control": "no-store" };

function reply(response: ServerResponse, status: number, body: unknown) {
  if (response.destroyed) return;
  if (!response.headersSent) response.writeHead(status, jsonHeaders);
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
  const requests = new Map<string, AbortController>();
  let counted = 0;
  const earlyCancels = new Map<string, ReturnType<typeof setTimeout>>();
  const cleanup = new Set<Promise<void>>();
  const running = new Set<Promise<PageOutcome>>();
  const openingWatches = new Map<string, number>();
  let openingTransactions = 0;
  let sequence = 0n;
  const sign = (id: string) => createHmac("sha256", key).update(id).digest();
  function validOwner(owner: string | undefined): owner is string {
    if (!owner || !/^[0-9a-f]{96}$/.test(owner)) return false;
    return timingSafeEqual(sign(owner.slice(0, 32)), Buffer.from(owner.slice(32), "hex"));
  }
  function release(map: Map<string, Handle>, id: string, handle: Handle) {
    map.delete(id);
    clearTimeout(handle.timer);
    if (handle.disconnected) handle.port.signal.removeEventListener("abort", handle.disconnected);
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
    handle.timer = setTimeout(() => discard(map, id, handle), leaseMs).unref();
  }
  function keep(map: Map<string, Handle>, id: string, handle: Handle) {
    map.set(id, handle);
    handle.disconnected = () => release(map, id, handle);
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
    if (lane === "data" && (op.type === "next" || op.type === "unwatch")) {
      const handle = owned(watches, op.watch, owner);
      if (op.type === "unwatch") {
        release(watches, op.watch, handle);
        const result = await handle.port.data({ ...op, watch: handle.raw });
        if (result.type !== "unwatched") { await handle.port.close(); throw pageError("unavailable"); }
        return { ...result, watch: op.watch };
      }
      if (handle.pulling) throw pageError("busy");
      handle.pulling = true;
      clearTimeout(handle.timer);
      try {
        const result = await handle.port.data({ ...op, watch: handle.raw }, signal);
        if (result.type !== "reset" && result.type !== "patch" && result.type !== "idle") throw pageError("unavailable");
        return { ...result, watch: op.watch };
      } finally {
        handle.pulling = false;
        if (watches.get(op.watch) === handle) arm(watches, op.watch, handle);
      }
    }
    if (lane === "transaction" && op.type !== "begin") {
      const handle = owned(transactions, op.tx, owner, op.type === "commit" ? "expired" : "refused");
      release(transactions, op.tx, handle);
      return handle.port.transaction({ ...op, tx: handle.raw });
    }
    if (lane === "data" && op.type === "watch") {
      const opening = openingWatches.get(owner) ?? 0;
      if (watches.size + [...openingWatches.values()].reduce((a, b) => a + b, 0) >= pageWatchLimit * 4
          || opening + [...watches.values()].filter(handle => handle.owner === owner).length >= pageWatchLimit) throw pageError("busy");
      openingWatches.set(owner, opening + 1);
      try {
        const port = await connect(signal);
        const result = await port.data(op, signal);
        if (result.type !== "reset") throw pageError("unavailable");
        const id = String(++sequence);
        const handle = { owner, port, raw: result.watch, running: 0 };
        if (stop.signal.aborted || signal.aborted) { discard(watches, id, handle); throw pageError("cancelled"); }
        if (port.signal.aborted) throw pageError("unavailable");
        keep(watches, id, handle);
        return { ...result, watch: id };
      } finally {
        const count = openingWatches.get(owner)!;
        if (count === 1) openingWatches.delete(owner);
        else openingWatches.set(owner, count - 1);
      }
    }
    if (lane === "transaction") {
      if (openingTransactions + transactions.size >= maxTransactions) throw pageError("busy");
      openingTransactions++;
      try {
        const port = await connect(signal);
        const result = await port.transaction(op, signal);
        if (result.type !== "begun") throw pageError("unavailable");
        const id = randomUUID().replaceAll("-", "");
        const handle = { owner, port, raw: result.tx, running: 0 };
        if (stop.signal.aborted || signal.aborted) { discard(transactions, id, handle); throw pageError("cancelled"); }
        if (port.signal.aborted) throw pageError("unavailable");
        keep(transactions, id, handle);
        return { ...result, tx: id };
      } finally { openingTransactions--; }
    }
    const id = "tx" in input ? input.tx : undefined;
    const tx = id ? owned(transactions, id, owner, "expired") : undefined;
    if (tx) {
      clearTimeout(tx.timer);
      tx.running++;
    }
    try {
      const port = tx?.port ?? await connect(signal);
      return await (lane === "invoke" ? port.invoke(op, signal, tx?.raw) : port.data(op, signal, tx?.raw));
    } finally {
      if (tx && --tx.running === 0 && transactions.get(id!) === tx) arm(transactions, id!, tx);
    }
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
      for (const timer of earlyCancels.values()) clearTimeout(timer);
      earlyCancels.clear();
      for (const [id, handle] of watches) discard(watches, id, handle);
      for (const [id, handle] of transactions) discard(transactions, id, handle);
      await Promise.allSettled([...running, previous]);
      await Promise.allSettled(cleanup);
    },
    async request(request: IncomingMessage, response: ServerResponse) {
      if (request.url !== pageToolsPath) return reply(response, 404, { error: "invalid" });
      if (request.method !== "POST") return reply(response, 405, { error: "invalid" });
      if (!native(request)) return reply(response, 403, { error: "refused" });
      const owner = header(request, "x-app-tools-owner"), id = header(request, "x-app-tools-id");
      if (header(request, "x-app-build") !== build || stop.signal.aborted) return reply(response, 409, { error: "unavailable" });
      if (!validOwner(owner) || !id || !/^[1-9][0-9]{0,15}$/.test(id)) return reply(response, 403, { error: "refused" });
      if (header(request, "content-type") !== "application/json") return reply(response, 415, { error: "invalid" });
      const disconnected = new AbortController();
      const abort = () => disconnected.abort();
      response.once("close", abort);
      const scope = AbortSignal.any([disconnected.signal, stop.signal]);
      const socket = request.socket;
      const timeout = () => { if (!request.complete) socket.destroy(); };
      scope.addEventListener("abort", timeout, { once: true });
      const late = setTimeout(timeout, bodyMs).unref();
      const requestKey = `${owner}:${id}`;
      let operationSignal: AbortSignal | undefined;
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
        if (input === null) {
          const pending = requests.get(requestKey);
          if (pending) pending.abort();
          else if (!earlyCancels.has(requestKey) && earlyCancels.size < 32) {
            earlyCancels.set(requestKey, setTimeout(() => earlyCancels.delete(requestKey), 5000).unref());
          }
          return reply(response, 200, null);
        }
        const operation = pageOperation(input);
        if (!operation) return reply(response, 400, { error: "invalid" });
        if (requests.has(requestKey)) return reply(response, 409, { error: "invalid" });
        if (earlyCancels.has(requestKey)) {
          clearTimeout(earlyCancels.get(requestKey));
          earlyCancels.delete(requestKey);
          return reply(response, 200, { error: "cancelled" });
        }
        const control = operation.op.type === "unwatch" || operation.op.type === "commit" || operation.op.type === "rollback";
        // An end and an operation of a transaction never wait behind others: their handles bound them.
        const free = control || "tx" in operation && operation.tx !== undefined;
        if (!free && counted >= 4 * pageCallLimit) return reply(response, 429, { error: "busy" });
        const cancel = new AbortController();
        requests.set(requestKey, cancel);
        if (!free) counted++;
        const signal = operationSignal = AbortSignal.any([scope, cancel.signal]);
        // The client of Kido.app limits the wait for the head, and an operation can wait for the write lock.
        response.writeHead(200, jsonHeaders).flushHeaders();
        const task = (async () => {
          await previous;
          signal.throwIfAborted();
          return dispatch(operation, owner, signal);
        })();
        running.add(task);
        try { reply(response, 200, await task); }
        finally { running.delete(task); requests.delete(requestKey); if (!free) counted--; }
      } catch (error) {
        const kind = error instanceof Error && "kind" in error ? error.kind : undefined;
        const aborted = operationSignal?.aborted || scope.aborted;
        if (!isPageErrorKind(kind)) return reply(response, 200, { error: aborted ? "cancelled" : "unavailable" });
        // Only a text of the broker: the client has the text of the kind itself.
        const message = error instanceof Error && isPageMessage(error.message) && error.message !== pageError(kind).message
          ? error.message : undefined;
        reply(response, 200, { error: kind, message });
      } finally {
        clearTimeout(late);
        response.off("close", abort);
        scope.removeEventListener("abort", timeout);
      }
    },
  };
}