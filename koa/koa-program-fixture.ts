import { randomUUID } from 'node:crypto';
import { buildId, share } from './koa-build-fixture.ts';

import type { JobCursor, RowCursor, RowFeedRecord, Topic } from './koa-records.ts';

export function eventsUrl(base: string, view: string | null = null, cursor: JobCursor | null = null, build = buildId()): string {
  return rpcUrl(base, 'koa-events/events', [view, cursor], build);
}
export function feedUrl(base: string, view: string | null = null, cursor: RowCursor | null = null, build = buildId()): string {
  return rpcUrl(base, 'koa-events/feed', [view, cursor], build);
}
import { newestActivityFirst } from './koa-records.ts';
import { applyRows, createRowModel, type RowModel } from './row-client.ts';
import { endRuns } from './koa-run-fixture.ts';
import { newTopicId, type TopicId } from './records.ts';
import type { components } from "../webview/ko-api.d.ts";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { cp, mkdtemp, mkdir, readFile, writeFile, appendFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { scheduler } from "node:timers/promises";
import { createServer, request } from "node:http";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { pollUntil, sse, ofType, selfPane } from "./koa-agent-fixture.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { koaDirs, programName } from "./koa-sdk.ts";
import { importSession } from "./koa-import.ts";
import { copyFile, openStore } from "./koa-store.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { startProvider, writeAgentDir, xdgEnv, type Model, type Reply } from "./koa-fake-provider.ts";

function newestTopic(topics: readonly Topic[]): TopicId | undefined {
  let newest: Topic | undefined;
  for (const row of topics) if (!row.archived && (!newest || newestActivityFirst(row.at, newest.at) <= 0)) newest = row;
  return newest?.id;
}

export function bytesUrl(base: string, name: string, ...args: unknown[]): string {
  return rpcUrl(base, 'koa-files/' + name, args);
}

export function rpcUrl(base: string, endpoint: string, args: unknown[], build = buildId()): string {
  return base + `@rpc/${endpoint}?a=${encodeURIComponent(JSON.stringify(args))}&b=${encodeURIComponent(build)}`;
}

function rpcCall(base: string, name: string, build: string, args: unknown[], signal?: AbortSignal) {
  return fetch(base + '@rpc/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-App-Build': build }, body: JSON.stringify(args), signal });
}

export const rpc = (base: string, name: string, ...args: unknown[]) => rpcCall(base, name, buildId(), args);

export async function uploadOpen(base: string, file: { name: string; type: string; size: number }) {
  const id = randomUUID();
  const post = (path: string, body?: string | Blob) => fetch(base + path, { method: 'POST', headers: { 'X-App-Build': buildId(), 'Content-Type': typeof body === 'string' || body === undefined ? 'application/json' : 'application/octet-stream' }, body });
  const reply = await post('@rpc/koa-api/attach', JSON.stringify({ call: id, args: [file], uploads: [0] }));
  return { reply, step: (operation: string, bytes?: Blob) => post(`@rpc/@upload/${id}/${operation}`, bytes) };
}

export async function upload(base: string, file: File): Promise<Response> {
  const { reply, step } = await uploadOpen(base, { name: file.name, size: file.size, type: file.type });
  let response = reply, offset = 0;
  while (response.ok) {
    const next = await response.json();
    if (next.done === true) return step('result');
    assert.equal(next.next, 0);
    const bytes = file.slice(offset, offset + 512 * 1024);
    offset += bytes.size;
    response = await step(offset === file.size ? '0?last=1' : '0', bytes);
  }
  return response;
}

