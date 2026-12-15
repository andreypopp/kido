import { projectRows, fileSegments, listedPlace, shownInTopic, runs, openWork, sourceKey, visibleText, countedMessage, type Source } from '../../runs.ts';
import { noticeOf } from '../steps.ts';
import type { Bash, State, QueuedPrompt, WireItem } from '../../koa-records.ts';
import type { RootSelection, TopicId } from '../../records.ts';

export type RowKey = string;
const keyForSend = (id: string) => 's' + id;
export type Row =
  | { kind: 'user'; key: RowKey; seq: number }
  | { kind: 'waiting'; key: RowKey; seq?: undefined; prompt: QueuedPrompt; mode: 'steer' | 'follow-up' }
  | { kind: 'text'; key: RowKey; seq: number; index: number; trail?: { open: boolean } }
  | { kind: 'run'; key: RowKey; seq: number; owner: Source; steps: readonly Source[]; trailing: boolean }
  | { kind: 'notice'; key: RowKey; seq: number; warning?: true }
  | { kind: 'bash'; key: RowKey; seq: number }
  | { kind: 'card'; key: RowKey; seq?: undefined; id: string }
  | { kind: 'title'; key: RowKey; seq?: number; topic: TopicId }
  | { kind: 'reply'; key: RowKey; seq?: number; topic: TopicId; newest: boolean }
  | { kind: 'unread'; key: RowKey; seq: number }
  | { kind: 'ending'; key: RowKey; seq?: undefined }
  | { kind: 'log'; key: RowKey; seq: number };
type Group = { title: number; reply: number; topic: TopicId };
export type View = {
  groups: readonly Group[];
  rows: readonly Row[]; sends: ReadonlyMap<string, RowKey>; index: ReadonlyMap<RowKey, number>; items: ReadonlyMap<number, WireItem>;
  messages: ReadonlyMap<number, readonly RowKey[]>; shared: ReadonlySet<number>; live: number; owners: ReadonlyMap<string, Source>;
  open: ReadonlySet<string>; work?: Work;
};
export function groupAt(view: View, at: number): Group | undefined {
  let low = 0, high = view.groups.length;
  while (low < high) { const mid = (low + high) >> 1; if (view.groups[mid].reply < at) low = mid + 1; else high = mid; }
  const group = view.groups[low];
  if (group && group.title <= at) return group;
}
export type Work = { topic?: TopicId; steps: readonly Source[] };
export type Scope = { type: 'agent' } | { type: 'root'; selection: RootSelection };
export type SendPlacement = { after: number; work: readonly Source[] };
export type Projection = {
  items: readonly WireItem[]; queue: State['queue']; placements?: ReadonlyMap<string, SendPlacement>; scope: Scope; listed: ReadonlySet<TopicId>;
  live: ReadonlySet<TopicId>; first: boolean; covered: number;
  cards: readonly Done[]; line: number | undefined; warnings: ReadonlySet<number>; open(key: RowKey): boolean; turn: number | undefined; job: boolean;
};
export type Done = Extract<Bash, { phase: 'completed' }>;
export const runKey = (source: Source) => 'r' + source.seq + (source.kind === 'block' ? '.' + source.index : '');
export const runFold = (source: Source) => 'run:' + sourceKey(source);
export const decoration = (row: Row) => row.kind === 'title' || row.kind === 'reply' || row.kind === 'unread' || row.kind === 'ending';

