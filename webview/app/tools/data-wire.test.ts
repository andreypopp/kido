import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isDataOperation, isDataResult, matchesData } from "./data-wire.ts";

type Shape = { label: string; valid: boolean; value: unknown };
type Match = { label: string; matches: boolean; operation: unknown; result: unknown };
const vectors: { operations: Shape[]; results: Shape[]; matches: Match[] } =
  JSON.parse(readFileSync(new URL("./data-wire.json", import.meta.url), "utf8"));

for (const [cases, check] of [[vectors.operations, isDataOperation], [vectors.results, isDataResult]] as const) {
  for (const { label, valid, value } of cases) {
    test(label, () => assert.equal(check(value), valid));
  }
}

for (const { label, matches, operation, result } of vectors.matches) {
  test(label, () => {
    assert.ok(isDataOperation(operation));
    assert.ok(isDataResult(result));
    assert.equal(matchesData(operation.type, result), matches);
  });
}

test("parameter byte and list budgets", () => {
  const operation = { type: "execute", statement: { sql: "SELECT ?", params: [
    { type: "text", value: "é".repeat((1024 * 1024 - 16) / 2) },
  ] } };
  assert.equal(isDataOperation(operation), true);
  operation.statement.params[0].value += "x";
  assert.equal(isDataOperation(operation), false);
  const params = Array.from({ length: 256 }, () => ({ type: "null" }));
  assert.equal(isDataOperation({ ...operation, statement: { sql: "SELECT ?", params } }), true);
  assert.equal(isDataOperation({ ...operation, statement: { sql: "SELECT ?", params: [...params, params[0]] } }), false);
});

test("result accounting uses raw UTF-8 bytes and charges columns once", () => {
  const name = "é";
  const text = "x".repeat(Math.floor((8 * 1024 * 1024 - 172) / 6));
  const result = { columns: [name], rows: [[{ type: "text", value: text }], [{ type: "null" }]], row_count: "2" };
  assert.equal(isDataResult({ type: "executed", result }), true);
  assert.equal(isDataResult({ type: "executed", result: { ...result, columns: [name + "x"] } }), false);
});

test("batch result budgets span queries, but the row cap is per query", () => {
  const result = { columns: ["x"], row_count: "6000",
    rows: Array.from({ length: 6000 }, () => [{ type: "null" }]) };
  assert.equal(isDataResult({ type: "batch", results: [result, result] }), true);
  const large = { ...result, row_count: "1", rows: [[{ type: "text", value: "x".repeat(700000) }]] };
  assert.equal(isDataResult({ type: "executed", result: large }), true);
  assert.equal(isDataResult({ type: "batch", results: [large, large] }), false);
});
