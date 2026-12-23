import { send, follow, expire, closeFeeds, type Subscriber } from "./koa-feed.ts";
import { LOG_CHUNK, readLog } from "./koa-job-log.ts";
import type { JobCursor, LogChunk, PageRecord } from "./koa-records.ts";
import { mintId } from "./text.ts";

type Cursor = { sent: number; busy: boolean; stateDue: boolean };

type Job = { readonly id: string; readonly log: string; readonly logged: number; readonly tail: Buffer };

export function jobView(job: Job, empty: () => void = () => {}) {
  const epoch = mintId();
  const lifetime = new AbortController();
  const cursors = new WeakMap<Subscriber, Cursor>();
  const subscribers = new Set<Subscriber>();
  let currentState: PageRecord | undefined;
  const tailStart = (): number => job.logged - job.tail.length;
  const sendState = (response: Subscriber): void => { if (currentState) send(response, JSON.stringify(currentState), "live"); };
  const pump = async (response: Subscriber): Promise<void> => {
    const cursor = cursors.get(response);
    if (!cursor || cursor.busy) return;
    cursor.busy = true;
    const owned = (): boolean => cursors.get(response) === cursor && !lifetime.signal.aborted && subscribers.has(response) && !response.closed;
    try {
      while (owned() && cursor.sent < job.logged) {
        const start = cursor.sent, base = tailStart();
        let end: number, data: string;
        if (start >= base) { end = job.logged; data = job.tail.subarray(start - base).toString("base64"); }
        else {
          const chunk = await readLog(job.log, start, Math.min(start + LOG_CHUNK, base), lifetime.signal);
          end = chunk.end; data = chunk.data;
        }
        if (!owned()) return;
        send(response, JSON.stringify({ type: "job-append", view: job.id, epoch, start, data }), "live");
        cursor.sent = end;
      }
    } catch { if (owned()) send(response, [], "end"); }
    finally {
      cursor.busy = false;
      if (owned() && cursor.stateDue) { cursor.stateDue = false; sendState(response); }
    }
  };
  const open = (response: Subscriber, view: string, cursor?: JobCursor): void => {
    follow(subscribers, response, view, empty);
    if (cursor?.epoch === epoch && Number.isSafeInteger(cursor.after) && cursor.after >= 0 && cursor.after <= job.logged) {
      cursors.set(response, { sent: cursor.after, busy: false, stateDue: true });
      void pump(response);
    } else {
      sendState(response);
      const end = job.logged;
      send(response, JSON.stringify({ type: "job-reset", view: job.id, epoch, start: tailStart(), end, data: job.tail.toString("base64") }), "reset");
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
    async earlier(requestEpoch: string, before: number, signal: AbortSignal): Promise<LogChunk | undefined> {
      if (requestEpoch !== epoch || !Number.isSafeInteger(before) || before < 0 || before > job.logged) return undefined;
      return readLog(job.log, Math.max(0, before - LOG_CHUNK), before, AbortSignal.any([signal, lifetime.signal]));
    },
    close(): void {
      lifetime.abort();
      closeFeeds(subscribers);
    },
  };
}
