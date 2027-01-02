import { compareIndex, compareText, compiles, FORMATS, type Field, type FieldType, type Index, type TableSchema } from "./table-schema.ts";
import { isService, serviceName } from "./invoke-wire.ts";
import { isTableName, isTableSummaries, type TableSummary } from "./table-wire.ts";
import type { Service } from "./wire.ts";

export type Cell = { type: "null" } | { type: "bool"; value: boolean }
  | { type: "text"; value: string } | { type: "integer"; value: string } | { type: "real"; value: string }
  | { type: "json"; value: string };
export type Argument = { name: string; schema: Field; optional: boolean };
/** With `args`, a table function: `schema` is its output. */
export type Definition = { name: string; schema: TableSchema; indexes?: Index[]; source?: boolean; args?: Argument[] };
/** The rows of one call of a table function. */
export type FunctionRows = { columns: string[]; rows: Cell[][] };
export type RowChange = { before?: Cell[]; after?: Cell[] };
/** The net change of one source table in one transaction. */
export type TableChange = { table: string; columns: string[]; rows: RowChange[] };
/** The change of one source table. */
export type Rows = { table: string; columns: string[]; put: Cell[][]; delete: string[] };
export type Statement = { sql: string; params: Cell[] };
export type Query = { columns: string[]; rows: Cell[][]; row_count: string };
export type TableDescription = { name: string; owner: Service; definition: Definition };
type Item = { key: string; row: Cell[] };
type Put = Item & { after?: string };
export type DataOperation = { type: "define"; definition: Definition }
  | { type: "functions"; functions: Definition[] } | { type: "rows"; rows: Rows }
  | { type: "execute"; statement: Statement } | { type: "watch"; statement: Statement }
  | { type: "execute_batch"; statements: Statement[] }
  | { type: "next"; watch: string; after?: string } | { type: "unwatch"; watch: string } | { type: "changed"; functions: string[] }
  | { type: "tables"; query: string } | { type: "describe_table"; name: string }
  | { type: "migrate"; root: string; sql: string; services: { name: string; tables: Definition[] }[];
    drop: string[]; empty: string[]; check: boolean; backup: boolean };
export type DataResult = { type: "defined" } | { type: "changed" } | { type: "rows" } | { type: "executed"; result: Query }
  | { type: "batch"; results: Query[] }
  | { type: "reset"; watch: string; version: string; columns: string[]; items: Item[] }
  | { type: "patch"; watch: string; from: string; to: string; remove: string[]; put: Put[] }
  | { type: "idle"; watch: string; version: string } | { type: "unwatched"; watch: string }
  | { type: "tables"; tables: TableSummary[] } | { type: "table"; table: TableDescription }
  | { type: "migrated"; tables: MigratedTable[]; backup?: string };
export type MigratedTable = { name: string; old: string; new: string; kept: string; kind: "rebuilt" | "created" | "dropped" };

const KIB = 1024;
const MIB = 1024 * KIB;
const encoder = new TextEncoder();
const bytes = (value: string) => encoder.encode(value).byteLength;
const compact = (value: object) => bytes(JSON.stringify(value));
export const DATA_BYTES = 16 * MIB - 64 * KIB;
const RESULT_BYTES = 8 * MIB;
const BATCH_INPUT_BYTES = 8 * MIB;
const MAX_COLUMNS = 128;
const MAX_ROWS = 10000;
const QUERY_BYTES = 4096;
const MAX_CELLS = 250000;
export const MAX_PARAMS = 256;
export const MAX_DEFINITION_BYTES = MIB;
const text = (value: unknown): value is string => typeof value === "string" && value.isWellFormed();
const id = (value: unknown): value is string => text(value) && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/u.test(value);
const decimal = (value: unknown): value is string => text(value) && /^(?:0|[1-9][0-9]{0,19})$/u.test(value);
export const isDataToken = (value: unknown): value is string => decimal(value) && value !== "0"
  && BigInt(value) <= 18446744073709551615n;
const count = (value: unknown): value is string => decimal(value) && BigInt(value) <= 9223372036854775807n;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object"
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
function shape(value: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  return required.every(field => Object.hasOwn(value, field))
    && Object.keys(value).every(field => required.includes(field) || optional.includes(field));
}
function array<T>(value: unknown, limit: number, check: (item: unknown) => item is T): value is T[] {
  if (!Array.isArray(value) || value.length > limit) return false;
  for (let i = 0; i < value.length; i++) if (!Object.hasOwn(value, i) || !check(value[i])) return false;
  return true;
}
const unique = (values: string[]) => new Set(values).size === values.length;

