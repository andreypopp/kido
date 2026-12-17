import type { PageRecord, Patch, Session, WireItem } from '../koa-records.ts';
import type { RootSelection, TopicId } from '../records.ts';
import type { items } from '../koa-api.ts';


type Snapshot = Extract<PageRecord, { type: 'reset' }>;
type Buffered = Patch | Extract<PageRecord, { type: 'item' }>;
type Coverage = { covered: number; more: boolean; stopped?: number };
type HistoryScope = RootSelection | { type: 'agent' };
export function itemsRequest(before: number, scope: HistoryScope, binding: Session): Parameters<typeof items>[0] {
  return { ...binding, before, topic: scope.type === 'agent' ? undefined : scope.type === 'all' ? 'all' : scope.topic };
}
const scopeKey = (scope: HistoryScope) => scope.type === 'topic' ? 'topic:' + scope.topic : scope.type;
export type HistoryCoverage = { base: Coverage; byKey: Map<string, Coverage> };
export const historyCoverage = (snapshot?: Snapshot): HistoryCoverage => ({
  base: { covered: snapshot?.items.length ? snapshot.items.reduce((lowest, item) => Math.min(lowest, item.seq), Infinity) : 0, more: !!snapshot?.items.length && snapshot.more },
  byKey: new Map(),
});
export const coveredHistory = (coverage: HistoryCoverage, scope: HistoryScope): Coverage => coverage.byKey.get(scopeKey(scope)) ?? coverage.base;
export function extendHistory(coverage: HistoryCoverage, scope: HistoryScope, result: Awaited<ReturnType<typeof items>>, before: number) {
  coverage.byKey.set(scopeKey(scope), { covered: result.from, more: result.more, ...(result.more && result.from >= before ? { stopped: result.from } : {}) });
}
export function stopHistory(coverage: HistoryCoverage, scope: HistoryScope) {
  const known = coveredHistory(coverage, scope);
  coverage.byKey.set(scopeKey(scope), { ...known, stopped: known.covered });
}
export function reopenHistory(coverage: HistoryCoverage, destination?: TopicId) {
  coverage.byKey.delete('all');
  if (destination) coverage.byKey.delete('topic:' + destination);
}
type Request = { controller: AbortController; key: string; scope: HistoryScope; epoch: string; before: number; patches: Buffered[]; done: Promise<void>; anchor?: { seq: number; generation: number } };
export function createTranscriptHistory(deps: {
  epoch(): string; binding(): Session; job(): boolean; scope(): HistoryScope;
  page(request: Parameters<typeof items>[0], signal: AbortSignal): ReturnType<typeof items>;
  viewport(): { scrollHeight: number; clientHeight: number; scrollTop: number };
  has(seq: number): boolean; accept(items: readonly WireItem[]): void; apply(record: Buffered): void;
  history(): void; rendered(): Promise<void>; error(error: unknown): void; changed(): void; failed(generation: number): void;
}) {
  let coverage = historyCoverage(), request: Request | undefined;
  const key = () => scopeKey(deps.scope());
  const read = (key: string) => coverage.byKey.get(key) ?? coverage.base;
  const loadable = (range: Coverage) => !deps.job() && range.more;
  function drop() { request?.controller.abort(); request = undefined; }
  function cancel() {
    drop();
    deps.changed();
  }
  function fill() {
    const range = read(key());
    if (!loadable(range) || range.stopped === range.covered || request) return;
    const scroll = deps.viewport(); if (scroll.scrollHeight <= scroll.clientHeight || scroll.scrollTop < 80) void earlier();
  }
  function earlier() {
    const current = key(), coverage = read(current);
    if (!loadable(coverage)) return;
    if (!request) { const mine = request = { controller: new AbortController(), key: current, scope: deps.scope(), epoch: deps.epoch(), before: coverage.covered, patches: [], done: Promise.resolve() }; mine.done = load(mine); }
    return request.done;
  }
  async function load(mine: Request) {
    try {
      const result = await deps.page(itemsRequest(mine.before, mine.scope, deps.binding()), mine.controller.signal).catch(() => { throw Error('Could not load earlier messages'); });
      if (request === mine && result.epoch === mine.epoch && result.epoch === deps.epoch()) {
        if (result.more && result.from >= mine.before) {
          coverage.byKey.set(mine.key, { covered: mine.before, more: false });
          throw Error('Could not load earlier messages');
        }
        deps.history(); extendHistory(coverage, mine.scope, result, mine.before);
        deps.accept(result.items);
        for (const patch of mine.patches) {
          if (patch.type === 'patch' || deps.has(patch.item.seq)) deps.apply(patch);
          if (request !== mine) return;
        }
        if (mine.anchor && result.from >= mine.before && !deps.has(mine.anchor.seq)) deps.failed(mine.anchor.generation);
        await deps.rendered();
      }
    } catch (error) { if (request === mine) { stopHistory(coverage, mine.scope); if (mine.anchor) deps.failed(mine.anchor.generation); deps.error(error); } }
    finally { if (request === mine) { request = undefined; deps.history(); deps.changed(); } }
  }
  return {
    get more() { return loadable(read(key())); }, get stopped() { const range = read(key()); return range.stopped === range.covered; }, get covered() { return read(key()).covered; }, get pending() { return request !== undefined; }, cancel, earlier, fill,
    use(next: HistoryCoverage) { drop(); coverage = next; },
    newTopic(topic: TopicId) { coverage.byKey.set(scopeKey({ type: 'topic', topic }), { covered: 0, more: false }); },
    reopen(destination?: TopicId) {
      if (request?.key === 'all' || destination && request?.key === 'topic:' + destination) drop();
      reopenHistory(coverage, destination);
    },
    anchor(seq: number, generation: number) { if (read(key()).stopped === read(key()).covered) { deps.failed(generation); return; } void earlier(); if (request) request.anchor = { seq, generation }; else deps.failed(generation); },
    buffer(record: Buffered) { request?.patches.push(record); },
    outside(seq: number) { return seq < read(key()).covered; },
    unloaded(seq: number) { const range = read(key()); return range.more && range.stopped !== range.covered && seq < range.covered; },
  };
}
