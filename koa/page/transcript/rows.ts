import { selectTopicRows, fileSegments, filingRole, listedPlace, shownInTopic, runs, openWork, sourceKey, visibleText, countedMessage,
  isInput, runParts, summarize,
  type Source } from '../../runs.ts';
import { noticeOf } from '../steps.ts';
import { through, type Bash, type Ref, type State, type Summary, type QueuedPrompt, type WireItem } from '../../koa-records.ts';
import type { TopicId } from '../../records.ts';
import { postTopic } from './unread.ts';

export type RowKey = string;
export type RunSummary = Pick<Summary, 'failed' | 'aborted'> & (
  { span?: Summary['span']; elapsed?: never } | { span?: never; elapsed: number });
const keyForSend = (id: string) => 's' + id;
export const userKey = (seq: number, sendId?: string) => sendId ? keyForSend(sendId) : 'u' + seq;
export const textKey = (seq: number, block: number) => 't' + seq + '.' + block;
export const replyKey = (topic: TopicId) => 'reply:' + topic;
type Preview = { topic: TopicId; type: 'user' | 'read' | 'unread' };
export type Row =
  | { kind: 'user'; key: RowKey; seq: number; preview?: Preview }
  | (LocalSend & { key: RowKey; seq?: undefined; preview?: Preview })
  | { kind: 'text'; key: RowKey; seq: number; index: number; preview?: Preview; trail?: { open: boolean; kept?: true; refs: readonly Ref[] } }
  | { kind: 'run'; key: RowKey; seq: number; owner: Source; steps: readonly Source[]; summary: RunSummary; refs: readonly Ref[]; trailing: boolean }
  | { kind: 'notice'; key: RowKey; seq: number; warning?: true }
  | { kind: 'bash'; key: RowKey; seq: number }
  | { kind: 'card'; key: RowKey; seq?: undefined; id: string }
  | { kind: 'title'; key: RowKey; seq?: undefined; topic: TopicId; at?: number; unread: number }
  | { kind: 'reply'; key: RowKey; seq?: undefined; topic: TopicId }
  | { kind: 'unread'; key: RowKey; seq: number }
  | { kind: 'ending'; key: RowKey; seq?: undefined }
  | { kind: 'log'; key: RowKey; seq: number };
type ThreadRange = { title: number; reply: number; topic: TopicId };
export function threadAt(view: View, index: number): ThreadRange | undefined {
  const ranges = view.threads;
  if (!ranges) return;
  let low = 0, high = ranges.length;
  while (low < high) { const mid = (low + high) >> 1; if (ranges[mid].reply < index) low = mid + 1; else high = mid; }
  const range = ranges[low];
  if (range && range.title <= index) return range;
}
export type View = {
  threads?: readonly ThreadRange[];
  rows: readonly Row[]; sends: ReadonlyMap<string, RowKey>; index: ReadonlyMap<RowKey, number>; items: ReadonlyMap<number, WireItem>;
  messages: ReadonlyMap<number, readonly RowKey[]>; live: number; owners: ReadonlyMap<string, Source>;
  open: ReadonlySet<string>; work?: Work;
};
type Work = { topic?: TopicId; steps: readonly Source[] };
export type InboxTopic = { id: TopicId; at?: number; unread: number };
type Scope = { type: 'agent' } | { type: 'topic'; topic: TopicId }
  | { type: 'inbox'; topics: readonly InboxTopic[]; unread(item: WireItem): boolean; waiting: Set<string> };
type LocalSend = { kind: 'local-user'; prompt: QueuedPrompt; at: number }
  | { kind: 'waiting'; prompt: QueuedPrompt; mode: 'steer' | 'follow-up' };
