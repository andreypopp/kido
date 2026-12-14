import type { Block, WireItem } from './koa-records.ts';
import type { RootSelection, TopicId } from './records.ts';

export type Placed = { kind: WireItem['kind']; topic?: TopicId; stop?: string; error?: string; final?: boolean; blocks?: readonly Block[]; inbound?: { form: string }; filed?: readonly TopicId[] };
export const listedPlace = <T extends Placed>(place: T, listed: ReadonlySet<TopicId>): T => (place.kind === 'job' || place.kind === 'agent') && place.topic && !listed.has(place.topic) ? { ...place, topic: undefined } : place;
export const isInput = (place: Placed) => place.kind === 'user' || place.kind === 'agent' && !place.topic && (place.inbound?.form === 'message' || place.inbound?.form === 'steer');
export const isMessage = (place: Placed) => isInput(place) || place.kind === 'assistant' && !!place.topic && !!place.blocks?.some(visibleText);
export const isWork = (place: Placed) => !place.topic && (place.kind === 'assistant' || place.kind === 'job' || place.kind === 'agent' && !isInput(place));
type Edge = { seq: number; topic?: TopicId };
type Segment = { start?: Edge; span?: { first: Edge; last: Edge }; tailFrom?: number; end: { type: 'open' } | { type: 'input'; message: Edge } | { type: 'posts'; messages: [Edge, ...Edge[]] } };
export function segmentContext(segment: Segment | undefined): readonly number[] {
  if (!segment) return [];
  const edges = [...(segment.start ? [segment.start] : []), ...(segment.span ? [segment.span.first, segment.span.last] : []), ...(segment.end.type === 'posts' ? segment.end.messages : segment.end.type === 'input' ? [segment.end.message] : [])];
  const seqs = new Set(edges.map(edge => edge.seq));
  if (segment.tailFrom !== undefined && segment.span) for (let seq = segment.span.first.seq; seq <= segment.span.last.seq; seq++) seqs.add(seq);
  return [...seqs];
}
export type Filing = { segments: Map<number, Segment>; folded: Map<number, Segment>; nextWork?: Edge };
export function fileSegments<T extends { seq: number }>(items: Iterable<T>, placed: (item: T) => Placed): Filing {
  const filing = new Map<number, Segment>(), folded = new Map<number, Segment>();
  let segment: Segment = { end: { type: 'open' } }, closed: Segment | undefined, trailing: number[] = [];
  for (const item of items) {
    const place = placed(item), edge = { seq: item.seq, topic: place.topic };
    if (isInput(place)) {
      if (segment.end.type === 'open') segment.end = { type: 'input', message: edge };
      segment = { start: edge, end: { type: 'open' } };
      closed = undefined; trailing = [];
      if (!place.topic) filing.set(item.seq, segment);
    } else if (place.kind === 'assistant' && place.topic) {
      if (!place.blocks?.some(visibleText)) continue;
      if (segment.end.type === 'posts') segment.end.messages.push(edge);
      else segment.end = { type: 'posts', messages: [edge] };
    } else if (isWork(place)) {
      if (segment.end.type === 'posts') { closed = segment; trailing = []; segment = { start: segment.end.messages.at(-1), end: { type: 'open' } }; }
      segment.span = { first: segment.span?.first ?? edge, last: edge };
      filing.set(item.seq, segment);
      if (closed) trailing.push(item.seq);
      if (closed?.end.type === 'posts' && place.kind === 'assistant' && place.final && place.stop && place.stop !== 'toolUse') {
        closed.tailFrom ??= trailing[0];
        closed.span = { first: closed.span?.first ?? segment.span.first, last: edge };
        for (const seq of trailing) filing.set(seq, closed);
        folded.set(closed.end.messages[closed.end.messages.length - 1].seq, closed);
        segment = closed; closed = undefined; trailing = [];
      }
    }
  }
  return { segments: filing, folded, nextWork: segment.end.type === 'posts' ? segment.end.messages.at(-1) : segment.start };
}
export const segmentTopics = (segment: Segment | undefined): readonly TopicId[] | undefined => segment?.end.type === 'posts' ? [...new Set(segment.end.messages.flatMap(edge => edge.topic ? [edge.topic] : []))] : segment?.end.type === 'input' && segment.start?.topic ? [segment.start.topic] : undefined;
export function placeInTopic(item: Placed, topic: TopicId, fresh = false): 'own' | 'wide' | 'none' {
  if (fresh && item.kind !== 'notify' && item.kind !== 'command') return 'none';
  switch (item.kind) {
    case 'assistant': case 'user': case 'agent': case 'job': { const topics = item.topic ? [item.topic] : item.filed; return topics ? topics.includes(topic) ? 'own' : 'none' : 'wide'; }
    case 'notice': return 'wide';
    case 'bash': return item.topic ? item.topic === topic ? 'own' : 'none' : 'wide';
    case 'notify': case 'command': return item.topic ? item.topic === topic ? 'own' : 'none' : 'wide';
    case 'summary': return 'wide';
    case 'retopic': case 'annotations': return 'none';
  }
}
export function selectTopicRows<T extends { seq: number }>(items: Iterable<T>, given: (item: T) => Placed, reply: (item: T) => number | undefined, topic: TopicId, since?: number, filing?: Filing): T[] {
  const rows = [...items], segments = (filing ?? fileSegments(rows, given)).segments, topics = new Map<Segment, readonly TopicId[] | undefined>();
  const placed = (item: T): Placed => {
    const segment = segments.get(item.seq);
    if (segment && !topics.has(segment)) topics.set(segment, segmentTopics(segment));
    return { ...given(item), filed: segment && topics.get(segment) };
  };
  const own = new Set(rows.filter(item => placeInTopic(placed(item), topic) === 'own').map(item => item.seq));
  const first = rows.findIndex(item => own.has(item.seq));
  return rows.filter((item, at) => {
    const target = reply(item);
    if (target !== undefined) return own.has(target);
    const place = placeInTopic(placed(item), topic);
    return place === 'own' || place === 'wide' && (first >= 0 && at >= first || since !== undefined && item.seq >= since);
  });
}
export function projectRows<T extends { seq: number }>(items: Iterable<T>, given: (item: T) => Placed, reply: (item: T) => number | undefined, selection: RootSelection, live: ReadonlySet<TopicId>, since?: number, filing?: Filing): { rows: T[]; groups: { topic: TopicId; first: number; last: number }[]; breaks: Set<number> } {
  const source = [...items], filed = filing ?? fileSegments(source, given), segments = filed.segments;
  if (selection.type === 'topic') return { rows: selectTopicRows(source, given, reply, selection.topic, since, filed), groups: [], breaks: new Set() };
  const rows: T[] = [], groups: { topic: TopicId; first: number; last: number }[] = [], selected = new Set<number>(), breaks = new Set<number>();
  let group: (typeof groups)[number] | undefined;
  let stretch: { topic: TopicId; seqs: number[]; message: boolean } | undefined;
  const flush = () => {
    if (!stretch) return;
    if (stretch.message) {
      group = { topic: stretch.topic, first: stretch.seqs[0], last: stretch.seqs[stretch.seqs.length - 1] };
      groups.push(group); breaks.add(group.first);
    } else if (group) group.last = stretch.seqs[stretch.seqs.length - 1];
    else for (const seq of stretch.seqs) breaks.add(seq);
    stretch = undefined;
  };
  for (const item of source) {
    const place = given(item);
    if (place.kind === 'retopic') continue;
    if (place.kind === 'annotations') { const target = reply(item); if (target !== undefined && selected.has(target)) rows.push(item); continue; }
    const segment = segments.get(item.seq);
    const topic = segment ? segment.end.type === 'posts' ? segment.end.messages[0].topic : segment.start?.topic : place.topic;
    if (topic && !live.has(topic)) continue;
    rows.push(item); selected.add(item.seq);
    if (segment?.tailFrom !== undefined && item.seq >= segment.tailFrom) continue;
    if (!topic && (place.kind === 'notify' || place.kind === 'notice' || place.kind === 'summary' || place.kind === 'command') && (group || stretch)) continue;
    if (stretch && stretch.topic !== topic) flush();
    if (!topic) { group = undefined; breaks.add(item.seq); }
    else {
      stretch ??= { topic, seqs: [], message: false };
      stretch.seqs.push(item.seq); stretch.message ||= isMessage(place);
    }
  }
  flush();
  return { rows, groups, breaks };
}
const isRunNotice = (item: WireItem) => item.kind === 'assistant' ? !!item.error : item.kind === 'notify' || item.kind === 'notice' || item.kind === 'summary' || item.kind === 'command';
export type Source = { kind: 'item'; seq: number } | { kind: 'block'; seq: number; index: number };
type RunPart = { kind: 'step' | 'notice'; source: Source } | { kind: 'boundary' };
export function shownInTopic<T extends { kind: WireItem['kind']; blocks?: readonly Block[] }>(item: T, topic: TopicId | ReadonlySet<TopicId>): T {
  if (item.kind !== 'assistant' || !item.blocks) return item;
  const hidden = (block: Block) => block.type === 'tool' && block.post?.type === 'topic' && (typeof topic === 'string' ? block.post.topic === topic : topic.has(block.post.topic)) && (block.state.type === 'pending' || block.state.type === 'running' || block.state.type === 'done' && !block.state.error);
  return item.blocks.some(hidden) ? { ...item, blocks: item.blocks.map(block => hidden(block) ? { type: 'text', text: '' } : block) } : item;
}
export const visibleText = (block: Block) => block.type === 'text' && block.text.trim() !== '';
export const sourceKey = (source: Source) => source.seq + ':' + (source.kind === 'block' ? source.index : 'item');
export function runParts(item: WireItem | undefined): RunPart[] {
  if (item?.kind === 'annotations' || item?.kind === 'retopic') return [];
  if (!item) return [{ kind: 'boundary' }];
  const notice = isRunNotice(item) ? [{ kind: 'notice' as const, source: { kind: 'item' as const, seq: item.seq } }] : [];
  switch (item.kind) {
    case 'assistant': return [...item.blocks.flatMap((block, index): RunPart[] => block.type === 'text' ? visibleText(block) ? [{ kind: 'boundary' }] : [] : (block.type === 'output' || block.type === 'thinking' && !block.redacted) && !block.text.trim() && (item.final || block.ended !== undefined) ? [] : [{ kind: 'step', source: { kind: 'block', seq: item.seq, index } }]), ...notice];
    case 'agent': case 'job': return [{ kind: 'step', source: { kind: 'item', seq: item.seq } }];
    default: return notice.length ? notice : [{ kind: 'boundary' }];
  }
}
export type Trailing = { owner: Source; failed: boolean };
export type Runs = { owners: Map<string, Source>; trailing: Map<number, Trailing>; steps: Map<string, Source[]> };
export function liveSource(item: WireItem, source: Source): boolean {
  if (item.kind === 'command') return item.result.type === 'compaction' && item.result.state.type === 'running';
  if (item.kind !== 'assistant' || source.kind !== 'block' || item.stop === 'aborted') return false;
  const block = item.blocks[source.index];
  return block.type === 'tool' ? block.state.type === 'running' || block.state.type === 'pending' : block.type !== 'text' && !item.final && block.ended === undefined;
}
const endOf = (item: WireItem, source: Source) => { const block = item.kind === 'assistant' && source.kind === 'block' ? item.blocks[source.index] : undefined;
  return block && block.type !== 'text' ? block.ended ?? (block.type === 'tool' && block.started !== undefined && block.durationMs !== undefined
    ? block.started + block.durationMs : item.at) : item.at; };
