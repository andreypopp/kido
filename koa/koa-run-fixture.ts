import { readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { attachRun } from './koa-job-run.ts';

const END_MS = 10_000;

// A command outlives its koa, so a test ends the commands below its directory before it removes the directory.
export async function endRuns(root: string): Promise<void> {
  // A supervisor knows a command only by the path that started it: /tmp/... or /private/tmp/... on macOS.
  const roots = new Set([root, await realpath(root)]), files = await readdir(root, { recursive: true });
  await Promise.all(files.filter(file => basename(file) === 'socket').flatMap(file => [...roots].map(async root => {
    const dir = join(root, dirname(file)), run = await attachRun(dir);
    if (!run) return;
    run.stop(0);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error(`the command of ${dir} did not end in ${END_MS / 1000} s`)); }, END_MS); });
    try { await Promise.race([run.ended, late]); } finally { clearTimeout(timer); }
  })));
}
