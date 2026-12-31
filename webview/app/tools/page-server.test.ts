import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, request, type ClientRequest } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ServicePort } from "./client.ts";
import { pageToolsRoute } from "./page-server.ts";
import { pageToolsMarker, pageToolsPath } from "./page-entry.ts";

const rawTx = "a".repeat(32);
const pane = "pane_1";
const sql = { sql: "SELECT 1", params: [] };
const build = "fixture-build";

async function fixture(t: TestContext, port: ServicePort) {
  const root = await fs.mkdtemp("/tmp/ko-page-tools-");
  const socketPath = join(root, "http");
  const route = pageToolsRoute(build, pane, async () => { connections++; return port; });
  let connections = 0;
  let requested = Promise.withResolvers<void>();
  const server = createServer((req, res) => {
    if (req.url === "/") res.end(route.document(req, pageToolsMarker));
    else {
      void route.request(req, res);
      requested.resolve();
    }
  });
  server.listen(socketPath);
  await once(server, "listening");
  t.after(async () => {
    await route.retire();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(root, { force: true, recursive: true });
  });
  const native = { host: "localhost", "ko-pane": pane, origin: `ko://${pane}`, "sec-fetch-site": "same-origin" };
  async function send(path: string, method: string, headers: Record<string, string | string[]>, body?: string) {
    const req = request({ socketPath, path, method, headers: { ...native, ...headers }, signal: AbortSignal.timeout(30_000) });
    req.end(body);
    const [res] = await once(req, "response");
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk);
    return { status: res.statusCode as number, text: Buffer.concat(chunks).toString() };
  }
  async function document(headers: Record<string, string> = {}) {
    return (await send("/", "GET", headers)).text;
  }
  const owner = async () => /"([0-9a-f]{96})"/.exec(await document())![1]!;
  type Events = { next(): Promise<{ event: string; data: any }>; record(id: number): Promise<any>; req: ClientRequest };
  function events(owner: string, stream = build): Events {
    const req = request({ socketPath, path: `${pageToolsPath}?o=${owner}&b=${stream}`, headers: native });
    req.on("error", () => {});
    req.end();
    const queue: { event: string; data: any }[] = [];
    let wake = () => {};
    let text = "";
    req.on("response", res => res.on("error", () => {}).setEncoding("utf8").on("data", chunk => {
      text += chunk;
      for (let at; (at = text.indexOf("\n\n")) >= 0; text = text.slice(at + 2)) {
        const lines = text.slice(0, at).split("\n");
        const event = lines.find(line => line.startsWith("event: "))?.slice(7) ?? "message";
        const data = lines.find(line => line.startsWith("data:"))!.slice(5).trim();
        queue.push({ event, data: data ? JSON.parse(data) : undefined });
      }
      wake();
    }));
    async function until(match: (item: { event: string; data: any }) => boolean) {
      for (;;) {
        const at = queue.findIndex(match);
        if (at >= 0) return queue.splice(at, 1)[0]!;
        await new Promise<void>(resolve => { const before = wake; wake = () => { before(); resolve(); }; });
      }
    }
    return { req, next: () => until(() => true), record: async id => (await until(item => item.data?.id === id)).data };
  }
  const streams = new Map<string, Events>();
  async function connected(owner: string) {
    let stream = streams.get(owner);
    if (!stream) {
      streams.set(owner, stream = events(owner));
      assert.equal((await stream.next()).event, "open");
    }
    return stream;
  }
  let id = 0;
  async function raw(owner: string, body: unknown, options: { headers?: Record<string, string | string[]>; path?: string; method?: string } = {}) {
    const { status, text } = await send(options.path ?? pageToolsPath, options.method ?? "POST", {
      "x-app-build": build, "content-type": "application/json", "x-app-tools-owner": owner, ...options.headers,
    }, JSON.stringify(body));
    return { status, body: JSON.parse(text) };
  }
  /** Sends one operation and waits for its record. */
  async function post(owner: string, operation: object, options: Parameters<typeof raw>[2] = {}) {
    const stream = /^[0-9a-f]{96}$/.test(owner) && owner !== "0".repeat(96) ? await connected(owner) : undefined;
    const own = ++id;
    const answer = await raw(owner, [{ id: own, ...operation }], options);
    if (answer.status !== 200 || answer.body !== null) return answer;
    const { id: _, reply, ...error } = await stream!.record(own);
    return { status: answer.status, body: reply ?? error };
  }
  /** Sends operations and does not wait. */
  async function start(owner: string, ...operations: object[]) {
    await connected(owner);
    const entries = operations.map(operation => ({ id: ++id, ...operation }));
    assert.deepEqual(await raw(owner, entries), { status: 200, body: null });
    return entries.map(entry => entry.id);
  }
  function open(owner: string) {
    const req = request({ socketPath, path: pageToolsPath, method: "POST", headers: { ...native, "x-app-build": build,
      "content-type": "application/json", "x-app-tools-owner": owner } });
    req.on("error", () => {});
    req.flushHeaders();
    return req;
  }
  return { document, owner, post, raw, start, events, connected, open, arrived: () => (requested = Promise.withResolvers<void>()).promise, connections: () => connections, retire: route.retire };
}

