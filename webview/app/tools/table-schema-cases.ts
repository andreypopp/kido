// Writes table-schema-cases.json, which the Rust checks also read: node tools/table-schema-cases.ts
import { writeFileSync } from "node:fs";
import { arr, bool, compile, int, lit, map, nullable, num, obj, opt, str, type JsonSchema } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { tableSchema, type Field, type FieldType } from "./table-schema.ts";

export type Entry = { schema: FieldType; source: JsonSchema; cases: [unknown, boolean][] };

// mulberry32
let state = 0x5eed;
function below(limit: number): number {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return (((t ^ (t >>> 14)) >>> 0) % limit);
}
const pick = <T>(list: readonly T[]): T => list[below(list.length)]!;
function sample<T>(list: readonly T[], count: number): T[] {
  const rest = [...list];
  const out: T[] = [];
  while (out.length < count && rest.length > 0) out.push(...rest.splice(below(rest.length), 1));
  return out;
}

const bits = new DataView(new ArrayBuffer(8));
function step(value: number, direction: 1 | -1): number {
  if (value === 0) return direction * Number.MIN_VALUE;
  bits.setFloat64(0, value);
  bits.setBigUint64(0, bits.getBigUint64(0) + BigInt(value > 0 ? direction : -direction));
  return bits.getFloat64(0);
}
const near = (bound: number) => [bound, bound + 1, bound - 1, step(bound, 1), step(bound, -1), -bound];

const CHARACTERS = ["a", "Z", "0", "9", "-", ".", ":", "@", "/", "%", "\\", "\"", "[", "]", "+", " ", "\n", "\0",
  "#", "?", "t", "T", "z", "v", "é", "ſ", "K", "\u0085", "\uFEFF", "\u3000", "😀", "０"];
function mutate(value: string): string {
  const points = [...value];
  const at = below(points.length + 1);
  switch (below(4)) {
    case 0: points.splice(at, 1); break;
    case 1: points.splice(at, 0, pick(CHARACTERS)); break;
    case 2: if (points.length > 0) points.splice(at % points.length, 1, pick(CHARACTERS)); break;
    default: if (points.length > 0) points.splice(at, 0, points[at % points.length]!);
  }
  return points.join("");
}

const UUID = "01234567-89ab-cdef-0123-456789ABCDEF";
const V4 = ["1.2.3.4", "255.255.255.255", "0.0.0.0", "256.1.1.1", "01.2.3.4", "1.2.3", "1.2.3.4.5", "249.199.99.9"];
const V6 = ["::", "::1", "1::", "1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7::", "::2:3:4:5:6:7:8", "1:2:3:4::5:6:7",
  "1:2:3:4:5:6:7:8::", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "1::2::3", ":1::", "1:::2", "12345::", "0001::ABcd",
  "::ffff:1.2.3.4", "1:2:3:4:5:6:1.2.3.4", "1:2:3:4:5::1.2.3.4", "1:2:3:4:5:6::1.2.3.4", "1:2:3:4:5:6:7:1.2.3.4",
  "1.2.3.4::", "::1.2.3.4:5", "::256.0.0.1", "::01.2.3.4", "fe80::1%25eth0", "fe80::1%eth0", "v1.a:b", "V1F.!",
  "v.a", "v1.", "v1.%41", ""];
