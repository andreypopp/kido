import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { authenticatedService } from "./client.ts";
import { obj, str, tool, type CallContext, type ClientOf } from "./definitions.ts";
import type { DataOperation, DataResult } from "./data-wire.ts";
import type { InvokeEvent, InvokeOperation, InvokeOutcome } from "./invoke-wire.ts";
import type { TxHandle, TxOperation } from "./transaction-wire.ts";
import type { Service } from "./wire.ts";

const id = (n: number) => n.toString(16).padStart(32, "0");
const planner = { id: "00000000-0000-4000-8000-000000000001", name: "planner" };
const todo = { id: "00000000-0000-4000-8000-000000000002", name: "todo" };
const calendar = { id: "00000000-0000-4000-8000-000000000003", name: "calendar" };
type Returned = Extract<InvokeOperation, { type: "return" }>["outcome"];

function fixture(identity: Service, tx = id(100), route?: (op: Extract<InvokeOperation, { type: "call" }>, tx?: TxHandle) => Promise<InvokeOutcome>,
  observeTransaction?: (op: TxOperation) => void) {
  const scope = new AbortController();
  const closed = Promise.withResolvers<void>();
  let receive!: (event: InvokeEvent, tx?: TxHandle) => void;
  const sql: { op: DataOperation; tx?: TxHandle }[] = [];
  const entries: (TxOperation | InvokeOperation)[] = [];
  const returns = new Map<string, (outcome: Returned) => void>();
  let next = 0;
  let begins = 0;
  const service = authenticatedService({
    signal: scope.signal, closed: closed.promise,
    async close() { scope.abort(); closed.resolve(); },
    bindEvents(fn) { receive = fn; },
    async request(op) { return op.type === "ready" ? { type: "ready", id: 1 } : { type: "services", id: 1, rows: [] }; },
    async data(op, signal, tx): Promise<DataResult> {
      signal?.throwIfAborted();
      if (op.type === "tables") return { type: "tables", tables: [] };
      sql.push({ op, tx });
      assert.equal(op.type, "execute");
      return { type: "executed", result: { columns: ["n"], rows: [[{ type: "integer", value: "1" }]], row_count: "1" } };
    },
    async invoke(op, signal, tx) {
      signal?.throwIfAborted();
      entries.push(op);
      if (op.type !== "call") assert.equal(tx, undefined);
      switch (op.type) {
        case "register": return { type: "registered" };
        case "search": return { type: "found", tools: [] };
        case "describe": return { type: "described", contract: { name: op.name, description: "Return identity.", input: "{}", output: "{}" } };
        case "return": returns.get(op.invocation)?.(op.outcome); return { type: "returned" };
        case "call": assert.ok(route); return route(op, tx);
      }
    },
    async transaction(op) {
      entries.push(op);
      observeTransaction?.(op);
      switch (op.type) {
        case "begin": return { type: "begun", tx: id(Number.parseInt(tx, 16) + begins++) };
        case "commit": return { type: "committed" };
        case "rollback": return { type: "rolled_back" };
      }
    },
  }, identity);
  const returned = Promise.withResolvers<Returned>();
  return { service, entries, sql, returned: returned.promise, dispatchReadOnly(caller: Service, name: string, tx: TxHandle) {
    const invocation = id(++next);
    returns.set(invocation, returned.resolve);
    receive({ type: "invoke", invocation, caller, name, args: "{}", read_only: true }, tx);
  }, dispatch(caller: Service, name: string, tx?: TxHandle) {
    const invocation = id(++next);
    const result = Promise.withResolvers<Returned>();
    returns.set(invocation, result.resolve);
    receive({ type: "invoke", invocation, caller, name, args: "{}" }, tx);
    return { invocation, result: result.promise, interrupt() { receive({ type: "interrupt", invocation }); } };
  } };
}

const contract = { description: "Return identity.", input: obj({}), output: str() };
const remoteTools = () => ({ add: tool({ ...contract, run: async () => "" }) });
type Remote = ReturnType<typeof remoteTools>;

