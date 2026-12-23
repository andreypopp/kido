import { countedMessage, failedBlock, hasRunStep, mergePostBuckets, visibleText } from './runs.ts';
import { through, type Block, type WireItem } from './koa-records.ts';
import { keys, setKey, type Order } from './seq-index.ts';

import type { TopicId } from './records.ts';

export function canonicalItem(item: WireItem, aliases: ReadonlyMap<TopicId, TopicId>): WireItem {
  if (!aliases.size) return item;
  switch (item.kind) {
    case 'work': {
      if ('topic' in item && item.topic && aliases.has(item.topic)) return { ...item, topic: aliases.get(item.topic) };
      if (!('posts' in item) || !item.posts?.some(post => aliases.has(post.topic))) return item;
      return { ...item, posts: mergePostBuckets(item.posts, topic => aliases.get(topic) ?? topic) };
    }
    case 'user': case 'assistant': case 'agent': case 'job': case 'notice': case 'bash': case 'notify': case 'command': {
      const topic = item.topic && aliases.get(item.topic);
      const blocks = item.kind === 'assistant' && item.blocks.some(block => block.type === 'tool' && block.post?.type === 'topic' && aliases.has(block.post.topic)) ? item.blocks.map(block => { const topic = block.type === 'tool' && block.post?.type === 'topic' ? aliases.get(block.post.topic) : undefined; return topic ? { ...block, post: { type: 'topic' as const, topic } } : block; }) : undefined;
      return topic || blocks ? { ...item, ...(topic ? { topic } : {}), ...(blocks ? { blocks } : {}) } : item;
    }
    default: return item;
  }
}

export function canonicalize(store: Store, aliases: ReadonlyMap<TopicId, TopicId>): void {
  for (const item of store.items.values()) {
    const next = canonicalItem(item, aliases);
    if (next !== item) putItem(store, next, true);
  }
}

type Annotations = Extract<WireItem, { kind: 'annotations' }>;
export type Store = {
  epoch: string; items: Map<number, WireItem>; annotations: Map<number, Map<number, Annotations>>; floor: number | undefined;
  shape: number; changed: Set<number>; shapes: Map<number, string>; sorted: WireItem[] | undefined; after: number; ranges: number[]; loaded: Order;
};
export const createStore = (epoch = ''): Store => ({ epoch, items: new Map(), annotations: new Map(), floor: undefined, shape: 0, changed: new Set(),
  shapes: new Map(), sorted: undefined, after: -1, ranges: [], loaded: {} });

function shapeOf(item: WireItem): string {
  switch (item.kind) {
    case 'work': return JSON.stringify(item);
    case 'assistant': return [item.kind, item.topic, item.post && item.at, item.final, item.stop, item.ended, !!item.error,
      ...item.blocks.map(block => block.type === 'tool'
      ? ['tool', block.state.type, block.started, block.ended, block.durationMs, failedBlock(block), block.post && JSON.stringify(block.post)].join(':')
      : block.type + ':' + (block.type === 'text'
        ? visibleText(block) : !!block.text.trim() + ':' + !!block.redacted + ':' + (block.ended !== undefined)))].join('|');
    case 'user': return [item.kind, item.topic, item.sendId, countedMessage(item)].join('|');
    case 'command': return [item.kind, item.result.type, item.result.type === 'compaction' ? item.result.state.type : ''].join('|');
    case 'agent': return [item.kind, item.topic, item.inbound.form, item.starts, item.movable].join('|');
    case 'job': case 'notice': return [item.kind, item.topic, item.starts].join('|');
    case 'annotations': return item.kind + '|' + item.reply.seq;
    case 'retopic': return item.kind + '|' + item.topic + '|' + JSON.stringify(item.ranges);
    default: return [item.kind, 'topic' in item ? item.topic : undefined].join('|');
  }
}

function afterRange(store: Store, seq: number): number {
  let low = 0, high = store.ranges.length;
  while (low < high) { const mid = (low + high) >> 1; if (store.ranges[mid] <= seq) low = mid + 1; else high = mid; }
  return low;
}
function containing(store: Store, seq: number): WireItem | undefined {
  const item = store.items.get(store.ranges[afterRange(store, seq) - 1]);
  if (item && through(item) >= seq) return item;
}

function sealed(item: WireItem): boolean {
  return item.final && (item.kind === 'work' || !hasRunStep(item));
}

