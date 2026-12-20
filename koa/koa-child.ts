import type { ChildProcess } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { errorText } from './text.ts';

function candidates(name: string, dirs: string[], cwd: string): string[] {
  return (name.includes('/') ? [name] : dirs.map(dir => join(dir, name))).map(candidate => resolve(cwd, candidate));
}

export function which(name: string, path: string, cwd: string): string | undefined {
  return candidates(name, path.split(delimiter), cwd).find(candidate => { try { accessSync(candidate, constants.X_OK); return statSync(candidate).isFile(); } catch { return false; } });
}

export async function piPackage(override: string | undefined, path: string, cwd: string): Promise<string> {
  let executable: string | undefined;
  for (const candidate of candidates(override ?? 'pi', path.split(delimiter).filter(Boolean), cwd)) {
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) { executable = candidate; break; }
    } catch {}
  }
  if (!executable) throw Error(override === undefined ? 'pi is required on this host; none found on PATH' : `cannot find pi's package from ${override}`);
  const file = await realpath(executable);
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    try { if (JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).name === '@earendil-works/pi-coding-agent') return dir; } catch {}
    if (dirname(dir) === dir) break;
  }
  const homebrew = resolve(dirname(file), '../libexec/lib/node_modules/@earendil-works/pi-coding-agent');
  try { if (JSON.parse(await readFile(join(homebrew, 'package.json'), 'utf8')).name === '@earendil-works/pi-coding-agent') return homebrew; } catch {}
  throw Error(`cannot find pi's package from ${executable}`);
}

export function signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, signal); } catch (error) {
    if (!(error instanceof Error && 'code' in error && (error.code === 'ESRCH' || error.code === 'EPERM'))) process.stderr.write(`koa: ${signal}: ${errorText(error)}\n`);
  }
}
