import assert from "node:assert/strict";
import { test } from "node:test";
import { binding, bindings } from "./page/keys.ts";

const plain = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false };
test("bindings are unique within each mode", () => {
  const seen = new Set<string>();
  for (const entry of bindings) for (const key of entry.keys) {
    assert.equal(seen.has(`${entry.mode}:${key}`), false, `${entry.mode}:${key}`);
    seen.add(`${entry.mode}:${key}`);
  }
  for (const key of [
    "j", "k", "h", "l", "n", "p", "J", "K", "]", "[", " ", "g", "G", "V", "Escape", "c", "C", "Enter", "e",
    "Backspace", "Delete", "u", "v", "s", "w", "H", "L", "0", "/", "t", "?", "q", "Tab",
  ]) assert.ok(binding("diff", { ...plain, key }), key);
  for (const key of ["r", "S", "y"]) assert.ok(binding("diff", { ...plain, key }), key);
});
test("modified letters are not plain commands; composing text passes through", () => {
  for (const modifier of ["metaKey", "ctrlKey", "altKey", "isComposing"] as const) {
    assert.equal(binding("diff", { ...plain, key: "j", [modifier]: true }), undefined);
  }
  assert.deepEqual(binding("diff", { ...plain, key: "ArrowDown", shiftKey: true }), { type: "move", motion: { type: "range", direction: 1 } });
  assert.deepEqual(binding("diff", { ...plain, key: "J", shiftKey: true }), { type: "move", motion: { type: "file", direction: 1 } });
});
test("composer and filter letters remain text", () => {
  for (const mode of ["composer", "filter"] as const) for (const key of ["j", "c", "q", "?", "v", "w", "H", "L", "0"]) assert.equal(binding(mode, { ...plain, key }), undefined);
  assert.deepEqual(binding("composer", { ...plain, key: "Enter", metaKey: true }), { type: "submit" });
  assert.equal(binding("composer", { ...plain, key: "Enter" }), undefined);
  assert.deepEqual(binding("filter", { ...plain, key: "ArrowDown" }), { type: "tree" });
});
