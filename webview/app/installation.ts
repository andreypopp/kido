import { statSync } from "node:fs";

function identity(path: string): string | undefined {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stats && `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`;
}

// An upgrade removes or replaces the directory of koapp, so a later load could mix old and new code.
const loaded = [import.meta.dirname, process.execPath].map(path => [path, identity(path)] as const);

export function checkInstallation(): void {
  if (loaded.some(([path, was]) => identity(path) !== was)) {
    throw new Error("koapp or Node was updated or removed: stop the dashboard with Control-D and run `koapp dashboard` again.");
  }
}
