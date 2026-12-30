import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compile } from "@earendil-works/pi-schema";
import { checkRowId, id, idText, newId, nextBits } from "../row-id.ts";
import { tableSchema } from "./table-schema.ts";
import { int, nullable, obj, opt, str } from "./definitions.ts";

type Case = { label: string; previous: string; milliseconds: number; random: string; bits?: string; text?: string };

test("the shared vectors", () => {
  const cases = JSON.parse(readFileSync(new URL("./row-id-cases.json", import.meta.url), "utf8")) as Case[];
  for (const { label, previous, milliseconds, random, bits, text } of cases) {
    const run = () => nextBits(BigInt(previous), milliseconds, BigInt(random));
    if (bits === undefined) assert.throws(run, RangeError, label);
    else assert.deepEqual([String(run()), idText(run())], [bits, text], label);
  }
});

test("new ids increase and match their schema", () => {
  const check = compile(id("Todo_item"));
  let before = "";
  for (let n = 0; n < 100_000; n++) {
    const next = newId("Todo_item");
    assert(next > before && next.startsWith("todo_item_") && next.length === 30);
    before = next;
  }
  assert(check.check(before) && !check.check(before.toUpperCase()) && !check.check(`${before}\n`));
  assert.equal(id("Todo").description, "Id of a todo row, for example todo_01jgc3k9x2v7m4q8t5wz");
  assert.equal(id("Todo", { description: "Its row." }).description, "Its row.");
});

test("a name that is not a table identifier is refused", () => {
  for (const name of ["", "1a", "a.b", "a-b", "a\n", "a".repeat(64), 1 as unknown as string]) {
    assert.throws(() => newId(name), { name: "TypeError", message: /is not a table name\./ });
    assert.throws(() => id(name), { name: "TypeError" });
  }
});

test("the id field of a table", () => {
  for (const field of [id("Todo"), str({ format: "uuid" })]) checkRowId("Todo", tableSchema(obj({ id: field })));
  checkRowId("Todo", tableSchema(obj({ id: { ...id("Todo"), title: "Row" } })));
  checkRowId("Todo", tableSchema(obj({ id: id("Todo"), other: { ...id("elsewhere"), maxLength: 40 } })));
  const pattern = id("Todo").pattern;
  for (const name of [undefined as unknown as string, "a.b"]) {
    assert.throws(() => checkRowId(name, tableSchema(obj({ id: str() }))),
      { name: "TypeError", message: /is not a table name\./ });
  }
  for (const source of [obj({ id: str() }), obj({ id: id("done") }), obj({ id: opt(id("Todo")) }),
    obj({ id: nullable(id("Todo")) }), obj({ id: int() }), obj({ other: str() }),
    ...[{ enum: ["a"] }, { minLength: 1 }, { maxLength: 40 }, { format: "uuid" }].map(extra =>
      obj({ id: str({ pattern, ...extra } as never) }))]) {
    assert.throws(() => checkRowId("Todo", tableSchema(source)), { name: "TypeError", message: /id: id\("Todo"\)/ });
  }
  assert.throws(() => tableSchema(obj({ a: str({ pattern: "^Todo_[0-9a-hjkmnp-tv-z]{20}$" }) })),
    { name: "TypeError", message: 'Field "a": keyword "pattern" supports only "\\S" and id().' });
});