function cell(value: unknown): value is Cell {
  if (!record(value)) return false;
  if (value.type === "null") return shape(value, ["type"]);
  if (!shape(value, ["type", "value"])) return false;
  const payload = value.value;
  switch (value.type) {
    case "bool": return typeof payload === "boolean";
    case "text": case "json": return text(payload);
    case "integer": return text(payload) && /^(?:0|-?[1-9][0-9]{0,18})$/u.test(payload)
      && BigInt(payload) >= -9223372036854775808n && BigInt(payload) <= 9223372036854775807n;
    case "real": return text(payload) && /^(?![7f]ff)[0-9a-f]{16}$/u.test(payload);
    default: return false;
  }
}

const finite = (value: unknown): value is number => Number.isFinite(value);
const length = (value: unknown) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 2147483647;
const BOUNDS = { minimum: finite, maximum: finite, exclusiveMinimum: finite, exclusiveMaximum: finite,
  multipleOf: (value: unknown) => finite(value) && value > 0 };
const FIELD_TYPES: Record<Exclude<FieldType["type"], "array" | "object">, { literal: (value: unknown) => value is unknown;
  keywords: Record<string, (value: unknown) => boolean> }> = {
  boolean: { literal: (value): value is boolean => typeof value === "boolean", keywords: {} },
  integer: { literal: (value): value is number => Number.isInteger(value), keywords: BOUNDS },
  number: { literal: finite, keywords: BOUNDS },
  string: { literal: text, keywords: { minLength: length, maxLength: length, pattern: value => text(value) && compiles(value),
    format: value => FORMATS.some(format => format === value) } },
};
function annotated(value: Record<string, unknown>): boolean {
  return ["title", "description"].every(key => !Object.hasOwn(value, key) || text(value[key]));
}
const optionalLength = (value: Record<string, unknown>, key: string) => !Object.hasOwn(value, key) || length(value[key]);
function containerType(value: Record<string, unknown>): boolean {
  const annotations = ["title", "description"];
  if (value.type === "array") {
    return shape(value, ["type", "items"], ["minItems", "maxItems", ...annotations]) && field(value.items)
      && optionalLength(value, "minItems") && optionalLength(value, "maxItems");
  }
  if (!shape(value, ["type", "properties", "required", "additionalProperties"], annotations)) return false;
  const { properties, required, additionalProperties: rest } = value;
  return record(properties) && Object.values(properties).every(field)
    && array(required, Infinity, text) && required.every((name, at) => Object.hasOwn(properties, name)
      && (at === 0 || compareText(required[at - 1]!, name) < 0))
    && (typeof rest === "boolean" || field(rest));
}
function fieldType(value: unknown): value is FieldType {
  if (!record(value) || typeof value.type !== "string") return false;
  if (value.type === "array" || value.type === "object") return annotated(value) && containerType(value);
  if (!Object.hasOwn(FIELD_TYPES, value.type)) return false;
  const { literal, keywords } = FIELD_TYPES[value.type as keyof typeof FIELD_TYPES];
  return annotated(value) && Object.entries(value).every(([key, argument]) => {
    if (key === "type" || key === "title" || key === "description") return true;
    if (key === "enum") return array(argument, Infinity, literal) && argument.length > 0;
    return Object.hasOwn(keywords, key) && keywords[key]!(argument);
  });
}
const nullType = (value: unknown) => record(value) && value.type === "null" && shape(value, ["type"]);
function field(value: unknown): value is Field {
  if (fieldType(value)) return true;
  if (!record(value) || !shape(value, ["anyOf"]) || !Array.isArray(value.anyOf) || value.anyOf.length !== 2) return false;
  return fieldType(value.anyOf[0]) && nullType(value.anyOf[1]);
}
function index(value: unknown, fields: object): value is Index {
  if (!record(value) || !shape(value, ["unique", "on"], ["where"]) || typeof value.unique !== "boolean") return false;
  const on = value.on;
  if (!Array.isArray(on) || on.length === 0 || !on.every(column => record(column) && shape(column, ["field", "desc"])
    && text(column.field) && Object.hasOwn(fields, column.field) && typeof column.desc === "boolean")) return false;
  const where = value.where;
  return new Set(on.map(column => column.field)).size === on.length
    && (!Object.hasOwn(value, "where") || text(where) && where !== "" && !where.includes("\0"));
}
function argument(value: unknown): value is Argument {
  if (!record(value) || !shape(value, ["name", "schema", "optional"]) || !id(value.name) || !field(value.schema)) return false;
  const kind = "anyOf" in value.schema ? value.schema.anyOf[0] : value.schema;
  return kind.type !== "array" && kind.type !== "object" && typeof value.optional === "boolean";
}
const table = (value: unknown): value is Definition => definition(value) && value.args === undefined;
const tableFunction = (value: unknown): value is Definition => definition(value) && value.args !== undefined;
function definition(value: unknown): value is Definition {
  if (!record(value) || !shape(value, ["name", "schema"], ["indexes", "source", "args"]) || !id(value.name)
    || Object.hasOwn(value, "source") && typeof value.source !== "boolean"
    || Object.hasOwn(value, "args") && (value.source === true || Object.hasOwn(value, "indexes")
      || !array(value.args, MAX_COLUMNS, argument) || !unique(value.args.map(({ name }) => name)))) return false;
  const schema = value.schema;
  if (!record(schema) || !shape(schema, ["type", "properties", "required", "additionalProperties"], ["title", "description"])
    || !annotated(schema) || schema.type !== "object" || schema.additionalProperties !== false
    || !record(schema.properties) || !array(schema.required, MAX_COLUMNS, id) || !unique(schema.required)) return false;
  const entries = Object.entries(schema.properties);
  const properties = schema.properties;
  const indexes = Object.hasOwn(value, "indexes") ? value.indexes : [];
  if (!Array.isArray(indexes) || !indexes.every((entry): entry is Index => index(entry, properties))
    || indexes.some((entry, at) => at > 0 && compareIndex(indexes[at - 1] as Index, entry) >= 0)) return false;
  return entries.length > 0 && entries.length <= MAX_COLUMNS && entries.every(([name, value]) => id(name) && field(value))
    && schema.required.every(name => Object.hasOwn(properties, name)) && compact(value) <= MAX_DEFINITION_BYTES;
}

