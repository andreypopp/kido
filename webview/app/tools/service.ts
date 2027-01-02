import { obj, str, type Properties, type Schema, type StaticObject } from "@earendil-works/pi-schema";
import { id } from "../row-id.ts";
import { toolHandler, type CheckedTools, type JsonObject, type ServiceDefinition, type Tools } from "./definitions.ts";
import { isInvokeOperation, MAX_DEFINITIONS } from "./invoke-wire.ts";
import { isTableFunction, type TableFunction } from "./functions.ts";
import { sourceSchemas, tableRows, type Source } from "./rows.ts";
import type { RunningService, Service } from "./service-types.ts";
import { tableIndexes, tableSchema, type TableSchema } from "./table-schema.ts";
import { isServiceName } from "./wire.ts";

export type IndexEntry<F extends string = string> = readonly F[] | { readonly on: readonly F[]; readonly where: string };
export type TableOptions<F extends string = string> = {
  readonly title?: string;
  readonly description?: string;
  readonly indexes?: readonly IndexEntry<F>[];
  readonly unique?: readonly IndexEntry<F>[];
};

declare class RegisteredTable {
  private readonly registeredTable: void;
}
export type Table<T = unknown> = Schema<T> & RegisteredTable;
type Column<F> = "id" | Extract<keyof F, string>;
// A distribution, so that an error of tsc prints the names and not an alias.
type Ordered<F> = Column<F> extends infer C ? C extends string ? C | `${C} ${"asc" | "desc"}` : never : never;

export type Cleanup = () => void | Promise<void>;
export type Start = (service: RunningService, signal: AbortSignal) => void | Cleanup | Promise<void | Cleanup>;
type TableDefinition = {
  readonly name: string;
  readonly schema: Schema<JsonObject>;
  readonly indexes?: readonly IndexEntry[];
  readonly unique?: readonly IndexEntry[];
  readonly source?: Source<unknown>;
};
type Definition = {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly tables: readonly TableDefinition[];
  readonly functions: Readonly<Record<string, TableFunction>>;
  readonly tools: readonly (readonly [string, Tools[string]])[];
  readonly start?: Start;
};

const definitions = new WeakMap<object, Definition>();

/** The service module runs in its own realm, so this map is the only test of a definition. */
export function serviceDefinition(value: unknown): Definition | undefined {
  return definitions.get(value as object);
}

const optionNames = ["title", "description", "tables", "functions", "tools", "start"];
const tableOptionNames = ["title", "description", "indexes", "unique", "source"];
const isRecord = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);

const tableDefinitions = new WeakMap<object, TableDefinition>();

const copyEntries = (entries: readonly IndexEntry[] | undefined) => entries?.map((entry): IndexEntry => "on" in entry
  ? { ...entry, on: [...entry.on] } : [...entry]);

type RowTable<F extends Properties> = Table<StaticObject<{ readonly id: ReturnType<typeof id> } & F>>;

type OwnId<F> = F & { readonly [K in keyof F as K extends "id" ? K : never]: ReturnType<typeof str> };
type SourceRow<F extends Properties> = "id" extends keyof F ? StaticObject<F>
  : StaticObject<{ readonly id: ReturnType<typeof id> } & F>;

/** With a source, the table gets its rows from its service and can declare its own `id`. */
export function table<const F extends Properties>(name: string, fields: OwnId<F>,
  options: TableOptions<Ordered<NoInfer<F>>> & { readonly source: Source<SourceRow<NoInfer<F>>> }): Table<SourceRow<F>>;
export function table<const F extends Properties>(name: string, fields: F & { readonly [K in keyof F as K extends "id" ? K : never]: "table() adds the field id" },
  options?: TableOptions<Ordered<NoInfer<F>>>): RowTable<F>;
