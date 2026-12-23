import type { RowScope, RowsPage, RowsRequest, RowsTop, ScopeHistory, Session } from '../koa-records.ts';
import { applyPage, beginPage, cancelPage, type RowModel } from '../row-client.ts';
import { rowScopeKey } from '../row-wire.ts';

type PageCall = (request: Session & RowsRequest, signal: AbortSignal) => Promise<RowsPage | RowsTop>;
type Request = { controller: AbortController; model: RowModel; spec: RowsRequest; id: number; done: Promise<void>; anchor?: number };

// An anchor that is not in so many pages of older rows gives the nearest loaded row.
export const ANCHOR_PAGES = 50;
export function createTranscriptHistory(deps: {
  model(): RowModel; binding(): Session; scope(): RowScope | undefined; page: PageCall;
  viewport(): { scrollHeight: number; clientHeight: number; scrollTop: number };
  rendered(): Promise<void>; error(error: unknown): void; changed(): void; failed(generation: number): void;
}) {
  const requests = new Set<Request>(), stopped = new WeakMap<object, 'failed' | 'stalled'>();
  let failedTop = new WeakSet<object>(), anchored = 0;
  const scopeEntry = (model: RowModel, scope: RowScope | undefined) => scope && model.scopes.get(rowScopeKey(scope));
  const entry = () => scopeEntry(deps.model(), deps.scope());
  const current = (mine: Request) => scopeEntry(mine.model, mine.spec.scope)?.pending?.id === mine.id;
  function cancel() {
    for (const mine of requests) { cancelPage(mine.model, mine.spec.scope, mine.id); mine.controller.abort(); }
    requests.clear(); failedTop = new WeakSet(); anchored = 0; deps.changed();
  }
  function update(model = deps.model(), binding = deps.binding(), changes: readonly ScopeHistory[] = []) {
    const shown = model === deps.model() ? deps.scope() : undefined;
    for (const { scope, history } of changes) if (history.type === 'stale') {
      const entry = scopeEntry(model, scope);
      if (entry) failedTop.delete(entry);
    }
    for (const mine of requests) if (mine.model === model && !current(mine)) { mine.controller.abort(); requests.delete(mine); }
    const visible = shown && rowScopeKey(shown);
    for (const [key, scope] of model.scopes) if (scope.stale && !scope.pending && !failedTop.has(scope)
      && (key === visible || scope.list.from < scope.owned)) {
      start(model, binding, { type: 'top', scope: scope.list.scope });
    }
  }
  function ensure() {
    const scope = entry();
    if (scope?.list.more && !scope.pending && !stopped.has(scope) && scope.list.rows.every(row => row.kind === 'waiting' || row.kind === 'card')) void earlier();
  }
  function fill() {
    update();
    const scope = entry(), scroll = deps.viewport();
    if (scope?.list.more && !scope.pending && !stopped.has(scope) && (scroll.scrollHeight <= scroll.clientHeight || scroll.scrollTop < 80)) void earlier();
    else ensure();
  }
  function earlier() {
    const scope = entry(), model = deps.model();
    if (!scope?.list.more || stopped.get(scope) === 'stalled') return;
    stopped.delete(scope);
    if (scope.pending) return [...requests].find(mine => mine.model === model && mine.id === scope.pending?.id)?.done;
    if (scope.stale) return;
    return start(model, deps.binding(), { type: 'page', scope: scope.list.scope, before: scope.list.from }).done;
  }
  function start(model: RowModel, binding: Session, spec: RowsRequest) {
    const mine: Request = { controller: new AbortController(), model, spec, id: beginPage(model, spec), done: Promise.resolve() };
    requests.add(mine);
    mine.done = load(mine, binding);
    return mine;
  }
  async function load(mine: Request, binding: Session) {
    const { model, spec } = mine;
    try {
      const answer = await deps.page({ ...binding, ...spec }, mine.controller.signal);
      if (!current(mine)) return;
      if (answer.epoch !== model.epoch) {
        const scope = scopeEntry(model, spec.scope);
        if (scope) {
          if (spec.type === 'top') failedTop.add(scope);
          else stopped.set(scope, 'failed');
        }
        cancelPage(model, spec.scope, mine.id);
        if (mine.anchor !== undefined && model === deps.model()) deps.failed(mine.anchor);
        return;
      }
      if (answer.type === 'page' && spec.type === 'page' && answer.more && answer.from >= spec.before) {
        const scope = scopeEntry(model, spec.scope);
        if (scope) stopped.set(scope, 'stalled');
        throw Error('Could not load earlier messages');
      }
      if (!applyPage(model, mine.id, answer)) throw Error('Could not load earlier messages');
      if (model === deps.model()) { deps.changed(); await deps.rendered(); }
    } catch {
      if (current(mine)) {
        const scope = scopeEntry(model, spec.scope);
        if (scope) {
          if (spec.type === 'top') failedTop.add(scope);
          else if (!stopped.has(scope)) stopped.set(scope, 'failed');
        }
        cancelPage(model, spec.scope, mine.id);
        if (model === deps.model()) {
          if (mine.anchor !== undefined) deps.failed(mine.anchor);
          deps.error(Error('Could not load earlier messages'));
        }
      }
    } finally {
      if (!current(mine) && requests.delete(mine) && model === deps.model()) deps.changed();
      if (!mine.controller.signal.aborted) update(model, binding);
    }
  }
  function pending() {
    const scope = entry();
    return !!scope && (!!scope.pending || [...requests].some(mine => mine.model === deps.model() && rowScopeKey(mine.spec.scope) === rowScopeKey(scope.list.scope)));
  }
  return {
    get more() { const scope = entry(); return !!scope?.list.more && stopped.get(scope) !== 'stalled'; },
    get stopped() { const scope = entry(); return !!scope && stopped.has(scope); },
    get covered() { return entry()?.list.from ?? 0; }, get pending() { return pending(); },
    cancel, update, ensure, earlier, fill,
    anchor(generation: number) {
      const scope = entry(), model = deps.model();
      void earlier();
      const mine = scope && [...requests].find(mine => mine.model === model && mine.id === scope.pending?.id);
      if (mine) { if (mine.anchor === undefined) anchored++; mine.anchor = generation; }
      else if (!scope?.pending) deps.failed(generation);
    },
    get older() { const scope = entry(); return anchored < ANCHOR_PAGES && !!scope?.list.more && !stopped.has(scope); },
    unloaded(seq: number) { const scope = entry(); return !!scope?.list.more && !stopped.has(scope) && seq < scope.list.from; },
  };
}
