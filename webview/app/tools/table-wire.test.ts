import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isTableDescription } from "./data-wire.ts";
import { isTableSummaries, type TableSummary } from "./table-wire.ts";

const checks = { list: isTableSummaries, description: isTableDescription };
const vectors = JSON.parse(readFileSync(new URL("./table-wire.json", import.meta.url), "utf8")) as
  [keyof typeof checks, boolean, unknown][];

test("shared table wire vectors", () => {
  for (const [index, [kind, accepted, value]] of vectors.entries()) {
    assert.equal(checks[kind](value), accepted, `vector ${index}: ${JSON.stringify(value)}`);
  }
});

test("table list byte limit", () => {
  const row = (title: number): TableSummary[] => [{
    name: "app.item", owner: { id: "7fb96693-d270-4b6a-9c70-39d56576c92b", name: "app" }, fields: [], title: "a".repeat(title),
  }];
  const last = 16 * 1024 * 1024 - 64 * 1024 - '{"type":"tables","tables":}'.length - JSON.stringify(row(0)).length;
  assert(isTableSummaries(row(last)));
  assert(!isTableSummaries(row(last + 1)));
});