export async function linkFakeKo(dir: string, fake = process.env.KO_FAKE_KO) {
  if (!fake) throw new Error("KO_FAKE_KO is not set; run make -C koa test");
  await stat(fake);
  await symlink(fake, join(dir, "ko"));
}
// The fake ko of a running koa rewrites panes.json under a lock, so a plain write here can be undone.
export async function closePane(dir: string) {
  await promisify(execFile)(process.env.KO_FAKE_KO ?? "", ["api", "-X", "DELETE", "/panes/pane_1"], { env: { KO_FAKE_PANES: join(dir, "panes.json") } });
}
// A koa that the user installed is never the koa of a test.
process.env.PATH = [...process.env.PATH?.split(delimiter).filter(dir => !existsSync(join(dir, programName))) ?? [], dirname(process.execPath)].join(delimiter);
const hostEnv = Object.fromEntries(["PATH", "LANG", "LC_ALL", "TERM", "NODE_COMPILE_CACHE"].flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
export async function stopChild(child: ChildProcess, closed: Promise<unknown>, ms = 5000) {
  for (const stream of child.stdio) stream?.destroy();
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!exited()) child.kill(signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = await Promise.race([closed.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(resolve, ms, false); })]);
    clearTimeout(timer);
    if (done) return;
  }
  throw new Error(`child ${child.pid} did not close after SIGKILL: ${child.spawnargs.join(" ")}`);
}
export type After = { after(hook: () => unknown): void };
const SERVE_TIMEOUT_MS = 15000;
export async function serveChild(t: After, dir: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd?: string; program?: Real['program']; label: 'koa' | 'replay'; ready?: (signal: AbortSignal) => Promise<string> }) {
  await writeFile(join(dir, process.platform === "darwin" ? "open" : "xdg-open"), '#!/bin/sh\nprintf "%s\\n" "$1" >> "$OPEN_LOG"\n', { mode: 0o700 });
  const { program } = options;
  const [command, ...argv] = program && typeof program === 'object' && 'launcher' in program
    ? [program.launcher, ...args] as const
    : [process.execPath, '--enable-source-maps', ...typeof program === 'string' ? [program] : program ?? [], ...args] as const;
  const child = spawn(command, argv, { env: { ...options.env, PATH: `${dir}:${options.env.PATH ?? process.env.PATH}` }, stdio: "pipe", cwd: options.cwd });
  let stdout = "";
  let stderr = "";
  const urls = () => stdout.match(/http:\/\/127\.0\.0\.1:\d+\/(?=\n)/g) ?? [];
  let ready: (url: string) => void = () => {};
  const url = new Promise<string>(resolve => { ready = resolve; });
  const pattern = new RegExp(`${options.label}: (http://127\\.0\\.0\\.1:\\d+/)`);
  child.stdout.on("data", bytes => { stdout += bytes; const address = options.label === 'koa' && urls()[0]; if (address) ready(address); });
  child.stderr.on("data", bytes => { stderr += bytes; const match = stderr.match(pattern); if (options.label === 'replay' && match?.[1]) ready(match[1]); });
  const close = once(child, "close");
  t.after(() => stopChild(child, close));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${options.label} did not serve within ${SERVE_TIMEOUT_MS / 1000} s: ${stderr}`)), SERVE_TIMEOUT_MS).unref();
  });
  const readiness = new AbortController();
  const base = await Promise.race([options.ready?.(readiness.signal) ?? url, close.then(() => { throw new Error(`${options.label} exited before serving: ${stderr}`); }), deadline]).finally(() => {
    clearTimeout(timer);
    readiness.abort();
  });
  return { child, base, close, stdout: () => stdout, stderr: () => stderr, urls };
}
async function launch(t: After, dir: string, cwd: string, env: NodeJS.ProcessEnv, args: string[], program: NonNullable<Real['program']>, page = false) {
  let hosts = 1;
  const ready = page ? async (signal: AbortSignal) => {
    let socketPath = "";
    while (!socketPath) {
      const lines = (await readFile(join(dir, "ko-log"), { encoding: "utf8", signal }).catch(() => "")).trim().split("\n");
      signal.throwIfAborted();
      let count = 0;
      for (const line of lines.filter(Boolean)) {
        const args: string[] = JSON.parse(line);
        if (args[0] === "webview" && args[1] === "serve" && ++count === hosts) socketPath = args[args.indexOf("--socket") + 1] ?? "";
      }
      if (!socketPath) await scheduler.wait(5, { signal });
    }
    const proxy = createServer((incoming, response) => {
      const forwarded = request({ socketPath, path: incoming.url, method: incoming.method, headers: incoming.headers }, result => {
        response.writeHead(result.statusCode ?? 500, result.headers); result.pipe(response);
      });
      forwarded.on("error", error => { response.writeHead(502); response.end(String(error)); });
      incoming.pipe(forwarded);
    });
    t.after(() => { proxy.closeAllConnections(); proxy.close(); });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening", { signal });
    const address = proxy.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}/`;
  } : undefined;
  const { child, base, close, stdout, stderr, urls } = await serveChild(t, dir, page ? args : ["--ko-browser", ...args], { program, env: { ...hostEnv, HOME: join(dir, "home"), OPEN_LOG: join(dir, "urls"), KO_PANE: "", ...env, PATH: env.PATH ?? `${resolve("../build/koa/bin")}:${hostEnv.PATH ?? ""}` }, cwd, label: "koa", ready });
  const connect = async (base: string, build?: string) => {
    const controller = new AbortController();
    t.after(() => controller.abort());
    const activeBuild = async (signal = AbortSignal.timeout(2000)) => {
      if (build !== undefined || !Array.isArray(program)) return build ?? buildId();
      const text = await fetch(base, { signal }).then(response => response.text()).catch(cause => {
        throw new Error(`koa fixture: could not read the page at ${base}\n${stderr()}`, { cause });
      });
      return (await import('../webview/app/app-fixture.ts')).buildId(text);
    };
    const response = await fetch(feedUrl(base, null, null, await activeBuild(AbortSignal.timeout(SERVE_TIMEOUT_MS))), { signal: controller.signal });
    assert.ok(response.body);
    const { state: stream, until, readRows, untilRows } = rowFeed(Readable.from(response.body));
    const mintedTopic = newTopicId();

    const withTopic = (path: string, body: object, records: readonly RowFeedRecord[]): object => {
      if (Array.isArray(body) || 'topic' in body || !['prompt', 'queueClear', 'queueRemove'].includes(path)) return body;
      const latest = records.filter(record => record.type === 'state').at(-1);
      if (!latest || !('topics' in latest) || 'view' in body && body.view !== latest.view.id) return body;
      return { topic: newestTopic(latest.topics) ?? mintedTopic, ...body };
    };
    const post = (path: string, body: object = {}) => fetch(base + path, { method: "POST", headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    const callUnacknowledged = async (name: string, body: object = {}, signal?: AbortSignal) => rpcCall(base, 'koa-api/' + name, await activeBuild(signal), [{
      sessionId: stream.records.findLast(record => record.type === 'state')?.sessionId, ...withTopic(name, body, stream.records),
    }], signal);
    const call = async (name: string, body: object = {}, signal?: AbortSignal) => {
      const reply = await callUnacknowledged(name, body, signal);
      if (reply.ok && (name === 'quit' || name === 'prompt' || name === 'dialog')) {
        const { token } = await reply.clone().json();
        if (token) assert.equal((await callUnacknowledged('leave', { token })).status, 200);
      }
      return reply;
    };
    const subscribe = async (view: string, url: string) => {
      const viewer = new AbortController();
      t.after(() => viewer.abort());
      const named = await fetch(url, { signal: viewer.signal });
      const opened = rowFeed(Readable.from(named.ok && named.body ? named.body : []));
      const own = () => opened.state.records.filter(record => record.type === 'state').at(-1)?.sessionId;
      return {
        status: named.status, error: named.ok ? undefined : await named.json(), until: opened.until, readRows: opened.readRows, untilRows: opened.untilRows, records: () => opened.state.records, ended: () => opened.state.ended, close: () => viewer.abort(),
        call: (name: string, body: object = {}) => rpc(base, 'koa-api/' + name, { sessionId: own(), view, ...withTopic(name, body, opened.state.records) }),
      };
    };
    return { post, call, callUnacknowledged,
      subscribe: (view: string, cursor?: RowCursor | null) => subscribe(view, feedUrl(base, view, cursor)),
      subscribeJob: (view: string, cursor?: JobCursor | null) => subscribe(view, eventsUrl(base, view, cursor)), until, readRows, untilRows, records: () => stream.records, count: () => stream.records.length, disconnect: () => controller.abort(), ended: () => stream.ended, base };
  };
  const next = async (build?: string) => {
    hosts++;
    if (ready) return connect(await ready(AbortSignal.timeout(SERVE_TIMEOUT_MS)), build);
    await pollUntil(() => urls().length >= hosts, 20000, `host ${hosts}`).catch(error => { throw Error(`${error.message}; stderr=${stderr()}`); });
    const address = urls()[hosts - 1]; assert.ok(address);
    return connect(address, build);
  };
  return { ...await connect(base), next, signal: (signal: 'SIGTERM' | 'SIGHUP' | 'SIGINT' | 'SIGKILL') => child.kill(signal), pid: child.pid, writeStdin: (text: string) => child.stdin.write(text), endStdin: () => child.stdin.end(), close, stdout, stderr, urls };
}
export function rowFeed(input: NodeJS.ReadableStream) {
  const stream = sse(input), model = createRowModel();
  let next = 0;
  const readRows = () => {
    while (next < stream.state.records.length) {
      const record = stream.state.records[next++];
      switch (record.type) {
        case 'reset': case 'resume': case 'rows': case 'text': case 'threads': case 'work': applyRows(model, record); break;
      }
    }
    return model;
  };
  const untilRows = async <T>(select: (model: RowModel) => T | undefined): Promise<T> => {
    let result = select(readRows());
    if (result !== undefined) return result;
    await stream.until(() => (result = select(readRows())) !== undefined, next);
    if (result === undefined) throw Error('The row feed returned no result');
    return result;
  };
  return { ...stream, readRows, untilRows };
}

export async function fresh(app: { base: string }, t: After) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  return rowFeed(Readable.from((await fetch(feedUrl(app.base), { signal: controller.signal })).body ?? []));
}

