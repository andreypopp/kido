import { json } from 'node:stream/consumers';
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { webview } from "../../webview/index.ts";
import { dispatcher, encoded } from "../../webview/app/server.ts";
import { RpcError } from "../../webview/app/types.ts";
import { queueFeed, send, type Subscriber } from "../koa-feed.ts";
import { builtPage } from "../koa-build-fixture.ts";
import { attachments } from "../koa-attach.ts";
import type { Upload } from '../../webview/app/types.ts';
const respond = (response: ServerResponse, status: number, body: string, type = 'application/json') => {
  response.writeHead(status, { 'Content-Type': type }).end(body);
};
import { fileBlob } from '../koa-file.ts';
import { stepFileAt } from '../koa-editor.ts';
import { pathArg, type Attachment, type JobCursor, type PageRecord, type RowCursor, type RowFeedRecord, type RowsRequest, type RunsRequest, type Session } from "../koa-records.ts";
import { findOnPath } from "../../webview/app/path.ts";
import { errorText, isRecord } from "../text.ts";
import { calls } from "../koa-calls.ts";
import type { Batch, Input, Scenarios } from "./scenario.ts";
import { createDraftHost } from './draft-host.ts';
import { createTopicHost } from './topic-host.ts';
import { fixtureTopic, singleTopicScenario } from "./single-topic.ts";
import { createRowHarness, type FixtureRecord } from './row-harness.ts';

const argv = process.argv.slice(2);
const presentation = argv[0] !== "--ko-browser" ? "pane" : argv[1] === "--headless" ? "headless" : "browser";
const args = argv.slice(presentation === "pane" ? 0 : presentation === "headless" ? 2 : 1);
const [module, method, dir, extra] = args;
if (!module || !method || !dir || extra !== undefined) throw Error('usage: replay.ts [--ko-browser [--headless]] <module> <test-method> <asset-dir>');
const loaded: { scenarios: Scenarios } = await import(new URL(`./scenarios/${module}.ts`, import.meta.url).href);
const build = loaded.scenarios[method];
if (!build) throw Error(`${module} has no scenario ${method}`);
const scenario = build(dir);
const { open, steps, files } = module === 'topics' ? scenario : singleTopicScenario(scenario);

const processId = randomUUID();
const { build: pageBuild, document: html } = builtPage();
const selection: [string, { type: 'topic'; topic: typeof fixtureTopic }][] = [];
if (module !== 'topics') {
  const records = [...scenario.open, ...scenario.steps.flatMap(step => step.on === 'next' || step.on === 'events' ? step.records : [...(Array.isArray(step.before) ? step.before : []), ...(Array.isArray(step.after) ? step.after : [])])];
  const sessions = new Set<string>();
  for (const record of records) {
    if (record.type !== 'state' || record.view.type !== 'root' || !('topics' in record) || record.topics.some(topic => topic.id !== fixtureTopic) || !record.sessionId || sessions.has(record.sessionId)) continue;
    sessions.add(record.sessionId); selection.push([record.sessionId, { type: 'topic', topic: fixtureTopic }]);
  }
}
const page = html.replace('<head>', `<head><script>history.replaceState({scroll:{positions:[]},...history.state,topics:history.state?.topics??${JSON.stringify(selection)}},'')</script>`);
const store = mkdtempSync(join(tmpdir(), `koa-replay-${process.pid}-`));
const attached = attachments(() => store);

let index = 0, mismatches = 0, last: string | undefined;
const waiting = new Set<() => void>();
const advanced = () => { for (const wake of waiting) wake(); waiting.clear(); };
let tail: Promise<unknown> = Promise.resolve();
const serial = <T>(run: () => Promise<T>): Promise<T> => { const result = tail.then(run); tail = result.catch(() => {}); return result; };
const changed = (ms: number) => new Promise<void>(resolve => { const timer = setTimeout(resolve, ms); waiting.add(() => { clearTimeout(timer); resolve(); }); });
const held = new Map<string, () => void>();
const subscribers = new Map<Subscriber, { view: string | null; stream: 'events' | 'feed' }>();
const views = new Map<string | null, { harness: ReturnType<typeof createRowHarness> }>();
const eventRecord = (record: FixtureRecord): record is PageRecord | Extract<RowFeedRecord, { type: 'flush' }> => record.type !== 'reset' && record.type !== 'item' && record.type !== 'patch';
const topicHost = createTopicHost(), draftHost = createDraftHost(ids => attached.take(ids));

