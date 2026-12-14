import type { Row, RowKey, View } from './rows.ts';

export type Height = { px: number; exact: boolean; lead?: number; trail?: number };
export type Layout = { tops: Float64Array; heights: Float64Array; total: number };
export type Spacing = { block: number; compact: number; title: number; unread: number; afterUnread: number; reply: number };

const lineRow = (row: Row) => row.kind === 'run' || row.kind === 'notice' || row.kind === 'bash' || row.kind === 'card' || row.kind === 'ending'
  && row.seq !== undefined;
const blockRow = (row: Row | undefined) => !!row && row.kind !== 'title' && row.kind !== 'reply' && !(row.kind === 'ending' && row.seq === undefined);

export function gap(view: View, at: number, spacing: Spacing, open: (row: Row) => boolean, edges: (row: Row) => { lead: number; trail: number } = () =>
  ({ lead: 0, trail: 0 })): number {
  const rows = view.rows, above = rows[at - 1], below = rows[at];
  const top = (index: number) => {
    const row = rows[index];
    if (row.kind === 'title') return rows[0].seq === row.seq ? 0 : rows[index - 1]?.kind === 'unread' && rows[index - 1].seq === row.seq
      ? spacing.afterUnread : spacing.title;
    return row.kind === 'unread' ? spacing.unread : row.kind === 'reply' ? spacing.reply : 0;
  };
  const bottom = (index: number) => {
    const row = rows[index];
    if (row.kind === 'title' || row.kind === 'reply') return 0;
    if (!blockRow(row)) return spacing.block;
    let next = index + 1;
    while (next < rows.length && (rows[next].kind === 'title' || rows[next].kind === 'reply')) next++;
    const after = rows[next];
    return lineRow(row) && blockRow(after) && after && lineRow(after) && !open(row) ? spacing.compact : spacing.block;
  };
  const after = above && Math.max(bottom(at - 1), edges(above).trail), before = below && Math.max(top(at), edges(below).lead);
  if (after === undefined) return before ?? 0;
  if (before === undefined || !below) return after;
  if (above.seq !== undefined && above.seq === below.seq) return Math.max(after, before);
  return after + (above.kind === 'reply' && below.seq !== undefined && view.shared.has(below.seq) ? spacing.title : 0) + before;
}

export function arrange(view: View, heights: ReadonlyMap<RowKey, Height>, estimate: (row: Row) => number, spacing: Spacing, open: (row: Row) =>
  boolean): Layout {
  const count = view.rows.length, tops = new Float64Array(count), sizes = new Float64Array(count);
  const edges = (row: Row) => { const height = heights.get(row.key); return { lead: height?.lead ?? 0, trail: height?.trail ?? 0 }; };
  let y = 0;
  for (let at = 0; at < count; at++) {
    const row = view.rows[at], { lead, trail } = edges(row);
    sizes[at] = heights.get(row.key)?.px ?? estimate(row);
    tops[at] = y + gap(view, at, spacing, open, edges) - lead;
    y = tops[at] + sizes[at] - trail;
  }
  return { tops, heights: sizes, total: Math.ceil(y + gap(view, count, spacing, open, edges)) };
}

export function rowAt(layout: Layout, y: number): number {
  let low = 0, high = layout.tops.length;
  while (low < high) { const middle = (low + high) >> 1; if (layout.tops[middle] <= y) low = middle + 1; else high = middle; }
  return low - 1;
}

export function span(layout: Layout, top: number, viewport: number, over: number): [number, number] {
  const count = layout.tops.length;
  let low = 0, high = count;
  while (low < high) { const middle = (low + high) >> 1; if (layout.tops[middle] + layout.heights[middle] > top - over) high = middle; else low = middle + 1; }
  const first = Math.min(low, count - 1);
  return [first, Math.max(first, rowAt(layout, top + viewport + over))];
}
