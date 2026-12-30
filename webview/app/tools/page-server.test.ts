import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, request } from "node:http";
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
    const req = request({ socketPath, path, method, headers: { ...native, ...headers }, signal: AbortSignal.timeout(3000) });
    req.end(body);
    const [res] = await once(req, "response");
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk);
    return { status: res.statusCode as number, text: Buffer.concat(chunks).toString() };
  }
  async function document(headers: Record<string, string> = {}) {
    return (await send("/", "GET", headers)).text;
  }
  let id = 0;
  async function post(owner: string, body: unknown, options: { headers?: Record<string, string | string[]>; path?: string; method?: string; id?: string } = {}) {
    const { status, text } = await send(options.path ?? pageToolsPath, options.method ?? "POST", {
      "x-app-build": build, "content-type": "application/json", "x-app-tools-id": options.id ?? String(++id), "x-app-tools-owner": owner,
      ...options.headers,
    }, JSON.stringify(body));
    return { status, body: JSON.parse(text) };
  }
  const owner = async () => /"([0-9a-f]{96})"/.exec(await document())![1]!;
  function open(owner: string, body: unknown) {
    const req = request({ socketPath, path: pageToolsPath, method: "POST", headers: { ...native, "x-app-build": build,
      "content-type": "application/json", "x-app-tools-id": String(++id), "x-app-tools-owner": owner } });
    req.on("error", () => {});
    // Without a body, the caller writes it.
    if (body === undefined) req.flushHeaders();
    else req.end(JSON.stringify(body));
    return req;
  }
  return { document, owner, post, open, arrived: () => (requested = Promise.withResolvers<void>()).promise, connections: () => connections, retire: route.retire };
}

function port(overrides: Partial<ServicePort> = {}): ServicePort {
  const scope = new AbortController();
  const unexpected = () => Promise.reject(new Error("Unexpected operation"));
  return { signal: scope.signal, async close() { scope.abort(); }, data: unexpected, invoke: unexpected, transaction: unexpected, ...overrides };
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
  const data = t.mock.fn<ServicePort["data"]>(async op => op.type === "watch"
    ? { type: "reset", version: "1", watch: "997", columns: [], items: [] }
    : { type: "unwatched", watch: op.type === "unwatch" ? op.watch : "999" });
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
  assert.deepEqual(data.mock.calls.map(call => call.arguments[0]), [watched.op, { type: "unwatch", watch: "997" }]);
  assert.deepEqual(tx.mock.calls.map(call => call.arguments[0]), [begin.op, { type: "commit", tx: rawTx }]);
  assert.equal(f.connections(), 2);
  const later = (await f.post(a, begin)).body.tx;
  await link.close();
  assert.deepEqual((await f.post(a, { lane: "transaction", op: { type: "commit", tx: later } })).body, { error: "expired" });
  assert.equal(f.connections(), 3);
});

test("cancel handles early arrival and does not change a known write outcome", { timeout: 5000 }, async t => {
  const started = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>();
  const data = t.mock.fn<ServicePort["data"]>(async (_op, signal) => {
    signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
    started.resolve();
    await aborted.promise;
    return { type: "executed", result: { columns: [], rows: [], row_count: "1" } };
  });
  const f = await fixture(t, port({ data }));
  const owner = await f.owner();
  const execute = { lane: "data", op: { type: "execute", statement: sql } };
  await f.post(owner, null, { id: "1" });
  assert.deepEqual((await f.post(owner, execute, { id: "1" })).body, { error: "cancelled" });
  assert.equal(f.connections(), 0);
  const result = f.post(owner, execute, { id: "2" });
  try {
    await started.promise;
    await f.post(owner, null, { id: "2" });
    assert.equal((await result).body.type, "executed");
    assert.equal(data.mock.callCount(), 1);
  } finally { aborted.resolve(); }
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
  const req = f.open(owner, begin);
  const signal = await started.promise;
  req.destroy();
  if (!signal.aborted) await once(signal, "abort");
  reply.resolve();
  await rolledBack.promise;
});

