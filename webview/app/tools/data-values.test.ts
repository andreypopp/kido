import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { arr, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { decodeRow, encodeValue, JsonColumnError, onlyReads, SqlResultError, type SqlValue } from "./data-values.ts";

test("a list or a plain object is compact JSON text with sorted keys", () => {
  const shared = [1];
  for (const [value, text] of [
    [[], "[]"],
    [{ b: 1, a: [true, null, -0, 0.5, 1e300, "é\n"] }, '{"a":[true,null,0,0.5,1e+300,"é\\n"],"b":1}'],
    [{ z: { b: 1, a: undefined }, "": 2, "a b": 3 }, '{"":2,"a b":3,"z":{"b":1}}'],
    [JSON.parse('{"__proto__":{"b":1,"a":2}}'), '{"__proto__":{"a":2,"b":1}}'],
    [Object.assign(Object.create(null), { a: 1 }), '{"a":1}'],
    [runInNewContext("({ b: [1], a: 2 })"), '{"a":2,"b":[1]}'],
    [[shared, shared], "[[1],[1]]"],
  ] as [SqlValue, string][]) assert.deepEqual(encodeValue(value, 1), { type: "text", value: text });
});

test("a value which is no JSON is refused with the parameter and the path", () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  for (const [value, name, message] of [
    [[undefined], "TypeError", "[0]: undefined is not a JSON value"],
    [new Array(1), "TypeError", "[0]: undefined is not a JSON value"],
    [{ a: [NaN] }, "RangeError", ".a[0]: a number must be finite"],
    [{ "a b": 1n }, "TypeError", '["a b"]: bigint is not a JSON value'],
    [[() => 1], "TypeError", "[0]: function is not a JSON value"],
    [new Date(0), "TypeError", "the value: only a plain object is a JSON object"],
    [{ m: new Map() }, "TypeError", ".m: only a plain object is a JSON object"],
    [cycle, "TypeError", ".self: the value contains itself"],
    [["\ud800"], "TypeError", "[0]: a text has a lone surrogate"],
    [{ "\ud800": 1 }, "TypeError", "a text has a lone surrogate"],
  ] as const) {
    assert.throws(() => encodeValue(value as unknown as SqlValue, 3), (error: Error) =>
      error.name === name && error.message.startsWith("SQL parameter 3, ") && error.message.includes(message), message);
  }
});

test("a json cell is a frozen list or object", () => {
  const row = decodeRow(["v"], [{ type: "json", value: '[{"__proto__":{"a":1}}]' }]);
  const list = row.v as unknown as Record<string, unknown>[];
  assert.ok(Object.isFrozen(list) && Object.isFrozen(list[0]) && Object.isFrozen(list[0]!["__proto__"]));
  assert.equal(JSON.stringify(list), '[{"__proto__":{"a":1}}]');
  for (const value of ["1", '"a"', "null", "no"]) {
    assert.throws(() => decodeRow(["tags"], [{ type: "json", value }]), error => error instanceof JsonColumnError
      && error instanceof SqlResultError && error.message.startsWith('Column "tags" is not a list or an object'));
  }
});

// The type check is the test.
const schema = obj({ tags: arr(str()), address: opt(obj({ city: str(), zip: opt(str()) })) });
export const params = (value: Static<typeof schema>): SqlValue[] => [value, value.tags, value.address ?? null];

test("only a statement which starts with SELECT or VALUES only reads", () => {
  for (const sql of ["SELECT 1", " \n\tvalues (1)", "-- a\n/* DELETE * */ select 1"]) assert.equal(onlyReads(sql), true, sql);
  for (const sql of ["WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a", "INSERT INTO t VALUES (1) RETURNING id",
    "PRAGMA user_version", "selected", "-- x SELECT\nDELETE FROM t", "-- SELECT", "/* a */ DELETE FROM t /* b */ SELECT", "/* SELECT"]) {
    assert.equal(onlyReads(sql), false, sql);
  }
});
