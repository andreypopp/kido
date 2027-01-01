import { appBase } from "../frame.ts";
import { applyWatch, type Snapshot } from "./data-watch.ts";
import { isDataResult, type DataResult } from "./data-wire.ts";
import { isInvokeOutcome } from "./invoke-wire.ts";
import { pageToolsPath } from "./page-entry.ts";
import { authoritative, control, isPageErrorKind, isPageMessage, pageBodyLimit, pageError, pagePendingBytes,
  type PageOperation, type PageOutcome, type PageRecord } from "./page-wire.ts";
import { isTxOutcome } from "./transaction-wire.ts";

declare const __APP_BUILD__: string;
declare const __APP_TOOLS_OWNER__: string;

/** A watch which the server pushes: only the newest rows are kept. */
export type LiveWatch = { token: string; snapshot?: Snapshot; error?: Error; wake?: () => void };

type Lane = "ordinary" | "control";
type Op = {
  id: number; operation: PageOperation; bytes: number; lane: Lane;
  /** `answered`: its request has a reply. */
  state: "queued" | "posted" | "answered" | "settled";
  aborted?: boolean; detach?: () => void;
  resolve(reply: PageOutcome): void; reject(error: unknown): void;
};
type Item = { text: string; bytes: number; op?: Op };

const lanes: Record<Lane, { queue: Item[]; busy: boolean }> = { ordinary: { queue: [], busy: false }, control: { queue: [], busy: false } };
const pending = new Map<number, Op>();
const watches = new Map<string, LiveWatch>();
/** The handles from `begun` until their commit or rollback ends here. */
const transactions = new Set<string>();
export const replied = new WeakMap<PageOutcome, LiveWatch>();
const encoder = new TextEncoder();
const lost = 90_000;
let nextId = 0;
let unsettled = 0;
let source: EventSource | undefined;
let open = false;
let retired = false;
let delay = 0;
let steady: ReturnType<typeof setTimeout> | undefined;
/** 90 s passed without a stream: a control operation fails at once. */
let expired = false;
let lease: ReturnType<typeof setTimeout> | undefined;

function settle(op: Op) {
  if (op.state === "settled") return false;
  op.state = "settled";
  op.detach?.();
  pending.delete(op.id);
  const { op: sent } = op.operation;
  if (sent.type === "commit" || sent.type === "rollback") transactions.delete(sent.tx);
  if (op.lane === "ordinary") unsettled -= op.bytes;
  return true;
}

function fail(op: Op, error: unknown) {
  if (settle(op)) op.reject(error);
}

/** For a sent one, the server can have done it. */
const lostError = (op: Op) => pageError(authoritative(op.operation) ? "unknown_outcome" : "unavailable");

function endWatch(watch: LiveWatch, error: Error) {
  watch.error = error;
  watches.delete(watch.token);
  watch.wake?.();
}

function drop(operation: PageOperation) {
  void request(operation).catch(() => undefined);
}
export const unwatch = (watch: string) => request({ lane: "data", op: { type: "unwatch", watch } });
const dropWatch = (watch: string) => drop({ lane: "data", op: { type: "unwatch", watch } });
const dropTransaction = (tx: string) => drop({ lane: "transaction", op: { type: "rollback", tx } });

function cancel(id: number) {
  const text = JSON.stringify({ id, cancel: true });
  lanes.control.queue.push({ text, bytes: text.length });
  schedule("control");
}

