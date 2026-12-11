import type { Block, WireItem } from './koa-records.ts';

const isRunNotice = (item: WireItem) => item.kind === 'assistant' ? !!item.error : item.kind === 'notify' || item.kind === 'notice' || item.kind === 'summary' || item.kind === 'command';
export type Source = { kind: 'item'; seq: number } | { kind: 'block'; seq: number; index: number };
type RunPart = { kind: 'step' | 'notice'; source: Source } | { kind: 'boundary' };
type RunTail = { owner: Source };
type OwnerItem = { sources: Map<string, Source>; tail?: RunTail };
export type RunContext = { items: (seq: number) => WireItem | undefined; owners: Map<number, OwnerItem> };
export const visibleText = (block: Block) => block.type === 'text' && block.text.trim() !== '';
export const sourceKey = (source: Source) => source.seq + ':' + (source.kind === 'block' ? source.index : 'item');
export function runParts(item: WireItem | undefined): RunPart[] {
  if (item?.kind === 'annotations' || item?.kind === 'retopic') return [];
  if (!item) return [{ kind: 'boundary' }];
  const notice = isRunNotice(item) ? [{ kind: 'notice' as const, source: { kind: 'item' as const, seq: item.seq } }] : [];
  switch (item.kind) {
    case 'assistant': return [...item.blocks.flatMap((block, index): RunPart[] => block.type === 'text' ? visibleText(block) ? [{ kind: 'boundary' }] : [] : [{ kind: 'step', source: { kind: 'block', seq: item.seq, index } }]), ...notice];
    case 'agent': case 'job': return [{ kind: 'step', source: { kind: 'item', seq: item.seq } }];
    default: return notice.length ? notice : [{ kind: 'boundary' }];
  }
}
function ownersAt(context: RunContext, seq: number): OwnerItem {
  const known = context.owners.get(seq);
  if (known) return known;
  const pending: { seq: number; parts: RunPart[] }[] = [];
  let tail: RunTail | undefined;
  for (let at = seq; at >= 0; at--) {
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
  for (let at = seq; ; at++) {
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
