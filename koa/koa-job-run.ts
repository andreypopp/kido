import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { AttachRun, Run, RunEnd, StartRun } from './koa-contract.ts';
import { supervise, type Answer, type ClientMessage } from './koa-supervise.ts';
import { isRecord } from './text.ts';

type Connection = { socket: net.Socket; readonly end: RunEnd | undefined; closed: Promise<RunEnd | undefined> };

function isAnswer(value: unknown): value is Answer {
  return isRecord(value) && (value.type === 'running' || value.type === 'exists' || value.type === 'failed' && typeof value.message === 'string');
}

function isRunEnd(value: unknown): value is RunEnd {
  if (!isRecord(value)) return false;
  return value.type === 'timeout' || value.type === 'exit' && typeof value.code === 'number' || value.type === 'signal' && typeof value.signal === 'string' || value.type === 'failed' && typeof value.message === 'string';
}

async function readEnd(dir: string): Promise<RunEnd | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(join(dir, 'exit'), 'utf8'));
    return isRunEnd(value) ? value : undefined;
  } catch { return undefined; }
}

const send = (socket: net.Socket, message: ClientMessage): boolean => socket.write(JSON.stringify(message) + '\n');

async function connect(path: string, message: ClientMessage): Promise<Connection & { answer: Answer | { type: 'closed' } }> {
  const socket = net.connect({ path });
  let end: RunEnd | undefined;
  const closed = new Promise<RunEnd | undefined>(done => { socket.on('error', () => {}).on('close', () => done(end)); });
  let deadline: NodeJS.Timeout | undefined;
  const answer = new Promise<Answer | { type: 'closed' }>((done, fail) => {
    const refuse = (reason: string): void => { fail(new Error(reason)); socket.destroy(); };
    deadline = setTimeout(refuse, 10_000, 'the command supervisor did not answer in 10 s, so it is not known if the command runs');
    createInterface({ input: socket }).on('error', () => {}).on('line', line => {
      let value: unknown;
      try { value = JSON.parse(line); } catch {}
      if (isAnswer(value)) done(value);
      else if (isRecord(value) && value.type === 'ended' && isRunEnd(value.end)) end = value.end;
      else refuse('the answer of the command supervisor is not valid');
    });
    void closed.then(() => done({ type: 'closed' }));
  });
  send(socket, message);
  try { return { socket, closed, get end() { return end; }, answer: await answer }; } finally { clearTimeout(deadline); }
}

function runOf(dir: string, from: Connection | RunEnd): Run {
  const log = join(dir, 'log');
  let state: { type: 'running'; socket: net.Socket } | { type: 'detached' } | { type: 'ended'; end: RunEnd } = 'socket' in from ? { type: 'running', socket: from.socket } : { type: 'ended', end: from };
  const listeners = new Map<(bytes: number) => void, number | undefined>();
  let watcher: FSWatcher | undefined;
  let timer: NodeJS.Timeout | undefined;

  const look = (): void => {
    const bytes = statSync(log, { throwIfNoEntry: false })?.size;
    if (bytes === undefined) return;
    for (const [listener, seen] of listeners) {
      if (seen === bytes) continue;
      listeners.set(listener, bytes);
      listener(bytes);
    }
  };
  const unwatch = (): void => {
    clearTimeout(timer);
    timer = undefined;
    watcher?.close();
    watcher = undefined;
  };
  const follow = async ({ socket, closed }: Connection): Promise<RunEnd> => {
    socket.unref();
    const sent = await closed;
    const end = await readEnd(dir) ?? sent ?? { type: 'lost' };
    if (state.type === 'detached') return new Promise(() => {});
    look();
    unwatch();
    listeners.clear();
    state = { type: 'ended', end };
    return end;
  };

  return {
    dir, log,
    get end() { return state.type === 'ended' ? state.end : 'socket' in from ? from.end : undefined; },
    ended: 'socket' in from ? follow(from) : Promise.resolve(from),
    onLog(listener) {
      if (state.type === 'detached') return () => {};
      listeners.set(listener, undefined);
      if (state.type === 'running' && !watcher) {
        try {
          watcher = watch(log, { persistent: false }, () => {
            timer ??= setTimeout(() => { timer = undefined; look(); }, 30).unref();
          }).on('error', unwatch);
        } catch {}
        // On macOS libuv registers a file's watch at the start of the next poll phase; the second setImmediate runs after a whole one.
        setImmediate(() => setImmediate(look));
      }
      queueMicrotask(look);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) unwatch();
      };
    },
    stop(graceMs) { if (state.type === 'running') send(state.socket, { type: 'stop', graceMs }); },
    detach() {
      if (state.type !== 'running') return;
      state.socket.end();
      state = { type: 'detached' };
      unwatch();
      listeners.clear();
    },
    async remove() {
      if (state.type !== 'ended') throw new Error('the command has not ended');
      await rm(dir, { recursive: true, force: true });
    },
  };
}

