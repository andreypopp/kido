import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { accessSync, constants, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { webview, type Remote, type Webview } from "../index.ts";
import type { components } from "../ko-api.d.ts";
import type { Diagnostics } from "./dev-diagnostics.ts";
import { findOnPath } from "./path.ts";
import { entryName } from "./title.ts";
export { id, newId } from "./row-id.ts";
import { keepUsed, readCurrent, readCurrentSync, treePath, treeSlot } from "./slot.ts";
import { lateType, RpcError, voicePaths, type Upload } from "./types.ts";
import type { Voice } from "./voice.ts";

const MAX_TARGET = 8192;
const MAX_BODY = 1024 * 1024;
// Kido.app waits at most 40 s for the head of a response.
const lateMs = 20_000;
const eventStream = { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" };

type Entry<T> = { run: (...args: never[]) => T; values: number };

export type Module = {
  calls: Record<string, Entry<Promise<unknown>> & { uploads?: false }>;
  streams: Record<string, Entry<AsyncGenerator<unknown>>>;
  bytes: Record<string, Entry<Promise<Blob>>>;
};

export const frame = (json: string): string => `data: ${json}\n\n`;

/** Sends the head early if `work` takes long. `send` then puts the outcome into the body. */
async function lateHead<T>(response: ServerResponse, work: () => Promise<T>): Promise<T> {
  const timer = setTimeout(() => {
    if (response.destroyed || response.headersSent) return;
    response.setHeader("Content-Type", lateType);
    response.writeHead(200).flushHeaders();
  }, lateMs);
  const clear = () => clearTimeout(timer);
  response.once("close", clear);
  try { return await work(); }
  finally {
    clear();
    response.off("close", clear);
  }
}

const isLate = (response: ServerResponse) => response.headersSent && response.getHeader("Content-Type") === lateType;

/** 200 has a value, 500 an error body, and 410 nothing. */
function send(response: ServerResponse, status: number, value?: unknown) {
  if (response.destroyed) return;
  if (isLate(response)) {
    let body: string;
    try { body = JSON.stringify(status === 500 ? { error: value } : status === 410 ? { status } : { value }); }
    catch (error) { body = JSON.stringify({ error: errorBody(error) }); }
    response.end(body);
  } else if (value === undefined) response.writeHead(status).end();
  else json(response, status, value);
}

class Encoded {
  readonly json: string;

  constructor(json: string) {
    this.json = json;
  }
}

export function encoded<T>(json: string): T {
  return new Encoded(json) as T;
}

function errorBody(error: unknown) {
  return {
    message: error instanceof Error ? error.message : String(error),
    ...(error instanceof RpcError ? { data: error.data } : {}),
  };
}

function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
}

function args(body: string): unknown {
  try { return JSON.parse(body); }
  catch { return undefined; }
}

export type Person = components["schemas"]["Person"];

const people = new WeakMap<AbortSignal, Person>();
export const person = (signal: AbortSignal): Person | undefined => people.get(signal);

/** Node gives the bytes of a header value as latin1. Only ko sends this one. */
function identify(signal: AbortSignal, request: IncomingMessage) {
  const value = request.headers["ko-person"];
  if (typeof value !== "string") return;
  const input = args(Buffer.from(value, "latin1").toString("utf8"));
  if (input && typeof input === "object") people.set(signal, input as Person);
}

function parameters(list: unknown, url: URL, values: number, signal: AbortSignal): unknown[] | undefined {
  if (!Array.isArray(list) || list.length > values) return undefined;
  const marks = url.searchParams.getAll("u");
  if (marks.length > 1) return undefined;
  if (marks.length) {
    let previous = -1;
    for (const mark of marks[0]!.split(",")) {
      if (!/^(0|[1-9]\d*)$/.test(mark)) return undefined;
      const index = Number(mark);
      if (index <= previous || index >= list.length || list[index] !== null) return undefined;
      list[index] = undefined;
      previous = index;
    }
  }
  list[values] = signal;
  return list;
}

export type RpcTree = { admission: RpcAdmission; bindCall(signal: AbortSignal): void; restarting(): boolean; end(): void; voices: Set<ServerResponse>; stopScope?: "build"; titled?(title: string): void };

export interface PageToolsRoute {
  readonly path: string;
  document(request: IncomingMessage, html: string): string;
  request(request: IncomingMessage, response: ServerResponse): Promise<void>;
  retire(): Promise<void>;
}

export interface PageTools {
  readonly ko: string;
  close(): Promise<void>;
  build(build: string, previous?: Promise<void>): PageToolsRoute;
}
type PageToolsFactory = (env: Readonly<NodeJS.ProcessEnv>, signal: AbortSignal) => PageTools | undefined;

function routing(modules: Record<string, Module>, build: string, idleMs = 30_000, tree?: RpcTree,
  tools?: PageToolsRoute) {
  const uploads = new Map<string, UploadCall>(), lifetime = new AbortController();
  return {
    handle(request: IncomingMessage, response: ServerResponse): boolean {
      const target = request.url;
      if (!target?.startsWith("/@rpc/")) return false;
      void dispatch(request, response, target, modules, build, uploads, idleMs, lifetime.signal, tree, tools).catch((error: unknown) => {
        if (response.destroyed) return;
        if (response.headersSent && !isLate(response)) response.destroy();
        else send(response, 500, errorBody(error));
      });
      return true;
    },
    document: tools?.document,
    retire() {
      lifetime.abort(new Error("App build changed"));
      for (const upload of uploads.values()) upload.abort(lifetime.signal.reason);
      return tools?.retire();
    },
  };
}

export function dispatcher(modules: Record<string, Module>, build: string, idleMs?: number, tree?: RpcTree): (request: IncomingMessage, response: ServerResponse) => boolean {
  return routing(modules, build, idleMs, tree).handle;
}

async function dispatch(request: IncomingMessage, response: ServerResponse, target: string, modules: Record<string, Module>, build: string, uploads: Map<string, UploadCall>, idleMs: number, lifetime: AbortSignal, tree?: RpcTree,
  tools?: PageToolsRoute) {
  const url = new URL(target, "http://localhost");
  if (url.pathname === "/@rpc/@dev") {
    if (!development || request.method !== "GET") { response.writeHead(404).end(); return; }
    response.writeHead(200, eventStream);
    if (url.searchParams.get("b") !== build) { response.end(reload); return; }
    const { streams, diagnostic } = development;
    response.write(diagnosticsFrame(diagnostic));
    streams.add(response);
    response.once("close", () => streams.delete(response));
    return;
  }
  if (tree && (url.pathname === "/@rpc/@stop" || url.pathname === "/@rpc/@stop-build")) {
    const scoped = tree.stopScope === "build";
    if (scoped !== (url.pathname === "/@rpc/@stop-build")) { response.writeHead(404).end(); return; }
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    if (!request.headers["x-app-build"]) { response.writeHead(400).end(); return; }
    if (request.headers["content-type"] !== "application/json") { response.writeHead(415).end(); return; }
    if (scoped && !checkBuild(request, response, build)) return;
    if (tree.restarting()) response.writeHead(503).end();
    else response.once("close", () => tree.end()).writeHead(204).end();
    return;
  }
  if (tree?.titled && url.pathname === "/@rpc/@title") return runTitle(request, response, build, tree.titled);
  if (tree && !await tree.admission.wait(response)) {
    if (!response.destroyed) response.writeHead(503).end();
    return;
  }
  if (tools && url.pathname === tools.path) return tools.request(request, response);
  const uploadPath = /^\/@rpc\/@upload\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (uploadPath) return runUploadRequest(request, response, uploadPath[1]!, uploadPath[2]!, url, build, uploads);
  if (url.pathname === voicePaths.context || url.pathname === voicePaths.request) return runVoice(request, response, target, url, tree);
  let parts: string[];
  try { parts = url.pathname.slice("/@rpc/".length).split("/").map(decodeURIComponent); }
  catch { response.writeHead(400).end(); return; }
  const name = parts.pop() ?? "";
  const module = parts.join("/");
  const exports = Object.hasOwn(modules, module) ? modules[module] : undefined;
  const call = exports && Object.hasOwn(exports.calls, name) ? exports.calls[name] : undefined;
  const stream = exports && Object.hasOwn(exports.streams, name) ? exports.streams[name] : undefined;
  const bytes = exports && Object.hasOwn(exports.bytes, name) ? exports.bytes[name] : undefined;
  if (!call && !stream && !bytes) { response.writeHead(404).end(); return; }
  const signal = requestSignal(request, response, tree);
  if (request.method === "POST" && call) return runCall(request, response, url, call, build, signal, uploads, idleMs, lifetime, tree);
  if (request.method !== "GET" || (!stream && !bytes)) { response.writeHead(405).end(); return; }
  if (Buffer.byteLength(target) > MAX_TARGET) { response.writeHead(414).end(); return; }
  if (bytes) return runBytes(request, response, url, bytes, build, signal);
  return runStream(response, url, stream!, build, signal);
}

function requestSignal(request: IncomingMessage, response: ServerResponse, tree?: RpcTree): AbortSignal {
  const abort = new AbortController();
  identify(abort.signal, request);
  tree?.bindCall(abort.signal);
  response.once("close", () => abort.abort());
  return abort.signal;
}

// A page from an older build does not reload for its title.
async function runTitle(request: IncomingMessage, response: ServerResponse, build: string, titled: (title: string) => void) {
  const refuse = (status: number) => { response.writeHead(status).end(); };
  if (request.method !== "POST") return refuse(405);
  if (request.headers["content-type"] !== "application/json") return refuse(415);
  const id = request.headers["x-app-build"];
  if (id !== build) return refuse(id ? 409 : 400);
  const body = await readBody(request, response, 4096);
  if (body === undefined) return;
  const title = args(body);
  if (typeof title !== "string") return refuse(400);
  titled(title);
  refuse(204);
}

async function readBody(request: IncomingMessage, response: ServerResponse, limit = MAX_BODY): Promise<string | undefined> {
  let body = "";
  let bytes = 0;
  request.setEncoding("utf8");
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<string>) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > limit) { response.writeHead(413).end(); return; }
    body += chunk;
  }
  return body;
}

