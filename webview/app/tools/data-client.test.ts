import { UnsafeIntegerError } from "./data-values.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { dataAccess } from "./data-access.ts";
import { dataClient, type DataPort, type SqlScalar, type SqlStatement } from "./data-client.ts";
import { MAX_PARAMS, type DataOperation, type DataResult } from "./data-wire.ts";
import { id, nullable, num, obj, opt } from "./definitions.ts";

type Reset = Extract<DataResult, { type: "reset" }>;
const reset: Reset = { type: "reset", watch: "1", version: "1", columns: ["n"],
  items: [{ key: "1", row: [{ type: "integer", value: "1" }] }] };

function recorded(request: DataPort["request"]) {
  const lifetime = new AbortController();
  const calls: DataOperation[] = [];
  const port: DataPort = { signal: lifetime.signal, request(op, signal) {
    calls.push(op);
    return request(op, signal);
  } };
  return { port, calls, lifetime };
}

function fake(request: DataPort["request"]) {
  const { port, calls, lifetime } = recorded(request);
  return { client: dataClient(port), calls, lifetime };
}

test("maps SQL scalars without rounding and validates batch correspondence", async () => {
  const { client, calls } = fake(async op => {
    if (op.type === "execute_batch") return { type: "batch", results: [{ columns: [], rows: [], row_count: "0" }] };
    return { type: "executed", result: { columns: ["__proto__", "big"], rows: [[
      { type: "real", value: "8000000000000000" }, { type: "real", value: "4415af1d78b58c40" },
    ]], row_count: "1" } };
  });
  const service = { ...client };
  const result = await service.execute("select", [null, true, "one", 1, 0.5, -0]);
  assert.deepEqual(calls, [{ type: "execute", statement: { sql: "select", params: [
    { type: "null" }, { type: "bool", value: true }, { type: "text", value: "one" },
    { type: "integer", value: "1" }, { type: "real", value: "3fe0000000000000" },
    { type: "real", value: "8000000000000000" },
  ] } }]);
  assert.deepEqual(result, { columns: ["__proto__", "big"], rows: [{ ["__proto__"]: -0, big: 1e20 }], rowCount: 1 });
  // Not an UnsafeIntegerError, which says that the statement ran.
  for (const number of [NaN, Infinity, -Infinity]) await assert.rejects(service.execute("select", [number]),
    error => error instanceof RangeError && !(error instanceof UnsafeIntegerError));
  assert.equal(calls.length, 1);
  await service.execute("select", [2 ** 53, 1e300]);
  assert.deepEqual(calls[1], { type: "execute", statement: { sql: "select", params: [
    { type: "real", value: "4340000000000000" }, { type: "real", value: "7e37e43c8800759c" },
  ] } });
  await assert.rejects(service.executeBatch([{ sql: "select" }, { sql: "update" }]), /Invalid batch reply/);
});

test("sends a number outside the safe integer range as a real with its bits", async () => {
  const { client, calls } = fake(async () => ({ type: "executed", result: { columns: [], rows: [], row_count: "0" } }));
  await client.execute("insert", [Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, 2 ** 53, -(2 ** 53), 1e20, Number.MAX_VALUE]);
  assert.deepEqual(calls, [{ type: "execute", statement: { sql: "insert", params: [
    { type: "integer", value: "9007199254740991" }, { type: "integer", value: "-9007199254740991" },
    { type: "real", value: "4340000000000000" }, { type: "real", value: "c340000000000000" },
    { type: "real", value: "4415af1d78b58c40" }, { type: "real", value: "7fefffffffffffff" },
  ] } }]);
});

test("rejects oversized, sparse and null inputs before dispatch", async () => {
  const { client, calls } = fake(async () => { throw new Error("Unexpected dispatch"); });
  const params = new Array<SqlScalar>(MAX_PARAMS + 1);
  Object.defineProperty(params, 0, { get() { throw new Error("Unexpected read"); } });
  await assert.rejects(client.execute("select", params), TypeError);
  await assert.rejects(client.execute("select", new Array<SqlScalar>(1)), TypeError);
  await assert.rejects(client.executeBatch(new Array<SqlStatement>(1)), TypeError);
  await assert.rejects(client.execute("select", null as unknown as SqlScalar[]), TypeError);
  assert.equal(calls.length, 0);
});

