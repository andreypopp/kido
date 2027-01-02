import { type Properties, type Schema, type StaticObject } from "@earendil-works/pi-schema";
import { requestData, type DataPort } from "./data-access.ts";
import { decodeRow } from "./data-values.ts";
import { DATA_BYTES, type Argument, type Cell, type Definition, type FunctionRows } from "./data-wire.ts";
import { dropNulls, validator, type JsonSchema } from "./definitions.ts";
import { refuseInside, type Guard } from "./guard.ts";
import { columnsOf, rowEncoder } from "./rows.ts";
import { tableSchema } from "./table-schema.ts";
import type { Service as Identity } from "./wire.ts";

type Context = { readonly caller: Identity; readonly signal: AbortSignal };
type FunctionDefinition<I extends Properties, O extends Properties> = {
  readonly description: string;
  readonly input: Schema<StaticObject<I>>;
  readonly output: Schema<StaticObject<O>>;
  run(args: StaticObject<NoInfer<I>>, context: Context):
    readonly StaticObject<NoInfer<O>>[] | Promise<readonly StaticObject<NoInfer<O>>[]>;
};

declare class RegisteredFunction {
  private readonly registeredFunction: void;
}
export type TableFunction = RegisteredFunction;

const functions = new WeakMap<object, FunctionDefinition<Properties, Properties>>();

export const tableFunction = (<I extends Properties, O extends Properties>(definition: FunctionDefinition<I, O>) => {
  const { description, input, output, run } = definition;
  if (typeof description !== "string") throw new TypeError("Expected a table function description.");
  if (typeof run !== "function") throw new TypeError("Expected a table function run().");
  const checked = Object.freeze({});
  functions.set(checked, { description, input, output, run } as unknown as FunctionDefinition<Properties, Properties>);
  return checked;
}) as <I extends Properties, O extends Properties>(definition: FunctionDefinition<I, O>) => TableFunction;

export const isTableFunction = (value: unknown): value is TableFunction => functions.has(value as object);

type Prepared = {
  definition: Definition;
  check(args: Cell[]): unknown;
  run: FunctionDefinition<Properties, Properties>["run"];
  encode(rows: unknown): FunctionRows;
};

const encoder = new TextEncoder();

function prepare(service: string, name: string, value: TableFunction): Prepared {
  const { description, input, output, run } = functions.get(value)!;
  const label = `"${service}.${name}"`;
  const fail = (text: string): never => { throw new TypeError(`Table function "${name}": ${text}`); };
  const canonical = (schema: unknown) => {
    try { return tableSchema(schema); }
    catch (error) { return fail((error as Error).message.replace(/^Table: /, "")); }
  };
  const fields = canonical(input);
  const schema = canonical({ ...(output as object), description });
  let optional: string | undefined;
  const args: Argument[] = Object.keys((input as unknown as { properties: Properties }).properties).map(name => {
    const field = fields.properties[name]!;
    const kind = "anyOf" in field ? field.anyOf[0] : field;
    if (kind.type === "array" || kind.type === "object") {
      fail(`input "${name}": an argument must be a text, a number or a boolean.`);
    }
    const required = fields.required.includes(name);
    if (!required) optional ??= name;
    else if (optional !== undefined) {
      fail(`input "${name}": a required argument cannot follow an optional one. Move it before "${optional}".`);
    }
    return { name, schema: field, optional: !required };
  });
  const validate = validator(input as unknown as JsonSchema, `arguments of ${label}`);
  const toCells = rowEncoder(schema);
  const integers = Object.entries(schema.properties)
    .filter(([, field]) => ("anyOf" in field ? field.anyOf[0] : field).type === "integer").map(([column]) => column);
  /** The broker takes no -0 and no other number for an integer column. */
  function safe(row: unknown, at: number) {
    if (typeof row !== "object" || row === null) return row;
    const result: Record<string, unknown> = { ...row };
    for (const column of integers) {
      const value = result[column];
      if (Object.is(value, -0)) result[column] = 0;
      else if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
        throw new TypeError(`${label}: row ${at}, field "${column}": the number is not a safe integer`);
      }
    }
    return result;
  }
  return {
    definition: { name, schema, args },
    run,
    check(cells) {
      const given = args.slice(0, cells.length);
      const values = decodeRow(given.map(({ name }) => name), cells);
      return validate(Object.fromEntries(given.map(({ name, schema }) => {
        const kind = "anyOf" in schema ? schema.anyOf[0] : schema;
        const value = values[name];
        return [name, kind.type === "boolean" && (value === 0 || value === 1) ? value === 1 : value];
      })));
    },
    encode(rows) {
      if (!Array.isArray(rows)) throw new TypeError(`${label}: Expected run() to return a list of rows.`);
      const encoded: FunctionRows = {
        columns: columnsOf(schema),
        rows: Array.from(rows, (row, at) => toCells(safe(dropNulls(schema, row), at + 1), label, `row ${at + 1}`)),
      };
      const bytes = encoder.encode(JSON.stringify(encoded)).byteLength;
      if (bytes > DATA_BYTES) {
        throw new TypeError(`${label} returned ${(bytes / 1024 / 1024).toFixed(1)} MiB; `
          + "the limit is 15.9 MiB. Return fewer rows.");
      }
      return encoded;
    },
  };
}

/** The table functions of one connected service. */
export function functionRows(port: DataPort, guard: Guard, service: string) {
  let prepared = new Map<string, Prepared>();
  async function changed(names: string[]) {
    const reply = await requestData(port, { type: "changed", functions: names });
    if (reply.type !== "changed") throw new Error("Invalid changed reply.");
  }
  return {
    /** The rows of the function are old: live queries ask for them again. */
    async changed(name: string): Promise<void> {
      refuseInside(guard, "Call changed() after transact().");
      if (!prepared.has(name)) {
        throw new TypeError(`Table function "${name}" is not defined. The functions are: ${[...prepared.keys()].join(", ")}.`);
      }
      await changed([name]);
    },
    /** After a start of the service each function can have other rows. */
    async started() {
      if (prepared.size) await changed([...prepared.keys()]);
    },
    async define(given: Readonly<Record<string, TableFunction>>) {
      const next = new Map(Object.entries(given).map(([name, value]) => [name, prepare(service, name, value)]));
      const definitions = Array.from(next.values(), entry => entry.definition);
      const reply = await requestData(port, { type: "functions", functions: definitions });
      if (reply.type !== "defined") throw new Error("Invalid define reply.");
      prepared = next;
    },
    /** `stage` gets the kind which a throw has from here on. */
    async fetch(name: string, args: Cell[], context: Context,
      stage: (kind: "failed" | "invalid_arguments" | "invalid_result") => void): Promise<FunctionRows> {
      const entry = prepared.get(name);
      if (!entry) throw new Error("Table function is not defined.");
      stage("invalid_arguments");
      const values = entry.check(args) as Parameters<Prepared["run"]>[0];
      stage("failed");
      const rows = await guard.enter(async close => {
        try { return await entry.run(values, context); }
        finally { close(); }
      }, "A table function cannot use the database or call a tool.");
      context.signal.throwIfAborted();
      stage("invalid_result");
      return entry.encode(rows);
    },
  };
}
export type FunctionClient = Pick<ReturnType<typeof functionRows>, "fetch" | "changed">;
