import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, request, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import type { ServicePort } from "./client.ts";
import type { DataResult } from "./data-wire.ts";
import { pageToolsMarker } from "./page-entry.ts";
import { pageToolsRoute } from "./page-server.ts";

const bundled = await build({ entryPoints: [new URL("./page-client.ts", import.meta.url).pathname],
  bundle: true, write: false, format: "iife", globalName: "tools", platform: "browser" });
const pane = "pane_1";

/** Watches see one counter for each statement. An open transaction holds the write lock. */
function broker() {
  const scope = new AbortController();
  const values = new Map<string, number>();
  const watches = new Map<string, string>();
  const changed = new Set<() => void>();
  const unlocked: (() => void)[] = [];
  let locked = false;
  let watch = 0;
  let filler = "";
  const calls = { execute: [] as string[], unwatch: [] as string[], rollback: 0, next: 0, held: new Set<() => void>() };
  const bump = (sql: string) => {
    values.set(sql, (values.get(sql) ?? 0) + 1);
    for (const wake of changed) wake();
  };
  const lists = { columns: ["tags", "address"],
    row: [{ type: "json" as const, value: '["a"]' }, { type: "json" as const, value: '{"city":"Bern"}' }] };
  const reset = (id: string): DataResult => {
    const sql = watches.get(id)!;
    if (sql === "lists") return { type: "reset", watch: id, version: "1", columns: lists.columns, items: [{ key: "1", row: lists.row }] };
    const version = (values.get(sql) ?? 0) + 1;
    return { type: "reset", watch: id, version: String(version), columns: ["n", "text"],
      items: [{ key: "1", row: [{ type: "integer", value: String(version - 1) }, { type: "text", value: filler }] }] };
  };
  function until(signal: AbortSignal | undefined, ready: () => boolean) {
    return new Promise<void>((resolve, reject) => {
      const wake = () => {
        if (!ready()) return;
        changed.delete(wake);
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        changed.delete(wake);
        reject(Object.assign(new Error("Service operation cancelled."), { kind: "cancelled" }));
      };
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      changed.add(wake);
      wake();
    });
  }
  const port: ServicePort = {
    signal: scope.signal,
    async close() { scope.abort(); },
    async invoke(_op, signal) {
      await until(signal, () => false);
      throw new Error("Unexpected operation");
    },
    async data(op, signal, tx) {
      if (op.type === "watch") {
        const id = String(++watch);
        watches.set(id, op.statement.sql);
        const rows = reset(id);
        if (op.statement.sql === "huge") (rows as any).items[0].row[0].value = "9007199254740993";
        return rows;
      }
      if (op.type === "next") {
        calls.next++;
        await until(signal, () => !op.after || String((values.get(watches.get(op.watch)!) ?? 0) + 1) !== op.after);
        return reset(op.watch);
      }
      if (op.type === "unwatch") {
        calls.unwatch.push(op.watch);
        watches.delete(op.watch);
        return { type: "unwatched", watch: op.watch };
      }
      assert.equal(op.type, "execute");
      const { sql } = (op as Extract<typeof op, { type: "execute" }>).statement;
      calls.execute.push(sql);
      if (sql === "lists") return { type: "executed", result: { columns: lists.columns, rows: [lists.row], row_count: "1" } };
      // A statement with this word runs until the test lets it end, also after a cancel.
      if (sql.startsWith("HOLD")) await new Promise<void>(resolve => calls.held.add(resolve));
      else if (sql.startsWith("SLOW")) await until(signal, () => false);
      else if (!tx && locked && sql.startsWith("INSERT")) await new Promise<void>(resolve => unlocked.push(resolve));
      if (sql.startsWith("UPDATE")) bump(sql.slice("UPDATE ".length));
      return { type: "executed", result: { columns: ["sql"], rows: [[{ type: "text", value: sql }]], row_count: "1" } };
    },
    async transaction(op) {
      if (op.type === "begin") {
        locked = true;
        return { type: "begun", tx: "a".repeat(32) };
      }
      if (op.type === "rollback") calls.rollback++;
      locked = false;
      for (const resolve of unlocked.splice(0)) resolve();
      return { type: op.type === "commit" ? "committed" : "rolled_back" };
    },
  };
  return { port, calls, bump, fill: (text: string) => { filler = text; } };
}

