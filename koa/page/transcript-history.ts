import type { PageRecord, Patch, WireItem } from '../koa-records.ts';
import { scoped } from './http.ts';

type Snapshot = Extract<PageRecord, { type: 'reset' }>;
type Buffered = Patch | Extract<PageRecord, { type: 'item' }>;
type Request = { before: number; patches: Buffered[]; done: Promise<void>; anchor?: { seq: number; generation: number } };
export function createTranscriptHistory(deps: {
  epoch(): string; session(): string | undefined; view(): 'root' | 'job' | 'subagent'; first(): number | undefined;
  viewport(): { scrollHeight: number; clientHeight: number; scrollTop: number };
  has(seq: number): boolean; accept(items: readonly WireItem[]): void; apply(record: Buffered): void;
  history(): void; rendered(): Promise<void>; error(error: unknown): void; changed(): void; failed(generation: number): void;
}) {
  let before: number | undefined, filled: number | undefined, more = false, request: Request | undefined;
  function cancel(mode: 'request' | 'scope') { request = undefined; deps.changed(); if (mode === 'scope') { before = undefined; filled = undefined; } }
  function reset(snapshot: Snapshot) {
    request = undefined; filled = undefined; more = snapshot.more;
    before = snapshot.items.reduce((lowest, item) => Math.min(lowest, item.seq), Infinity);
  }
  function fill() {
    if (deps.view() === 'job' || !more || request || deps.first() === filled) return;
    const scroll = deps.viewport(); if (scroll.scrollHeight <= scroll.clientHeight || scroll.scrollTop < 80) void earlier();
  }
  function earlier() {
    const first = deps.first();
    if (deps.view() === 'job' || !more || first === undefined) return;
    if (!request) { filled = first; const mine = request = { before: before ?? first, patches: [], done: Promise.resolve() }; mine.done = load(mine); }
    return request.done;
  }
  async function load(mine: Request) {
    try {
      const response = await fetch(scoped('/items?before=' + mine.before, deps.session())); if (!response.ok) throw Error('Could not load earlier messages');
      const result: Snapshot = await response.json();
      if (request === mine && result.epoch === deps.epoch()) {
        deps.history(); more = result.more;
        before = result.items.reduce((lowest, item) => Math.min(lowest, item.seq), mine.before);
        deps.accept(result.items.filter(item => !deps.has(item.seq)));
        for (const patch of mine.patches) {
          if (patch.type === 'patch' || deps.has(patch.item.seq)) deps.apply(patch);
          if (request !== mine) return;
        }
        if (mine.anchor && before >= mine.before && !deps.has(mine.anchor.seq)) deps.failed(mine.anchor.generation);
        await deps.rendered();
      }
    } catch (error) { if (request === mine) { if (mine.anchor) deps.failed(mine.anchor.generation); deps.error(error); } } finally { if (request === mine) { request = undefined; deps.history(); deps.changed(); } }
  }
  return { get more() { return more; }, get pending() { return request !== undefined; }, cancel, reset, earlier, fill,
    anchor(seq: number, generation: number) {
      void earlier();
      if (request) request.anchor = { seq, generation };
      else deps.failed(generation);
    },
    buffer(record: Buffered) { request?.patches.push(record); },
    outside(seq: number) { return before !== undefined && Number.isFinite(before) && seq < before; },
  };
}
