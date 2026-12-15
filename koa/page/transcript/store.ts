import { countedMessage, visibleText } from '../../runs.ts';
import type { Patch, WireItem } from '../../koa-records.ts';

type Annotations = Extract<WireItem, { kind: 'annotations' }>;
export type Store = {
  epoch: string; items: Map<number, WireItem>; annotations: Map<number, Map<number, Annotations>>; floor: number | undefined;
  shape: number; changed: Set<number>; shapes: Map<number, string>; sorted: WireItem[] | undefined; after: number;
};
export const createStore = (epoch = ''): Store => ({ epoch, items: new Map(), annotations: new Map(), floor: undefined, shape: 0, changed: new Set(),
  shapes: new Map(), sorted: undefined, after: -1 });

function shapeOf(item: WireItem): string {
  switch (item.kind) {
    case 'assistant': return [item.kind, item.topic, item.final, item.stop, !!item.error, ...item.blocks.map(block => block.type === 'tool'
      ? 'tool:' + block.state.type + (block.state.type === 'done' && block.state.error ? '!' : '') + (block.post ? ':' + JSON.stringify(block.post) : '')
      : block.type + ':' + (block.type === 'text'
        ? visibleText(block) : !!block.text.trim() + ':' + !!block.redacted + ':' + (block.ended !== undefined)))].join('|');
    case 'user': return [item.kind, item.topic, item.sendId, countedMessage(item)].join('|');
    case 'command': return [item.kind, item.result.type, item.result.type === 'compaction' ? item.result.state.type : ''].join('|');
    case 'agent': return [item.kind, item.topic, item.inbound.form].join('|');
    case 'annotations': return item.kind + '|' + item.reply.seq;
    case 'retopic': return item.kind + '|' + item.topic + '|' + JSON.stringify(item.ranges);
    default: return [item.kind, 'topic' in item ? item.topic : undefined].join('|');
  }
}

export function putItem(store: Store, item: WireItem): WireItem | undefined {
  const previous = store.items.get(item.seq), shape = shapeOf(item);
  if (!previous) store.sorted = undefined;
  else if (store.sorted) {
    let low = 0, high = store.sorted.length;
    while (low < high) { const middle = (low + high) >> 1; if (store.sorted[middle].seq < item.seq) low = middle + 1; else high = middle; }
    store.sorted[low] = item;
  }
  store.items.set(item.seq, item);
  if (!item.final && item.seq >= (store.floor ?? 0)) store.after = Math.min(store.after, item.seq - 1);
  while (store.items.get(store.after + 1)?.final) store.after++;
  store.changed.add(item.seq);
  if (store.shapes.get(item.seq) !== shape) { store.shapes.set(item.seq, shape); store.shape++; }
  if (item.kind === 'annotations') {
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
      case 'user': case 'assistant': case 'agent': case 'job': case 'notice': case 'bash': putItem(store, { ...row, topic: item.topic });
    }
  }
}

export function patchStore(store: Store, record: Patch): { type: 'applied'; item: WireItem; previous: WireItem } | { type: 'stale' | 'missing' | 'gap' } {
  const current = store.items.get(record.seq);
  if (!current) return { type: 'missing' };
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
