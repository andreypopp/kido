import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { expiredMessage, isTxHandle, isTxOperation, isTxOutcome, matchesTx, type TxOperation, type TxOutcome } from "./transaction-wire.ts";

const checks = { handle: isTxHandle, operation: isTxOperation, outcome: isTxOutcome };
const vectors = JSON.parse(readFileSync(new URL("./transaction-wire.json", import.meta.url), "utf8")) as
  [keyof typeof checks, boolean, unknown][];
const tx = "0123456789abcdef0123456789abcdef";

test("shared transaction wire vectors", () => {
  for (const [index, [record, accepted, value]] of vectors.entries()) {
    assert.equal(checks[record](value), accepted, `vector ${index}`);
  }
});

test("matches only the successful outcome for each operation", () => {
  const pairs: [TxOperation["type"], TxOutcome][] = [
    ["begin", { type: "begun", tx }],
    ["commit", { type: "committed" }],
    ["rollback", { type: "rolled_back" }],
  ];
  for (const [type] of pairs) {
    for (const [expected, outcome] of pairs) {
      assert.equal(matchesTx(type, outcome), type === expected);
    }
  }
});

test("guards reject fields that do not encode as checked JSON data", () => {
  function hook(): never { assert.fail("invoked a hook"); }
  assert.equal(isTxOperation({ type: "begin", invocation: undefined }), false);
  assert.equal(isTxOperation(Object.assign(Object.create({ invocation: tx }), { type: "begin" })), false);
  assert.equal(isTxOperation(Object.defineProperty({ type: "begin" }, "invocation", { value: tx })), false);
  assert.equal(isTxOperation({ type: "commit", get tx() { return hook(); } }), false);
  assert.equal(isTxOutcome(Object.setPrototypeOf({ type: "begun", tx }, { toJSON: hook })), false);
  assert.equal(isTxOutcome({ type: "committed", [Symbol()]: tx }), false);
  assert.equal(isTxOperation(Object.assign(Object(1), { type: "begin" })), false);
  assert.equal(isTxOutcome(Object.assign(Object(1), { type: "committed" })), false);
  assert.equal(isTxOperation({ __proto__: null, type: "begin" }), true);
  assert.equal(isTxOutcome({ __proto__: null, type: "committed" }), true);
});

test("the SDK has the text of the broker for an expired transaction", () => {
  assert.equal(expiredMessage, "The transaction ended because it was idle. Nothing was saved. "
    + "Do slow work before transact(), and use tx.execute inside it.");
});
