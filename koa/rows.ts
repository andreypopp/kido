import { selectTopicRows, fileSegments, filingRole, shownInTopic, runs, openWork, sourceKey, visibleText, countedMessage,
  isInput, firstRunPart, runParts, summarize, postTopic,
  type Filing, type Open, type Source } from './runs.ts';
import { noticeOf } from './steps.ts';
import { through, type Bash, type Ref, type RowScope, type State, type Summary, type QueuedPrompt, type WireItem } from './koa-records.ts';
import type { TopicId } from './records.ts';

export type RowKey = string;
export type RunSummary = Pick<Summary, 'failed' | 'aborted'> & (
  { span?: Summary['span']; elapsed?: never } | { span?: never; elapsed: number });
export const keyForSend = (id: string) => 's' + id;
export const userKey = (seq: number, sendId?: string) => sendId ? keyForSend(sendId) : 'u' + seq;
export const noticeKey = (seq: number) => 'n' + seq;
export const textKey = (seq: number, block: number) => 't' + seq + '.' + block;
export const replyKey = (topic: TopicId) => 'reply:' + topic;
type Preview = { topic: TopicId; type: 'user' | 'read' | 'unread' };
export type Row =
  | { kind: 'user'; key: RowKey; seq: number; preview?: Preview }
  | (LocalSend & { key: RowKey; seq?: undefined; preview?: Preview })
  | { kind: 'text'; key: RowKey; seq: number; index: number; preview?: Preview }
  | { kind: 'run'; key: RowKey; seq: number; owner: Source; steps: readonly Source[]; summary: RunSummary; refs: readonly Ref[]; merged?: readonly RunRow[]; tailOf?: number }
  | { kind: 'notice'; key: RowKey; seq: number; warning?: true }
  | { kind: 'bash'; key: RowKey; seq: number }
  | { kind: 'card'; key: RowKey; seq?: undefined; id: string; sendId?: string }
  | { kind: 'title'; key: RowKey; seq?: undefined; topic: TopicId; unread: number }
  | { kind: 'reply'; key: RowKey; seq?: undefined; topic: TopicId }
  | { kind: 'unread'; key: RowKey; seq: number }
  | { kind: 'ending'; key: RowKey; seq?: undefined }
  | { kind: 'log'; key: RowKey; seq: number };
export type RunRow = Extract<Row, { kind: 'run' }>;
type ThreadRange = { title: number; reply: number; topic: TopicId };
export function movingItem(item: Input): boolean {
  return item.kind === 'assistant' && !item.final || item.kind === 'command' && item.result.type === 'compaction' && item.result.state.type === 'running';
}
export function rowIsMoving(row: Row, moving: ReadonlySet<number>): boolean {
  return row.seq !== undefined && moving.has(row.seq) || row.kind === 'run' && row.steps.some(step => moving.has(step.seq));
}
export type View = {
  threads?: readonly ThreadRange[];
  rows: readonly Row[]; sends: ReadonlyMap<string, RowKey>; index: ReadonlyMap<RowKey, number>; items: ReadonlyMap<number, WireItem>;
  messages: ReadonlyMap<number, readonly RowKey[]>; live: number; owners: ReadonlyMap<string, Source>;
  open: ReadonlySet<string>; moving: ReadonlySet<number>; work?: Work; otherLive?: number;
};
type Work = { topic?: TopicId; steps: readonly Source[] };
export type InboxTopic = { id: TopicId; unread: number };
type Scope = RowScope
  | { type: 'inbox'; topics: readonly InboxTopic[]; unread(item: WireItem): boolean; waiting: Set<string> };