export type SendPlacement = { after: number; work: readonly Source[]; local?: LocalSend };
export type Projection = {
  items: readonly WireItem[]; queue: State['queue']; placements?: ReadonlyMap<string, SendPlacement>; scope: Scope; listed: ReadonlySet<TopicId>;
  first: boolean; covered: number;
  cards: readonly Done[]; line: number | undefined; warnings: ReadonlySet<number>; heldSend?: string;
  open(key: RowKey, refs?: readonly Ref[]): boolean; turn: number | undefined; job: boolean;
};
export type Done = Extract<Bash, { phase: 'completed' }>;
export const runKey = (source: Source) => 'r' + source.seq + (source.kind === 'block' ? '.' + source.index : '');
export const runFold = (source: Source) => 'run:' + sourceKey(source);
export const refKey = (ref: Ref) => ref.seq + ':' + ref.revision + ':' + (ref.part ?? 'all');
export function sourceRef(item: WireItem | undefined, source: Source): Ref | undefined {
  if (item?.kind === 'digest') return { seq: item.seq, revision: item.revision };
  if (item?.kind === 'work') {
    if (item.role === 'mixed' && source.kind !== 'block') return;
    return { seq: item.seq, revision: item.revision, ...(item.role === 'mixed' && source.kind === 'block' && { part: source.index }) };
  }
}
export function indexedProse(item: WireItem | undefined, index: number): string | undefined {
  if (item?.kind === 'assistant') { const block = item.blocks[index]; return block?.type === 'text' ? block.text : undefined; }
  if (item?.kind === 'work' && item.role === 'mixed') {
    const part = item.parts.find(part => part.index === index); return part?.type === 'text' ? part.text : undefined;
  }
}
export const decoration = (row: Row) => row.kind === 'title' || row.kind === 'reply' || row.kind === 'unread' || row.kind === 'ending';

export function lastWorkTopic(items: readonly WireItem[], listed: ReadonlySet<TopicId>) {
  const latest = items.findLast(item => { const role = filingRole(listedPlace(item, listed)); return role.type === 'input' || role.type === 'post'; });
  const place = latest && listedPlace(latest, listed);
  return place && 'topic' in place ? place.topic : undefined;
}

