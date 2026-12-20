import { test } from "node:test";
import assert from "node:assert/strict";
import { harbours, level, predict } from "../src/tides.ts";

test("the level stays within the range of the constituents", () => {
  const harbour = harbours.get("cuxhaven")!;
  const range = harbour.constituents.reduce((sum, c) => sum + c.amplitude, 0);
  for (let hour = 0; hour < 48; hour++) {
    const metres = level(harbour, new Date(Date.UTC(2026, 0, 1, hour)));
    assert.ok(Math.abs(metres - harbour.datum) <= range);
  }
});

test("a prediction has one level for each hour", () => {
  const levels = predict(harbours.get("brest")!, new Date(0), 24);
  assert.equal(levels.length, 24);
});
