import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { pageToolsPath } from "./page-entry.ts";

const bundled = await build({ entryPoints: [new URL("./page-client.ts", import.meta.url).pathname],
  bundle: true, write: false, format: "iife", globalName: "tools", platform: "browser" });

/** Stands for a reply whose body ends early. */
const cut = Symbol();

/** `send` gets each operation, and null for a cancel. Its result arrives on the stream. */
function sdk(send: (body: any, id: number) => unknown | Promise<unknown>, protocol = "ko:", prelude = "", globals = {}) {
  let parse: (text: string) => unknown;
  let source: Source;
  class Source extends EventTarget {
    onerror?: () => void;
    constructor(url: string) {
      super();
      assert.equal(url, `${pageToolsPath}?o=document&b=current`);
      source = this;
      setImmediate(() => this.emit("open", { watches: [], transactions: [] }));
    }
    emit(type: string, data: unknown) { this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) })); }
    close() {}
  }
  const fetch = async (path: string, init: RequestInit) => {
    assert.equal(path, pageToolsPath);
    assert.equal(init.redirect, "error");
    assert.equal(init.mode, "same-origin");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("x-app-build"), "current");
    assert.equal(headers.get("x-app-tools-owner"), "document");
    let ends = false;
    for (const { id, ...operation } of JSON.parse(init.body as string)) {
      if (operation.cancel) { send(null, id); continue; }
      const answer = send(operation, id);
      ends ||= answer === cut;
      if (answer === cut) continue;
      void Promise.resolve(answer).then(reply => setImmediate(() => source.emit("message",
        reply && typeof reply === "object" && "error" in reply ? { id, ...reply } : { id, reply })));
    }
    return { status: 200, headers: new Headers({ "content-type": "application/json" }),
      json: async () => ends ? parse("") : null };
  };
  const context = { fetch, EventSource: Source, location: { protocol }, AbortController, AbortSignal, TextEncoder, setTimeout, clearTimeout,
    __APP_BUILD__: "current", __APP_TOOLS_OWNER__: "document", ...globals };
  const initialized = runInNewContext(`${prelude}\n${bundled.outputFiles![0]!.text}\n({ tools, parse: JSON.parse })`, context) as {
    tools: typeof import("./page-client.ts"); parse: (text: string) => unknown;
  };
  parse = initialized.parse;
  return initialized.tools;
}

const negZero = { type: "real", value: "8000000000000000" };
const executed = { type: "executed", result: { columns: ["n"], rows: [[negZero]], row_count: "1" } };

test("browser SDK accepts plain arguments with the native function text of WebKit", { timeout: 5000 }, async () => {
  const webkit = `{
    const { toString } = Function.prototype;
    Function.prototype.toString = function () {
      return Reflect.apply(toString, this, []).replace("{ [native code] }", "{\\n    [native code]\\n}");
    };
  }`;
  const tools = sdk(body => {
    assert.deepEqual(JSON.parse(body.op.args), { title: "Milk", tags: ["shop"], dueTo: null });
    return { type: "called", result: "{}" };
  }, "ko:", webkit);
  await tools.call("todo.add", { title: "Milk", tags: ["shop"], dueTo: null });
});

test("isolated browser SDK keeps SQL bit patterns and authoritative results through concurrent cancellation", { timeout: 5000 }, async () => {
  const started = Promise.withResolvers<number>();
  const cancel = Promise.withResolvers<number>();
  const reply = Promise.withResolvers<unknown>();
  let executes = 0;
  const tools = sdk((body, id) => {
    if (body === null) { cancel.resolve(id); return null; }
    assert.equal(body.lane, "data");
    assert.equal(body.op.type, "execute");
    assert.deepEqual(body.op.statement.params, [negZero]);
    executes++;
    started.resolve(id);
    return reply.promise;
  });
  const abort = new AbortController();
  const pending = tools.execute("SELECT ? AS n", [-0], { signal: abort.signal });
  try {
    const id = await started.promise;
    abort.abort();
    assert.equal(await cancel.promise, id);
    reply.resolve(executed);
    assert.equal(Object.is((await pending).rows[0]!.n, -0), true);
    assert.equal(executes, 1);
    await assert.rejects(tools.execute("SELECT ?", [NaN]), /must be finite/);
    await assert.rejects(tools.executeBatch(Array.from({ length: 10 }, () => ({ sql: "SELECT ?", params: ["é".repeat(55_000)] }))), { kind: "invalid" });
    assert.deepEqual(Object.keys(tools).sort(), ["DataWatchError", "call", "client", "describe", "describeTable", "execute", "executeBatch", "newId", "search", "tables", "transact", "watch"]);
  } finally { reply.resolve(executed); }
});