test("a batch too large to send fails with its size and the limit", async () => {
  const { client, calls } = fake(async op => ({ type: "batch",
    results: op.type === "execute_batch" ? op.statements.map(() => ({ columns: [], rows: [], row_count: "0" })) : [] }));
  const many = (count: number, sql: string, params: readonly SqlScalar[] = []) =>
    client.executeBatch(Array.from({ length: count }, () => ({ sql, params })));
  assert.equal((await many(1000, "select")).length, 1000);
  await assert.rejects(many(10, "select ?", ["x".repeat(953_000)]),
    { kind: "invalid", message: "the batch has 9.1 MiB; the limit is 8 MiB. Split it." });
  // Each control character is six bytes of JSON.
  await assert.rejects(many(3, "select ?", ["\0".repeat(950_000)]),
    { kind: "invalid", message: "the batch has 16.4 MiB as a message; the limit is 15.9 MiB. Split it." });
  assert.equal(calls.length, 1);
  assert.equal((await many(1, "select")).length, 1);
});

test("rejects unsafe integer outputs and affected counts", async () => {
  const { client } = fake(async op => ({ type: "executed", result:
    op.type === "execute" && op.statement.sql === "select" ? {
      columns: ["n"], rows: [[{ type: "integer", value: "-9007199254740993" }]], row_count: "1",
    } : { columns: [], rows: [], row_count: "9007199254740992" },
  }));
  await assert.rejects(client.execute("select"), RangeError);
  await assert.rejects(client.execute("update"), RangeError);
});

test("preserves known outcomes and does not replay dispatched writes", async () => {
  const failure = new Error("unknown_outcome");
  for (const outcome of [undefined, failure]) {
    const abort = new AbortController();
    const { client, calls } = fake(async () => {
      abort.abort();
      if (outcome) throw outcome;
      return { type: "defined" };
    });
    const promise = client.define("table", obj({ id: id("table") }), { signal: abort.signal });
    if (outcome) await assert.rejects(promise, error => error === failure);
    else await promise;
    assert.deepEqual(calls.map(op => op.type), ["define"]);
  }
});

test("renews only for demand and applies suppressed identities before the next request", async () => {
  const replies: DataResult[] = [reset, { type: "idle", watch: "1", version: "1" }, {
    type: "patch", watch: "1", from: "1", to: "2", remove: ["1"], put: [{ ...reset.items[0]!, key: "2" }],
  }, { type: "patch", watch: "1", from: "2", to: "3", remove: ["2"], put: [] }];
  const { client, calls } = fake(async op => op.type === "unwatch" ? { type: "unwatched", watch: op.watch } : replies.shift()!);
  const watch = client.watch<{ n: number }>("select");
  const iterator = watch[Symbol.asyncIterator]();
  assert.equal(watch[Symbol.asyncIterator](), iterator);
  assert.equal(calls.length, 0);
  assert.deepEqual(await iterator.next(), { done: false, value: [{ n: 1 }] });
  assert.deepEqual(calls.map(op => op.type), ["watch"]);
  assert.deepEqual(await iterator.next(), { done: false, value: [] });
  assert.deepEqual(calls.slice(1), [
    { type: "next", watch: "1", after: "1" }, { type: "next", watch: "1", after: "1" },
    { type: "next", watch: "1", after: "2" },
  ]);
  const closed = watch.close();
  assert.equal(watch.close(), closed);
  await iterator.return!();
  assert.deepEqual(calls.slice(4), [{ type: "unwatch", watch: "1" }]);
});

test("requests one reset without a version and closes if recovery does not return a valid reset", async () => {
  const gap = { type: "idle", watch: "1", version: "2" } satisfies DataResult;
  for (const recovery of [gap, { ...reset, version: "2", items: [] }]) {
    const replies: DataResult[] = [reset, gap, recovery];
    const { client, calls } = fake(async op => op.type === "unwatch" ? { type: "unwatched", watch: op.watch } : replies.shift()!);
    const watch = client.watch("select");
    const iterator = watch[Symbol.asyncIterator]();
    await iterator.next();
    if (recovery.type === "idle") await assert.rejects(iterator.next(), { code: "reset" });
    else assert.deepEqual(await iterator.next(), { done: false, value: [] });
    await watch.close();
    assert.deepEqual(calls.slice(1), [
      { type: "next", watch: "1", after: "1" }, { type: "next", watch: "1" }, { type: "unwatch", watch: "1" },
    ]);
  }
});