const STRINGS: Record<string, string[]> = {
  date: ["2024-01-31", "2024-02-29", "2023-02-29", "1900-02-29", "2000-02-29", "0000-02-29", "9999-12-31",
    "2024-04-31", "2024-13-01", "2024-00-10", "2024-01-00", "2024-1-01", "+2024-01-01", "2024-01-01Z"],
  time: ["00:00:00Z", "23:59:59z", "12:34:56.7+01:00", "12:34:56.123456789012345-23:59", "12:34:56", "12:34:56.Z",
    "23:59:60Z", "23:59:60.5+00:00", "22:59:60Z", "00:59:60+01:00", "22:59:60-01:00", "00:00:60+00:01",
    "23:58:60-00:01", "24:00:00Z", "12:60:00Z", "12:00:61Z", "12:00:00+24:00", "12:00:00+00:60", "12:00:00+0000"],
  "date-time": ["2024-02-29T12:00:00Z", "2024-02-29t23:59:60+00:00", "0000-01-01T00:00:00.0-00:00",
    "2023-02-29T12:00:00Z", "2024-01-01T12:00:00", "2024-01-01 12:00:00Z", "2024-01-01T12:00:00ZT",
    "T12:00:00Z", "2024-01-01T", "2024-01-01TT12:00:00Z"],
  uuid: [UUID, UUID.toLowerCase(), "00000000-0000-0000-0000-000000000000", UUID.replaceAll("-", ""),
    `{${UUID}}`, `urn:uuid:${UUID}`, `${UUID}\n`, UUID.slice(1)],
  email: ["a@b", "A.b+c@Example.COM", "!#$%&'*+/=?^_`{|}~-@x", "a..b@c", ".a@b", "a.@b", "a@", "@b", "a@b@c",
    "a@b.", "a@.b", "a@-b", "a@b-", "a@b--c", `a@${"b".repeat(63)}`, `a@${"b".repeat(64)}`, `a@b.${"c".repeat(63)}.d`,
    "\"\"@b", "\"a b@c\"@d", "\"a\\\"b\"@c", "\"a\"b\"@c", "\"a\\\\\"@c", "\"a\\\"@c", "\"é\n\0\"@c", "\"\\é\"@c",
    "\"\\\n\"@c", "\"\\ \"@c", "\"a\".b@c", "a@[1.2.3.4]", "a@[IPv6:::1]", "a@[ipv6:ABCD]", "a@[IPv6:]",
    "a@[IPv6:g]", "a@[IPv6:1.2.3.4]", ...V4.map(address => `a@[${address}]`), "é@b", "a@é", "ſ@b", "a@K"],
  uri: ["a:", "A+.-9:x", "1a:", ":a", "a", "urn:isbn:1", "mailto:a@b", "file:///x", "a:/", "a:/b//c", "a://",
    "a:?", "a:#", "a:##", "a:?#?/:@", "a:[", "a:{", "a:^", "a:|", "a:`", "a:\\", "a: ", "a:é", "a:%", "a:%4",
    "a:%41", "a:%G1", "a:?%2", "a:#%zz", "http://u:p%40@h:80/p?q#f", "http://a@b@c", "http://[@h", "http://h:",
    "http://h:8a", "http://h:1:2", "http://%41%2f/", "http://%4/", "http://1.2.3.4:1/", "http://256.1.1.1/",
    "http://[::1]x", "http://[::1", "http://::1]", "http://u@[::1]:2", ...V6.map(address => `s://[${address}]/`)],
};
const TEXTS = ["", " ", "a", "ab", "abc", "abcd", "abcde", "😀", "😀😀", "a😀", "\0", "\0\0", "\u0085", "\uFEFF",
  "\t\n\v\f\r", "\u00a0\u1680\u2000\u200a\u2028\u2029\u202f\u205f\u3000", "\u200b", "\u180e", "  x  ", "é", "é"];

function stringsNear(source: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ["minLength", "maxLength"]) {
    const length = source[key];
    if (typeof length !== "number" || length > 100) continue;
    for (const count of [length - 1, length, length + 1]) {
      if (count < 0) continue;
      out.push("a".repeat(count), "😀".repeat(count), "\0".repeat(count));
    }
  }
  return out;
}

const NUMBERS = [0, -0, 1, -1, 0.5, 1e300, -1e300, 5e-324, 9007199254740991, 9007199254740992];

function numbersNear(source: Record<string, unknown>): number[] {
  const out: number[] = [];
  for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]) {
    const bound = source[key];
    if (typeof bound === "number") out.push(...near(bound));
  }
  const divisor = source.multipleOf;
  if (typeof divisor === "number") {
    for (const factor of [1, 2, 3, 7, 75, -5, 1000, 123456789]) {
      const product = factor * divisor;
      out.push(product, Number(product.toPrecision(12)), step(product, 1), product + divisor / 2);
    }
    out.push(divisor / 10);
  }
  return out;
}

const DECIMALS = [0.0075, 1e21, 1e-7];
const NUMBER_BOUNDS = [0, 1, -1, 10, 100, 0.1, -2.5, 1e300, 9007199254740991, 1e-7];
const DIVISORS = [1, 2, 3, 10, 0.1, 0.01, 0.0001, 0.3, 1.5, 2.5, 1e-7, 1e-300, 1e300, 123456789, 9007199254740991,
  0.30000000000000004, 5e-324, 5.960464477539063e-8];

