import { isService } from "./invoke-wire.ts";
import type { Service } from "./wire.ts";

const NESTED_BYTES = 16 * 1024 * 1024 - 64 * 1024 - '{"type":"tables","tables":}'.length;
const encoder = new TextEncoder();
const tableName = /^[a-z][a-z0-9_]{0,47}\.[A-Za-z_][A-Za-z0-9_]{0,62}(?![\s\S])/;

export type TableField = { name: string; type: string };
export type TableSummary = { name: string; owner: Service; title?: string; description?: string; fields: TableField[]; args?: TableField[] };

const text = (value: unknown): value is string => typeof value === "string" && value.isWellFormed();

function record(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

export const isTableName = (value: unknown): value is string => typeof value === "string" && tableName.test(value);

const tableField = (value: unknown): value is TableField =>
  record(value, ["name", "type"]) && text(value.name) && text(value.type);

const summary = (value: unknown): value is TableSummary =>
  record(value, ["name", "owner", "fields"], ["title", "description", "args"]) && isTableName(value.name)
  && isService(value.owner)
  && ["title", "description"].every(key => !Object.hasOwn(value, key) || text(value[key]))
  && Array.isArray(value.fields) && value.fields.every(tableField)
  && (!Object.hasOwn(value, "args") || Array.isArray(value.args) && value.args.every(tableField));

export function isTableSummaries(value: unknown): value is TableSummary[] {
  return Array.isArray(value) && value.every(summary)
    && encoder.encode(JSON.stringify(value)).length <= NESTED_BYTES;
}