function port(overrides: Partial<ServicePort> = {}): ServicePort {
  const scope = new AbortController();
  const unexpected = () => Promise.reject(new Error("Unexpected operation"));
  return { signal: scope.signal, async close() { scope.abort(); }, data: unexpected, invoke: unexpected, transaction: unexpected, ...overrides };
}

function hang(signal?: AbortSignal) {
  return new Promise<never>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
}

const watched = { lane: "data", op: { type: "watch", statement: sql } };
const begin = { lane: "transaction", op: { type: "begin" } };

test("private tools route checks transport, build, document, method and publishing permissions before connection", { timeout: 5000 }, async t => {
  const f = await fixture(t, port());
  const owner = await f.owner();
  assert.equal(await f.document({ host: "localhost:1234" }), pageToolsMarker);
  for (const [headers, status] of [
    [{ host: "localhost:1234" }, 403], [{ "ko-pane": "pane_2" }, 403], [{ origin: "https://elsewhere.test" }, 403],
    [{ "sec-fetch-site": "cross-site" }, 403], [{ origin: ["null", "null"] }, 403], [{ "x-app-build": "stale" }, 409],
    [{ "content-type": "text/plain" }, 415],
  ] as const) assert.equal((await f.post(owner, watched, { headers: headers as Record<string, string | string[]> })).status, status);
  assert.equal((await f.post("0".repeat(96), watched)).status, 403);
  assert.equal((await f.post(owner, watched, { path: `${pageToolsPath}?alias=1` })).status, 404);
  assert.equal((await f.post(owner, watched, { method: "PUT" })).status, 405);
  assert.equal((await f.post(owner, { lane: "invoke", op: { type: "register", tools: [] } })).status, 400);
  assert.equal((await f.post(owner, { lane: "data", op: { type: "define", definition: {} } })).status, 400);
  assert.equal((await f.post(owner, { lane: "transaction", op: { type: "begin", invocation: rawTx } })).status, 400);
  assert.equal(f.connections(), 0);
});

test("a page may list and describe the tables", { timeout: 5000 }, async t => {
  const data = t.mock.fn<ServicePort["data"]>(async op => op.type === "tables" ? { type: "tables", tables: [] }
    : { type: "table", table: { name: "sales.Order", owner: { id: "00000000-0000-4000-8000-000000000002", name: "sales" },
      definition: { name: "Order", schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } } } });
  const f = await fixture(t, port({ data }));
  const owner = await f.owner();
  assert.equal((await f.post(owner, { lane: "data", op: { type: "tables", query: "" } })).body.type, "tables");
  assert.equal((await f.post(owner, { lane: "data", op: { type: "describe_table", name: "sales.order" } })).body.type, "table");
});