test("service transaction carries fresh child frames and each call uses the sending service identity", { timeout: 2000 }, async () => {
  const root = id(100), child = id(101), grandchild = id(102);
  const leaf = fixture(calendar);
  const provider = fixture(todo, id(103), async (op, tx) => {
    assert.equal(op.name, "calendar.add");
    assert.equal(tx, child);
    const outcome = await leaf.dispatch(todo, "add", grandchild).result;
    assert.equal(outcome.type, "success");
    return { type: "called", result: outcome.result };
  });
  const consumer = fixture(planner, root, async (op, tx) => {
    assert.equal(op.name, "todo.add");
    assert.equal(tx, root);
    const outcome = await provider.dispatch(planner, "add", child).result;
    assert.equal(outcome.type, "success");
    return { type: "called", result: outcome.result };
  });
  const leafTools = { add: tool({ ...contract, async run(_args, ctx) {
    assert.deepEqual(ctx.caller, todo);
    assert.deepEqual((await ctx.execute<{ n: number }>("leaf")).rows, [{ n: 1 }]);
    return ctx.caller.id;
  } }) };
  let context!: CallContext;
  const providerTools = { add: tool({ ...contract, async run(_args, ctx) {
    context = ctx;
    assert.deepEqual(ctx.caller, planner);
    assert.equal(Object.hasOwn(ctx, "finish"), false);
    const remote = ctx.client<typeof leafTools>("calendar");
    assert.equal(await remote, remote);
    await ctx.transact(async tx => {
      assert.equal(tx.signal.aborted, false);
      await tx.execute("provider", [0.5]);
    });
    await ctx.search();
    assert.deepEqual(await ctx.tables(), []);
    await ctx.describe("calendar.add");
    return remote.add();
  } }) };
  try {
    await leaf.service.register(leafTools);
    await provider.service.register(providerTools);
    await leaf.service.ready();
    await provider.service.ready();
    const result = await consumer.service.transact(async tx => {
      assert.equal("tx" in tx, false);
      await tx.execute("consumer scoped", [true]);
      return tx.client<typeof providerTools>("todo").add();
    });
    assert.equal(result, todo.id);
    await consumer.service.execute("consumer direct", [null]);
    assert.deepEqual(consumer.sql, [
      { tx: root, op: { type: "execute", statement: { sql: "consumer scoped", params: [{ type: "bool", value: true }] } } },
      { tx: undefined, op: { type: "execute", statement: { sql: "consumer direct", params: [{ type: "null" }] } } },
    ]);
    assert.deepEqual(provider.sql, [{ tx: child, op: { type: "execute", statement: { sql: "provider", params: [{ type: "real", value: "3fe0000000000000" }] } } }]);
    assert.equal(leaf.sql[0]?.tx, grandchild);
    assert.deepEqual(consumer.entries.map(op => op.type), ["begin", "call", "commit"]);
    assert.deepEqual(provider.entries.map(op => op.type), ["register", "search", "describe", "call", "return"]);
    assert.deepEqual(leaf.entries.map(op => op.type), ["register", "return"]);
    assert.equal(context.signal.aborted, true);
    await assert.rejects(context.search());
    await assert.rejects(context.tables());
    await assert.rejects(context.describe("calendar.add"));
    await assert.rejects(context.client<typeof leafTools>("calendar").add());
  } finally {
    await Promise.all([leaf.service.close(), provider.service.close(), consumer.service.close()]);
  }
});

