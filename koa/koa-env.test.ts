import { after, before, describe, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, closeSync, constants, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep, type ToolResultMessage } from '@earendil-works/pi-ai';
import { createRegistry, Harness, type Extension } from '@earendil-works/pi-durable';
import { getOrThrow, type ExecutionEnv, type Result, type ShellExecOptions } from '@earendil-works/pi-durable/env';
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory';
import { createEnvConformance } from '@earendil-works/pi-durable/testing';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { createHostEnv, openEnv, runtimePrompt, shellRun, type RuntimeEnv } from './koa-env.ts';
import { runtimeExec } from './runtime-exec.ts';
import { isRecord } from './text.ts';

const ctx = BACKGROUND_CONTEXT;
const DEADLINE_MS = 5000;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const AWKWARD = `it's "a" $HOME new\nline`;

async function until(what: string, ready: () => boolean, ms = DEADLINE_MS): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function within<T>(what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), DEADLINE_MS); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

const failure = (result: Result<unknown, { code: string }>): string => (result.ok ? 'ok' : result.error.code);

// A reader of a FIFO sees its end when the last process that holds the write end is gone.
function witness(dir: string) {
  const path = join(dir, 'alive');
  assert.equal(spawnSync('mkfifo', [path]).status, 0);
  const gone = open(path, 'r').then(async (file) => {
    try { await file.readFile(); } finally { await file.close(); }
  });
  return {
    path,
    gone: () => within('the end of the command and its children', gone),
    release() { try { closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK)); } catch { return; } },
  };
}

type Reply = { text: string; isError: boolean; images: string[]; details: unknown };