test("watch and transaction handles bind their document and original port", { timeout: 5000 }, async t => {
  const data = t.mock.fn<ServicePort["data"]>(async (op, signal) => op.type === "watch"
    ? { type: "reset", version: "1", watch: "997", columns: [], items: [] }
    : op.type === "next" ? hang(signal) : { type: "unwatched", watch: op.type === "unwatch" ? op.watch : "999" });
  const tx = t.mock.fn<ServicePort["transaction"]>(async op => op.type === "begin" ? { type: "begun", tx: rawTx } : { type: "committed" });
  const link = port({ data, transaction: tx });
  const f = await fixture(t, link);
  const a = await f.owner(), b = await f.owner();
  const watch = (await f.post(a, watched)).body.watch;
  const handle = (await f.post(a, begin)).body.tx;
  assert.notEqual(watch, "997");
  assert.notEqual(handle, rawTx);
  const dismiss = { lane: "data", op: { type: "unwatch", watch } };
  const commit = { lane: "transaction", op: { type: "commit", tx: handle } };
  assert.deepEqual((await f.post(b, dismiss)).body, { error: "refused" });
  assert.deepEqual((await f.post(b, commit)).body, { error: "refused" });
  assert.deepEqual((await f.post(a, dismiss)).body, { type: "unwatched", watch });
  assert.deepEqual((await f.post(a, commit)).body, { type: "committed" });
  assert.deepEqual(data.mock.calls.map(call => call.arguments[0]).filter(op => op.type !== "next"), [watched.op, { type: "unwatch", watch: "997" }]);
  assert.deepEqual(tx.mock.calls.map(call => call.arguments[0]), [begin.op, { type: "commit", tx: rawTx }]);
  assert.equal(f.connections(), 2);
  const later = (await f.post(a, begin)).body.tx;
  await link.close();
  assert.deepEqual((await f.post(a, { lane: "transaction", op: { type: "commit", tx: later } })).body, { error: "expired" });
  assert.equal(f.connections(), 3);
});

test("a cancel does not change a known write outcome", { timeout: 5000 }, async t => {
  const started = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>();
  const data = t.mock.fn<ServicePort["data"]>(async (_op, signal) => {
    signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
    started.resolve();
    await aborted.promise;
    return { type: "executed", result: { columns: [], rows: [], row_count: "1" } };
  });
  const f = await fixture(t, port({ data }));
  const owner = await f.owner();
  const result = f.post(owner, { lane: "data", op: { type: "execute", statement: sql } });
  await started.promise;
  try {
    assert.deepEqual(await f.raw(owner, [{ id: 1, cancel: true }]), { status: 200, body: null });
    assert.equal((await result).body.type, "executed");
    assert.equal(data.mock.callCount(), 1);
  } finally { aborted.resolve(); }
});

test("a request starts nothing without a stream or with one bad entry", { timeout: 5000 }, async t => {
  const f = await fixture(t, port());
  const owner = await f.owner();
  const entry = { id: 1, ...watched };
  assert.deepEqual(await f.raw(owner, [entry]), { status: 503, body: { error: "unavailable" } });
  await f.connected(owner);
  for (const body of [entry, [], [entry, { id: 2, lane: "data", op: { type: "next", watch: "1" } }], [entry, entry], [{ ...entry, id: 0 }],
    [{ id: 1, cancel: false }]]) {
    assert.equal((await f.raw(owner, body)).status, 400, JSON.stringify(body));
  }
  assert.equal(f.connections(), 0);
});

