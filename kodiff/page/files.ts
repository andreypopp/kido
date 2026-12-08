import type { FileDiffMetadata } from "@pierre/diffs";
import type { Entry } from "../records.ts";

type Body = { type: "text" } | { type: "rename_only" } | { type: "binary"; bytes?: number };
export type File = {
  index: number;
  path: string;
  oldPath?: string;
  newPath?: string;
  status: "A" | "M" | "D" | "R";
  additions: number;
  deletions: number;
  hunks: FileDiffMetadata["hunks"];
  body: Body;
  folded: boolean;
};

export function makeFiles(metadata: FileDiffMetadata[], entries?: Entry[], patch = ""): File[] {
  let binarySections: boolean[] = [];
  if (entries === undefined) {
    const sections = patch.split(/^diff --git /m).slice(1);
    if (sections.length === metadata.length) binarySections = sections.map(section => /^(?:Binary files .+ differ|GIT binary patch)$/m.test(section));
  }
  const locks = new Set(["Cargo.lock", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Gemfile.lock", "poetry.lock", "go.sum", "composer.lock", "flake.lock", "bun.lock", "bun.lockb"]);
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
    return { index, path: diff.name, ...(status !== "A" ? { oldPath: diff.prevName ?? diff.name } : {}), ...(status !== "D" ? { newPath: diff.name } : {}), status, additions, deletions, hunks: diff.hunks, body,
      folded: status === "D" || additions + deletions > 400 || locks.has(diff.name.split("/").at(-1) ?? "") };
  });
}

export function totals(files: File[]): { additions: number; deletions: number } {
  return files.reduce((sum, file) => ({ additions: sum.additions + file.additions, deletions: sum.deletions + file.deletions }), { additions: 0, deletions: 0 });
}
