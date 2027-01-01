import type { components } from "../ko-api.d.ts";
import { appBase, reload as reloadPage } from "./frame.ts";
import { lateType, RpcError } from "./types.ts";

export { RpcError, type Upload } from "./types.ts";

declare const __APP_BUILD__: string;
declare global { interface Window { __koKeepsControlD?: boolean; __koBeforeStop?: () => Promise<void>; ko?: Ko } }

type Wire = components["schemas"]["ProgramRecord"];
type Refused = "app" | "started" | "selectable" | "closeable" | "promptable";
type Display<R> = R extends { state: "idle" } ? Omit<R, Refused | "state"> & { state?: "idle" }
  : R extends unknown ? Omit<R, Refused> : never;
/** A status record id of the pane. The empty id is the root record. */
export type RecordId = Wire["id"];
/** The display part of a status record: id, state (kind, progress), title, msg, colour, label. */
export type ShownRecord = Display<Wire>;
export type Selection = {
  readonly selected: ShownRecord | undefined;
  select(target: RecordId | ShownRecord | undefined): void;
  onSelect(listener: (selected: ShownRecord) => void | Promise<void>): () => void;
};
type Ko = Selection & {
  pane?: string;
  theme?: Record<string, string>;
  cell?: { width: number; height: number };
  contextMenu?: (event: MouseEvent, items: readonly { id: string; title: string }[]) => Promise<string | null>;
  preview?: (url: string) => void;
  focus?: (pane: string, record?: string) => void;
};

function checked(record: ShownRecord): ShownRecord {
  const value: Record<string, unknown> = record;
  const refuse = (field: string) => { throw new TypeError(`Invalid record ${field}`); };
  for (const field of ["app", "started", "selectable", "closeable", "promptable"]) if (value[field] !== undefined) refuse(field);
  const { id, state, kind, progress, colour } = value;
  if (typeof id !== "string" || id !== "" && (id.length > 128 || !/^[\w.+-]{1,32}(\/[\w.+-]{1,32}){0,7}$/.test(id))) refuse("id");
  for (const [field, max] of [["title", 192], ["msg", 2048], ["label", 16]] as const) {
    const text = value[field];
    if (text !== undefined && (typeof text !== "string" || !text || !text.isWellFormed() || /\p{Cc}/u.test(text) || new TextEncoder().encode(text).length > max)) refuse(field);
  }
  const within = (number: unknown, max: number) => number === undefined || typeof number === "number" && Number.isInteger(number) && number >= 0 && number <= max;
  if (!within(colour, 5)) refuse("colour");
  if (!within(progress, 100)) refuse("progress");
  if (state !== undefined && !["idle", "working", "done", "blocked", "error"].includes(state as string)) refuse("state");
  if (kind !== undefined && !["permission", "question", "auth"].includes(kind as string)) refuse("kind");
  return record;
}

function localSelection(): Selection {
  let selected: ShownRecord | undefined;
  return {
    get selected() { return selected; },
    select(target) { selected = target === undefined ? undefined : checked(typeof target === "string" ? { id: target } : { ...target }); },
    onSelect: () => () => {},
  };
}

let selection: Selection | undefined;
const resolve = () => selection ??= typeof window !== "undefined" && typeof window.ko?.select === "function" ? window.ko : localSelection();

export const ko: Selection & Pick<Ko, "contextMenu"> = {
  get contextMenu() { return typeof window === "undefined" ? undefined : window.ko?.contextMenu; },
  get selected() { return resolve().selected; },
  select: target => resolve().select(target),
  onSelect: listener => resolve().onSelect(listener),
};

/** The page handles Control-D itself. Without this call the key ends the app. */
export function keepControlD(): void { window.__koKeepsControlD = true; }

/** Runs when Control-D ends the app, before the server gets the stop. The stop waits for it at most 1 s. A second call replaces the first. */
export function beforeStop(callback: () => Promise<void>): void { window.__koBeforeStop = callback; }

