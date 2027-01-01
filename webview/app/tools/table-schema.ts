import { decodeJson, encodeJson } from "./invoke-wire.ts";
import { isRowIdPattern } from "../row-id.ts";

export const FORMATS = ["uuid", "date-time", "date", "time", "email", "uri"] as const;
const NUMBER_KEYWORDS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"] as const;
const STRING_KEYWORDS = ["minLength", "maxLength", "pattern", "format"] as const;
const ARRAY_KEYWORDS = ["items", "minItems", "maxItems"] as const;
const OBJECT_KEYWORDS = ["properties", "required", "additionalProperties"] as const;
// The depth of a schema that decodeJson() accepts.
const MAX_DEPTH = 64;
const MAX_LENGTH = 2147483647;

/** Whether pi-schema can compile the pattern. The broker accepts fewer patterns. */
export function compiles(pattern: string): boolean {
  return ["u", ""].some(flags => {
    try {
      new RegExp(pattern, flags);
      return true;
    } catch {
      return false;
    }
  });
}

type Annotations = { title?: string; description?: string };
export type FieldType = Annotations & (
  | { type: "boolean"; enum?: boolean[] }
  | ({ type: "integer" | "number"; enum?: number[] } & { [K in typeof NUMBER_KEYWORDS[number]]?: number })
  | { type: "string"; enum?: string[]; minLength?: number; maxLength?: number; pattern?: string;
    format?: typeof FORMATS[number] }
  | { type: "array"; items: Field; minItems?: number; maxItems?: number }
  | { type: "object"; properties: Record<string, Field>; required: string[]; additionalProperties: boolean | Field }
);
export type Field = FieldType | { anyOf: [FieldType, { type: "null" }] };
export type TableSchema = Annotations & {
  type: "object"; properties: Record<string, Field>; required: string[]; additionalProperties: false;
};

type Node = Record<string, unknown>;
type Literal = boolean | string | number;
type TypeName = FieldType["type"];
// The order of a union must not change a definition.
const sorted = <T extends Literal>(values: T[]): T[] => values.toSorted((a, b) => a < b ? -1 : a > b ? 1 : 0);
// `type` is absent when only null is accepted. `literal` means that `enum` is the whole constraint.
type Parsed = { type?: FieldType; nullable: boolean; literal: boolean };

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);
const isTypeName = (value: unknown): value is TypeName =>
  value === "boolean" || value === "integer" || value === "number" || value === "string"
  || value === "array" || value === "object";