test("browser SDK performs lazy watches and transaction callbacks without exposing handles; no loopback fallback", { timeout: 5000 }, async () => {
  const ops: string[] = [];
  const tx = "c".repeat(32);
  const tools = sdk(body => {
    const { type } = body.op;
    ops.push(type);
    switch (type) {
      case "begin": return { type: "begun", tx };
      case "commit": assert.equal(body.op.tx, tx); return { type: "committed" };
      case "rollback": assert.equal(body.op.tx, tx); return { type: "rolled_back" };
      case "execute": assert.equal(body.tx, tx); return executed;
      case "watch": return { type: "reset", version: "1", watch: "1", columns: ["n"], items: [{ key: "1", row: [negZero] }] };
      case "unwatch": return { type: "unwatched", watch: "1" };
      case "call": assert.equal(body.op.name, "worker.run"); return { type: "called", result: "42" };
      case "search": return { type: "found", tools: [{ name: "worker.run", description: "Run the task" }] };
      case "describe": return { type: "described", contract: { name: "worker.run", description: "Run the task",
        input: '{"type":"object"}', output: '{"type":"integer"}' } };
      default: assert.fail(type);
    }
  });
  await tools.watch("SELECT 1").close();
  assert.deepEqual(ops, []);
  const iterator = tools.watch("SELECT 1")[Symbol.asyncIterator]();
  assert.equal(Object.is((await iterator.next()).value[0].n, -0), true);
  await iterator.return!();
  let retained: Parameters<Parameters<typeof tools.transact>[0]>[0] | undefined;
  assert.equal(await tools.transact(async handle => {
    retained = handle;
    assert.equal(Object.is((await handle.execute("SELECT 1")).rows[0]!.n, -0), true);
    return handle.call("worker.run", Object.create(null));
  }), 42);
  await assert.rejects(retained!.execute("SELECT 1"), /callback has returned/);
  await assert.rejects(tools.transact(async () => { throw new Error("callback failed"); }), /callback failed/);
  assert.equal((await tools.search("run"))[0]!.name, "worker.run");
  const { output } = await tools.describe("worker.run");
  assert.equal(JSON.stringify(output), '{"type":"integer"}');
  assert.deepEqual(ops, ["watch", "unwatch", "begin", "execute", "call", "commit", "begin", "rollback", "search", "describe"]);
  const browser = sdk(() => assert.fail("Loopback must not run tools"), "http:");
  await assert.rejects(browser.execute("SELECT 1"), { kind: "unavailable" });
});

test("a failed call in a page throws the text of the tool", { timeout: 5000 }, async () => {
  const tools = sdk(body => ({ type: "failed", kind: body.op.name === "todo.add" ? "invalid_arguments" : "failed", message: "No such item." }));
  await assert.rejects(tools.call("todo.add", {}), { message: "No such item.", kind: "invalid" });
  await assert.rejects(tools.call("todo.complete", {}), { message: "No such item.", kind: "failed" });
});

const answers = (body: any) => ({ begin: { type: "begun", tx: "c".repeat(32) }, commit: { type: "committed" },
  rollback: { type: "rolled_back" }, execute: executed, execute_batch: { type: "batch", results: [executed.result] },
  call: { type: "called", result: "1" } } as Record<string, unknown>)[body.op.type];

test("the outer functions of a page refuse work before the first await of a transact() callback", { timeout: 5000 }, async () => {
  const sent: string[] = [];
  const tools = sdk(body => { sent.push(body.op.type); return answers(body); });
  const outer = tools.client<any>("worker");
  const later = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const open = tools.transact(async () => {
    const refused = [
      assert.rejects(tools.execute("SELECT 1"), { message: "Use tx.execute inside transact()." }),
      assert.rejects(tools.executeBatch([{ sql: "SELECT 1" }]), { message: "Use tx.execute for each statement inside transact()." }),
      assert.rejects(tools.call("worker.run", {}), { message: "Use tx.call inside transact()." }),
      assert.rejects(outer.run(), { message: "Use tx.client inside transact()." }),
      assert.rejects(tools.client<any>("worker").run(), { message: "Use tx.client inside transact()." }),
      assert.rejects(tools.transact(async () => {}), { message: /Do not nest transact/ }),
    ];
    assert.throws(() => tools.watch("SELECT 1"), { message: "Start a watch outside of transact()." });
    entered.resolve();
    await Promise.all(refused);
    await later.promise;
  });
  await entered.promise;
  // Other code of the page, while the transaction is open.
  await tools.execute("SELECT 1");
  await tools.executeBatch([{ sql: "SELECT 1" }]);
  await tools.call("worker.run", {});
  await outer.run();
  tools.watch("SELECT 1");
  await tools.transact(async () => {});
  later.resolve();
  await open;
  await assert.rejects(tools.transact(() => { throw new Error("at once"); }), /at once/);
  await tools.execute("SELECT 1");
});

