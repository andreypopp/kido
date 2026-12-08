import { line, selectionRegions, type File } from "./files.ts";
import type { Comment } from "../review.ts";
import type { Contents } from "../records.ts";

export function excerpt(file: File, comments: Comment[], contents?: Contents): string {
  const output = [`diff --git a/${file.oldPath ?? file.path} b/${file.newPath ?? file.path}`,
    ...(file.status === "A" ? ["new file mode 100644"] : file.status === "D" ? ["deleted file mode 100644"] : []),
    `--- ${file.status === "A" ? "/dev/null" : `a/${file.oldPath ?? file.path}`}`, `+++ ${file.status === "D" ? "/dev/null" : `b/${file.newPath ?? file.path}`}`];
  for (const region of selectionRegions(file, "split", contents)) {
    const selected = new Set<number>();
    for (const comment of comments) {
      if (comment.file !== file.index || comment.place.type !== "lines") continue;
      const place = comment.place;
      const first = region.rows.findIndex(row => row[place.side] === place.first);
      const last = region.rows.findIndex(row => row[place.side] === place.last);
      if (first < 0 || last < 0) continue;
      for (let index = Math.max(0, first - 2); index <= last; index++) selected.add(index);
    }
    const indices = [...selected].sort((a, b) => a - b);
    for (let at = 0; at < indices.length;) {
      const group = [region.rows[indices[at++]]];
      while (at < indices.length && indices[at] === indices[at - 1] + 1) group.push(region.rows[indices[at++]]);
      const old = group.flatMap(row => row.old === undefined ? [] : [row.old]);
      const next = group.flatMap(row => row.new === undefined ? [] : [row.new]);
      output.push(`@@ -${old[0] ?? 0},${old.length} +${next[0] ?? 0},${next.length} @@`);
      let deleted: string[] = [], added: string[] = [];
      const flush = () => { output.push(...deleted, ...added); deleted = []; added = []; };
      for (const row of group) {
        const before = row.old === undefined ? undefined : line(file, "old", row.old, contents);
        const after = row.new === undefined ? undefined : line(file, "new", row.new, contents);
        if (before?.mark === " " && after?.mark === " ") { flush(); output.push(" " + after.text); }
        else {
          if (before) deleted.push("-" + before.text);
          if (after) added.push("+" + after.text);
        }
      }
      flush();
    }
  }
  return output.join("\n") + "\n";
}
