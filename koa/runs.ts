import type { Block, WireItem } from './koa-records.ts';
import type { TopicId } from './records.ts';

export type Placed = { kind: WireItem['kind']; topic?: TopicId; stop?: string; error?: string; blocks?: readonly Block[]; inbound?: { form: string }; filed?: readonly TopicId[] };
export const listedPlace = <T extends Placed>(place: T, listed: ReadonlySet<TopicId>): T => (place.kind === 'job' || place.kind === 'agent') && place.topic && !listed.has(place.topic) ? { ...place, topic: undefined } : place;
export const isInput = (place: Placed) => place.kind === 'user' || place.kind === 'agent' && !place.topic && (place.inbound?.form === 'message' || place.inbound?.form === 'steer');
export const isMessage = (place: Placed) => isInput(place) || place.kind === 'assistant' && !!place.topic && !!place.blocks?.some(visibleText);
export const isWork = (place: Placed) => !place.topic && (place.kind === 'assistant' || place.kind === 'job' || place.kind === 'agent' && !isInput(place));
export function segmentEdges<T>(items: readonly T[], placed: (item: T) => Placed, index: number): T[] {
  const edges: T[] = [];
  for (let at = index - 1; at >= 0; at--) { const row = items[at]; if (row !== undefined && isMessage(placed(row))) { edges.push(row); break; } }
  let ended = false;
  for (let at = index + 1; at < items.length; at++) {
    const row = items[at];
    if (row === undefined) continue;
    const place = placed(row);
    if (isMessage(place)) { edges.push(row); ended = true; if (place.kind !== 'assistant') break; }
    else if (ended && isWork(place)) break;
  }
  return edges;
}
export function fileSegments<T extends { seq: number }>(items: Iterable<T>, placed: (item: T) => Placed): Map<number, readonly TopicId[]> {
  const filing = new Map<number, readonly TopicId[]>();
  let pending: number[] = [], posts: TopicId[] | undefined, start: TopicId | undefined;
  const close = () => { if (!posts && start) for (const seq of pending) filing.set(seq, [start]); pending = []; posts = undefined; };
  for (const item of items) {
    const place = placed(item);
    if (isInput(place)) { close(); start = place.topic; if (!place.topic) pending.push(item.seq); }
    else if (place.kind === 'assistant' && place.topic) {
      if (!place.blocks?.some(visibleText)) continue;
      if (!posts) { posts = []; for (const seq of pending) filing.set(seq, posts); pending = []; }
      if (!posts.includes(place.topic)) posts.push(place.topic);
    } else if (isWork(place)) { if (posts) { start = posts.at(-1); posts = undefined; } pending.push(item.seq); }
  }
  return filing;
}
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
export function selectTopicRows<T extends { seq: number }>(items: Iterable<T>, given: (item: T) => Placed, reply: (item: T) => number | undefined, topic: TopicId, since?: number, filing?: Map<number, readonly TopicId[]>): T[] {
  const rows = [...items], segments = filing ?? fileSegments(rows, given), placed = (item: T): Placed => ({ ...given(item), filed: segments.get(item.seq) }), own = new Set(rows.filter(item => placeInTopic(placed(item), topic) === 'own').map(item => item.seq));
  const first = rows.find(item => own.has(item.seq))?.seq, floor = first === undefined ? since : since === undefined ? first : Math.min(first, since);
  return rows.filter(item => {
    const target = reply(item);
    if (target !== undefined) return own.has(target);
    const place = placeInTopic(placed(item), topic);
    return place === 'own' || place === 'wide' && floor !== undefined && item.seq >= floor;
  });
}
const isRunNotice = (item: WireItem) => item.kind === 'assistant' ? !!item.error : item.kind === 'notify' || item.kind === 'notice' || item.kind === 'summary' || item.kind === 'command';
export type Source = { kind: 'item'; seq: number } | { kind: 'block'; seq: number; index: number };
type RunPart = { kind: 'step' | 'notice'; source: Source } | { kind: 'boundary' };
type RunTail = { owner: Source };
type OwnerItem = { sources: Map<string, Source>; tail?: RunTail };
export type RunContext = { items: (seq: number) => WireItem | undefined; previous(seq: number): number | undefined; next(seq: number): number | undefined; owners: Map<number, OwnerItem> };
export function shownInTopic(item: WireItem, topic: TopicId): WireItem {
  if (item.kind !== 'assistant') return item;
  const hidden = (block: Block) => block.type === 'tool' && block.post?.type === 'topic' && block.post.topic === topic && (block.state.type === 'pending' || block.state.type === 'running' || block.state.type === 'done' && !block.state.error);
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
function ownersAt(context: RunContext, seq: number): OwnerItem {
  const known = context.owners.get(seq);
  if (known) return known;
  const pending: { seq: number; parts: RunPart[] }[] = [];
  let tail: RunTail | undefined;
  for (let at: number | undefined = seq; at !== undefined; at = context.previous(at)) {
    const cached = context.owners.get(at);
    if (cached) { tail = cached.tail; break; }
    const parts = runParts(context.items(at));
    pending.push({ seq: at, parts });
    if (parts[0]?.kind === 'boundary') break;
  }
  let result: OwnerItem = { sources: new Map() };
  for (const item of pending.reverse()) {
    const sources = new Map<string, Source>();
    for (const part of item.parts) {
      if (part.kind === 'boundary') { tail = undefined; continue; }
      if (part.kind === 'notice' && !tail) continue;
      const owner = tail?.owner ?? part.source;
      sources.set(sourceKey(part.source), owner); tail = { owner };
    }
    result = { sources, tail }; context.owners.set(item.seq, result);
  }
  return result;
}
export function runOf(context: RunContext, source: Source): Source | undefined {
  return ownersAt(context, source.seq).sources.get(sourceKey(source));
}
export function runOwner(context: RunContext, source: Source): Source {
  return runOf(context, source) ?? source;
}
export function invalidateRuns(context: RunContext, seq: number): number {
  let last = seq;
  for (let at: number | undefined = seq; at !== undefined; at = context.next(at)) {
    const item = context.items(at);
    if (!item) break;
    const previous = context.owners.get(at);
    context.owners.delete(at);
    const current = ownersAt(context, at);
    last = at;
    if (previous && (!previous.tail && !current.tail || previous.tail && current.tail && sourceKey(previous.tail.owner) === sourceKey(current.tail.owner))) break;
    if (at > seq && runParts(item).some(part => part.kind === 'boundary')) break;
  }
  return last;
}


export const countedMessage = (item: WireItem | undefined) => item?.kind === 'user' ? !!(item.text.trim() || item.images.length || item.attachments.length) : item?.kind === 'assistant' && item.blocks.some(visibleText);
