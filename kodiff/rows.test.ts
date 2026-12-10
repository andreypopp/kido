import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePatchFiles } from "@pierre/diffs";
import { makeFiles, selectionRegions } from "./page/files.ts";
import { move, first, normalize, type Context } from "./page/rows.ts";

const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -3,4 +3,5 @@
 context
-old
+new
+extra
 tail
 end
@@ -12,1 +13,1 @@
-before
+after
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1 +1 @@
-x
+y
`;
const files = makeFiles(parsePatchFiles(patch).flatMap(patch => patch.files));
function context(layout: "split" | "stacked" = "split"): Context {
  return { files, display: "full", folded: new Set(), comments: [], layout, regions: file => selectionRegions(files[file], layout), shown: () => true };
}
test("comments-only normalization goes to the nearest comment when a row is omitted", () => {
  const ctx = context(); ctx.display = "comments"; ctx.shown = () => false;
  ctx.comments = [
    { id: "near", file: 0, place: { type: "lines", side: "new", first: 4, last: 5 }, text: "Near" },
    { id: "far", file: 1, place: { type: "file" }, text: "Far" },
  ];
  assert.deepEqual(normalize(ctx, { type: "line", file: 0, side: "new", line: 1 }), { type: "comment", id: "near" });
  ctx.files = ctx.files.slice(1); ctx.comments = ctx.comments.slice(1);
  assert.deepEqual(normalize(ctx, { type: "header", file: 0 }), { type: "comment", id: "far" });
});
test("initial changed row prefers new; side movement preserves a paired row", () => {
  const ctx = context();
  assert.deepEqual(first(ctx), { type: "line", file: 0, side: "new", line: 4 });
  assert.deepEqual(move(ctx, first(ctx), { type: "side", side: "old" }), { type: "line", file: 0, side: "old", line: 4 });
  const extra = move(ctx, first(ctx), { type: "row", direction: 1 });
  assert.deepEqual(extra, { type: "line", file: 0, side: "new", line: 5 });
  assert.deepEqual(move(ctx, extra, { type: "side", side: "old" }), extra);
});
test("rows visit headers, gaps and comments; folded bodies are omitted", () => {
  const ctx = context();
  ctx.comments = [
    { id: "file", file: 0, place: { type: "file" }, text: "file" },
    { id: "line", file: 0, place: { type: "lines", side: "new", first: 4, last: 5 }, text: "line" },
  ];
  assert.deepEqual(move(ctx, { type: "header", file: 0 }, { type: "row", direction: 1 }), { type: "comment", id: "file" });
  assert.deepEqual(move(ctx, { type: "line", file: 0, side: "new", line: 5 }, { type: "row", direction: 1 }), { type: "comment", id: "line" });
  ctx.folded = new Set([0]);
  assert.deepEqual(move(ctx, { type: "header", file: 0 }, { type: "row", direction: 1 }), { type: "header", file: 1 });
  assert.deepEqual(normalize(ctx, first(context())), { type: "header", file: 0 });
});
test("range clamps to its region, shrinks, and stays on its side", () => {
  const ctx = context();
  const start = { type: "line" as const, file: 0, side: "old" as const, line: 4, anchor: 4 };
  const grown = move(ctx, start, { type: "range", direction: 1 });
  assert.deepEqual(grown, { ...start, line: 5 });
  assert.deepEqual(move(ctx, grown, { type: "range", direction: -1 }), start);
  const bottom = move(ctx, start, { type: "range", direction: 100 });
  assert.deepEqual(bottom, { ...start, line: 6 });
  assert.deepEqual(move(ctx, bottom, { type: "range", direction: -1 }), { ...start, line: 5 });
});
test("hunks, files, comments, pages and boundaries", () => {
  const ctx = context();
  assert.deepEqual(move(ctx, first(ctx), { type: "hunk", direction: 1 }), { type: "line", file: 0, side: "new", line: 13 });
  assert.deepEqual(move(ctx, first(ctx), { type: "file", direction: 1 }), { type: "header", file: 1 });
  assert.deepEqual(move(ctx, first(ctx), { type: "first" }), { type: "header", file: 0 });
  assert.deepEqual(move(ctx, { type: "header", file: 0 }, { type: "row", direction: -1 }), { type: "header", file: 0 });
  assert.deepEqual(move(ctx, first(ctx), { type: "page", direction: 1, rows: 1 }), move(ctx, first(ctx), { type: "row", direction: 1 }));
  ctx.comments = [{ id: "c", file: 1, place: { type: "file" }, text: "note" }];
  assert.deepEqual(move(ctx, first(ctx), { type: "comment", direction: 1 }), { type: "comment", id: "c" });
});
test("hunk movement from old-side lines resolves paired positions in both directions", () => {
  const ctx = context();
  assert.deepEqual(move(ctx, { type: "line", file: 0, side: "old", line: 4 }, { type: "hunk", direction: 1 }),
    { type: "line", file: 0, side: "old", line: 12 });
  assert.deepEqual(move(ctx, { type: "line", file: 0, side: "old", line: 12 }, { type: "hunk", direction: -1 }),
    { type: "line", file: 0, side: "old", line: 3 });
});
test("layout normalization keeps ranges on their side", () => {
  const ctx = context("stacked");
  for (const [line, anchor] of [[6, 5], [5, 4], [4, 5]]) {
    const cursor = { type: "line" as const, file: 0, side: "old" as const, line, anchor };
    assert.deepEqual(normalize(ctx, cursor), cursor);
  }
});
test("ranges from a deletion extend onto context in both directions", () => {
  const ctx = context("stacked");
  for (const direction of [-1, 1] as const) {
    assert.deepEqual(normalize(ctx, move(ctx, { type: "line", file: 0, side: "old", line: 4 }, { type: "range", direction })),
      { type: "line", file: 0, side: "old", line: 4 + direction, anchor: 4 });
  }
});
test("normalization drops a hidden range anchor and keeps its visible cursor", () => {
  const ctx = context();
  ctx.display = "comments"; ctx.shown = (_file, _side, line) => line === 5;
  assert.deepEqual(normalize(ctx, { type: "line", file: 0, side: "old", line: 5, anchor: 4 }),
    { type: "line", file: 0, side: "old", line: 5 });
});
test("other motions drop a range only when they move", () => {
  const ctx = context();
  const cursor = { type: "line" as const, file: 0, side: "old" as const, line: 4, anchor: 3 };
  for (const motion of [
    { type: "side", side: "old" }, { type: "comment", direction: 1 },
  ] as const) assert.deepEqual(move(ctx, cursor, motion), cursor);
  for (const motion of [
    { type: "side", side: "new" }, { type: "hunk", direction: 1 }, { type: "hunk", direction: -1 },
    { type: "file", direction: 1 }, { type: "first" }, { type: "last" }, { type: "page", direction: 1, rows: 1 },
    { type: "page", direction: -1, rows: 1 },
  ] as const) assert.equal('anchor' in move(ctx, cursor, motion), false, JSON.stringify(motion));
  const end = { ...cursor, file: 1, side: "new" as const, line: 1, anchor: 1 };
  assert.deepEqual(move(ctx, end, { type: "hunk", direction: 1 }), end);
  assert.deepEqual(move(ctx, end, { type: "page", direction: 1, rows: 1 }), end);
  ctx.comments = [{ id: 'note', file: 0, place: {type:'file'}, text:'note' }];
  assert.deepEqual(move(ctx, cursor, {type:'comment', direction:-1}), {type:'comment', id:'note'});
});
test("empty bodies have headers; unknown trailing gaps keep their hunk identity", () => {
  const ctx = context();
  ctx.files = [{ ...files[0], hunks: [] }];
  ctx.regions = () => [];
  assert.deepEqual(first(ctx), { type: "header", file: 0 });
  assert.deepEqual(move(ctx, first(ctx), { type: "last" }), { type: "header", file: 0 });
  const trailing = context();
  trailing.regions = file => [...selectionRegions(files[file], "split"), { type: "gap", rows: [] }];
  assert.deepEqual(move(trailing, first(trailing), { type: "last" }), { type: "gap", file: 1, before: 1 });
});
test("comment navigation visits comments sharing a place in row order", () => {
  const ctx = context();
  ctx.comments = [
    { id: "file-a", file: 0, place: { type: "file" }, text: "a" },
    { id: "line-a", file: 0, place: { type: "lines", side: "new", first: 4, last: 4 }, text: "a" },
    { id: "file-b", file: 0, place: { type: "file" }, text: "b" },
    { id: "line-b", file: 0, place: { type: "lines", side: "new", first: 4, last: 4 }, text: "b" },
  ];
  const order = ["file-a", "file-b", "line-a", "line-b"];
  for (let index = 0; index < order.length - 1; index++) {
    assert.deepEqual(move(ctx, { type: "comment", id: order[index] }, { type: "comment", direction: 1 }),
      { type: "comment", id: order[index + 1] });
    assert.deepEqual(move(ctx, { type: "comment", id: order[index + 1] }, { type: "comment", direction: -1 }),
      { type: "comment", id: order[index] });
  }
});
test("stacked context is new, deletions old; partial gaps keep hidden rows out", () => {
  const ctx = context("stacked");
  assert.deepEqual(first(ctx), { type: "line", file: 0, side: "old", line: 4 });
  assert.deepEqual(move(ctx, first(ctx), { type: "row", direction: 1 }), { type: "line", file: 0, side: "new", line: 4 });
  ctx.shown = (_file, _side, line) => line >= 3;
  assert.deepEqual(move(ctx, { type: "header", file: 0 }, { type: "row", direction: 1 }), { type: "gap", file: 0, before: 0 });
  assert.deepEqual(move(ctx, { type: "gap", file: 0, before: 0 }, { type: "row", direction: 1 }), { type: "line", file: 0, side: "new", line: 3 });
});