export function putItem(store: Store, item: WireItem, canonical = false): WireItem | undefined {
  const previous = store.items.get(item.seq);
  if (item.kind === 'work' && (!Number.isSafeInteger(item.through) || item.through < item.seq)) return previous;
  const shape = shapeOf(item);
  if (!canonical && previous && (previous.revision >= item.revision || through(previous) > through(item))) return previous;
  if (!previous && containing(store, item.seq)) return;
  if (item.kind === 'work') {
    const index = afterRange(store, item.seq), end = afterRange(store, item.through);
    const last = index < end ? store.items.get(store.ranges[end - 1]) : undefined;
    if (last && through(last) > item.through) return previous;
    const from = store.ranges[index - 1] === item.seq ? index - 1 : index;
    if (from !== end - 1 || store.ranges[from] !== item.seq) store.ranges.splice(from, end - from, item.seq);
    const first = (previous ? through(previous) : item.seq) + 1;
    for (const seq of [...keys(store.loaded, first, item.through + 1)]) {
      store.sorted = undefined;
      store.items.delete(seq); setKey(store.loaded, seq, undefined);
      store.shapes.delete(seq); store.changed.add(seq); store.shape++;
    }
    if (item.seq <= store.after && store.after < item.through) store.after = item.through;
  }
  if (!previous) {
    const last = store.sorted?.at(-1);
    if (store.sorted && (!last || item.seq > last.seq)) store.sorted.push(item);
    else store.sorted = undefined;
  }
  else if (store.sorted) {
    let low = 0, high = store.sorted.length;
    while (low < high) { const middle = (low + high) >> 1; if (store.sorted[middle].seq < item.seq) low = middle + 1; else high = middle; }
    store.sorted[low] = item;
  }
  if (!previous) setKey(store.loaded, item.seq, 0);
  store.items.set(item.seq, item);
  if (!sealed(item) && item.seq >= (store.floor ?? 0)) store.after = Math.min(store.after, item.seq - 1);
  for (let next = store.items.get(store.after + 1); next && sealed(next); next = store.items.get(store.after + 1)) store.after = through(next);
  store.changed.add(item.seq);
  if (store.shapes.get(item.seq) !== shape) { store.shapes.set(item.seq, shape); store.shape++; }
  if (item.kind === 'annotations' && item.annotations.length) {
    let blocks = store.annotations.get(item.reply.seq);
    if (!blocks) { blocks = new Map(); store.annotations.set(item.reply.seq, blocks); }
    const known = blocks.get(item.reply.block);
    if (!known || known.seq < item.seq) { blocks.set(item.reply.block, item); store.changed.add(item.reply.seq); }
  }
  return previous;
}

export function installStore(store: Store, epoch: string, rows: readonly WireItem[]) {
  const floor = rows.length ? rows.reduce((first, item) => Math.min(first, item.seq), Infinity) : undefined;
  Object.assign(store, createStore(epoch), { shape: store.shape + 1, floor, after: (floor ?? 0) - 1 });
  for (const item of rows) putItem(store, item);
}

export function retopic(store: Store, item: Extract<WireItem, { kind: 'retopic' }>) {
  for (const [seq, row] of store.items) {
    if (!item.ranges.some(([first, last]) => seq >= first && seq <= last)) continue;
    switch (row.kind) {
      case 'user': case 'assistant': case 'agent': case 'job': case 'notice': case 'bash': putItem(store, { ...row, topic: item.topic }, true); break;
      case 'work': if (row.role === 'start') putItem(store, { ...row, topic: item.topic }, true); break;
    }
  }
}

export type ItemPatch = { type: 'patch'; seq: number; baseRevision: number; revision: number; blocks: ({ index: number; block: Block } | { index: number; suffix: string })[]; final: boolean; stop: string; error: string; ended?: number };

export function patchStore(store: Store, record: ItemPatch): { type: 'applied'; item: WireItem; previous: WireItem } | { type: 'stale' | 'missing' | 'gap' } {
  const current = store.items.get(record.seq);
  if (!current) return { type: containing(store, record.seq)?.kind === 'work' ? 'stale' : 'missing' };
  if (current.kind === 'work') return { type: 'stale' };
  if (current.kind !== 'assistant') return { type: 'gap' };
  if (record.revision <= current.revision) return { type: 'stale' };
  if (record.baseRevision !== current.revision) return { type: 'gap' };
  const item = { ...current, blocks: current.blocks.slice(), revision: record.revision, final: record.final, stop: record.stop, error: record.error,
    ended: record.ended };
  for (const change of record.blocks) {
    if ('block' in change) item.blocks[change.index] = change.block;
    else { const block = item.blocks[change.index]; if (block.type !== 'tool') item.blocks[change.index] = { ...block, text: block.text + change.suffix }; }
  }
  putItem(store, item);
  return { type: 'applied', item, previous: current };
}

export function sorted(store: Store): readonly WireItem[] {
  return store.sorted ??= [...store.items.values()].sort((a, b) => a.seq - b.seq);
}