const project = (target: string | null, record: FixtureRecord) => {
  let view = views.get(target);
  if (!view) { view = { harness: createRowHarness() }; views.set(target, view); }
  if (target === null) topicHost.accept(record);
  return view.harness.apply(record);
};
const push = (records: FixtureRecord[], target: string | null = null) => {
  for (const record of records) {
    const projected = project(target, record).map(value => JSON.stringify(value));
    for (const [subscriber, { view, stream }] of subscribers) if (view === target) {
      if (eventRecord(record) && (record.type !== 'flush' || stream === 'feed')) send(subscriber, JSON.stringify(record), 'live');
      if (stream === 'feed') for (const json of projected) send(subscriber, json, 'live');
    }
  }
};
const pathAt = (view: string | null, seq: number, block: number) => {
  const item = views.get(view)?.harness.store.items.get(seq);
  if (item?.kind === "assistant") return pathArg(item.blocks[block]);
  if (item?.kind === "command" && item.result.type === "export" && block === 0) return item.result.path;
};
const resolve = (batch: Batch | undefined, input: Input) => typeof batch === "function" ? batch(input) : batch ?? [];
const mismatch = (response: ServerResponse, text: string) => { mismatches++; last = text; respond(response, 409, JSON.stringify({ error: text })); };

push(open);

async function* subscribe(stream: 'events' | 'feed', view: string | null, cursor: JobCursor | RowCursor | null, signal: AbortSignal) {
  yield { type: 'hello', process: processId, schema: 'replay' } satisfies PageRecord;
  const queue = queueFeed(signal);
  try {
    await serial(async () => {
      if (signal.aborted) return;
      const step = steps[index];
      if (view !== null && step?.on === 'events' && step.view === view) {
        subscribers.set(queue.subscriber, { view, stream });
        index++; push(step.records, view); advanced();
        return;
      }
      const harness = views.get(view)?.harness;
      if (view !== null && !harness) {
        mismatches++; last = `expected ${step ? describe(step) : 'no subscription'}, got events(${view})`;
        throw new Error(last);
      }
      subscribers.set(queue.subscriber, { view, stream });
      const state = view === null ? topicHost.root ?? harness?.state : harness?.state;
      if (state) send(queue.subscriber, JSON.stringify(state), 'reset');
      if (harness?.unread) send(queue.subscriber, JSON.stringify(harness.unread), 'reset');
      if (stream === 'feed') {
        const reset = harness?.reset();
        if (reset) {
          const record = cursor && 'version' in cursor && cursor.epoch === reset.epoch && cursor.version === reset.version
            ? { type: 'resume', epoch: reset.epoch, version: reset.version } satisfies RowFeedRecord : reset;
          send(queue.subscriber, JSON.stringify(record), 'reset');
        }
      }
    });
    for await (const record of queue) yield encoded<PageRecord | RowFeedRecord>(record);
  } finally { subscribers.delete(queue.subscriber); queue.close(); }
}


const control = async (request: IncomingMessage, response: ServerResponse, path: string) => {
  if (path === "/replay/status" && request.method === "GET") { respond(response, 200, JSON.stringify({ step: index, total: steps.length, mismatches, ...(last === undefined ? {} : { last }), pending: [...held.keys()] })); return; }
  const post = request.method === 'POST' && request.headers['content-type'] === 'application/json';
  if (path === '/replay/project' && post && presentation === 'headless') {
    const { view, record } = await json(request) as { view: string | null; record: FixtureRecord };
    await serial(async () => {
      const projected = project(view, record);
      respond(response, 200, JSON.stringify(eventRecord(record) ? [record, ...projected] : projected));
    });
    return;
  }
  if (path === "/replay/next" && post) {
    const until = Date.now() + 5000;
    for (;;) {
      const outcome = await serial(async () => {
        const step = steps[index];
        if (step?.on === "next") { index++; push(step.records, step.view ?? null); advanced(); return "done" as const; }
        if (step && Date.now() < until) return { wait: changed(until - Date.now()) };
        mismatch(response, `${step ? "expected " + describe(step) : "no step left"}, got /replay/next`);
        return "failed" as const;
      });
      if (outcome === "failed") return;
      if (outcome === "done") { respond(response, 200, "{}"); return; }
      await outcome.wait;
    }
  }
  if (path === "/replay/release" && post) {
    const value: unknown = await json(request);
    const name = isRecord(value) && typeof value.name === "string" ? value.name : undefined;
    const release = name === undefined ? undefined : held.get(name);
    if (!release) { mismatch(response, `no held reply named ${String(name)}`); return; }
    release(); respond(response, 200, "{}"); return;
  }
  respond(response, 404, "{}");
};

