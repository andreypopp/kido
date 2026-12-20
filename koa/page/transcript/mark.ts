import { rowAt, type Layout } from './layout.ts';
import type { Row, View } from './rows.ts';
import type { Alignment, Anchor } from './scroll.ts';

export type Mark = { key: Row['key']; seq: number };
export type MarkFrame = { top: number; lead: number; bottom: number; line: number };
const isMarkStop = (row: Row) => row.kind === 'user' || row.kind === 'text' || row.kind === 'waiting' || row.kind === 'local-user';
function of(view: View, at: number): Mark {
  const row = view.rows[at];
  while (at > 0 && view.rows[at].seq === undefined) at--;
  return { key: row.key, seq: view.rows[at].seq ?? 0 };
}

export function resolveMark(view: View, mark: Mark, prior: View): Mark | undefined {
  const at = view.index.get(mark.key);
  if (at !== undefined && isMarkStop(view.rows[at])) return of(view, at);
  const old = prior.index.get(mark.key);
  const borrowed = old !== undefined && prior.rows[old].seq === undefined;
  let start = 0;
  if (borrowed) {
    let before = old - 1;
    while (before >= 0 && prior.rows[before].seq === undefined) before--;
    const point = before < 0 ? undefined : view.index.get(prior.rows[before].key);
    if (point !== undefined) start = point + 1;
    else if (before >= 0) {
      start = view.rows.findIndex(row => row.seq !== undefined && row.seq > mark.seq);
      if (start < 0) return;
    }
  }
  for (let next = start; next < view.rows.length; next++) {
    const row = view.rows[next];
    if (isMarkStop(row) && (borrowed || row.seq !== undefined && row.seq >= mark.seq)) return of(view, next);
  }
}

export function markAnchor(view: View, layout: Layout, frame: MarkFrame, mark: Mark): Anchor | undefined {
  const at = view.index.get(mark.key);
  if (at === undefined || layout.tops[at] >= frame.bottom || layout.tops[at] + layout.heights[at] <= frame.lead) return;
  return { ...mark, offset: layout.tops[at] - frame.top };
}

export function walkMark(view: View, layout: Layout, frame: MarkFrame, mark: Mark | undefined, direction: -1 | 1 | 'home' | 'end', from?: Row['key']):
  { mark: Mark; landing?: { anchor: Anchor; align: Alignment } } | undefined {
  const { lead, bottom, line } = frame;
  const step = direction === -1 || direction === 'end' ? -1 : 1;
  const height = bottom - lead;
  const edge = (at: number) => layout.tops[at] + layout.heights[at];
  const at = mark && view.index.get(mark.key);
  const visible = mark && markAnchor(view, layout, frame, mark);
  const jump = direction === 'home' || direction === 'end';
  const fromRow = from === undefined ? undefined : view.index.get(from);
  if (from !== undefined && fromRow === undefined) return;
  const entry = !jump && !visible && fromRow === undefined;
  const landing = (at: number, align: Alignment, offset = 0) => {
    const mark = of(view, at);
    return { mark, landing: { anchor: { ...mark, offset }, align } };
  };
  if (!jump && visible && at !== undefined && layout.heights[at] > height && height > 0) {
    const remaining = step === 1 ? edge(at) - bottom : lead - layout.tops[at];
    if (remaining > .5) return landing(at, 'anchor', visible.offset - step * Math.min(Math.max(line, height - 2 * line), remaining));
  }
  const edgeRow = rowAt(layout, step === 1 ? lead : bottom);
  let next = jump ? step === 1 ? 0 : view.rows.length - 1
    : entry ? step === 1 ? Math.max(0, edgeRow) : edgeRow : (fromRow ?? at ?? 0) + step;
  const arrive = (at: number) => {
    const y = layout.tops[at], end = edge(at), tall = layout.heights[at] > height;
    if (direction === 'home') return landing(at, 'lead');
    if (direction === 'end') {
      if (tall) return landing(at, 'lead');
      return y < lead - .5 || end > bottom + .5 ? landing(at, 'end') : { mark: of(view, at) };
    }
    if (tall) {
      if (entry && y < bottom && end > lead) return { mark: of(view, at) };
      return landing(at, step === 1 ? 'lead' : 'end');
    }
    if (y < lead - .5) return landing(at, 'lead');
    if (end > bottom + .5) return landing(at, 'end');
    return { mark: of(view, at) };
  };
  let partial: number | undefined;
  for (; next >= 0 && next < view.rows.length; next += step) {
    if (!isMarkStop(view.rows[next])) continue;
    const y = layout.tops[next], end = edge(next);
    if (!entry || y >= lead - .5 && end <= bottom + .5) return arrive(next);
    if (step === 1 ? end <= lead : y >= bottom) continue;
    if (y < bottom && end > lead) { partial ??= next; continue; }
    return arrive(partial ?? next);
  }
  if (partial !== undefined) return arrive(partial);
}