function sources(): [FieldType, JsonSchema][] {
  const out: [FieldType, JsonSchema][] = [];
  const add = (source: JsonSchema, schema: unknown = source) => out.push([schema as FieldType, source]);
  add(bool());
  add(lit(true), { type: "boolean", enum: [true] });
  add({ enum: [true, false, true] }, { type: "boolean", enum: [false, true] });
  add(int());
  add(num());
  add(str());
  add(int({ title: "Count", description: "How many." }));
  add(lit("a😀"), { type: "string", enum: ["a😀"] });
  add({ anyOf: [lit("a"), lit(""), { enum: ["b", "a"] }] }, { type: "string", enum: ["", "a", "b"] });
  add({ anyOf: [{ anyOf: [lit(1), lit(2)] }, lit(3)] }, { type: "integer", enum: [1, 2, 3] });
  add({ enum: [1.5, 0, -0.1, 1e300] }, { type: "number", enum: [-0.1, 0, 1.5, 1e300] });
  add({ type: "number", enum: [1, 2] });
  add({ type: "string", const: "b", enum: ["a", "b"] }, { type: "string", enum: ["b"] });
  for (const format of Object.keys(STRINGS)) {
    for (let i = 0; i < 6; i++) add(str({ format }));
    add(str({ format, maxLength: 20 }));
  }
  add(str({ pattern: "\\S" }));
  add(str({ pattern: "\\S" }));
  add(str({ pattern: "\\S", minLength: 2, maxLength: 3 }));
  for (const length of [0, 1, 2, 3, 5, 20]) {
    add(str({ minLength: length }));
    add(str({ maxLength: length }));
    add(str({ minLength: length, maxLength: length + 2 }));
  }
  const rowId = "^todo_[0-9a-hjkmnp-tv-z]{20}$";
  for (let i = 0; i < 8; i++) add(str({ pattern: rowId }));
  add(str({ pattern: rowId, maxLength: 24 }));
  add(str({ pattern: "^a_b_[0-9a-hjkmnp-tv-z]{20}$", minLength: 3 }));
  add(str({ pattern: rowId, format: "uuid" }));
  add(str({ maxLength: 2147483647 }));
  for (const divisor of DIVISORS) {
    add(num({ multipleOf: divisor }));
    if (Number.isSafeInteger(divisor) || divisor === 0.1 || divisor === 2.5) add(int({ multipleOf: divisor }));
  }
  for (const keyword of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] as const) {
    for (const bound of sample(NUMBER_BOUNDS, 5)) add(num({ [keyword]: bound }));
    for (const bound of [0, -3, 9007199254740991, 2.5]) add(int({ [keyword]: bound }));
  }
  add(num({ minimum: 0, exclusiveMaximum: 1, multipleOf: 0.01 }));
  add(int({ exclusiveMinimum: -5, maximum: 5 }));
  return out;
}

function containers(): [FieldType, JsonSchema][] {
  const id = str({ pattern: "^event_[0-9a-hjkmnp-tv-z]{20}$" });
  const address = obj({ city: str({ minLength: 1 }), zip: opt(str()) });
  const keys = (rest: string) => JSON.parse(`{"type":"object","properties":{"":{"type":"string"},"a.b":{"type":"integer"},`
    + `"\\"":{"type":"boolean"},"__proto__":{"type":"string"},"é":{"type":"string"},"title":{"type":"string"},`
    + `"toString":{"type":"number"},"constructor":{"type":"string"}},${rest}}`) as JsonSchema;
  const sources: JsonSchema[] = [
    arr(str()), arr(int(), { minItems: 1, maxItems: 3 }), arr(arr(num({ minimum: 0 }))), arr(nullable(str())),
    arr(lit("a")), arr(bool()), arr(str({ format: "date", title: "Day" })), arr(id), arr(address, { description: "D" }),
    address, obj({}), obj({}, { open: true }), obj({ a: int({ multipleOf: 0.1 }) }, { open: true }),
    map(str()), map(address), map(nullable(int())),
    { ...obj({ a: opt(str()) }), additionalProperties: num() },
    obj({ n: nullable(obj({ m: arr(map(bool())) })), at: opt(id), o: opt(nullable(num({ exclusiveMaximum: 10 }))) }),
    keys(`"required":["", "a.b", "\\"", "__proto__"],"additionalProperties":false`),
    keys(`"required":["toString", "constructor"]`),
    keys(`"additionalProperties":{"type":"integer"}`),
  ];
  return sources.map(source => {
    const table = tableSchema({ type: "object", properties: { v: source }, additionalProperties: false });
    return [table.properties.v as FieldType, source];
  });
}

const JUNK: unknown[] = [null, true, false, 0, -0, 1, 1.5, -1, 1e300, "", "a", "2024-02-29", "2023-02-29", [], {}, [1], { a: 1 }];
const KEYS = ["a", "b", "city", "zip", "m", "n", "o", "at", "", "a.b", "\"", "__proto__", "é", "title", "toString", "constructor"];

