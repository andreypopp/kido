import type { Schema } from "@earendil-works/pi-schema";
import { toolHandler, type CheckedTools, type JsonObject, type ServiceDefinition, type Tools } from "./definitions.ts";
import { isInvokeOperation } from "./invoke-wire.ts";
import type { RunningService, Service } from "./service-types.ts";
import { isServiceName } from "./wire.ts";

export type IndexEntry = readonly string[] | { readonly on: readonly string[]; readonly where: string };
export type TableEntry = { readonly schema: Schema<JsonObject>; readonly indexes?: readonly IndexEntry[]; readonly unique?: readonly IndexEntry[] };
export type Table = Schema<JsonObject> | TableEntry;
export type Cleanup = () => void | Promise<void>;
export type Start = (service: RunningService, signal: AbortSignal) => void | Cleanup | Promise<void | Cleanup>;
type Definition = {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly tables: readonly (readonly [string, Table])[];
  readonly tools: readonly (readonly [string, Tools[string]])[];
  readonly start?: Start;
};

const definitions = new WeakMap<object, Definition>();

/** The service module runs in its own realm, so this map is the only test of a definition. */
export function serviceDefinition(value: unknown): Definition | undefined {
  return definitions.get(value as object);
}

const optionNames = ["title", "description", "tables", "tools", "start"];
const tableOptions = ["schema", "indexes", "unique"];
const isRecord = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);

export function service<const N extends string, T extends Tools = {}>(name: N, options: {
  readonly title?: string;
  readonly description?: string;
  readonly tables?: Readonly<Record<string, Table>>;
  readonly tools?: T & CheckedTools<NoInfer<T>>;
  readonly start?: Start;
} = {}): ServiceDefinition<N, T> {
  const fail = (text: string): never => { throw new TypeError(`Service "${String(name)}": ${text}`); };
  if (!isServiceName(name)) fail("Invalid service name.");
  if (!isRecord(options)) fail("Expected the options to be an object.");
  const unknown = Object.keys(options).find(key => !optionNames.includes(key));
  if (unknown !== undefined) fail(`Unknown option "${unknown}".`);
  const { title, description, tables, tools, start } = options;
  if (title !== undefined && typeof title !== "string") fail("Expected title to be a string.");
  if (description !== undefined && typeof description !== "string") fail("Expected description to be a string.");
  if (tables !== undefined && !isRecord(tables)) fail("Expected tables to be an object.");
  if (tools !== undefined && !isRecord(tools)) fail("Expected tools to be an object.");
  if (start !== undefined && typeof start !== "function") fail("Expected start to be a function.");
  const definition = Object.freeze({}) as ServiceDefinition<N, T>;
  definitions.set(definition, {
    name, title, description, start,
    tables: Object.entries(tables ?? {}),
    tools: Object.entries<Tools[string]>(tools ?? {}),
  });
  return definition;
}

const running = {
  identity: true, execute: true, executeBatch: true, watch: true, transact: true,
  tables: true, describeTable: true, search: true, describe: true, call: true, client: true, listServices: true,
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
  /** Owns the time limit of start() and keeps its cleanup function. */
  start(work: () => Promise<Cleanup | undefined>): Promise<void>;
};

export async function runDefinition(definition: Definition, service: Service, signal: AbortSignal, steps: Steps): Promise<void> {
  for (const [name, table] of definition.tables) {
    const label = `Table "${name}"`;
    let entry: TableEntry = { schema: table as Schema<JsonObject> };
    if (typeof table === "object" && table !== null && Object.hasOwn(table, "schema")) {
      entry = table as TableEntry;
      const unknown = Object.keys(entry).find(key => !tableOptions.includes(key));
      if (unknown !== undefined) throw labelled(label, new Error(`Unknown option "${unknown}".`));
    }
    const { schema, indexes, unique } = entry;
    const options = { ...(indexes !== undefined && { indexes }), ...(unique !== undefined && { unique }) };
    const step = `Define table "${name}"${indexes !== undefined || unique !== undefined ? " and its indexes" : ""}`;
    await steps.step(step, () => service.define(name, schema, options as { signal?: AbortSignal })
      .catch(error => { throw labelled(label, error); }));
  }
  for (const [name, value] of definition.tools) {
    try {
      const handler = toolHandler(value);
      if (!handler) throw new Error("Use tool() to define it.");
      const { description, input, output } = handler;
      if (!isInvokeOperation({ type: "register", tools: [{ name, description, input, output }] })) {
        throw new Error("Invalid tool name, description or schema.");
      }
    } catch (error) { throw labelled(`Tool "${name}"`, error); }
  }
  if (definition.tools.length) {
    await steps.step("Register tools", () => service.register(Object.fromEntries(definition.tools) as {}));
  }
  const { start } = definition;
  if (start) {
    const members = Object.keys(running) as (keyof typeof running)[];
    const narrowed = Object.freeze(Object.fromEntries(members.map(key => [key, service[key]]))) as RunningService;
    const lifetime = AbortSignal.any([signal, service.signal]);
    await steps.start(async () => {
      let cleanup;
      try { cleanup = await start(narrowed, lifetime); }
      catch (error) { throw labelled("start()", error); }
      if (cleanup !== undefined && typeof cleanup !== "function") {
        throw new Error("Expected start() to return a cleanup function or nothing.");
      }
      return cleanup as Cleanup | undefined;
    });
  }
  await steps.step("Report readiness", () => service.ready());
}
