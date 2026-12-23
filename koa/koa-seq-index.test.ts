import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adjustWeight, buildOrder, countBefore, keys, seek, setKey, type Node, type Order } from './seq-index.ts';
import { seededPicker } from './testdata/seeded-picker.ts';

test('ordered postings match a sorted array after weighted edits and bulk build', () => {
  const order: Order = {}, values = new Map<number, number>();
  const pick = seededPicker(3891741);
  function checkBalance(node?: Node): number {
    if (!node) return 0;
    const left = checkBalance(node.left), right = checkBalance(node.right);
    assert.ok(Math.abs(left - right) <= 1);
    assert.equal(node.height, 1 + Math.max(left, right));
    return node.height;
  }
  for (let i = 0; i < 500; i++) {
    const key = pick(100), weight = pick(4);
    if (weight === 3) { setKey(order, key, undefined); values.delete(key); }
    else if (i % 2) { setKey(order, key, weight); values.set(key, weight); }
    else {
      adjustWeight(order, key, weight - (values.get(key) ?? 0));
      if (weight) values.set(key, weight); else values.delete(key);
    }
    const sorted = [...values].sort(([a], [b]) => a - b);
    if (i % 31 === 0) buildOrder(order, sorted);
    const from = pick(101), end = from + pick(101 - from), count = sorted.flatMap(([key, weight]) => Array<number>(weight).fill(key));
    assert.deepEqual([...keys(order, from, end)], sorted.filter(([key]) => key >= from && key < end).map(([key]) => key));
    assert.equal(seek(order, from, 'lower'), sorted.find(([key]) => key >= from)?.[0]);
    assert.equal(seek(order, from, 'previous'), sorted.findLast(([key]) => key < from)?.[0]);
    assert.equal(countBefore(order, end), count.filter(key => key < end).length);
    assert.deepEqual([...keys(order, -Infinity, Infinity)].map(key => [key, countBefore(order, key + 1) - countBefore(order, key)]), sorted);
    assert.equal(order.root?.first, sorted[0]?.[0]);
    checkBalance(order.root);
  }
});