test("the transaction lease runs only while no request of the transaction does", { timeout: 5000 }, async t => {
  const running = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
  const rollbacks: string[] = [];
  let executes = 0;
  const link = port({
    async data() {
      if (++executes === 1) { running.resolve(); await reply.promise; }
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
  const execute = { lane: "data", tx, op: { type: "execute", statement: sql } };
  const first = f.post(owner, execute);
  await running.promise;
  const second = await f.post(owner, execute);
  assert.equal(second.body.type, "executed");
  t.mock.timers.tick(600_000);
  reply.resolve();
  assert.equal((await first).body.type, "executed");
  t.mock.timers.tick(89_999);
  assert.deepEqual(rollbacks, []);
  t.mock.timers.tick(1);
  assert.deepEqual(rollbacks, ["rollback"]);
  assert.deepEqual((await f.post(owner, execute)).body, { error: "expired" });
});

test("the head of an admitted operation goes out before the operation ends", { timeout: 5000 }, async t => {
  const reply = Promise.withResolvers<void>();
  const link = port({ async transaction() {
    await reply.promise;
    return { type: "begun", tx: rawTx };
  } });
  const f = await fixture(t, link);
  const req = f.open(await f.owner(), begin);
  const [res] = await once(req, "response");
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-type"], "application/json");
  assert.equal(res.readableLength, 0);
  reply.resolve();
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk);
  assert.equal(JSON.parse(Buffer.concat(chunks).toString()).type, "begun");
});

test("a request body which does not arrive in 10 s closes the connection", { timeout: 5000 }, async t => {
  const f = await fixture(t, port());
  const owner = await f.owner();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const req = f.open(owner, undefined);
  const arrived = f.arrived();
  req.write("{");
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

test("waiting operations do not make a transaction's own operations busy", { timeout: 5000 }, async t => {
  let waiting = 0;
  const data = t.mock.fn<ServicePort["data"]>((_op, signal) => new Promise((_resolve, reject) => {
    waiting++;
    signal?.addEventListener("abort", () => reject(signal.reason));
  }));
  const transaction = t.mock.fn<ServicePort["transaction"]>(async op => op.type === "begin"
    ? { type: "begun", tx: rawTx } : { type: "committed" });
  const f = await fixture(t, port({ data, transaction }));
  const owner = await f.owner();
  const tx = (await f.post(owner, begin)).body.tx;
  const execute = { lane: "data", op: { type: "execute", statement: sql } };
  const held = Array.from({ length: 16 }, () => f.open(owner, execute));
  while (waiting < 16 && !t.signal.aborted) await setImmediate();
  assert.deepEqual((await f.post(owner, execute)).body, { error: "busy" });
  const statements = Array.from({ length: 8 }, () => f.open(owner, { ...execute, tx }));
  while (waiting < 24 && !t.signal.aborted) await setImmediate();
  assert.deepEqual((await f.post(owner, { lane: "transaction", op: { type: "commit", tx } })).body, { type: "committed" });
  for (const req of [...held, ...statements]) req.destroy();
});

test("the request limit does not refuse the end of a transaction", { timeout: 5000 }, async t => {
  let waiting = 0, begun = 0, ends = 0;
  const release = Promise.withResolvers<void>();
  const hang = (signal?: AbortSignal) => new Promise<never>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
  const data = t.mock.fn<ServicePort["data"]>((_op, signal) => { waiting++; return hang(signal); });
  const transaction = t.mock.fn<ServicePort["transaction"]>(async (op, signal) => {
    if (op.type === "begin") return { type: "begun", tx: String(++begun).repeat(32) };
    if (++ends <= 4) await release.promise;
    return { type: "committed" };
  });
  const f = await fixture(t, port({ data, transaction }));
  const owner = await f.owner();
  const commits: unknown[] = [];
  for (let n = 0; n < 5; n++) commits.push({ lane: "transaction", op: { type: "commit", tx: (await f.post(owner, begin)).body.tx } });
  const held = Array.from({ length: 16 }, () => f.open(owner, { lane: "data", op: { type: "execute", statement: sql } }));
  held.push(...commits.slice(0, 4).map(commit => f.open(owner, commit)));
  while ((waiting < 16 || ends < 4) && !t.signal.aborted) await setImmediate();
  try { assert.deepEqual((await f.post(owner, commits[4])).body, { type: "committed" }); }
  finally {
    release.resolve();
    for (const req of held) req.destroy();
  }
});