async function runVoice(request: IncomingMessage, response: ServerResponse, target: string, url: URL, tree?: RpcTree) {
  const reads = url.pathname === voicePaths.context;
  if (!voice) { response.writeHead(404).end(); return; }
  if (request.method !== (reads ? "GET" : "POST")) { response.writeHead(405).end(); return; }
  const registered = voice;
  const signal = requestSignal(request, response, tree);
  let open: () => AsyncGenerator<unknown>;
  if (reads) {
    if (Buffer.byteLength(target) > MAX_TARGET) { response.writeHead(414).end(); return; }
    const [location, ...rest] = url.searchParams.getAll("location");
    if (!location || rest.length) { response.writeHead(400).end(); return; }
    open = () => registered.context(location, signal);
  } else {
    if (request.headers["content-type"]?.split(";", 1)[0]!.trim().toLowerCase() !== "application/json") { response.writeHead(415).end(); return; }
    const body = await readBody(request, response);
    if (body === undefined) return;
    const input = args(body);
    if (!input || typeof input !== "object" || !("location" in input) || !("text" in input)
      || typeof input.location !== "string" || !input.location || typeof input.text !== "string" || !input.text.trim()) {
      response.writeHead(400).end(); return;
    }
    const { location, text } = input;
    if (signal.aborted) return;
    open = () => registered.request(location, text, signal);
  }
  tree?.voices.add(response);
  response.once("close", () => tree?.voices.delete(response));
  response.writeHead(200, eventStream);
  return writeStream(response, signal, open);
}

