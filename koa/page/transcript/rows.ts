import { projectRows, fileSegments, listedPlace, shownInTopic, runs, openWork, sourceKey, visibleText, countedMessage, type Source } from '../../runs.ts';
import { noticeOf } from '../steps.ts';
import type { Bash, State, QueuedPrompt, WireItem } from '../../koa-records.ts';
import type { RootSelection, TopicId } from '../../records.ts';

export type RowKey = string;
type GroupSource = { type: 'recorded' } | { type: 'waiting'; id: string };
export type Row =
  | { kind: 'user'; key: RowKey; seq: number }
  | { kind: 'waiting'; key: RowKey; seq?: undefined; prompt: QueuedPrompt; mode: 'steer' | 'follow-up' }
  | { kind: 'text'; key: RowKey; seq: number; index: number; trail?: { open: boolean } }
  | { kind: 'run'; key: RowKey; seq: number; owner: Source; steps: readonly Source[]; trailing: boolean }
  | { kind: 'notice'; key: RowKey; seq: number; warning?: true }
  | { kind: 'bash'; key: RowKey; seq: number }
  | { kind: 'card'; key: RowKey; seq?: undefined; id: string }
  | { kind: 'title'; key: RowKey; seq?: number; topic: TopicId; source: GroupSource }
  | { kind: 'reply'; key: RowKey; seq?: number; topic: TopicId; newest: boolean; source: GroupSource }
  | { kind: 'reply-gap'; key: RowKey; seq?: number }
  | { kind: 'unread'; key: RowKey; seq: number }
  | { kind: 'ending'; key: RowKey; seq?: undefined }
  | { kind: 'log'; key: RowKey; seq: number };
