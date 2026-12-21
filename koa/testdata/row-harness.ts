import { type PageRecord, type RowFeedRecord, type RowRecord, type RowScope, type RowsRequest, type RunsReply, type RunsRequest, type WireItem, through } from '../koa-records.ts';
import { canonicalItem, canonicalize, createStore, installStore, patchStore, putItem, retopic, sorted } from '../row-store.ts';
import { createStage, type StageInput } from '../row-stage.ts';
import { rowScopeKey } from '../row-wire.ts';
import { project } from '../rows.ts';
import { finalItemRef, postTopic, shownInTopic } from '../runs.ts';
import { stepsForItem } from '../steps.ts';
import { FOLD, lowered, matchesIn, stepSegments } from '../page/find.ts';
import { displayPath } from '../path-token.ts';
import { isRecord } from '../text.ts';

type State = Extract<PageRecord, { type: 'state' }>;
export type FixtureRecord = PageRecord | StageInput | Extract<RowFeedRecord, { type: 'flush' }>;
type Patch = Extract<StageInput, { type: 'patch' }>;
export type ItemsAnswer = { epoch: string; from: number; more: boolean; items: WireItem[] };
export const itemAnswer = (value: unknown): value is ItemsAnswer => isRecord(value) && typeof value.epoch === 'string'
  && typeof value.from === 'number' && typeof value.more === 'boolean' && Array.isArray(value.items);
export const itemRequest = ({ scope, ...request }: RowsRequest) => ({ ...(request.type === 'page' && { before: request.before }),
  ...(scope.type === 'topic' && { topic: scope.topic }) });

export function movedTurn(record: StageInput, lookup: (seq: number) => WireItem | undefined): Extract<RowRecord, { type: 'rows' }>['moved'] {
  if (record.type !== 'item' || record.item.kind !== 'retopic') return;
  const seq = record.item.ranges[0]?.[0], to = record.item.topic;
  const old = seq === undefined ? undefined : lookup(seq);
  const from = old && (postTopic(old) ?? ('topic' in old ? old.topic : undefined));
  if (seq !== undefined && from && from !== to) return { from, to, seq };
}