export function isTableDescription(value: unknown): value is TableDescription {
  return record(value) && shape(value, ["name", "owner", "definition"]) && isTableName(value.name)
    && isService(value.owner) && definition(value.definition);
}

function statementCharge(value: unknown): number | undefined {
  if (!record(value) || !shape(value, ["sql", "params"]) || !text(value.sql)) return;
  const sql = bytes(value.sql);
  if (sql > 64 * KIB || !array(value.params, MAX_PARAMS, cell) || value.params.some(param => param.type === "json")) return;
  const total = charge(sql, value.params);
  if (total - 32 - sql <= MIB) return total;
}
function batchFits(value: unknown, budget: number, charge: (entry: unknown) => number | undefined): boolean {
  if (!Array.isArray(value) || value.length === 0) return false;
  for (const entry of value) {
    const cost = charge(entry);
    if (cost === undefined || cost > budget) return false;
    budget -= cost;
  }
  return true;
}
const textBytes = (cell: Cell): number => cell.type === "text" || cell.type === "json" ? bytes(cell.value) : 0;
const charge = (sql: number, params: Cell[]) => params.reduce((total, cell) => total + 16 + textBytes(cell), 32 + sql);
const mib = (size: number) => (Math.ceil(size / MIB * 10) / 10).toFixed(1);
/** Why the batch is too large to send, if it is. */
export function batchExcess(statements: Statement[]): string | undefined {
  const total = statements.reduce((sum, { sql, params }) => sum + charge(bytes(sql), params), 0);
  if (total > BATCH_INPUT_BYTES) return `the batch has ${mib(total)} MiB; the limit is 8 MiB. Split it.`;
  const size = compact({ type: "execute_batch", statements });
  if (size > DATA_BYTES) return `the batch has ${mib(size)} MiB as a message; the limit is 15.9 MiB. Split it.`;
}
function columnCharge(value: unknown): { width: number; charge: number } | undefined {
  if (!array(value, MAX_COLUMNS, text) || !unique(value)) return;
  let charge = 0;
  for (const column of value) {
    const size = bytes(column);
    if (size > 256) return;
    charge += 32 + 6 * size;
  }
  return { width: value.length, charge };
}
function rowsCharge<T>(entries: T[], width: number, rowOf: (entry: T) => Cell[], charge: number): number | undefined {
  if (entries.length * width > MAX_CELLS) return;
  for (const entry of entries) {
    const row = rowOf(entry);
    if (row.length !== width) return;
    charge += row.reduce((total, cell) => total + 32 + 6 * textBytes(cell), 32);
    if (charge > RESULT_BYTES) return;
  }
  return charge;
}
export function row(value: unknown): value is Cell[] { return array(value, MAX_COLUMNS, cell); }
function queryCharge(value: unknown): number | undefined {
  if (!record(value) || !shape(value, ["columns", "rows", "row_count"])
    || !array(value.rows, MAX_ROWS, row) || !count(value.row_count)) return;
  const columns = columnCharge(value.columns);
  if (!columns || (columns.width === 0 ? value.rows.length !== 0 : value.row_count !== String(value.rows.length))) return;
  return rowsCharge(value.rows, columns.width, row => row, columns.charge);
}
const item = (value: unknown): value is Item => record(value) && shape(value, ["key", "row"])
  && isDataToken(value.key) && row(value.row);