export function request(operation: PageOperation, caller?: AbortSignal): Promise<PageOutcome> {
  return new Promise((resolve, reject) => {
    caller?.throwIfAborted();
    if (typeof __APP_TOOLS_OWNER__ !== "string" || globalThis.location?.protocol !== "ko:" || retired) throw pageError("unavailable");
    const id = ++nextId;
    const text = JSON.stringify({ id, ...operation });
    const bytes = encoder.encode(text).byteLength;
    if (bytes + 2 > pageBodyLimit) throw pageError("invalid");
    const lane: Lane = control(operation) ? "control" : "ordinary";
    if (lane === "control" && expired) throw pageError("unavailable");
    if (lane === "ordinary" && unsettled + bytes > pagePendingBytes) {
      throw pageError("busy", "The page has 64 MiB of requests without a result. Wait for one to end.");
    }
    if (lane === "ordinary") unsettled += bytes;
    const op: Op = { id, operation, bytes, lane, state: "queued", resolve, reject };
    pending.set(id, op);
    lanes[lane].queue.push({ text, bytes, op });
    if (caller) {
      const abort = () => {
        if (op.state === "queued") {
          const { queue } = lanes[lane];
          queue.splice(queue.findIndex(item => item.op === op), 1);
          fail(op, pageError("cancelled"));
          return;
        }
        op.aborted = true;
        // It goes only after the request of its target, so the server knows the target.
        if (op.state === "answered") cancel(id);
        if (!authoritative(operation)) reject(pageError("cancelled"));
      };
      caller.addEventListener("abort", abort, { once: true });
      op.detach = () => caller.removeEventListener("abort", abort);
    }
    connect();
    schedule(lane);
  });
}

/** After the calls of this turn, so that one request takes them all. */
function schedule(lane: Lane) {
  void Promise.resolve().then(() => flush(lane));
}

async function flush(name: Lane) {
  const lane = lanes[name];
  if (lane.busy || !open || !lane.queue.length) return;
  let count = 0;
  for (let bytes = 1; count < lane.queue.length && bytes + lane.queue[count]!.bytes + 1 <= pageBodyLimit; count++) {
    bytes += lane.queue[count]!.bytes + 1;
  }
  const items = lane.queue.splice(0, count);
  const ops = items.flatMap(item => item.op ? [item.op] : []);
  for (const op of ops) op.state = "posted";
  lane.busy = true;
  const posted = source;
  try {
    const response = await fetch(`${appBase}${pageToolsPath}`, {
      method: "POST", body: `[${items.map(item => item.text).join(",")}]`,
      headers: { "content-type": "application/json", "x-app-build": __APP_BUILD__, "x-app-tools-owner": __APP_TOOLS_OWNER__ },
      redirect: "error", credentials: "omit", mode: "same-origin", cache: "no-store",
    });
    if (response.status === 409) for (const op of ops) fail(op, pageError("unavailable"));
    else if (response.status === 503) {
      // The server has no stream for the document, so nothing started: all go again.
      const again = items.filter(item => item.op && item.op.state === "posted");
      for (const { op } of again) {
        op!.state = "queued";
        if (op!.aborted) fail(op!, pageError("cancelled"));
      }
      lane.queue.unshift(...again.filter(item => item.op!.state === "queued"));
      if (source === posted) lose();
    } else {
      if (response.headers.get("content-type") !== "application/json") throw new Error();
      const reply: unknown = await response.json();
      if (reply !== null) {
        const kind = reply && typeof reply === "object" && "error" in reply ? reply.error : undefined;
        if (!isPageErrorKind(kind)) throw new Error();
        // Nothing of the request started.
        for (const op of ops) fail(op, pageError(kind));
      }
    }
  } catch {
    // The stream goes too: the list of the next `open` shows what the server still holds.
    if (source === posted) lose();
    for (const op of ops) fail(op, lostError(op));
  } finally {
    lane.busy = false;
    for (const op of ops) {
      if (op.state !== "posted") continue;
      op.state = "answered";
      if (op.aborted) cancel(op.id);
    }
    void flush(name);
  }
}