test("a second stream of a document replaces the first, and a stale or foreign one gets nothing", { timeout: 5000 }, async t => {
  const started = Promise.withResolvers<AbortSignal>();
  const f = await fixture(t, port({ data: (_op, signal) => { started.resolve(signal!); return hang(signal); } }));
  const owner = await f.owner();
  const first = f.events(owner);
  assert.deepEqual(await first.next(), { event: "open", data: { watches: [], transactions: [] } });
  await f.raw(owner, [{ id: 1, lane: "data", op: { type: "execute", statement: sql } }]);
  const signal = await started.promise;
  const ended = new Promise(resolve => first.req.once("close", resolve));
  const second = f.events(owner);
  assert.equal((await second.next()).event, "open");
  await ended;
  assert.equal(signal.aborted, true);
  assert.equal((await f.events(owner, "stale").next()).event, "retired");
  const [res] = await once(f.events("0".repeat(96)).req, "response");
  assert.equal(res.statusCode, 403);
  await f.retire();
  assert.equal((await second.next()).event, "retired");
});

test("retirement waits for late allocations and disposes them without publishing handles", { timeout: 5000 }, async t => {
  const watching = Promise.withResolvers<void>(), beginning = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
  const data = t.mock.fn<ServicePort["data"]>(async op => {
    if (op.type === "unwatch") return { type: "unwatched", watch: op.watch };
    watching.resolve();
    await reply.promise;
    return { type: "reset", version: "1", watch: "997", columns: [], items: [] };
  });
  const tx = t.mock.fn<ServicePort["transaction"]>(async op => {
    if (op.type === "rollback") return { type: "rolled_back" };
    beginning.resolve();
    await reply.promise;
    return { type: "begun", tx: rawTx };
  });
  const f = await fixture(t, port({ data, transaction: tx }));
  const owner = await f.owner();
  const watch = f.post(owner, watched), transaction = f.post(owner, begin);
  try {
    await Promise.all([watching.promise, beginning.promise]);
    let retired = false;
    const stopping = f.retire().then(() => { retired = true; });
    assert.equal((await f.post(owner, watched)).status, 409);
    assert.equal(retired, false);
    reply.resolve();
    await stopping;
    assert.deepEqual((await watch).body, { error: "cancelled" });
    assert.deepEqual((await transaction).body, { error: "cancelled" });
    assert.deepEqual(data.mock.calls[1]?.arguments[0], { type: "unwatch", watch: "997" });
    assert.deepEqual(tx.mock.calls[1]?.arguments[0], { type: "rollback", tx: rawTx });
  } finally { reply.resolve(); }
});

test("a document which goes away cancels its operation, and a late begin is rolled back", { timeout: 5000 }, async t => {
  const started = Promise.withResolvers<AbortSignal>(), rolledBack = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const link = port({ async transaction(op, signal) {
    if (op.type === "rollback") { rolledBack.resolve(); return { type: "rolled_back" }; }
    started.resolve(signal!);
    await reply.promise;
    return { type: "begun", tx: rawTx };
  } });
  const f = await fixture(t, link);
  const owner = await f.owner();
  await f.start(owner, begin);
  const signal = await started.promise;
  (await f.connected(owner)).req.destroy();
  if (!signal.aborted) await once(signal, "abort");
  reply.resolve();
  await rolledBack.promise;
});

test("the transaction lease runs only without a stream and while no statement does", { timeout: 5000 }, async t => {
  const running = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
  const rollbacks: string[] = [];
  const link = port({
    async data() {
      running.resolve();
      await reply.promise;
      return { type: "executed", result: { columns: [], rows: [], row_count: "0" } };
    },
    async transaction(op) {
      if (op.type === "begin") return { type: "begun", tx: rawTx };
      rollbacks.push(op.type);
      return { type: "rolled_back" };
    },
  });
  const f = await fixture(t, link);
  const owner = await f.owner();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tx = (await f.post(owner, begin)).body.tx;
  t.mock.timers.tick(600_000);
  const execute = { lane: "data", tx, op: { type: "execute", statement: sql } };
  await f.start(owner, execute);
  await running.promise;
  const stream = await f.connected(owner);
  stream.req.destroy();
  // The server must see the loss: a POST without a stream says so.
  while ((await f.raw(owner, [{ id: 1000, cancel: true }])).body === null && !t.signal.aborted) await setImmediate();
  t.mock.timers.tick(600_000);
  assert.deepEqual(rollbacks, []);
  reply.resolve();
  await setImmediate();
  t.mock.timers.tick(89_999);
  assert.deepEqual(rollbacks, []);
  t.mock.timers.tick(1);
  assert.deepEqual(rollbacks, ["rollback"]);
});

