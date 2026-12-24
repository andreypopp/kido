import { readdir, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { attachRun } from './koa-job-run.ts';

const END_MS = 10_000;

// Skips a directory that went away after its parent's listing, where Node's recursive readdir fails.
// A command that lives is not missed: it starts after its directory has its last name, and only an ended run is removed.
async function socketDirs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const below = await Promise.all(entries.filter(entry => entry.isDirectory()).map(entry => socketDirs(join(dir, entry.name))));
  return [...entries.some(entry => entry.name === 'socket') ? [dir] : [], ...below.flat()];
}

// A command outlives its koa, so a test ends the commands below its directory before it removes the directory.
export async function endRuns(root: string): Promise<void> {
  // A supervisor knows a command only by the path that started it: /tmp/... or /private/tmp/... on macOS.
  const roots = new Set([root, await realpath(root)]), found = await socketDirs(root);
  await Promise.all(found.flatMap(path => [...roots].map(async other => {
    const dir = join(other, relative(root, path)), run = await attachRun(dir);
    if (!run) return;
    run.stop(0);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error(`the command of ${dir} did not end in ${END_MS / 1000} s`)); }, END_MS); });
    try { await Promise.race([run.ended, late]); } finally { clearTimeout(timer); }
  })));
}
