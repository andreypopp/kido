import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parsePatchFiles } from "@pierre/diffs";
import { makeFiles, totals } from "./page/files.ts";

const patch = await readFile(new URL("testdata/mockup.patch", import.meta.url), "utf8");
const metadata = parsePatchFiles(patch, { throwOnError: true, disableLineMatching: true }).flatMap(patch => patch.files);
test("statuses, counts, paths and totals follow patch order", () => {
  const files = makeFiles(metadata);
  assert.deepEqual(files.map(file => [file.status, file.additions, file.deletions]), [["M", 6, 2], ["A", 14, 0], ["M", 3, 1], ["M", 6, 1], ["D", 0, 40], ["R", 0, 0], ["A", 0, 0], ["M", 412, 380]]);
  assert.equal(files[1].oldPath, undefined);
  assert.equal(files[4].newPath, undefined);
  assert.equal(files[5].oldPath, "app/App/Palette.swift");
  assert.equal(files[5].newPath, "app/App/PaletteMode.swift");
  assert.deepEqual(totals(files), { additions: 441, deletions: 424 });
  assert.equal(files[0].hunks[1].additionStart, 144);
});
test("deleted, large and fixed lock names start folded", () => {
  assert.deepEqual(makeFiles(metadata).map(file => file.folded), [false, false, false, false, true, false, false, true]);
  for (const name of ["Cargo.lock", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Gemfile.lock", "poetry.lock", "go.sum", "composer.lock", "flake.lock", "bun.lock", "bun.lockb"]) assert.equal(makeFiles([{ ...metadata[0], name: `dir/${name}` }])[0].folded, true);
  assert.equal(makeFiles([{ ...metadata[0], name: "unlocked.txt", hunks: [{ ...metadata[0].hunks[0], additionLines: 400, deletionLines: 0 }] }])[0].folded, false);
  assert.equal(makeFiles([{ ...metadata[0], name: "unlocked.txt", hunks: [{ ...metadata[0].hunks[0], additionLines: 401, deletionLines: 0 }] }])[0].folded, true);
});
test("text, pure rename, binary and index-aligned binary sizes", () => {
  const entries = metadata.map(file => ({ path: file.name }));
  const files = makeFiles(metadata, entries.map((entry, index) => index === 6 ? { ...entry, binary: { bytes: 188416 } } : entry));
  assert.deepEqual(files[0].body, { type: "text" });
  assert.deepEqual(files[5].body, { type: "rename_only" });
  assert.deepEqual(files[6].body, { type: "binary", bytes: 188416 });
  assert.deepEqual(makeFiles(metadata, undefined, patch)[6].body, { type: "binary" });
  assert.equal(makeFiles([{ ...metadata[0], type: "rename-changed", prevName: "before.rs" }])[0].status, "R");
  const modePatch = "diff --git a/script b/script\nold mode 100644\nnew mode 100755\n";
  const modes = parsePatchFiles(modePatch, { throwOnError: true }).flatMap(patch => patch.files);
  assert.deepEqual(makeFiles(modes, undefined, modePatch)[0].body, { type: "text" });
  assert.deepEqual(makeFiles(metadata, undefined, modePatch)[6].body, { type: "text" });
  const binaryPatch = "diff --git a/image b/image\nBinary files a/image and b/image differ\n";
  const binary = parsePatchFiles(binaryPatch, { throwOnError: true }).flatMap(patch => patch.files);
  assert.deepEqual(makeFiles(binary, undefined, binaryPatch)[0].body, { type: "binary" });
});
