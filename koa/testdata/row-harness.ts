import { type PageRecord, type RowRecord, type RowScope, type RowsRequest, type RunsReply, type RunsRequest, type WireItem, through } from '../koa-records.ts';
import { canonicalItem, canonicalize, createStore, installStore, patchStore, putItem, retopic, sorted } from '../row-store.ts';
import { createStage } from '../row-stage.ts';
import { rowScopeKey } from '../row-wire.ts';
import { project } from '../rows.ts';
import { finalItemRef, shownInTopic } from '../runs.ts';
import { stepsForItem } from '../steps.ts';
import { FOLD, lowered, matchesIn, stepSegments } from '../page/find.ts';
import { displayPath } from '../path-token.ts';
import { isRecord } from '../text.ts';

type State = Extract<PageRecord, { type: 'state' }>;
export type ItemsAnswer = { epoch: string; from: number; more: boolean; items: WireItem[] };
export const itemAnswer = (value: unknown): value is ItemsAnswer => isRecord(value) && typeof value.epoch === 'string'
  && typeof value.from === 'number' && typeof value.more === 'boolean' && Array.isArray(value.items);
export const itemRequest = ({ scope, ...request }: RowsRequest) => ({ ...(request.type === 'page' && { before: request.before }),
  ...(scope.type === 'topic' && { topic: scope.topic }) });

export function createRowHarness({ rows = false } = {}) {
  const store = createStore(), covered = new Map<string, number>(), stage = rows ? createStage() : undefined;
  let state: State | undefined;
  let resetSeen = false;
  const currentAliases = () => new Map(state && 'topics' in state ? state.merged : []);
  const accept = (item: WireItem, landing = false) => {
    item = canonicalItem(item, currentAliases());
    const known = store.items.get(item.seq);
    if (known && (known.revision > item.revision || known.revision === item.revision && !(landing && item.kind === 'retopic'))) return;
    if (item.kind === 'retopic') { retopic(store, item); covered.delete(item.topic); }
    putItem(store, item);
  };
  function reference(record: PageRecord) {
    switch (record.type) {
      case 'state': {
        const previous = currentAliases();
        state = record;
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
        break;
      case 'item': accept(record.item); break;
      case 'patch': patchStore(store, record); break;
    }
  }
  function feed(record: PageRecord, threads?: WireItem[]): RowRecord[] {
    if (!stage) return [];
    switch (record.type) {
      case 'state': case 'unread': case 'reset': case 'item': case 'patch': {
        stage.apply(record);
        if (threads) stage.threads(threads);
        const records = stage.flush();
        if (record.type !== 'reset') return records;
        resetSeen = true;
        return [stage.reset()];
      }
      default: return [];
    }
  }
  const window = (answer: ItemsAnswer) => {
    const items = new Map(sorted(store).map(item => [item.seq, item]));
    for (const item of answer.items) if ((items.get(item.seq)?.revision ?? -1) <= item.revision) items.set(item.seq, item);
    return { ...answer, items: [...items.values()].filter(item => through(item) >= answer.from).sort((a, b) => a.seq - b.seq) };
  };
  return {
    store, reference, accept,
    apply(record: PageRecord, threads?: WireItem[]) { reference(record); return feed(record, threads); },
    reset() { return resetSeen ? stage?.reset() : undefined; },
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
    rows(request: RowsRequest, answer?: ItemsAnswer) {
      if (!stage) throw Error('The row feed is not enabled');
      const { scope } = request;
      if (request.type === 'page') {
        if (!answer) throw Error('Missing items fixture for rows page');
        return { epoch: answer.epoch, ...stage.page(scope, request.before, window(answer)).answer };
      }
      const before = stage.ownedFrom(scope);
      if (before === undefined) throw Error('No row list for top request');
      const source = answer ?? { epoch: stage.epoch, from: 0, more: false, items: [] };
      const top = stage.top(scope, window(source), before, !source.more);
      if (!top) throw Error('The items fixture has no cut for the top request');
      return top;
    },
    runs(request: RunsRequest): RunsReply {
      const { epoch, type } = request;
      if (epoch !== store.epoch) throw Error('The transcript changed');
      const topics = state && 'topics' in state ? state.topics : [];
      const visibility = request.topic === 'all' ? type === 'details' ? undefined : new Set(topics.filter(topic => !topic.archived).map(topic => topic.id)) : request.topic;
      const groups = request.refs.map(ref => {
        const item = store.items.get(ref.seq), address = finalItemRef(item);
        if (!item || !address || address.revision !== ref.revision || ref.part !== undefined) throw Error(`Missing runs fixture for ${ref.seq}`);
        return { ref, steps: stepsForItem(visibility ? shownInTopic(item, visibility) : item) };
      });
      if (type === 'details') return { epoch, type, groups };
      const context = { owners: new Map(), fold: FOLD, cwd: state ? displayPath(state.cwd, state.home) : '', topicName: (id: string) => topics.find(topic => topic.id === id)?.name ?? 'New topic' };
      if (type === 'copy') return { epoch, type, groups: groups.map(({ steps }) => steps.flatMap(step => stepSegments(step, context, type).map(segment => ({ seq: step.source.seq, text: segment.text })))) };
      const query = lowered(request.query);
      return { epoch, type, counts: groups.map(({ steps }) => steps.flatMap(step => stepSegments(step, context)).reduce((count, segment) => count + matchesIn(segment, query).length, 0)) };
    },
  };
}
