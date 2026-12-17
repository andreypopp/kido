import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";

export type Module = {
  calls: Record<string, (...args: never[]) => Promise<unknown>>;
  streams: Record<string, (...args: never[]) => AsyncGenerator<unknown>>;
  bytes: Record<string, (...args: never[]) => Promise<Blob>>;
};

export type Upload = {
  readonly name?: string;
  readonly type: string;
  readonly size: number;
  stream(): ReadableStream<Uint8Array>;
};

export class RpcError extends Error {
  readonly data?: unknown;

  constructor(message: string, data?: unknown) {
    super(message);
    this.data = data;
  }
}

export const frame = (json: string): string => `data: ${json}\n\n`;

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

function args(body: string): unknown[] | undefined {
  try {
    const value: unknown = JSON.parse(body);
    return Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function dispatcher(modules: Record<string, Module>, build: string): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    const target = request.url;
    if (!target?.startsWith("/@rpc/")) return false;
    void dispatch(request, response, target, modules, build).catch((error: unknown) => {
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else json(response, 500, errorBody(error));
    });
    return true;
  };
}

async function dispatch(request: IncomingMessage, response: ServerResponse, target: string, modules: Record<string, Module>, build: string) {
  const url = new URL(target, "http://localhost");
  let parts: string[];
  try { parts = url.pathname.slice("/@rpc/".length).split("/").map(decodeURIComponent); }
  catch { response.writeHead(400).end(); return; }
  const name = parts.pop() ?? "";
  const module = parts.join("/");
  const exports = Object.hasOwn(modules, module) ? modules[module] : undefined;
  const call = exports && Object.hasOwn(exports.calls, name) ? exports.calls[name] : undefined;
  const stream = exports && Object.hasOwn(exports.streams, name) ? exports.streams[name] : undefined;
  if (!call && !stream) { response.writeHead(404).end(); return; }
  const abort = new AbortController();
  response.once("close", () => abort.abort());
  if (request.method === "POST" && call) return runCall(request, response, call, build, abort.signal);
  if (request.method !== "GET" || !stream) { response.writeHead(405).end(); return; }
  if (Buffer.byteLength(target) > 8192) { response.writeHead(414).end(); return; }
  return runStream(response, url, stream, build, abort.signal);
}

async function runCall(request: IncomingMessage, response: ServerResponse, call: Module["calls"][string], build: string, signal: AbortSignal) {
  const id = request.headers["x-app-build"];
  if (!id) { response.writeHead(400).end(); return; }
  if (id !== build) { json(response, 409, { reload: true }); return; }
  let body = "";
  let bytes = 0;
  request.setEncoding("utf8");
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<string>) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 1024 * 1024) { response.writeHead(413).end(); return; }
    body += chunk;
  }
  const parameters = args(body);
  if (!parameters) { response.writeHead(400).end(); return; }
  const result = await call(...[...parameters, signal] as never[]);
  if (result === undefined) response.writeHead(204).end();
  else json(response, 200, result);
}

async function runStream(response: ServerResponse, url: URL, stream: Module["streams"][string], build: string, signal: AbortSignal) {
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  if (url.searchParams.get("b") !== build) { response.end("event: reload\ndata:\n\n"); return; }
  const parameters = args(url.searchParams.get("a") ?? "");
  if (!parameters) { response.end('event: fail\ndata: {"message":"RPC stream arguments must be a JSON array"}\n\n'); return; }
  response.flushHeaders();
  try {
    const it = stream(...[...parameters, signal] as never[]);
    const stop = () => { void it.return(undefined).catch(() => {}); };
    signal.addEventListener("abort", stop, { once: true });
    try {
      while (!signal.aborted) {
        const { done, value } = await it.next();
        if (signal.aborted) break;
        if (done) { response.end("event: end\ndata:\n\n"); break; }
        if (!response.writableCorked) {
          response.cork();
          process.nextTick(() => response.uncork());
        }
        response.write(frame(value instanceof Encoded ? value.json : JSON.stringify(value)));
        if (response.writableNeedDrain) await once(response, "drain", { signal });
      }
    } finally {
      signal.removeEventListener("abort", stop);
      if (!signal.aborted) await it.return(undefined);
    }
  } catch (error) {
    if (!signal.aborted) response.end(`event: fail\ndata: ${JSON.stringify(errorBody(error))}\n\n`);
  }
}