// The tools run in a real Harness; a reply is the tool result that the model's next request carries.
async function openTools(env: ExecutionEnv, extensions: Extension[] = []) {
  const faux = fauxProvider({ models: [{ id: 'scripted', input: ['text', 'image'], contextWindow: 100_000_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(CodingTools);
  for (const extension of extensions) registry.install(extension);
  const model = faux.getModel();
  const harness = await Harness.open(new MemoryStorage(), { models, registry, env: () => env }, ctx);
  const root = await harness.root(ctx, { agent: { model: { provider: model.provider, modelId: model.id } } });
  const submit = async (name: string, args: Parameters<typeof fauxToolCall>[1], answer: FauxResponseStep) => {
    faux.setResponses([fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' }), answer]);
    return root.submit({ type: 'input', content: 'go' }, ctx);
  };
  return {
    async call(name: string, args: Parameters<typeof fauxToolCall>[1]): Promise<Reply> {
      let result: ToolResultMessage | undefined;
      const work = await submit(name, args, (request) => {
        const last = request.messages.at(-1);
        if (last?.role === 'toolResult') result = last;
        return fauxAssistantMessage('done');
      });
      await work.wait(ctx);
      assert.ok(result, `the model got no result of ${name}`);
      return {
        text: result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n'),
        images: result.content.flatMap((block) => (block.type === 'image' ? [`${block.mimeType} ${block.data}`] : [])),
        isError: result.isError,
        details: result.details,
      };
    },
    async abortWhen(name: string, args: Parameters<typeof fauxToolCall>[1], ready: () => Promise<void>): Promise<string> {
      const work = await submit(name, args, fauxAssistantMessage('not reached'));
      await ready();
      await root.abort(ctx);
      return (await work.wait(ctx)).status;
    },
    close: () => harness.close(ctx),
  };
}

type Tools = Awaited<ReturnType<typeof openTools>>;
type Here = { env: ExecutionEnv; dir: string; base: string; call: Tools['call']; abortWhen: Tools['abortWhen'] };
type Site = { name: string; base: string; open(name: string): Promise<{ env: ExecutionEnv; extensions: Extension[] }> };
type RuntimeSite = Site & { ko: string; env: NodeJS.ProcessEnv; openRuntime(runtime: string, cwd: string): ReturnType<typeof openEnv> };

const scratch = realpathSync(mkdtempSync('/tmp/koa-env-'));

// `rt` is the runtime's side of `host`. While `bin/hold` exists, the runtime's cat reports `bin/held` and waits.
function layout(name: string): string {
  const base = join(scratch, name);
  for (const dir of ['rt', 'host', 'home', 'tmp', 'bin', 'fallback']) mkdirSync(join(base, dir), { recursive: true });
  writeFileSync(join(base, 'bin', 'cat'), `#!/bin/sh
d=\${0%/*}
if [ -e "$d/hold" ]; then : > "$d/held"; while [ -e "$d/hold" ]; do /bin/sleep 0.01; done; fi
exec /bin/cat "$@"
`, { mode: 0o755 });
  return base;
}

const rootedOf = (base: string) => ({ ...runtimeOf(base), paths: [{ host: join(base, 'host'), runtime: '/' }] });

const runtimeOf = (base: string) => ({
  env: { HOME: join(base, 'home'), TMPDIR: join(base, 'tmp'), PATH: `${join(base, 'bin')}:/usr/bin:/bin` },
  cwd: join(base, 'fallback'),
  paths: [{ host: join(base, 'host'), runtime: join(base, 'rt') }],
});

async function hold<T>(base: string, use: (held: () => Promise<void>) => Promise<T>): Promise<T> {
  const [gate, held] = [join(base, 'bin', 'hold'), join(base, 'bin', 'held')];
  rmSync(held, { force: true });
  writeFileSync(gate, '');
  try { return await use(() => until('the held cat', () => existsSync(held))); } finally { rmSync(gate, { force: true }); }
}

function runtimeSite(name: string, base: string, ko: string, env: NodeJS.ProcessEnv): RuntimeSite {
  const openRuntime = (runtime: string, cwd: string) => openEnv({ ko, runtime, cwd, env });
  return { name, base, ko, env, openRuntime, open: (dir) => openRuntime('dev', join(base, 'host', dir)) };
}

function hostSite(): Site {
  const base = layout('node');
  return {
    name: 'host', base,
    async open(dir) {
      const env = createHostEnv({ cwd: join(base, 'rt', dir), agentDir: join(base, 'agent'), env: { PATH: '/usr/bin:/bin', HOME: join(base, 'home') }, shell: { shell: '/bin/bash', args: ['-c'] } });
      return { env, extensions: [] };
    },
  };
}

function fakeSite(name: string) {
  const base = layout(name);
  const ko = process.env.KO_FAKE_KO;
  if (!ko || !existsSync(ko)) throw new Error('KO_FAKE_KO is not set or not built; run make -C koa test');
  const [runtimes, log, gate] = [join(base, 'runtimes.json'), join(base, 'exec.jsonl'), join(base, 'gate')];
  const env = { PATH: '/usr/bin:/bin', HOME: join(base, 'user'), KO_FAKE_RUNTIMES: runtimes, KO_FAKE_EXEC_LOG: log, KO_FAKE_EXEC_GATE: gate, KO_SOCKET: '/tmp/fake/socket', KO_PANE: 'pane_1', HOST_SECRET: 'leak' };
  const setRuntimes = (entries: Record<string, unknown>) => writeFileSync(runtimes, JSON.stringify(entries));
  setRuntimes({ dev: { ...runtimeOf(base), source: { type: 'session', id: 'session_3' } }, rooted: rootedOf(base), bare: {}, inside: { koa: 'runtime' } });
  writeFileSync(log, '');
  writeFileSync(gate, '');
  return Object.assign(runtimeSite('fake runtime', base, ko, env), {
    setRuntimes,
    execs: (): Record<string, unknown>[] => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => {
      const entry: unknown = JSON.parse(line);
      assert.ok(isRecord(entry) && isRecord(entry.request));
      return entry.request;
    }),
    holdExecs() {
      rmSync(gate);
      rmSync(`${gate}.waiting`, { force: true });
      return { waiting: (ms?: number) => until('an exec at its gate', () => existsSync(`${gate}.waiting`), ms), release: () => writeFileSync(gate, '') };
    },
  });
}

const realKo = join(import.meta.dirname, '..', 'build', 'ko', 'bin', 'ko');
const hasReal = existsSync(realKo);
if (!hasReal && process.env.KO_TS_TEST_REQUIRED === '1') throw new Error('build/ko/bin/ko is missing: run make build');

let server: ChildProcess | undefined;
const realState = join(scratch, 'state');

function realSite(): RuntimeSite {
  const base = layout('real');
  return runtimeSite('real runtime', base, realKo, { PATH: '/usr/bin:/bin', HOME: join(base, 'user'), KO_STATE_DIR: realState, KO_SOCKET: join(realState, 'socket'), HOST_SECRET: 'leak' });
}

const host = hostSite();
const fake = fakeSite('fake');
const real = hasReal ? realSite() : undefined;
const runtimes: RuntimeSite[] = real ? [fake, real] : [fake];
// The largest data goes through one runtime: the fake is a debug build and slow with it.
const bulk = [real ?? fake];

before(async () => {
  if (!real) return;
  mkdirSync(realState, { mode: 0o700 });
  const config = join(realState, 'config.yaml');
  writeFileSync(config, JSON.stringify({ runtimes: { dev: { command: {}, ...runtimeOf(real.base) }, rooted: { command: {}, ...rootedOf(real.base) }, bare: { command: {} }, inside: { command: {}, koa: 'runtime' } } }));
  server = spawn(realKo, ['server', '--server', realState, '--config', config], { env: { PATH: '/usr/bin:/bin', HOME: realState, SHELL: '/bin/sh', KO_RUNTIME_COMMAND_KIND: '1', KO_STOP_ESCALATION_MS: '200' }, stdio: 'ignore' });
  await until('the server to answer', () => spawnSync(realKo, ['api', '/runtimes'], { env: real.env }).status === 0);
});
after(async () => {
  const child = server;
  if (child) {
    spawn(realKo, ['kill-server', '--server', realState], { stdio: 'ignore' });
    await until('the test server to exit', () => child.exitCode !== null || child.signalCode !== null);
  }
  rmSync(scratch, { recursive: true, force: true });
});

let cases = 0;
async function at<T>(site: Site, use: (here: Here) => Promise<T>): Promise<T> {
  const name = `case-${++cases}`;
  const dir = join(site.base, 'rt', name);
  mkdirSync(dir);
  mkdirSync(join(site.base, 'host', name), { recursive: true });
  const { env, extensions } = await site.open(name);
  const tools = await openTools(env, extensions);
  try { return await use({ env, dir, base: site.base, call: tools.call, abortWhen: tools.abortWhen }); } finally {
    await tools.close();
    await env.cleanup(ctx);
  }
}

const table: { name: string; run(t: TestContext): Promise<void> }[] = [];

// Each case returns what must be equal in every place, with its directory as DIR.
function everywhere(name: string, use: (here: Here) => Promise<unknown>, places = runtimes): void {
  table.push({ name, async run(t) {
    let expected: { value: unknown } | undefined;
    const run = (site: Site) => t.test(site.name, () => at(site, async (here) => {
      const value: unknown = JSON.parse(JSON.stringify((await use(here)) ?? null).replaceAll(here.dir, 'DIR'));
      if (expected) assert.deepEqual(value, expected.value, 'the runtime differs from the host');
      else expected = { value };
    }));
    await run(host);
    await Promise.all(places.map(run));
  } });
}

const runIn = (places: RuntimeSite[], use: (site: RuntimeSite) => Promise<void>) => async (t: TestContext): Promise<void> => { await Promise.all(places.map((site) => t.test(site.name, () => use(site)))); };

function inRuntimes(name: string, use: (site: RuntimeSite) => Promise<void>): void { table.push({ name, run: runIn(runtimes, use) }); }

// For a case that holds the runtime's cat or looks at its temp directory.
function aloneInRuntimes(name: string, use: (site: RuntimeSite) => Promise<void>, places = runtimes): void { test(name, { concurrency: true }, runIn(places, use)); }

async function run(env: ExecutionEnv, command: string | string[], options: ShellExecOptions = {}, signal?: AbortSignal) {
  const out = { stdout: '', stderr: '' };
  const result = await env.exec(command, { onOutput: (text, _context, info) => { out[info.stream] += text; }, ...options }, signal ? withAbortSignal(signal, ctx) : ctx);
  return { result, ...out };
}

// ---- the table: durable's tools and the env, on the host and in both runtimes ----

everywhere('bash gives both streams, the cwd, an exit code and a signal as 128 plus its number', async ({ call, dir }) => {
  const both = await call('bash', { command: 'printf "out\\n"; printf "err\\n" >&2; pwd' });
  assert.deepEqual(both.text.trim().split('\n').sort(), [dir, 'err', 'out'].sort());
  const failed = await call('bash', { command: 'echo before; exit 3' });
  assert.match(failed.text, /before[\s\S]*Command exited with code 3/);
  assert.equal(failed.isError, true);
  const killed = await call('bash', { command: 'kill -9 $$' });
  assert.match(killed.text, /Command exited with code 137/);
  const terminated = await call('bash', { command: 'kill -TERM $$' });
  assert.match(terminated.text, /Command exited with code 143/);
  return [failed, killed, terminated];
});

everywhere('a timeout ends the command and its children and keeps its output', async ({ call, dir }) => {
  const alive = witness(dir);
  try {
    const late = await call('bash', { command: `exec 3> ${alive.path}; sleep 30 & echo ready; wait`, timeout: 1.5 });
    assert.match(late.text, /ready[\s\S]*Command timed out after 1\.5 seconds/);
    await alive.gone();
    return late;
  } finally { alive.release(); }
});

everywhere('an abort ends a command that ignores SIGTERM, and its children', async ({ abortWhen, dir }) => {
  const alive = witness(dir);
  try {
    const ready = join(dir, 'ready');
    const status = await abortWhen('bash', { command: `trap '' TERM; exec 3> ${alive.path}; sleep 30 & : > ${ready}; wait` }, () => until('the command', () => existsSync(ready)));
    await alive.gone();
    return status;
  } finally { alive.release(); }
});

everywhere('long output keeps its tail, and the env reads the whole of it back from the full-output file', async ({ call, env }) => {
  const reply = await call('bash', { command: `awk 'BEGIN { for (i = 0; i < 30000; i++) print i " é€ line" }'` });
  const whole = Array.from({ length: 30000 }, (_, i) => `${i} é€ line\n`).join('');
  const path = /Full output: (\S+)/.exec(reply.text)?.[1];
  assert.ok(path, reply.text.slice(-300));
  assert.match(reply.text, /29998 é€ line\n29999 é€ line/);
  assert.ok(!reply.text.includes('�') && !reply.text.includes('\n20 é'));
  assert.equal(Buffer.from(getOrThrow(await env.readBinaryFile(path, ctx))).toString('utf8'), whole);
  const read = await call('read', { path, offset: 20001, limit: 1 });
  assert.match(read.text, /^20000 é€ line\n/);
  return [reply.text.replace(path, 'PATH'), read.text];
});

everywhere('exec keeps a character that is split over chunks, per stream', async ({ env, dir }) => {
  const gate = join(dir, 'gate');
  const chunks: string[] = [];
  const result = await env.exec(`printf 'a\\303'; while [ ! -e gate ]; do sleep 0.01; done; printf 'b\\303' >&2; printf '\\251'; printf '\\250' >&2`, {
    onOutput: (text, _context, info) => { chunks.push(`${info.stream} ${text}`); if (text === 'a') writeFileSync(gate, ''); },
  }, ctx);
  assert.equal(getOrThrow(result).exitCode, 0);
  const of = (stream: string) => chunks.filter((chunk) => chunk.startsWith(stream)).map((chunk) => chunk.slice(stream.length + 1)).join('');
  assert.deepEqual([of('stdout'), of('stderr')], ['aé', 'bè']);
});

everywhere('exec tells a start that failed from a command that failed, and a throwing callback ends the command', async ({ env, dir }) => {
  const missing = await run(env, ['koa-env-no-such-program']);
  const nowhere = await run(env, 'echo ran', { cwd: 'nowhere' });
  assert.deepEqual([failure(missing.result), failure(nowhere.result), nowhere.stdout], ['spawn_error', 'spawn_error', '']);
  assert.ok(!nowhere.result.ok);
  assert.match(nowhere.result.error.message, /^Working directory does not exist: .*\/nowhere\n/);
  const own = await run(env, 'echo no such thing >&2; exit 127');
  assert.deepEqual([getOrThrow(own.result).exitCode, own.stderr], [127, 'no such thing\n']);
  const given = await run(env, 'printf %s "$GIVEN"', { env: { GIVEN: `a 'b' $c` } });
  assert.equal(given.stdout, `a 'b' $c`);
  const timeouts = [];
  for (const timeout of [0, -1, Number.NaN, 1e10]) timeouts.push(failure((await run(env, 'echo ran', { timeout })).result));
  assert.deepEqual(timeouts, ['timeout', 'timeout', 'timeout', 'timeout']);
  const alive = witness(dir);
  try {
    const thrown = await run(env, `exec 3> ${alive.path}; sleep 30 & echo x; wait`, { onOutput: () => { throw new Error('the callback failed'); } });
    assert.equal(failure(thrown.result), 'callback_error');
    await alive.gone();
  } finally { alive.release(); }
  // The runtime's error also has ko's own line.
  return nowhere.result.error.message.split('\n').slice(0, 2);
});

everywhere('cleanup ends each command that the env still runs', async ({ env, dir }) => {
  const alive = witness(dir);
  try {
    let started = false;
    const running = run(env, `exec 3> ${alive.path}; sleep 30 & echo x; wait`, { onOutput: () => { started = true; } });
    await until('the command', () => started);
    await env.cleanup(ctx);
    await within('the exec to settle', running);
    await alive.gone();
  } finally { alive.release(); }
});

everywhere('read gives text by offset and limit, invalid UTF-8, an empty file and an image', async ({ call, dir }) => {
  writeFileSync(join(dir, 'ten.txt'), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n'));
  writeFileSync(join(dir, AWKWARD), Buffer.from([0x68, 0x69, 0xff, 0xfe, 0x0a, 0x74, 0x61, 0x69, 0x6c]));
  writeFileSync(join(dir, 'empty'), '');
  writeFileSync(join(dir, 'picture.dat'), PNG);
  const part = await call('read', { path: 'ten.txt', offset: 3, limit: 2 });
  assert.match(part.text, /^line 3\nline 4\n[\s\S]*6 more lines in file\. Use offset=5/);
  const invalid = await call('read', { path: AWKWARD });
  assert.equal(invalid.text, 'hi��\ntail');
  const image = await call('read', { path: join(dir, 'picture.dat') });
  assert.deepEqual(image.images, [`image/png ${PNG.toString('base64')}`]);
  return [part, invalid, image, await call('read', { path: 'empty' }), await call('read', { path: 'ten.txt', offset: 99 })];
});

everywhere('read refuses a missing file, a directory, a file without permission and a FIFO', async ({ call, env, dir }) => {
  mkdirSync(join(dir, 'folder'));
  writeFileSync(join(dir, 'secret'), 'x', { mode: 0o000 });
  assert.equal(spawnSync('mkfifo', [join(dir, 'pipe')]).status, 0);
  const missing = await call('read', { path: 'missing.txt' });
  assert.match(missing.text, /no such file/i);
  const replies = [missing, await call('read', { path: 'folder' }), await call('read', { path: 'secret' }), await call('read', { path: 'pipe' })];
  assert.deepEqual(replies.map((reply) => reply.isError), [true, true, true, true]);
  const codes = [];
  for (const path of ['missing.txt', 'folder', 'secret', 'pipe', 'empty/below', 'secret/below']) codes.push(failure(await env.openBinaryReader(path, undefined, ctx)));
  assert.deepEqual(codes, ['not_found', 'is_directory', 'permission_denied', 'invalid', 'not_found', 'not_directory']);
  const texts = [];
  for (const path of ['missing.txt', 'folder', 'secret']) texts.push(failure(await env.readTextFile(path, ctx)));
  assert.deepEqual(texts, ['not_found', 'is_directory', 'permission_denied']);
});

everywhere('read and the readers handle a file above the in-memory limit', async ({ call, env, dir }) => {
  const lines = 280_000;
  const line = (i: number) => `${String(i).padStart(7, '0')} é ${'x'.repeat(52)}\n`;
  const bytes = Buffer.from(Array.from({ length: lines }, (_, i) => line(i)).join(''));
  assert.ok(bytes.length > 16 * 1024 * 1024);
  writeFileSync(join(dir, 'big.log'), bytes);
  const reply = await call('read', { path: 'big.log', offset: lines - 9, limit: 2 });
  assert.ok(reply.text.startsWith(line(lines - 10) + line(lines - 9).trimEnd()), reply.text);
  const reader = getOrThrow(await env.openBinaryReader('big.log', undefined, ctx));
  try {
    const from = bytes.length - 100_000;
    assert.ok(bytes.subarray(from).equals(getOrThrow(await reader.read(from, 200_000, ctx))));
    assert.ok(bytes.subarray(777, 777 + 70_001).equals(getOrThrow(await reader.read(777, 70_001, ctx))));
  } finally { await reader.close(ctx); }
  return reply;
}, bulk);

everywhere('write makes directories, keeps bytes, links and modes, and refuses a read-only file', async ({ call, env, dir }) => {
  const replies = [];
  const big = Array.from({ length: 6000 }, (_, i) => `line ${i} é ${'y'.repeat(50)}`).join('\n');
  assert.ok(Buffer.byteLength(big) > 5 * 64 * 1024);
  replies.push(await call('write', { path: `${AWKWARD}/deep/${AWKWARD}`, content: big }));
  assert.equal(readFileSync(join(dir, AWKWARD, 'deep', AWKWARD), 'utf8'), big);
  replies.push(await call('write', { path: 'empty.txt', content: '' }));
  assert.equal(readFileSync(join(dir, 'empty.txt'), 'utf8'), '');

  writeFileSync(join(dir, 'target.sh'), 'a longer old text', { mode: 0o755 });
  chmodSync(join(dir, 'target.sh'), 0o755);
  symlinkSync('target.sh', join(dir, 'link'));
  linkSync(join(dir, 'target.sh'), join(dir, 'hard'));
  replies.push(await call('write', { path: 'link', content: 'new' }));
  assert.ok(lstatSync(join(dir, 'link')).isSymbolicLink());
  assert.deepEqual([readFileSync(join(dir, 'target.sh'), 'utf8'), readFileSync(join(dir, 'hard'), 'utf8'), statSync(join(dir, 'target.sh')).mode & 0o777], ['new', 'new', 0o755]);

  writeFileSync(join(dir, 'fixed'), 'kept', { mode: 0o444 });
  const refused = await call('write', { path: 'fixed', content: 'lost' });
  assert.match(refused.text, /permission denied/i);
  const codes = [];
  for (const path of ['fixed', '.', 'fixed/below']) codes.push(failure(await env.writeFile(path, 'lost', ctx)));
  assert.deepEqual(codes, ['permission_denied', 'is_directory', 'unknown']);
  assert.equal(readFileSync(join(dir, 'fixed'), 'utf8'), 'kept');
  return [...replies, refused.isError];
});

everywhere('edit keeps CRLF and the byte-order mark, and names what it cannot edit', async ({ call, dir }) => {
  writeFileSync(join(dir, 'dos.txt'), '﻿one\r\ntwo é\r\nthree\r\n');
  const edited = await call('edit', { path: 'dos.txt', edits: [{ oldText: 'two é\nthree', newText: '2\n3' }] });
  assert.equal(readFileSync(join(dir, 'dos.txt'), 'utf8'), '﻿one\r\n2\r\n3\r\n');
  const absent = await call('edit', { path: 'dos.txt', edits: [{ oldText: 'absent', newText: 'x' }] });
  const missing = await call('edit', { path: 'missing.txt', edits: [{ oldText: 'a', newText: 'b' }] });
  assert.match(missing.text, /Error code: not_found/);
  return [edited, absent, missing];
});

everywhere('a rename to another name of the same file keeps it, and a change of case renames', async ({ env, dir }) => {
  mkdirSync(join(dir, 'empty'));
  mkdirSync(join(dir, 'lower'));
  writeFileSync(join(dir, 'note'), 'text');
  symlinkSync('.', join(dir, 'alias'));
  const codes = [];
  for (const [from, to] of [['empty', 'alias/empty'], ['note', 'alias/note'], ['lower', 'LOWER'], ['note', 'NOTE']] as const) codes.push(failure(await env.renameFile(from, to, ctx)));
  assert.deepEqual(codes, ['ok', 'ok', 'ok', 'ok']);
  assert.deepEqual(readdirSync(dir).sort(), ['LOWER', 'NOTE', 'alias', 'empty']);
  assert.equal(readFileSync(join(dir, 'NOTE'), 'utf8'), 'text');
});

everywhere('the file operations give the same facts and the same error codes', async ({ env, dir }) => {
  const seen: Record<string, unknown> = {};
  const note = async (name: string, work: Promise<Result<unknown, { code: string }>>) => {
    const result = await work;
    seen[name] = result.ok ? result.value ?? 'ok' : result.error.code;
  };
  writeFileSync(join(dir, 'a.txt'), '12345');
  mkdirSync(join(dir, 'full'));
  writeFileSync(join(dir, 'full', AWKWARD), 'x');
  symlinkSync('a.txt', join(dir, 'link'));
  symlinkSync('gone', join(dir, 'dangling'));

  const info = getOrThrow(await env.fileInfo('a.txt', ctx));
  assert.ok(Math.abs(info.mtimeMs - statSync(join(dir, 'a.txt')).mtimeMs) < 1);
  assert.deepEqual({ ...info, mtimeMs: 0 }, { name: 'a.txt', path: join(dir, 'a.txt'), kind: 'file', size: 5, mtimeMs: 0 });
  assert.equal(getOrThrow(await env.fileInfo('dangling', ctx)).kind, 'symlink');
  assert.equal(getOrThrow(await env.fileInfo('full', ctx)).kind, 'directory');
  await note('info of a missing file', env.fileInfo('gone', ctx));
  await note('info below a file', env.fileInfo('a.txt/x', ctx));

  await note('append', env.appendFile('a.txt', '67', ctx));
  await note('append makes a file', env.appendFile('new/b.txt', 'b', ctx));
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), '1234567');
  await note('truncate', env.truncateFile('a.txt', 3, ctx));
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), '123');
  await note('extend', env.truncateFile('a.txt', 5, ctx));
  assert.deepEqual(readFileSync(join(dir, 'a.txt')), Buffer.from('123\0\0'));
  await note('truncate a missing file', env.truncateFile('gone', 0, ctx));
  assert.ok(!existsSync(join(dir, 'gone')));
  await note('flush a file', env.flushFile('a.txt', ctx));
  await note('flush a missing file', env.flushFile('gone', ctx));
  await note('flush a directory', env.flushDir('full', ctx));
  await note('flush a file as a directory', env.flushDir('a.txt', ctx));

  await note('rename', env.renameFile('a.txt', 'c.txt', ctx));
  assert.ok(existsSync(join(dir, 'c.txt')) && !existsSync(join(dir, 'a.txt')));
  const entered = await env.renameFile('c.txt', 'full', ctx);
  assert.equal(entered.ok, false);
  assert.ok(existsSync(join(dir, 'c.txt')), 'a rename does not enter a directory');
  await note('rename a missing file', env.renameFile('gone', 'x', ctx));

  await note('exists', env.exists('c.txt', ctx));
  await note('exists not', env.exists('gone', ctx));
  await note('create an existing directory', env.createDir('full', { recursive: true }, ctx));
  await note('create below a missing one', env.createDir('p/q', { recursive: false }, ctx));
  await note('create with parents', env.createDir('p/q', { recursive: true }, ctx));
  await note('canonical', env.canonicalPath('new/../c.txt', ctx));
  await note('canonical of a missing file', env.canonicalPath('gone', ctx));
  await note('canonical of a dangling link', env.canonicalPath('dangling', ctx));
  const listed = getOrThrow(await env.listDir('full', ctx));
  assert.deepEqual(listed.map((entry) => [entry.name, entry.path, entry.size]), [[AWKWARD, join(dir, 'full', AWKWARD), 1]]);
  seen.list = getOrThrow(await env.listDir('.', ctx)).map((entry) => `${entry.kind} ${entry.name}`).sort();

  await note('remove a missing file', env.remove('gone', undefined, ctx));
  await note('remove a missing file with force', env.remove('gone', { force: true }, ctx));
  assert.equal((await env.remove('full', undefined, ctx)).ok, false);
  assert.ok(existsSync(join(dir, 'full', AWKWARD)));
  await note('remove a tree', env.remove('full', { recursive: true }, ctx));
  assert.ok(!existsSync(join(dir, 'full')));
  await note('remove a link', env.remove('link', undefined, ctx));

  const made = getOrThrow(await env.createTempDir('pre-', ctx));
  const file = getOrThrow(await env.createTempFile({ prefix: 'in-', suffix: '.log' }, ctx));
  assert.ok(statSync(made).isDirectory() && /\/pre-[^/]+$/.test(made));
  assert.ok(statSync(file).size === 0 && /\/in-[^/]*\.log$/.test(file), file);
  for (const path of [made, file]) getOrThrow(await env.remove(path, { recursive: true }, ctx));
  assert.deepEqual(getOrThrow(await env.readTextLines('new/b.txt', { maxLines: 3 }, ctx)), ['b']);
  return seen;
});

// ---- durable's own cases ----

const assertions = {
  ok: (value: unknown, message?: string) => assert.ok(value, message),
  strictEqual: (actual: unknown, expected: unknown) => assert.strictEqual(actual, expected),
  deepEqual: (actual: unknown, expected: unknown) => assert.deepStrictEqual(actual, expected),
  partialDeepEqual: (actual: unknown, expected: unknown) => assert.partialDeepStrictEqual(actual, expected),
  greaterThan: (actual: number, expected: number) => assert.ok(actual > expected),
  rejects: (work: Promise<unknown>, text: string) => assert.rejects(work, (error: unknown) => error instanceof Error && error.message.includes(text)),
};

for (const site of [host, ...runtimes]) {
  test(`durable's conformance cases, but the watch cases: ${site.name}`, { concurrency: 4 }, async (t) => {
    const all = createEnvConformance({ assertions, withEnv: (use) => at(site, ({ env }) => use(env)) }).filter((entry) => !entry.name.startsWith('watch '));
    assert.ok(all.length > 10);
    await Promise.all(all.map((entry) => t.test(entry.name, () => entry.run())));
  });
}

// ---- a runtime's own rules ----

test('a path maps by the longest host prefix, a mapped path stays, and equal runtimes have one id', async () => {
  const site = fakeSite('mapping');
  const opened = async (paths: { host: string; runtime: string }[]) => {
    site.setRuntimes({ dev: { cwd: '/start', paths } });
    return (await site.openRuntime('dev', '/elsewhere')).env;
  };
  const absolute = async (env: ExecutionEnv, given: string) => {
    const once = getOrThrow(await env.absolutePath(given, ctx));
    assert.equal(getOrThrow(await env.absolutePath(once, ctx)), once, `${once} maps again`);
    return once;
  };
  const two = [{ host: '/h', runtime: '/r' }, { host: '/h/deep', runtime: '/other' }];
  const several = await opened(two);
  for (const [given, want] of [['/h/a/b', '/r/a/b'], ['/h', '/r'], ['/h/deep/x', '/other/x'], ['/hx/a', '/hx/a'], ['x/../y', '/start/y'], ['file:///h/a%20b', '/r/a b']] as const) assert.equal(await absolute(several, given), want);
  assert.equal(await absolute(await opened([...two, { host: '/', runtime: '/everything' }]), '/hx/a'), '/everything/hx/a');
  assert.equal(await absolute(await opened([{ host: '/w', runtime: '/w/inner' }]), '/w/a'), '/w/inner/a');
  const rooted = await opened([{ host: '/h', runtime: '/' }]);
  assert.deepEqual([await absolute(rooted, '/h/x'), await absolute(rooted, '/h/h/x'), await absolute(rooted, '/h/x')], ['/x', '//h/x', '/x']);

  site.setRuntimes({ one: {}, two: {} });
  const ids = [];
  for (const [runtime, KO_SOCKET] of [['one', '/s'], ['one', '/s'], ['two', '/s'], ['one', '/t']] as const) ids.push((await openEnv({ ko: site.ko, runtime, cwd: '/', env: { ...site.env, KO_SOCKET } })).env.id);
  assert.equal(ids[0], ids[1]);
  assert.equal(new Set(ids).size, 3);
});

inRuntimes('a file has one canonical path by its host path, its runtime path, a relative path and a link', async (site) => {
  await at(site, async ({ env, dir }) => {
    const file = join(dir, 'file');
    writeFileSync(file, 'x');
    symlinkSync('file', join(dir, 'link'));
    symlinkSync('.', join(dir, 'folder'));
    const hostDir = dir.replace(join(site.base, 'rt'), join(site.base, 'host'));
    for (const path of [join(hostDir, 'file'), file, 'file', './folder/../file', 'link', join(hostDir, 'folder', 'link')]) assert.equal(getOrThrow(await env.canonicalPath(path, ctx)), file, path);
  });
});

inRuntimes('a mapped path that would map again reaches its file through read, write and edit', async (site) => {
  const [hostDir, file] = [join(site.base, 'host'), join(site.base, 'host', 'again.txt')];
  const { env } = await site.openRuntime('rooted', '/elsewhere');
  const path = getOrThrow(await env.absolutePath(`${hostDir}${file}`, ctx));
  assert.equal(path, `/${file}`);
  writeFileSync(file, '');
  for (const name of [path, `${hostDir}${file}`]) assert.equal(getOrThrow(await env.canonicalPath(name, ctx)), path);
  const tools = await openTools(env);
  try {
    assert.equal((await tools.call('write', { path, content: 'one two' })).isError, false);
    assert.equal(readFileSync(file, 'utf8'), 'one two');
    assert.equal((await tools.call('edit', { path, edits: [{ oldText: 'two', newText: '2' }] })).isError, false);
    assert.equal((await tools.call('read', { path })).text, 'one 2');
    assert.equal((await tools.call('read', { path: `${hostDir}${file}` })).text, 'one 2');
  } finally { await tools.close(); }
});

inRuntimes('the cwd is the mapped host cwd, else the configured one, else where an exec starts; ~ is the runtime home', async (site) => {
  const pwd = async (runtime: string, cwd: string) => (await run((await site.openRuntime(runtime, cwd)).env, 'pwd -P')).stdout.trim();
  mkdirSync(join(site.base, 'rt', 'proj'), { recursive: true });
  assert.equal(await pwd('dev', join(site.base, 'host', 'proj')), join(site.base, 'rt', 'proj'));
  assert.equal(await pwd('dev', '/elsewhere'), join(site.base, 'fallback'));
  const { env } = await site.openRuntime('bare', '/elsewhere');
  const { cwd } = await env.context();
  assert.ok(cwd.startsWith('/'));
  assert.equal(env.cwd, cwd);
  assert.equal(getOrThrow(await env.absolutePath('x', ctx)), join(cwd, 'x'));

  const tools = await openTools((await site.openRuntime('dev', '/elsewhere')).env);
  try {
    await tools.call('write', { path: '~/note.txt', content: 'at home' });
    assert.equal(readFileSync(join(site.base, 'home', 'note.txt'), 'utf8'), 'at home');
    assert.equal((await tools.call('read', { path: '~/note.txt' })).text, 'at home');
  } finally { await tools.close(); }
});

inRuntimes('nothing of the host environment enters the runtime, and inheritEnv false is refused', async (site) => {
  await at(site, async ({ env, call }) => {
    const { text } = await call('bash', { command: 'env' });
    assert.match(text, /KO_RUNTIME=dev/);
    assert.doesNotMatch(text, /HOST_SECRET|KO_PANE|KO_SOCKET/);
    assert.equal((await run(env, 'echo ran', { inheritEnv: false })).result.ok, false);
    if (site !== fake) return;
    await run(env, 'true # given', { env: { GIVEN: 'x' } });
    const sent = (command: string) => fake.execs().filter(({ argv }) => Array.isArray(argv) && argv.at(-1) === command).map((request) => request.env);
    assert.deepEqual([sent('env'), sent('true # given')], [[undefined], [{ GIVEN: 'x' }]]);
  });
});

inRuntimes('the context files come outermost first, one for each directory, without a byte-order mark', async (site) => {
  const top = join(site.base, 'rt', 'context');
  mkdirSync(join(top, 'inner'), { recursive: true });
  writeFileSync(join(top, 'CLAUDE.md'), '﻿outer claude');
  writeFileSync(join(top, 'inner', 'AGENTS.md'), 'inner agents');
  writeFileSync(join(top, 'inner', 'CLAUDE.md'), 'shadowed');
  const { env } = await site.openRuntime('dev', join(site.base, 'host', 'context', 'inner'));
  assert.deepEqual(await env.context(), {
    cwd: join(top, 'inner'),
    contextFiles: [{ path: join(top, 'CLAUDE.md'), content: 'outer claude' }, { path: join(top, 'inner', 'AGENTS.md'), content: 'inner agents' }],
  });
  assert.equal(runtimePrompt(env, '/in', '/out', { runtime: ['bash', 'read'], host: ['spawn_agent'] }), "The tools bash, read and the user's ! commands run in runtime dev, at /in. Every other tool (spawn_agent) runs on the host, at /out, not in the runtime.");
});

inRuntimes('a missing runtime, one that runs koa inside it and a missing ko are refused', async (site) => {
  await assert.rejects(site.openRuntime('gone', '/'), /no runtime gone in /);
  await assert.rejects(site.openRuntime('inside', '/'), /runtime inside runs koa inside it: start koa in a pane of that runtime/);
  await assert.rejects(openEnv({ ko: '/nonexistent/ko', runtime: 'dev', cwd: '/', env: site.env }));
});

test('opening does not wait for the runtime, and an abort while it starts ends the call before the command runs', async () => {
  const site = fakeSite('starting');
  const gate = site.holdExecs();
  const { env } = await within('openEnv', site.openRuntime('dev', join(site.base, 'host')));
  let read = false;
  const context = env.context().then((value) => { read = true; return value; });
  await gate.waiting();
  assert.equal(read, false);
  const stop = new AbortController();
  const bash = run(env, 'echo ran', {}, stop.signal);
  const file = env.readTextFile('x', withAbortSignal(stop.signal, ctx));
  stop.abort();
  assert.deepEqual([failure((await within('the exec', bash)).result), failure(await within('the read', file))], ['aborted', 'aborted']);
  gate.release();
  assert.equal((await context).problem, undefined);
  assert.equal((await run(env, 'echo after')).stdout, 'after\n');
  assert.ok(!JSON.stringify(site.execs()).includes('echo ran'));
});

test('an abort in the tick of the call, and a timeout or a cleanup before the shell is known, end an exec', async () => {
  const site = fakeSite('early');
  const { env } = await site.openRuntime('dev', join(site.base, 'host'));
  await env.context();
  const stop = new AbortController();
  const direct = run(env, ['echo', 'ran'], {}, stop.signal);
  stop.abort();
  assert.equal(failure((await within('the aborted exec', direct)).result), 'aborted');

  const gate = site.holdExecs();
  try {
    const late = run(env, 'echo ran', { timeout: 0.1 });
    await gate.waiting();
    assert.equal(failure((await within('the timeout', late)).result), 'timeout');
    const cleaned = run(env, 'echo ran');
    await env.cleanup();
    assert.equal(failure((await within('the exec to end', cleaned)).result), 'aborted');
  } finally { gate.release(); }
  assert.equal((await run(env, 'echo after')).stdout, 'after\n');
  assert.ok(!site.execs().some(({ argv }) => Array.isArray(argv) && (argv.includes('ran') || argv.includes('echo ran'))));
});

test('a failed context read is a problem with a known cwd; without one it rejects and the next call tries again', async () => {
  const site = fakeSite('failing');
  const state = { type: 'failed', message: 'the image is gone' };
  site.setRuntimes({ dev: { ...runtimeOf(site.base), state }, bare: { state } });
  const known = (await site.openRuntime('dev', '/elsewhere')).env;
  const context = await known.context();
  assert.deepEqual([context.cwd, context.contextFiles], [join(site.base, 'fallback'), []]);
  assert.match(context.problem ?? '', /the image is gone/);
  const told = await run(known, 'pwd');
  assert.ok(!told.result.ok);
  assert.match(told.result.error.message, /the image is gone/);
  assert.equal(failure(await known.readTextFile('x', ctx)), 'unknown');

  const unknown = (await site.openRuntime('bare', '/elsewhere')).env;
  await assert.rejects(unknown.context(), /^Error: runtime bare: .*the image is gone/);
  assert.equal(failure(await unknown.readTextFile('x', ctx)), 'unknown');
  site.setRuntimes({ dev: runtimeOf(site.base), bare: {} });
  assert.equal((await run(unknown, 'echo up')).stdout, 'up\n');
  assert.equal((await unknown.context()).cwd, unknown.cwd);
});

aloneInRuntimes('content of several stages arrives whole by a write and an append, and leaves no temp file', async (site) => {
  await at(site, async ({ env, dir, base }) => {
    const before = readdirSync(join(base, 'tmp'));
    const bytes = Buffer.alloc((4 << 20) + 5, Buffer.from(Array.from({ length: 251 }, (_, i) => i)));
    writeFileSync(join(dir, 'log'), 'head');
    getOrThrow(await env.appendFile('log', bytes, ctx));
    assert.ok(readFileSync(join(dir, 'log')).equals(Buffer.concat([Buffer.from('head'), bytes])));
    getOrThrow(await env.writeFile('log', bytes, ctx));
    assert.ok(readFileSync(join(dir, 'log')).equals(bytes));
    assert.deepEqual(readdirSync(join(base, 'tmp')), before);
  });
}, bulk);

aloneInRuntimes('a write that is aborted in the transfer leaves the old file whole and no temp file', async (site) => {
  await at(site, async ({ env, dir, base }) => {
    await env.exec('true', undefined, ctx);
    const before = new Set(readdirSync(join(base, 'tmp')));
    const added = () => readdirSync(join(base, 'tmp')).filter((name) => !before.has(name));
    writeFileSync(join(dir, 'old.txt'), 'old text');
    await hold(base, async (held) => {
      const stop = new AbortController();
      const writing = env.writeFile('old.txt', Buffer.alloc(1 << 19, 'n'), withAbortSignal(stop.signal, ctx));
      await held();
      assert.equal(added().length, 1);
      stop.abort();
      assert.equal(failure(await within('the write', writing)), 'aborted');
      // The real server can see the end of a client only after the command took the stdin that waits.
      if (site === fake) await until('the temp file to go', () => added().length === 0);
    });
    await until('the temp file to go', () => added().length === 0);
    assert.equal(readFileSync(join(dir, 'old.txt'), 'utf8'), 'old text');
    assert.deepEqual(readdirSync(dir), ['old.txt']);
  });
});

test('an abort between two stages of a write leaves the old file whole and no temp file', async () => {
  const site = fakeSite('stages');
  await at(site, async ({ env, dir, base }) => {
    await env.exec('true', undefined, ctx);
    const before = readdirSync(join(base, 'tmp'));
    writeFileSync(join(dir, 'old.txt'), 'old text');
    const stop = new AbortController();
    const { writing, gate } = await hold(base, async (held) => {
      const work = env.writeFile('old.txt', Buffer.alloc((8 << 20) + 5, 'n'), withAbortSignal(stop.signal, ctx));
      await held();
      return { writing: work, gate: site.holdExecs() };
    });
    try {
      // The first stage goes through the debug build of the fake: 3 s to 5 s on a Mac at work.
      await gate.waiting(30_000);
      stop.abort();
      assert.equal(failure(await within('the write', writing)), 'aborted');
    } finally { gate.release(); }
    await until('the temp file to go', () => readdirSync(join(base, 'tmp')).length === before.length);
    assert.equal(readFileSync(join(dir, 'old.txt'), 'utf8'), 'old text');
  });
});

aloneInRuntimes('a file that changes while it is read is read again, and one that grows is not', async (site) => {
  await at(site, async ({ env, dir, base }) => {
    const path = join(dir, 'file');
    const readDuring = async (change: () => void) => {
      writeFileSync(path, 'the first text');
      return (await hold(base, async (held) => {
        const reading = env.readTextFile('file', ctx);
        await held();
        change();
        return { reading };
      })).reading;
    };
    assert.equal(getOrThrow(await readDuring(() => writeFileSync(path, 'second'))), 'second');
    assert.equal(getOrThrow(await readDuring(() => writeFileSync(path, ' and more', { flag: 'a' }))), 'the first text and more');
  });
});

inRuntimes('a directory lists whole when its names fill more than one start frame, and a command above one frame is refused', async (site) => {
  await at(site, async ({ env, dir }) => {
    const names = Array.from({ length: 600 }, (_, i) => `${String(i).padStart(5, '0')}${'n'.repeat(200)}`);
    for (const name of names) writeFileSync(join(dir, name), '');
    assert.deepEqual(getOrThrow(await env.listDir('.', ctx)).map((entry) => entry.name).sort(), names);
    for (const command of [['true', 'a'.repeat(64 << 10)], `: ${'a'.repeat(64 << 10)}`]) {
      const { result } = await run(env, command);
      assert.ok(!result.ok && result.error.code === 'spawn_error', 'the command is refused');
      assert.match(result.error.message, /too long for runtime dev/);
    }
  });
});

aloneInRuntimes('a slow spill loses no output, is in the runtime, and stays after an abort', async (site) => {
  await at(site, async ({ env, base, dir }) => {
    await env.exec('true', undefined, ctx);
    const spill = { afterBytes: 1000, afterLines: 1000 };
    const command = `awk 'BEGIN { for (i = 0; i < 400000; i++) print "row " i }'`;
    const warnings: string[] = [];
    const onWarning = (warning: Error) => { warnings.push(warning.name); };
    process.on('warning', onWarning);
    const working = await hold(base, async (held) => {
      const work = run(env, command, { spill: { afterBytes: 2_500_000, afterLines: 1_000_000 } });
      await held();
      return { work };
    });
    const { result, stdout } = await working.work;
    const whole = Array.from({ length: 400000 }, (_, i) => `row ${i}\n`).join('');
    assert.ok(stdout === whole, 'the consumer got each byte');
    const path = getOrThrow(result).spillPath;
    assert.ok(path && path.startsWith(join(base, 'tmp')), path);
    assert.ok(readFileSync(path, 'utf8') === whole, 'the file has each byte');
    process.off('warning', onWarning);
    assert.deepEqual(warnings, []);

    const stop = new AbortController();
    let seen = '';
    const aborted = env.exec(`awk 'BEGIN { for (i = 0; i < 2000; i++) print i }'; echo last; sleep 30`, { spill, onOutput: (text) => { seen += text; if (seen.endsWith('last\n')) stop.abort(); } }, withAbortSignal(stop.signal, ctx));
    const ended = await within('the aborted command', aborted);
    assert.ok(!ended.ok && ended.error.code === 'aborted' && ended.error.spillPath);
    assert.match(readFileSync(ended.error.spillPath, 'utf8'), /^0\n1\n[\s\S]*1999\nlast\n$/);
    assert.deepEqual(readdirSync(dir), []);
  });
}, bulk);

inRuntimes('a reader of a large file refuses another file at its path, and a small one stays in memory', async (site) => {
  await at(site, async ({ env, dir }) => {
    for (const [size, want] of [[17 << 20, 'invalid'], [1000, 'ok']] as const) {
      writeFileSync(join(dir, 'file'), 'aaaa');
      truncateSync(join(dir, 'file'), size);
      const reader = getOrThrow(await env.openBinaryReader('file', undefined, ctx));
      writeFileSync(join(dir, 'other'), 'bbbb');
      truncateSync(join(dir, 'other'), size);
      renameSync(join(dir, 'other'), join(dir, 'file'));
      const read = await reader.read(0, 4, ctx);
      assert.equal(failure(read), want);
      if (read.ok) assert.equal(Buffer.from(read.value).toString(), 'aaaa');
      await reader.close(ctx);
    }
  });
});

test('a read of a small file takes at most two execs, and watch is not supported', async () => {
  await at(fake, async ({ env, dir, call }) => {
    writeFileSync(join(dir, 'small.txt'), 'small');
    await call('read', { path: 'small.txt' });
    const before = fake.execs().length;
    assert.equal((await call('read', { path: 'small.txt' })).text, 'small');
    assert.ok(fake.execs().length - before <= 2, `${fake.execs().length - before} execs`);
    assert.equal(failure(await env.watch([{ path: '.' }], () => {}, ctx)), 'not_supported');
  });
});

// ---- grep, find and ls ----

inRuntimes('ls and find keep names intact, skip node_modules and tell a missing path from a file', async (site) => {
  await at(site, async ({ call, dir }) => {
    const name = `it's "a" file $x.txt`;
    for (const folder of ['new dir', 'sub', 'node_modules']) mkdirSync(join(dir, folder));
    for (const file of [name, `new dir/${name}`, 'node_modules/skipped.txt', '.hidden']) writeFileSync(join(dir, file), 'x');
    assert.deepEqual((await call('ls', {})).text.split('\n'), ['.hidden', name, 'new dir/', 'node_modules/', 'sub/']);
    assert.match((await call('ls', { limit: 1 })).text, /^\.hidden\n\n\[1 entries limit reached\. Use limit=2 for more\]$/);
    assert.equal((await call('ls', { path: 'sub' })).text, '(empty directory)');
    for (const [path, message] of [[name, /Not a directory/], ['nope', /Path not found/]] as const) {
      const refused = await call('ls', { path });
      assert.equal(refused.isError, true);
      assert.match(refused.text, message);
    }
    const mapped = join(dir.replace(`${site.base}/rt/`, `${site.base}/host/`), 'new dir');
    assert.equal((await call('ls', { path: mapped })).text, name);

    assert.deepEqual((await call('find', { pattern: '*.txt' })).text.split('\n').sort(), [name, `new dir/${name}`]);
    assert.equal((await call('find', { pattern: 'new dir/*.txt' })).text, `new dir/${name}`);
    assert.equal((await call('find', { pattern: '*.nothing' })).text, 'No files found matching pattern');
    assert.match((await call('find', { pattern: '*.txt', limit: 1 })).text, /1 results limit reached/);
    assert.equal((await call('find', { pattern: '*', path: 'nope' })).isError, true);

    writeFileSync(join(site.base, 'home', 'n.txt'), 'needle at home');
    assert.ok((await call('ls', { path: '~' })).text.split('\n').includes('n.txt'));
    assert.equal((await call('grep', { pattern: 'needle', path: '~', glob: 'n.txt' })).text, 'n.txt:1: needle at home');
    assert.equal((await call('find', { pattern: 'n.txt', path: '~/' })).text, 'n.txt');
  });
});

inRuntimes('grep finds lines with context, names files unambiguously and treats no match as a result', async (site) => {
  await at(site, async ({ call, dir }) => {
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'a b.txt'), 'alpha\nneedle one\nomega\n');
    writeFileSync(join(dir, 'sub', 'c.log'), 'NEEDLE two\n');
    writeFileSync(join(dir, 'part:12:name.md'), 'x\nneedle\ny\n');
    writeFileSync(join(dir, 'a-3-b.md'), `a\nneedle ${'z'.repeat(600)}\nb\n`);
    writeFileSync(join(dir, 'blob.bin'), Buffer.from('needle\0\u0001\n'));
    const grep = async (args: Parameters<typeof call>[1]) => (await call('grep', args)).text;
    assert.equal(await grep({ pattern: 'needle', ignoreCase: true, glob: '*.txt' }), 'a b.txt:2: needle one');
    assert.deepEqual((await grep({ pattern: 'needle [ot]', ignoreCase: true })).split('\n').sort(), ['a b.txt:2: needle one', 'sub/c.log:1: NEEDLE two']);
    assert.equal(await grep({ pattern: 'needle', path: 'a b.txt', context: 1 }), 'a b.txt-1- alpha\na b.txt:2: needle one\na b.txt-3- omega');
    assert.equal(await grep({ pattern: 'needle', path: 'part:12:name.md', context: 1 }), 'part:12:name.md-1- x\npart:12:name.md:2: needle\npart:12:name.md-3- y');
    assert.match(await grep({ pattern: 'needle', glob: 'a-*' }), /^a-3-b\.md:2: needle z+[\s\S]*\[Some lines truncated to 500 chars\. Use read tool to see full lines\]$/);
    assert.equal(await grep({ pattern: 'n.edle', literal: true }), 'No matches found');
    assert.match(await grep({ pattern: 'needle', limit: 1 }), /\[1 matches limit reached\. Use limit=2 for more, or refine pattern/);
    for (const args of [{ pattern: 'x', path: 'nowhere' }, { pattern: '(', path: '.' }]) assert.equal((await call('grep', args)).isError, true);
  });
});

test('find and grep use fd and rg when the runtime has them', async () => {
  const site = fakeSite('programs');
  const [bin, record] = [join(site.base, 'bin'), join(site.base, 'argv.txt')];
  const at = join(site.base, 'rt');
  const events = [
    { type: 'match', data: { path: { text: join(at, 'x.ts') }, lines: { text: 'const a = 1;\n' }, line_number: 3 } },
    { type: 'context', data: { path: { bytes: Buffer.from(join(at, 'sub', 'y.ts')).toString('base64') }, lines: { bytes: Buffer.from('next line\n').toString('base64') }, line_number: 4 } },
  ];
  const program = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${record}\n${body}\n`, { mode: 0o755 });
  program('rg', `/bin/cat <<'EOF'\n${events.map((event) => JSON.stringify(event)).join('\n')}\nEOF`);
  program('fd', `echo ${join(at, 'found.ts')}`);
  const { env, extensions } = await site.openRuntime('dev', join(site.base, 'host'));
  const tools = await openTools(env, extensions);
  try {
    assert.equal((await tools.call('grep', { pattern: 'a', glob: '*.ts', ignoreCase: true, context: 1 })).text, 'x.ts:3: const a = 1;\nsub/y.ts-4- next line');
    assert.equal((await tools.call('find', { pattern: '*.ts' })).text, 'found.ts');
    const argv = readFileSync(record, 'utf8');
    assert.match(argv, /--no-config --json --hidden --color=never --ignore-case --glob \*\.ts --context 1 -- a /);
    assert.match(argv, /--glob --color=never --hidden --no-require-git --exclude \.git --exclude node_modules --max-results \d+ -- \*\.ts /);
  } finally { await tools.close(); }
});

test('an abort ends the exec of a grep', async () => {
  const site = fakeSite('grep-abort');
  const alive = witness(site.base);
  writeFileSync(join(site.base, 'bin', 'rg'), `#!/bin/sh\nexec 3> ${alive.path}\nsleep 30 &\n: > ${site.base}/ready\nwait\n`, { mode: 0o755 });
  const { env, extensions } = await site.openRuntime('dev', join(site.base, 'host'));
  const tools = await openTools(env, extensions);
  try {
    await tools.abortWhen('grep', { pattern: 'x' }, () => until('rg', () => existsSync(join(site.base, 'ready'))));
    await alive.gone();
  } finally {
    alive.release();
    await tools.close();
  }
});

// ---- the host env and the plan of a run ----

async function hostRun(plan: { argv: string[]; cwd: string; env: NodeJS.ProcessEnv }): Promise<string> {
  const [program = '', ...args] = plan.argv;
  const child = spawn(program, args, { cwd: plan.cwd, env: plan.env, stdio: ['ignore', 'pipe', 'inherit'] });
  return (await child.stdout.toArray()).join('');
}

const variables = (output: string) => new Map(output.split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));

