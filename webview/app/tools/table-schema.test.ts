import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { arr, bool, compile, int, lit, map, nullable, num, obj, opt, str, tuple, union, unknown, oneOf } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { isDataOperation } from "./data-wire.ts";
import { generate, type Entry } from "./table-schema-cases.ts";
import { tableIndexes, tableSchema } from "./table-schema.ts";

const NULL = { type: "null" };
const field = (source: unknown) => tableSchema(obj({ v: source as ReturnType<typeof str> })).properties.v;

test("accepted forms", () => {
  assert.deepEqual(tableSchema(obj({ a: str(), b: opt(int()) }, { title: "T", description: "D" })), {
    type: "object", title: "T", description: "D", additionalProperties: false, required: ["a"],
    properties: { a: { type: "string" }, b: { type: "integer" } },
  });
  assert.deepEqual(tableSchema(obj({})).required, []);
  const cases: [unknown, unknown][] = [
    [bool(), { type: "boolean" }],
    [num({ minimum: 1, multipleOf: 0.5 }), { type: "number", minimum: 1, multipleOf: 0.5 }],
    [str({ minLength: 1, pattern: "\\S", format: "uri" }), { type: "string", minLength: 1, pattern: "\\S", format: "uri" }],
    [nullable(str()), { anyOf: [{ type: "string" }, NULL] }],
    [union([NULL, int()]), { anyOf: [{ type: "integer" }, NULL] }],
    [union([int(), lit(null)]), { anyOf: [{ type: "integer" }, NULL] }],
    [union([oneOf([null]), int()]), { anyOf: [{ type: "integer" }, NULL] }],
    [union([int()]), { type: "integer" }],
    [lit("a"), { type: "string", enum: ["a"] }],
    [{ const: "a", enum: ["b", "a"] }, { type: "string", enum: ["a"] }],
    [oneOf([1, 2, 1]), { type: "integer", enum: [1, 2] }],
    [oneOf([1.5, 2]), { type: "number", enum: [1.5, 2] }],
    [oneOf(["b", "a"]), { type: "string", enum: ["a", "b"] }],
    [union([lit(true), lit(false)]), { type: "boolean", enum: [false, true] }],
    [oneOf([true, null]), { anyOf: [{ type: "boolean", enum: [true] }, NULL] }],
    [union([lit("a"), union([lit(null), lit("b")]), lit("a")]), { anyOf: [{ type: "string", enum: ["a", "b"] }, NULL] }],
    [union([{ type: "number", enum: [1] }, lit(2)]), { type: "number", enum: [1, 2] }],
    [nullable(str(), { title: "T" }), { anyOf: [{ type: "string", title: "T" }, NULL] }],
    [nullable(str({ description: "own" }), { title: "T" }), { anyOf: [{ type: "string", description: "own" }, NULL] }],
    [union([lit("a"), lit("b")], { description: "D" }), { type: "string", description: "D", enum: ["a", "b"] }],
  ];
  for (const [source, expected] of cases) assert.deepEqual(field(source), expected, JSON.stringify(source));
});

test("refused schemas", () => {
  const fields: [unknown, string][] = [
    [str({ default: "" }), `keyword "default" is not supported.`],
    [{ ...arr(str()), uniqueItems: true }, `keyword "uniqueItems" is not supported.`],
    [{ ...str(), items: str() }, `keyword "items" does not apply to type "string".`],
    [{ type: "array" }, `keyword "items" is required.`],
    [{ ...arr(str()), enum: [[]] }, `keyword "enum" does not apply to type "array".`],
    [{ ...obj({}), patternProperties: {} }, `keyword "patternProperties" is not supported.`],
    [union([arr(str()), arr(int())]), `keyword "anyOf" is supported only for null and literal values.`],
    [{ type: ["string", "null"] }, `keyword "type" has an unsupported value.`],
    [{}, `keyword "type" is required.`],
    [true, "the schema must be an object."],
    [NULL, `type "null" alone is not supported.`],
    [{ type: "null", const: 1 }, `keyword "type" does not agree with the literal values.`],
    [union([str(), int()]), `keyword "anyOf" is supported only for null and literal values.`],
    [union([lit("a"), str()]), `keyword "anyOf" is supported only for null and literal values.`],
    [union([]), `keyword "anyOf" must be a non-empty array.`],
    [{ type: "string", anyOf: [str()] }, `keyword "type" is not supported next to "anyOf".`],
    [union([lit("a"), lit(1)]), "literal values of different types are not supported."],
    [oneOf(["a", 1]), "literal values of different types are not supported."],
    [oneOf([]), `keyword "enum" must be a non-empty array.`],
    [{ const: "c", enum: ["a"] }, `keyword "const" is not one of the "enum" values.`],
    [{ const: {} }, `keyword "const" has a value that is not a literal.`],
    [{ ...str(), enum: ["a", null] }, `keyword "enum" has a value that is not of type "string".`],
    [{ ...int(), const: 1.5 }, `keyword "const" has a value that is not of type "integer".`],
    [{ ...str(), minimum: 1 }, `keyword "minimum" does not apply to type "string".`],
    [{ ...bool(), format: "date" }, `keyword "format" does not apply to type "boolean".`],
    [str({ pattern: "a" }), `keyword "pattern" supports only "\\S" and id().`],
    [str({ format: "ipv4" }), `keyword "format" has an unsupported value.`],
    [str({ minLength: -1 }), `keyword "minLength" must be an integer from 0 to 2147483647.`],
    [str({ maxLength: 2147483648 }), `keyword "maxLength" must be an integer from 0 to 2147483647.`],
    [num({ multipleOf: 0 }), `keyword "multipleOf" must be a positive number.`],
    [{ type: "number", minimum: "1" }, `keyword "minimum" must be a number.`],
    [num({ maximum: Infinity }), `keyword "maximum" must be a finite number.`],
    [str({ title: 1 as unknown as string }), `keyword "title" must be a string.`],
  ];
  for (const [source, message] of fields) {
    assert.throws(() => field(source), { name: "TypeError", message: `Field "v": ${message}` });
  }
  for (const [source, message] of [
    [obj({ city: str({ default: "" }) }), `Field "v.city": keyword "default" is not supported.`],
    [arr(obj({ "a b": unknown() })), `Field "v[][\"a b\"]": keyword "type" is required.`],
    [map(tuple([str()])), `Field "v[*]": keyword "prefixItems" is not supported.`],
    [obj({ n: num({ maximum: Infinity }) }), `Field "v.n": keyword "maximum" must be a finite number.`],
  ] as const) {
    assert.throws(() => field(source), { name: "TypeError", message });
  }
  let deep: unknown = str();
  for (let i = 0; i < 70; i++) deep = arr(deep as ReturnType<typeof str>);
  assert.throws(() => field(deep), { name: "TypeError", message: "Table: the schema is nested deeper than 64 levels." });
  let calls = 0;
  const accessor = obj({ v: str() });
  Object.defineProperty(accessor, "title", { enumerable: true, get: () => String(++calls) });
  const tables: [unknown, string][] = [
    [accessor, "the schema must be plain JSON data."],
    [str(), `keyword "type" must be "object".`],
    [obj({}, { open: true }), `keyword "additionalProperties" must be false.`],
    [{ ...obj({}), $id: "x" }, `keyword "$id" is not supported.`],
    [{ ...obj({}), required: ["v"] }, `keyword "required" names "v", which is not a field.`],
  ];
  for (const [source, message] of tables) {
    assert.throws(() => tableSchema(source), { name: "TypeError", message: `Table: ${message}` });
  }
  assert.equal(calls, 0);
});

