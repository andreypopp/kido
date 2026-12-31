import type { DataPort, SqlWatch } from "./data-access.ts";
import { decodeRow, type SqlRow } from "./data-values.ts";
import { isDataResult, isDataToken, type DataOperation, type DataResult } from "./data-wire.ts";

type Reset = Extract<DataResult, { type: "reset" }>;
type Update = Extract<DataResult, { type: "reset" | "patch" | "idle" }>;
export type Snapshot = { readonly reset: Reset; readonly rows: readonly SqlRow[] };

export class DataWatchError extends Error {
  readonly code: "reset" | "patch" | "gap";
  constructor(code: DataWatchError["code"]) {
    super(`Invalid data watch ${code}.`);
    this.name = "DataWatchError";
    this.code = code;
  }
}

export function applyWatch(update: Update, previous?: Snapshot): Snapshot {
  const code = update.type === "idle" ? "gap" : update.type;
  if (!isDataResult(update)) throw new DataWatchError(code);
  const old = previous?.reset;
  if (old && update.watch !== old.watch) throw new DataWatchError(code);
  if (update.type === "idle") {
    if (!previous || update.version !== old?.version) throw new DataWatchError("gap");
    return previous;
  }

  let reset: Reset;
  if (update.type === "reset") {
    if (old && BigInt(update.version) < BigInt(old.version)) throw new DataWatchError("reset");
    reset = update;
  } else {
    if (!old || update.from !== old.version) throw new DataWatchError("gap");
    const removed = new Set(update.remove);
    const remaining = old.items.filter(item => !removed.delete(item.key));
    const keys = new Set(remaining.map(item => item.key));
    if (removed.size || update.put.some(item => keys.has(item.key))) throw new DataWatchError("patch");

    const puts = update.put;
    const successors = new Map(puts.map(item => [item.after, item]));
    const items: Reset["items"] = [];
    let at = 0;
    function appendAfter(key: string | undefined) {
      for (let put = successors.get(key); put; put = successors.get(put.key)) {
        if (put !== puts[at++]) throw new DataWatchError("patch");
        items.push({ key: put.key, row: put.row });
      }
    }
    appendAfter(undefined);
    for (const item of remaining) {
      items.push(item);
      appendAfter(item.key);
    }
    if (at !== puts.length) throw new DataWatchError("patch");
    reset = { ...old, version: update.to, items };
    if (!isDataResult(reset)) throw new DataWatchError("patch");
  }
  const retained = update.type === "patch" && previous
    ? new Map(previous.reset.items.map((item, i) => [item, previous.rows[i]!])) : undefined;
  return { reset, rows: Object.freeze(reset.items.map(item => retained?.get(item) ?? decodeRow(reset.columns, item.row))) };
}

export function sameRows(a: Snapshot, b: Snapshot): boolean {
  const columns = a.reset.columns;
  return a.rows.length === 0 && b.rows.length === 0
    || columns.length === b.reset.columns.length && columns.every((key, i) => key === b.reset.columns[i])
    && a.rows.length === b.rows.length && a.rows.every((row, i) => columns.every((key, at) => {
      if (Object.is(row[key], b.rows[i]![key])) return true;
      // A list or an object is equal by its text.
      const left = a.reset.items[i]!.row[at]!, right = b.reset.items[i]!.row[at]!;
      return left.type === "json" && right.type === "json" && left.value === right.value;
    }));
}

export function dataWatch<R>(port: DataPort, start: Extract<DataOperation, { type: "watch" }>,
  signal: AbortSignal): SqlWatch<R> {
  const cancellation = new AbortController();
  const demandSignal = AbortSignal.any([signal, cancellation.signal]);
  const done = { done: true, value: undefined } as const;
  let operation: typeof start | undefined = start;
  let opening: Promise<DataResult> | undefined;
  let token: string | undefined;
  let closing: Promise<void> | undefined;
  let pulling = false;
  let current: Snapshot | undefined;

  function close(): Promise<void> {
    if (closing) return closing;
    closing = Promise.resolve().then(async () => {
      await opening?.catch(() => undefined);
      current = undefined;
      if (token !== undefined) {
        try {
          const reply = await port.request({ type: "unwatch", watch: token }, new AbortController().signal);
          if (reply.type !== "unwatched" || reply.watch !== token) throw new Error();
        } catch {
          // A watch ends with its connection.
          if (!port.signal.aborted) throw new Error("Data watch cleanup failed.");
        }
      }
    });
    operation = undefined;
    signal.removeEventListener("abort", onAbort);
    cancellation.abort();
    return closing;
  }

  function onAbort() { void close().catch(() => undefined); }

  const iterator: AsyncIterator<readonly R[]> = {
    async next() {
      if (closing) return done;
      signal.throwIfAborted();
      if (pulling) throw new Error("A data watch already has pending demand.");
      pulling = true;
      try {
        if (operation) {
          const op = operation;
          operation = undefined;
          signal.addEventListener("abort", onAbort, { once: true });
          opening = Promise.resolve().then(async () => {
            demandSignal.throwIfAborted();
            const reply = await port.request(op, demandSignal);
            if (reply.type === "reset" && isDataToken(reply.watch)) token = reply.watch;
            return reply;
          });
        }
        let resetRequested = false;
        for (;;) {
          const reply = current && token !== undefined
            ? await port.request(resetRequested ? { type: "next", watch: token }
              : { type: "next", watch: token, after: current.reset.version }, demandSignal)
            : await opening!;
          opening = undefined;
          signal.throwIfAborted();
          if (closing) return done;
          if (reply.type !== "reset" && (resetRequested || !current || (reply.type !== "idle" && reply.type !== "patch"))) {
            throw new DataWatchError("reset");
          }
          const previous = current;
          try {
            current = applyWatch(reply, previous);
          } catch (error) {
            if (resetRequested || !previous || !(error instanceof DataWatchError) || error.code === "reset"
              || reply.watch !== token) throw error;
            resetRequested = true;
            continue;
          }
          resetRequested = false;
          if (!previous || (previous !== current && !sameRows(previous, current))) {
            return { done: false, value: current.rows as readonly R[] };
          }
        }
      } catch (error) {
        if (closing && !signal.aborted) return done;
        await close().catch(() => undefined);
        throw error;
      } finally {
        pulling = false;
      }
    },
    async return() {
      await close();
      return done;
    },
  };
  return { close, [Symbol.asyncIterator]: () => iterator };
}