async function runCall(request: IncomingMessage, response: ServerResponse, url: URL, call: Module["calls"][string], build: string, signal: AbortSignal, uploads: Map<string, UploadCall>, idleMs: number, lifetime: AbortSignal, tree?: RpcTree) {
  if (!checkBuild(request, response, build)) return;
  const body = await readBody(request, response);
  if (body === undefined) return;
  const input = args(body);
  if (input === undefined) { response.writeHead(400).end(); return; }
  if (signal.aborted) return;
  if (!Array.isArray(input)) {
    if (call.uploads === false) { response.writeHead(400).end(); return; }
    if (lifetime.aborted) { json(response, 409, { reload: true }); return; }
    return runUploadOpen(request, response, input, url, call, uploads, idleMs, tree);
  }
  const list = parameters(input, url, call.values, signal);
  if (!list) { response.writeHead(400).end(); return; }
  const { run } = call;
  writeResult(response, await lateHead(response, () => run(...list as never[])));
}

function checkBuild(request: IncomingMessage, response: ServerResponse, build: string): boolean {
  const id = request.headers["x-app-build"];
  if (!id) response.writeHead(400).end();
  else if (id !== build) json(response, 409, { reload: true });
  else return true;
  return false;
}

function writeResult(response: ServerResponse, value: unknown) {
  send(response, value === undefined ? 204 : 200, value);
}