export type Open = { steps: Source[]; open: ReadonlySet<string> };
export function openWork(items: readonly WireItem[], from: number, closedAt?: number): Open {
  const live: Source[] = [];
  let suffix: { item: WireItem; source: Source }[] = [];
  for (const item of items) {
    if (item.seq < from) continue;
    for (const part of runParts(item)) {
      if (part.kind === 'boundary') { live.push(...suffix.filter(step => liveSource(step.item, step.source)).map(step => step.source)); suffix = []; }
      else if (part.kind === 'step' || suffix.length || liveSource(item, part.source)) suffix.push({ item, source: part.source });
    }
  }
  const open = suffix.filter(step => closedAt === undefined || liveSource(step.item, step.source) || endOf(step.item, step.source) > closedAt)
    .map(step => step.source);
  return { steps: [...live, ...open], open: new Set(open.map(sourceKey)) };
}
export function runs(list: readonly WireItem[], breaks: ReadonlySet<number>, filing?: Filing, open: ReadonlySet<string> = new Set()): Runs {
  const owners = new Map<string, Source>(), trailing = new Map<number, Trailing>(), order: (Source | undefined)[] = [];
  let tail: Source | undefined;
  for (const item of list) {
    if (breaks.has(item.seq)) tail = undefined;
    for (const part of runParts(item)) {
      if (part.kind !== 'boundary' && open.has(sourceKey(part.source))) {
        if (part.kind === 'step') { owners.set(sourceKey(part.source), tail ?? part.source); tail ??= part.source; }
        continue;
      }
      order.push(part.kind === 'boundary' ? undefined : part.source);
      if (part.kind === 'boundary') { tail = undefined; continue; }
      if (part.kind === 'notice' && !tail) continue;
      const owner = tail ?? part.source;
      owners.set(sourceKey(part.source), owner); tail = owner;
    }
  }
  if (filing) {
    const ordered = list.some((item, index) => index > 0 && list[index - 1].seq > item.seq) ? list.toSorted((a, b) => a.seq - b.seq) : list;
    trail(ordered, filing, owners, trailing, open);
  }
  for (const [key, owner] of owners) { let next = owner; for (let hop = 0; hop < 8; hop++) { const folded = owners.get(sourceKey(next));
    if (!folded || sourceKey(folded) === sourceKey(next)) break; next = folded; } if (next !== owner) owners.set(key, next); }
  const steps = new Map<string, Source[]>();
  for (const source of order) {
    const owner = source && owners.get(sourceKey(source));
    if (!source || !owner) continue;
    const known = steps.get(sourceKey(owner));
    if (known) known.push(source); else steps.set(sourceKey(owner), [source]);
  }
  return { owners, trailing, steps };
}
const failedPart = (item: WireItem, source: Source) => item.kind === 'assistant' && (source.kind === 'item' ? !!item.error : (block => block.type === 'tool'
  && block.state.type === 'done' && !!block.state.error)(item.blocks[source.index]));
