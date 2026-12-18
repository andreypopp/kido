import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import timers from 'node:timers/promises';
import { errorText, isRecord } from './text.ts';

function candidates(name: string, dirs: string[]): string[] {
  return (name.includes('/') ? [name] : dirs.map(dir => join(dir, name))).map(candidate => resolve(candidate));
}

export function which(name: string, path: string): string | undefined {
  return candidates(name, path.split(delimiter)).find(candidate => { try { accessSync(candidate, constants.X_OK); return statSync(candidate).isFile(); } catch { return false; } });
}

export async function piPackage(override: string | undefined, path: string): Promise<{ executable: string; packageRoot: string }> {
  let executable: string | undefined;
  for (const candidate of candidates(override ?? 'pi', path.split(delimiter).filter(Boolean))) {
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) { executable = candidate; break; }
    } catch {}
  }
  if (!executable) throw Error(override === undefined ? 'pi is required on this host; none found on PATH' : `cannot find pi's package from ${override}`);
  const file = await realpath(executable);
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    try { if (JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).name === '@earendil-works/pi-coding-agent') return { executable, packageRoot: dir }; } catch {}
    if (dirname(dir) === dir) break;
  }
  const homebrew = resolve(dirname(file), '../libexec/lib/node_modules/@earendil-works/pi-coding-agent');
  try { if (JSON.parse(await readFile(join(homebrew, 'package.json'), 'utf8')).name === '@earendil-works/pi-coding-agent') return { executable, packageRoot: homebrew }; } catch {}
  throw Error(`cannot find pi's package from ${executable}`);
}

export function signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, signal); } catch (error) {
    if (!(error instanceof Error && 'code' in error && (error.code === 'ESRCH' || error.code === 'EPERM'))) process.stderr.write(`koa: ${signal}: ${errorText(error)}\n`);
  }
}

export async function pickSession(executable: string, extension: string, readyMs: number, signal: AbortSignal): Promise<{ type: 'cancel' } | { type: 'selected'; path: string }> {
  signal.throwIfAborted();
  const label = 'session picker';
  const child = spawn(executable, ['--mode', 'rpc', '--no-session', '--no-extensions', '--extension', extension], { stdio: ['inherit', 'inherit', 'inherit', 'pipe'] });
  let failure: Error | undefined;
  const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); child.once('error', error => { failure = error; resolve(); }); });
  let interrupt: (error: Error) => void = () => {};
  const interrupted = new Promise<never>((_resolve, reject) => { interrupt = reject; });
  const abort = () => interrupt(Error(`${label} interrupted`));
  signal.addEventListener('abort', abort, { once: true });
  const controller = new AbortController(), pipe = child.stdio[3];
  try {
    if (!(pipe instanceof Readable)) throw Error(`${label} has no result pipe`);
    const lines = (async function* () {
      let buffer = '';
      for await (const bytes of pipe.setEncoding('utf8')) {
        buffer += bytes;
        if (buffer.length > 1024 * 1024) throw Error(`${label} result is too large`);
        let end: number;
        while ((end = buffer.indexOf('\n')) >= 0) { const value: unknown = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1); yield value; }
      }
    })();
    const next = () => Promise.race([lines.next(), interrupted]);
    const first = await Promise.race([next(), timers.setTimeout(readyMs, undefined, { signal: controller.signal }).then(() => { throw Error(`${label} did not become ready`); })]);
    controller.abort();
    if (first.done) { await exited; throw failure ?? Error(`${label} exited without a result`); }
    if (!isRecord(first.value) || first.value.type !== 'ready') throw Error('invalid session picker result');
    const answer = await next();
    if (answer.done) throw Error('session picker exited without a result');
    if (!isRecord(answer.value)) throw Error('invalid session picker result');
    let result: { type: 'cancel' } | { type: 'selected'; path: string };
    if (answer.value.type === 'cancel') result = { type: 'cancel' };
    else if (answer.value.type === 'selected' && typeof answer.value.path === 'string' && answer.value.path) result = { type: 'selected', path: answer.value.path };
    else throw Error('invalid session picker result');
    await Promise.race([exited, interrupted, timers.setTimeout(1000, undefined, { ref: false }).then(() => { throw Error(`${label} did not exit after selection`); })]);
    if (failure) throw failure;
    if (child.exitCode !== 0) throw Error('session picker failed');
    return result;
  } catch (error) {
    signal.throwIfAborted();
    const version = await new Promise<string>(resolve => execFile(executable, ['--version'], { timeout: 2000 }, (error, stdout) => resolve(error ? 'version unavailable' : stdout.trim())));
    throw Error(`${executable} (${version}): ${errorText(error)}`);
  } finally {
    controller.abort(); child.kill('SIGTERM');
    await Promise.race([exited, timers.setTimeout(1000, undefined, { ref: false })]);
    child.kill('SIGKILL'); pipe?.destroy();
    signal.removeEventListener('abort', abort);
  }
}
