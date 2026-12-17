"use server";

import { program } from "./koa-program.ts";
import { queueFeed } from "./koa-feed.ts";
import { encoded } from "../webview/app/server.ts";
import type { FeedCursor, PageRecord } from "./koa-records.ts";

export async function* events(view: string | null, instance: string | null, cursor: FeedCursor | null, signal: AbortSignal): AsyncGenerator<PageRecord> {
  if (!(signal instanceof AbortSignal)) throw new Error('RPC events require a signal after the three arguments');
  if (signal.aborted) return;
  const queue = queueFeed(signal);
  try {
    program().events(queue.subscriber, view, instance, cursor);
    for await (const record of queue) yield encoded<PageRecord>(record);
  } finally { queue.close(); }
}
