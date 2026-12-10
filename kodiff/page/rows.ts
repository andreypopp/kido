import type { File } from "./files.ts";
import { cutRange, type Comment, type Region, type Side } from "../review.ts";

export type Cursor =
  | { type: "header"; file: number }
  | { type: "line"; file: number; side: Side; line: number; anchor?: number }
  | { type: "gap"; file: number; before: number }
  | { type: "comment"; id: string };
export type Context = {
  files: File[];
  display: "full" | "comments";
  folded: ReadonlySet<number>;
  comments: Comment[];
  layout: "split" | "stacked";
  regions(file: number): Region[];
  shown(file: number, side: Side, line: number): boolean;
};
export type Motion =
  | { type: "row" | "hunk" | "file" | "comment" | "range"; direction: number }
  | { type: "side"; side: Side }
  | { type: "page"; direction: number; rows: number }
  | { type: "first" | "last" };

export function cursorFile(context: Context, cursor: Cursor): number {
  return cursor.type === "comment" ? context.comments.find(comment => comment.id === cursor.id)?.file ?? 0 : cursor.file;
}
function lineCursor(
  context: Context, file: number, row: Region["rows"][number], preferred: Side,
): Extract<Cursor, { type: "line" }> {
  const side = context.layout === "stacked" ? row.new === undefined ? "old" : "new"
    : row[preferred] === undefined ? preferred === "old" ? "new" : "old" : preferred;
  return { type: "line", file, side, line: row[side] ?? 1 };
}
function rows(context: Context, file: number, side: Side): Cursor[] {
  const result: Cursor[] = [{ type: "header", file }];
  if (context.folded.has(file)) return result;
  const comments = context.comments.filter(comment => comment.file === file);
  for (const comment of comments) if (comment.place.type === "file") result.push({ type: "comment", id: comment.id });
  let before = 0;
  for (const region of context.regions(file)) {
    let hidden = false;
    if (region.type === "gap" && !region.rows.length) result.push({ type: "gap", file, before });
    for (const row of region.rows) {
      const cursor = lineCursor(context, file, row, side);
      if (!context.shown(file, cursor.side, cursor.line)) {
        if (!hidden) result.push({ type: "gap", file, before });
        hidden = true;
        continue;
      }
      hidden = false;
      result.push(cursor);
      for (const comment of comments) {
        if (comment.place.type === "lines" && row[comment.place.side] === comment.place.last) result.push({ type: "comment", id: comment.id });
      }
    }
    if (region.type === "hunk") before++;
  }
  return result;
}
export function same(a: Cursor, b: Cursor): boolean {
  if (a.type !== b.type) return false;
  switch (a.type) {
    case "header": return b.type === "header" && a.file === b.file;
    case "gap": return b.type === "gap" && a.file === b.file && a.before === b.before;
    case "comment": return b.type === "comment" && a.id === b.id;
    case "line": return b.type === "line" && a.file === b.file && a.line === b.line && a.side === b.side;
  }
}
function position(context: Context, cursor: Cursor): number {
  if (cursor.type === "header") return -1;
  const file = cursorFile(context, cursor);
  const comment = cursor.type === "comment" ? context.comments.find(comment => comment.id === cursor.id) : undefined;
  if (comment?.place.type === "file") return -0.5;
  const regions = context.regions(file);
  let offset = 0, before = 0;
  for (const region of regions) {
    if (cursor.type === "gap" && cursor.before === before && region.type === "gap") return offset - 0.5;
    const index = region.rows.findIndex(row => cursor.type === "line" ? row[cursor.side] === cursor.line
      : comment?.place.type === "lines" && row[comment.place.side] === comment.place.last);
    if (index >= 0) return offset + index + Number(cursor.type === "comment") / 2;
    offset += region.rows.length;
    if (region.type === "hunk") before++;
  }
  return offset;
}
export function first(context: Context): Cursor {
  for (const file of context.files) {
    if (context.folded.has(file.index)) continue;
    for (const hunk of file.hunks) {
      let old = hunk.deletionStart, next = hunk.additionStart;
      for (const block of hunk.hunkContent) {
        if (block.type === "change") {
          return context.layout === "stacked" && block.deletions || !block.additions
            ? { type: "line", file: file.index, side: "old", line: old }
            : { type: "line", file: file.index, side: "new", line: next };
        }
        old += block.lines;
        next += block.lines;
      }
    }
  }
  return { type: "header", file: context.files[0]?.index ?? 0 };
}
export function normalize(context: Context, cursor: Cursor): Cursor {
  const file = cursorFile(context, cursor);
  if (cursor.type === "line" && cursor.anchor !== undefined
    && (!context.shown(file, cursor.side, cursor.line) || !context.shown(file, cursor.side, cursor.anchor))) {
    const { anchor: _anchor, ...line } = cursor;
    cursor = line;
  }
  if (context.display === "comments" && (!context.files.some(item => item.index === file) || cursor.type === "gap"
    || cursor.type === "line" && !context.shown(file, cursor.side, cursor.line))) {
    const nearest = [...context.comments].sort((a, b) => Math.abs(a.file - file) - Math.abs(b.file - file)
      || (cursor.type === "line" ? Math.abs((a.place.type === "lines" ? a.place.last : 0) - cursor.line)
        - Math.abs((b.place.type === "lines" ? b.place.last : 0) - cursor.line) : 0))[0];
    return nearest ? { type: "comment", id: nearest.id } : first(context);
  }
  if (!context.files.some(item => item.index === file)) return first(context);
  if (cursor.type === "header") return cursor;
  if (context.folded.has(file)) return { type: "header", file };
  if (cursor.type === "comment") return context.comments.some(comment => comment.id === cursor.id) ? cursor : { type: "header", file };
  if (cursor.type === "line") {
    const selected = cursor;
    const pairs = context.regions(file).flatMap(region => region.rows);
    const pair = pairs.find(row => row[selected.side] === selected.line);
    if (context.layout === "stacked" && selected.side === "old" && selected.anchor === undefined && pair?.new !== undefined) {
      return { type: "line", file, side: "new", line: pair.new };
    }
    if (pair && context.shown(file, selected.side, selected.line)) return selected;
  }
  const list = rows(context, file, cursor.type === "line" ? cursor.side : "new");
  if (list.some(row => same(row, cursor))) return cursor;
  const candidates = list.filter((row): row is Extract<Cursor, { type: "line" }> => row.type === "line");
  if (cursor.type === "line") {
    const selected = cursor;
    candidates.sort((a, b) => Math.abs(a.line - selected.line) - Math.abs(b.line - selected.line));
  } else {
    const row = context.regions(file).filter(region => region.type === "hunk")[cursor.before]?.rows[0];
    const next = candidates.find(candidate => row?.[candidate.side] === candidate.line);
    if (next) return next;
    candidates.reverse();
  }
  return candidates[0] ?? { type: "header", file };
}
export function move(context: Context, cursor: Cursor, motion: Motion): Cursor {
  if (cursor.type === "line" && cursor.anchor !== undefined && motion.type !== "row" && motion.type !== "range") {
    const { anchor: _anchor, ...line } = cursor;
    const next = move(context, line, motion);
    return same(cursor, next) ? cursor : next;
  }
  const file = cursorFile(context, cursor);
  const fileIndex = context.files.findIndex(item => item.index === file);
  const side = cursor.type === "line" ? cursor.side : "new";
  switch (motion.type) {
    case "first": return { type: "header", file: context.files[0]?.index ?? file };
    case "file": {
      const next = context.files[Math.max(0, Math.min(context.files.length - 1, fileIndex + motion.direction))];
      return next ? { type: "header", file: next.index } : cursor;
    }
    case "side": {
      if (cursor.type !== "line" || context.layout !== "split") return cursor;
      const row = context.regions(file).flatMap(region => region.rows).find(row => row[cursor.side] === cursor.line);
      const line = row?.[motion.side];
      return line === undefined ? cursor : { type: "line", file, side: motion.side, line };
    }
    case "range": {
      if (cursor.type !== "line") return cursor;
      const regions = context.regions(file);
      const region = regions.find(region => region.rows.some(row => row[cursor.side] === cursor.line));
      if (!region) return cursor;
      const lines = region.rows.flatMap(row => { const line = row[cursor.side]; return line === undefined ? [] : [line]; });
      const line = lines[Math.max(0, Math.min(lines.length - 1, lines.indexOf(cursor.line) + motion.direction))];
      const anchor = cursor.anchor ?? cursor.line;
      const place = cutRange(regions, { side: cursor.side, line: anchor }, { side: cursor.side, line },
        point => context.shown(file, point.side, point.line));
      return place?.type === "lines" ? { ...cursor, anchor, line: line < anchor ? place.first : place.last } : cursor;
    }
    case "hunk": {
      const current = position(context, cursor);
      for (let index = fileIndex; index >= 0 && index < context.files.length; index += motion.direction) {
        const next = context.files[index].index;
        if (context.folded.has(next)) continue;
        let offset = 0;
        const starts: { offset: number; row: Region["rows"][number] }[] = [];
        for (const region of context.regions(next)) {
          if (region.type === "hunk" && region.rows[0]) starts.push({ offset, row: region.rows[0] });
          offset += region.rows.length;
        }
        if (motion.direction < 0) starts.reverse();
        const target = starts.find(start => next !== file || (motion.direction > 0 ? start.offset > current : start.offset < current));
        if (target) return lineCursor(context, next, target.row, side);
      }
      return cursor;
    }
    case "comment": {
      const current = position(context, cursor);
      const comments = context.comments.filter(comment => !context.folded.has(comment.file)).map((comment, order) => ({
        cursor: { type: "comment" as const, id: comment.id }, file: comment.file, order,
        position: position(context, { type: "comment", id: comment.id }),
      })).sort((a, b) => a.file - b.file || a.position - b.position || a.order - b.order);
      if (cursor.type === "comment") {
        const index = comments.findIndex(comment => comment.cursor.id === cursor.id);
        if (index >= 0) return comments[index + motion.direction]?.cursor ?? cursor;
      }
      if (motion.direction < 0) comments.reverse();
      return comments.find(comment => motion.direction > 0
        ? comment.file > file || comment.file === file && comment.position > current
        : comment.file < file || comment.file === file && comment.position < current)?.cursor ?? cursor;
    }
    case "last": {
      const next = context.files.at(-1)?.index;
      return next === undefined ? cursor : rows(context, next, side).at(-1) ?? cursor;
    }
    case "page": {
      let next = cursor;
      for (let count = 0; count < motion.rows; count++) next = move(context, next, { type: "row", direction: motion.direction });
      return next;
    }
    case "row": {
      if (cursor.type === "line" && cursor.anchor !== undefined) return move(context, cursor, { type: "range", direction: motion.direction });
      const list = rows(context, file, side);
      const index = list.findIndex(row => same(row, cursor));
      const next = list[index + motion.direction];
      if (next) return next;
      const adjacent = context.files[fileIndex + motion.direction]?.index;
      if (adjacent === undefined) return cursor;
      return motion.direction > 0 ? { type: "header", file: adjacent } : rows(context, adjacent, side).at(-1) ?? cursor;
    }
    default: { const unreachable: never = motion; return unreachable; }
  }
}
