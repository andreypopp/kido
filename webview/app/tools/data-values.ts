import type { Cell } from "./data-wire.ts";

export type SqlScalar = null | boolean | string | number;
/** A list or a plain object is stored as JSON text. */
export type SqlValue = SqlScalar | readonly SqlValue[] | { readonly [key: string]: SqlValue | undefined };
export type SqlRow = Readonly<Record<string, SqlValue>>;

const bits = new DataView(new ArrayBuffer(8));

/** The compact JSON of a list or a plain object, with sorted keys, so that equal values have equal text. */
export function jsonText(value: object, parameter: number): string {
  const open = new Set<object>();
  function write(value: unknown, path: string): string {
    const refused = (problem: string, kind = TypeError) => new kind(`SQL parameter ${parameter}, ${path || "the value"}: ${problem}.`);
    const quoted = (text: string) => {
      if (!text.isWellFormed()) throw refused("a text has a lone surrogate");
      return JSON.stringify(text);
    };
    switch (typeof value) {
      case "string": return quoted(value);
      case "boolean": return String(value);
      case "number":
        if (!Number.isFinite(value)) throw refused("a number must be finite", RangeError);
        return JSON.stringify(value);
      case "object": break;
      default: throw refused(`${typeof value} is not a JSON value`);
    }
    if (value === null) return "null";
    if (open.has(value)) throw refused("the value contains itself");
    open.add(value);
    let text: string;
    if (Array.isArray(value)) {
      text = `[${Array.from(value, (item, i) => write(item, `${path}[${i}]`)).join(",")}]`;
    } else {
      // Object.prototype of any realm has no prototype.
      const prototype = Object.getPrototypeOf(value) as object | null;
      if (prototype !== null && Object.getPrototypeOf(prototype) !== null) throw refused("only a plain object is a JSON object");
      const fields = Object.keys(value).sort().flatMap(key => {
        const field = (value as Record<string, unknown>)[key];
        const at = /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
        return field === undefined ? [] : [`${quoted(key)}:${write(field, at)}`];
      });
      text = `{${fields.join(",")}}`;
    }
    open.delete(value);
    return text;
  }
  return write(value, "");
}

/** `parameter` is the number of the parameter, from 1. */
export function encodeValue(value: SqlValue, parameter: number): Cell {
  if (value === null) return { type: "null" };
  if (typeof value === "object") return { type: "text", value: jsonText(value, parameter) };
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

/** A value of a reply of the broker which the SDK cannot give: the statement ran. */
export class SqlResultError extends RangeError {}
export class UnsafeIntegerError extends SqlResultError {}
export class JsonColumnError extends SqlResultError {}

/** True only if the first word is SELECT or VALUES. A `WITH` statement can write. */
export function onlyReads(sql: string): boolean {
  // A comment must not give back a part of itself to the word.
  return /^(?:[ \t\n\f\r]|--[^\n]*(?:\n|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)*(?:select|values)\b/iu.test(sql);
}

export function safeInteger(value: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new UnsafeIntegerError("SQL integer is outside the safe number range.");
  return number;
}

function decodeJsonCell(text: string, column: string): SqlValue {
  let value: unknown;
  try {
    // Snapshots of a watch share rows. The reviver keeps a key "__proto__" as a property.
    value = JSON.parse(text, (_, item: unknown) => typeof item === "object" && item !== null ? Object.freeze(item) : item);
  } catch {}
  if (typeof value !== "object" || value === null) {
    throw new JsonColumnError(`Column ${JSON.stringify(column)} is not a list or an object: a UNION mixes it with `
      + "other text. json(column) gives the text.");
  }
  return value as SqlValue;
}

function decodeValue(cell: Cell, column: string): SqlValue {
  switch (cell.type) {
    case "null": return null;
    case "bool": case "text": return cell.value;
    case "json": return decodeJsonCell(cell.value, column);
    case "integer": return safeInteger(cell.value);
    case "real":
      bits.setBigUint64(0, BigInt(`0x${cell.value}`));
      return bits.getFloat64(0);
  }
}

export function decodeRow(columns: string[], row: Cell[]): SqlRow {
  return Object.freeze(Object.fromEntries(columns.map((column, i) => [column, decodeValue(row[i]!, column)])));
}