test("claims a reset token before rejecting an unsafe integer", async () => {
  const { client, calls } = fake(async op => op.type === "watch" ? {
    ...reset, items: [{ key: "1", row: [{ type: "integer", value: "9007199254740993" }] }],
  } : { type: "unwatched", watch: "1" });
  const watch = client.watch("select");
  await assert.rejects(watch[Symbol.asyncIterator]().next(), RangeError);
  await watch.close();
  assert.deepEqual(calls.slice(1), [{ type: "unwatch", watch: "1" }]);
});

test("does not claim an invalid initial token", async () => {
  const { client, calls } = fake(async () => ({ ...reset, watch: "0" }));
  const watch = client.watch("select");
  await assert.rejects(watch[Symbol.asyncIterator]().next(), { code: "reset" });
  await watch.close();
  assert.deepEqual(calls.map(op => op.type), ["watch"]);
});

test("rejects a reset that rolls the current version back", async () => {
  const replies: DataResult[] = [{ ...reset, version: "10" }, { ...reset, version: "9", items: [] }];
  const { client, calls } = fake(async op => op.type === "unwatch" ? { type: "unwatched", watch: op.watch } : replies.shift()!);
  const watch = client.watch("select");
  const iterator = watch[Symbol.asyncIterator]();
  await iterator.next();
  await assert.rejects(iterator.next(), { code: "reset" });
  await watch.close();
  assert.deepEqual(calls.map(op => op.type), ["watch", "next", "unwatch"]);
});

test("an unsafe patch integer closes the watch without repair or partial output", async () => {
  const replies: DataResult[] = [reset, { type: "patch", watch: "1", from: "1", to: "2", remove: ["1"],
    put: [{ key: "2", row: [{ type: "integer", value: "9223372036854775807" }] }] }];
  const { client, calls } = fake(async op => op.type === "unwatch" ? { type: "unwatched", watch: op.watch } : replies.shift()!);
  const watch = client.watch("select");
  const iterator = watch[Symbol.asyncIterator]();
  const initial = await iterator.next();
  await assert.rejects(iterator.next(), RangeError);
  assert.deepEqual(initial, { done: false, value: [{ n: 1 }] });
  await watch.close();
  assert.deepEqual(calls.map(op => op.type), ["watch", "next", "unwatch"]);
});

test("fences an aborted start, cleaning up a token handed to the adapter", async () => {
  const dispatched = Promise.withResolvers<AbortSignal>();
  const reply = Promise.withResolvers<DataResult>();
  const { client, calls, lifetime } = fake(async (op, signal) => {
    assert.ok(signal);
    if (op.type === "watch") {
      dispatched.resolve(signal);
      return reply.promise;
    }
    assert.equal(signal.aborted, false);
    return { type: "unwatched", watch: "1" };
  });
  await client.watch("unused").close();
  const watch = client.watch("select");
  const iterator = watch[Symbol.asyncIterator]();
  const pending = iterator.next();
  const signal = await dispatched.promise;
  await assert.rejects(iterator.next(), /pending demand/);
  lifetime.abort();
  assert.equal(signal.aborted, true);
  const closing = watch.close();
  reply.resolve(reset);
  await assert.rejects(pending, { name: "AbortError" });
  await closing;
  assert.deepEqual(calls.map(op => op.type), ["watch", "unwatch"]);
});

test("returns during a pending next without publishing a stale update", async () => {
  const reply = Promise.withResolvers<DataResult>();
  const { client, calls } = fake(async op => {
    if (op.type === "watch") return { ...reset, items: [] };
    if (op.type === "next") return reply.promise;
    return { type: "unwatched", watch: "1" };
  });
  const watch = client.watch("select");
  const iterator = watch[Symbol.asyncIterator]();
  assert.deepEqual(await iterator.next(), { done: false, value: [] });
  const pending = iterator.next();
  await iterator.return!();
  reply.resolve({ ...reset, version: "2" });
  assert.deepEqual(await pending, { done: true, value: undefined });
  await watch.close();
  assert.deepEqual(calls.map(op => op.type), ["watch", "next", "unwatch"]);
});

