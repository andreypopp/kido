import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";

export function findOnPath(name: string, path = process.env.PATH, empty: "skip" | "cwd" = "skip"): string | null {
  for (const dir of path?.split(delimiter) ?? []) {
    if (!dir && empty === "skip") continue;
    const file = resolve(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {}
  }
  return null;
}