type UploadPart = {
  state: { type: "idle" } | { type: "reading"; controller: ReadableStreamDefaultController<Uint8Array> } | { type: "closed" };
  remaining: number;
  close(error?: Error): void;
};

type UploadCall = {
  abort(reason: Error): void;
  accept(response: ServerResponse, operation: string): boolean;
  chunk(request: IncomingMessage, response: ServerResponse, position: number, last: boolean): Promise<void>;
  result(response: ServerResponse): Promise<void>;
};

function runUploadOpen(request: IncomingMessage, response: ServerResponse, body: unknown, url: URL, { run, values }: Module["calls"][string], uploads: Map<string, UploadCall>, idleMs: number, tree?: RpcTree) {
  if (!body || typeof body !== "object" || !("call" in body) || !("args" in body) || !("uploads" in body)
    || typeof body.call !== "string" || !/^[\da-f-]{36}$/i.test(body.call) || uploads.has(body.call)
    || !Array.isArray(body.args) || !Array.isArray(body.uploads) || !body.uploads.length) {
    response.writeHead(400).end(); return;
  }
  const id = body.call;
  const count = body.args.length;
  const controller = new AbortController();
  identify(controller.signal, request);
  tree?.bindCall(controller.signal);
  const list = parameters(body.args, url, values, controller.signal);
  if (!list) { response.writeHead(400).end(); return; }
  const parts: (UploadPart | undefined)[] = new Array(count);
  let changed = Promise.withResolvers<void>();
  for (const index of body.uploads) {
    const metadata = list[index] as Omit<Upload, "stream"> | undefined;
    if (!Number.isInteger(index) || index < 0 || index >= count || parts[index]
      || !metadata || typeof metadata.type !== "string" || (metadata.name !== undefined && typeof metadata.name !== "string")
      || !Number.isSafeInteger(metadata.size) || metadata.size < 0) {
      response.writeHead(400).end(); return;
    }
    let streamController: ReadableStreamDefaultController<Uint8Array>;
    const part: UploadPart = {
      state: { type: "idle" }, remaining: metadata.size,
      close(error) {
        if (part.state.type === "closed") return;
        part.state = { type: "closed" };
        if (error) streamController.error(error);
        else streamController.close();
        changed.resolve();
      },
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { streamController = controller; },
      pull(controller) { part.state = { type: "reading", controller }; changed.resolve(); },
      cancel() { part.close(new Error("Upload reader cancelled")); },
    }, { highWaterMark: 0 });
    list[index] = { name: metadata.name, type: metadata.type, size: metadata.size, stream: () => stream } satisfies Upload;
    parts[index] = part;
  }
  type Result = { type: "value"; value: unknown } | { type: "error"; error: unknown } | { type: "gone" };
  const finished = Promise.withResolvers<Result>();
  let result: Result | undefined;
  let state: { type: "busy" } | { type: "idle"; expected: string; timer: ReturnType<typeof setTimeout> } | { type: "gone" } = { type: "busy" };
  function drop() {
    if (state.type === "idle") clearTimeout(state.timer);
    state = { type: "gone" };
    if (uploads.get(id) === entry) uploads.delete(id);
  }
  function own(response: ServerResponse) {
    response.once("close", () => {
      if (!response.writableFinished) entry.abort(new Error("Upload connection closed"));
    });
  }
  function settle(outcome: Result, reason: Error) {
    result = outcome;
    finished.resolve(outcome);
    for (const part of parts) part?.close(reason);
    changed.resolve();
  }
  function answer(response: ServerResponse) {
    return lateHead(response, () => next(response));
  }
  async function next(response: ServerResponse) {
    while (!response.destroyed && state.type !== "gone") {
      const next = parts.findIndex(part => part?.state.type === "reading");
      const done = result !== undefined || !parts.some(part => part && part.state.type !== "closed");
      if (done || next >= 0) {
        response.once("finish", () => {
          if (state.type === "gone") return;
          const timer = setTimeout(() => entry.abort(new Error("Upload expired")), idleMs);
          timer.unref();
          state = { type: "idle", expected: done ? "result" : String(next), timer };
        });
        send(response, 200, done ? { done: true } : { next });
        return;
      }
      await changed.promise;
      changed = Promise.withResolvers<void>();
    }
    send(response, 410);
  }
  const entry: UploadCall = {
    abort(reason) {
      if (state.type === "gone") return;
      drop();
      settle({ type: "gone" }, reason);
      controller.abort(reason);
    },
    accept(response, operation) {
      if (state.type !== "idle" || state.expected !== operation) {
        entry.abort(new Error("Unexpected upload request"));
        response.writeHead(409).end();
        return false;
      }
      clearTimeout(state.timer);
      state = { type: "busy" };
      own(response);
      return true;
    },
    async chunk(request, response, position, last) {
      const part = parts[position];
      const refuse = (status: number, reason: string) => {
        entry.abort(new Error(reason));
        if (!response.destroyed) response.writeHead(status).end();
      };
      if (result !== undefined || part?.state.type === "closed") return answer(response);
      if (part?.state.type !== "reading") { refuse(409, "Upload position has no waiting reader"); return; }
      const length = request.headers["content-length"] === undefined ? undefined : Number(request.headers["content-length"]);
      if (length !== undefined && length > MAX_BODY) { refuse(413, "Upload chunk exceeds 1 MiB"); return; }
      if (length !== undefined && (length > part.remaining || (last && length !== part.remaining))) {
        refuse(410, "Upload size does not match"); return;
      }
      const buffer = length === undefined ? undefined : Buffer.alloc(length);
      const fragments: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
          if (result !== undefined || part.state.type !== "reading") break;
          const end = size + chunk.length;
          if (end > MAX_BODY) { refuse(413, "Upload chunk exceeds 1 MiB"); return; }
          if (end > part.remaining) { refuse(410, "Upload size does not match"); return; }
          if (buffer) chunk.copy(buffer, size);
          else fragments.push(chunk);
          size = end;
        }
      } catch {
        refuse(410, "Upload connection closed"); return;
      }
      if (result === undefined && part.state.type === "reading") {
        if (last && size !== part.remaining) { refuse(410, "Upload size does not match"); return; }
        const { controller: reader } = part.state;
        part.remaining -= size;
        part.state = { type: "idle" };
        reader.enqueue(buffer ?? Buffer.concat(fragments, size));
        if (last) part.close();
      }
      await Promise.resolve();
      return answer(response);
    },
    async result(response) {
      const outcome = await lateHead(response, () => finished.promise);
      if (response.destroyed) return;
      response.once("finish", drop);
      if (outcome.type === "gone") send(response, 410);
      else if (outcome.type === "error") send(response, 500, errorBody(outcome.error));
      else writeResult(response, outcome.value);
    },
  };
  uploads.set(id, entry);
  own(response);
  void (async () => {
    const end = new Error("Upload call ended");
    try {
      const value = await run(...list as never[]);
      if (result === undefined) settle({ type: "value", value }, end);
    } catch (error) {
      if (result === undefined) settle({ type: "error", error }, end);
    }
  })();
  return answer(response);
}

