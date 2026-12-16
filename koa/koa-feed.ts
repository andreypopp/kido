import type { ServerResponse } from "node:http";
import type { PageRecord } from "./koa-records.ts";

const MAX_OUTPUT_BYTES = 1 << 20;
const resetBytes = new WeakMap<ServerResponse, number>();

const owners = new Map<ServerResponse, { set: Set<ServerResponse>; view: string; document: boolean; empty: () => void }>();

type FeedCounters = { bytes: number; highWater: number; caps: number };

export const frame = (record: object): string => "data: " + JSON.stringify(record) + "\n\n";

export function follow(set: Set<ServerResponse>, response: ServerResponse, view: string, document: boolean, empty: () => void = () => {}): void {
  set.add(response);
  owners.set(response, { set, view, document, empty });
}

export const forget = (response: ServerResponse): void => {
  const owner = owners.get(response);
  owners.delete(response);
  if (owner?.set.delete(response) && owner.set.size === 0) owner.empty();
};

export function reloadPages(): void {
  for (const [response, owner] of owners) if (owner.document) send(response, frame({ type: "reload" } satisfies PageRecord), "end");
}

export function expire(set: Set<ServerResponse>, parent: string): void {
  for (const response of [...set]) {
    const owner = owners.get(response);
    if (owner) send(response, frame({ type: "view_gone", view: owner.view, parent } satisfies PageRecord), "end");
  }
}

export function closeFeeds(set: Set<ServerResponse>): void {
  for (const response of [...set]) {
    if (!response.destroyed && !response.writableEnded) response.end();
    forget(response);
  }
}

export function send(response: ServerResponse, text: string, mode: "live" | "reset" | "end", counters?: FeedCounters): void {
  if (response.destroyed || response.writableEnded) return;
  if (text) {
    response.write(text);
    if (counters) { counters.bytes += Buffer.byteLength(text); counters.highWater = Math.max(counters.highWater, response.writableLength); }
  }
  if (mode === "reset") {
    if (!resetBytes.has(response)) response.once("drain", () => resetBytes.delete(response));
    resetBytes.set(response, (resetBytes.get(response) ?? 0) + Buffer.byteLength(text));
  }
  const capped = response.writableLength > (resetBytes.get(response) ?? 0) + MAX_OUTPUT_BYTES;
  if (mode === "end" || capped) {
    if (counters && capped) counters.caps++;
    response.end();
    forget(response);
  }
}
