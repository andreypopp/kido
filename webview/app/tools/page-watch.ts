import type { SqlWatch } from "./data-access.ts";
import { sameRows, type Snapshot } from "./data-watch.ts";
import type { DataOperation } from "./data-wire.ts";
import { forget, replied, request, unwatch, type LiveWatch } from "./page-link.ts";
import { pageError } from "./page-wire.ts";

/** The iterator of a page: as `dataWatch`, but the server pushes the rows. */
export function pageWatch<R>(start: Extract<DataOperation, { type: "watch" }>, signal: AbortSignal): SqlWatch<R> {
  const cancellation = new AbortController();
  const demandSignal = AbortSignal.any([signal, cancellation.signal]);
  const done = { done: true, value: undefined } as const;
  let opening: Promise<LiveWatch> | undefined;
  let live: LiveWatch | undefined;
  let closing: Promise<void> | undefined;
  let pulling = false;
  let given: Snapshot | undefined;

  function close(): Promise<void> {
    if (closing) return closing;
    closing = Promise.resolve().then(async () => {
      await opening?.catch(() => undefined);
      given = undefined;
      if (live && forget(live)) {
        try { await unwatch(live.token); }
        catch (error) {
          // `refused` or `unavailable`: the server does not have it, or its lease ends it. An unwatch without
          // a result leaves the handle in the list of the next `open`, and the page closes it then.
          const { kind } = error as { kind?: string };
          if (kind !== "refused" && kind !== "unavailable" && kind !== "unknown_outcome") throw new Error("Data watch cleanup failed.");
        }
      }
    });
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
        if (!opening) {
          signal.addEventListener("abort", onAbort, { once: true });
          opening = Promise.resolve().then(async () => {
            demandSignal.throwIfAborted();
            const reply = await request({ lane: "data", op: start }, demandSignal);
            const watch = replied.get(reply);
            if (!watch) throw pageError("unavailable");
            return live = watch;
          });
        }
        const watch = await opening;
        for (;;) {
          signal.throwIfAborted();
          if (closing) return done;
          if (watch.error) throw watch.error;
          const current = watch.snapshot!;
          if (current !== given) {
            const same = given && sameRows(given, current);
            given = current;
            if (!same) return { done: false, value: current.rows as readonly R[] };
          }
          await new Promise<void>(resolve => {
            const wake = () => {
              watch.wake = undefined;
              demandSignal.removeEventListener("abort", wake);
              resolve();
            };
            watch.wake = wake;
            demandSignal.addEventListener("abort", wake, { once: true });
          });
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