/** A step of a path of an error: `.name`, or `["..."]` for a name that is no identifier. */
const segment = (name: string) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`;
const failAt = (path: string) => (message: string): never => {
  throw new TypeError(`Field "${path}": ${message}`);
};

function annotations(node: Node, fail: (message: string) => never): Annotations {
  const result: Annotations = {};
  for (const key of ["title", "description"] as const) {
    if (!Object.hasOwn(node, key)) continue;
    const value = node[key];
    if (typeof value !== "string") fail(`keyword "${key}" must be a string.`);
    result[key] = value;
  }
  return result;
}

function literals(node: Node, fail: (message: string) => never): (Literal | null)[] | undefined {
  let values: unknown[] | undefined;
  if (Object.hasOwn(node, "enum")) {
    if (!Array.isArray(node.enum) || node.enum.length === 0) fail(`keyword "enum" must be a non-empty array.`);
    values = [...new Set<unknown>(node.enum)];
  }
  if (Object.hasOwn(node, "const")) {
    if (values !== undefined && !values.includes(node.const)) fail(`keyword "const" is not one of the "enum" values.`);
    values = [node.const];
  }
  const keyword = Object.hasOwn(node, "const") ? "const" : "enum";
  return values?.map(value => value === null || typeof value === "boolean" || typeof value === "string"
    || typeof value === "number" ? value : fail(`keyword "${keyword}" has a value that is not a literal.`));
}

function matches(type: TypeName, value: Literal | null): boolean {
  if (type === "integer") return Number.isInteger(value);
  return typeof value === type;
}

function typeOf(values: Literal[], fail: (message: string) => never): TypeName {
  if (values.every(value => typeof value === "string")) return "string";
  if (values.every(value => typeof value === "boolean")) return "boolean";
  if (values.every(value => typeof value === "number")) {
    return values.every(value => Number.isSafeInteger(value)) ? "integer" : "number";
  }
  return fail("literal values of different types are not supported.");
}

function union(node: Node, fail: (message: string) => never, path: string): Parsed {
  for (const key of Object.keys(node)) {
    if (key !== "anyOf" && key !== "title" && key !== "description") {
      fail(`keyword "${key}" is not supported next to "anyOf".`);
    }
  }
  if (!Array.isArray(node.anyOf) || node.anyOf.length === 0) fail(`keyword "anyOf" must be a non-empty array.`);
  const branches = node.anyOf.map(branch => parse(branch, path));
  const nullable = branches.some(branch => branch.nullable);
  const outer = annotations(node, fail);
  const typed = branches.filter((branch): branch is Parsed & { type: FieldType } => branch.type !== undefined);
  const [first, ...rest] = typed;
  if (first === undefined) return { nullable, literal: true };
  if (rest.length === 0) {
    const own = first.type.title !== undefined || first.type.description !== undefined;
    return { type: own ? first.type : { ...first.type, ...outer }, nullable, literal: first.literal };
  }
  if (!typed.every(branch => branch.literal)) fail(`keyword "anyOf" is supported only for null and literal values.`);
  const values = [...new Set(typed.flatMap((branch): Literal[] => "enum" in branch.type ? branch.type.enum ?? [] : []))];
  let type = typeOf(values, fail);
  if (type === "integer" && typed.some(branch => branch.type.type === "number")) type = "number";
  return { type: { type, ...outer, enum: sorted(values) } as FieldType, nullable, literal: true };
}

/** The canonical form of a value inside a list or an object. */
function nested(node: unknown, path: string): Field {
  const { type, nullable } = parse(node, path);
  if (type === undefined) return failAt(path)(`type "null" alone is not supported.`);
  // parse() has moved the annotations of the wrapper to the type.
  return nullable ? { anyOf: [type, { type: "null" }] } : type;
}

/** `required` as the names of `properties`, each one once. */
function requiredNames(node: Node, properties: Node, fail: (message: string) => never): string[] {
  const required = Object.hasOwn(node, "required") ? node.required : [];
  if (!Array.isArray(required)) fail(`keyword "required" must be an array.`);
  return [...new Set<unknown>(required)].map(name => typeof name === "string" && Object.hasOwn(properties, name)
    ? name : fail(`keyword "required" names ${JSON.stringify(name)}, which is not a field.`));
}

function length(node: Node, key: string, fail: (message: string) => never): number {
  const value = node[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_LENGTH) {
    return fail(`keyword "${key}" must be an integer from 0 to ${MAX_LENGTH}.`);
  }
  return value;
}

function container(node: Node, type: "array" | "object", names: Annotations,
  fail: (message: string) => never, path: string): FieldType {
  const applies: readonly string[] = type === "array" ? ARRAY_KEYWORDS : OBJECT_KEYWORDS;
  for (const key of Object.keys(node)) {
    if (key !== "type" && key !== "title" && key !== "description" && !applies.includes(key)) {
      fail(`keyword "${key}" does not apply to type "${type}".`);
    }
  }
  if (type === "array") {
    if (!Object.hasOwn(node, "items")) fail(`keyword "items" is required.`);
    const items = nested(node.items, `${path}[]`);
    const bounds: { minItems?: number; maxItems?: number } = {};
    for (const key of ["minItems", "maxItems"] as const) {
      if (Object.hasOwn(node, key)) bounds[key] = length(node, key, fail);
    }
    return { type, items, ...names, ...bounds };
  }
  const properties = Object.hasOwn(node, "properties") ? node.properties : {};
  if (!isNode(properties)) fail(`keyword "properties" must be an object.`);
  const required = requiredNames(node, properties, fail).toSorted(compareText);
  const rest = Object.hasOwn(node, "additionalProperties") ? node.additionalProperties : true;
  return {
    type, ...names,
    properties: Object.fromEntries(Object.entries(properties).map(([name, value]) =>
      [name, nested(value, path + segment(name))])),
    required,
    additionalProperties: typeof rest === "boolean" ? rest : nested(rest, `${path}[*]`),
  };
}

function parse(node: unknown, path: string): Parsed {
  const fail: (message: string) => never = failAt(path);
  if (!isNode(node)) fail("the schema must be an object.");
  if (Object.hasOwn(node, "anyOf")) return union(node, fail, path);
  const known: readonly string[] = ["type", "enum", "const", "title", "description",
    ...NUMBER_KEYWORDS, ...STRING_KEYWORDS, ...ARRAY_KEYWORDS, ...OBJECT_KEYWORDS];
  for (const key of Object.keys(node)) if (!known.includes(key)) fail(`keyword "${key}" is not supported.`);
  const explicit = node.type;
  if (Object.hasOwn(node, "type") && explicit !== "null" && !isTypeName(explicit)) {
    fail(`keyword "type" has an unsupported value.`);
  }
  if (explicit === "array" || explicit === "object") {
    return { type: container(node, explicit, annotations(node, fail), fail, path), nullable: false, literal: false };
  }
  for (const key of [...ARRAY_KEYWORDS, ...OBJECT_KEYWORDS]) {
    if (Object.hasOwn(node, key)) fail(`keyword "${key}" does not apply to type "${String(explicit ?? "null")}".`);
  }
  const all = literals(node, fail);
  const names = annotations(node, fail);
  const values = all?.filter(value => value !== null);
  let type: TypeName | undefined;
  if (isTypeName(explicit)) {
    if (all?.some(value => !matches(explicit, value))) {
      fail(`keyword "${Object.hasOwn(node, "enum") ? "enum" : "const"}" has a value that is not of type "${explicit}".`);
    }
    type = explicit;
  } else if (explicit === "null") {
    if (values?.length) fail(`keyword "type" does not agree with the literal values.`);
  } else if (values === undefined) {
    fail(`keyword "type" is required.`);
  } else if (values.length > 0) {
    type = typeOf(values, fail);
  }
  const applies: readonly string[] = type === "string" ? STRING_KEYWORDS
    : type === "integer" || type === "number" ? NUMBER_KEYWORDS : [];
  const constraints: Node = {};
  for (const key of [...NUMBER_KEYWORDS, ...STRING_KEYWORDS]) {
    if (!Object.hasOwn(node, key)) continue;
    if (!applies.includes(key)) fail(`keyword "${key}" does not apply to type "${type ?? "null"}".`);
    const value = node[key];
    if (key === "pattern") {
      if (value !== "\\S" && (typeof value !== "string" || !isRowIdPattern(value))) {
        fail(`keyword "pattern" supports only "\\S" and id().`);
      }
    } else if (key === "format") {
      if (!FORMATS.some(format => format === value)) fail(`keyword "format" has an unsupported value.`);
    } else if (key === "minLength" || key === "maxLength") {
      length(node, key, fail);
    } else if (typeof value !== "number" || (key === "multipleOf" && value <= 0)) {
      fail(`keyword "${key}" must be a ${key === "multipleOf" ? "positive " : ""}number.`);
    }
    constraints[key] = value;
  }
  if (type === undefined) return { nullable: true, literal: true };
  return {
    type: { type, ...names, ...values === undefined ? {} : { enum: sorted(values) }, ...constraints } as FieldType,
    nullable: all?.includes(null) ?? false,
    literal: values !== undefined && Object.keys(constraints).length === 0,
  };
}

function data(value: unknown): [string, unknown][] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(Object.getOwnPropertyDescriptors(value)).map(([key, field]) => [key, field.value]);
}

// What the snapshot refuses without saying it: a non-finite number and a deep schema. It calls no accessor.
function explain(value: unknown, path: string[], depth: number): void {
  if (typeof value === "number" && !Number.isFinite(value) && path[0] === "properties" && path.length > 2) {
    const field = path.slice(1, -1).reduce((text, key, at) => at === 0 ? key
      : key === "properties" ? text : key === "items" ? `${text}[]` : text + segment(key), "");
    failAt(field)(`keyword "${path.at(-1)}" must be a finite number.`);
  }
  if (typeof value !== "object" || value === null) return;
  if (depth >= MAX_DEPTH) throw new TypeError(`Table: the schema is nested deeper than ${MAX_DEPTH} levels.`);
  for (const [key, child] of data(value)) explain(child, [...path, key], depth + 1);
}

function snapshot(schema: unknown): unknown {
  try {
    // The byte limit of a definition is for data-client.ts.
    const unlimited = { bytes: Infinity, values: Infinity };
    return decodeJson(encodeJson(schema, "table schema", unlimited), unlimited);
  } catch {
    explain(schema, [], 0);
    throw new TypeError("Table: the schema must be plain JSON data.");
  }
}

export function tableSchema(schema: unknown): TableSchema {
  const fail: (message: string) => never = message => { throw new TypeError(`Table: ${message}`); };
  const root = snapshot(schema);
  if (!isNode(root)) fail("the schema must be an object.");
  const known = ["type", "properties", "required", "additionalProperties", "title", "description"];
  for (const key of Object.keys(root)) if (!known.includes(key)) fail(`keyword "${key}" is not supported.`);
  if (root.type !== "object") fail(`keyword "type" must be "object".`);
  if (root.additionalProperties !== false) fail(`keyword "additionalProperties" must be false.`);
  const properties = root.properties;
  if (!isNode(properties)) fail(`keyword "properties" must be an object.`);
  const names = requiredNames(root, properties, fail);
  const fields = Object.entries(properties).map(([name, node]): [string, Field] => [name, nested(node, name)]);
  return {
    type: "object", ...annotations(root, fail), properties: Object.fromEntries(fields),
    required: names, additionalProperties: false,
  };
}

export type Index = { unique: boolean; on: { field: string; desc: boolean }[]; where?: string };
/** A list of field names, each with an optional " asc" or " desc", or a partial index. */
export type IndexEntry = readonly string[] | { on: readonly string[]; where: string };
export type IndexLists = { indexes?: readonly IndexEntry[]; unique?: readonly IndexEntry[] };

// The order of Rust strings, which `<` does not give beyond U+FFFF.
export function compareText(a: string, b: string): number {
  const left = Array.from(a), right = Array.from(b);
  const at = left.findIndex((point, i) => point !== right[i]);
  if (at < 0 || at >= right.length) return left.length - right.length;
  return left[at]!.codePointAt(0)! - right[at]!.codePointAt(0)!;
}
/** The canonical order of a definition's indexes, the same as the broker's. */
export function compareIndex(a: Index, b: Index): number {
  if (a.unique !== b.unique) return a.unique ? 1 : -1;
  for (const [at, column] of a.on.entries()) {
    const other = b.on[at];
    if (!other) return 1;
    const order = compareText(column.field, other.field) || Number(column.desc) - Number(other.desc);
    if (order) return order;
  }
  if (a.on.length !== b.on.length) return -1;
  if (a.where === undefined || b.where === undefined) return Number(a.where !== undefined) - Number(b.where !== undefined);
  return compareText(a.where, b.where);
}

export function tableIndexes(lists: IndexLists, table: Pick<TableSchema, "properties">): Index[] {
  const all = (["indexes", "unique"] as const).flatMap(list => {
    const entries: unknown = lists[list] ?? [];
    if (!Array.isArray(entries)) throw new TypeError(`Option "${list}" must be a list of indexes.`);
    return entries.map((entry: unknown, at): Index => {
      const fail = (problem: string): never => { throw new TypeError(`Index ${list}[${at}]: ${problem}.`); };
      const partial = typeof entry === "object" && entry !== null && !Array.isArray(entry)
        ? entry as Record<string, unknown> : undefined;
      if (partial && Object.keys(partial).some(key => key !== "on" && key !== "where")) fail('only "on" and "where" are allowed');
      const names: unknown = partial ? partial.on : entry;
      if (!Array.isArray(names) || names.length === 0) fail("must name at least one field");
      const seen = new Set<string>();
      const on = (names as unknown[]).map(name => {
        const match = typeof name === "string" ? /^(\S+?)(?: (asc|desc))?$/.exec(name) : null;
        const field = match?.[1];
        if (field === undefined || !Object.hasOwn(table.properties, field)) return fail(`${JSON.stringify(name)} is not a field of the table`);
        if (seen.has(field)) fail(`field "${field}" is repeated`);
        seen.add(field);
        return { field, desc: match![2] === "desc" };
      });
      const index: Index = { unique: list === "unique", on };
      if (partial) {
        const where = typeof partial.where === "string" ? partial.where.trim() : "";
        if (!where || where.includes("\0") || !where.isWellFormed()) fail('"where" must be an SQL condition');
        index.where = where;
      }
      return index;
    });
  }).toSorted(compareIndex);
  const repeated = all.find((index, at) => at > 0 && compareIndex(all[at - 1]!, index) === 0);
  if (repeated) throw new TypeError(`Index on ${repeated.on.map(c => c.field).join(", ")} is listed twice.`);
  return all;
}