test("the host env gives the pane's environment, the session's values at each command and agentDir/bin on PATH", async () => {
  const agentDir = join(scratch, 'agent dir');
  let session: Record<string, string | undefined> = { PI_MODEL: 'first', DROPPED: undefined };
  const env = createHostEnv({ cwd: scratch, agentDir, env: { PATH: '/usr/bin:/bin', KO_PANE: 'pane_7', DROPPED: 'x', PI_MODEL: 'old' }, shell: { shell: '/bin/bash', args: ['-c'] }, session: () => session });
  const own = new Set(['PWD', 'SHLVL', '_', 'OLDPWD', '__CF_USER_TEXT_ENCODING']);
  const seen = async (read: Promise<string>) => Object.fromEntries([...variables(await read)].filter(([name]) => !own.has(name)));
  const viaExec = async (options?: ShellExecOptions) => (await run(env, 'env', options)).stdout;
  const viaPlan = async () => {
    const plan = await shellRun(env, 'env');
    assert.equal(plan.runtime, undefined);
    return hostRun(plan);
  };
  const PATH = `${join(agentDir, 'bin')}${delimiter}/usr/bin:/bin`;
  assert.deepEqual(await seen(viaExec()), { PATH, KO_PANE: 'pane_7', PI_MODEL: 'first' });
  assert.deepEqual(await seen(viaPlan()), { PATH, KO_PANE: 'pane_7', PI_MODEL: 'first' });
  session = { PI_MODEL: 'second' };
  assert.deepEqual(await seen(viaExec({ env: { GIVEN: 'x' } })), { PATH, KO_PANE: 'pane_7', DROPPED: 'x', PI_MODEL: 'second', GIVEN: 'x' });
  assert.deepEqual(await seen(viaPlan()), { PATH, KO_PANE: 'pane_7', DROPPED: 'x', PI_MODEL: 'second' });
  assert.deepEqual(await seen(viaExec({ inheritEnv: false, env: { GIVEN: 'x', PATH: '/usr/bin:/bin' } })), { GIVEN: 'x', PATH: '/usr/bin:/bin' });
  assert.equal(await hostRun(await shellRun(env, `printf '%s|' "it's" "$PWD"`)), `it's|${scratch}|`);
});

