import type { FileDiffMetadata } from "@pierre/diffs";
import type { Contents, Entry } from "../records.ts";
import type { Region } from "../review.ts";

type Body = { type: "text" } | { type: "rename_only" } | { type: "binary"; bytes?: number };
export type File = {
  index: number;
  entry: number;
  path: string;
  oldPath?: string;
  newPath?: string;
  status: "A" | "M" | "D" | "R";
  additions: number;
  deletions: number;
  hunks: FileDiffMetadata["hunks"];
  additionLines: string[];
  deletionLines: string[];
  body: Body;
  folded: boolean;
};

export function makeFiles(metadata: FileDiffMetadata[], entries?: Entry[], patch = ""): File[] {
  let binarySections: boolean[] = [];
  if (entries === undefined) {
    const sections = patch.split(/^diff --git /m).slice(1);
    if (sections.length === metadata.length) binarySections = sections.map(section => /^(?:Binary files .+ differ|GIT binary patch)$/m.test(section));
  }
  const locks = new Set([
    "Cargo.lock", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Gemfile.lock", "poetry.lock", "go.sum",
    "composer.lock", "flake.lock", "bun.lock", "bun.lockb",
  ]);
  return metadata.map((diff, index) => {
    const statuses: Record<FileDiffMetadata["type"], File["status"]> = { new: "A", deleted: "D", change: "M", "rename-pure": "R", "rename-changed": "R" };
    const status = statuses[diff.type];
    const additions = diff.hunks.reduce((sum, hunk) => sum + hunk.additionLines, 0);
    const deletions = diff.hunks.reduce((sum, hunk) => sum + hunk.deletionLines, 0);
    const binary = entries?.[index]?.binary;
    let body: Body = { type: "text" };
    if (binary) body = { type: "binary", bytes: binary.bytes };
    else if (binarySections[index]) body = { type: "binary" };
    else if (diff.type === "rename-pure") body = { type: "rename_only" };
    return { index, entry: index, path: diff.name, ...(status !== "A" ? { oldPath: diff.prevName ?? diff.name } : {}),
      ...(status !== "D" ? { newPath: diff.name } : {}), status, additions, deletions, hunks: diff.hunks, additionLines: diff.additionLines, deletionLines: diff.deletionLines, body,
      folded: status === "D" || additions + deletions > 400 || locks.has(diff.name.split("/").at(-1) ?? "") };
  });
}

export function selectionRegions(file: File, layout: "split" | "stacked", contents?: Contents): Region[] {
  const regions: Region[] = [];
  let old = 1, next = 1;
  for (const hunk of file.hunks) {
    const gap: Region = { type: "gap", rows: [] };
    const oldStart = hunk.deletionStart + Number(hunk.deletionCount === 0);
    const newStart = hunk.additionStart + Number(hunk.additionCount === 0);
    while (old < oldStart && next < newStart) gap.rows.push({ old: old++, new: next++ });
    if (gap.rows.length) regions.push(gap);
    old = oldStart; next = newStart;
    const region: Region = { type: "hunk", rows: [] };
    for (const block of hunk.hunkContent) {
      if (block.type === "context") {
        for (let i = 0; i < block.lines; i++) region.rows.push({ old: old++, new: next++ });
      } else if (layout === "split") {
        for (let i = 0; i < Math.max(block.deletions, block.additions); i++) region.rows.push({
          ...(i < block.deletions ? { old: old++ } : {}), ...(i < block.additions ? { new: next++ } : {}),
        });
      } else {
        for (let i = 0; i < block.deletions; i++) region.rows.push({ old: old++ });
        for (let i = 0; i < block.additions; i++) region.rows.push({ new: next++ });
      }
    }
    regions.push(region);
  }
  if (contents) {
    const count = (text: string | undefined) => text === undefined || text === "" ? 0 : text.split("\n").length - Number(text.endsWith("\n"));
    const gap: Region = { type: "gap", rows: [] };
    const oldCount = count(contents.old), newCount = count(contents.new);
    while (old <= oldCount && next <= newCount) gap.rows.push({ old: old++, new: next++ });
    if (gap.rows.length) regions.push(gap);
  }
  return regions;
}

const contentLines = new WeakMap<Contents, { old?: string[]; new?: string[] }>();
export function line(file: File, side: "old" | "new", number: number, contents?: Contents): { text: string; mark: " " | "+" | "-" } | undefined {
  for (const hunk of file.hunks) {
    const start = side === "old" ? hunk.deletionStart : hunk.additionStart;
    const count = side === "old" ? hunk.deletionCount : hunk.additionCount;
    if (number < start || number >= start + count) continue;
    const lines = side === "old" ? file.deletionLines : file.additionLines;
    const index = side === "old" ? hunk.deletionLineIndex : hunk.additionLineIndex;
    let position = start, mark: " " | "+" | "-" = " ";
    for (const block of hunk.hunkContent) {
      const count = block.type === "context" ? block.lines : side === "old" ? block.deletions : block.additions;
      if (number >= position && number < position + count && block.type === "change") mark = side === "old" ? "-" : "+";
      position += count;
    }
    return { text: (lines[index + number - start] ?? "").replace(/\n$/, ""), mark };
  }
  let lines = contents && contentLines.get(contents);
  if (contents && !lines) {
    lines = { old: contents.old?.split("\n"), new: contents.new?.split("\n") }; contentLines.set(contents, lines);
  }
  const text = lines?.[side]?.[number - 1];
  return text === undefined ? undefined : { text, mark: " " };
}

export function totals(files: File[]): { additions: number; deletions: number } {
  return files.reduce((sum, file) => ({ additions: sum.additions + file.additions, deletions: sum.deletions + file.deletions }),
    { additions: 0, deletions: 0 });
}
