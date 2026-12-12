import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePatchFiles } from "@pierre/diffs";
import { makeFiles } from "./page/files.ts";
import { markdown } from "./markdown.ts";
import { directoryLabel } from "./page/text.ts";
import { excerpt } from "./page/excerpt.ts";
import type { Comment } from "./review.ts";

const patch = "diff --git a/old b/new\nsimilarity index 60%\nrename from old\nrename to new\n--- a/old\n+++ b/new\n@@ -1,3 +1,3 @@\n before\n-old\n+new```\n after\n";
const files = makeFiles(parsePatchFiles(patch).flatMap(patch => patch.files));
const comments: Comment[] = [
  { id: "a", file: 0, place: { type: "lines", side: "new", first: 2, last: 2 }, text: "Keep <b>literal</b>" },
  { id: "b", file: 0, place: { type: "file" }, text: "File first" },
  { id: "c", file: 0, place: { type: "lines", side: "old", first: 2, last: 2 }, text: "Old side" },
];
test("Markdown orders file comments first, preserves text and protects fences", () => {
  assert.equal(markdown({ type: "stdin" }, files, comments, new Map()), "Review of a patch from stdin\n\n## old → new\n\nOn the file:\n\nFile first\n\nLine 2 (new):\n\n````diff\n+new```\n````\n\nKeep <b>literal</b>\n\nLine 2 (old):\n\n```diff\n-old\n```\n\nOld side\n");
});
test("home paths are abbreviated only at a directory boundary", () => {
  assert.deepEqual(["/home/user", "/home/user/repo", "/home/user-other/repo", "/repo"].map(path => directoryLabel(path, "/home/user")),
    ["~", "~/repo", "/home/user-other/repo", "/repo"]);
  assert.equal(markdown({ type: "git", label: "HEAD", directory: "/home/user/repo", home: "/home/user", entries: [], untrackedLeftOut: 0 }, [], [], new Map()), "Review of `HEAD` in ~/repo\n");
});
test("quotes stop at twelve lines and outside-hunk context requires contents", () => {
  const comment: Comment = { ...comments[0], place: { type: "lines", side: "new", first: 4, last: 16 } };
  assert.throws(() => markdown({ type: "stdin" }, files, [comment], new Map()), /Cannot read/);
  const contents = new Map([[0, { new: Array.from({ length: 16 }, (_, i) => `line${i + 1}`).join("\n") }]]);
  const text = markdown({ type: "git", label: "a..b", directory: "/repo", home: "/home/user", entries: [], untrackedLeftOut: 0 }, files, [comment], contents);
  assert.match(text, /^Review of `a\.\.b` in \/repo/); assert.match(text, / line15\n… 1 more lines/); assert.doesNotMatch(text, / line16/);
});
test("excerpt merges comments, keeps paired change rows and real numbers", () => {
  const result = parsePatchFiles(excerpt(files[0], comments)).flatMap(patch => patch.files)[0];
  assert.equal(result.hunks.length, 1);
  assert.equal(result.hunks[0].additionStart, 1);
  assert.deepEqual(result.additionLines, ["before\n", "new```\n"]);
  assert.deepEqual(result.deletionLines, ["before\n", "old\n"]);
  const fileOnly = parsePatchFiles(excerpt(files[0], [comments[1]])).flatMap(patch => patch.files)[0];
  assert.equal(fileOnly.hunks.length, 0);
});