const describe = (step: (typeof steps)[number]) => step.on === "next" ? "/replay/next" : step.on === 'events' ? `events(${step.view})` : step.on.fn;

const handle = async (request: IncomingMessage, response: ServerResponse) => {
  const url = new URL(request.url ?? "/", "http://replay");

  if (rpc(request, response)) return;
  if (url.pathname.startsWith("/replay/")) { await control(request, response, url.pathname); return; }
  if (request.method === "GET" && url.pathname === "/") { respond(response, 200, page, "text/html; charset=utf-8"); return; }
  respond(response, 404, "{}");
};

async function call(fn: string, sent: unknown, signal: AbortSignal, request?: RowsRequest) {
  const refuse = (text: string) => { mismatches++; last = text; return new Error(text); };
  const result = await serial(async () => {
    const { draft, ...rest } = fn === 'prompt' && isRecord(sent) ? sent : { draft: undefined }, value = draft === undefined ? sent : rest;
    const topic = topicHost.request('/' + fn, value);
    if (topic) {
      if (topic.status === 409) throw new RpcError('pi session changed', { kind: 'stale' });
      if (topic.status !== 200) throw new Error('Invalid seen times');
      push(topic.records);
      return { result: Promise.resolve({}) };
    }
    const target = isRecord(value) && typeof value.view === 'string' && value.view !== '' && value.view !== topicHost.root?.view.id ? value.view : null;
    const view = views.get(target), step = steps[index];
    const state = target === null ? topicHost.root ?? view?.harness.state : view?.harness.state;
    if (fn === 'drafts' || fn === 'draftsSave') {
      const answer = draftHost.request(fn, value, state);
      if (answer.type === 'invalid') throw refuse(`invalid ${fn} ${JSON.stringify(value)}`);
      if (answer.type === 'stale') throw new RpcError('the session changed', { kind: 'stale' });
      return { result: Promise.resolve(answer.json) };
    }
    const sentDraft = draftHost.named(draft, state);
    if (draft !== undefined && !sentDraft) throw refuse(`invalid draft of a prompt ${JSON.stringify(draft)}`);
    if (view && request?.type === 'top') return { result: Promise.resolve(view.harness.rows(request)) };
    if (view && (!step || step.on === 'next' || step.on === 'events' || step.on.fn !== fn)) {
      if (fn === 'runs') return { result: Promise.resolve(view.harness.runs(value as RunsRequest)) };
      if (request?.type === 'page') {
        const window = view.harness.completeWindow();
        if (window && window.from < request.before) return { result: Promise.resolve(view.harness.rows(request, window)) };
      }
    }
    if (!step || step.on === 'next' || step.on === 'events' || step.on.fn !== fn || step.on.body && !step.on.body(value)) {
      throw refuse(`expected ${step ? describe(step) : "no request"}, got ${fn} ${JSON.stringify(value)}`);
    }
    const queue = view?.harness.state?.queue, queued = queue ? [...queue.steering, ...queue.followUp] : [];
    const ids = isRecord(value) && Array.isArray(value.attachments) ? value.attachments.filter(id => typeof id === "string") : [];
    let uploads: Attachment[] = [];
    if (fn === "prompt") uploads = (await attached.prepare(ids)).files;
    else if (fn === "queueClear") uploads = queued.flatMap(row => row.attachments);
    else if (fn === "queueRemove" && isRecord(value)) uploads = queued.find(row => row.id === value.id)?.attachments ?? [];
    const input: Input = { body: value, attachments: uploads };
    push(resolve(step.before, input), target);
    const response = Promise.withResolvers<unknown>();
    const name = step.reply.hold;
    const send = () => {
      if (name !== undefined) held.delete(name);
      const reply = step.reply;
      if ('error' in reply) {
        const { message, data } = typeof reply.error === "function" ? reply.error(input) : reply.error;
        response.reject(new RpcError(message, data));
      } else {
        const json = typeof reply.json === "function" ? reply.json(input) : reply.json;
        const disposition = 'disposition' in json ? json.disposition : undefined;
        if (fn === "prompt" && (disposition === "started" || disposition === "queued")) {
          attached.consume(ids, disposition === "queued" ? "queued" : "used");
          if (sentDraft && isRecord(value) && typeof value.sessionId === 'string') draftHost.clear(value.sessionId, sentDraft);
        } else if (fn === "queueClear" || fn === "queueRemove") attached.restore(uploads);
        if (request?.type === 'page' && view && 'window' in json) {
          const answer = view.harness.rows(request, json.window);
          view.harness.history(json.window, request.scope);
          response.resolve(answer);
        } else response.resolve(json);
      }
      push(resolve(step.after, input), target);
    };
    if (name === undefined) send();
    else {
      held.set(name, send);
      signal.addEventListener('abort', () => response.reject(signal.reason), { once: true });
    }
    index++;
    advanced();
    return { result: response.promise };
  });
  return result.result;
}

