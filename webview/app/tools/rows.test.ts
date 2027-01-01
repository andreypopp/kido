import assert from "node:assert/strict";
import { test } from "node:test";
import { arr, bool, int, nullable, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { DataOperation, DataResult } from "./data-wire.ts";
import { refuseInside } from "./guard.ts";
import { nodeGuard } from "./node-guard.ts";
import { sourceRows } from "./rows.ts";

type Row = { id: string; text?: string };
type Sent = Extract<DataOperation, { type: "rows" }>;

function fixture({ ids = [] as string[], conflicts = 0, unique = false } = {}) {
  const controller = new AbortController();
  const log: string[] = [];
  let reads = 0;
  const port = {
    signal: controller.signal,
    async request(op: DataOperation, _signal?: AbortSignal, tx?: string): Promise<DataResult> {
      if (op.type === "execute") {
        const rows = reads++ % 2 ? [] : ids.map(id => [{ type: "text" as const, value: id }]);
        return { type: "executed", result: { columns: ["id"], rows, row_count: String(rows.length) } };
      }
      const { put, delete: gone } = (op as Sent).rows;
      log.push(`${tx ? "tx " : ""}-${gone.join()} +${put.map(row => (row[0] as { value: string }).value.slice(0, 2)).join()}`);
      if (conflicts > 0) { conflicts--; throw Object.assign(new Error("unique"), { kind: "conflict" }); }
      await new Promise(setImmediate);
      return { type: "rows" };
    },
  };
  const held = async (_signal: AbortSignal, work: (tx: never) => Promise<void>) => {
    log.push("begin");
    await work("tx" as never);
    log.push("commit");
  };
  const schema = obj({ id: str(), text: opt(str()) }) as never;
  const { open } = sourceRows(port, held, nodeGuard, "s");
  const rows = open({ name: "T", schema, unique, track: work => work() }, controller.signal).rows as import("./rows.ts").Rows<Row>;
  return { rows, log, controller };
}

test("put and delete of one message need no transaction, replace deletes first", async () => {
  const { rows, log } = fixture({ ids: ["a", "b"] });
  await rows.put({ id: "a" });
  await rows.delete("b");
  await rows.put([]);
  await rows.replace([{ id: "a", text: "x" }]);
  assert.deepEqual(log, ["- +a", "-b +", "begin", "tx -b +a", "commit"]);
});

test("rows which are larger than a message go in parts of one transaction, calls in their order", async () => {
  const { rows, log } = fixture();
  const large = (id: string) => ({ id, text: "x".repeat(9 << 20) });
  const first = rows.put([large("a"), large("b")]);
  const second = rows.put({ id: "c" });
  await Promise.all([first, second]);
  assert.deepEqual(log, ["begin", "tx - +a", "tx - +b", "commit", "- +c"]);
  await assert.rejects(rows.put({ id: "big", text: "x".repeat(16 << 20) }), /^TypeError: Table "T": row "big" is too large: 16\.0 MiB/);
});

test("a conflict with a unique index runs once more and deletes first", async () => {
  const one = fixture({ unique: true, conflicts: 1 });
  await one.rows.put([{ id: "a" }, { id: "b" }]);
  assert.deepEqual(one.log, ["- +a,b", "-a,b +a,b"]);
  const two = fixture({ unique: true, conflicts: 2 });
  await assert.rejects(two.rows.put({ id: "a" }), { message: "unique" });
  const none = fixture({ conflicts: 1 });
  await assert.rejects(none.rows.put({ id: "a" }), { message: "unique" });
  assert.deepEqual(none.log, ["- +a"]);
});

test("a wrong row names its id and field", async () => {
  const { rows, log } = fixture();
  await assert.rejects(rows.put({ id: "a", text: 1 } as never), /^TypeError: Table "T": row "a", field "text": /);
  await assert.rejects(rows.put({ id: "a", text: "\ud800" }), /row "a", field "text": a text has a lone surrogate/);
  await assert.rejects(rows.replace([{ id: "a" }, { id: "a" }]), { message: 'Table "T": two rows have the id "a".' });
  assert.deepEqual(log, []);
});

test("rows refuse a transact() callback and each call after or at the end of the source", async () => {
  const { rows, controller, log } = fixture();
  await nodeGuard.enter(async () => {
    await assert.rejects(rows.put({ id: "a" }), { message: "A source cannot write its rows inside transact()." });
  });
  const running = rows.put({ id: "a" });
  const waiting = rows.put({ id: "b" });
  await new Promise(setImmediate);
  controller.abort(new Error("stop"));
  await assert.rejects(running, { message: "stop" });
  await assert.rejects(waiting, { message: "stop" });
  await assert.rejects(rows.delete("a"), { message: "stop" });
  assert.deepEqual(log, ["- +a"]);
});

test("rows and ids are read at the call, and a wrong one only rejects", async () => {
  const { rows, log } = fixture();
  const batch = [{ id: "a" }];
  const ids = ["b"];
  const put = rows.put(batch);
  const gone = rows.delete(ids);
  batch.length = 0;
  ids.length = 0;
  await Promise.all([put, gone]);
  assert.deepEqual(log, ["- +a", "-b +"]);
  const wrong = rows.put({ id: 1 } as never);
  await assert.rejects(wrong, /^TypeError: Table "T": row at position 0, field "id": /);
  const long = "é".repeat(65 * 1024);
  await assert.rejects(rows.put({ id: long }), { message: `Table "T": row "${long.slice(0, 100)}": the id is larger than 128 KiB.` });
  await assert.rejects(rows.replace([{ id: long }]), /the id is larger than 128 KiB/);
});

test("a call after the source signal ended needs no await", async () => {
  const { rows, controller, log } = fixture();
  controller.abort(new Error("stop"));
  void rows.put({ id: "a" });
  void rows.delete("a");
  void rows.replace([]);
  // An unhandled rejection fails the test here.
  await new Promise(setImmediate);
  assert.deepEqual(log, []);
});

test("write() gets the rows in the form of put(), only for a filled table, without the database", async () => {
  const schema = obj({ id: str(), text: opt(str()), size: nullable(int()), tags: opt(arr(str())), done: bool(), at: num() });
  const port = { signal: new AbortController().signal, request: async (): Promise<DataResult> => ({ type: "rows" }) };
  const held = async () => {};
  const source = sourceRows(port, held, nodeGuard, "s");
  const got: unknown[] = [];
  const signal = new AbortController().signal;
  const change = { table: "T", columns: ["at", "done", "id", "size", "tags", "text"], rows: [{
    before: [{ type: "real" as const, value: "3ff8000000000000" }, { type: "bool" as const, value: true },
      { type: "text" as const, value: "a" }, { type: "null" as const }, { type: "text" as const, value: '["x"]' },
      { type: "null" as const }],
  }] };
  await assert.rejects(source.write(change, signal), { message: '"s.T" gets its rows from its service, so SQL cannot write it' });
  const { rows, started } = source.open({
    name: "T", schema: schema as never, unique: false, track: work => work(),
    write(changes, given) {
      assert.equal(given, signal);
      got.push(changes);
      assert.throws(() => refuseInside(nodeGuard, "outer"), { message: "A source cannot use the database in write()." });
      return (rows as import("./rows.ts").Rows<Row>).put({ id: "b" });
    },
  }, signal);
  await assert.rejects(source.write(change, signal), { message: '"s.T" still reads its rows. Try again.' });
  await started();
  await assert.rejects(source.write(change, signal), { message: "A source cannot use the database in write()." });
  assert.deepEqual(got, [[{ before: { at: 1.5, done: true, id: "a", size: null, tags: ["x"] } }]]);
});

test("replace() fills the table for write()", async () => {
  const schema = obj({ id: str() }) as never;
  const port = {
    signal: new AbortController().signal,
    request: async (op: DataOperation): Promise<DataResult> => op.type === "rows" ? { type: "rows" }
      : { type: "executed", result: { columns: ["id"], rows: [], row_count: "0" } },
  };
  const source = sourceRows(port, async (_, work) => work("tx" as never), nodeGuard, "s");
  let calls = 0;
  const signal = new AbortController().signal;
  const { rows } = source.open({ name: "T", schema, unique: false, track: work => work(), write: () => { calls++; } }, signal);
  await rows.replace([]);
  await source.write({ table: "T", columns: ["id"], rows: [] }, signal);
  assert.equal(calls, 1);
});
