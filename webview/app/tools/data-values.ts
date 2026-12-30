import type { Cell } from "./data-wire.ts";

export type SqlScalar = null | boolean | string | number;
export type SqlRow = Readonly<Record<string, SqlScalar>>;

const bits = new DataView(new ArrayBuffer(8));

export function encodeScalar(value: SqlScalar): Cell {
  if (value === null) return { type: "null" };
  switch (typeof value) {
    case "boolean": return { type: "bool", value };
    case "string": return { type: "text", value };
    case "number": {
      if (!Number.isFinite(value)) throw new RangeError("SQL number must be finite.");
      if (Number.isSafeInteger(value) && !Object.is(value, -0)) return { type: "integer", value: String(value) };
      bits.setFloat64(0, value);
      return { type: "real", value: bits.getBigUint64(0).toString(16).padStart(16, "0") };
    }
    default: throw new TypeError("Invalid SQL parameter.");
  }
}

/** Only a reply of the broker has one: the statement ran. */
export class UnsafeIntegerError extends RangeError {}

export function safeInteger(value: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new UnsafeIntegerError("SQL integer is outside the safe number range.");
  return number;
}

function decodeScalar(cell: Cell): SqlScalar {
  switch (cell.type) {
    case "null": return null;
    case "bool": case "text": return cell.value;
    case "integer": return safeInteger(cell.value);
    case "real":
      bits.setBigUint64(0, BigInt(`0x${cell.value}`));
      return bits.getFloat64(0);
  }
}

export function decodeRow(columns: string[], row: Cell[]): SqlRow {
  return Object.freeze(Object.fromEntries(columns.map((column, i) => [column, decodeScalar(row[i]!)])));
}
