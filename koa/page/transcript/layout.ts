import type { Row, RowKey, View } from './rows.ts';

export type Height = { px: number; exact: boolean; lead?: number; trail?: number };
export type Spacer = { before?: RowKey; px: number };
export type Layout = { tops: Float64Array; heights: Float64Array; total: number };
export type Spacing = { block: number; compact: number; title: number; reply: number; lead: number };

const lineRow = (row: Row) => row.kind === 'run' || row.kind === 'notice' || row.kind === 'bash' || row.kind === 'card';
const replyBox = (row: Row | undefined) => row?.kind === 'reply' || row?.kind === 'reply-gap';
const blockRow = (row: Row | undefined) => !!row && row.kind !== 'title' && !replyBox(row) && row.kind !== 'ending';
const flat = (row: Row | undefined) => row?.kind === 'unread';

export function gap(view: View, at: number, spacing: Spacing, open: (row: Row) => boolean, edges: (row: Row) => { lead: number; trail: number } = () =>
  ({ lead: 0, trail: 0 })): number {
  const rows = view.rows;
  let up = at - 1;
  while (flat(rows[up])) up--;
  const above = rows[up], below = rows[at];
  if (below?.kind === 'ending' || above?.kind === 'ending') return 0;
  const top = (index: number) => {
    const row = rows[index];
    if (row.kind === 'title') return up < 0 ? 0 : spacing.title;
    return replyBox(row) ? spacing.reply : 0;
  };
  const bottom = (index: number) => {
    const row = rows[index];
    if (row.kind === 'title' || replyBox(row)) return 0;
    if (!blockRow(row)) return spacing.block;
    let next = index + 1;
    while (flat(rows[next])) next++;
    while (next < rows.length && (rows[next].kind === 'title' || replyBox(rows[next]) || flat(rows[next]))) next++;
    const after = rows[next];
    return lineRow(row) && blockRow(after) && after && lineRow(after) && !open(row) ? spacing.compact : spacing.block;
  };
  const after = above && Math.max(bottom(up), edges(above).trail), before = below && Math.max(top(at), edges(below).lead);
  if (after === undefined) return before ?? 0;
  if (before === undefined || !below) return after;
  if (above.kind === 'waiting' && replyBox(below) || above.seq !== undefined && above.seq === below.seq) return Math.max(after, before);
  return after + (replyBox(above) && below.seq !== undefined && view.shared.has(below.seq) ? spacing.title : 0) + before;
}

export function arrange(view: View, heights: ReadonlyMap<RowKey, Height>, estimate: (row: Row) => number, spacing: Spacing, open: (row: Row) =>
  boolean): Layout {
  const count = view.rows.length, tops = new Float64Array(count), sizes = new Float64Array(count);
  const edges = (row: Row) => { const height = heights.get(row.key); return { lead: height?.lead ?? 0, trail: height?.trail ?? 0 }; };
  let y = 0;
  for (let at = 0; at < count; at++) {
    const row = view.rows[at];
    if (flat(row)) {
      let next = at + 1;
      while (flat(view.rows[next])) next++;
      const below = view.rows[next];
      tops[at] = view.rows.slice(0, at).every(flat) ? -spacing.lead / 2 : y + (below ? gap(view, next, spacing, open, edges) - edges(below).lead : 0) / 2;
      continue;
    }
    const { lead, trail } = edges(row);
    sizes[at] = heights.get(row.key)?.px ?? estimate(row);
    tops[at] = y + gap(view, at, spacing, open, edges) - lead;
    y = tops[at] + sizes[at] - trail;
  }
  return { tops, heights: sizes, total: Math.ceil(y + gap(view, count, spacing, open, edges)) };
}

export function removedSpans(view: View, layout: Layout, heights: ReadonlyMap<RowKey, Height>, spacing: Spacing, open: (row: Row) => boolean,
  omitted: ReadonlySet<RowKey>): number {
  const survivors = { ...view, rows: view.rows.filter(row => !omitted.has(row.key)) };
  const edges = (row: Row) => { const height = heights.get(row.key); return { lead: height?.lead ?? 0, trail: height?.trail ?? 0 }; };
  let total = 0, end = 0, kept = 0, lost = false;
  for (let at = 0; at <= view.rows.length; at++) {
    const row = view.rows[at];
    if (row && omitted.has(row.key)) { lost = true; continue; }
    if (lost) {
      const limit = row ? layout.tops[at] + edges(row).lead : layout.total;
      total += Math.max(0, limit - end - gap(survivors, kept, spacing, open, edges));
      lost = false;
    }
    if (row && !flat(row)) end = layout.tops[at] + layout.heights[at] - edges(row).trail;
    kept++;
  }
  return total;
}

export function addSpacers(view: View, layout: Layout, spaces: readonly Spacer[]): Layout {
  if (!spaces.some(space => space.px > 0)) return layout;
  const tops = layout.tops.slice();
  let total = layout.total;
  for (const { before, px } of spaces) {
    const at = before === undefined ? view.rows.length : view.index.get(before) ?? view.rows.length;
    for (let i = at; i < tops.length; i++) tops[i] += px;
    total += px;
  }
  return { ...layout, tops, total };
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
