import type childProcessModule from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type fsModule from 'node:fs';
import type netModule from 'node:net';
import type { Socket } from 'node:net';
import type { Readable } from 'node:stream';
import type { RunEnd } from './koa-contract.ts';

export type StartMessage = { type: 'start'; dir: string; argv: string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number; runtime?: { ko: string; name: string } };
export type ClientMessage = StartMessage | { type: 'attach'; dir: string } | { type: 'stop'; graceMs: number };
export type Answer = { type: 'running' } | { type: 'exists' } | { type: 'failed'; message: string };
export type ServerMessage = Answer | { type: 'ended'; end: RunEnd };

// Its source text is the program of the supervisor process, so it uses only its parameters and globals.
export function supervise(net: typeof netModule, fs: typeof fsModule, childProcess: typeof childProcessModule, socketPath: string): void {
  type Stop = { type: 'none' } | { type: 'grace'; until: number; timer: NodeJS.Timeout } | { type: 'killed' };
  type Command = { dir: string; log: number; signal(signal: NodeJS.Signals): void; clients: Set<Socket>; stop: Stop; leader?: RunEnd; cut?: RunEnd; unwritten?: string; timeout?: NodeJS.Timeout };
  const commands = new Map<string, Command>();
  const clients = new Set<Socket>();
  let hostLives = true;

  const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
  const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
  const errorCode = (error: unknown): unknown => isRecord(error) ? error.code : undefined;
  const isStart = (value: Record<string, unknown>): value is StartMessage => value.type === 'start' && typeof value.dir === 'string' && typeof value.cwd === 'string'
    && Array.isArray(value.argv) && value.argv.length > 0 && value.argv.every(item => typeof item === 'string') && isRecord(value.env)
    && (value.timeoutMs === undefined || typeof value.timeoutMs === 'number')
    && (value.runtime === undefined || isRecord(value.runtime) && typeof value.runtime.ko === 'string' && typeof value.runtime.name === 'string');

  function onLines(stream: Readable, listener: (value: Record<string, unknown>) => void): void {
    let partial = '';
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop() ?? '';
      for (const line of lines) {
        let value: unknown;
        try { value = JSON.parse(line); } catch { continue; }
        if (isRecord(value)) listener(value);
      }
    });
  }

  // False only when the group has no process. macOS answers EPERM for a group of zombies, which still holds the group's id.
  function signalGroup(child: ChildProcess, signal: NodeJS.Signals | 0): boolean {
    if (child.pid === undefined) return false;
    try { process.kill(-child.pid, signal); return true; } catch (error) { return errorCode(error) !== 'ESRCH'; }
  }

  function endWhenIdle(): void {
    if (hostLives || commands.size > 0 || clients.size > 0) return;
    fs.rmSync(socketPath, { force: true });
    process.exit();
  }

  // The command writes to the log itself, so only the free space shows here that its writes fail.
  function checkDisk(command: Command): void {
    try {
      const { bavail, bsize } = fs.statfsSync(command.dir);
      if (bavail * bsize < 2 ** 22) command.unwritten ??= 'the disk was full';
    } catch {}
  }

  function finish(command: Command, end: RunEnd): void {
    if (commands.get(command.dir) !== command) return;
    checkDisk(command);
    if (command.unwritten !== undefined && end.type === 'exit') end = { type: 'failed', message: `output can be missing, because ${command.unwritten} (exit code ${end.code})` };
    commands.delete(command.dir);
    clearTimeout(command.timeout);
    if (command.stop.type === 'grace') clearTimeout(command.stop.timer);
    fs.closeSync(command.log);
    const file = `${command.dir}/exit`;
    const message: ServerMessage = { type: 'ended', end: command.cut ?? end };
    try {
      fs.writeFileSync(`${file}.new`, JSON.stringify(message.end), { mode: 0o600 });
      fs.renameSync(`${file}.new`, file);
    } catch {}
    for (const client of command.clients) client.end(JSON.stringify(message) + '\n');
    endWhenIdle();
  }

  function stop(command: Command, graceMs: number): void {
    const until = performance.now() + graceMs;
    if (command.stop.type === 'killed' || command.stop.type === 'grace' && command.stop.until <= until) return;
    if (command.stop.type === 'grace') clearTimeout(command.stop.timer);
    const kill = (): void => {
      command.stop = { type: 'killed' };
      command.signal('SIGKILL');
      if (command.leader) finish(command, command.leader);
    };
    if (graceMs <= 0) { kill(); return; }
    const first = command.stop.type === 'none';
    command.stop = { type: 'grace', until, timer: setTimeout(kill, graceMs) };
    if (first) command.signal('SIGTERM');
  }

  function runLocal(command: Command, plan: StartMessage): ChildProcess {
    const [file = '', ...args] = plan.argv;
    const child = childProcess.spawn(file, args, { cwd: plan.cwd, env: plan.env, detached: true, stdio: ['ignore', command.log, command.log] });
    command.signal = signal => { signalGroup(child, signal); };
    child.on('exit', (code, signal) => {
      const leader: RunEnd = signal === null ? { type: 'exit', code: code ?? 0 } : { type: 'signal', signal };
      command.leader = leader;
      const waitForGroup = (): void => {
        if (commands.get(plan.dir) !== command) return;
        if (command.stop.type === 'grace' && signalGroup(child, 0)) setTimeout(waitForGroup, 50);
        else finish(command, leader);
      };
      waitForGroup();
    });
    return child;
  }

  function runInRuntime(command: Command, plan: StartMessage, runtime: { ko: string; name: string }): ChildProcess {
    const child = childProcess.spawn(runtime.ko, ['api', '--stream', `/runtimes/${runtime.name}/exec`], { cwd: '/', env: plan.env, stdio: ['pipe', 'pipe', 'pipe'] });
    command.signal = signal => { child.kill(signal); };
    let end: RunEnd | undefined;
    let stderr = '';
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ type: 'exec', argv: plan.argv, cwd: plan.cwd, stdin: false }) + '\n');
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-65536); });
    onLines(child.stdout, message => {
      if ((message.type === 'stdout' || message.type === 'stderr') && typeof message.data === 'string') {
        try { fs.appendFileSync(command.log, Buffer.from(message.data, 'base64')); } catch (error) { command.unwritten ??= `the log cannot be written: ${errorText(error)}`; }
      } else if (command.stop.type !== 'none') return;
      else if (message.type === 'exit' && typeof message.status === 'number') end = { type: 'exit', code: message.status };
      else if (message.type === 'exit' && typeof message.signal === 'string') end = message.signal === 'OTHER' ? { type: 'failed', message: 'the command ended with an unknown signal' } : { type: 'signal', signal: `SIG${message.signal}` };
      else if (message.type === 'error' && typeof message.message === 'string') end = { type: 'failed', message: message.message };
    });
    child.on('close', () => {
      finish(command, end ?? (command.stop.type === 'none' ? { type: 'failed', message: stderr.trim() || 'the exec session ended without an exit' } : { type: 'signal', signal: 'SIGTERM' }));
    });
    return child;
  }

  function start(plan: StartMessage, id: string): Answer {
    const temporary = `${plan.dir}.${id}.new`;
    let log: number | undefined;
    try {
      fs.mkdirSync(temporary, { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${temporary}/socket`, socketPath, { mode: 0o600 });
      log = fs.openSync(`${temporary}/log`, 'a', 0o600);
      fs.renameSync(temporary, plan.dir);
    } catch (error) {
      if (log !== undefined) fs.closeSync(log);
      fs.rmSync(temporary, { recursive: true, force: true });
      const code = errorCode(error);
      return code === 'ENOTEMPTY' || code === 'EEXIST' ? { type: 'exists' } : { type: 'failed', message: errorText(error) };
    }
    const command: Command = { dir: plan.dir, log, signal() {}, clients: new Set(), stop: { type: 'none' } };
    commands.set(plan.dir, command);
    try {
      const child = plan.runtime ? runInRuntime(command, plan, plan.runtime) : runLocal(command, plan);
      child.on('error', error => { if (child.pid === undefined) finish(command, { type: 'failed', message: error.message }); });
      if (plan.timeoutMs !== undefined) command.timeout = setTimeout(() => {
        if (command.stop.type !== 'none') return;
        command.cut = { type: 'timeout' };
        stop(command, 5000);
      }, Math.min(plan.timeoutMs, 2 ** 31 - 1));
    } catch (error) {
      setImmediate(finish, command, { type: 'failed', message: errorText(error) });
    }
    return { type: 'running' };
  }

  process.title = 'koa-supervise';
  const host = new net.Socket({ fd: 3, readable: true, writable: true });
  host.on('error', () => {}).on('close', () => { hostLives = false; endWhenIdle(); }).resume();
  setInterval(() => { for (const command of commands.values()) checkDisk(command); }, 1000);
  let starts = 0;
  net.createServer(client => {
    let command: Command | undefined;
    clients.add(client);
    client.on('error', () => {}).on('close', () => {
      clients.delete(client);
      command?.clients.delete(client);
      endWhenIdle();
    });
    onLines(client, message => {
      if (command) {
        if (message.type === 'stop' && typeof message.graceMs === 'number' && commands.get(command.dir) === command) stop(command, message.graceMs);
        return;
      }
      if (typeof message.dir !== 'string') { client.destroy(); return; }
      if (isStart(message)) {
        const answer = start(message, `${process.pid}-${++starts}`);
        client.write(JSON.stringify(answer) + '\n');
        if (answer.type !== 'running') { client.end(); return; }
      }
      command = commands.get(message.dir);
      if (!command) { client.end(); return; }
      command.clients.add(client);
      if (message.type === 'attach') client.write(JSON.stringify({ type: 'running' }) + '\n');
    });
  }).listen(socketPath, () => host.write('\n'));
}