test("failed cleanup is sanitized, not retried, and retains a live slot", async () => {
  for (const reject of [true, false]) {
    const caller = new AbortController();
    let nextToken = 0;
    const { port, calls } = recorded(async (op, signal) => {
      if (op.type === "watch") return { ...reset, watch: String(++nextToken) };
      assert.equal(op.type, "unwatch");
      assert.ok(signal);
      assert.notEqual(signal, caller.signal);
      assert.equal(signal.aborted, false);
      if (op.watch !== "1") return { type: "unwatched", watch: op.watch };
      if (reject) throw new Error("Private transport text.");
      return { type: "unwatched", watch: "99" };
    });
    const client = dataAccess(port, 3);
    const first = client.watch("select", [], { signal: caller.signal });
    const iterator = first[Symbol.asyncIterator]();
    await iterator.next();
    caller.abort();
    const closing = first.close();
    await assert.rejects(closing, error => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Data watch cleanup failed.");
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(first.close(), closing);
    const others = Array.from({ length: 2 }, () => client.watch("select"));
    await Promise.all(others.map(watch => watch[Symbol.asyncIterator]().next()));
    await assert.rejects(client.watch("overflow")[Symbol.asyncIterator]().next(), /Too many/);
    await Promise.all(others.map(watch => watch.close()));
    assert.equal(calls.filter(op => op.type === "unwatch" && op.watch === "1").length, 1);
    assert.equal(calls.filter(op => op.type === "watch").length, 3);
  }
});

test("limits starting watches and releases a slot on teardown", async () => {
  const reply = Promise.withResolvers<DataResult>();
  const { port, calls } = recorded(async op => op.type === "watch" ? reply.promise : { type: "unwatched", watch: "1" });
  const client = dataAccess(port, 3);
  const watches = Array.from({ length: 3 }, () => client.watch("select"));
  const pending = watches.map(watch => watch[Symbol.asyncIterator]().next());
  await assert.rejects(client.watch("overflow")[Symbol.asyncIterator]().next(), /Too many/);
  assert.equal(calls.length, 3);
  const closing = watches[0]!.close();
  reply.resolve(reset);
  assert.deepEqual(await pending[0], { done: true, value: undefined });
  await Promise.all(pending);
  await closing;
  const extra = client.watch("extra");
  await extra[Symbol.asyncIterator]().next();
  await Promise.all([...watches, extra].map(watch => watch.close()));
});

test("sends number columns from the schema builders as they are", async () => {
  const { client, calls } = fake(async () => ({ type: "defined" }));
  await client.define("t", obj({ id: id("t"), a: num(), b: opt(num()), c: nullable(num()), d: opt(nullable(num())) }));
  await client.define("h", { type: "object", properties: { id: id("h"), e: { anyOf: [{ type: "null" }, { type: "number" }] } },
    required: ["id", "e"], additionalProperties: false });
  const number = { type: "number" };
  const rowId = (table: string) => JSON.parse(JSON.stringify(id(table)));
  const either = { anyOf: [number, { type: "null" }] };
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ type: "define", definition: { name: "t", schema: {
    type: "object", properties: { id: rowId("t"), a: number, b: number, c: either, d: either },
    required: ["id", "a", "c"], additionalProperties: false,
  } } }, { type: "define", definition: { name: "h", schema: {
    type: "object", properties: { id: rowId("h"), e: either },
    required: ["id", "e"], additionalProperties: false,
  } } }]);
});

test("returns real and negative integer cells as numbers", async () => {
  const cells = [{ type: "real", value: "3ff0000000000000" }, { type: "real", value: "3ff8000000000000" },
    { type: "integer", value: "-3" }] as const;
  const columns = ["one", "half", "negative"];
  const { client } = fake(async op => {
    if (op.type === "execute") return { type: "executed", result: { columns, rows: [[...cells]], row_count: "1" } };
    if (op.type === "watch") return { type: "reset", watch: "1", version: "1", columns, items: [{ key: "1", row: [...cells] }] };
    return { type: "unwatched", watch: "1" };
  });
  const expected = { one: 1, half: 1.5, negative: -3 };
  assert.deepEqual((await client.execute("select")).rows, [expected]);
  const watch = client.watch("select");
  assert.deepEqual(await watch[Symbol.asyncIterator]().next(), { done: false, value: [expected] });
  await watch.close();
});

test("define refuses an option that it does not know before it sends", async () => {
  const client = dataClient({ signal: new AbortController().signal, request: () => assert.fail("sent") });
  await assert.rejects(client.define("table", obj({ id: id("table") }), { index: [["id"]] } as never),
    { name: "TypeError", message: 'Unknown define option "index". The options are signal, indexes, unique.' });
});
