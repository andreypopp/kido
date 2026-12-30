import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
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
  const server = createServer((req, res) => {
    if (req.url === "/") res.end(route.document(req, pageToolsMarker));
    else void route.request(req, res);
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
  return { document, owner, post, connections: () => connections, retire: route.retire };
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
  assert.deepEqual((await f.post(a, { lane: "transaction", op: { type: "commit", tx: later } })).body, { error: "refused" });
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