type Waiting = { kind: 'waiting'; prompt: QueuedPrompt; mode: 'steer' | 'follow-up' };
type LocalSend = { kind: 'local-user'; prompt: QueuedPrompt; at: number } | Waiting;
export type SendPlacement = { after: number; work: readonly Source[]; local?: LocalSend };
export type Projection = {
  items: readonly WireItem[]; filing?: Filing; open?(closedAt: number | undefined): Open; queue: State['queue']; placements?: ReadonlyMap<string, SendPlacement>; scope: Scope;
  first: boolean; covered: number;
  cards: readonly Done[]; line: number | undefined; warnings: ReadonlySet<number>; heldSend?: string; trackLive?: boolean; wideFrom?: number;
  turn: number | undefined; job: boolean;
};
export type Done = Extract<Bash, { phase: 'completed' }>;
export const runKey = (source: Source) => 'r' + source.seq + (source.kind === 'block' ? '.' + source.index : '');
export const runFold = (key: RowKey) => 'run:' + (key.includes('.') ? key.slice(1).replace('.', ':') : key.slice(1) + ':item');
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
export const decoration = (row: { kind: Row['kind'] | 'warning' }): row is { kind: 'title' | 'reply' | 'unread' | 'ending' } =>
  row.kind === 'title' || row.kind === 'reply' || row.kind === 'unread' || row.kind === 'ending';

export function lastWorkTopic(items: readonly WireItem[]) {
  let joined: TopicId | undefined;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index], topic = 'topic' in item ? item.topic : undefined;
    switch (filingRole(item).type) {
      case 'input': case 'post': return topic ?? joined;
      case 'joins': joined = topic; break;
    }
  }
  return joined;
}

function refsOf(items: ReadonlyMap<number, WireItem>, sources: readonly Source[]): Ref[] {
  return [...new Map(sources.flatMap(source => {
    const ref = sourceRef(items.get(source.seq), source); return ref ? [[refKey(ref), ref] as const] : [];
  })).values()];
}

export function runSends(items: ReadonlyMap<number, WireItem>, steps: readonly Source[]): Set<string> {
  const sends = new Set<string>();
  for (const step of steps) {
    const item = items.get(step.seq);
    if (item && 'sendId' in item && item.sendId) sends.add(item.sendId);
  }
  return sends;
}

export function mergeRuns(rows: readonly [RunRow, ...RunRow[]], items: ReadonlyMap<number, WireItem>, positions: ReadonlyMap<number, number>): RunRow {
  const [first] = rows;
  if (rows.length === 1) return first;
  const spans = rows.flatMap(row => row.summary.span ?? []).sort((a, b) => a.start - b.start);
  let elapsed = 0, end = -Infinity;
  for (const span of spans) {
    elapsed += Math.max(0, span.end - Math.max(end, span.start));
    end = Math.max(end, span.end);
  }
  const sources = rows.flatMap(row => row.steps).sort((a, b) => (positions.get(a.seq) ?? 0) - (positions.get(b.seq) ?? 0)
    || (a.kind === 'block' ? a.index : Infinity) - (b.kind === 'block' ? b.index : Infinity));
  return { ...first, steps: sources, refs: refsOf(items, sources), merged: rows, summary: { ...(spans.length && { elapsed }),
    failed: rows.some(row => row.summary.failed), aborted: rows.some(row => row.summary.aborted) } };
}

type Input = WireItem | { kind: 'user'; seq: number; topic?: TopicId; local: LocalSend };

export function queuedRows(queue: State['queue'], delivered: ReadonlySet<string>): Map<string, Waiting> {
  const waiting = new Map<string, Waiting>();
  for (const [mode, prompts] of [['steer', queue.steering], ['follow-up', queue.followUp]] as const) {
    for (const prompt of prompts) if (!delivered.has(prompt.id)) waiting.set(prompt.id, { kind: 'waiting', prompt, mode });
  }
  return waiting;
}

export function threadCandidates(display: readonly Input[], topics: readonly TopicId[], unread: (item: WireItem) => boolean,
  queue: ReadonlyMap<string, Waiting>, waiting: ReadonlySet<string> = new Set(queue.keys())) {
  type User = Extract<WireItem, { kind: 'user' }>;
  type Post = Extract<WireItem, { kind: 'assistant' }>;
  type PostAt = { item: Post; at: number };
  type Thread = { user?: { item: User; at: number }; last?: PostAt; unread: PostAt[]; waiting: Waiting[] };
  const threads = new Map<TopicId, Thread>(topics.map(topic => [topic, { unread: [], waiting: [] }]));
  for (const [at, item] of display.entries()) {
    if (item.kind === 'user') {
      const thread = item.topic && threads.get(item.topic);
      if (thread) {
        if ('local' in item) { if (item.local.kind === 'waiting' && queue.has(item.local.prompt.id)) thread.waiting.push(item.local); }
        else if (!item.sendId || !waiting.has(item.sendId)) thread.user = { item, at };
      }
    } else if (item.kind === 'assistant') {
      const topic = postTopic(item), thread = topic && threads.get(topic);
      if (!thread) continue;
      thread.last = { item, at };
      if (unread(item)) thread.unread.push(thread.last);
    }
  }
  return threads;
}

