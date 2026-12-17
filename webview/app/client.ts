export type { Upload } from "./types.ts";

declare const __APP_BUILD__: string;

const MAX_STREAMS = 4;
let active = 0;

export class RpcError extends Error {
  readonly cause: { type: "server"; data?: unknown } | { type: "transport"; status?: number } | { type: "reload" };

  constructor(message: string, cause: RpcError["cause"]) {
    super(message, { cause });
    this.cause = cause;
  }
}

function splitSignal(args: unknown[]) {
  const last = args.at(-1);
  return last instanceof AbortSignal ? args.pop() as AbortSignal : undefined;
}

function path(module: string, name: string) {
  return `/@rpc/${module.split("/").map(encodeURIComponent).join("/")}/${encodeURIComponent(name)}`;
}

function serverError({ message, data }: { message: string; data?: unknown }) {
  return new RpcError(message, { type: "server", data });
}

function reloadError() {
  return new RpcError("App build changed", { type: "reload" });
}

const MAX_TARGET = 8192;
const MAX_BODY = 1024 * 1024;
const UPLOAD_CHUNK = 768 * 1024;
const MAX_UPLOADS = 1;
let activeUploads = 0;
const uploadQueue: (() => void)[] = [];
const progress = new WeakMap<Blob, (sent: number) => void>();
const bytePaths = new WeakMap<object, string>();

function post(target: string, signal?: AbortSignal, payload?: { json: unknown } | { bytes: Uint8Array<ArrayBuffer> }) {
  const raw = payload && "bytes" in payload;
  const body = raw ? payload.bytes : payload ? JSON.stringify(payload.json) : undefined;
  if (typeof body === "string" && new TextEncoder().encode(body).length > MAX_BODY) {
    throw new RpcError("RPC body exceeds 1 MiB", { type: "transport" });
  }
  return fetch(target, {
    method: "POST",
    headers: { "Content-Type": raw ? "application/octet-stream" : "application/json", "X-App-Build": __APP_BUILD__ },
    body, signal,
  });
}

function getTarget(target: string, args: unknown[]) {
  const address = `${target}?a=${encodeURIComponent(JSON.stringify(args))}&b=${encodeURIComponent(__APP_BUILD__)}`;
  if (address.length > MAX_TARGET) throw new RpcError("RPC target exceeds 8 KiB", { type: "transport" });
  return address;
}

async function checkResponse(response: Response, expected: number): Promise<void> {
  if (response.status === expected) return;
  if (response.status === 500) throw serverError(await response.json());
  if (response.status === 409 && (await response.json().catch(() => undefined))?.reload === true) {
    location.reload();
    throw reloadError();
  }
  throw new RpcError("RPC request failed", { type: "transport", status: response.status });
}

async function readResult(response: Response): Promise<unknown> {
  if (response.status === 204) return undefined;
  await checkResponse(response, 200);
  return response.json();
}

export function call(module: string, name: string): (...args: unknown[]) => Promise<unknown> {
  return async (...args) => {
    const signal = splitSignal(args);
    try {
      return await readResult(await post(path(module, name), signal, { json: args }));
    } catch (error) {
      if (error instanceof RpcError) throw error;
      throw new RpcError("RPC request failed", { type: "transport" });
    }
  };
}

export function onProgress(blob: Blob, callback: (sent: number) => void): void {
  progress.set(blob, callback);
}

export function upload(module: string, name: string, positions: number[]): (...args: unknown[]) => Promise<unknown> {
  return async (...args) => {
    const signal = splitSignal(args);
    const call = crypto.randomUUID();
    const root = `/@rpc/@upload/${call}`;
    const blobs = new Map(positions.map(index => {
      const blob = args[index] as File;
      args[index] = { name: blob.name, type: blob.type, size: blob.size };
      return [index, { blob, offset: 0 }];
    }));
    let acquired = false, opened = false;
    let cleanup: Promise<unknown> | undefined;
    function cancel() {
      if (!opened) return;
      opened = false;
      cleanup = post(`${root}/abort`).catch(() => {});
    }
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      signal?.throwIfAborted();
      if (activeUploads < MAX_UPLOADS) activeUploads++;
      else {
        await new Promise<void>((resolve, reject) => {
          function start() {
            signal?.removeEventListener("abort", remove);
            resolve();
          }
          function remove() {
            uploadQueue.splice(uploadQueue.indexOf(start), 1);
            reject(signal?.reason);
          }
          uploadQueue.push(start);
          signal?.addEventListener("abort", remove, { once: true });
        });
      }
      acquired = true;
      signal?.throwIfAborted();
      const opening = post(path(module, name), signal, { json: { call, args, uploads: positions } });
      opened = true;
      let response = await opening;
      await checkResponse(response, 200);
      while (true) {
        const step: { next: number } | { done: true } = await response.json();
        signal?.throwIfAborted();
        if ("done" in step) {
          const result = await post(`${root}/result`, signal);
          opened = false;
          return await readResult(result);
        }
        const part = blobs.get(step.next);
        if (!part) throw new RpcError("Invalid upload position", { type: "transport" });
        const { blob } = part;
        const read = blob.slice(part.offset, part.offset + UPLOAD_CHUNK).arrayBuffer();
        const cancelled = Promise.withResolvers<never>();
        const stopRead = () => cancelled.reject(signal?.reason);
        signal?.addEventListener("abort", stopRead, { once: true });
        if (signal?.aborted) stopRead();
        let bytes: Uint8Array<ArrayBuffer>;
        try { bytes = new Uint8Array(await Promise.race([read, cancelled.promise])); }
        finally { signal?.removeEventListener("abort", stopRead); }
        signal?.throwIfAborted();
        part.offset += bytes.length;
        const last = part.offset === blob.size;
        response = await post(`${root}/${step.next}${last ? "?last=1" : ""}`, signal, { bytes });
        await checkResponse(response, 200);
        progress.get(blob)?.(part.offset);
      }
    } catch (error) {
      cancel();
      if (error instanceof RpcError) throw error;
      throw new RpcError("RPC request failed", { type: "transport" });
    } finally {
      signal?.removeEventListener("abort", cancel);
      if (acquired) {
        const release = () => {
          const next = uploadQueue.shift();
          if (next) next();
          else activeUploads--;
        };
        if (cleanup) void cleanup.then(release);
        else release();
      }
    }
  };
}