test("an expired transaction names a call outside of it which waited for its lock", { timeout: 5000 }, async () => {
  const more = "A call outside of the transaction waited for its lock: use tx.execute inside transact().";
  const clock = { now: 0 };
  const tools = sdk(body => {
    if (body.op.type === "commit") return { error: "expired" };
    if (body.op.type === "execute") clock.now += Number(body.op.statement.sql.slice("SELECT ".length));
    return answers(body);
  }, "ko:", "Date.now = () => clock.now;", { clock });
  const expired = async (sql: string | undefined) => {
    const entered = Promise.withResolvers<void>(), leave = Promise.withResolvers<void>();
    const open = tools.transact(async () => { entered.resolve(); await leave.promise; });
    await entered.promise;
    if (sql) await tools.execute(sql);
    leave.resolve();
    return open.then(() => assert.fail("committed"), (error: Error & { kind: string }) => {
      assert.equal(error.kind, "expired");
      return error.message;
    });
  };
  const text = await expired(undefined);
  assert.doesNotMatch(text, /outside of the transaction waited/);
  assert.equal(await expired("SELECT 50"), text);
  assert.equal(await expired("SELECT 10000"), `${text} ${more}`);
  // A call which ended before the transaction began.
  await tools.execute("SELECT 20000");
  assert.equal(await expired(undefined), text);
});

test("a readOnly transaction, and one which answered after a slow call, do not blame that call", { timeout: 5000 }, async () => {
  const clock = { now: 0 };
  const tools = sdk(body => {
    if (body.op.type === "commit") return { error: "expired" };
    if (body.op.type === "execute" && !body.tx) clock.now += 10_000;
    return answers(body);
  }, "ko:", "Date.now = () => clock.now;", { clock });
  for (const readOnly of [true, false]) {
    const entered = Promise.withResolvers<void>(), leave = Promise.withResolvers<void>();
    const open = tools.transact(async tx => {
      entered.resolve();
      await leave.promise;
      if (!readOnly) await tx.execute("SELECT 1");
    }, { readOnly });
    await entered.promise;
    await tools.execute("SELECT 1");
    leave.resolve();
    await assert.rejects(open, (error: Error) => !error.message.includes("outside of the transaction waited"));
  }
});

test("the page bundle has no node: import", async () => {
  const { metafile } = await build({ entryPoints: [new URL("./page-client.ts", import.meta.url).pathname],
    bundle: true, write: false, metafile: true, platform: "node", format: "esm" });
  const imports = Object.values(metafile.inputs).flatMap(input => input.imports.map(entry => entry.path));
  assert.deepEqual(imports.filter(path => path.startsWith("node:")), []);
});

test("a reply body which ends early is unknown for a decisive operation", async () => {
  const tools = () => sdk(() => cut);
  await assert.rejects(tools().execute("x"), { kind: "unknown_outcome" });
  await assert.rejects(tools().search(), { kind: "unavailable" });
});

test("the end of one page transaction does not hold back the end of another", { timeout: 2000 }, async () => {
  const held = Promise.withResolvers<() => void>();
  let begun = 0;
  const tools = sdk(body => {
    if (body.op.type === "begin") return { type: "begun", tx: String(++begun).repeat(32) };
    if (body.op.tx !== "1".repeat(32)) return { type: "committed" };
    const reply = Promise.withResolvers<unknown>();
    held.resolve(() => reply.resolve({ type: "committed" }));
    return reply.promise;
  });
  const first = tools.transact(async () => 1);
  const release = await held.promise;
  assert.equal(await tools.transact(async () => 2), 2);
  release();
  assert.equal(await first, 1);
});

test("four waiting page operations do not make a transaction's statements busy", { timeout: 2000 }, async () => {
  const sent: string[] = [];
  const tools = sdk(body => {
    sent.push(body.lane === "transaction" ? body.op.type : body.tx ? "statement" : "other");
    if (body.lane === "transaction") return body.op.type === "begin" ? { type: "begun", tx: "a".repeat(32) } : { type: "committed" };
    return body.tx ? executed : new Promise(() => {});
  });
  await tools.transact(async tx => {
    // After the first await, the outer calls are not refused.
    await null;
    for (let n = 0; n < 4; n++) void tools.execute("SELECT 1");
    await Promise.all(Array.from({ length: 6 }, () => tx.execute("SELECT 1")));
  });
  assert.deepEqual(sent, ["begin", ...Array(4).fill("other"), ...Array(6).fill("statement"), "commit"]);
});