test("provider selects the transaction at dispatch, commits each callback, and rolls back interrupted work", { timeout: 2000 }, async () => {
  const handle = id(100);
  const running = Promise.withResolvers<AbortSignal>();
  const blocked = Promise.withResolvers<void>();
  const rolledBack = Promise.withResolvers<void>();
  let shouldInterrupt = false;
  let shouldInvalidate = false;
  const f = fixture(todo, handle, async (_op, tx) => {
    assert.equal(tx, undefined);
    return { type: "called", result: '"valid"' };
  }, op => {
    if (op.type === "rollback" && shouldInterrupt) rolledBack.resolve();
  });
  const tools = { add: tool({ ...contract, async run(_args, ctx): Promise<string> {
    const remote = ctx.client<typeof tools>("todo");
    const stale = await ctx.transact(async tx => {
      await tx.execute("callback");
      if (shouldInterrupt) {
        running.resolve(tx.signal);
        await blocked.promise;
      }
      return tx.client<typeof tools>("todo");
    });
    await assert.rejects(stale.add(), /transaction callback has returned/);
    await ctx.execute("after callback");
    const value: string = await remote.add();
    return shouldInvalidate ? 1 as unknown as string : value;
  } }) };
  try {
    await f.service.register(tools);
    await f.service.ready();
    const valid = f.dispatch(planner, "add");
    assert.deepEqual(await valid.result, { type: "success", result: '"valid"' });
    assert.deepEqual(f.entries.slice(1).map(op => op.type), ["begin", "commit", "call", "return"]);
    assert.deepEqual(f.entries[1], { type: "begin", invocation: valid.invocation });
    assert.deepEqual(f.sql.map(op => op.tx), [handle, undefined]);
    shouldInvalidate = true;
    const invalid = f.dispatch(planner, "add");
    assert.deepEqual(await invalid.result, { type: "failure", kind: "invalid_result", message: "Invalid tool result at /: expected string, got integer" });
    assert.deepEqual(f.entries.slice(5).map(op => op.type), ["begin", "commit", "call", "return"]);
    shouldInterrupt = true;
    const interrupted = f.dispatch(planner, "add");
    const signal = await running.promise;
    interrupted.interrupt();
    await rolledBack.promise;
    assert.ok(signal.aborted);
    blocked.resolve();
    await setImmediate();
    assert.deepEqual(f.entries.slice(9), [{ type: "begin", invocation: interrupted.invocation }, { type: "rollback", tx: id(102) }]);
  } finally {
    blocked.resolve();
    await f.service.close();
  }
});

test("outer objects refuse work inside a callback of a service, and only there", { timeout: 2000 }, async () => {
  const f = fixture(planner);
  const other = fixture(todo, id(200));
  const remote = f.service.client<Remote>("todo");
  const outer = (): [() => unknown, string][] => [
    [() => f.service.execute("x"), "Use tx.execute inside transact()."],
    [() => other.service.execute("x"), "Use tx.execute inside transact()."],
    [() => f.service.executeBatch([{ sql: "x" }]), "Use tx.execute for each statement inside transact()."],
    [() => f.service.call("todo.add", {}), "Use tx.call inside transact()."],
    [() => remote.add(), "Use tx.client inside transact()."],
    [() => f.service.client<Remote>("todo").add(), "Use tx.client inside transact()."],
    [() => f.service.transact(async () => {}), "Do not nest transact(). Use the tx of the outer callback."],
    [() => f.service.define("T", obj({})), "Do this before transact()."],
    [() => f.service.register({}), "Do this before transact()."],
  ];
  try {
    let inside!: () => Promise<void>;
    // Service modules can come from another JavaScript realm.
    const foreign = runInNewContext("(async work => { await null; await work(); })") as (work: () => Promise<void>) => Promise<void>;
    await f.service.transact(async tx => {
      inside = async () => {
        for (const [work, text] of outer()) await assert.rejects(async () => work(), { message: text });
        assert.throws(() => f.service.watch("x"), { message: "Start a watch outside of transact()." });
        await f.service.listServices();
        await tx.execute("inside");
      };
      await foreign(inside);
    });
    await f.service.execute("after");
    await f.service.transact(async () => { await setImmediate(); });
    assert.deepEqual(f.sql.map(op => op.tx !== undefined), [true, false]);
    assert.deepEqual(other.sql, []);
  } finally {
    await Promise.all([f.service.close(), other.service.close()]);
  }
});