inRuntimes("shellRun's plan runs the command in the runtime at its cwd, with the pane's environment only for ko", async (site) => {
  const dir = join(site.base, 'rt', 'plan');
  mkdirSync(dir);
  const { env }: { env: RuntimeEnv } = await site.openRuntime('dev', join(site.base, 'host', 'plan'));
  const plan = await shellRun(env, `pwd; env; printf "it's" >&2; exit 3`);
  assert.deepEqual([plan.cwd, plan.env, plan.runtime], [dir, site.env, { ko: site.ko, name: 'dev' }]);
  assert.match(plan.argv.join(' '), /^\S*\/(bash|sh) -lc /);
  assert.ok(plan.runtime);
  const out = { stdout: '', stderr: '' };
  const { end } = await runtimeExec(plan.runtime.ko, plan.runtime.name, {
    argv: plan.argv, cwd: plan.cwd, env: plan.env,
    onStdout: (data) => { out.stdout += data.toString(); },
    onStderr: (data) => { out.stderr += data.toString(); },
  });
  assert.deepEqual([end, out.stderr], [{ type: 'exit', code: 3 }, "it's"]);
  assert.ok(out.stdout.startsWith(`${dir}\n`));
  assert.doesNotMatch(out.stdout, /HOST_SECRET|KO_PANE|KO_SOCKET/);
});

