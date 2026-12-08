import { execFileSync } from "node:child_process";
import { mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import files from "./files.json" with { type: "json" };
import entries from "./mockup-entries.json" with { type: "json" };
import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";

export function patchContents(file: FileDiffMetadata, context: boolean): { old: string; new: string } {
  const old: string[] = [], next: string[] = [];
  for (const hunk of file.hunks) {
    while (old.length < hunk.deletionStart - 1) old.push("\n");
    while (next.length < hunk.additionStart - 1) next.push("\n");
    if (context && hunk.hunkContext) {
      if (hunk.deletionStart > 4) old[hunk.deletionStart - 5] = hunk.hunkContext.trim() + "\n";
      if (hunk.additionStart > 4) next[hunk.additionStart - 5] = hunk.hunkContext.trim() + "\n";
    }
    old.push(...file.deletionLines.slice(hunk.deletionLineIndex, hunk.deletionLineIndex + hunk.deletionCount));
    next.push(...file.additionLines.slice(hunk.additionLineIndex, hunk.additionLineIndex + hunk.additionCount));
  }
  return { old: old.join(""), new: next.join("") };
}

export async function repository(directory: string, env: NodeJS.ProcessEnv, fixture: "standard" | "mockup" = "standard"): Promise<void> {
  if (!directory.startsWith("/tmp/")) throw Error("Fixture repository must be under /tmp");
  const contents: { name: string; prevName?: string; old?: string; new?: string; type?: string }[] = fixture === "standard" ? files
    : parsePatchFiles(await readFile(new URL("./mockup.patch", import.meta.url), "utf8")).flatMap(patch => patch.files).map(file => {
      const text = patchContents(file, true), binary = entries.find(entry => entry.path === file.name)?.binary;
      return { name: file.name, prevName: file.prevName, old: file.type === "new" ? undefined : text.old,
        new: file.type === "deleted" ? undefined : binary ? "\0".repeat(binary.bytes) : text.new, type: binary ? "binary" : undefined };
    });
  const gitEnv = { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, env: gitEnv, stdio: "pipe" });
  await mkdir(directory, { recursive: true });
  git("init", "-b", "main");
  git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
  if (fixture === "mockup") {
    await writeFile(join(directory, ".git", "diff-order"), contents.map(file => file.name).join("\n"));
    git("config", "diff.orderFile", ".git/diff-order");
  }
  for (const file of contents) {
    if (file.old === undefined && (file.type !== "binary" || file.new !== undefined)) continue;
    const path = join(directory, file.prevName ?? file.name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file.type === "binary" ? Buffer.from([0, 1, 2]) : file.old ?? "");
  }
  git("add", "."); git("commit", "-m", "Old"); git("tag", "old");
  for (const file of contents) {
    if (file.prevName || file.new === undefined && file.type !== "binary") await rm(join(directory, file.prevName ?? file.name));
    if (file.new === undefined && file.type !== "binary") continue;
    const path = join(directory, file.name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file.type === "binary" ? file.new === undefined ? Buffer.from([0, 3, 4, 5]) : Buffer.from(file.new) : file.new ?? "");
  }
  git("add", "."); git("commit", "-m", "New");
}
