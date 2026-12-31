import assert from "node:assert/strict";
import { test } from "node:test";
import { diffLines, diffRows } from "./row-diff.ts";

test("rows are compared by a unique id, else by content with a count of duplicates", () => {
  const before = [{ id: 1, a: "x" }, { id: 2, a: null }, { id: 3, a: "z" }];
  assert.deepEqual(diffLines(diffRows(before, before.toReversed())), []);
  assert.deepEqual(diffLines(diffRows(before, [{ id: 4, a: "new" }, { id: 1, a: "y" }, { id: 3, a: "z" }])), [
    '{"added":{"id":4,"a":"new"}}', '{"changed":{"id":1,"a":"y"},"was":{"a":"x"}}', '{"removed":{"id":2,"a":null}}',
  ]);
  for (const id of [1, null]) {
    assert.deepEqual(diffRows([{ id, a: "x" }, { id, a: "x" }], [{ id, a: "x" }, { id, a: "y" }]),
      { added: [{ id, a: "y" }], changed: [], removed: [{ id, a: "x" }] });
  }
  assert.deepEqual(diffRows([{ a: 1 }, { a: 1 }], [{ a: 1 }]), { added: [], changed: [], removed: [{ a: 1 }] });
  assert.deepEqual(diffRows([{ a: 1 }], []).removed, [{ a: 1 }]);
  assert.deepEqual(diffRows([{ id: 1, a: 1, gone: 2 }], [{ id: 1, a: 1, more: 3 }]), { added: [], changed: [], removed: [] });
  assert.deepEqual(diffRows([{ a: 1, gone: 2 }], [{ a: 1, more: 3 }]), { added: [], changed: [], removed: [] });
  assert.deepEqual(diffLines(diffRows([{ id: 1, a: -0 }], [{ id: 1, a: 0 }])), []);
});
