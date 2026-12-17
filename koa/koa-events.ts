"use server";

import { eventResolver } from "./koa-events-resolver.ts";
import { queueFeed } from "./koa-feed.ts";
import { encoded } from "../webview/app/server.ts";
import type { FeedCursor, PageRecord } from "./koa-records.ts";

export async function* events(view: string | null, instance: string | null, cursor: FeedCursor | null, signal: AbortSignal): AsyncGenerator<PageRecord> {
  if (!(signal instanceof AbortSignal)) throw new Error('RPC events require a signal after the three arguments');
  if (signal.aborted) return;
  const queue = queueFeed(signal);
  try {
    eventResolver().events(queue.subscriber, view, instance, cursor);
    while (!signal.aborted) {
      const record = queue.take();
      if (record !== undefined) yield encoded<PageRecord>(record);
      else if (queue.subscriber.closed) break;
      else await queue.wait();
    }
  } finally { queue.close(); }
}

export async function promptHistory(view: string | null, sessionId: string | null): Promise<{ entries: string[] }> {
  return eventResolver().history(view, sessionId);
}
