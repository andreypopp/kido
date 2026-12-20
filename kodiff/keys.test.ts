import assert from "node:assert/strict";
import { test } from "node:test";
import { binding, bindings, keyGroups } from "./page/keys.ts";

test("key groups preserve table order and all chips, without modal-only rows", () => {
  const groups = keyGroups(bindings);
  assert.deepEqual(groups.map(group => group.name), ["Move", "Comment", "In the composer", "Review", "View", "In the filter", "In the tree", "Everywhere"]);
  assert.deepEqual(groups[0].rows[0], { chips: ["j", "↓"], label: "Next row" });
  assert.deepEqual(groups[2].rows[0], { chips: ["⌘", "Return"], label: "Add or save the comment" });
  assert.deepEqual(groups[2].rows[1], { chips: ["Ctrl", "g"], label: "Open the draft in an editor" });
  assert.deepEqual(groups[1].rows.find(row => row.label === "Comment, fold, show or edit")?.chips, ["Return", "Space"]);
  assert.deepEqual(groups[1].rows.find(row => row.label === "Delete the comment")?.chips, ["⌫", "Delete"]);
  assert.equal(groups.flatMap(group => group.rows).length, bindings.filter(entry => entry.group).length);
  assert.deepEqual(keyGroups([]), []);
});
const plain = { code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, keyCode: 0 };
test("bindings are unique within each mode", () => {
  const seen = new Set<string>();
  for (const entry of bindings) for (const mode of entry.modes) for (const key of entry.keys) {
    assert.equal(seen.has(`${mode}:${key}`), false, `${mode}:${key}`);
    seen.add(`${mode}:${key}`);
  }
  for (const key of [
    "j", "k", "h", "l", "n", "p", "J", "K", "]", "[", " ", "g", "G", "V", "Escape", "c", "C", "Enter", "e",
    "Backspace", "Delete", "u", "v", "s", "w", "H", "L", "0", "/", "t", "?", "q", "Tab",
  ]) assert.ok(binding("diff", { ...plain, key }), key);
  for (const key of ["r", "S", "y"]) assert.ok(binding("diff", { ...plain, key }), key);
});
test("tree presentation commands share the binding table", () => {
  for (const mode of ["diff", "tree"] as const) {
    assert.deepEqual(binding(mode, { ...plain, key: "t" }), { type: "tree_toggle" });
    assert.deepEqual(binding(mode, { ...plain, key: "T", shiftKey: true }), { type: "column_toggle" });
    for (const key of ["r", "w", "s", "S", "/"]) assert.ok(binding(mode, { ...plain, key }), `${mode}:${key}`);
  }
  for (const mode of ["composer", "filter"] as const) for (const key of ["t", "T"]) assert.equal(binding(mode, { ...plain, key }), undefined);
});
test("modified letters are not plain commands; composing text passes through", () => {
  for (const modifier of ["metaKey", "ctrlKey", "altKey", "isComposing"] as const) {
    assert.equal(binding("diff", { ...plain, key: "j", [modifier]: true }), undefined);
  }
  assert.deepEqual(binding("diff", { ...plain, key: "ArrowDown", shiftKey: true }), { type: "move", motion: { type: "range", direction: 1 } });
  assert.deepEqual(binding("diff", { ...plain, key: "J", shiftKey: true }), { type: "move", motion: { type: "file", direction: 1 } });
});
test("diff activation and half-page keys leave composer text keys native", () => {
  assert.deepEqual(binding("diff", { ...plain, key: " " }), { type: "activate" });
  assert.equal(binding("diff", { ...plain, key: " ", shiftKey: true }), undefined);
  for (const [key, direction] of [["d", 1], ["u", -1]] as const) {
    assert.deepEqual(binding("diff", { ...plain, key, ctrlKey: true }), { type: "move", motion: { type: "page", direction } });
    assert.equal(binding("composer", { ...plain, key, ctrlKey: true }), undefined);
  }
});
test("IME key code passes through in every mode", () => {
  for (const mode of ["diff", "tree", "filter", "composer", "keys", "send_menu"] as const) {
    assert.equal(binding(mode, { ...plain, key: "Tab", keyCode: 229 }), undefined);
  }
});
test("plain Control-C uses each mode's Escape binding", () => {
  for (const mode of ["diff", "tree", "filter", "composer", "keys", "send_menu"] as const) {
    const escape = binding(mode, { ...plain, key: "Escape" });
    assert.ok(escape, mode);
    for (const key of ["c", "C", "с"]) {
      assert.deepEqual(binding(mode, { ...plain, key, code: "KeyC", ctrlKey: true }), escape, `${mode}: Control-${key}`);
    }
  }
  for (const modifier of ["metaKey", "altKey", "shiftKey"] as const) {
    assert.equal(binding("diff", { ...plain, key: "c", code: "KeyC", ctrlKey: true, [modifier]: true }), undefined);
  }
  assert.deepEqual(binding("diff", { ...plain, key: "c", code: "KeyX", ctrlKey: true }), { type: "escape" });
  for (const [key, code] of [["x", "KeyC"], ["с", "KeyX"]]) {
    assert.equal(binding("diff", { ...plain, key, code, ctrlKey: true }), undefined);
  }
});
test("composer and filter letters remain text", () => {
  for (const mode of ["composer", "filter"] as const) for (const key of ["j", "c", "q", "?", "v", "w", "H", "L", "0"]) assert.equal(binding(mode, { ...plain, key }), undefined);
  assert.deepEqual(binding("composer", { ...plain, key: "Enter", metaKey: true }), { type: "submit" });
  assert.equal(binding("composer", { ...plain, key: "Enter" }), undefined);
  assert.deepEqual(binding("filter", { ...plain, key: "ArrowDown" }), { type: "tree" });
});
