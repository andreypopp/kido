import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePatchFiles, getFiletypeFromFileName } from "@pierre/diffs";
import { bundledLanguages } from "./page/langs.ts";
import { readFile } from "node:fs/promises";

test("fixture has the pin cases", async () => {
  const patch = await readFile(new URL("testdata/fixture.patch", import.meta.url), "utf8");
  const files = parsePatchFiles(patch, { throwOnError: true, disableLineMatching: true }).flatMap(patch => patch.files);
  assert.deepEqual(files.slice(0, 4).map(file => file.type), ["change", "new", "deleted", "rename-pure"]);
  assert.equal(files[0]?.hunks[0]?.deletionLines, 3);
  assert.equal(files[0]?.hunks[0]?.additionLines, 5);
});

test("bundled languages cover the filename detector's names", () => {
  for (const name of ["file.ts", "file.js", "file.tsx", "file.jsx", "file.rs", "file.swift", "file.py", "file.go", "file.c", "file.cpp", "file.zig", "file.sh", "file.json", "file.yaml", "file.toml", "file.md", "file.html", "file.css", "file.sql", "file.rb", "file.java", "file.kt", "file.lua", "Dockerfile", "Makefile", "file.diff"]) {
    const language = getFiletypeFromFileName(name);
    assert.ok(Object.hasOwn(bundledLanguages, language), `${name}: ${language}`);
  }
});