const replayCalls = Object.fromEntries(Object.entries(calls).map(([fn]) => [fn, { values: 1, run: (value: unknown, signal: AbortSignal) => call(fn, value, signal) }]));
replayCalls.rows = { values: 1, run: (value: unknown, signal: AbortSignal) => {
  return call('rows', value, signal, value as Session & RowsRequest);
} };
const fileCalls = {
  attach: { values: 1, run: (upload: Upload, signal: AbortSignal) => attached.add(upload, signal) },
  detach: { values: 1, async run({ id }: { id: string }) { attached.remove(id); return {}; } },
};
const rpc = dispatcher({ 'koa-files': {
  calls: {},
  streams: {},
  bytes: {
    attachment: { values: 1, run: ({ id }: { id: string }) => attached.file(id) },
    image: { values: 3, run(_: unknown, id: string, key: { epoch: string; revision: number }) {
      const file = files[`${key.epoch}:${id}:${key.revision}`];
      if (!file) throw Error('Image is not available');
      return fileBlob(file, basename(file));
    } },
    stepFile: { values: 3, run: ({ view }: { view?: string }, seq: number, index: number) => stepFileAt(pathAt(view ?? null, seq, index), dir, dir) },
  },
}, 'koa-api': { calls: { ...replayCalls, ...fileCalls }, streams: {}, bytes: {} }, 'koa-events': { calls: {}, streams: {
  events: { values: 2, run: (view: string | null, cursor: JobCursor | null, signal: AbortSignal) => subscribe('events', view, cursor, signal) },
  feed: { values: 2, run: (view: string | null, cursor: RowCursor | null, signal: AbortSignal) => subscribe('feed', view, cursor, signal) },
}, bytes: {} } }, pageBuild);

const server = createServer((request, response) => { handle(request, response).catch(error => { process.stderr.write(`replay: ${errorText(error)}\n`); if (!response.headersSent) respond(response, 500, JSON.stringify({ error: errorText(error) })); }); });
const view = await webview(server, { target: presentation === "pane" ? "pane" : "browser", ...(presentation === "pane" ? { ko: findOnPath("ko") ?? undefined } : {}) });
if (!view) throw Error("replay requires a Kido pane or --ko-browser");
const quit = () => {
  attached.close();
  void view.close(true).catch(() => {}).finally(() => { rmSync(store, { recursive: true, force: true }); process.exit(0); });
};
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, quit);
const show = (supported: boolean) => { if (supported) void view.show(); };
if (presentation === "headless") {
  if (!view.url) throw Error("headless replay has no URL");
  process.stdout.write(JSON.stringify({ url: view.url }) + "\n");
} else {
  view.on("supported", show); show(view.supported);
  if (view.url) process.stderr.write(`replay: ${view.url}\n`);
}