test("a callback refuses the context, but not a handler which it calls in the same process", { timeout: 2000 }, async () => {
  const leaf = fixture(calendar);
  const root = id(100);
  const consumer = fixture(planner, root, async () => {
    const outcome = await leaf.dispatch(planner, "add", id(101)).result;
    assert.equal(outcome.type, "success");
    return { type: "called", result: outcome.result };
  });
  const provider = fixture(todo, id(103));
  const refused: string[] = [];
  const leafTools = { add: tool({ ...contract, async run(_args, ctx) {
    await ctx.execute("leaf");
    return "leaf";
  } }) };
  const providerTools = { add: tool({ ...contract, async run(_args, ctx) {
    const remote = ctx.client<typeof leafTools>("calendar");
    await ctx.transact(async () => {
      for (const work of [() => ctx.execute("x"), () => ctx.call("calendar.add", {}), () => remote.add(), () => ctx.transact(async () => {})]) {
        await assert.rejects(async () => work(), error => { refused.push((error as Error).message); return true; });
      }
    });
    await ctx.execute("after");
    return "done";
  } }) };
  try {
    await leaf.service.register(leafTools);
    await provider.service.register(providerTools);
    await leaf.service.ready();
    await provider.service.ready();
    assert.equal(await consumer.service.transact(tx => tx.client<typeof leafTools>("calendar").add()), "leaf");
    assert.equal((await provider.dispatch(planner, "add").result).type, "success");
    assert.deepEqual(refused, ["Use tx.execute inside transact().", "Use tx.call inside transact().",
      "Use tx.client inside transact().", "Do not nest transact(). Use the tx of the outer callback."]);
  } finally {
    await Promise.all([leaf.service.close(), consumer.service.close(), provider.service.close()]);
  }
});

test("each callback of a tool commits before it resolves, and a caught failure does not stop the next", { timeout: 2000 }, async () => {
  const provider = fixture(todo);
  const failure = new Error("Roll back.");
  const tools = { add: tool({ ...contract, async run(_args, ctx) {
    await assert.rejects(ctx.transact(async () => { throw failure; }), error => error === failure);
    await ctx.transact(async tx => { await tx.execute("one"); });
    assert.equal(provider.entries.at(-1)!.type, "commit");
    await ctx.transact(async tx => { await tx.execute("two"); });
    return 1 as unknown as string;
  } }) };
  try {
    await provider.service.register(tools);
    await provider.service.ready();
    assert.deepEqual(await provider.dispatch(planner, "add").result, { type: "failure", kind: "invalid_result", message: "Invalid tool result at /: expected string, got integer" });
    assert.deepEqual(provider.entries.slice(1).map(op => op.type), ["begin", "rollback", "begin", "commit", "begin", "commit", "return"]);
  } finally {
    await provider.service.close();
  }
});

test("in an inherited transaction a callback joins, and its error ends the tool", { timeout: 2000 }, async () => {
  const provider = fixture(todo);
  const tools = { add: tool({ ...contract, async run(_args, ctx) {
    await assert.rejects(ctx.transact(async () => { throw new Error("No savepoint."); }), /No savepoint/);
    return "caught";
  } }) };
  try {
    await provider.service.register(tools);
    await provider.service.ready();
    assert.equal((await provider.dispatch(planner, "add", id(50)).result).type, "failure");
    assert.deepEqual(provider.entries.slice(1).map(op => op.type), ["return"]);
  } finally {
    await provider.service.close();
  }
});

test("readOnly goes into the begin record, and a readOnly tool allows only readOnly callbacks", { timeout: 2000 }, async () => {
  const provider = fixture(todo);
  const nesting = "This transaction is readOnly. A nested transact() must also be readOnly.";
  const tools = { add: tool({ ...contract, async run(_args, ctx) {
    await assert.rejects(ctx.transact(async () => assert.fail("Work ran.")), { message: nesting });
    await ctx.transact(async tx => { await tx.execute("read"); }, { readOnly: true });
    return "ok";
  } }) };
  try {
    await provider.service.register(tools);
    await provider.service.ready();
    await provider.service.transact(async () => {}, { readOnly: true });
    assert.deepEqual(provider.entries.at(-2), { type: "begin", read_only: true });
    provider.dispatchReadOnly(planner, "add", id(50));
    await provider.returned;
    assert.deepEqual(provider.sql.map(op => op.tx), [id(50)]);
    assert.equal(provider.entries.at(-1)!.type, "return");
    assert.equal((provider.entries.at(-1) as Extract<InvokeOperation, { type: "return" }>).outcome.type, "success");
  } finally {
    await provider.service.close();
  }
});