async function harness(t: TestContext) {
  const root = await fs.mkdtemp("/tmp/ko-page-stream-");
  const socketPath = join(root, "http");
  const db = broker();
  const route = pageToolsRoute("build", pane, async () => db.port);
  const server = createServer((req, res) => {
    if (req.url === "/") res.end(route.document(req, pageToolsMarker));
    else void route.request(req, res);
  });
  server.listen(socketPath);
  await once(server, "listening");
  const native = { host: "localhost", "ko-pane": pane, origin: `ko://${pane}` };
  const document = await new Promise<string>(resolve => request({ socketPath, path: "/", headers: native }, res => {
    let text = "";
    res.setEncoding("utf8").on("data", chunk => { text += chunk; }).on("end", () => resolve(text));
  }).end());
  const owner = /"([0-9a-f]{96})"/.exec(document)![1]!;

  // The fetches of one document, as Kido.app runs them.
  const slots = { used: 0, max: 0, waiting: [] as (() => void)[] };
  async function slot() {
    if (slots.used >= 6) await new Promise<void>(resolve => slots.waiting.push(resolve));
    else slots.used++;
    slots.max = Math.max(slots.max, slots.used);
    return () => {
      const next = slots.waiting.shift();
      if (next) next();
      else slots.used--;
    };
  }
  /** `forget`: `open` names no watch. `cut`: the reply to a POST is lost after the server got it. */
  const link = { refuse: false, forget: false, cut: false,
    /** A POST which the server does not get: the network fails, or it answers that it has no stream. */
    fault: undefined as { kind: "network" | "refused"; of: string } | undefined,
    opened: 0, seen: new Map<string, string>(), streams: 0, stream: undefined as Source | undefined, posts: [] as any[] };
  class Source extends EventTarget {
    onerror?: () => void;
    response?: IncomingMessage;
    #closed = false;
    #release?: () => void;
    #req?: ReturnType<typeof request>;
    constructor(path: string) {
      super();
      link.streams++;
      link.stream = this;
      void slot().then(release => {
        this.#release = release;
        if (this.#closed) return release();
        if (link.refuse) return void this.lose();
        this.#req = request({ socketPath, path, headers: native }, response => {
          this.response = response;
          let text = "";
          response.setEncoding("utf8").on("data", chunk => {
            text += chunk;
            for (let at; (at = text.indexOf("\n\n")) >= 0; text = text.slice(at + 2)) {
              const lines = text.slice(0, at).split("\n");
              const type = lines.find(line => line.startsWith("event: "))?.slice(7) ?? "message";
              const data = lines.find(line => line.startsWith("data:"))!.slice(5).trim();
              if (!this.#closed && type === "open") link.opened++;
              const update = type === "message" ? JSON.parse(data) : undefined;
              if (update?.update) link.seen.set(update.watch, update.update.version);
              if (!this.#closed) this.dispatchEvent(new MessageEvent(type, { data: type === "open" && link.forget ? '{"watches":[],"transactions":[]}' : data }));
            }
          }).on("error", () => {}).on("close", () => this.lose());
        });
        this.#req.on("error", () => this.lose()).end();
      });
    }
    lose() {
      if (this.#closed) return;
      this.close();
      this.onerror?.();
    }
    close() {
      if (this.#closed) return;
      this.#closed = true;
      this.#req?.destroy();
      this.#release?.();
    }
  }
  async function fetch(path: string, init: { method: string; headers: Record<string, string>; body: string }) {
    const release = await slot();
    const entries = [JSON.parse(init.body)].flat();
    const { fault } = link;
    if (fault && entries.some(entry => entry.op?.type === fault.of)) {
      link.fault = undefined;
      release();
      if (fault.kind === "network") throw new Error("network");
      return { status: 503, headers: new Headers({ "content-type": "application/json" }), json: async () => parse('{"error":"unavailable"}') };
    }
    link.posts.push(...entries);
    try {
      return await new Promise((resolve, reject) => {
        request({ socketPath, path, method: init.method, headers: { ...native, ...init.headers } }, res => {
          let text = "";
          res.setEncoding("utf8").on("data", chunk => { text += chunk; }).on("end", () => link.cut ? reject(new Error("cut")) : resolve({
            status: res.statusCode, headers: new Headers({ "content-type": res.headers["content-type"]! }), json: async () => parse(text),
          }));
        }).on("error", reject).end(init.body);
      });
    } finally { release(); }
  }
  // The page keeps its timers for the life of the document; the test ends them.
  const timers = new Set<NodeJS.Timeout>();
  const context = { fetch, EventSource: Source, location: { protocol: "ko:" }, AbortController, AbortSignal, TextEncoder,
    setTimeout: (run: () => void, ms: number) => {
      const timer = setTimeout(run, ms);
      timers.add(timer);
      return timer;
    }, clearTimeout: (timer: NodeJS.Timeout) => clearTimeout(timer),
    __APP_BUILD__: "build", __APP_TOOLS_OWNER__: owner };
  const { tools, parse } = runInNewContext(`${bundled.outputFiles![0]!.text}\n({ tools, parse: JSON.parse })`, context) as {
    tools: typeof import("./page-client.ts"); parse: (text: string) => unknown;
  };
  t.after(async () => {
    link.refuse = true;
    link.stream?.close();
    for (const timer of timers) clearTimeout(timer);
    await route.retire();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(root, { force: true, recursive: true });
  });
  /** An app stream holds its fetch until the end. */
  const appStreams = (count: number) => Promise.all(Array.from({ length: count }, slot));
  async function until(ready: () => boolean) {
    while (!ready() && !t.signal.aborted) await setImmediate();
  }
  return { tools, db, route, link, slots, appStreams, until };
}

const sqls = (count: number, name: string) => Array.from({ length: count }, (_, n) => `${name} ${n}`);
const first = async (iterator: AsyncIterator<any>) => (await iterator.next()).value[0].n as number;

test("100 watches of one document get their updates beside 4 app streams", { timeout: 20_000 }, async t => {
  const h = await harness(t);
  await h.appStreams(4);
  const watches = sqls(100, "w").map(sql => ({ sql, iterator: h.tools.watch(sql)[Symbol.asyncIterator]() }));
  assert.deepEqual(await Promise.all(watches.map(w => first(w.iterator))), Array(100).fill(0));
  const updates = watches.map(w => first(w.iterator));
  for (const { sql } of watches) h.db.bump(sql);
  assert.deepEqual(await Promise.all(updates), Array(100).fill(1));
  assert.equal(h.slots.max, 6);
});

test("execute, a transaction and a watch give lists and objects", { timeout: 20_000 }, async t => {
  const h = await harness(t);
  // The values are of the realm of the page.
  const plain = (rows: unknown) => JSON.stringify(rows);
  const rows = '[{"tags":["a"],"address":{"city":"Bern"}}]';
  assert.equal(plain((await h.tools.execute("lists")).rows), rows);
  await h.tools.transact(async tx => assert.equal(plain((await tx.execute("lists")).rows), rows));
  const watch = h.tools.watch("lists")[Symbol.asyncIterator]();
  assert.equal(plain((await watch.next()).value), rows);
  await watch.return!();
});

test("an unread watch stops no other and gives only the newest rows", { timeout: 20_000 }, async t => {
  const h = await harness(t);
  const unread = h.tools.watch("unread")[Symbol.asyncIterator](), read = h.tools.watch("read")[Symbol.asyncIterator]();
  await first(unread);
  await first(read);
  for (let n = 1; n <= 20; n++) {
    h.db.bump("unread");
    h.db.bump("read");
    assert.equal(await first(read), n);
  }
  // All updates of the unread watch are in the page: version 21 has the value 20.
  await h.until(() => h.link.seen.get("1") === "21");
  assert.equal(await first(unread), 20);
  // Equal rows give nothing: the next value is of a change.
  const next = first(unread);
  h.db.bump("unread");
  assert.equal(await next, 21);
});

test("a stream which does not drain holds one result for each watch, and continues after a drain", { timeout: 30_000 }, async t => {
  const h = await harness(t);
  h.db.fill("x".repeat(500_000));
  const names = sqls(4, "big");
  const iterators = names.map(sql => h.tools.watch(sql)[Symbol.asyncIterator]());
  await Promise.all(iterators.map(first));
  await h.until(() => h.db.calls.next === 4);
  h.link.stream!.response!.pause();
  async function change() {
    for (let round = 0; round < 40; round++) {
      for (const sql of names) h.db.bump(sql);
      for (let turn = 0; turn < 5; turn++) await setImmediate();
    }
  }
  await change();
  const stalled = h.db.calls.next;
  await change();
  assert.equal(h.db.calls.next, stalled);
  h.link.stream!.response!.resume();
  // A result of an operation arrives, and each watch reaches the newest rows.
  assert.equal((await h.tools.execute("SELECT 1")).rows.length, 1);
  for (const iterator of iterators) while (await first(iterator) !== 80);
});

test("50 writes wait beside an open transaction, which commits, and then they succeed in order", { timeout: 20_000 }, async t => {
  const h = await harness(t);
  await h.appStreams(4);
  const done: string[] = [];
  let writes: Promise<unknown>[] = [];
  await h.tools.transact(async tx => {
    await null;
    writes = sqls(50, "INSERT").map(sql => h.tools.execute(sql).then(({ rows }) => done.push(String(rows[0]!.sql))));
    await h.until(() => h.db.calls.execute.length === 50);
    await tx.execute("SELECT 1");
    await tx.execute("SELECT 2");
    assert.deepEqual(done, []);
  });
  await Promise.all(writes);
  assert.deepEqual(done, sqls(50, "INSERT"));
  assert.ok(h.slots.max <= 6);
});

test("an abort removes a queued operation, rejects a sent read at once and keeps the result of a sent write", { timeout: 20_000 }, async t => {
  const h = await harness(t);
  const queued = new AbortController(), read = new AbortController(), write = new AbortController();
  const unsent = h.tools.execute("INSERT unsent", [], { signal: queued.signal });
  queued.abort();
  await assert.rejects(unsent, { kind: "cancelled" });
  const slow = h.tools.execute("SLOW", [], { signal: read.signal });
  const held = h.tools.execute("HOLD", [], { signal: write.signal });
  await h.until(() => h.db.calls.execute.length === 2);
  read.abort();
  write.abort();
  await assert.rejects(slow, { kind: "cancelled" });
  await h.until(() => h.link.posts.filter(entry => entry.cancel).length === 2);
  for (const resolve of h.db.calls.held) resolve();
  assert.equal((await held).rows[0]!.sql, "HOLD");
  assert.deepEqual(h.db.calls.execute, ["SLOW", "HOLD"]);
  const search = new AbortController();
  const found = h.tools.search("x", { signal: search.signal });
  search.abort();
  await assert.rejects(found, { name: "AbortError" });
});

test("after a lost stream the watches and the transaction go on, and no operation is sent again", { timeout: 20_000 }, async t => {
  const h = await harness(t);
  const iterator = h.tools.watch("w")[Symbol.asyncIterator]();
  await first(iterator);
  const entered = Promise.withResolvers<void>(), leave = Promise.withResolvers<void>();
  const open = h.tools.transact(async tx => {
    entered.resolve();
    await leave.promise;
    await tx.execute("SELECT 1");
  });
  await entered.promise;
  const write = h.tools.execute("HOLD write");
  const read = h.tools.search("x");
  const lost = assert.rejects(write, { kind: "unknown_outcome" });
  const refused = assert.rejects(read, { kind: "unavailable" });
  await h.until(() => h.db.calls.execute.includes("HOLD write") && h.link.posts.some(entry => entry.op?.type === "search"));
  h.link.stream!.lose();
  // Unsent: it goes after the new `open`.
  const later = h.tools.execute("SELECT later");
  h.db.bump("w");
  await lost;
  await refused;
  assert.equal(await first(iterator), 1);
  assert.equal((await later).rows.length, 1);
  leave.resolve();
  await open;
  assert.equal(h.db.calls.execute.filter(sql => sql === "HOLD write").length, 1);
  assert.equal(h.link.streams, 2);
  for (const resolve of h.db.calls.held) resolve();
});

test("a failed attempt to connect rejects the queued operations, and after 90 s the watches end", { timeout: 20_000 }, async t => {
  const h = await harness(t);
  const iterator = h.tools.watch("w")[Symbol.asyncIterator]();
  await first(iterator);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waiting = assert.rejects(iterator.next(), { kind: "unavailable" });
  h.link.refuse = true;
  h.link.stream!.lose();
  const queued = assert.rejects(h.tools.execute("INSERT queued"), { kind: "unavailable" });
  t.mock.timers.tick(0);
  await queued;
  t.mock.timers.tick(90_000);
  await waiting;
  assert.deepEqual(h.db.calls.execute, []);
});

test("a watch which the server lost ends, and a handle which the page does not know is closed", { timeout: 20_000 }, async t => {
  const h = await harness(t);
  const gone = h.tools.watch("gone")[Symbol.asyncIterator](), kept = h.tools.watch("kept")[Symbol.asyncIterator]();
  await first(gone);
  await first(kept);
  // The request of the unwatch is lost with the stream, so the server holds a handle which the page forgot.
  h.link.refuse = true;
  h.link.stream!.lose();
  const closing = gone.return!();
  h.link.refuse = false;
  await closing;
  await h.until(() => h.db.calls.unwatch.length === 1);
  assert.deepEqual(h.db.calls.unwatch, ["1"]);
  h.db.bump("kept");
  assert.equal(await first(kept), 1);
});

test("a watch which `open` does not name is unavailable", { timeout: 20_000 }, async t => {
  const h = await harness(t);
  const iterator = h.tools.watch("w")[Symbol.asyncIterator]();
  await first(iterator);
  const ended = assert.rejects(iterator.next(), { kind: "unavailable" });
  h.link.forget = true;
  h.link.stream!.lose();
  await ended;
});

test("the late handle of an abandoned watch or begin is closed", { timeout: 20_000 }, async t => {
  const h = await harness(t);
  // Opens the stream.
  await h.tools.execute("SELECT 1");
  h.link.cut = true;
  await assert.rejects(h.tools.watch("w")[Symbol.asyncIterator]().next(), { kind: "unknown_outcome" });
  await assert.rejects(h.tools.transact(async () => {}), { kind: "unknown_outcome" });
  h.link.cut = false;
  await h.until(() => h.db.calls.unwatch.length === 1 && h.db.calls.rollback === 1);
});

test("after 90 s without a stream, the end of a transaction and of a watch does not wait", { timeout: 5000 }, async t => {
  const h = await harness(t);
  const iterator = h.tools.watch("w")[Symbol.asyncIterator]();
  await first(iterator);
  const entered = Promise.withResolvers<void>(), leave = Promise.withResolvers<void>();
  const open = assert.rejects(h.tools.transact(async () => { entered.resolve(); await leave.promise; }), { kind: "unavailable" });
  await entered.promise;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  h.link.refuse = true;
  h.link.stream!.lose();
  const closing = iterator.return!();
  leave.resolve();
  await setImmediate();
  t.mock.timers.tick(90_000);
  await open;
  await closing;
});

test("a stream which dies after its `open` does not give a loop without a wait", { timeout: 5000 }, async t => {
  const h = await harness(t);
  await h.tools.execute("SELECT 1");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  h.link.stream!.lose();
  t.mock.timers.tick(0);
  await h.until(() => h.link.opened === 2);
  h.link.stream!.lose();
  t.mock.timers.tick(0);
  assert.equal(h.link.streams, 2);
  t.mock.timers.tick(250);
  assert.equal(h.link.streams, 3);
});

for (const kind of ["network", "refused"] as const) {
  test(`an unwatch and a rollback are not dropped by a POST which the server does not get: ${kind}`, { timeout: 5000 }, async t => {
    const h = await harness(t);
    const iterator = h.tools.watch("w")[Symbol.asyncIterator]();
    await first(iterator);
    h.link.fault = { kind, of: "unwatch" };
    await iterator.return!();
    await h.until(() => h.db.calls.unwatch.length === 1);
    h.link.fault = { kind, of: "rollback" };
    await assert.rejects(h.tools.transact(async () => { throw new Error("no"); }), /^Error: no$/);
    await h.until(() => h.db.calls.rollback === 1);
  });
}

test("a POST which the server refuses for a missing stream is sent again, also a write", { timeout: 5000 }, async t => {
  const h = await harness(t);
  await h.tools.execute("SELECT 1");
  h.link.fault = { kind: "refused", of: "execute" };
  await h.tools.execute("UPDATE w");
  assert.equal(h.db.calls.execute.filter(sql => sql === "UPDATE w").length, 1);
});

test("a commit which waits for the stream is not rolled back", { timeout: 5000 }, async t => {
  const h = await harness(t);
  await h.tools.transact(async () => {
    h.link.stream!.lose();
  });
  assert.equal(h.db.calls.rollback, 0);
});

test("first rows which the page cannot read close the watch", { timeout: 5000 }, async t => {
  const h = await harness(t);
  await assert.rejects(h.tools.watch("huge")[Symbol.asyncIterator]().next(), /safe number range/);
  await h.until(() => h.db.calls.unwatch.length === 1);
});

test("100 watches of a stream which does not drain add no listeners for each", { timeout: 10_000 }, async t => {
  const h = await harness(t);
  const warnings: string[] = [];
  const warned = (warning: Error) => warnings.push(warning.name);
  process.on("warning", warned);
  t.after(() => { process.off("warning", warned); });
  h.db.fill("x".repeat(100_000));
  const iterators = sqls(100, "w").map(sql => h.tools.watch(sql)[Symbol.asyncIterator]());
  await Promise.all(iterators.map(first));
  await h.until(() => h.db.calls.next === 100);
  h.link.stream!.response!.pause();
  for (const sql of sqls(100, "w")) h.db.bump(sql);
  for (let turn = 0; turn < 50; turn++) await setImmediate();
  assert.deepEqual(warnings, []);
  h.link.stream!.response!.resume();
});

test("a retired build rejects what was sent and what was not, and opens no new stream", { timeout: 20_000 }, async t => {
  const h = await harness(t);
  const iterator = h.tools.watch("w")[Symbol.asyncIterator]();
  await first(iterator);
  const watching = assert.rejects(iterator.next(), { kind: "unavailable" });
  const write = h.tools.execute("HOLD write");
  const slow = assert.rejects(h.tools.execute("SLOW read"), { kind: "cancelled" });
  await h.until(() => h.db.calls.execute.length === 2);
  const retiring = h.route.retire();
  for (const resolve of h.db.calls.held) resolve();
  // The write has its true result.
  assert.equal((await write).rows[0]!.sql, "HOLD write");
  await slow;
  await watching;
  await retiring;
  await assert.rejects(h.tools.execute("SELECT 1"), { kind: "unavailable" });
  assert.equal(h.link.streams, 1);
});

test("a page with 64 MiB of requests without a result is busy, but not for the end of a watch", { timeout: 30_000 }, async t => {
  const h = await harness(t);
  const iterator = h.tools.watch("w")[Symbol.asyncIterator]();
  await first(iterator);
  const text = "x".repeat(900_000);
  const writes = Array.from({ length: 74 }, () => h.tools.execute("SLOW ?", [text]).catch(error => error));
  await assert.rejects(h.tools.execute("SLOW ?", [text]), { kind: "busy", message: /64 MiB/ });
  await iterator.return!();
  await h.until(() => h.db.calls.execute.length === 74);
  h.link.stream!.lose();
  await Promise.all(writes);
});