// A task id is unique only in its session.
export function runDir(root: string, session: string, id: string | number): string {
  for (const part of [session, String(id)]) if (part === '' || part === '.' || part === '..' || /[/\0]/.test(part)) throw new Error('the id of a command is not valid');
  return join(root, session, String(id));
}

export const attachRun: AttachRun = async path => {
  const dir = resolve(path);
  try { if ((await readdir(dir)).length === 0) return undefined; } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
  const end = await readEnd(dir);
  if (end) return runOf(dir, end);
  const socket = await readFile(join(dir, 'socket'), 'utf8').catch(() => '');
  if (socket) {
    const connection = await connect(socket, { type: 'attach', dir });
    if (connection.answer.type === 'running') return runOf(dir, connection);
  }
  return runOf(dir, await readEnd(dir) ?? { type: 'lost' });
};

// Resolves when the supervisor listens. The pipe on its descriptor 3 stays open for the life of this process.
function launch(searchPath: string | undefined, onExit: () => void): Promise<string> {
  const uid = process.getuid?.();
  const home = `/tmp/koa-${uid}`;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const found = lstatSync(home);
  if (!found.isDirectory() || found.uid !== uid || (found.mode & 0o777) !== 0o700) throw new Error(`${home} is not a private directory of this user`);
  const path = join(home, `${randomBytes(8).toString('hex')}.sock`);
  // An upgrade by Homebrew removes the versioned directory of a running node.
  const [node, env] = existsSync(process.execPath) ? [process.execPath, {}] : ['node', { PATH: searchPath }];
  const child = spawn(node, ['--input-type=module', '-'], { detached: true, cwd: '/', env, stdio: ['pipe', 'ignore', 'ignore', 'pipe'] });
  return new Promise((done, fail) => {
    child.on('error', error => { onExit(); fail(error); });
    child.on('exit', () => { onExit(); fail(new Error('the command supervisor did not start')); });
    const life = child.stdio[3];
    if (!(life instanceof net.Socket)) return;
    life.on('error', () => {}).once('data', () => { child.unref(); life.unref(); done(path); });
    child.stdin?.on('error', () => {});
    child.stdin?.end(`import net from 'node:net';
import fs from 'node:fs';
import childProcess from 'node:child_process';
(${supervise})(net, fs, childProcess, ${JSON.stringify(path)});
`);
  });
}

let supervisor: Promise<string> | undefined;
const drop = (ended: Promise<string>): void => { if (supervisor === ended) supervisor = undefined; };

export const startRun: StartRun = async plan => {
  if (plan.argv.length === 0) throw new Error('the command is empty');
  if (plan.runtime && (!/^[a-z0-9-]{1,32}$/.test(plan.runtime.name) || plan.runtime.name === 'host')) throw new Error('invalid runtime name');
  const dir = resolve(plan.dir);
  const cwd = plan.runtime ? plan.cwd : resolve(plan.cwd);
  for (let attempt = 0; attempt < 2; attempt++) {
    const found = await attachRun(dir);
    if (found) return found;
    const current = supervisor ??= (async () => launch(plan.env.PATH, () => drop(current)))();
    current.catch(() => drop(current));
    const connection = await connect(await current, { ...plan, type: 'start', dir, cwd });
    if (connection.answer.type === 'running') return runOf(dir, connection);
    if (connection.answer.type === 'failed') throw new Error(connection.answer.message);
    if (connection.answer.type === 'closed') drop(current);
  }
  const found = await attachRun(dir);
  if (found) return found;
  throw new Error('the command supervisor ended before the command started');
};
