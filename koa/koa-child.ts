import type { ChildProcess } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { errorText } from './text.ts';

export function which(name: string, path: string, cwd: string): string | undefined {
  const candidates = name.includes('/') ? [name] : path.split(delimiter).map(dir => join(dir, name));
  return candidates.map(candidate => resolve(cwd, candidate)).find(candidate => { try { accessSync(candidate, constants.X_OK); return statSync(candidate).isFile(); } catch { return false; } });
}

export function signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, signal); } catch (error) {
    if (!(error instanceof Error && 'code' in error && (error.code === 'ESRCH' || error.code === 'EPERM'))) process.stderr.write(`koa: ${signal}: ${errorText(error)}\n`);
  }
}
