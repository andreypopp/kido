import assert from "node:assert/strict";
import { test } from "node:test";
import type { DataPort } from "./data-access.ts";
import { applyWatch, DataWatchError, dataWatch } from "./data-watch.ts";
import type { Cell, DataResult } from "./data-wire.ts";

const item = (key: string, value = key) => ({ key, row: [{ type: "text", value } satisfies Cell] });
const reset = { type: "reset", watch: "1", version: "2", columns: ["__proto__"],
  items: [item("1"), item("2"), item("3")] } satisfies DataResult;
const patch = { type: "patch", watch: "1", from: "2", to: "3", remove: ["2"],
  put: [{ ...item("2", "moved"), after: "3" }, { ...item("4"), after: "2" }] } satisfies DataResult;

test("materializes a moved row and its successor without modifying the previous snapshot", () => {
  const previous = applyWatch(reset);
  const next = applyWatch(patch, previous);
  assert.deepEqual(next.rows.map(row => row.__proto__), ["1", "3", "moved", "4"]);
  assert.deepEqual(previous.rows.map(row => row.__proto__), ["1", "2", "3"]);
  assert.equal(Object.getPrototypeOf(next.rows[0]), Object.prototype);
  assert.throws(() => Object.assign(next.rows[0]!, { ["__proto__"]: "bad" }), TypeError);
  assert.throws(() => Object.assign(next.rows, { 0: {} }), TypeError);
});

test("rejects invalid patches atomically and distinguishes a version gap", () => {
  const previous = applyWatch(reset);
  for (const change of [
    { watch: "9" }, { to: "4" }, { remove: ["9"] }, { remove: ["2", "2"] },
    { put: [item("1")] }, { put: [item("4"), { ...item("4"), after: "3" }] },
    { put: [{ ...item("4"), after: "9" }] }, { put: [{ ...item("4"), after: "2" }] },
    { put: [{ ...item("4"), after: "3" }, { ...item("5"), after: "1" }] },
    { put: [{ ...item("4"), row: [] }] },
  ]) {
    assert.throws(() => applyWatch({ ...patch, ...change }, previous), { code: "patch" });
  }
  assert.throws(() => applyWatch({ ...patch, from: "3", to: "4" }, previous), { code: "gap" });
  assert.throws(() => applyWatch({ ...reset, items: [item("1"), item("1")] }), { code: "reset" });
  assert.ok(applyWatch(patch, previous).rows.length === 4);
});

test("checks the aggregate budget after inserting rows", () => {
  const text = "a".repeat(800_000);
  const previous = applyWatch({ ...reset, items: [item("1", text)] });
  assert.throws(() => applyWatch({ ...patch, remove: [], put: [item("4", text)] }, previous), DataWatchError);
  assert.equal(previous.rows.length, 1);
});

test("close() of a watch resolves if its connection ended, and rejects if a live one refuses", async () => {
  for (const ends of ["before the unwatch", "during the unwatch", "never"]) {
    const connection = new AbortController();
    const sent = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<never>();
    let releases = 0;
    const port: DataPort = { signal: connection.signal, async request(op) {
      if (op.type === "watch") return reset;
      sent.resolve();
      return answer.promise;
    } };
    const watch = dataWatch(port, { type: "watch", statement: { sql: "SELECT 1", params: [] } }, () => () => { releases++; },
      new AbortController().signal);
    await watch[Symbol.asyncIterator]().next();
    if (ends === "before the unwatch") connection.abort();
    const closed = watch.close();
    await sent.promise;
    if (ends === "during the unwatch") connection.abort();
    answer.reject(new Error("The unwatch failed."));
    if (ends === "never") await assert.rejects(closed, /^Error: Data watch cleanup failed\.$/);
    else await closed;
    await watch.close().catch(() => undefined);
    assert.equal(releases, ends === "never" ? 0 : 1, ends);
  }
});
