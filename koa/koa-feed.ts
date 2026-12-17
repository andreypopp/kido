import { frame } from "../webview/app/server.ts";
import type { PageRecord } from "./koa-records.ts";

const MAX_OUTPUT_BYTES = 1 << 20;
const FRAME_BYTES = Buffer.byteLength(frame(""));

type Queued = { json: string; bytes: number; reset: boolean };
export type Subscriber = { records: (Queued | undefined)[]; bytes: number; resetBytes: number; closed: boolean; wake?: () => void };

type FeedCounters = { bytes: number; highWater: number; caps: number };
const owners = new Map<Subscriber, { set: Set<Subscriber>; view: string; document: boolean; empty: () => void }>();

export function follow(set: Set<Subscriber>, subscriber: Subscriber, view: string, document: boolean, empty: () => void = () => {}): void {
  set.add(subscriber);
  owners.set(subscriber, { set, view, document, empty });
}

function forget(subscriber: Subscriber): void {
  const owner = owners.get(subscriber);
  owners.delete(subscriber);
  if (owner?.set.delete(subscriber) && owner.set.size === 0) owner.empty();
}

export function queueFeed(signal: AbortSignal) {
  const subscriber: Subscriber = { records: [], bytes: 0, resetBytes: 0, closed: false };
  let records: Subscriber['records'] = [], head = 0;
  const wake = () => subscriber.wake?.();
  signal.addEventListener("abort", wake, { once: true });
  function take(): string | undefined {
    if (head === records.length) { records = subscriber.records; subscriber.records = []; head = 0; }
    const record = records[head];
    if (!record) return undefined;
    records[head++] = undefined;
    subscriber.bytes -= record.bytes;
    if (record.reset) subscriber.resetBytes -= record.bytes;
    return record.json;
  }
  return {
    subscriber, take,
    async *[Symbol.asyncIterator]() {
      while (!signal.aborted) {
        const record = take();
        if (record !== undefined) yield record;
        else if (subscriber.closed) break;
        else {
          await new Promise<void>(resolve => { subscriber.wake = resolve; });
          subscriber.wake = undefined;
        }
      }
    },
    close(): void {
      signal.removeEventListener("abort", wake);
      subscriber.closed = true;
      forget(subscriber);
    },
  };
}

export function reloadPages(): void {
  for (const [subscriber, owner] of owners) if (owner.document) send(subscriber, JSON.stringify({ type: "reload" } satisfies PageRecord), "end");
}

export function expire(set: Set<Subscriber>, parent: string): void {
  for (const subscriber of [...set]) {
    const owner = owners.get(subscriber);
    if (owner) send(subscriber, JSON.stringify({ type: "view_gone", view: owner.view, parent } satisfies PageRecord), "end");
  }
}

export function closeFeeds(set: Set<Subscriber>): void {
  for (const subscriber of [...set]) send(subscriber, [], "end");
}

export function broadcastRecord(set: Set<Subscriber>, json: string, counters?: FeedCounters): void {
  const record = { json, bytes: Buffer.byteLength(json) + FRAME_BYTES, reset: false };
  const records = [record];
  for (const subscriber of set) if (!subscriber.closed) enqueue(subscriber, records, record.bytes, 'live', counters);
}

export function send(subscriber: Subscriber, json: string | string[], mode: "live" | "reset" | "end", counters?: FeedCounters): void {
  if (subscriber.closed) return;
  let bytes = 0;
  const records = (typeof json === "string" ? [json] : json).map(json => {
    const size = Buffer.byteLength(json) + FRAME_BYTES;
    bytes += size;
    return { json, bytes: size, reset: mode === "reset" };
  });
  enqueue(subscriber, records, bytes, mode, counters);
}

function enqueue(subscriber: Subscriber, records: Queued[], bytes: number, mode: "live" | "reset" | "end", counters?: FeedCounters): void {
  for (const record of records) subscriber.records.push(record);
  subscriber.bytes += bytes;
  if (mode === "reset") subscriber.resetBytes += bytes;
  const buffered = subscriber.bytes;
  if (counters && bytes) { counters.bytes += bytes; counters.highWater = Math.max(counters.highWater, buffered); }
  const capped = buffered > subscriber.resetBytes + MAX_OUTPUT_BYTES;
  if (mode === "end" || capped) {
    if (counters && capped) counters.caps++;
    subscriber.closed = true;
    forget(subscriber);
  }
  subscriber.wake?.();
}