export function project(input: Projection): View {
  type Input = WireItem | { kind: 'user'; seq: number; topic?: TopicId; local: LocalSend };
  const placed = new Map<number, Input[]>();
  let slotId = -1;
  const delivered = new Set<string>();
  const cardsHere = input.heldSend === undefined ? input.cards : input.cards.filter(card => card.sendId !== input.heldSend);
  const ended = cardsHere.length ? Math.max(...cardsHere.map(card => card.ended)) : undefined;
  const opened = input.turn === undefined || input.job || input.scope.type === 'inbox' ? undefined : openWork(input.items, input.turn, ended);
  const open = opened?.open ?? new Set<string>(), closed = new Map<number, string>(), bySeq = new Map(input.items.map(item => [item.seq, item]));
  for (const [id, placement] of input.placements ?? []) if (id !== input.heldSend) for (const source of placement.work) {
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
  const place = (id: string, item: Input) => {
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
  const queue = new Map<string, LocalSend>();
  if (!input.job) for (const [mode, prompts] of [['steer', input.queue.steering], ['follow-up', input.queue.followUp]] as const) {
    for (const prompt of prompts) if (!delivered.has(prompt.id)) queue.set(prompt.id, { kind: 'waiting', prompt, mode });
  }
  for (const id of new Set([...(input.placements?.keys() ?? []), ...queue.keys()])) {
    if (id === input.heldSend) continue;
    const item = moved.get(id), local = queue.get(id) ?? input.placements?.get(id)?.local;
    if (item) place(id, item);
    else if (local) place(id, { seq: slotId--, kind: 'user', topic: local.prompt.topic, local });
    for (const work of workAfter.get(id) ?? []) place(id, work);
  }
  const slots = [...placed].sort(([a], [b]) => a - b);
  const display: Input[] = [];
  let slot = 0;
  for (const item of input.items) {
    while (slot < slots.length && slots[slot][0] < item.seq) display.push(...slots[slot++][1]);
    if (input.heldSend !== undefined && 'sendId' in item && item.sendId === input.heldSend) continue;
    if (!closed.has(item.seq) && (item.kind !== 'user' || !item.sendId || !moved.has(item.sendId))) display.push(item);
  }
  while (slot < slots.length) display.push(...slots[slot++][1]);
  const scope = input.scope;
  if (scope.type === 'inbox') {
    for (const id of queue.keys()) scope.waiting.add(id);
    type User = Extract<WireItem, { kind: 'user' }>;
    type Post = Extract<WireItem, { kind: 'assistant' }>;
    type PostAt = { item: Post; at: number };
    type Thread = { user?: { item: User; at: number }; last?: PostAt; unread: PostAt[]; waiting: LocalSend[] };
    const threads = new Map<TopicId, Thread>(scope.topics.map(topic => [topic.id, { unread: [], waiting: [] }]));
    for (const [at, item] of display.entries()) {
      if (item.kind === 'user') {
        const thread = item.topic && threads.get(item.topic);
        if (thread) {
          if ('local' in item) { if (item.local.kind === 'waiting' && queue.has(item.local.prompt.id)) thread.waiting.push(item.local); }
          else if (!item.sendId || !scope.waiting.has(item.sendId)) thread.user = { item, at };
        }
      } else if (item.kind === 'assistant') {
        const topic = postTopic(item), thread = topic && threads.get(topic);
        if (!thread) continue;
        thread.last = { item, at };
        if (scope.unread(item)) thread.unread.push({ item, at });
      }
    }
    const rows: Row[] = [], items = new Map<number, WireItem>(), messages = new Map<number, RowKey[]>(), sends = new Map<string, RowKey>();
    const ranges: ThreadRange[] = [];
    for (const mark of scope.topics) {
      const topic = mark.id, thread = threads.get(topic);
      if (!thread) continue;
      const { user, last, unread, waiting } = thread, title = rows.length;
      let at = mark.at;
      for (const time of [user?.item.at, last?.item.at]) if (time !== undefined && (at === undefined || time > at)) at = time;
      rows.push({ kind: 'title', key: 'title:' + topic, topic, at, unread: mark.unread });
      const posts = unread.length ? unread : last && (!user || last.at > user.at) ? [last] : [];
      for (const { item } of [...posts, ...(user ? [user] : [])].sort((a, b) => a.at - b.at)) {
        const seq = item.seq, type = item.kind === 'user' ? 'user' : scope.unread(item) ? 'unread' : 'read';
        const preview: Preview = { topic, type };
        items.set(seq, item);
        if (item.kind === 'user') {
          const key = userKey(seq, item.sendId);
          rows.push({ kind: 'user', key, seq, preview }); messages.set(seq, [key]);
          if (item.sendId) sends.set(item.sendId, key);
        } else {
          const keys: RowKey[] = [];
          for (const [index, block] of item.blocks.entries()) if (visibleText(block)) {
            const key = textKey(seq, index);
            rows.push({ kind: 'text', key, seq, index, preview }); keys.push(key);
          }
          messages.set(seq, keys);
        }
      }
      for (const local of waiting) {
        const id = local.prompt.id, key = keyForSend(id);
        rows.push({ ...local, key, preview: { topic, type: 'user' } }); sends.set(id, key);
      }
      ranges.push({ title, reply: rows.length, topic });
      rows.push({ kind: 'reply', key: replyKey(topic), topic });
    }
    return { rows, threads: ranges, items, messages, sends, index: new Map(rows.map((row, at) => [row.key, at])),
      live: rows.length, owners: new Map(), open,
      work: input.turn === undefined ? undefined : { topic: lastWorkTopic(input.items, input.listed), steps: [] } };
  }
  const filing = fileSegments(input.items, item => listedPlace(item, input.listed));
  const work = opened && { topic: filing.nextWork?.topic, steps: opened.steps };
  let list: readonly Input[] = display;
  if (scope.type === 'topic') {
    list = selectTopicRows(display.filter(item => 'local' in item || through(item) >= input.covered), item => listedPlace(item, input.listed), item =>
      item.kind === 'annotations' ? item.reply.seq : undefined, scope.topic, input.first ? 0 : undefined, filing)
      .map(item => 'local' in item ? item : shownInTopic(item, scope.topic));
  }
  const wire = list.filter((item): item is WireItem => !('local' in item));
  const items = new Map(wire.map(item => [item.seq, item]));
  const bashSends = new Set(list.flatMap(item => item.kind === 'bash' && item.sendId ? [item.sendId] : []));
  const cards = cardsHere.filter(card => !card.sendId || !bashSends.has(card.sendId)).sort((a, b) => a.ended - b.ended);
  type Section = { island: number; hiddenInput: number | undefined };
  const sections = new Map<number, Section>();
  let island = 0, loaded = -1, hiddenInput: number | undefined;
  for (const item of input.items) {
    if (input.scope.type === 'agent' && item.seq > loaded + 1) island++;
    if (!items.has(item.seq) && isInput(item)) hiddenInput = item.seq;
    sections.set(item.seq, { island, hiddenInput }); loaded = through(item);
  }
  const gaps = new Set<number>(), runBreaks = new Set<number>();
  let previous: Section | undefined, afterLocal = false;
  for (const item of list) {
    if ('local' in item) { afterLocal = true; continue; }
    if (afterLocal) { runBreaks.add(item.seq); afterLocal = false; }
    const current = sections.get(item.seq);
    if (current && previous) {
      if (current.island !== previous.island) { gaps.add(item.seq); runBreaks.add(item.seq); }
      if (current.hiddenInput !== previous.hiddenInput) runBreaks.add(item.seq);
    }
    previous = current ?? previous;
    if (isInput(item)) runBreaks.add(item.seq);
  }
  const { owners: filedOwners, trailing, steps } = runs(wire, runBreaks, filing, open);
  const normalized = new Map<string, Source>();
  const normalize = (source: Source): Source => {
    if (source.kind === 'item') return source;
    const key = sourceKey(source), known = normalized.get(key);
    if (known) return known;
    const item = items.get(source.seq);
    const start = item?.kind === 'assistant' ? item.blocks.findLastIndex((block, index) => index < source.index && visibleText(block)) + 1 : source.index;
    const owner: Source = start ? { ...source, index: start } : { kind: 'item', seq: source.seq };
    normalized.set(key, owner); return owner;
  };
  const owners = new Map([...filedOwners].map(([key, source]) => [key, normalize(source)]));
  const shownNotice = (item: WireItem) => !!noticeOf(item) && !owners.has(sourceKey({ kind: 'item', seq: item.seq })) && !open.has(sourceKey({ kind: 'item',
    seq: item.seq }));
  const rows: Row[] = [], messages = new Map<number, RowKey[]>();
  const positions = new Map(list.map((item, index) => [item.seq, index]));
  const refsOf = (sources: readonly Source[]) => [...new Map(sources.flatMap(source => {
    const ref = sourceRef(items.get(source.seq), source); return ref ? [[refKey(ref), ref] as const] : [];
  })).values()];
  const mergedOwners = new Map<string, Source>();
  let adjacent: Extract<Row, { kind: 'run' }>[] = [];
  const flushRuns = () => {
    if (!adjacent.length) return;
    const first = adjacent[0];
    if (adjacent.length === 1) rows.push(first);
    else {
      const spans = adjacent.flatMap(row => row.summary.span ?? []).sort((a, b) => a.start - b.start);
      let elapsed = 0, end = -Infinity;
      for (const span of spans) {
        elapsed += Math.max(0, span.end - Math.max(end, span.start));
        end = Math.max(end, span.end);
      }
      for (const row of adjacent.slice(1)) mergedOwners.set(sourceKey(row.owner), first.owner);
      const sources = adjacent.flatMap(row => row.steps).sort((a, b) => (positions.get(a.seq) ?? 0) - (positions.get(b.seq) ?? 0)
        || (a.kind === 'block' ? a.index : Infinity) - (b.kind === 'block' ? b.index : Infinity));
      rows.push({ ...first, steps: sources, refs: refsOf(sources), summary: { ...(spans.length && { elapsed }),
        failed: adjacent.some(row => row.summary.failed), aborted: adjacent.some(row => row.summary.aborted) } });
    }
    adjacent = [];
  };
  const push = (row: Row) => { flushRuns(); rows.push(row); };
  const runRow = (owner: Source, seq: number, trailingRun = false) => {
    const sources = steps.get(sourceKey(owner));
    if (!sources) return;
    const summary = summarize(seq => items.get(seq), sources), last = sources.at(-1), at = last && positions.get(last.seq);
    if (summary.span && last && at !== undefined) {
      summary.span = { ...summary.span };
      const filed = sources.findLast(source => filing.segments.has(source.seq));
      const segment = filed && filing.segments.get(filed.seq);
      const closingPost = segment?.end.type === 'posts' ? segment.end.messages[0].seq : undefined;
      const tail = list[at];
      if ('ended' in tail && tail.ended !== undefined) summary.span.end = Math.max(summary.span.end, tail.ended);
      const proseAfter = last.kind === 'block' && (tail.kind === 'assistant' && tail.blocks.some((block, index) => index > last.index && visibleText(block))
        || tail.kind === 'work' && tail.role === 'mixed' && tail.parts.some(part => part.index > last.index && part.type === 'text'));
      if (!proseAfter) for (let i = at + 1; i < list.length; i++) {
        const item = list[i], next = filing.segments.get(item.seq);
        if ('local' in item || runBreaks.has(item.seq) || next && next !== segment) break;
        if (item.kind === 'assistant' && item.post) {
          if (item.seq === closingPost && summary.span.start !== summary.span.end) summary.span.end = Math.max(summary.span.end, item.at);
          break;
        }
        if (runParts(item).some(part => part.kind === 'boundary' || filedOwners.get(sourceKey(part.source)) !== owner)) break;
        if ('ended' in item && item.ended !== undefined) summary.span.end = Math.max(summary.span.end, item.ended);
      }
    }
    const placed = normalize(owner);
    const row = { kind: 'run' as const, key: runKey(placed), seq, owner: placed, steps: sources, refs: refsOf(sources), summary, trailing: trailingRun };
    if (trailingRun) push(row);
    else adjacent.push(row);
  };
  for (const item of list) {
    while (cards.length && !('local' in item) && cards[0].ended <= item.at) {
      const card = cards.shift();
      if (card) push({ kind: 'card', key: card.sendId ? keyForSend(card.sendId) : 'c' + card.id, id: card.id });
    }
    if (gaps.has(item.seq)) flushRuns();
    if (item.kind === 'annotations' || item.kind === 'retopic') continue;
    const seq = item.seq, local = 'local' in item;
    if (scope.type === 'topic' && input.line === seq) push({ kind: 'unread', key: 'new', seq });
    const trail = trailing.get(seq), alone = trail?.owner.kind === 'item' && trail.owner.seq === seq ? trail : undefined;
    const refs = alone ? refsOf(steps.get(sourceKey(alone.owner)) ?? []) : [];
    const open = alone && input.open(runFold(alone.owner), refs), kept = alone && !open && input.open(runFold(alone.owner));
    if (alone && (alone.failed || open)) runRow(alone.owner, seq, true);
    const text = (index: number) => {
      const key = textKey(seq, index);
      push({ kind: 'text', key, seq, index, ...(alone && !alone.failed && !keys.length
        ? { trail: { open: !!open, refs, ...(kept && { kept: true as const }) } } : {}) });
      keys.push(key);
    };
    const addRun = (source: Source) => {
      const owner = filedOwners.get(sourceKey(source));
      if (owner && sourceKey(owner) === sourceKey(source)) runRow(owner, seq);
    };
    const counted = !local && countedMessage(item), keys: RowKey[] = [];
    if (local) push({ ...item.local, key: keyForSend(item.local.prompt.id) });
    else if (item.kind === 'user') { const key = userKey(seq, item.sendId); push({ kind: 'user', key, seq }); keys.push(key); }
    else if (item.kind === 'assistant') {
      item.blocks.forEach((block, index) => {
        const source: Source = { kind: 'block', seq, index };
        if (block.type === 'text') { if (visibleText(block)) text(index); }
        else addRun(source);
      });
      if (shownNotice(item)) push({ kind: 'notice', key: 'n' + seq, seq });
    } else if (item.kind === 'work') {
      if (item.role === 'mixed') for (const part of item.parts) {
        if (part.type === 'text') text(part.index);
        else addRun({ kind: 'block', seq, index: part.index });
      } else for (const part of runParts(item)) if (part.kind === 'step') addRun(part.source);
      if (shownNotice(item)) push({ kind: 'notice', key: 'n' + seq, seq });
    } else if (item.kind === 'agent' || item.kind === 'job') { addRun({ kind: 'item', seq }); }
    else if (item.kind === 'bash') push({ kind: 'bash', key: item.sendId ? keyForSend(item.sendId) : 'b' + seq, seq });
    else if (shownNotice(item)) push({ kind: 'notice', key: 'n' + seq, seq });
    if (input.warnings.has(seq)) push({ kind: 'notice', key: 'w' + seq, seq, warning: true });
    if (counted && keys.length) messages.set(seq, keys);
  }
  for (const card of cards) push({ kind: 'card', key: card.sendId ? keyForSend(card.sendId) : 'c' + card.id, id: card.id });
  if (!input.job) push({ kind: 'ending', key: 'end' });
  flushRuns();
  for (const [key, owner] of owners) {
    const merged = mergedOwners.get(sourceKey(owner));
    if (merged) owners.set(key, merged);
  }
  const moving = new Set(list.flatMap(item => item.kind === 'assistant' && !item.final || item.kind === 'command' && item.result.type === 'compaction'
    && item.result.state.type === 'running' ? [item.seq] : []));
  const last = work || cardsHere.length ? list.at(-1) : undefined;
  if (last && !('local' in last)) moving.add(last.seq);
  const localLive = last && 'local' in last && last.local.kind === 'local-user' ? keyForSend(last.local.prompt.id) : undefined;
  let liveFrom = rows.findIndex(row => row.kind === 'card' || row.key === localLive || row.seq !== undefined && moving.has(row.seq)
    || row.kind === 'run' && row.steps.some(step => moving.has(step.seq)));
  if (liveFrom < 0) liveFrom = rows.length;
  const sendId = (item: WireItem | undefined) => item && 'sendId' in item ? item.sendId : undefined;
  const sends = new Map<string, RowKey>(), cardIds = new Map(input.cards.map(card => [card.id, card.sendId]));
  for (const row of rows) {
    if (decoration(row) || row.kind === 'notice' && row.warning) continue;
    if (row.kind === 'run') {
      for (const step of row.steps) { const id = sendId(items.get(step.seq)); if (id) sends.set(id, row.key); }
    } else {
      const id = row.kind === 'waiting' || row.kind === 'local-user' ? row.prompt.id : row.kind === 'card' ? cardIds.get(row.id)
        : sendId(items.get(row.seq));
      if (id) sends.set(id, row.key);
    }
  }
  return { rows, sends, index: new Map(rows.map((row, at) => [row.key, at])), items, messages,
    live: liveFrom, owners, open, ...(work ? { work } : {}) };
}
