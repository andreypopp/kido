import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, symlink } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { repository } from "./testdata/repository.ts";
import { readGit, contents } from "./git.ts";
import { parsePatchFiles } from "@pierre/diffs";

test("git ranges, records, contents and working tree", async () => {
  const root = await mkdtemp("/tmp/kodiff-git-");
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env }).toString().trim();
  try {
    await repository(root, env);
    git("config", "diff.noprefix", "true"); git("config", "diff.external", "/does/not/exist");
    const expected = await readGit(root, "HEAD", [], env);
    assert.equal(expected.input.type, "diff");
    assert.match(expected.patch ?? "", /diff --git a\/src\/block.ts b\/src\/block.ts/);
    for (const range of ["old..HEAD", "old...HEAD", "old..", "..HEAD"]) {
      const result = await readGit(root, range, [], env);
      if (range === "..HEAD") assert.equal(result.input.type === "failed" && result.input.failure.type, "empty");
      else assert.equal(result.patch, expected.patch, range);
    }
    assert.equal((await readGit(root, "old", [], env)).input.type, "diff");
    if (expected.input.type !== "diff" || expected.input.source.type !== "git") throw Error("git source missing");
    const entries = expected.input.source.entries;
    assert.deepEqual(entries.find(entry => entry.path === "image.bin")?.binary, { bytes: 4 });
    assert.match(expected.patch ?? "", /rename from docs\/old.md/);
    const block = entries.findIndex(entry => entry.path === "src/block.ts");
    const blockContents = await contents(expected, block, env);
    assert.ok(blockContents?.new);
    assert.match(blockContents.new, /added1/);
    assert.equal(await contents(expected, entries.findIndex(entry => entry.binary), env), undefined);
    assert.equal(await contents(expected, 999, env), undefined);
    await writeFile(join(root, "src/block.ts"), "working\n");
    await writeFile(join(root, "a space ' quote.txt"), "untracked\n");
    const working = await readGit(root, undefined, [], env);
    assert.equal(working.input.type, "diff");
    assert.deepEqual(await contents(working, 0, env), { old: blockContents.new, new: "working\n" });
    assert.deepEqual(await contents(working, 1, env), { new: "untracked\n" });
    assert.equal((await readGit(root, "missing", [], env)).input.type === "failed", true);
    await writeFile(join(root, "src/block.ts"), blockContents.new);
    await rm(join(root, "a space ' quote.txt"));
    git("checkout", "-b", "branch", "old");
    await writeFile(join(root, "branch.txt"), "branch\n"); git("add", "."); git("commit", "-m", "Branch");
    git("checkout", "main"); git("merge", "--no-ff", "branch", "-m", "Merge");
    const merged = await readGit(root, "HEAD", [], env);
    assert.match(merged.patch ?? "", /branch.txt/);
    git("init", join(root, "empty"));
    await writeFile(join(root, "empty", "new"), "new\n");
    assert.equal((await readGit(join(root, "empty"), undefined, [], env)).input.type, "diff");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("type changes, symlink contents, tab paths and patch limits", async () => {
  const root = await mkdtemp("/tmp/kodiff-sides-");
  const directory = join(root, "repo");
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, env, stdio: "pipe" });
  try {
    await repository(directory, env);
    for (const name of ["a-tab\t", "b-binary", "c-text"]) await writeFile(join(directory, name), name === "b-binary" ? Buffer.from([0, 1]) : "old\n");
    git("add", "."); git("commit", "-m", "Paths");
    await writeFile(join(directory, "a-tab\t"), "new\n");
    await writeFile(join(directory, "b-binary"), Buffer.from([0, 2, 3]));
    await writeFile(join(directory, "c-text"), "after binary\n");
    const external = join(root, "external");
    await writeFile(external, "must not be read\n");
    await rm(join(directory, "src/block.ts"));
    await symlink(external, join(directory, "src/block.ts"));
    await writeFile(join(directory, "web/style.css"), "after type change\n");
    await symlink("missing", join(directory, "z-dangling"));
    const data = await readGit(directory, undefined, [], env);
    if (data.input.type !== "diff" || data.input.source.type !== "git") throw Error(JSON.stringify(data.input));
    const entries = data.input.source.entries;
    assert.deepEqual(entries.map(entry => entry.path), ["a-tab\t", "b-binary", "c-text", "src/block.ts", "src/block.ts", "web/style.css", "z-dangling"]);
    assert.deepEqual(entries[1].binary, { bytes: 3 });
    assert.deepEqual(await contents(data, 2, env), { old: "old\n", new: "after binary\n" });
    assert.deepEqual(await contents(data, 4, env), { new: external });
    assert.deepEqual(await contents(data, 5, env), { old: "body { color: blue }\n", new: "after type change\n" });
    assert.deepEqual(await contents(data, 6, env), { new: "missing" });
    const parsed = parsePatchFiles(data.patch ?? "", { throwOnError: true }).flatMap(patch => patch.files);
    assert.equal(parsed.length, entries.length);
    assert.equal(parsed[5].name, entries[5].path);
    const large = Buffer.alloc(66 * 1024 * 1024, 120);
    await writeFile(join(directory, "large"), large);
    const oversized = await readGit(directory, undefined, ["large"], env);
    assert.equal(oversized.input.type === "failed" && oversized.input.failure.type, "too_large");
    if (oversized.input.type === "failed" && oversized.input.failure.type === "too_large") assert.ok(oversized.input.failure.bytes > 64 * 1024 * 1024);
  } finally { await rm(root, { recursive: true, force: true }); }
});