test('the fake ko fails a start as the real one does', { skip: !real && 'build/ko/bin/ko is missing' }, async (t: TestContext) => {
  assert.ok(real);
  const starts: [string, string[], string | undefined][] = [
    ['a missing program', ['koa-env-no-such-program'], undefined],
    ['a missing path', ['/nonexistent/program'], undefined],
    ['a file that is no program', ['/etc/hosts'], undefined],
    ['a missing cwd', ['pwd'], '/nonexistent/dir'],
    ['a file as cwd', ['pwd'], '/etc/hosts'],
    ['a start above one frame', ['true', 'a'.repeat(64 << 10)], undefined],
  ];
  for (const [name, argv, cwd] of starts) {
    await t.test(name, async () => {
      const [ours, theirs] = await Promise.all([fake, real].map(async (site) => {
        let stderr = '';
        const { end } = await runtimeExec(site.ko, 'dev', { env: site.env, argv, cwd, onStdout: () => assert.fail('no stdout'), onStderr: (data) => { stderr += data.toString(); } });
        return { end, stderr };
      }));
      assert.notDeepEqual(theirs?.end, { type: 'exit', code: 0 });
      assert.deepEqual(ours, theirs);
    });
  }
});

describe('the cases that run side by side', { concurrency: 6 }, () => { for (const { name, run } of table) test(name, { concurrency: true }, run); });
