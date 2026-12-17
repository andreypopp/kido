import type { IncomingMessage, ServerResponse } from "node:http";
import type { BackgroundJob } from "./koa-agent.ts";
import { send, follow, expire, closeFeeds, feedOpen, responseFeed, queryCursor, type Subscriber } from "./koa-feed.ts";
import { LOG_CHUNK, readLog } from "./koa-job-log.ts";
import type { FeedCursor, LogChunk, PageRecord } from "./koa-records.ts";
import { mintId } from "./text.ts";

type Cursor = { sent: number; busy: boolean; stateDue: boolean };

type Source = { id: string; log: string; logged(): number; tail(): Buffer; flushed(): Promise<void> };

export const liveSource = (job: BackgroundJob): Source => ({
  id: job.id, log: job.mode.log,
  logged: () => job.mode.logged,
  tail: () => job.tail,
  flushed: () => job.state.type === "ended" ? job.mode.logClosed : new Promise(done => { try { job.mode.output.write("", () => done()); } catch { done(); } }),
});

export function jobView(source: Source, empty: () => void = () => {}) {
  const epoch = mintId();
  const lifetime = new AbortController();
  const cursors = new WeakMap<Subscriber, Cursor>();
  const subscribers = new Set<Subscriber>();
  let currentState: PageRecord | undefined;
  const tailStart = (): number => source.logged() - source.tail().length;
  const flushed = source.flushed;
  const sendState = (response: Subscriber): void => { if (currentState) send(response, JSON.stringify(currentState), "live"); };
  const pump = async (response: Subscriber): Promise<void> => {
    const cursor = cursors.get(response);
    if (!cursor || cursor.busy) return;
    cursor.busy = true;
    const owned = (): boolean => cursors.get(response) === cursor && !lifetime.signal.aborted && subscribers.has(response) && feedOpen(response);
    try {
      while (owned() && cursor.sent < source.logged()) {
        const start = cursor.sent, base = tailStart();
        let end: number, data: string;
        if (start >= base) { end = source.logged(); data = source.tail().subarray(start - base).toString("base64"); }
        else {
          await flushed();
          const chunk = await readLog(source.log, start, Math.min(start + LOG_CHUNK, base), lifetime.signal);
          end = chunk.end; data = chunk.data;
        }
        if (!owned()) return;
        send(response, JSON.stringify({ type: "job-append", view: source.id, epoch, start, data }), "live");
        cursor.sent = end;
      }
    } catch { if (owned()) send(response, [], "end"); }
    finally {
      cursor.busy = false;
      if (owned() && cursor.stateDue) { cursor.stateDue = false; sendState(response); }
    }
  };
  const open = (response: Subscriber, view: string, document: boolean, cursor?: FeedCursor): void => {
    follow(subscribers, response, view, document, empty);
    if (cursor?.epoch === epoch && Number.isSafeInteger(cursor.after) && cursor.after >= 0 && cursor.after <= source.logged()) {
      cursors.set(response, { sent: cursor.after, busy: false, stateDue: true });
      void pump(response);
    } else {
      sendState(response);
      const end = source.logged();
      send(response, JSON.stringify({ type: "job-reset", view: source.id, epoch, start: tailStart(), end, data: source.tail().toString("base64") }), "reset");
      cursors.set(response, { sent: end, busy: false, stateDue: false });
    }
  };
  return {
    open,
    state(record: Extract<PageRecord, { type: "state" }>): void {
      currentState = record;
      for (const response of subscribers) {
        const cursor = cursors.get(response);
        if (cursor?.busy) cursor.stateDue = true; else sendState(response);
      }
    },
    subscribed: (): boolean => subscribers.size > 0,
    expire: (parent: string): void => expire(subscribers, parent),
    output(): void { for (const response of subscribers) void pump(response); },
    handle(request: IncomingMessage, response: ServerResponse, view: string): boolean {
      const url = new URL(request.url ?? "/", "http://koa");
      if (request.method !== "GET" || url.pathname !== "/events") return false;
      const subscriber = responseFeed(response);
      response.flushHeaders();
      open(subscriber, view, url.searchParams.has("koa"), queryCursor(url.searchParams, 0));
      return true;
    },
    async earlier(requestEpoch: string, before: number, signal: AbortSignal): Promise<LogChunk | undefined> {
      if (requestEpoch !== epoch || !Number.isSafeInteger(before) || before < 0 || before > source.logged()) return undefined;
      await flushed();
      return readLog(source.log, Math.max(0, before - LOG_CHUNK), before, AbortSignal.any([signal, lifetime.signal]));
    },
    close(): void {
      lifetime.abort();
      closeFeeds(subscribers);
    },
  };
}