export function table(name: string, fields: Properties, options: TableOptions & { readonly source?: Source<never> } = {}): Table<unknown> {
  const rowId = id(name);
  const fail = (text: string): never => { throw new TypeError(`Table "${name}": ${text}`); };
  if (!isRecord(fields)) fail("Expected the fields to be an object.");
  if (!isRecord(options)) fail("Expected the options to be an object.");
  const unknown = Object.keys(options).find(key => !tableOptionNames.includes(key));
  if (unknown !== undefined) fail(`Unknown option "${unknown}".`);
  const { source } = options;
  if (source !== undefined) {
    if (!isRecord(source) || typeof source.start !== "function") fail("Expected source to be an object with a start() function.");
    const other = Object.keys(source).find(key => key !== "start" && key !== "write");
    if (other !== undefined) fail(`Unknown source option "${other}".`);
    if (source.write !== undefined && typeof source.write !== "function") fail("Expected source.write to be a function.");
  }
  const own = Object.hasOwn(fields, "id");
  if (own && source === undefined) fail('The field "id" is there already. Remove it.');
  const { title, description, indexes, unique } = options;
  if (title !== undefined && typeof title !== "string") fail("Expected title to be a string.");
  if (description !== undefined && typeof description !== "string") fail("Expected description to be a string.");
  const schema = obj(own ? fields : { id: rowId, ...fields },
    { ...(title !== undefined && { title }), ...(description !== undefined && { description }) });
  const built = schema as unknown as { properties: { id: { type?: unknown } }; required?: readonly string[] };
  if (own && (built.properties.id.type !== "string" || !built.required?.includes("id"))) fail('The field "id" must be a required str().');
  try { tableIndexes({ indexes, unique }, schema as unknown as Pick<TableSchema, "properties">); }
  catch (error) { fail((error as Error).message); }
  if (source !== undefined) sourceSchemas.add(schema);
  tableDefinitions.set(schema, {
    name, schema: schema as Schema<JsonObject>, indexes: copyEntries(indexes), unique: copyEntries(unique),
    source: source as Source<unknown> | undefined,
  });
  return schema as unknown as Table<unknown>;
}

export function service<const N extends string, T extends Tools = {}>(name: N, options: {
  readonly title?: string;
  readonly description?: string;
  readonly tables?: readonly Table[];
  readonly functions?: Readonly<Record<string, TableFunction>>;
  readonly tools?: T & CheckedTools<NoInfer<T>>;
  readonly start?: Start;
} = {}): ServiceDefinition<N, T> {
  const fail = (text: string): never => { throw new TypeError(`Service "${String(name)}": ${text}`); };
  if (!isServiceName(name)) fail("Invalid service name.");
  if (!isRecord(options)) fail("Expected the options to be an object.");
  const unknown = Object.keys(options).find(key => !optionNames.includes(key));
  if (unknown !== undefined) fail(`Unknown option "${unknown}".`);
  const { title, description, tables, functions = {}, tools, start } = options;
  if (title !== undefined && typeof title !== "string") fail("Expected title to be a string.");
  if (description !== undefined && typeof description !== "string") fail("Expected description to be a string.");
  if (tables !== undefined && !Array.isArray(tables)) fail("Expected tables to be a list of table(name, fields, options).");
  if (tools !== undefined && !isRecord(tools)) fail("Expected tools to be an object.");
  if (start !== undefined && typeof start !== "function") fail("Expected start to be a function.");
  const names = new Map<string, string>();
  const entries = Array.from(tables ?? [], (value, at) => {
    const entry = tableDefinitions.get(value as object)
      ?? fail(`tables[${at}] is not a table. Make it with table(name, fields, options).`);
    const lower = entry.name.toLowerCase();
    const other = names.get(lower);
    if (other !== undefined) {
      fail(`Two tables have the name "${entry.name}".${other === entry.name ? "" : " Upper and lower case are the same."}`);
    }
    names.set(lower, entry.name);
    return entry;
  });
  if (!isRecord(functions)) fail("Expected functions to be an object.");
  const called = new Set<string>();
  for (const [name, value] of Object.entries(functions)) {
    if (!isTableFunction(value)) fail(`functions.${name} is not a table function. Make it with tableFunction().`);
    const lower = name.toLowerCase();
    if (names.has(lower)) fail(`The table function "${name}" has the name of a table.`);
    if (called.has(lower)) fail(`Two table functions have the name "${name}". Upper and lower case are the same.`);
    called.add(lower);
  }
  const definition = Object.freeze({}) as ServiceDefinition<N, T>;
  definitions.set(definition, {
    name, title, description, start,
    tables: entries,
    functions: { ...functions },
    tools: Object.entries<Tools[string]>(tools ?? {}),
  });
  return definition;
}