function trail(list: readonly WireItem[], filing: Filing, owners: Map<string, Source>, trailing: Map<number, Trailing>, open: ReadonlySet<string>) {
  const from = (seq: number) => { let low = 0, high = list.length; while (low < high) { const middle = (low + high) >> 1; if (list[middle].seq < seq) low = middle + 1; else high = middle; } return low; };
  const closed = (item: WireItem) => runParts(item).flatMap(part => part.kind === 'boundary' || open.has(sourceKey(part.source)) ? [] : [part.source]);
  for (const [post, segment] of filing.folded) {
    if (!segment.span || segment.tailFrom === undefined) continue;
    let owner: Source | undefined, failed = false, hasTail = false;
    for (let at = from(segment.span.first.seq); at < list.length && list[at].seq <= segment.span.last.seq; at++) {
      const item = list[at], sources = closed(item);
      if (item.seq < segment.tailFrom) { for (const source of sources) owner = owners.get(sourceKey(source)) ?? owner; continue; }
      hasTail ||= sources.length > 0;
      if (sources.some(source => failedPart(item, source))) failed = true;
    }
    if (hasTail) trailing.set(post, { owner: owner ?? { kind: 'item', seq: post }, failed });
  }
  for (const item of list) {
    const segment = filing.segments.get(item.seq);
    if (segment?.tailFrom === undefined || item.seq < segment.tailFrom || segment.end.type !== 'posts') continue;
    const run = trailing.get(segment.end.messages[segment.end.messages.length - 1].seq);
    for (const source of closed(item)) { if (run) owners.set(sourceKey(source), run.owner); else owners.delete(sourceKey(source)); }
  }
}

export const countedMessage = (item: WireItem | undefined) => item?.kind === 'user' ? !!(item.text.trim() || item.images.length || item.attachments.length) : item?.kind === 'assistant' && item.blocks.some(visibleText);