async function runUploadRequest(request: IncomingMessage, response: ServerResponse, id: string, operation: string, url: URL, build: string, uploads: Map<string, UploadCall>) {
  if (request.method !== "POST") { response.writeHead(405).end(); return; }
  if (!checkBuild(request, response, build)) return;
  const entry = uploads.get(id);
  if (operation === "abort") {
    entry?.abort(new Error("Upload cancelled")); response.writeHead(204).end(); return;
  }
  if (!entry) { response.writeHead(410).end(); return; }
  if (!entry.accept(response, operation)) return;
  if (operation === "result") return entry.result(response);
  return entry.chunk(request, response, Number(operation), url.searchParams.get("last") === "1");
}

async function runBytes(request: IncomingMessage, response: ServerResponse, url: URL, { run, values }: Module["bytes"][string], build: string, signal: AbortSignal) {
  if (url.searchParams.get("b") !== build) { json(response, 409, { reload: true }); return; }
  const list = parameters(args(url.searchParams.get("a") ?? ""), url, values, signal);
  if (!list) { response.writeHead(400).end(); return; }
  const blob = await run(...list as never[]);
  if (signal.aborted) return;
  const headers: Record<string, string | number> = {
    "Content-Type": blob.type || "application/octet-stream",
    "Content-Length": blob.size,
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Cache-Control": "no-store",
  };
  if (blob instanceof File) {
    const name = basename(blob.name);
    headers["Content-Disposition"] = `inline; filename="${name.replace(/[^\x20-\x21\x23-\x5b\x5d-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`;
  }
  let body = blob;
  const range = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.range ?? "");
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, blob.size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(blob.size, Number(range[2]) + 1) : blob.size;
    if (start >= end) { response.writeHead(416, { "Content-Range": `bytes */${blob.size}` }).end(); return; }
    headers["Content-Range"] = `bytes ${start}-${end - 1}/${blob.size}`;
    body = blob.slice(start, end);
    headers["Content-Length"] = body.size;
  }
  const reader = body.stream().getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const first = await reader.read();
    if (signal.aborted) return;
    response.writeHead(body === blob ? 200 : 206, headers);
    if (first.done) { response.end(); return; }
    await pipeline(Readable.from((async function* () {
      yield first.value;
      while (!signal.aborted) {
        const chunk = await reader.read();
        if (chunk.done) return;
        yield chunk.value;
      }
    })(), { objectMode: false }), response);
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

