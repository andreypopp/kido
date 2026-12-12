import { test } from "node:test";
import assert from "node:assert/strict";
import { initial, add, edit, remove, restore, markViewed, markSent, cutRange, type Comment, type Region } from "./review.ts";
import { reviewPut } from "./records.ts";
import { selectionRegions, makeFiles } from "./page/files.ts";
import { parsePatchFiles } from "@pierre/diffs";

test("review operations retain order, restore once, and clear delivery only on changed text", () => {
  const a: Comment = { id: "a", file: 0, place: { type: "file" }, text: "A" };
  const b: Comment = { ...a, id: "b", text: "B" };
  const review = add(add(initial, a), b);
  assert.deepEqual(initial.comments, []);
  assert.deepEqual(restore(remove(review, "a"), a, 0), review);
  assert.equal(restore(review, a, 0), review);
  assert.deepEqual(restore(remove(review, "a"), a, 99).comments, [b, a]);
  assert.deepEqual(restore(remove(review, "a"), a, -5).comments, [a, b]);
  const delivery = { at: 1, target: "p1", title: "agent" };
  const sent = { ...review, comments: [{ ...a, sent: delivery }, b] };
  assert.deepEqual(edit(sent, "a", "A"), sent);
  assert.deepEqual(edit(sent, "a", "new").comments, [{ ...a, text: "new" }, b]);
  assert.deepEqual(markViewed(markViewed(initial, 2, true), 2, true).viewed, [2]);
  assert.deepEqual(markViewed(markViewed(initial, 2, true), 2, false).viewed, []);
});
test("markSent marks only unchanged surviving snapshots", () => {
  const comments: Comment[] = ["same", "changed", "other"].map(id => ({ id, text: id, file: 0, place: { type: "file" } }));
  const delivery = { at: 5, target: "pane_1", title: "agent" };
  const result = markSent({ ...initial, comments }, [{ id: "same", text: "same" }, { id: "changed", text: "before" }, { id: "deleted", text: "gone" }], delivery);
  assert.deepEqual(result.comments, [{ ...comments[0], sent: delivery }, comments[1], comments[2]]);
});
test("range clamps to its region, projects sides and skips unpaired rows", () => {
  const regions: Region[] = [{ type: "gap", rows: [{ old: 1, new: 1 }, { old: 2, new: 2 }, { old: 3, new: 3 }] }, { type: "hunk", rows: [{ old: 4, new: 4 }, { old: 5, new: 5 }, { new: 6 }, { old: 6, new: 7 }] }, { type: "gap", rows: [{ old: 7, new: 8 }] }];
  const shown = () => true;
  assert.deepEqual(cutRange(regions, { side: "old", line: 6 }, { side: "new", line: 4 }, shown), { type: "lines", side: "old", first: 4, last: 6 });
  assert.deepEqual(cutRange(regions, { side: "old", line: 4 }, { side: "new", line: 6 }, shown), { type: "lines", side: "old", first: 4, last: 5 });
  assert.deepEqual(cutRange(regions, { side: "new", line: 5 }, { side: "old", line: 1 }, shown), { type: "lines", side: "new", first: 4, last: 5 });
  assert.deepEqual(cutRange(regions, { side: "old", line: 4 }, { side: "new", line: 8 }, shown), { type: "lines", side: "old", first: 4, last: 6 });
  assert.deepEqual(cutRange(regions, { side: "new", line: 1 }, { side: "new", line: 3 }, point => point.line !== 2), { type: "lines", side: "new", first: 1, last: 1 });
  assert.equal(cutRange(regions, { side: "old", line: 99 }, { side: "old", line: 1 }, shown), undefined);
});
test("one pairing provides split, stacked and full-content gap rows", () => {
  const metadata = parsePatchFiles("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -2,3 +2,4 @@\n same\n-old\n+new\n+extra\n end\n").flatMap(patch => patch.files);
  const file = makeFiles(metadata)[0];
  assert.deepEqual(selectionRegions(file, "split", { old: "1\n2\n3\n4\n5\n", new: "1\n2\n3\n4\n5\n6\n" }), [
    { type: "gap", rows: [{ old: 1, new: 1 }] },
    { type: "hunk", rows: [{ old: 2, new: 2 }, { old: 3, new: 3 }, { new: 4 }, { old: 4, new: 5 }] },
    { type: "gap", rows: [{ old: 5, new: 6 }] },
  ]);
  assert.deepEqual(selectionRegions(file, "stacked")[1].rows, [{ old: 2, new: 2 }, { old: 3 }, { new: 3 }, { new: 4 }, { old: 4, new: 5 }]);
});
test("zero-count hunks retain unchanged gap pairs on both sides", () => {
  const insertion = makeFiles(parsePatchFiles("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -2,0 +3,1 @@\n+insert\n@@ -5,1 +6,1 @@\n-old\n+new\n").flatMap(patch => patch.files))[0];
  assert.deepEqual(selectionRegions(insertion, "split"), [
    { type: "gap", rows: [{ old: 1, new: 1 }, { old: 2, new: 2 }] },
    { type: "hunk", rows: [{ new: 3 }] },
    { type: "gap", rows: [{ old: 3, new: 4 }, { old: 4, new: 5 }] },
    { type: "hunk", rows: [{ old: 5, new: 6 }] },
  ]);
  const deletion = makeFiles(parsePatchFiles("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -3,1 +2,0 @@\n-delete\n@@ -6,1 +5,1 @@\n-old\n+new\n").flatMap(patch => patch.files))[0];
  assert.deepEqual(selectionRegions(deletion, "stacked"), [
    { type: "gap", rows: [{ old: 1, new: 1 }, { old: 2, new: 2 }] },
    { type: "hunk", rows: [{ old: 3 }] },
    { type: "gap", rows: [{ old: 4, new: 3 }, { old: 5, new: 4 }] },
    { type: "hunk", rows: [{ old: 6 }, { new: 5 }] },
  ]);
});
test("review request rejects invalid records", () => {
  assert.deepEqual(reviewPut({ revision: 0, review: initial }), { revision: 0, review: initial });
  assert.equal(reviewPut({ revision: 0, review: { ...initial, wrap: false } })?.review.wrap, false);
  for (const tree of ["column", "hidden"]) assert.equal(reviewPut({ revision: 0, review: { ...initial, tree } })?.review.tree, tree);
  for (const tree of [undefined, false, "overlay"]) assert.equal(reviewPut({ revision: 0, review: { ...initial, tree } }), undefined);
  assert.equal(reviewPut({ revision: 0, review: { ...initial, wrap: "false" } }), undefined);
  assert.equal(reviewPut({ revision: 0, review: { comments: [], viewed: [], layout: "split" } }), undefined);
  for (const value of [null, [], { revision: -1, review: initial }, { revision: 0, review: { ...initial, viewed: [1, 1] } }, { revision: 0, review: { ...initial, layout: "other" } }, { revision: 0, review: { ...initial, comments: [{ id: "a", file: 0, text: "A", place: { type: "lines", side: "old", first: 2, last: 1 } }] } }]) assert.equal(reviewPut(value), undefined);
});