test("the request is answered before the operation ends", { timeout: 5000 }, async t => {
  const reply = Promise.withResolvers<void>();
  const link = port({ async transaction() {
    await reply.promise;
    return { type: "begun", tx: rawTx };
  } });
  const f = await fixture(t, link);
  const owner = await f.owner();
  const [id] = await f.start(owner, begin);
  reply.resolve();
  assert.equal((await (await f.connected(owner)).record(id!)).reply.type, "begun");
});

test("a request body which does not arrive in 10 s closes the connection", { timeout: 5000 }, async t => {
  const f = await fixture(t, port());
  const owner = await f.owner();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const req = f.open(owner);
  const arrived = f.arrived();
  req.write("[");
  await arrived;
  let closed = false;
  const close = new Promise(resolve => req.once("close", resolve)).then(() => { closed = true; });
  t.mock.timers.tick(9_999);
  await setImmediate();
  assert.equal(closed, false);
  t.mock.timers.tick(1);
  await close;
  assert.equal(f.connections(), 0);
});

test("16,384 unsettled operations make the next one busy, but not the work of a transaction", { timeout: 60_000 }, async t => {
  const data = t.mock.fn<ServicePort["data"]>(async (_op, signal, tx) => tx
    ? { type: "executed", result: { columns: [], rows: [], row_count: "0" } } : hang(signal));
  const transaction = t.mock.fn<ServicePort["transaction"]>(async op => op.type === "begin"
    ? { type: "begun", tx: rawTx } : { type: "committed" });
  const f = await fixture(t, port({ data, transaction }));
  const owner = await f.owner();
  const tx = (await f.post(owner, begin)).body.tx;
  const execute = { lane: "data", op: { type: "execute", statement: sql } };
  await f.start(owner, ...Array(8192).fill(execute));
  await f.start(owner, ...Array(8192).fill(execute));
  assert.deepEqual((await f.post(owner, execute)).body,
    { error: "busy", message: "The page has 16,384 operations which did not end. Wait for one to end." });
  assert.equal((await f.post(owner, { ...execute, tx })).body.type, "executed");
  assert.deepEqual((await f.post(owner, { lane: "transaction", op: { type: "commit", tx } })).body, { type: "committed" });
});

test("`open` names the watches and the transactions of the document", { timeout: 30_000 }, async t => {
  const data = t.mock.fn<ServicePort["data"]>(async (op, signal) => op.type === "watch"
    ? { type: "reset", version: "1", watch: "997", columns: [], items: [] }
    : op.type === "unwatch" ? { type: "unwatched", watch: op.watch } : hang(signal));
  const f = await fixture(t, port({ data, transaction: async op => op.type === "begin" ? { type: "begun", tx: rawTx } : { type: "rolled_back" } }));
  const owner = await f.owner();
  const watch = (await f.post(owner, watched)).body.watch;
  const tx = (await f.post(owner, begin)).body.tx;
  assert.deepEqual(await f.events(owner).next(), { event: "open", data: { watches: [watch], transactions: [tx] } });
});

test("a document without a stream, operation or handle is forgotten", { timeout: 30_000 }, async t => {
  const f = await fixture(t, port());
  const owner = await f.owner();
  const stream = await f.connected(owner);
  const forgotten = t.mock.method(Map.prototype, "delete");
  stream.req.destroy();
  while (!forgotten.mock.calls.some(call => call.arguments[0] === owner)) await setImmediate();
});

