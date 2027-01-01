"use server";

import type { Program } from './koa-program.ts';
import { program } from "./koa-main.ts";
import { queueFeed } from "./koa-feed.ts";
import { encoded, person } from "../webview/app/server.ts";
import { readerOf } from "./person.ts";
import type { JobCursor, PageRecord, RowCursor, RowFeedRecord } from "./koa-records.ts";

async function* stream<Record>(view: string | null, request: Parameters<Program<never, never>['events']>[2], signal: AbortSignal): AsyncGenerator<Record> {
  if (signal.aborted) return;
  const queue = queueFeed(signal);
  try {
    queue.subscriber.reader = readerOf(person(signal));
    program(signal).events(queue.subscriber, view, request);
    for await (const record of queue) yield encoded<Record>(record);
  } finally { queue.close(); }
}

export async function* events(view: string | null, cursor: JobCursor | null, signal: AbortSignal): AsyncGenerator<PageRecord> {
  yield* stream<PageRecord>(view, { type: 'events', cursor }, signal);
}

export async function* feed(view: string | null, cursor: RowCursor | null, signal: AbortSignal): AsyncGenerator<RowFeedRecord> {
  yield* stream<RowFeedRecord>(view, { type: 'rows', cursor }, signal);
}
