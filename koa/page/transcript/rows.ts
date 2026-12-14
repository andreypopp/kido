import { projectRows, fileSegments, listedPlace, shownInTopic, runs, sourceKey, visibleText, countedMessage, type Source } from '../../runs.ts';
import { noticeOf } from '../steps.ts';
import type { Bash, WireItem } from '../../koa-records.ts';
import type { RootSelection, TopicId } from '../../records.ts';

export type RowKey = string;
export type Row =
  | { kind: 'user'; key: RowKey; seq: number }
  | { kind: 'text'; key: RowKey; seq: number; index: number; trail?: { open: boolean } }
  | { kind: 'run'; key: RowKey; seq: number; owner: Source; steps: readonly Source[]; active: boolean; dots: boolean; trailing: boolean }
  | { kind: 'notice'; key: RowKey; seq: number; warning?: true }
  | { kind: 'bash'; key: RowKey; seq: number }
  | { kind: 'card'; key: RowKey; seq?: undefined; id: string }
  | { kind: 'title'; key: RowKey; seq: number; topic: TopicId }
  | { kind: 'reply'; key: RowKey; seq: number; first: number; topic: TopicId; newest: boolean }
  | { kind: 'unread'; key: RowKey; seq: number }
  | { kind: 'ending'; key: RowKey; seq?: number; dots: boolean }
  | { kind: 'log'; key: RowKey; seq: number };
export type View = {
  rows: readonly Row[]; index: ReadonlyMap<RowKey, number>; items: ReadonlyMap<number, WireItem>;
  messages: ReadonlyMap<number, readonly RowKey[]>; shared: ReadonlySet<number>; live: number; owners: ReadonlyMap<string, Source>;
};
export type Scope = { type: 'agent' } | { type: 'root'; selection: RootSelection };
export type Projection = {
  items: readonly WireItem[]; scope: Scope; listed: ReadonlySet<TopicId>; live: ReadonlySet<TopicId>; first: boolean; covered: number;
  cards: readonly Bash[]; line: number | undefined; warnings: ReadonlySet<number>; open(key: RowKey): boolean; working: boolean; job: boolean;
};
export const runKey = (source: Source) => 'r' + source.seq + (source.kind === 'block' ? '.' + source.index : '');
export const runFold = (source: Source) => 'run:' + sourceKey(source);
export const decoration = (row: Row) => row.kind === 'title' || row.kind === 'reply' || row.kind === 'unread' || row.kind === 'ending';

const live = (item: WireItem, source: Source) => {
  if (item.kind !== 'assistant' || source.kind !== 'block' || item.final || item.stop === 'aborted') return false;
  const block = item.blocks[source.index];
  return block.type === 'tool' ? block.state.type === 'running' || block.state.type === 'pending' : block.ended === undefined;
};
const aborted = (item: WireItem | undefined,
  source: Source) => item?.kind === 'assistant' && source.kind === 'block' && item.stop === 'aborted' && item.blocks.slice(source.index + 1).every(block =>
    block.type !== 'text' || !block.text);

