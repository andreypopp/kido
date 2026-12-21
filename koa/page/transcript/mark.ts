import { rowAt, type Layout } from './layout.ts';
import { sourceSeq, type Row, type View } from './view.ts';
import type { Alignment, Anchor } from './scroll.ts';

export type Mark = Pick<Anchor, 'key' | 'seq'>;
export type MarkFrame = { top: number; lead: number; bottom: number; line: number };
export const pageStep = ({ lead, bottom, line }: MarkFrame) => Math.max(line, bottom - lead - 2 * line);
export const isMarkStop = (row: Row) => row.kind === 'user' || row.kind === 'text' || row.kind === 'waiting'
  || row.kind === 'local-user' || row.kind === 'reply';
export function markOf(view: View, at: number): Mark {
  const row = view.rows[at];
  while (at > 0 && sourceSeq(view.rows[at]) === undefined) at--;
  return { key: row.key, seq: sourceSeq(view.rows[at]) };
}

export function resolveMark(view: View, mark: Mark, prior: View): Mark | undefined {
  const at = view.index.get(mark.key);
  if (at !== undefined && isMarkStop(view.rows[at])) return markOf(view, at);
  const old = prior.index.get(mark.key);
  const borrowed = old !== undefined && sourceSeq(prior.rows[old]) === undefined, seq = mark.seq;
  let start = 0;
  if (borrowed) {
    let before = old - 1;
    while (before >= 0 && sourceSeq(prior.rows[before]) === undefined) before--;
    const point = before < 0 ? undefined : view.index.get(prior.rows[before].key);
    if (point !== undefined) start = point + 1;
    else if (seq !== undefined) {
      start = view.rows.findIndex(row => (sourceSeq(row) ?? -Infinity) > seq);
      if (start < 0) return;
    }
  }
  for (let next = start; next < view.rows.length; next++) {
    const row = view.rows[next];
    const source = sourceSeq(row);
    if (isMarkStop(row) && (seq === undefined || borrowed || source !== undefined && source >= seq)) return markOf(view, next);
  }
}

export function markOffset(layout: Layout, frame: MarkFrame, at: number): number | undefined {
  if (layout.tops[at] >= frame.bottom || layout.tops[at] + layout.heights[at] <= frame.lead) return;
  return layout.tops[at] - frame.top;
}
export function markAnchor(view: View, layout: Layout, frame: MarkFrame, mark: Mark): Anchor | undefined {
  const at = view.index.get(mark.key);
  if (at === undefined || view.rows[at].kind === 'reply') return;
  const offset = markOffset(layout, frame, at);
  if (offset !== undefined) return { ...mark, offset };
}

export function walkMark(view: View, layout: Layout, frame: MarkFrame, mark: Mark | undefined, direction: -1 | 1 | 'home' | 'end'):
  { mark: Mark; landing?: { anchor: Anchor; align: Alignment } } | undefined {
  const { lead, bottom } = frame;
  const step = direction === -1 || direction === 'end' ? -1 : 1;
  const height = bottom - lead;
  const edge = (at: number) => layout.tops[at] + layout.heights[at];
  const at = mark && view.index.get(mark.key);
  const offset = at === undefined ? undefined : markOffset(layout, frame, at);
  const jump = direction === 'home' || direction === 'end';
  const entry = !jump && offset === undefined;
  const landing = (at: number, align: Alignment, offset = 0) => {
    const mark = markOf(view, at);
    return { mark, landing: { anchor: { ...mark, offset }, align } };
  };
  if (!jump && offset !== undefined && at !== undefined && layout.heights[at] > height && height > 0) {
    const remaining = step === 1 ? edge(at) - bottom : lead - layout.tops[at];
    if (remaining > .5) return landing(at, 'anchor', offset - step * Math.min(pageStep(frame), remaining));
  }
  let next = jump ? step === 1 ? 0 : view.rows.length - 1
    : entry ? step === 1 ? Math.max(0, rowAt(layout, lead)) : rowAt(layout, bottom) : (at ?? 0) + step;
  const arrive = (at: number) => {
    const y = layout.tops[at], end = edge(at), tall = layout.heights[at] > height;
    if (direction === 'home') return landing(at, 'lead');
    if (direction === 'end') {
      if (tall) return landing(at, 'lead');
      return y < lead - .5 || end > bottom + .5 ? landing(at, 'end') : { mark: markOf(view, at) };
    }
    if (tall) {
      if (entry && y < bottom && end > lead) return { mark: markOf(view, at) };
      return landing(at, step === 1 ? 'lead' : 'end');
    }
    if (y < lead - .5) return landing(at, 'lead');
    if (end > bottom + .5) return landing(at, 'end');
    return { mark: markOf(view, at) };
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
