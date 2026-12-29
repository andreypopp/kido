import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, resolve, sep } from "node:path";

export function findOnPath(name: string, path = process.env.PATH, empty: "skip" | "cwd" = "skip", stubCwd?: string): string | null {
  for (const dir of path?.split(delimiter) ?? []) {
    if (!dir && empty === "skip") continue;
    // The stub execs before the launcher can repair a deleted cwd. Let the OS resolve ".." through symlinks.
    const file = stubCwd === undefined ? resolve(dir, name)
      : isAbsolute(dir) ? `${dir}${sep}${name}` : `${stubCwd}${sep}${dir || "."}${sep}${name}`;
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {}
  }
  return null;
}
