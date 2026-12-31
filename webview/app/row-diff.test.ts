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

test("a list and an object are compared by content", () => {
  const before = [{ id: 1, tags: ["a", "b"], at: { city: "Bern", zip: [1] } }];
  const same = [{ id: 1, tags: ["a", "b"], at: { zip: [1], city: "Bern" } }];
  assert.deepEqual(diffLines(diffRows(before, same)), []);
  const bare = ({ id, ...row }: (typeof before)[number]) => row;
  assert.deepEqual(diffLines(diffRows(before.map(bare), same.map(bare))), []);
  const moved = [{ ...same[0]!, at: { city: "Bern", zip: [2] } }];
  assert.deepEqual(diffRows(before, moved).changed, [{ row: moved[0], was: { at: before[0]!.at } }]);
  const turned = [{ ...same[0]!, tags: ["b", "a"] }];
  assert.deepEqual(diffRows(before, turned).changed, [{ row: turned[0], was: { tags: ["a", "b"] } }]);
  assert.deepEqual(diffRows(before.map(bare), turned.map(bare)), { added: turned.map(bare), changed: [], removed: before.map(bare) });
  assert.equal(diffRows([{ a: ["x"] }], [{ a: '["x"]' }]).added.length, 1);
});