test("tool calls wait for a place: at most 8 are at the port, and a write transaction does not wait for them", { timeout: 30_000 }, async t => {
  let running = 0, most = 0, begun = 0;
  const held: { name: string; end(): void }[] = [];
  const started: string[] = [];
  const invoke = t.mock.fn<ServicePort["invoke"]>(async op => {
    assert.equal(op.type, "call");
    const { name } = op as Extract<typeof op, { type: "call" }>;
    most = Math.max(most, ++running);
    started.push(name);
    await new Promise<void>(end => held.push({ name, end }));
    running--;
    return { type: "called", result: "1" };
  });
  const f = await fixture(t, port({ invoke, transaction: async () => ({ type: "begun", tx: String(++begun).repeat(32) }) }));
  const owner = await f.owner();
  const read = (await f.post(owner, { lane: "transaction", op: { type: "begin", read_only: true } })).body.tx;
  const write = (await f.post(owner, begin)).body.tx;
  const call = (name: string, tx?: string) => ({ lane: "invoke", ...tx && { tx }, op: { type: "call", name, args: "{}" } });
  const ordinary = Array.from({ length: 20 }, (_, n) => `todo.o${n}`);
  const ids = await f.start(owner, ...ordinary.map(name => call(name)), ...Array.from({ length: 5 }, (_, n) => call(`todo.r${n}`, read)));
  const writes = await f.start(owner, call("todo.w0", write), call("todo.w1", write));
  while (held.length < 8) await setImmediate();
  assert.deepEqual(started.toSorted(), ["todo.o0", "todo.o1", "todo.o2", "todo.o3", "todo.r0", "todo.r1", "todo.r2", "todo.w0"]);
  // A cancelled call which waits is not sent.
  await f.raw(owner, [{ id: ids[19]!, cancel: true }]);
  const stream = await f.connected(owner);
  assert.equal((await stream.record(ids[19]!)).error, "cancelled");
  held.find(item => item.name === "todo.w0")!.end();
  assert.equal((await stream.record(writes[0]!)).reply.type, "called");
  while (!started.includes("todo.w1")) await setImmediate();
  let ended = 0;
  while (ended < 25) {
    const next = held.shift();
    if (!next) await setImmediate();
    else if (next.name !== "todo.w0") { next.end(); ended++; }
  }
  for (const id of [...ids.slice(0, 19), writes[1]!]) assert.equal((await stream.record(id)).reply.type, "called");
  assert.deepEqual(started.filter(name => name.startsWith("todo.o")), ordinary.slice(0, 19));
  assert.equal(most, 8);
});

test("a retire ends the tool calls which wait for a place, and none of them reaches the port", { timeout: 30_000 }, async t => {
  const started: string[] = [];
  let begun = 0;
  const invoke = t.mock.fn<ServicePort["invoke"]>(async (op, signal) => {
    started.push((op as Extract<typeof op, { type: "call" }>).name);
    return hang(signal);
  });
  const f = await fixture(t, port({ invoke, transaction: async op => op.type === "begin"
    ? { type: "begun", tx: String(++begun).repeat(32) } : { type: "rolled_back" } }));
  const owner = await f.owner();
  const write = (await f.post(owner, begin)).body.tx;
  const call = (name: string, tx?: string) => ({ lane: "invoke", ...tx && { tx }, op: { type: "call", name, args: "{}" } });
  const ids = await f.start(owner, ...Array.from({ length: 6 }, (_, n) => call(`todo.o${n}`)), call("todo.w0", write), call("todo.w1", write));
  while (started.length < 5) await setImmediate();
  const stream = await f.connected(owner);
  const forgotten = t.mock.method(Map.prototype, "delete");
  await f.retire();
  for (const id of ids) assert.equal((await stream.record(id)).error, "cancelled");
  assert.equal((await stream.next()).event, "retired");
  assert.deepEqual(started.toSorted(), ["todo.o0", "todo.o1", "todo.o2", "todo.o3", "todo.w0"]);
  while (!forgotten.mock.calls.some(item => item.arguments[0] === owner)) await setImmediate();
});
