import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import {
  decodeJson, encodeJson, isInvokeEvent, isInvokeOperation, isInvokeOutcome, matchesInvoke,
} from "./invoke-wire.ts";

const checks = { operation: isInvokeOperation, outcome: isInvokeOutcome, event: isInvokeEvent };
const vectors = JSON.parse(readFileSync(new URL("./invoke-wire.json", import.meta.url), "utf8")) as
  [keyof typeof checks, boolean, unknown][];

test("shared invocation wire vectors", () => {
  for (const [index, [direction, accepted, value]] of vectors.entries()) {
    assert.equal(checks[direction](value), accepted, `vector ${index}: ${JSON.stringify(value)}`);
  }
  assert(matchesInvoke("call", { type: "called", result: "null" }));
  assert(!matchesInvoke("call", { type: "returned" }));
  const failed = (message: string) => ({ type: "failed", kind: "failed", message }) as const;
  assert(matchesInvoke("call", failed("x")));
  for (const operation of ["register", "search", "describe", "return"] as const) assert(!matchesInvoke(operation, failed("x")));
  assert(isInvokeOutcome(failed("é".repeat(4096))));
  assert(!isInvokeOutcome(failed("é".repeat(4096) + "a")));
});

test("opaque JSON round trip and VM objects", () => {
  const value: unknown = runInNewContext('({ z: [-0.125, true, null], ["__proto__"]: { x: "\\0" } })');
  const source = '{"z":[-0.125,true,null],"__proto__":{"x":"\\u0000"}}';
  assert.equal(encodeJson(value, "tool result"), source);
  const decoded = decodeJson(source) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(decoded), Object.prototype);
  assert(Object.hasOwn(decoded, "__proto__"));
  assert.equal(encodeJson(decoded, "tool result"), source);
  for (const code of [
    '({get x() { throw new Error("ran getter"); }})',
    'Object.defineProperty([0], 0, {get() { throw new Error("ran getter"); }})',
    'new (class extends Array {})()', 'new (class {})()', 'Object.create({})',
    '({toJSON() { return 1; }})', 'Object.assign([], {toJSON() { return 1; }})',
    'Object.prototype.toJSON = () => 1; ({})', 'Array.prototype.toJSON = () => 1; []',
  ]) assert.throws(() => encodeJson(runInNewContext(code), "tool result"), TypeError, code);
  for (const value of [undefined, [undefined], 1n, Infinity, NaN, "\ud800", [, 1]]) {
    assert.throws(() => encodeJson(value, "tool result"), TypeError);
  }
  assert.equal(encodeJson(runInNewContext("({ a: undefined, b: [{ c: undefined }] })"), "tool result"), '{"b":[{}]}');
  assert.throws(() => encodeJson({ a: undefined }, "table schema"), TypeError);
  assert(!isInvokeOperation({ type: "search", query: "\ud800" }));
  const reused = "a".repeat(1024 * 1024);
  assert.throws(() => encodeJson(Array(65_535).fill(reused), "tool result"), TypeError);
});

const KiB = 1024;
const MiB = KiB * KiB;
const stringText = (size: number) => `"${"a".repeat(size - 2)}"`;
const def = (name = "Get", input = "{}", description = "") => ({ name, description, input, output: "true" });
const register = (tools: ReturnType<typeof def>[]) => ({ type: "register", tools });
const called = (result: string) => ({ type: "called", result });

test("invocation guards refuse hooks and hidden or missing fields", () => {
  function hook(): never { assert.fail("invoked a hook"); }
  assert(!isInvokeOperation(Object.setPrototypeOf(register([def()]), { toJSON: hook })));
  assert(!isInvokeOperation(register([Object.setPrototypeOf(def(), { toJSON: hook })])));
  assert(!isInvokeOperation(register(Object.assign([def()], { toJSON: hook }))));
  assert(!isInvokeOperation(register(Object.assign([def()], { [Symbol.iterator]: hook }))));
  assert(!isInvokeOperation(register(new Array(1))));
  assert(!isInvokeOperation(register(Object.defineProperty([def()], "0", { enumerable: false }))));
  assert(!isInvokeOperation(register(Object.defineProperty([def()], "0", { get: hook }))));
  assert(!isInvokeOperation(register([Object.defineProperty(def(), "name", { enumerable: false })])));
  assert(!isInvokeOperation(register([Object.defineProperty(def(), "name", { get: hook })])));
});

test("invocation wire limits", () => {
  const depth = (n: number) => "[".repeat(n) + "0" + "]".repeat(n);
  const count = (n: number) => `[${"0,".repeat(n - 1)}0]`;
  assert(isInvokeOutcome(called(depth(64))));
  assert(!isInvokeOutcome(called(depth(65))));
  assert(isInvokeOutcome(called(count(65_535))));
  assert(!isInvokeOutcome(called(count(65_536))));
  assert(isInvokeOutcome(called(stringText(MiB))));
  assert(!isInvokeOutcome(called(stringText(MiB + 1))));
  const args = (n: number) => ({ type: "call", name: "app.Get", args: `{"a":${stringText(n - 6)}}` });
  assert(isInvokeOperation(args(MiB)));
  assert(!isInvokeOperation(args(MiB + 1)));
  const schema = (n: number) => `{"a":${stringText(n - 6)}}`;
  assert(isInvokeOperation(register([def("Get", schema(64 * KiB))])));
  assert(!isInvokeOperation(register([def("Get", schema(64 * KiB + 1))])));
  assert(isInvokeOperation({ type: "search", query: "é".repeat(2048) }));
  assert(!isInvokeOperation({ type: "search", query: "é".repeat(2048) + "a" }));
  assert(isInvokeOperation(register(Array.from({ length: 64 }, (_, i) => def(`Get${i}`)))));
  assert(!isInvokeOperation(register(Array.from({ length: 65 }, (_, i) => def(`Get${i}`)))));

  const many = Array.from({ length: 15 }, (_, i) => def(`Get${i}`, schema(64 * KiB)));
  const batch = (extra: number) => register([...many, def("Last", schema(MiB - JSON.stringify(register([...many, def("Last", schema(8))])).length + 8 + extra))]);
  assert.equal(JSON.stringify(batch(0)).length, MiB);
  assert(isInvokeOperation(batch(0)));
  assert(!isInvokeOperation(batch(1)));
  const oversized = batch(1);
  Object.setPrototypeOf(oversized, { toJSON: () => batch(0) });
  for (const tool of oversized.tools) {
    Object.setPrototypeOf(tool, { toJSON: () => def(tool.name) });
  }
  assert(!isInvokeOperation(oversized));

  const nested = 16 * MiB - 64 * KiB;
  const found = (tools: { name: string; description: string }[]) => ({ type: "found", tools });
  const row = (n: number, i: number) => ({ name: `app.Get${i.toString().padStart(4, "0")}`, description: "a".repeat(n) });
  const perRow = JSON.stringify(row(4096, 0)).length + 1;
  const rows = Array.from({ length: Math.floor((nested - 64) / perRow) }, (_, i) => row(4096, i));
  const last = nested - JSON.stringify(found([...rows, row(0, rows.length)])).length;
  assert.equal(JSON.stringify(found([...rows, row(last, rows.length)])).length, nested);
  assert(isInvokeOutcome(found([...rows, row(last, rows.length)])));
  assert(!isInvokeOutcome(found([...rows, row(last + 1, rows.length)])));
});
