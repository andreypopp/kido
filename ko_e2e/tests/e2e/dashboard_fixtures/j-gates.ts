import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cwd } from 'node:process';
import { setTimeout } from 'node:timers/promises';

const root = cwd();
const file = (name: string) => resolve(root, '..', `j-${name}`);
export const mark = (name: string, value = '') => writeFileSync(file(name), value);
export async function gate(name: string, signal: AbortSignal) {
  const deadline = performance.now() + 5000;
  while (!existsSync(file(name))) {
    if (performance.now() >= deadline) throw new Error(`Gate timed out: ${name}`);
    await setTimeout(10, undefined, { signal });
  }
  signal.throwIfAborted();
}