const MAX_STREAMS = 4;
let active = 0;

export class TransportError extends Error {
  readonly cause: { type: "failed"; status: number | undefined } | { type: "reload" };

  constructor(message: string, cause: TransportError["cause"] = { type: "failed", status: undefined }) {
    super(message, { cause });
    this.cause = cause;
  }
}

function splitSignal(args: unknown[]) {
  const last = args.at(-1);
  return last instanceof AbortSignal ? args.pop() as AbortSignal : undefined;
}

export function rpcPath(module: string, name: string) {
  return `${appBase}/@rpc/${module.split("/").map(encodeURIComponent).join("/")}/${encodeURIComponent(name)}`;
}

function serverError(value: unknown, status?: number): RpcError | TransportError {
  if (typeof value !== "object" || value === null || !("message" in value) || typeof value.message !== "string") {
    return new TransportError("Invalid RPC failure", status === undefined ? undefined : { type: "failed", status });
  }
  return new RpcError(value.message, "data" in value ? value.data : undefined);
}

function callError(error: unknown) {
  return error instanceof RpcError || error instanceof TransportError ? error : new TransportError("RPC request failed");
}

function reloadError() {
  return new TransportError("App build changed", { type: "reload" });
}

const MAX_TARGET = 8192;
const MAX_BODY = 1024 * 1024;
const UPLOAD_CHUNK = 768 * 1024;
const MAX_UPLOADS = 1;
let activeUploads = 0;
const uploadQueue: (() => void)[] = [];
const progress = new WeakMap<Blob, (sent: number) => void>();
const bytePaths = new WeakMap<object, string>();

function argumentsFor(args: unknown[]) {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end--;
  const missing: number[] = [];
  const list = args.slice(0, end).map((value, index) => {
    if (value !== undefined) return value;
    missing.push(index);
    return null;
  });
  return { list, u: missing.join(",") };
}

function post(target: string, signal?: AbortSignal, payload?: { json: unknown; u: string } | { bytes: Uint8Array<ArrayBuffer> }) {
  const raw = payload && "bytes" in payload;
  const body = raw ? payload.bytes : payload ? JSON.stringify(payload.json) : undefined;
  if (typeof body === "string" && new TextEncoder().encode(body).length > MAX_BODY) {
    throw new TransportError("RPC body exceeds 1 MiB");
  }
  return fetch(payload && "u" in payload && payload.u ? `${target}?u=${payload.u}` : target, {
    method: "POST",
    headers: { "Content-Type": raw ? "application/octet-stream" : "application/json", "X-App-Build": __APP_BUILD__ },
    body, signal,
  });
}

function getTarget(target: string, args: unknown[]) {
  const { list, u } = argumentsFor(args);
  const address = `${target}?a=${encodeURIComponent(JSON.stringify(list))}&b=${encodeURIComponent(__APP_BUILD__)}${u ? `&u=${u}` : ""}`;
  if (address.length > MAX_TARGET) throw new TransportError("RPC target exceeds 8 KiB");
  return address;
}

async function checkResponse(response: Response, expected: number, reload = true): Promise<void> {
  if (response.status === expected) return;
  if (response.status === 500) throw serverError(await response.json().catch(() => undefined), response.status);
  if (reload && response.status === 409 && (await response.json().catch(() => undefined))?.reload === true) {
    reloadPage();
    throw reloadError();
  }
  throw new TransportError("RPC request failed", { type: "failed", status: response.status });
}

async function readResult(response: Response, reload?: boolean): Promise<unknown> {
  if (response.status === 204) return undefined;
  await checkResponse(response, 200, reload);
  if (response.headers.get("content-type") !== lateType) return response.json();
  const body: unknown = await response.json();
  if (!body || typeof body !== "object") throw new TransportError("Invalid RPC response");
  if ("error" in body) throw serverError(body.error, 500);
  if ("status" in body) throw new TransportError("RPC request failed", { type: "failed", status: Number(body.status) });
  return "value" in body ? body.value : undefined;
}

