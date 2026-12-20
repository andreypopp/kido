export type Side = "old" | "new";
export type Place = { type: "file" } | { type: "lines"; side: Side; first: number; last: number };
type Delivery = { at: number; target: string; title: string };
export type Comment = { id: string; file: number; place: Place; text: string; sent?: Delivery };
export function closeDecision(now: number, deadline: number | undefined, canLose: boolean): { type: "close" } | { type: "confirm"; deadline: number } {
  return !canLose || (deadline !== undefined && now < deadline) ? { type: "close" } : { type: "confirm", deadline: now + 3000 };
}

export type Review = { comments: Comment[]; viewed: number[]; layout: "split" | "stacked"; wrap: boolean; tree: "column" | "hidden"; agent?: string };
export const initial: Review = { comments: [], viewed: [], layout: "split", wrap: true, tree: "column" };
export function add(review: Review, comment: Comment): Review { return { ...review, comments: [...review.comments, comment] }; }
export function edit(review: Review, id: string, text: string): Review {
  return { ...review, comments: review.comments.map(comment => {
    if (comment.id !== id || comment.text === text) return comment;
    const { sent: _sent, ...rest } = comment;
    return { ...rest, text };
  }) };
}
export function remove(review: Review, id: string): Review { return { ...review, comments: review.comments.filter(comment => comment.id !== id) }; }
export function restore(review: Review, comment: Comment, index: number): Review {
  if (review.comments.some(item => item.id === comment.id)) return review;
  const comments = [...review.comments];
  comments.splice(Math.max(0, Math.min(index, comments.length)), 0, comment);
  return { ...review, comments };
}
export function markViewed(review: Review, file: number, value: boolean): Review {
  return { ...review, viewed: value ? [...new Set([...review.viewed, file])] : review.viewed.filter(index => index !== file) };
}
export function markSent(review: Review, sent: { id: string; text: string }[], delivery: Delivery): Review {
  const texts = new Map(sent.map(item => [item.id, item.text]));
  return { ...review, comments: review.comments.map(comment => texts.get(comment.id) === comment.text
    ? { ...comment, sent: delivery } : comment) };
}
export type Region = { type: "hunk" | "gap"; rows: { old?: number; new?: number }[] };
type Point = { side: Side; line: number };
export function cutRange(regions: Region[], anchor: Point, focus: Point, shown: (point: Point) => boolean): Place | undefined {
  const region = regions.find(region => region.rows.some(row => row[anchor.side] === anchor.line));
  if (!region || !shown(anchor)) return;
  const rows = regions.flatMap(region => region.rows);
  const start = rows.findIndex(row => row[anchor.side] === anchor.line);
  let end = rows.findIndex(row => row[focus.side] === focus.line);
  if (end < 0) return;
  const low = rows.indexOf(region.rows[0]), high = low + region.rows.length - 1;
  end = Math.max(low, Math.min(high, end));
  const direction = end < start ? -1 : 1;
  let last = anchor.line;
  for (let index = start; direction > 0 ? index <= end : index >= end; index += direction) {
    const line = rows[index][anchor.side];
    if (line === undefined) continue;
    if (region.type === "gap" && !shown({ side: anchor.side, line })) break;
    last = line;
  }
  return { type: "lines", side: anchor.side, first: Math.min(anchor.line, last), last: Math.max(anchor.line, last) };
}