export type View = {
  rows: readonly Row[]; index: ReadonlyMap<RowKey, number>; items: ReadonlyMap<number, WireItem>;
  messages: ReadonlyMap<number, readonly RowKey[]>; shared: ReadonlySet<number>; live: number; owners: ReadonlyMap<string, Source>;
  open: ReadonlySet<string>; work?: Work; firstWaiting?: number;
};
export type Work = { topic?: TopicId; steps: readonly Source[] };
export type Scope = { type: 'agent' } | { type: 'root'; selection: RootSelection };
export type Projection = {
  items: readonly WireItem[]; queue: State['queue']; scope: Scope; listed: ReadonlySet<TopicId>; live: ReadonlySet<TopicId>; first: boolean; covered: number;
  cards: readonly Done[]; line: number | undefined; warnings: ReadonlySet<number>; open(key: RowKey): boolean; turn: number | undefined; job: boolean;
};
export type Done = Extract<Bash, { phase: 'completed' }>;
export const runKey = (source: Source) => 'r' + source.seq + (source.kind === 'block' ? '.' + source.index : '');
export const runFold = (source: Source) => 'run:' + sourceKey(source);
export const decoration = (row: Row) => row.kind === 'title' || row.kind === 'reply' || row.kind === 'reply-gap'
  || row.kind === 'unread' || row.kind === 'ending';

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
  const ended = input.cards.length ? Math.max(...input.cards.map(card => card.ended)) : undefined;
  const cards = input.cards.toSorted((a, b) => a.ended - b.ended);
  const opened = input.turn === undefined || input.job ? undefined : openWork(input.items, input.turn, ended);
  const work = opened && { topic: filing.nextWork?.topic, steps: opened.steps }, open = opened?.open ?? new Set<string>();
  const { owners, trailing, steps } = runs(list, breaks, filing, open);
  const shownNotice = (item: WireItem) => !!noticeOf(item) && !owners.has(sourceKey({ kind: 'item', seq: item.seq })) && !open.has(sourceKey({ kind: 'item',
    seq: item.seq }));
  const newest = new Map<TopicId, number>();
  for (const group of groups) newest.set(group.topic, group.first);
  const firsts = new Map(groups.map(group => [group.first, group])), lasts = new Map(groups.map(group => [group.last, group]));
  const groupKey = (seq: number) => { const item = items.get(seq); return item?.kind === 'user' ? item.sendId : undefined; };
  const shared = new Set([...breaks].filter(seq => !firsts.has(seq)));
  const rows: Row[] = [], messages = new Map<number, RowKey[]>();
  const runRow = (owner: Source, seq: number, trailingRun = false) => {
    const sources = steps.get(sourceKey(owner));
    if (sources) rows.push({ kind: 'run', key: runKey(owner), seq, owner, steps: sources, trailing: trailingRun });
  };
  for (const item of list) {
    while (cards.length && cards[0].ended <= item.at) { const card = cards.shift(); if (card) rows.push({ kind: 'card', key: 'c' + card.id, id: card.id }); }
    if (item.kind === 'annotations' || item.kind === 'retopic') continue;
    const seq = item.seq, owning = firsts.get(seq), closing = lasts.get(seq);
    if (input.scope.type === 'root' && input.line === seq) rows.push({ kind: 'unread', key: 'new', seq });
    if (owning) {
      const id = groupKey(seq);
      rows.push({ kind: 'title', key: id ? 'pending:s' + id : 'g' + seq, seq, topic: owning.topic, source: { type: 'recorded' } });
    }
    const trail = trailing.get(seq), alone = trail?.owner.kind === 'item' && trail.owner.seq === seq ? trail : undefined, open = alone
      && input.open(runFold(alone.owner));
    if (alone && (alone.failed || open)) runRow(alone.owner, seq, true);
    const counted = countedMessage(item), keys: RowKey[] = [];
    if (item.kind === 'user') { const key = item.sendId ? 's' + item.sendId : 'u' + seq; rows.push({ kind: 'user', key, seq }); keys.push(key); }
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
      if (shownNotice(item)) rows.push({ kind: 'notice', key: 'n' + seq, seq });
    } else if (item.kind === 'agent' || item.kind === 'job') { const owner = owners.get(sourceKey({ kind: 'item', seq })); if (owner?.kind === 'item'
      && owner.seq === seq) runRow(owner, seq); }
    else if (item.kind === 'bash') rows.push({ kind: 'bash', key: 'b' + seq, seq });
    else if (shownNotice(item)) rows.push({ kind: 'notice', key: 'n' + seq, seq });
    if (input.warnings.has(seq)) rows.push({ kind: 'notice', key: 'w' + seq, seq, warning: true });
    if (counted && keys.length) messages.set(seq, keys);
    if (closing) {
      const id = groupKey(closing.first);
      rows.push({ kind: 'reply', key: id ? 'pending:f' + id : 'f' + closing.first, seq, topic: closing.topic, source: { type: 'recorded' },
        newest: newest.get(closing.topic) === closing.first });
    }
  }
  for (const card of cards) rows.push({ kind: 'card', key: 'c' + card.id, id: card.id });
  if (!input.job) {
    const selection = input.scope.type === 'root' ? input.scope.selection : undefined;
    const delivered = new Set(input.items.flatMap(item => item.kind === 'user' && item.sendId ? [item.sendId] : []));
    let endTopic = groups.at(-1)?.topic, reply = rows.at(-1);
    const pending: Row[] = [];
    for (const [mode, prompts] of [['steer', input.queue.steering], ['follow-up', input.queue.followUp]] as const) {
      prompts.forEach(prompt => {
        if (delivered.has(prompt.id) || selection?.type === 'topic' && prompt.topic !== selection.topic) return;
        const key = 's' + prompt.id;
        if (selection?.type === 'all' && prompt.topic && endTopic !== prompt.topic) {
          if (reply?.kind === 'reply') pending.push(reply);
          const topic = prompt.topic;
          const source = { type: 'waiting' as const, id: prompt.id }, key = 'pending:f' + prompt.id;
          pending.push({ kind: 'title', key: 'pending:s' + prompt.id, topic, source });
          reply = { kind: 'reply', key, topic, newest: true, source };
          endTopic = topic;
        }
        pending.push({ kind: 'waiting', key, prompt, mode });
      });
    }
    if (pending.length && rows.at(-1)?.kind === 'reply') rows.pop();
    rows.push(...pending);
    if (pending.length && reply?.kind === 'reply') rows.push(reply);
    const replyTopics = new Set<TopicId>();
    for (let at = rows.length - 1; at >= 0; at--) {
      const row = rows[at];
      if (row.kind !== 'reply') continue;
      if (row.newest && replyTopics.has(row.topic)) rows[at] = { kind: 'reply-gap', key: row.key, seq: row.seq };
      else if (row.source.type === 'waiting') replyTopics.add(row.topic);
    }
    rows.push({ kind: 'ending', key: 'end' });
  }
  const moving = new Set(list.flatMap(item => item.kind === 'assistant' && !item.final || item.kind === 'command' && item.result.type === 'compaction'
    && item.result.state.type === 'running' ? [item.seq] : []));
  if ((work || input.cards.length) && list.length) moving.add(list[list.length - 1].seq);
  let liveFrom = rows.findIndex(row => row.kind === 'card' || row.seq !== undefined && moving.has(row.seq) || row.kind === 'run' && row.steps.some(step =>
    moving.has(step.seq)));
  if (liveFrom < 0) liveFrom = rows.length;
  const firstWaiting = rows.findIndex(row => row.kind === 'waiting');
  return { rows, ...(firstWaiting >= 0 ? { firstWaiting } : {}), index: new Map(rows.map((row, at) => [row.key, at])), items, messages, shared,
    live: liveFrom, owners, open, ...(work ? { work } : {}) };
}