/** A value which the field mostly accepts. */
function likely(field: Field): unknown {
  if ("anyOf" in field) return below(3) === 0 ? null : likely(field.anyOf[0]);
  switch (field.type) {
    case "boolean": return field.enum ? pick(field.enum) : below(2) === 0;
    case "integer": return field.enum ? pick(field.enum) : below(5);
    case "number": return field.enum ? pick(field.enum) : below(50) / 10;
    case "string":
      if (field.pattern?.startsWith("^")) return "event_01jgc3k9x2v7m4q8t5wz";
      return field.enum ? pick(field.enum) : field.format ? "2024-01-31" : pick(["a", "b c", "é", "😀", "\0"]);
    case "array": return Array.from({ length: (field.minItems ?? 0) + below(3) }, () => likely(field.items));
    case "object": {
      const fields = Object.entries(field.properties)
        .filter(([name]) => field.required.includes(name) || below(2) === 0)
        .map(([name, value]) => [name, likely(value)]);
      const rest = field.additionalProperties;
      const more = rest === false ? [] : sample(KEYS.filter(key => !Object.hasOwn(field.properties, key)), below(3))
        .map(key => [key, rest === true ? pick(JUNK) : likely(rest)]);
      return Object.fromEntries([...fields, ...more]);
    }
  }
}

/** Whether an int() part of the value is outside the safe range. The broker refuses it, pi-schema does not. */
function unsafe(field: Field, value: unknown): boolean {
  if ("anyOf" in field) return value !== null && unsafe(field.anyOf[0], value);
  if (field.type === "integer") return Number.isInteger(value) && !Number.isSafeInteger(value);
  if (field.type === "array") return Array.isArray(value) && value.some(item => unsafe(field.items, item));
  if (field.type !== "object" || typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.entries(value).some(([name, part]) => {
    const of = Object.hasOwn(field.properties, name) ? field.properties[name] : field.additionalProperties;
    return typeof of === "object" && unsafe(of, part);
  });
}

/** The value with one change at a random place. */
function damage(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.length > 0 && below(3) > 0) {
      const at = below(value.length);
      return value.map((item, i) => i === at ? damage(item) : item);
    }
    return below(2) === 0 ? value.slice(1) : [...value, value.length > 0 && below(2) === 0 ? value[0] : pick(JUNK)];
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value);
    if (entries.length > 0 && below(3) > 0) {
      const at = below(entries.length);
      return Object.fromEntries(below(3) === 0 ? entries.toSpliced(at, 1)
        : entries.map(([key, item], i) => [key, i === at ? damage(item) : item]));
    }
    return Object.fromEntries([...entries, [pick(KEYS), pick(JUNK)]]);
  }
  return pick(JUNK);
}

export function generate(): string {
  state = 0x5eed;
  const lines = [...sources(), ...containers()].map(([schema, source]) => {
    const fields = source as Record<string, unknown>;
    let values: unknown[];
    if (schema.type === "array" || schema.type === "object") {
      values = [...JUNK, ...Array.from({ length: 10 }, () => likely(schema)),
        ...Array.from({ length: 30 }, () => damage(likely(schema)))].filter(value => !unsafe(schema, value));
    } else if (schema.type === "string") {
      const format = schema.format;
      if (schema.pattern?.startsWith("^")) {
        const row = `${schema.pattern.slice(1, schema.pattern.indexOf("_["))}_01jgc3k9x2v7m4q8t5wz`;
        values = [row, `${row}\n`, `${row}\0`, ` ${row}`, row.toUpperCase(), row.slice(1), `${row}0`,
          ...["i", "l", "o", "u"].map(letter => row.replace("w", letter)), ...Array.from({ length: 8 }, () => mutate(row))];
      } else if (format === undefined) {
        values = [...TEXTS, ...sample(stringsNear(fields), 12)];
      } else {
        const known = STRINGS[format]!;
        const valid = known.filter(formats[format as keyof typeof formats]);
        values = [...known, ...Array.from({ length: 8 }, () => mutate(pick(valid)))];
      }
      values.push(...(schema.enum ?? []).flatMap(value => [value, mutate(value)]));
    } else if (schema.type === "boolean") {
      values = [true, false, null, 0, 1, "true"];
    } else {
      values = [...NUMBERS, ...schema.multipleOf === undefined ? [] : DECIMALS, ...sample(numbersNear(fields), 12)];
      values.push(...(schema.enum ?? []).flatMap(value => [value, step(value, 1)]));
      if (schema.type === "integer") {
        values = values.filter(value => !Number.isInteger(value) || Number.isSafeInteger(value));
      }
    }
    if (schema.type !== "array" && schema.type !== "object" && below(4) === 0) values.push(pick([null, "1", 1, true]));
    const compiled = compile(source, { formats });
    const texts = [...new Set(values.map(value => JSON.stringify(value)))];
    const cases = texts.map(text => {
      const value: unknown = JSON.parse(text);
      return [value, compiled.check(value)];
    });
    return JSON.stringify({ schema, source, cases });
  });
  return `[\n${lines.join(",\n")}\n]\n`;
}

if (import.meta.main) writeFileSync(new URL("./table-schema-cases.json", import.meta.url), generate());