const put = (value: unknown): value is Put => record(value) && shape(value, ["key", "row"], ["after"])
  && isDataToken(value.key) && row(value.row) && (!Object.hasOwn(value, "after") || isDataToken(value.after));

const serviceTables = (value: unknown): value is { name: string; tables: Definition[] } => record(value)
  && shape(value, ["name", "tables"]) && serviceName(value.name) && array(value.tables, Infinity, table);
const migratedTable = (value: unknown): value is MigratedTable => record(value)
  && shape(value, ["name", "old", "new", "kept", "kind"]) && isTableName(value.name) && count(value.old) && count(value.new)
  && count(value.kept)
  && (value.kind === "rebuilt" || value.kind === "created" || value.kind === "dropped");

function rows(value: unknown): value is Rows {
  if (!record(value) || !shape(value, ["table", "columns", "put", "delete"]) || !id(value.table)
    || !columnCharge(value.columns) || !array(value.delete, Infinity, text)) return false;
  const width = (value.columns as string[]).length;
  return array(value.put, Infinity, row)
    && value.put.every(cells => cells.length === width && !cells.some(cell => cell.type === "json"));
}

export function isFunctionRows(value: unknown): value is FunctionRows {
  if (!record(value) || !shape(value, ["columns", "rows"]) || !columnCharge(value.columns)) return false;
  const width = (value.columns as string[]).length;
  return array(value.rows, Infinity, row) && value.rows.every(cells => cells.length === width);
}

export function isTableChange(value: unknown): value is TableChange {
  if (!record(value) || !shape(value, ["table", "columns", "rows"]) || !id(value.table) || !columnCharge(value.columns)) return false;
  const width = (value.columns as string[]).length;
  const side = (cells: unknown) => row(cells) && cells.length === width;
  return array(value.rows, Infinity, (change): change is RowChange => record(change) && shape(change, [], ["before", "after"])
    && Object.values(change).length > 0 && Object.values(change).every(side));
}

function operationShape(value: unknown): value is DataOperation {
  if (!record(value)) return false;
  switch (value.type) {
    case "define": return shape(value, ["type", "definition"]) && table(value.definition);
    case "functions": return shape(value, ["type", "functions"]) && array(value.functions, Infinity, tableFunction);
    case "rows": return shape(value, ["type", "rows"]) && rows(value.rows);
    case "execute": case "watch": return shape(value, ["type", "statement"]) && statementCharge(value.statement) !== undefined;
    case "execute_batch": return shape(value, ["type", "statements"]) && batchFits(value.statements, BATCH_INPUT_BYTES, statementCharge);
    case "next": return shape(value, ["type", "watch"], ["after"]) && isDataToken(value.watch)
      && (!Object.hasOwn(value, "after") || isDataToken(value.after));
    case "unwatch": return shape(value, ["type", "watch"]) && isDataToken(value.watch);
    case "changed": return shape(value, ["type", "functions"]) && array(value.functions, Infinity, id);
    case "tables": return shape(value, ["type", "query"]) && text(value.query) && bytes(value.query) <= QUERY_BYTES;
    case "describe_table": return shape(value, ["type", "name"]) && isTableName(value.name);
    case "migrate": return shape(value, ["type", "root", "sql", "services", "drop", "empty", "check", "backup"])
      && text(value.root) && text(value.sql) && array(value.services, Infinity, serviceTables)
      && array(value.drop, Infinity, isTableName) && array(value.empty, Infinity, isTableName)
      && typeof value.check === "boolean" && typeof value.backup === "boolean";
    default: return false;
  }
}