export function project(input: Projection): View {
  const filing = fileSegments(input.items, item => listedPlace(item, input.listed));
  let list: readonly WireItem[] = input.items, groups: { topic: TopicId; first: number; last: number }[] = [], breaks: ReadonlySet<number> = new Set<number>();
  if (input.scope.type === 'root') {
    const selection = input.scope.selection;
    const result = projectRows(input.items.filter(item => item.seq >= input.covered), item => listedPlace(item, input.listed), item =>
      item.kind === 'annotations' ? item.reply.seq : undefined, selection, input.live, input.first ? 0 : undefined, filing);
    list = result.rows.map(item => shownInTopic(item, selection.type === 'topic' ? selection.topic : input.live));
    groups = result.groups; breaks = result.breaks;
  }
  const items = new Map(list.map(item => [item.seq, item]));
  const { owners, trailing, steps, tail } = runs(list, breaks, filing);
  const all = input.scope.type === 'root' && input.scope.selection.type === 'all';
  const edge = filing.nextWork, group = all && edge?.topic ? groups.find(group => group.first <= edge.seq && group.last >= edge.seq) : undefined;
  const absent = all && !!edge?.topic && !group;
  const working = input.working && !input.job;
  const stirring = (sources: readonly Source[]) => sources.some(source => { const item = items.get(source.seq); return !!item && live(item, source); });
  const liveRuns = new Set([...steps].filter(([, sources]) => stirring(sources)).map(([key]) => key));
  const tailKey = tail && sourceKey(tail);
  const dotted = (key: string) => working && (liveRuns.has(key) || !liveRuns.size && key === tailKey);
  const newest = new Map<TopicId, number>();
  for (const group of groups) newest.set(group.topic, group.first);
  const firsts = new Map(groups.map(group => [group.first, group])), lasts = new Map(groups.map(group => [group.last, group]));
  const shared = new Set([...breaks].filter(seq => !firsts.has(seq)));
  const rows: Row[] = [], messages = new Map<number, RowKey[]>();
  const runRow = (owner: Source, seq: number, trailingRun = false) => {
    const key = sourceKey(owner), sources = steps.get(key) ?? [];
    const active = stirring(sources) || working && key === tailKey && !sources.some(source => aborted(items.get(source.seq), source));
    rows.push({ kind: 'run', key: runKey(owner), seq, owner, steps: sources, active, dots: dotted(key), trailing: trailingRun });
  };
  const ending = !input.job && !tail && !group && !absent;
  for (const item of list) {
    if (item.kind === 'annotations' || item.kind === 'retopic') continue;
    const seq = item.seq, owning = firsts.get(seq), closing = lasts.get(seq);
    if (input.scope.type === 'root' && input.line === seq) rows.push({ kind: 'unread', key: 'new', seq });
    if (owning) rows.push({ kind: 'title', key: 'g' + seq, seq, topic: owning.topic });
    const trail = trailing.get(seq), alone = trail?.owner.kind === 'item' && trail.owner.seq === seq ? trail : undefined, open = alone
      && input.open(runFold(alone.owner));
    if (alone && (alone.failed || open)) runRow(alone.owner, seq, true);
    const counted = countedMessage(item), keys: RowKey[] = [];
    if (item.kind === 'user') { rows.push({ kind: 'user', key: 'u' + seq, seq }); keys.push('u' + seq); }
    else if (item.kind === 'assistant') {
      item.blocks.forEach((block, index) => {
        const source: Source = { kind: 'block', seq, index };
        if (block.type === 'text') {
          if (!visibleText(block)) return;
          const key = 't' + seq + '.' + index;
          rows.push({ kind: 'text', key, seq, index, ...(alone && !alone.failed && !keys.length ? { trail: { open: !!open } } : {}) });
          keys.push(key);
        } else {
          const owner = owners.get(sourceKey(source));
          if (owner && sourceKey(owner) === sourceKey(source)) runRow(owner, seq);
        }
      });
      if (noticeOf(item) && !owners.has(sourceKey({ kind: 'item', seq }))) rows.push({ kind: 'notice', key: 'n' + seq, seq });
    } else if (item.kind === 'agent' || item.kind === 'job') { const owner = owners.get(sourceKey({ kind: 'item', seq })); if (owner?.kind === 'item'
      && owner.seq === seq) runRow(owner, seq); }
    else if (item.kind === 'bash') rows.push({ kind: 'bash', key: 'b' + seq, seq });
    else if (noticeOf(item) && !owners.has(sourceKey({ kind: 'item', seq }))) rows.push({ kind: 'notice', key: 'n' + seq, seq });
    if (input.warnings.has(seq)) rows.push({ kind: 'notice', key: 'w' + seq, seq, warning: true });
    if (counted && keys.length) messages.set(seq, keys);
    if (closing) {
      if (closing === group && working && !tail) rows.push({ kind: 'ending', key: 'work', seq, dots: true });
      rows.push({ kind: 'reply', key: 'f' + closing.first, seq, first: closing.first, topic: closing.topic,
        newest: newest.get(closing.topic) === closing.first });
    }
  }
  for (const card of input.cards) rows.push({ kind: 'card', key: 'c' + card.id, id: card.id });
  if (ending) rows.push({ kind: 'ending', key: 'end', dots: working });
  const moving = new Set(list.flatMap(item => item.kind === 'assistant' && !item.final || item.kind === 'command' && item.result.type === 'compaction'
    && item.result.state.type === 'running' ? [item.seq] : []));
  if ((working || input.cards.length) && list.length) moving.add(list[list.length - 1].seq);
  let liveFrom = rows.findIndex(row => row.kind === 'card' || row.seq !== undefined && moving.has(row.seq) || row.kind === 'run' && row.steps.some(step =>
    moving.has(step.seq)));
  if (liveFrom < 0) liveFrom = rows.length;
  return { rows, index: new Map(rows.map((row, at) => [row.key, at])), items, messages, shared, live: liveFrom, owners };
}