function projectInbox(input: Projection, scope: Extract<Scope, { type: 'inbox' }>, display: readonly Input[], queue: ReadonlyMap<string, Waiting>): View {
  for (const id of queue.keys()) scope.waiting.add(id);
  const threads = threadCandidates(display, scope.topics.map(topic => topic.id), scope.unread, queue, scope.waiting);
  const rows: Row[] = [], items = new Map<number, WireItem>(), messages = new Map<number, RowKey[]>(), sends = new Map<string, RowKey>();
  const ranges: ThreadRange[] = [];
  for (const mark of scope.topics) {
    const topic = mark.id, thread = threads.get(topic);
    if (!thread) continue;
    const { user, last, unread, waiting } = thread, title = rows.length;
    rows.push({ kind: 'title', key: 'title:' + topic, topic, unread: mark.unread });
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
    live: rows.length, owners: new Map(), open: new Set(), moving: new Set(),
    work: input.turn === undefined ? undefined : { topic: lastWorkTopic(input.items), steps: [] } };
}

export function project(input: Projection): View {
  const placed = new Map<number, Input[]>();
  let slotId = -1;
  const delivered = new Set<string>();
  const cardsHere = input.heldSend === undefined ? input.cards : input.cards.filter(card => card.sendId !== input.heldSend);
  const ended = cardsHere.length ? Math.max(...cardsHere.map(card => card.ended)) : undefined;
  const opened = input.turn === undefined || input.job || input.scope.type === 'inbox' ? undefined : input.open?.(ended) ?? openWork(input.items, input.turn, ended);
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
  const queue = input.job ? new Map<string, Waiting>() : queuedRows(input.queue, delivered);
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
  if (scope.type === 'inbox') return projectInbox(input, scope, display, queue);
  const filing = input.filing ?? fileSegments(input.items);
  const work = opened && { topic: filing.nextWork?.topic, steps: opened.steps };
  let list: readonly Input[] = display;
  if (scope.type === 'topic') {
    list = selectTopicRows(display.filter(item => 'local' in item || through(item) >= input.covered), item =>
      item.kind === 'annotations' ? item.reply.seq : undefined, scope.topic, input.first ? 0 : input.wideFrom, filing)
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
  const unloaded = new Set<number>(), runBreaks = new Set<number>();
  let previous: Section | undefined, afterLocal = false;
  for (const item of list) {
    if ('local' in item) { afterLocal = true; continue; }
    if (afterLocal) { runBreaks.add(item.seq); afterLocal = false; }
    const current = sections.get(item.seq);
    if (current && previous) {
      if (current.island !== previous.island) { unloaded.add(item.seq); runBreaks.add(item.seq); }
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
  const mergedOwners = new Map<string, Source>();
  let adjacent: RunRow[] = [];
  const flushRuns = () => {
    const [first, ...rest] = adjacent;
    if (!first) return;
    for (const row of rest) mergedOwners.set(sourceKey(row.owner), first.owner);
    rows.push(mergeRuns([first, ...rest], items, positions));
    adjacent = [];
  };
  const push = (row: Row) => { flushRuns(); rows.push(row); };
  const runRow = (owner: Source, seq: number, tailOf?: number) => {
    const sources = steps.get(sourceKey(owner));
    if (!sources) return;
    const summary = summarize(seq => items.get(seq), sources), last = sources.at(-1), at = last && positions.get(last.seq);
    if (summary.span && sources.every(source => source.kind === 'item' && firstRunPart(items.get(source.seq))?.kind === 'aside')) {
      summary.span = { start: summary.span.start, end: summary.span.start };
    } else if (summary.span && last && at !== undefined) {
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
    adjacent.push({ kind: 'run', key: runKey(placed), seq, owner: placed, steps: sources, refs: refsOf(items, sources), summary, ...(tailOf !== undefined && { tailOf }) });
  };
  for (const item of list) {
    while (cards.length && !('local' in item) && cards[0].ended <= item.at) {
      const card = cards.shift();
      if (card) push({ kind: 'card', key: card.sendId ? keyForSend(card.sendId) : 'c' + card.id, id: card.id, sendId: card.sendId });
    }
    if (unloaded.has(item.seq)) flushRuns();
    if (item.kind === 'annotations' || item.kind === 'retopic') continue;
    const seq = item.seq, local = 'local' in item;
    if (scope.type === 'topic' && input.line === seq) push({ kind: 'unread', key: 'new', seq });
    const tail = trailing.get(seq);
    if (tail?.kind === 'item' && tail.seq === seq) runRow(tail, seq, seq);
    const text = (index: number) => {
      const key = textKey(seq, index);
      push({ kind: 'text', key, seq, index });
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
      if (shownNotice(item)) push({ kind: 'notice', key: noticeKey(seq), seq });
    } else if (item.kind === 'work') {
      if (item.role === 'mixed') for (const part of item.parts) {
        if (part.type === 'text') text(part.index);
        else addRun({ kind: 'block', seq, index: part.index });
      } else for (const part of runParts(item)) if (part.kind === 'step') addRun(part.source);
      if (shownNotice(item)) push({ kind: 'notice', key: noticeKey(seq), seq });
    } else if (item.kind === 'agent' || item.kind === 'job') { addRun({ kind: 'item', seq }); }
    else if (item.kind === 'bash') push({ kind: 'bash', key: item.sendId ? keyForSend(item.sendId) : 'b' + seq, seq });
    else {
      const part = firstRunPart(item);
      if (part?.kind === 'aside') addRun(part.source);
      else if (shownNotice(item)) push({ kind: 'notice', key: noticeKey(seq), seq });
    }
    if (input.warnings.has(seq)) push({ kind: 'notice', key: 'w' + seq, seq, warning: true });
    if (counted && keys.length) messages.set(seq, keys);
  }
  for (const card of cards) push({ kind: 'card', key: card.sendId ? keyForSend(card.sendId) : 'c' + card.id, id: card.id, sendId: card.sendId });
  if (!input.job) push({ kind: 'ending', key: 'end' });
  flushRuns();
  for (const [key, owner] of owners) {
    const merged = mergedOwners.get(sourceKey(owner));
    if (merged) owners.set(key, merged);
  }
  const moving = new Set(list.filter(movingItem).map(item => item.seq));
  const tail = list.at(-1), last = work || cardsHere.length ? tail : undefined;
  const liveAt = (moving: ReadonlySet<number>, last: Input | undefined) => {
    const local = last && 'local' in last && last.local.kind === 'local-user' ? keyForSend(last.local.prompt.id) : undefined;
    const at = rows.findIndex(row => row.kind === 'card' || row.key === local || rowIsMoving(row, moving));
    return at < 0 ? rows.length : at;
  };
  let otherLive: number | undefined;
  if (input.trackLive) {
    const alternate = !work || cardsHere.length ? tail : undefined;
    otherLive = alternate && !('local' in alternate) ? liveAt(new Set([...moving, alternate.seq]), alternate) : liveAt(moving, alternate);
  }
  if (last && !('local' in last)) moving.add(last.seq);
  const liveFrom = liveAt(moving, last);
  const sendId = (item: WireItem | undefined) => item && 'sendId' in item ? item.sendId : undefined;
  const sends = new Map<string, RowKey>();
  for (const row of rows) {
    if (decoration(row) || row.kind === 'notice' && row.warning) continue;
    if (row.kind === 'run') {
      for (const id of runSends(items, row.steps)) sends.set(id, row.key);
    } else {
      const id = row.kind === 'waiting' || row.kind === 'local-user' ? row.prompt.id : row.kind === 'card' ? row.sendId
        : sendId(items.get(row.seq));
      if (id) sends.set(id, row.key);
    }
  }
  return { rows, sends, index: new Map(rows.map((row, at) => [row.key, at])), items, messages,
    live: liveFrom, owners, open, moving, ...(work ? { work } : {}), otherLive };
}