export function call(module: string, name: string, options?: { reload: false }): (...args: unknown[]) => Promise<unknown> {
  return async (...args) => {
    const signal = splitSignal(args);
    try {
      const { list, u } = argumentsFor(args);
      return await readResult(await post(rpcPath(module, name), signal, { json: list, u }), options?.reload);
    } catch (error) {
      throw callError(error);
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
    const root = `${appBase}/@rpc/@upload/${call}`;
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
      const { list, u } = argumentsFor(args);
      const opening = post(rpcPath(module, name), signal, { json: { call, args: list, uploads: positions }, u });
      opened = true;
      let response = await opening;
      await checkResponse(response, 200);
      while (true) {
        const step = await readResult(response) as { next: number } | { done: true };
        signal?.throwIfAborted();
        if ("done" in step) {
          const result = await post(`${root}/result`, signal);
          opened = false;
          return await readResult(result);
        }
        const part = blobs.get(step.next);
        if (!part) throw new TransportError("Invalid upload position");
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
      throw callError(error);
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
  const target = rpcPath(module, name);
  const fn = async (...args: unknown[]) => {
    const signal = splitSignal(args);
    try {
      const response = await fetch(getTarget(target, args), { signal });
      await checkResponse(response, 200);
      return await response.blob();
    } catch (error) {
      throw callError(error);
    }
  };
  bytePaths.set(fn, target);
  return fn;
}

export function url<A extends unknown[]>(fn: (...args: A) => Promise<Blob>, ...args: A extends [...infer P, (infer L)?]
  ? [Exclude<L, undefined>] extends [never] ? A : [Exclude<L, undefined>] extends [AbortSignal] ? P : A
  : A): string {
  const target = bytePaths.get(fn);
  if (!target) throw new TransportError("Expected a byte call");
  return getTarget(target, args);
}

export function stream(module: string, name: string): (...args: unknown[]) => AsyncIterable<unknown> {
  return (...args) => {
    const signal = splitSignal(args);
    return {
      [Symbol.asyncIterator]() {
        let source: EventSource | undefined;
        let done = false;
        let failure: RpcError | TransportError | undefined;
        const records: unknown[] = [];
        const readers: { resolve(result: IteratorResult<unknown>): void; reject(error: RpcError | TransportError): void }[] = [];
        function close(error?: RpcError | TransportError) {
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
                  const target = getTarget(rpcPath(module, name), args);
                  // Kido.app runs 6 fetches of a page: with `--ko-watch`, a data stream leaves no slot for a fourth.
                  const flags = globalThis as { __koDevStream?: true; __koDataStream?: true };
                  const shared = flags.__koDevStream && flags.__koDataStream;
                  if (active >= (shared ? MAX_STREAMS - 1 : MAX_STREAMS)) {
                    throw new TransportError(shared
                      ? "Too many RPC streams: with --ko-watch, a page that uses ko:app/data has 3, because the build and data streams take a slot each"
                      : "Too many RPC streams");
                  }
                  source = new EventSource(target);
                  active++;
                  signal?.addEventListener("abort", cancel, { once: true });
                  source.onmessage = ({ data }) => {
                    if (done) return;
                    let value: unknown;
                    try { value = JSON.parse(data); }
                    catch { close(new TransportError("Invalid RPC event")); return; }
                    const reader = readers.shift();
                    if (reader) reader.resolve({ done: false, value });
                    else records.push(value);
                  };
                  source.addEventListener("end", () => close());
                  source.addEventListener("fail", ({ data }: MessageEvent<string>) => {
                    try { close(serverError(JSON.parse(data))); }
                    catch { close(serverError(undefined)); }
                  });
                  source.addEventListener("reload", () => {
                    if (done) return;
                    close(reloadError());
                    reloadPage();
                  });
                  source.onerror = () => close(new TransportError("RPC stream closed"));
                } catch (error) {
                  close(callError(error));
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