function connect() {
  if (source || retired) return;
  const current = source = new EventSource(`${appBase}${pageToolsPath}?o=${__APP_TOOLS_OWNER__}&b=${encodeURIComponent(__APP_BUILD__)}`);
  const on = (type: string, listener: (data: string) => void) => current.addEventListener(type, event => {
    // The connection itself also fires `open`, without data.
    if (current === source && typeof (event as MessageEvent).data === "string") listener((event as MessageEvent<string>).data);
  });
  on("open", data => {
    const held = JSON.parse(data) as { watches: string[]; transactions: string[] };
    // A stream which dies at once must not give a loop without a wait.
    steady = setTimeout(() => { delay = 0; }, 5000);
    clearTimeout(lease);
    lease = undefined;
    expired = false;
    open = true;
    const unknown = new Set(held.watches);
    for (const watch of watches.values()) if (!unknown.delete(watch.token)) endWatch(watch, pageError("unavailable"));
    for (const token of unknown) dropWatch(token);
    for (const tx of held.transactions) if (!transactions.has(tx)) dropTransaction(tx);
    void flush("ordinary");
    void flush("control");
  });
  on("message", data => receive(JSON.parse(data) as PageRecord));
  on("retired", () => {
    retired = true;
    current.close();
    open = false;
    clearTimeout(lease);
    for (const op of pending.values()) fail(op, op.state === "queued" ? pageError("unavailable") : lostError(op));
    clearTimeout(steady);
    for (const { queue } of Object.values(lanes)) queue.length = 0;
    for (const watch of watches.values()) endWatch(watch, pageError("unavailable"));
  });
  current.onerror = () => { if (current === source) lose(); };
}

function lose() {
  if (!source) return;
  source.close();
  source = undefined;
  clearTimeout(steady);
  const attempt = !open;
  open = false;
  for (const op of pending.values()) {
    if (op.state !== "queued") fail(op, lostError(op));
    else if (attempt && op.lane === "ordinary") fail(op, pageError("unavailable"));
  }
  for (const lane of Object.values(lanes)) lane.queue = lane.queue.filter(item => item.op && item.op.state !== "settled");
  lease ??= setTimeout(() => {
    expired = true;
    for (const watch of watches.values()) endWatch(watch, pageError("unavailable"));
    for (const op of pending.values()) if (op.lane === "control") fail(op, pageError("unavailable"));
    lanes.control.queue.length = 0;
  }, lost);
  setTimeout(connect, delay);
  delay = Math.min(5000, delay * 2 || 250);
}

function receive(record: PageRecord) {
  if ("watch" in record) {
    const watch = watches.get(record.watch);
    if (!watch) return;
    if ("error" in record) return endWatch(watch, recordError(record));
    try { watch.snapshot = applyWatch(record.update as Parameters<typeof applyWatch>[0], watch.snapshot); }
    catch (error) {
      endWatch(watch, error as Error);
      dropWatch(record.watch);
    }
    return watch.wake?.();
  }
  const op = pending.get(record.id);
  if ("error" in record) {
    if (op) fail(op, recordError(record));
    return;
  }
  const { reply } = record;
  if (!op) {
    // Its caller is gone, so nothing else can end the handle.
    if (reply.type === "reset") dropWatch(reply.watch);
    else if (reply.type === "begun") dropTransaction(reply.tx);
    return;
  }
  const { lane, op: sent } = op.operation;
  if (!(lane === "data" && isDataResult(reply) || lane === "invoke" && isInvokeOutcome(reply)
    || lane === "transaction" && isTxOutcome(reply))) return fail(op, lostError(op));
  if (sent.type === "watch" && reply.type === "reset") {
    const watch: LiveWatch = { token: reply.watch };
    try {
      watch.snapshot = applyWatch(reply as Extract<DataResult, { type: "reset" }>);
      watches.set(watch.token, watch);
    } catch (error) {
      watch.error = error as Error;
      dropWatch(reply.watch);
    }
    replied.set(reply, watch);
  }
  if (reply.type === "begun") transactions.add(reply.tx);
  if (settle(op)) op.resolve(reply);
}

function recordError({ error, message }: { error: unknown; message?: unknown }) {
  return isPageErrorKind(error) ? pageError(error, isPageMessage(message) ? message : undefined) : pageError("unavailable");
}

/** A watch which the page closes: later records of it have no reader. */
export function forget(watch: LiveWatch) {
  return watches.delete(watch.token);
}