async function runStream(response: ServerResponse, url: URL, { run, values }: Module["streams"][string], build: string, signal: AbortSignal) {
  response.writeHead(200, eventStream);
  if (url.searchParams.get("b") !== build) { response.end("event: reload\ndata:\n\n"); return; }
  const list = parameters(args(url.searchParams.get("a") ?? ""), url, values, signal);
  if (!list) { response.end('event: fail\ndata: {"message":"Invalid RPC stream arguments"}\n\n'); return; }
  return writeStream(response, signal, () => run(...list as never[]));
}

async function writeStream(response: ServerResponse, signal: AbortSignal, open: () => AsyncGenerator<unknown>) {
  response.flushHeaders();
  const limit = 16 * 1024;
  let body = "", size = 0, scheduled = false;
  const flush = () => {
    if (body && !signal.aborted) response.write(body);
    body = "";
    size = 0;
  };
  try {
    const it = open();
    const stop = () => { void it.return(undefined).catch(() => {}); };
    signal.addEventListener("abort", stop, { once: true });
    try {
      while (!signal.aborted) {
        const { done, value } = await it.next();
        if (signal.aborted) break;
        if (response.writableNeedDrain) await once(response, "drain", { signal });
        if (signal.aborted) break;
        if (done) { flush(); response.end("event: end\ndata:\n\n"); break; }
        const chunk = frame(value instanceof Encoded ? value.json : JSON.stringify(value));
        const bytes = Buffer.byteLength(chunk);
        if (body && size + bytes > limit) {
          flush();
          if (response.writableNeedDrain) await once(response, "drain", { signal });
          if (signal.aborted) break;
        }
        body += chunk;
        size += bytes;
        if (size >= limit) {
          flush();
          if (response.writableNeedDrain) await once(response, "drain", { signal });
        } else if (!scheduled) {
          scheduled = true;
          setImmediate(() => { scheduled = false; flush(); });
        }
      }
    } finally {
      flush();
      signal.removeEventListener("abort", stop);
      if (!signal.aborted) await it.return(undefined);
    }
  } catch (error) {
    if (!signal.aborted) response.end(`event: fail\ndata: ${JSON.stringify(errorBody(error))}\n\n`);
  }
}

type Build = { build: string; server: string };
export type RestartMode = "fresh" | "prepared";
type Watching = { entry: string; command(mode: RestartMode): string[]; stop(): Promise<void>; remove(): void };
type Install = { type: "bundle"; server: string; name: string } | { type: "source"; server: string; title: string | null }
  | { type: "watch"; server: string; title?: string; watching: Watching } | { type: "placeholder"; build: string; watching: Watching };
let app: { modules: Record<string, Module>; install: Install; document: URL; tools?: PageToolsFactory } | undefined;
let voice: Voice | undefined;

export function registerVoice(registered: Voice) {
  if (voice) throw new Error("onVoice is already registered");
  voice = registered;
}

export function register(modules: Record<string, Module>, install: Install, document: URL, tools?: PageToolsFactory) {
  app = { modules, install, document, tools };
}

export const appName = () => app?.install.type === "bundle" ? app.install.name : undefined;
export const watched = () => app?.install.type === "watch";
export function appTitle(): string {
  if (!app) throw new Error("App is not registered");
  const { install, document } = app;
  switch (install.type) {
    case "bundle": return install.name;
    case "source": return install.title ?? entryName(readCurrentSync(treeSlot(fileURLToPath(new URL("./", document)))).page);
    case "watch": return install.title ?? entryName(install.watching.entry);
    case "placeholder": return entryName(install.watching.entry);
  }
}
export function toolEnvironment({ KO_SOCKET, KO_PANE, KO_PANE_TOKEN, HOME, XDG_STATE_HOME, PATH }: NodeJS.ProcessEnv) {
  return app?.tools ? { KO_SOCKET, KO_PANE, KO_PANE_TOKEN, HOME, XDG_STATE_HOME, PATH } : undefined;
}

