import type { PageRecord, Patch, Session, WireItem } from '../koa-records.ts';
import type { RootSelection, TopicId } from '../records.ts';
import type { items } from '../koa-api.ts';


type Snapshot = Extract<PageRecord, { type: 'reset' }>;
type Buffered = Patch | Extract<PageRecord, { type: 'item' }>;
type Coverage = { covered: number; more: boolean; stopped?: number };
type HistoryScope = RootSelection | { type: 'agent' };
type Load = { type: 'inbox'; before: number } | { type: 'page'; before: number; scope: Exclude<HistoryScope, { type: 'all' }> };
export function itemsRequest(load: Load, binding: Session): Parameters<typeof items>[0] {
  return { ...binding, before: load.before, ...(load.type === 'inbox' ? { topic: 'all', inbox: true } : load.scope.type === 'agent' ? {} : { topic: load.scope.topic }) };
}
const scopeKey = (scope: HistoryScope) => scope.type === 'topic' ? 'topic:' + scope.topic : scope.type;
export type HistoryCoverage = { base: Coverage; byKey: Map<string, Coverage>; inboxLoaded: boolean };
export const historyCoverage = (snapshot?: Snapshot): HistoryCoverage => ({
  base: { covered: snapshot?.items.length ? snapshot.items.reduce((lowest, item) => Math.min(lowest, item.seq), Infinity) : 0, more: !!snapshot?.items.length && snapshot.more },
  byKey: new Map(), inboxLoaded: false,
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
  coverage.inboxLoaded = false;
  if (destination) coverage.byKey.delete('topic:' + destination);
}
type Request = { controller: AbortController; load: Load; epoch: string; patches: Buffered[]; done: Promise<void>; anchor?: { seq: number; generation: number } };
export function createTranscriptHistory(deps: {
  epoch(): string; binding(): Session; job(): boolean; scope(): HistoryScope;
  page(request: Parameters<typeof items>[0], signal: AbortSignal): ReturnType<typeof items>;
  viewport(): { scrollHeight: number; clientHeight: number; scrollTop: number };
  has(seq: number): boolean; accept(items: readonly WireItem[]): void; apply(record: Buffered): void;
  history(): void; rendered(): Promise<void>; error(error: unknown): void; changed(): void; failed(generation: number): void;
}) {
  let coverage = historyCoverage(), request: Request | undefined, attemptedInbox = false;
  const key = () => scopeKey(deps.scope());
  const read = (key: string) => coverage.byKey.get(key) ?? coverage.base;
  const loadable = (range: Coverage) => !deps.job() && range.more;
  function drop() { request?.controller.abort(); request = undefined; }
  function cancel() {
    drop(); attemptedInbox = false;
    deps.changed();
  }
  function fill() {
    if (deps.scope().type === 'all') {
      if (!request && !attemptedInbox && !coverage.inboxLoaded && coverage.base.more) {
        attemptedInbox = true;
        return start({ type: 'inbox', before: coverage.base.covered });
      }
      return;
    }
    const range = read(key());
    if (!loadable(range) || range.stopped === range.covered || request) return;
    const scroll = deps.viewport(); if (scroll.scrollHeight <= scroll.clientHeight || scroll.scrollTop < 80) void earlier();
  }
  function earlier() {
    const scope = deps.scope(), range = read(scopeKey(scope));
    if (scope.type === 'all' || !loadable(range)) return;
    return request?.done ?? start({ type: 'page', scope, before: range.covered });
  }
  function start(spec: Load) {
    const mine = request = { controller: new AbortController(), load: spec, epoch: deps.epoch(), patches: [], done: Promise.resolve() };
    return mine.done = load(mine);
  }
  async function load(mine: Request) {
    const spec = mine.load;
    try {
      const result = await deps.page(itemsRequest(spec, deps.binding()), mine.controller.signal).catch(() => { throw Error('Could not load earlier messages'); });
      if (request === mine && result.epoch === mine.epoch && result.epoch === deps.epoch()) {
        if (spec.type === 'page' && result.more && result.from >= spec.before) {
          coverage.byKey.set(scopeKey(spec.scope), { covered: spec.before, more: false });
          throw Error('Could not load earlier messages');
        }
        deps.history();
        if (spec.type === 'page') extendHistory(coverage, spec.scope, result, spec.before);
        deps.accept(result.items);
        for (const patch of mine.patches) {
          if (patch.type === 'patch' || deps.has(patch.item.seq)) deps.apply(patch);
          if (request !== mine) return;
        }
        if (spec.type === 'inbox') coverage.inboxLoaded = true;
        if (mine.anchor && result.from >= spec.before && !deps.has(mine.anchor.seq)) deps.failed(mine.anchor.generation);
        await deps.rendered();
      }
    } catch (error) { if (request === mine) { if (spec.type === 'page') stopHistory(coverage, spec.scope); if (mine.anchor) deps.failed(mine.anchor.generation); deps.error(error); } }
    finally { if (request === mine) { request = undefined; deps.history(); deps.changed(); } }
  }
  return {
    get more() { return deps.scope().type !== 'all' && loadable(read(key())); }, get stopped() { const range = read(key()); return range.stopped === range.covered; }, get covered() { return read(key()).covered; }, get pending() { return request !== undefined; }, cancel, earlier, fill,
    use(next: HistoryCoverage) { drop(); coverage = next; attemptedInbox = false; },
    newTopic(topic: TopicId) { coverage.byKey.set(scopeKey({ type: 'topic', topic }), { covered: 0, more: false }); },
    reopen(destination?: TopicId) {
      attemptedInbox = false;
      if (request?.load.type === 'inbox' || destination && request?.load.type === 'page' && scopeKey(request.load.scope) === 'topic:' + destination)
        drop();
      reopenHistory(coverage, destination);
    },
    anchor(seq: number, generation: number) { if (read(key()).stopped === read(key()).covered) { deps.failed(generation); return; } void earlier(); if (request) request.anchor = { seq, generation }; else deps.failed(generation); },
    buffer(record: Buffered) { request?.patches.push(record); },
    outside(seq: number) { return seq < read(key()).covered; },
    unloaded(seq: number) { const range = read(key()); return deps.scope().type !== 'all' && range.more && range.stopped !== range.covered && seq < range.covered; },
  };
}
