import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { pageToolsPath } from "./page-entry.ts";

const bundled = await build({ entryPoints: [new URL("./page-client.ts", import.meta.url).pathname],
  bundle: true, write: false, format: "iife", globalName: "tools", platform: "browser" });

function sdk(send: (body: any, id: string) => unknown | Promise<unknown>, protocol = "ko:", prelude = "") {
  let parse: (text: string) => unknown;
  const fetch = async (path: string, init: RequestInit) => {
    assert.equal(path, pageToolsPath);
    assert.equal(init.redirect, "error");
    assert.equal(init.mode, "same-origin");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("x-app-build"), "current");
    assert.equal(headers.get("x-app-tools-owner"), "document");
    const answer = await send(JSON.parse(init.body as string), headers.get("x-app-tools-id")!);
    return { status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => parse(JSON.stringify(answer)) };
  };
  const context = { fetch, location: { protocol }, AbortController, AbortSignal, TextEncoder,
    __APP_BUILD__: "current", __APP_TOOLS_OWNER__: "document" };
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
  const started = Promise.withResolvers<string>();
  const cancel = Promise.withResolvers<string>();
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

test("the page bundle has no node: import", async () => {
  const { metafile } = await build({ entryPoints: [new URL("./page-client.ts", import.meta.url).pathname],
    bundle: true, write: false, metafile: true, platform: "node", format: "esm" });
  const imports = Object.values(metafile.inputs).flatMap(input => input.imports.map(entry => entry.path));
  assert.deepEqual(imports.filter(path => path.startsWith("node:")), []);
});

test("a reply body which ends early is unknown for a decisive operation", async () => {
  const cut = (protocol: string) => sdk(() => undefined, protocol);
  await assert.rejects(cut("ko:").execute("x"), { kind: "unknown_outcome" });
  await assert.rejects(cut("ko:").search(), { kind: "unavailable" });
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
    for (let n = 0; n < 4; n++) void tools.execute("SELECT 1");
    await Promise.all(Array.from({ length: 6 }, () => tx.execute("SELECT 1")));
  });
  assert.deepEqual(sent, ["begin", ...Array(4).fill("other"), ...Array(6).fill("statement"), "commit"]);
});