const running = {
  identity: true, execute: true, executeBatch: true, watch: true, transact: true,
  changed: true, tables: true, describeTable: true, search: true, describe: true, call: true, client: true, listServices: true,
} satisfies Record<keyof RunningService, true>;

/** The error of one part, with the stack of the thrown value. */
function labelled(label: string, error: unknown): Error {
  let message = "Unknown error.";
  let stack: unknown;
  try {
    const detail = error && typeof error === "object" ? (error as { message?: unknown }).message : error;
    if (typeof detail === "string" && detail) message = detail;
  } catch {}
  try { stack = (error as { stack?: unknown }).stack; } catch {}
  const result = new Error(`${label}: ${message}`, { cause: error });
  result.stack = typeof stack === "string" ? stack : undefined;
  return result;
}

export type Steps = {
  step<T>(label: string, work: () => Promise<T>): Promise<T>;
  /** Runs the source of a table. Nothing waits for it. */
  source(label: string, work: () => void | Promise<void>): void;
  /** Runs one call of the write() of a source. A stop waits for it. */
  write(label: string, work: () => Promise<void>): Promise<void>;
  /** Owns the time limit of start() and keeps its cleanup function. */
  start(work: () => Promise<Cleanup | undefined>): Promise<void>;
};

export async function runDefinition(definition: Definition, service: Service, signal: AbortSignal, steps: Steps): Promise<void> {
  // Also with none, which removes the old ones.
  await steps.step("Define table functions", () => service.defineFunctions(definition.functions));
  for (const { name, schema, indexes, unique } of definition.tables) {
    const label = `Table "${name}"`;
    const options = { ...(indexes !== undefined && { indexes }), ...(unique !== undefined && { unique }) };
    const step = `Define table "${name}"${indexes !== undefined || unique !== undefined ? " and its indexes" : ""}`;
    await steps.step(step, () => service.define(name, schema, options as { signal?: AbortSignal })
      .catch(error => {
        const failure = labelled(label, error);
        failure.message = failure.message.replace(`${label}: Table: `, `${label}: `);
        throw failure;
      }));
  }
  const batch: unknown[] = [];
  for (const [name, value] of definition.tools) {
    try {
      const handler = toolHandler(value);
      if (!handler) throw new Error("Use tool() to define it.");
      const { description, input, output } = handler;
      const contract = { name, description, input, output };
      if (!isInvokeOperation({ type: "register", tools: [contract] })) {
        throw new Error("Invalid tool name, description or schema.");
      }
      batch.push(contract);
    } catch (error) { throw labelled(`Tool "${name}"`, error); }
  }
  const refuse = (text: string): never => { throw labelled("Tools", new Error(text)); };
  if (batch.length > MAX_DEFINITIONS) refuse(`A service can have at most ${MAX_DEFINITIONS} tools.`);
  // Each definition is valid alone, so only the size of the batch can refuse it.
  if (!isInvokeOperation({ type: "register", tools: batch })) refuse("The definitions are larger than 1 MiB.");
  await steps.step("Register tools", () => service.register(Object.fromEntries(definition.tools) as {})
    .catch(error => { throw labelled("Tools", error); }));
  const lifetime = () => AbortSignal.any([signal, service.signal]);
  for (const { name, schema, unique, source } of definition.tables) {
    if (!source) continue;
    const life = lifetime();
    const { rows, started } = tableRows.get(service)!({ name, schema: tableSchema(schema), unique: !!unique?.length,
      write: source.write?.bind(source), track: work => steps.write(`Table "${name}" write`, work) }, life);
    steps.source(`Table "${name}" source`, async () => {
      await source.start(rows, life);
      await started();
    });
  }
  const { start } = definition;
  if (start) {
    const members = Object.keys(running) as (keyof typeof running)[];
    const narrowed = Object.freeze(Object.fromEntries(members.map(key => [key, service[key]]))) as RunningService;
    const life = lifetime();
    await steps.start(async () => {
      let cleanup;
      try { cleanup = await start(narrowed, life); }
      catch (error) { throw labelled("start()", error); }
      if (cleanup !== undefined && typeof cleanup !== "function") {
        throw new Error("Expected start() to return a cleanup function or nothing.");
      }
      return cleanup as Cleanup | undefined;
    });
  }
  await steps.step("Report readiness", () => service.ready());
}