function resultShape(value: unknown): value is DataResult {
  if (!record(value)) return false;
  switch (value.type) {
    case "defined": case "rows": case "changed": return shape(value, ["type"]);
    case "executed": return shape(value, ["type", "result"]) && queryCharge(value.result) !== undefined;
    case "batch": return shape(value, ["type", "results"]) && batchFits(value.results, RESULT_BYTES, queryCharge);
    case "reset": {
      if (!shape(value, ["type", "watch", "version", "columns", "items"]) || !isDataToken(value.watch)
        || !isDataToken(value.version) || !array(value.items, MAX_ROWS, item)) return false;
      const columns = columnCharge(value.columns);
      const keys = new Set<string>();
      return columns !== undefined && value.items.every(({ key }) => !keys.has(key) && keys.add(key))
        && rowsCharge(value.items, columns.width, item => item.row, columns.charge) !== undefined;
    }
    case "patch": {
      if (!shape(value, ["type", "watch", "from", "to", "remove", "put"]) || !isDataToken(value.watch)
        || !isDataToken(value.from) || !isDataToken(value.to) || BigInt(value.to) !== BigInt(value.from) + 1n
        || !array(value.remove, MAX_ROWS, isDataToken) || !array(value.put, MAX_ROWS, put)) return false;
      const pending = new Set<string>();
      for (const put of value.put) pending.add(put.key);
      const removed = new Set(value.remove);
      const predecessors = new Set<string | undefined>();
      const width = value.put[0]?.row.length ?? 0;
      return pending.size === value.put.length && removed.size === value.remove.length
        && value.put.every(put => {
          if (predecessors.has(put.after) || put.after !== undefined && (pending.has(put.after) || removed.has(put.after))) return false;
          predecessors.add(put.after);
          pending.delete(put.key);
          removed.delete(put.key);
          return true;
        }) && rowsCharge(value.put, width, put => put.row, 0) !== undefined;
    }
    case "idle": return shape(value, ["type", "watch", "version"]) && isDataToken(value.watch) && isDataToken(value.version);
    case "unwatched": return shape(value, ["type", "watch"]) && isDataToken(value.watch);
    case "tables": return shape(value, ["type", "tables"]) && isTableSummaries(value.tables);
    case "table": return shape(value, ["type", "table"]) && isTableDescription(value.table);
    case "migrated": return shape(value, ["type", "tables"], ["backup"]) && array(value.tables, Infinity, migratedTable)
      && (!Object.hasOwn(value, "backup") || text(value.backup));
    default: return false;
  }
}

export function isDataOperation(value: unknown): value is DataOperation {
  return operationShape(value) && compact(value) <= DATA_BYTES;
}

export function isDataResult(value: unknown): value is DataResult {
  return resultShape(value) && compact(value) <= DATA_BYTES;
}

type Sent = { type: Exclude<DataOperation["type"], "describe_table"> } | { type: "describe_table"; name: string };

/** The operations which can run in a transaction. */
export function takesTx<T extends { type: string }>(op: T): op is Extract<T, { type: "execute" | "rows" }> {
  return op.type === "execute" || op.type === "rows";
}
export function matchesData(operation: Sent, result: DataResult): boolean {
  switch (operation.type) {
    case "define": case "functions": return result.type === "defined";
    case "rows": return result.type === "rows";
    case "execute": return result.type === "executed";
    case "execute_batch": return result.type === "batch";
    case "watch": return result.type === "reset";
    case "next": return result.type === "reset" || result.type === "patch" || result.type === "idle";
    case "unwatch": return result.type === "unwatched";
    case "changed": return result.type === "changed";
    case "tables": return result.type === "tables";
    case "migrate": return result.type === "migrated";
    // Table names are ASCII.
    case "describe_table": return result.type === "table" && result.table.name.toLowerCase() === operation.name.toLowerCase();
  }
}
