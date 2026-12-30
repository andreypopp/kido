// Row ids: `<table>_` and 100 bits as 20 characters of Crockford base32. The bits are 48 of
// Unix milliseconds and 52 random ones. ko_app_broker/src/storage/sql/row_id.rs is the same generator.
import { str } from "@earendil-works/pi-schema";
import type { TableSchema } from "./tools/table-schema.ts";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const PATTERN_TAIL = "_[0-9a-hjkmnp-tv-z]{20}$";
const TABLE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/** The bits that follow `previous`. */
export function nextBits(previous: bigint, milliseconds: number, random: bigint): bigint {
  const time = BigInt(milliseconds);
  // The same millisecond, or the clock went back: count up.
  const bits = time > previous >> 52n ? (time << 52n) | BigInt.asUintN(52, random)
    : previous + 1n + BigInt.asUintN(32, random);
  if (bits >> 100n !== 0n) throw new RangeError("Cannot generate an id.");
  return bits;
}

export function idText(bits: bigint): string {
  let text = "";
  for (let shift = 95n; shift >= 0n; shift -= 5n) text += ALPHABET[Number((bits >> shift) & 31n)];
  return text;
}

function prefix(table: string): string {
  if (typeof table !== "string" || !TABLE.test(table)) {
    throw new TypeError(`${JSON.stringify(table)} is not a table name.`);
  }
  return table.toLowerCase();
}

let last = 0n;

/** A new row id of `table`. Its text order is the order of creation in this process. */
export function newId(table: string): string {
  const name = prefix(table);
  const [random] = crypto.getRandomValues(new BigUint64Array(1));
  // A clock before 1970 counts as one that went back.
  last = nextBits(last, Math.max(0, Date.now()), random!);
  return `${name}_${idText(last)}`;
}

/** The schema of a row id of `table`. */
export function id(table: string, options?: { description?: string }) {
  const name = prefix(table);
  return str({
    pattern: `^${name}${PATTERN_TAIL}`,
    description: options?.description ?? `Id of a ${name} row, for example ${name}_01jgc3k9x2v7m4q8t5wz`,
  });
}

/** Whether `pattern` is the one of a row id. */
export function isRowIdPattern(pattern: string): boolean {
  if (!pattern.startsWith("^") || !pattern.endsWith(PATTERN_TAIL)) return false;
  const name = pattern.slice(1, -PATTERN_TAIL.length);
  return TABLE.test(name) && name === name.toLowerCase();
}

/** The broker refuses such a field too; this error shows the right form. */
export function checkRowId(table: string, schema: TableSchema): void {
  const name = prefix(table);
  const field = schema.properties.id;
  // Step 2 of the row ids removes the uuid form.
  const valid = field !== undefined && !("anyOf" in field) && field.type === "string" && schema.required.includes("id")
    && (field.format === "uuid" && (field.pattern === undefined || field.pattern === "\\S")
      // Another constraint could refuse every default id.
      || field.pattern === `^${name}${PATTERN_TAIL}`
        && Object.keys(field).every(key => ["type", "pattern", "title", "description"].includes(key)));
  if (!valid) {
    throw new TypeError(`Field "id": must be the required row id of the table: id: id(${JSON.stringify(table)}).`);
  }
}