export function saveGeneration(id: string, env: NodeJS.ProcessEnv, cwd: string) {
  if (app?.install.type !== "bundle") throw new Error("App is not a built bundle");
  const dir = resolve(cwd, env.XDG_STATE_HOME || `${env.HOME ?? ""}/.local/state`, app.install.name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = join(dir, `.generation-${randomUUID()}`);
  try {
    writeFileSync(temporary, `${id}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temporary, join(dir, "generation"));
  } finally { rmSync(temporary, { force: true }); }
}

export function checkCommand(path: string | undefined, stubCwd: string | undefined) {
  const type = app?.install.type;
  return type === "watch" || type === "placeholder" ? undefined : restartCommand("fresh", path, stubCwd);
}

export function restartCommand(mode: RestartMode, path = process.env.PATH, stubCwd?: string) {
  if (!app) throw new Error("App is not registered");
  const { install, document } = app;
  switch (install.type) {
    case "source": {
      const { cli, page, flags } = readCurrentSync(treeSlot(fileURLToPath(new URL("./", document))));
      accessSync(cli, constants.R_OK);
      return [process.execPath, cli, "run", page, ...flags];
    }
    case "bundle": {
      const file = findOnPath(install.name, path, "cwd", stubCwd);
      if (!file) throw new Error(`${install.name} was not found on PATH`);
      return [file];
    }
    case "watch": case "placeholder": return install.watching.command(mode);
  }
}

export async function stopWatching() {
  const install = app?.install;
  if (install?.type !== "watch" && install?.type !== "placeholder") return;
  await install.watching.stop();
  return install.watching.remove;
}

let page: { build: string; document: string } | undefined;
let loadingPage: Promise<NonNullable<typeof page>> | undefined;
const routes = new Set<{ route: ReturnType<typeof routing>; tree: RpcTree; tools?: PageTools }>();
let development: { streams: Set<ServerResponse>; diagnostic: string } | undefined;
const reload = "event: reload\ndata:\n\n";
const diagnosticsFrame = (diagnostic: string) => `event: errors\n${frame(diagnostic)}`;

function replacePage(state: NonNullable<typeof page>, modules: Record<string, Module>, build: string, document: string): boolean {
  if (state.build === build) return false;
  for (const entry of routes) {
    const retired = entry.route.retire();
    entry.route = routing(modules, build, undefined, entry.tree, entry.tools?.build(build, retired));
  }
  Object.assign(state, { build, document });
  return true;
}

async function publishedDocument(install: Exclude<Install, { type: "placeholder" }>, path: URL, manifest: URL, before: string): Promise<string> {
  const document = await readFile(path, "utf8");
  if (install.type !== "source" && before !== await readFile(manifest, "utf8")) throw new Error("App build changed while reading its page");
  return document;
}

export function devRuntime() {
  const state = development ??= { streams: new Set(), diagnostic: "" };
  const { streams } = state;
  return {
    diagnostics(report?: Diagnostics) {
      const diagnostic = report ? JSON.stringify(report) : "";
      if (state.diagnostic === diagnostic) return;
      state.diagnostic = diagnostic;
      const message = diagnosticsFrame(diagnostic);
      for (const stream of streams) stream.write(message);
    },
    replace(build: string, document: string) {
      if (!app || !page) throw new Error("App is not serving");
      replacePage(page, app.modules, build, document);
      for (const stream of streams) stream.end(reload);
      streams.clear();
    },
    close() {
      for (const stream of streams) stream.end();
      streams.clear();
    },
  };
}

export async function refresh(): Promise<"current" | "page" | "server"> {
  if (!app || !page) throw new Error("App is not serving");
  const { modules, install, document: path } = app;
  if (install.type === "placeholder") throw new Error("App has no installed bundle");
  const state = page;
  let selected = path;
  if (install.type === "source") {
    const slot = treeSlot(fileURLToPath(new URL("./", path)));
    const { tree } = await readCurrent(slot);
    selected = new URL("./index.html", pathToFileURL(treePath(slot, tree) + "/"));
  }
  const manifest = new URL("./build.json", selected);
  const before = await readFile(manifest, "utf8");
  const { build, server: installed } = JSON.parse(before) as Build;
  if (installed !== install.server) return "server";
  if (build === state.build) return "current";
  const document = await publishedDocument(install, selected, manifest, before);
  return replacePage(state, modules, build, document) ? "page" : "current";
}

type RpcAdmission = ReturnType<typeof rpcAdmission>;

export function rpcAdmission() {
  let state: "pending" | "ready" | "stopped" = "pending";
  const pending = new Set<() => void>();
  let lifetime: AbortController | undefined;
  return {
    get signal(): AbortSignal {
      lifetime ??= new AbortController();
      if (state === "stopped") lifetime.abort();
      return lifetime.signal;
    },
    wait(response: ServerResponse) {
      if (state !== "pending") return state === "ready";
      return new Promise<boolean>(resolve => {
        const wake = () => {
          pending.delete(wake);
          response.off("close", wake);
          resolve(state === "ready" && !response.destroyed);
        };
        pending.add(wake);
        response.once("close", wake);
      });
    },
    ready() {
      if (state !== "pending") return;
      state = "ready";
      for (const wake of pending) wake();
    },
    stop() {
      state = "stopped";
      lifetime?.abort();
      for (const wake of pending) wake();
    },
  };
}

export async function loadPage() {
  if (!app) throw new Error("App is not registered");
  const { install, document: path } = app;
  return page ?? await (loadingPage ??= (async () => {
    if (install.type === "placeholder") return page = { build: install.build, document: await readFile(path, "utf8") };
    const manifest = new URL("./build.json", path);
    const before = await readFile(manifest, "utf8");
    const installed = JSON.parse(before) as Build;
    if (installed.server !== install.server) throw new Error("Installed app server changed before startup");
    const document = await publishedDocument(install, path, manifest, before);
    return page = { build: installed.build, document };
  })().finally(() => { loadingPage = undefined; }));
}

export type AppView = Webview & { readonly asked: Promise<void> };

export async function serve({ target, port, tree, env, cwd, toolsEnv }: {
  target: "pane" | "browser" | Remote; port?: number; tree: RpcTree; env: NodeJS.ProcessEnv; cwd?: string; toolsEnv?: NodeJS.ProcessEnv;
}): Promise<AppView> {
  if (!app) throw new Error("App is not registered");
  const { modules, install, document: path, tools: setup } = app;
  const tools = target === "browser" ? undefined : setup?.(toolsEnv ?? env, tree.admission.signal);
  const state = await loadPage().catch(async error => { await tools?.close(); throw error; });
  const entry = { route: routing(modules, state.build, undefined, tree, tools?.build(state.build)), tree, tools };
  routes.add(entry);
  const retire = async () => {
    if (!routes.delete(entry)) return;
    const retired = entry.route.retire();
    if (!tools) return;
    const deadline = Promise.withResolvers<void>();
    const timer = setTimeout(deadline.resolve, 5000);
    try { await Promise.race([deadline.promise, Promise.allSettled([retired, tools.close()])]); }
    finally { clearTimeout(timer); }
  };
  const asked = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    const path = request.url?.split("?", 1)[0];
    if (request.method === "GET" && path === "/") asked.resolve();
    if (entry.route.handle(request, response)) return;
    if (request.method === "GET" && path === "/") {
      const issue = entry.route.document;
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...(issue && { "Cache-Control": "no-store" }) })
        .end(issue ? issue(request, state.document) : state.document);
    } else response.writeHead(404).end();
  });
  try {
    const view = await webview(server, { target, port, env, cwd, ko: tools?.ko });
    if (!view) throw new Error(findOnPath("ko", env.PATH)
      ? "ko webview serve found no pane identity: KO_PANE, KO_PANE_TOKEN and KO_SOCKET must be those of this pane"
      : "ko was not found on PATH");
    const close = view.close;
    view.close = async leave => {
      const stopped = retire();
      for (const response of tree.voices) response.destroy();
      await Promise.all([close(leave), stopped]);
    };
    if (install.type === "source") keepUsed(fileURLToPath(new URL("./", path)));
    if (view.surface?.type === "terminal") {
      view.on("supported", supported => { if (supported && !view.shown) void view.show(); });
      if (view.supported) {
        try { await view.show(); }
        catch (error) { await view.close(false); throw error; }
      }
    }
    return Object.assign(view, { asked: asked.promise });
  } catch (error) { await retire(); throw error; }
}