export function bytes(module: string, name: string): (...args: unknown[]) => Promise<Blob> {
  const target = path(module, name);
  const fn = async (...args: unknown[]) => {
    const signal = splitSignal(args);
    try {
      const response = await fetch(getTarget(target, args), { signal });
      await checkResponse(response, 200);
      return await response.blob();
    } catch (error) {
      if (error instanceof RpcError) throw error;
      throw new RpcError("RPC request failed", { type: "transport" });
    }
  };
  bytePaths.set(fn, target);
  return fn;
}

export function url<A extends unknown[]>(fn: (...args: A) => Promise<Blob>, ...args: A): string {
  const target = bytePaths.get(fn);
  if (!target) throw new RpcError("Expected a byte call", { type: "transport" });
  splitSignal(args);
  return getTarget(target, args);
}

export function stream(module: string, name: string): (...args: unknown[]) => AsyncIterable<unknown> {
  return (...args) => {
    const signal = splitSignal(args);
    return {
      [Symbol.asyncIterator]() {
        let source: EventSource | undefined;
        let done = false;
        let failure: RpcError | undefined;
        const records: unknown[] = [];
        const readers: { resolve(result: IteratorResult<unknown>): void; reject(error: RpcError): void }[] = [];
        function close(error?: RpcError) {
          if (done) return;
          done = true;
          failure = error;
          if (source) {
            source.close();
            active--;
          }
          signal?.removeEventListener("abort", cancel);
          for (const { resolve, reject } of readers.splice(0)) {
            if (error) reject(error);
            else resolve({ done: true, value: undefined });
          }
        }
        function cancel() {
          records.length = 0;
          close();
        }
        return {
          next(): Promise<IteratorResult<unknown>> {
            if (!source && !done) {
              if (signal?.aborted) cancel();
              else {
                try {
                  const target = getTarget(path(module, name), args);
                  if (active >= MAX_STREAMS) throw new RpcError("Too many RPC streams", { type: "transport" });
                  source = new EventSource(target);
                  active++;
                  signal?.addEventListener("abort", cancel, { once: true });
                  source.onmessage = ({ data }) => {
                    if (done) return;
                    let value: unknown;
                    try { value = JSON.parse(data); }
                    catch { close(new RpcError("Invalid RPC event", { type: "transport" })); return; }
                    const reader = readers.shift();
                    if (reader) reader.resolve({ done: false, value });
                    else records.push(value);
                  };
                  source.addEventListener("end", () => close());
                  source.addEventListener("fail", ({ data }: MessageEvent<string>) => {
                    try { close(serverError(JSON.parse(data))); }
                    catch { close(new RpcError("Invalid RPC failure", { type: "transport" })); }
                  });
                  source.addEventListener("reload", () => {
                    if (done) return;
                    close(reloadError());
                    location.reload();
                  });
                  source.onerror = () => close(new RpcError("RPC stream closed", { type: "transport" }));
                } catch (error) {
                  close(error instanceof RpcError ? error : new RpcError("RPC stream failed", { type: "transport" }));
                }
              }
            }
            if (records.length) return Promise.resolve({ done: false, value: records.shift() });
            if (failure) return Promise.reject(failure);
            if (done) return Promise.resolve({ done: true, value: undefined });
            return new Promise((resolve, reject) => readers.push({ resolve, reject }));
          },
          async return(): Promise<IteratorResult<unknown>> {
            cancel();
            return { done: true, value: undefined };
          },
        };
      },
    };
  };
}
