import type { ServerResponse } from "node:http";
import { frame } from "../webview/app/server.ts";
import type { FeedCursor, PageRecord } from "./koa-records.ts";

const MAX_OUTPUT_BYTES = 1 << 20;
const FRAME_BYTES = Buffer.byteLength(frame(""));
const resetBytes = new WeakMap<ServerResponse, number>();

type Queued = { json: string; bytes: number; reset: boolean };
type Queue = { type: "queue"; records: (Queued | undefined)[]; bytes: number; resetBytes: number; closed: boolean; wake?: () => void };
export type Subscriber = { type: "response"; response: ServerResponse } | Queue;

type FeedCounters = { bytes: number; highWater: number; caps: number };
const owners = new Map<Subscriber, { set: Set<Subscriber>; view: string; document: boolean; empty: () => void }>();

export function queryCursor(query: URLSearchParams, defaultAfter: number): FeedCursor | undefined {
  const epoch = query.get("epoch");
  return epoch === null ? undefined : { epoch, after: Number(query.get("after") ?? defaultAfter) };
}

export function follow(set: Set<Subscriber>, subscriber: Subscriber, view: string, document: boolean, empty: () => void = () => {}): void {
  set.add(subscriber);
  owners.set(subscriber, { set, view, document, empty });
}

function forget(subscriber: Subscriber): void {
  const owner = owners.get(subscriber);
  owners.delete(subscriber);
  if (owner?.set.delete(subscriber) && owner.set.size === 0) owner.empty();
}

export function responseFeed(response: ServerResponse): Extract<Subscriber, { type: 'response' }> {
  const subscriber = { type: "response", response } as const;
  response.once("close", () => forget(subscriber));
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  return subscriber;
}

export function queueFeed(signal: AbortSignal) {
  const subscriber: Queue = { type: "queue", records: [], bytes: 0, resetBytes: 0, closed: false };
  let records: Queue['records'] = [], head = 0;
  const wake = () => subscriber.wake?.();
  signal.addEventListener("abort", wake, { once: true });
  return {
    subscriber,
    take(): string | undefined {
      if (head === records.length) { records = subscriber.records; subscriber.records = []; head = 0; }
      const record = records[head];
      if (!record) return undefined;
      records[head++] = undefined;
      subscriber.bytes -= record.bytes;
      if (record.reset) subscriber.resetBytes -= record.bytes;
      return record.json;
    },
    async wait(): Promise<void> {
      await new Promise<void>(resolve => { subscriber.wake = resolve; });
      subscriber.wake = undefined;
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

export function feedOpen(subscriber: Subscriber): boolean {
  return subscriber.type === "queue" ? !subscriber.closed : !subscriber.response.destroyed && !subscriber.response.writableEnded;
}

export function closeFeeds(set: Set<Subscriber>): void {
  for (const subscriber of [...set]) send(subscriber, [], "end");
}

export function broadcastRecord(set: Set<Subscriber>, json: string, counters?: FeedCounters): void {
  let text: string | undefined;
  for (const subscriber of set) {
    if (subscriber.type === "response") text ??= frame(json);
    send(subscriber, json, "live", counters, text);
  }
}

export function send(subscriber: Subscriber, json: string | string[], mode: "live" | "reset" | "end", counters?: FeedCounters, framed?: string): void {
  if (!feedOpen(subscriber)) return;
  let bytes = 0, buffered: number, allowance: number;
  if (subscriber.type === "response") {
    const { response } = subscriber;
    const text = framed ?? (typeof json === "string" ? frame(json) : json.map(frame).join(""));
    if (text) {
      response.write(text);
      if (counters || mode === "reset") bytes = Buffer.byteLength(text);
    }
    allowance = resetBytes.get(response) ?? 0;
    if (mode === "reset") {
      if (!resetBytes.has(response)) response.once("drain", () => resetBytes.delete(response));
      allowance += bytes;
      resetBytes.set(response, allowance);
    }
    buffered = response.writableLength;
  } else {
    for (const record of typeof json === "string" ? [json] : json) {
      const size = Buffer.byteLength(record) + FRAME_BYTES;
      subscriber.records.push({ json: record, bytes: size, reset: mode === "reset" });
      bytes += size;
    }
    subscriber.bytes += bytes;
    if (mode === "reset") subscriber.resetBytes += bytes;
    buffered = subscriber.bytes;
    allowance = subscriber.resetBytes;
  }
  if (counters && bytes) { counters.bytes += bytes; counters.highWater = Math.max(counters.highWater, buffered); }
  const capped = buffered > allowance + MAX_OUTPUT_BYTES;
  if (mode === "end" || capped) {
    if (counters && capped) counters.caps++;
    if (subscriber.type === "response") subscriber.response.end();
    else subscriber.closed = true;
    forget(subscriber);
  }
  if (subscriber.type === "queue") subscriber.wake?.();
}