export function project(input: Projection): View {
  const placed = new Map<number, WireItem[]>(), pending = new Map<number, Extract<Row, { kind: 'waiting' }>>();
  const delivered = new Set<string>();
  const ended = input.cards.length ? Math.max(...input.cards.map(card => card.ended)) : undefined;
  const opened = input.turn === undefined || input.job ? undefined : openWork(input.items, input.turn, ended);
  const open = opened?.open ?? new Set<string>(), closed = new Map<number, string>(), bySeq = new Map(input.items.map(item => [item.seq, item]));
  for (const [id, placement] of input.placements ?? []) for (const source of placement.work) {
    const item = bySeq.get(source.seq);
    if (!item || source.seq > placement.after || opened?.steps.some(step => step.seq === source.seq)
      || item.kind === 'assistant' && item.blocks.some(visibleText)) continue;
    closed.set(source.seq, id);
  }
  const workAfter = new Map<string, WireItem[]>();
  for (const item of input.items) {
    const id = closed.get(item.seq);
    if (id === undefined) continue;
    const rows = workAfter.get(id);
    if (rows) rows.push(item);
    else workAfter.set(id, [item]);
  }
  const place = (id: string, item: WireItem) => {
    const after = input.placements?.get(id)?.after ?? Infinity;
    const rows = placed.get(after);
    if (rows) rows.push(item);
    else placed.set(after, [item]);
  };
  const moved = new Map<string, WireItem>();
  for (const item of input.items) if (item.kind === 'user' && item.sendId) {
    delivered.add(item.sendId);
    if (input.placements?.has(item.sendId)) moved.set(item.sendId, item);
  }
  const queue = new Map<string, Extract<Row, { kind: 'waiting' }>>();
  if (!input.job) for (const [mode, prompts] of [['steer', input.queue.steering], ['follow-up', input.queue.followUp]] as const) {
    for (const prompt of prompts) if (!delivered.has(prompt.id)) queue.set(prompt.id, { kind: 'waiting', key: keyForSend(prompt.id), prompt, mode });
  }
  for (const id of new Set([...(input.placements?.keys() ?? []), ...queue.keys()])) {
    const item = moved.get(id), waiting = queue.get(id);
    if (item) place(id, item);
    else if (waiting) {
      const seq = -pending.size - 1, { topic, text, attachments } = waiting.prompt;
      pending.set(seq, waiting);
      place(id, { seq, kind: 'user', sendId: id, topic, text, attachments, images: [], at: Infinity, revision: 0, final: true });
    }
    for (const work of workAfter.get(id) ?? []) place(id, work);
  }
  const slots = [...placed].sort(([a], [b]) => a - b);
  const display: WireItem[] = [];
  let slot = 0;
  for (const item of input.items) {
    while (slot < slots.length && slots[slot][0] < item.seq) display.push(...slots[slot++][1]);
    if (!closed.has(item.seq) && (item.kind !== 'user' || !item.sendId || !moved.has(item.sendId))) display.push(item);
  }
  while (slot < slots.length) display.push(...slots[slot++][1]);
  const filing = fileSegments(input.items, item => listedPlace(item, input.listed));
  let list: readonly WireItem[] = display, groups: { topic: TopicId; first: number; last: number }[] = [], breaks: ReadonlySet<number> = new Set<number>();
  if (input.scope.type === 'root') {
    const selection = input.scope.selection;
    const result = projectRows(display.filter(item => item.seq >= input.covered || pending.has(item.seq)), item => listedPlace(item, input.listed), item =>
      item.kind === 'annotations' ? item.reply.seq : undefined, selection, input.live, input.first ? 0 : undefined, filing);
    list = result.rows.map(item => shownInTopic(item, selection.type === 'topic' ? selection.topic : input.live));
    groups = result.groups; breaks = result.breaks;
  }
  const items = new Map(list.filter(item => !pending.has(item.seq)).map(item => [item.seq, item]));
  const bashSends = new Set(list.flatMap(item => item.kind === 'bash' && item.sendId ? [item.sendId] : []));
  const cards = input.cards.filter(card => !card.sendId || !bashSends.has(card.sendId)).sort((a, b) => a.ended - b.ended);
  const work = opened && { topic: filing.nextWork?.topic, steps: opened.steps };
  const { owners, trailing, steps } = runs(list, breaks, filing, open);
  const shownNotice = (item: WireItem) => !!noticeOf(item) && !owners.has(sourceKey({ kind: 'item', seq: item.seq })) && !open.has(sourceKey({ kind: 'item',
    seq: item.seq }));
  const newest = new Map<TopicId, number>();
  for (const group of groups) newest.set(group.topic, group.first);
  const firsts = new Map(groups.map(group => [group.first, group])), lasts = new Map(groups.map(group => [group.last, group]));
  const groupKey = (seq: number) => {
    const item = items.get(seq);
    return pending.get(seq)?.prompt.id ?? (item?.kind === 'user' ? item.sendId : undefined);
  };
  const shared = new Set([...breaks].filter(seq => !firsts.has(seq)));
  const rows: Row[] = [], ranges: Group[] = [], messages = new Map<number, RowKey[]>();
  let title = 0;
  const runRow = (owner: Source, seq: number, trailingRun = false) => {
    const sources = steps.get(sourceKey(owner));
    if (sources) rows.push({ kind: 'run', key: runKey(owner), seq, owner, steps: sources, trailing: trailingRun });
  };
  for (const item of list) {
    while (cards.length && !pending.has(item.seq) && cards[0].ended <= item.at) {
      const card = cards.shift();
      if (card) rows.push({ kind: 'card', key: card.sendId ? keyForSend(card.sendId) : 'c' + card.id, id: card.id });
    }
    if (item.kind === 'annotations' || item.kind === 'retopic') continue;
    const seq = item.seq, waiting = pending.get(seq), owning = firsts.get(seq), closing = lasts.get(seq);
    if (input.scope.type === 'root' && input.line === seq) rows.push({ kind: 'unread', key: 'new', seq });
    if (owning) {
      title = rows.length;
      const id = groupKey(seq);
      rows.push({ kind: 'title', key: id ? 'pending:' + keyForSend(id) : 'g' + seq, seq: waiting ? undefined : seq, topic: owning.topic });
    }
    const trail = trailing.get(seq), alone = trail?.owner.kind === 'item' && trail.owner.seq === seq ? trail : undefined, open = alone
      && input.open(runFold(alone.owner));
    if (alone && (alone.failed || open)) runRow(alone.owner, seq, true);
    const counted = countedMessage(item), keys: RowKey[] = [];
    if (waiting) rows.push(waiting);
    else if (item.kind === 'user') { const key = item.sendId ? keyForSend(item.sendId) : 'u' + seq; rows.push({ kind: 'user', key, seq }); keys.push(key); }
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
    else if (item.kind === 'bash') rows.push({ kind: 'bash', key: item.sendId ? keyForSend(item.sendId) : 'b' + seq, seq });
    else if (shownNotice(item)) rows.push({ kind: 'notice', key: 'n' + seq, seq });
    if (input.warnings.has(seq)) rows.push({ kind: 'notice', key: 'w' + seq, seq, warning: true });
    if (counted && keys.length) messages.set(seq, keys);
    if (closing) {
      ranges.push({ title, reply: rows.length, topic: closing.topic });
      const id = groupKey(closing.first);
      rows.push({ kind: 'reply', key: id ? 'pending:f' + id : 'f' + closing.first, seq: waiting ? undefined : seq, topic: closing.topic,
        newest: newest.get(closing.topic) === closing.first });
    }
  }
  for (const card of cards) rows.push({ kind: 'card', key: card.sendId ? keyForSend(card.sendId) : 'c' + card.id, id: card.id });
  if (!input.job) rows.push({ kind: 'ending', key: 'end' });
  const moving = new Set(list.flatMap(item => item.kind === 'assistant' && !item.final || item.kind === 'command' && item.result.type === 'compaction'
    && item.result.state.type === 'running' ? [item.seq] : []));
  if ((work || input.cards.length) && list.length) moving.add(list[list.length - 1].seq);
  let liveFrom = rows.findIndex(row => row.kind === 'card' || row.seq !== undefined && moving.has(row.seq) || row.kind === 'run' && row.steps.some(
    step => moving.has(step.seq)));
  if (liveFrom < 0) liveFrom = rows.length;
  const sends = new Map<string, RowKey>(), cardIds = new Map(input.cards.map(card => [card.id, card.sendId]));
  for (const row of rows) {
    if (decoration(row) || row.kind === 'notice' && row.warning) continue;
    if (row.kind === 'run') {
      for (const step of row.steps) { const id = items.get(step.seq)?.sendId; if (id) sends.set(id, row.key); }
    } else {
      const id = row.kind === 'waiting' ? row.prompt.id : row.kind === 'card' ? cardIds.get(row.id) : items.get(row.seq)?.sendId;
      if (id) sends.set(id, row.key);
    }
  }
  return { rows, groups: ranges, sends, index: new Map(rows.map((row, at) => [row.key, at])), items, messages, shared,
    live: liveFrom, owners, open, ...(work ? { work } : {}) };
}