const stored = readFileSync(new URL("./table-schema-cases.json", import.meta.url), "utf8");

test("the shared cases are current", () => {
  assert.equal(stored, generate());
});

test("the canonical form accepts what the source accepts", () => {
  const seen = new Map<string, Set<boolean>>();
  for (const { schema, source, cases } of JSON.parse(stored) as Entry[]) {
    assert.deepEqual(field(source), schema);
    assert.deepEqual(field(schema), schema);
    const canonical = compile(schema, { formats });
    for (const [value, verdict] of cases) {
      assert.equal(canonical.check(value), verdict, `${JSON.stringify(schema)} ${JSON.stringify(value)}`);
      for (const [key, argument] of Object.entries(schema)) {
        const name = key === "format" ? `format ${argument}` : key;
        seen.set(name, (seen.get(name) ?? new Set()).add(verdict));
      }
    }
  }
  const names = ["enum", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength",
    "maxLength", "pattern", ...["uuid", "date-time", "date", "time", "email", "uri"].map(format => `format ${format}`)];
  for (const name of names) assert.equal(seen.get(name)?.size, 2, name);
});

const indexed = tableSchema({ type: "object", properties: {
  a: { type: "string" }, b: { type: "string" },
}, additionalProperties: false });

test("a table schema has no limit of the number of values", () => {
  const short = str({ maxLength: 5 });
  const wide = obj(Object.fromEntries(Array.from({ length: 18_000 }, (_, i) => [`f${i}`, short])));
  const schema = tableSchema(obj({ v: wide }));
  assert.ok(isDataOperation({ type: "define", definition: { name: "wide", schema } }));
});

test("index lists become one canonical order", () => {
  const lists = { indexes: [["b"], { on: ["a desc", "b asc"], where: "  a > ''  " }, ["a"]], unique: [["a"]] };
  const expected = [
    { unique: false, on: [{ field: "a", desc: false }] },
    { unique: false, on: [{ field: "a", desc: true }, { field: "b", desc: false }], where: "a > ''" },
    { unique: false, on: [{ field: "b", desc: false }] },
    { unique: true, on: [{ field: "a", desc: false }] },
  ];
  assert.deepEqual(tableIndexes(lists, indexed), expected);
  assert.deepEqual(tableIndexes({ ...lists, indexes: lists.indexes.toReversed() }, indexed), expected);
  assert.deepEqual(tableIndexes({}, indexed), []);
});

test("conditions order by code point, as in the broker", () => {
  const where = ["a != '\u{10000}'", "a != ''"];
  assert.deepEqual(tableIndexes({ indexes: where.map(where => ({ on: ["a"], where })) }, indexed).map(index => index.where),
    where.toReversed());
});

test("a wrong index entry is refused by name", () => {
  for (const [lists, message] of [
    [{ indexes: [["a"], []] }, /^Index indexes\[1\]: must name at least one field\.$/],
    [{ unique: [["c"]] }, /^Index unique\[0\]: "c" is not a field of the table\.$/],
    [{ unique: [["A"]] }, /"A" is not a field/],
    [{ indexes: [["a down"]] }, /"a down" is not a field/],
    [{ indexes: [["a", "a desc"]] }, /field "a" is repeated/],
    [{ indexes: [{ on: ["a"], where: " " }] }, /"where" must be an SQL condition/],
    [{ indexes: [{ on: ["a"] }] }, /"where" must be an SQL condition/],
    [{ indexes: [{ on: ["a"], where: "1", unique: true }] }, /only "on" and "where"/],
    [{ indexes: ["a"] }, /must name at least one field/],
    [{ indexes: "a" }, /^Option "indexes" must be a list/],
    [{ indexes: [["a", "b"], ["a asc", "b"]] }, /^Index on a, b is listed twice\.$/],
  ] as const) {
    assert.throws(() => tableIndexes(lists as never, indexed), { name: "TypeError", message });
  }
});