const isApiCall = (value: unknown): value is { method: string; path: string; body: string } => typeof value === "object" && value !== null && "method" in value && typeof value.method === "string" && "path" in value && typeof value.path === "string" && "body" in value && typeof value.body === "string";
export async function apiCalls(path: string) {
  return (await readFile(path, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).flatMap(line => {
    const call: unknown = JSON.parse(line);
    return isApiCall(call) ? [call] : [];
  });
}
export const postTool = (topic: string, message: string) => ({ name: 'post_message', args: { topic, message } });
export const posted = (topic: string, message: string, gate?: string): Reply[] => [{ tools: [postTool(topic, message)], gate }, { text: '' }];

// The packages are beside the share tree, so a copy needs them too.
export async function copiedBuild(t: After, name = programName): Promise<string> {
  const dir = await mkdtemp('/tmp/koa-build-'), copy = join(dir, 'share', name);
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(share, copy, { recursive: true });
  await cp(resolve(share, '../../bin'), join(dir, 'bin'), { recursive: true });
  await symlink(resolve(share, '../../node_modules'), join(dir, 'node_modules'));
  return copy;
}

export type Real = { surfacePath?: () => string; page?: boolean; panes?: object[]; replies: Reply[]; models?: Model[]; args?: string[]; env?: NodeJS.ProcessEnv; extensions?: Record<string, string>; settings?: object; program?: string | string[] | { launcher: string }; ko?: string; setup?: (paths: { dir: string; cwd: string; sessions: string; config: string }) => Promise<string[] | void>; start?: boolean };
// The text of a native extension with these parts. `before` has its imports and what all agents share.
export const nativeSource = (parts: string, before = '', options = '{}') => `import { defineTool, extension, hook, obj, GenerationTask } from 'koa:extension';\n${before}\nexport default extension(koa => (${parts}), ${options});\n`;

export async function realFixture(t: After, options: Real) {
  const hooks: (() => unknown)[] = [];
  t.after(async () => {
    let first: unknown;
    for (const hook of hooks.reverse()) try { await hook(); } catch (error) { first ??= error; }
    if (first) throw first;
  });
  const scope: After = { after: hook => { hooks.push(hook); } };
  const dir = await mkdtemp(join(tmpdir(), "koa-real-"));
  scope.after(async () => {
    // A fake ko can create its log during removal, but it cannot create the directory again.
    try { await endRuns(dir); } finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
  });
  const provider = await startProvider(options.replies, 10000, options.models?.map(model => model.id));
  scope.after(() => provider.close());
  const dirs = koaDirs({}, dir), sessions = join(dir, "sessions");
  let cwd = join(dir, "project");
  await Promise.all([mkdir(join(dir, "home")), mkdir(cwd), mkdir(sessions)]);
  cwd = realpathSync(cwd);
  await writeAgentDir(dirs.config, provider.baseUrl, { sessionDir: sessions, images: { autoResize: false }, koa: { topics: { model: 'off' } }, ...(options.extensions ? { defaultProjectTrust: 'always' } : {}), ...options.settings }, options.models);
  if (options.extensions) {
    const extensions = join(cwd, '.koa/extensions');
    await mkdir(extensions, { recursive: true });
    await Promise.all(Object.entries(options.extensions).map(([name, source]) => writeFile(join(extensions, name), source)));
  }
  const extra = (await options.setup?.({ dir, cwd, sessions, config: dirs.config })) ?? [];
  if (options.panes || options.page) {
    await linkFakeKo(dir, options.ko);
    await writeFile(join(dir, "panes.json"), JSON.stringify(options.panes ?? [{ ...selfPane(), surface: { type: "page", serving: true, page: { path: "/" } } }]));
    await writeFile(join(dir, "feed.jsonl"), "");
    await writeFile(join(dir, "acks.jsonl"), "");
    await writeFile(join(dir, "status-revisions.jsonl"), "");
  }
  if (options.page) await writeFile(join(dir, "serve.jsonl"), JSON.stringify({ type: "surface", surface: { type: "page", serving: true, page: { path: options.surfacePath?.() ?? "/" } } }) + "\n" + JSON.stringify({ type: "supported", supported: true }) + "\n");
  const ko = options.panes || options.page ? { KO_FAKE_LOG: join(dir, "ko-log"), KO_FAKE_SERVE: join(dir, "serve.jsonl"), KO_PANE: "pane_1", KO_SOCKET: "/tmp/koa-agent-test/socket", KO_PANE_TOKEN: "", KO_FAKE_PANES: join(dir, "panes.json"), KO_FAKE_API_LOG: join(dir, "api-log"), KO_FAKE_FEED: join(dir, "feed.jsonl"), KO_FAKE_ACKS: join(dir, "acks.jsonl"), KO_FAKE_STATUS_REVISIONS: join(dir, "status-revisions.jsonl") } : {};
  const again = (args: string[], env: NodeJS.ProcessEnv = {}) => launch(scope, dir, cwd, { ...xdgEnv(dir), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", ...ko, ...options.env, ...env }, args, options.program ?? join(share, "server.js"), options.page);
  const app = await again([...extra, ...options.args ?? []]);
  if (options.start !== false) await app.until(ofType("state", record => record.life?.type === "ready"));
  let seq = 0;
  const feed = (message: { id: string; kind: string; text?: string; record?: string; topic?: string; images?: { name?: string; data: string }[]; data?: unknown; from?: object; relation?: string }) => {
    const from = message.from ?? { type: "user", person: { login: "ana", owner: true } };
    return appendFile(join(dir, "feed.jsonl"), JSON.stringify({ seq: ++seq, text: "", ...("pane" in from ? { relation: message.relation ?? "sibling" } : {}), ...message, from }) + "\n");
  };
  const acks = async () => (await readFile(join(dir, "acks.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line): { type: string; id: string } => JSON.parse(line));
  const statusRevisions = async () => (await readFile(join(dir, "status-revisions.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line): { pane: string; status: components["schemas"]["ProgramStatus"]; labels?: Record<string, Record<string, string | null>> } => JSON.parse(line));
  return { ...app, again, provider, dir, cwd, sessions, dirs, feed, acks, statusRevisions, apiCalls: () => apiCalls(join(dir, "api-log")) };
}

// koa has the lock of the file, so this reads a copy.
export async function savedEntries(file: string) {
  const dir = await mkdtemp(join(tmpdir(), 'koa-read-')), copy = join(dir, 'session.sqlite');
  try {
    await copyFile(file, copy);
    const store = await openStore(copy);
    assert.ok(!('type' in store));
    try { return await store.since(0); } finally { await store.storage.close(BACKGROUND_CONTEXT); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function savedSession(cwd: string, sessions: string, write: (manager: SessionManager) => void): Promise<string> {
  const source = await mkdtemp(join(tmpdir(), 'koa-saved-'));
  try {
    const manager = SessionManager.create(cwd, source), id = randomUUID(), target = join(sessions, `${id}.sqlite`);
    write(manager);
    const file = manager.getSessionFile();
    assert.ok(file);
    await importSession({ source: file, target, id });
    return target;
  } finally { await rm(source, { recursive: true, force: true }); }
}

export const writeSession = (cwd: string, sessions: string, turns: number, name: string, more?: (manager: SessionManager) => void) => savedSession(cwd, sessions, manager => {
  for (let i = 0; i < turns; i++) {
    manager.appendMessage({ role: "user", content: `${name} ${i}`, timestamp: 2 * i + 1 });
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: `${name} answer ${i}` }], api: "openai-completions", provider: "fake", model: "fake-model", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 * i + 2 });
  }
  manager.appendSessionInfo(name);
  more?.(manager);
});