export function createRowHarness() {
  const store = createStore(), covered = new Map<string, number>(), stage = createStage();
  let state: State | undefined, unread: Extract<PageRecord, { type: 'unread' }> | undefined;
  let resetSeen = false, more = false;
  const currentAliases = () => new Map(state && 'topics' in state ? state.merged : []);
  const accept = (item: WireItem, landing = false) => {
    item = canonicalItem(item, currentAliases());
    const known = store.items.get(item.seq);
    if (known && (known.revision > item.revision || known.revision === item.revision && !(landing && item.kind === 'retopic'))) return;
    if (item.kind === 'retopic') { retopic(store, item); covered.delete(item.topic); }
    putItem(store, item);
  };
  function reference(record: FixtureRecord) {
    switch (record.type) {
      case 'state': {
        const previous = currentAliases();
        state = structuredClone(record);
        const next = currentAliases();
        if (next.size && [...next].some(([from, to]) => previous.get(from) !== to)) {
          canonicalize(store, next);
          for (const [from, to] of next) if (previous.get(from) !== to) covered.delete(to);
        }
        break;
      }
      case 'reset':
        installStore(store, record.epoch, record.items);
        covered.clear();
        more = record.more;
        break;
      case 'item': accept(record.item); break;
      case 'unread': unread = record; break;
    }
  }
  function feed(record: FixtureRecord, threads?: WireItem[], moved?: Extract<RowRecord, { type: 'rows' }>['moved']): RowRecord[] {
    switch (record.type) {
      case 'state': case 'unread': case 'reset': case 'item': case 'patch': {
        stage.apply(record);
        if (threads) stage.threads(threads);
        const records = stage.flush(undefined, undefined, { moved });
        if (record.type !== 'reset') return records;
        resetSeen = true;
        return [stage.reset()];
      }
      default: return [];
    }
  }
  const window = (answer: ItemsAnswer) => {
    const items = new Map(sorted(store).map(item => [item.seq, item]));
    const aliases = currentAliases();
    for (const item of answer.items) if ((items.get(item.seq)?.revision ?? -1) <= item.revision) items.set(item.seq, canonicalItem(item, aliases));
    return { ...answer, items: [...items.values()].filter(item => through(item) >= answer.from).sort((a, b) => a.seq - b.seq) };
  };
  const top = (scope: RowScope, before: number, answer: ItemsAnswer = { epoch: stage.epoch, from: store.floor ?? 0, more, items: [] }) =>
    stage.top(scope, window(answer), before, !answer.more) ?? { type: 'top' as const, epoch: stage.epoch, version: stage.version, change: { scope, from: before, to: before, rows: [] } };
  return {
    store, accept,
    get state() { return state; }, get unread() { return unread; },
    apply(record: FixtureRecord, threads?: WireItem[], resync?: () => void) {
      if (record.type === 'patch') {
        const result = patchStore(store, record);
        switch (result.type) {
          case 'stale': return [];
          case 'missing': case 'gap':
            resync?.();
            return resetSeen ? [stage.reset()] : [];
          case 'applied': return feed([...stage.seqs()].includes(record.seq) ? record : { type: 'item', item: result.item }, threads);
        }
      }
      const current = record.type === 'item' ? { ...record, item: canonicalItem(record.item, currentAliases()) } : record;
      const moved = current.type === 'item' ? movedTurn(current, seq => store.items.get(seq)) : undefined;
      const corrections = current.type === 'item' && current.item.kind !== 'retopic' && through(current.item) < stage.floor
        ? stage.scopes().flatMap(scope => {
          const topic = 'topic' in current.item ? current.item.topic : undefined;
          if (topic && scope.type === 'topic' && scope.topic !== topic) return [];
          const from = covered.get(rowScopeKey(scope));
          if (from === undefined || from > current.item.seq) { stage.reopen(scope); return []; }
          return [stage.historyList(scope, { from, more: false, items: sorted(store) })];
        }) : [];
      reference(record);
      for (const before of corrections) stage.correct(before, { from: before.from, more: before.more, items: sorted(store) });
      return feed(record, threads, moved);
    },
    get hasReset() { return resetSeen; },
    reset() { return resetSeen ? stage.reset() : undefined; },
    completeWindow(): ItemsAnswer | undefined {
      if (resetSeen && !more) return { epoch: store.epoch, from: store.floor ?? 0, more, items: [] };
    },
    readyTop(scope: RowScope, stale: boolean) {
      const before = stage.ownedFrom(scope);
      if (before === undefined || !stale && (more || before <= (store.floor ?? 0))) return;
      const answer = top(scope, before);
      if (stale || answer.change.rows.length) return answer;
    },
    view(scope: RowScope) {
      return project({ items: sorted(store), scope, first: scope.type === 'topic' && state && 'first' in state ? scope.topic === state.first : false,
        covered: covered.get(rowScopeKey(scope)) ?? store.floor ?? 0, queue: state?.queue ?? { steering: [], followUp: [] },
        cards: [], warnings: new Set(), line: undefined, turn: state?.turn?.from, job: false });
    },
    cover(scope: RowScope, from: number) { covered.set(rowScopeKey(scope), from); },
    history(answer: ItemsAnswer, scope?: RowScope) {
      if (answer.epoch !== store.epoch) return;
      if (scope) covered.set(rowScopeKey(scope), answer.from);
      for (const item of answer.items) accept(item);
    },
    rows(request: RowsRequest, answer?: ItemsAnswer, patches: readonly Patch[] = [], resync?: () => void) {
      const { scope } = request;
      if (request.type === 'page') {
        if (!answer) throw Error('Missing items fixture for rows page');
        const snapshot = window(answer);
        if (patches.length) {
          const pending = createStore();
          installStore(pending, answer.epoch, snapshot.items);
          for (const patch of patches) {
            const result = patchStore(pending, patch);
            if (result.type === 'missing' || result.type === 'gap') { resync?.(); break; }
          }
          snapshot.items = [...sorted(pending)];
          for (const item of snapshot.items) accept(item);
        }
        return { epoch: answer.epoch, ...stage.page(scope, request.before, snapshot).answer };
      }
      const before = stage.ownedFrom(scope);
      if (before === undefined) throw Error('No row list for top request');
      return top(scope, before, answer);
    },
    runs(request: RunsRequest): RunsReply {
      const { epoch, type } = request;
      if (epoch !== store.epoch) throw Error('The transcript changed');
      if (request.type === 'work') {
        const detail = stage.workDetails(request.scope, request.keys);
        if (!detail) throw Error('The transcript changed');
        return { epoch, type: 'work', ...detail };
      }
      const topics = state && 'topics' in state ? state.topics : [];
      const visibility = request.topic === 'all' ? type === 'details' ? undefined : new Set(topics.filter(topic => !topic.archived).map(topic => topic.id)) : request.topic;
      const groups = request.refs.map(ref => {
        const item = store.items.get(ref.seq), address = finalItemRef(item);
        if (!item || !address || address.revision !== ref.revision || ref.part !== undefined) throw Error(`Missing runs fixture for ${ref.seq}`);
        return { ref, steps: stepsForItem(visibility ? shownInTopic(item, visibility) : item) };
      });
      if (type === 'details') return { epoch, type, groups };
      const context = { fold: FOLD, cwd: state ? displayPath(state.cwd, state.home) : '', topicName: (id: string) => topics.find(topic => topic.id === id)?.name ?? 'New topic' };
      if (type === 'copy') return { epoch, type, groups: groups.map(({ steps }) => steps.flatMap(step => stepSegments(step, context, type).map(segment => ({ seq: step.source.seq, text: segment.text })))) };
      const query = lowered(request.query);
      return { epoch, type: 'find', counts: groups.map(({ steps }) => steps.flatMap(step => stepSegments(step, context)).reduce((count, segment) => count + matchesIn(segment, query).length, 0)) };
    },
  };
}
