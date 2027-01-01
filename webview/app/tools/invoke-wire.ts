import { isFunctionRows, isTableChange, row } from "./data-wire.ts";
const TEXT_BYTES = 4096;
const SCHEMA_BYTES = 64 * 1024;
const JSON_BYTES = 1024 * 1024;
const NESTED_BYTES = 16 * JSON_BYTES - SCHEMA_BYTES;
export const MAX_DEFINITIONS = 64;
const MAX_DEPTH = 64;
const MAX_VALUES = 65_536;
const encoder = new TextEncoder();

type Check<T = unknown> = (value: unknown) => value is T;
type Checked<C> = C extends Check<infer T> ? T : never;
type Fields<S> = { [K in keyof S]: Checked<S[K]> };

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record<S extends Record<string, Check>>(shape: S): Check<Fields<S>> {
  const fields = Object.entries(shape);
  return (value): value is Fields<S> => object(value) && !("toJSON" in value)
    && Reflect.ownKeys(value).length === fields.length
    && fields.every(([key, check]) => {
      const field = enumerableData(value, key);
      return field !== undefined && check(field.value);
    });
}

function enumerableData(value: object, key: PropertyKey): PropertyDescriptor | undefined {
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field?.enumerable && Object.hasOwn(field, "value") ? field : undefined;
}

function literal<const T extends string>(...choices: T[]): Check<T> {
  return (value): value is T => choices.some(choice => choice === value);
}

function pattern(regex: RegExp): Check<string> {
  return (value): value is string => typeof value === "string" && regex.test(value);
}

export const serviceName = pattern(/^[a-z][a-z0-9_]{0,47}(?::[A-Za-z0-9._-]+)?(?![\s\S])/);
export const isLocalName = pattern(/^[A-Za-z][A-Za-z0-9_]{0,47}(?![\s\S])/);
export function isToolName(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 305) return false;
  const dot = value.lastIndexOf(".");
  return dot > 0 && dot <= 256 && serviceName(value.slice(0, dot)) && isLocalName(value.slice(dot + 1));
}

export { caller as isService };
const invokeId = pattern(/^[0-9a-f]{32}(?![\s\S])/);
export type InvocationId = Checked<typeof invokeId>;
const caller = record({
  id: pattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/),
  name: (value): value is string => serviceName(value) && value.length <= 256,
});

function text(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit && value.isWellFormed()
    && encoder.encode(value).length <= limit;
}

function invalidJson(): never {
  throw new TypeError("invalid invocation JSON");
}

function builtinPrototype(prototype: object, name: "Array" | "Object"): boolean {
  const constructor: unknown = Object.getOwnPropertyDescriptor(prototype, "constructor")?.value;
  return typeof constructor === "function"
    && Object.getOwnPropertyDescriptor(constructor, "prototype")?.value === prototype
    // V8 puts the native code marker on one line. WebKit puts it on its own line.
    && Function.prototype.toString.call(constructor).replace(/\s+/g, " ") === `function ${name}() { [native code] }`;
}

/** The most UTF-8 bytes of a text, UTF-16 units of its strings and values. */
export type JsonLimits = { readonly bytes: number; readonly values: number };
const TOOL_LIMITS: JsonLimits = { bytes: JSON_BYTES, values: MAX_VALUES };

function jsonBudget(limits: JsonLimits, fail: (reason: string, path: string) => never) {
  let count = 0;
  let units = 0;
  function string(value: string, path: string): void {
    units += value.length;
    if (units > limits.bytes) fail("more than 1 MiB", path);
    if (!value.isWellFormed()) fail("a text has a lone surrogate", path);
  }
  function container(value: unknown, depth: number, path: string): value is object {
    if (++count > limits.values) fail(`more than ${limits.values} values`, path);
    if (value === null || typeof value === "boolean") return false;
    if (typeof value === "number") return Number.isFinite(value) ? false : fail("a number must be finite", path);
    if (typeof value === "string") {
      string(value, path);
      return false;
    }
    if (typeof value !== "object") fail(`${typeof value} is not a JSON value`, path);
    if (depth >= MAX_DEPTH) fail(`deeper than ${MAX_DEPTH} levels`, path);
    return true;
  }
  return { string, container };
}

/** What `encodeJson` encodes, for its errors. */
export type Encoded = "tool arguments" | "tool result" | "tool input schema" | "tool output schema" | "table schema";

function refuse(what: Encoded, reason: string, path: string): never {
  // The reason comes after the path, so a long path must not push it out of a message.
  const shown = path.length > 512 ? `${path.slice(0, 511).toWellFormed()}…` : path || "/";
  throw new TypeError(`Invalid ${what} at ${shown}: ${reason}`);
}

function jsonSnapshot(value: unknown, what: Encoded, limits: JsonLimits): unknown {
  const fail: (reason: string, path: string) => never = (reason, path) => refuse(what, reason, path);
  // An undefined keyword which disappears would weaken a stored schema.
  const omits = what === "tool arguments" || what === "tool result";
  const budget = jsonBudget(limits, fail);
  let omitted = 0;
  function property(value: object, key: string | number, path: string): unknown {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field) return fail("undefined is not a JSON value", path);
    if (!Object.hasOwn(field, "value")) return fail("an accessor is not a JSON value", path);
    return field.enumerable ? field.value : fail("a hidden property is not a JSON value", path);
  }
  function visit(value: unknown, depth: number, path: string): unknown {
    if (!budget.container(value, depth, path)) return value;
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (Array.isArray(value)) {
      const plain = () => fail("only a plain array is a JSON array", path);
      if (!prototype || !builtinPrototype(prototype, "Array") || "toJSON" in value) plain();
      if (value.length > limits.values) fail(`more than ${limits.values} values`, path);
      const snapshot: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const at = `${path}/${i}`;
        snapshot.push(visit(property(value, i, at), depth + 1, at));
      }
      if (Reflect.ownKeys(value).length !== value.length + 1) plain();
      return Object.setPrototypeOf(snapshot, null);
    }
    if (prototype && (!builtinPrototype(prototype, "Object") || Object.getPrototypeOf(prototype) !== null
      || Object.hasOwn(prototype, "toJSON"))) fail("only a plain object is a JSON object", path);
    const snapshot = Object.create(null) as Record<string, unknown>;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") fail("a symbol key is not a JSON value", path);
      const at = `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
      const field = property(value, key, at);
      if (field === undefined && omits) {
        if (++omitted > limits.values) fail(`more than ${limits.values} values`, path);
        continue;
      }
      budget.string(key, path);
      snapshot[key] = visit(field, depth + 1, at);
    }
    return snapshot;
  }
  return visit(value, 0, "");
}

function decodeJsonText(source: unknown, limits: JsonLimits): unknown {
  if (!text(source, limits.bytes)) invalidJson();
  const value: unknown = JSON.parse(source);
  const budget = jsonBudget(limits, invalidJson);
  let keys = 0;
  function visit(value: unknown, depth: number): void {
    if (!budget.container(value, depth, "")) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
    } else if (object(value)) {
      for (const key of Object.keys(value)) {
        budget.string(key, "");
        keys++;
        visit(value[key], depth + 1);
      }
    }
  }
  visit(value, 0);
  let members = 0;
  let quoted = false;
  let escaped = false;
  // JSON.parse has checked the syntax. Only member separators can be outside strings.
  for (const char of source) {
    if (escaped) escaped = false;
    else if (quoted && char === "\\") escaped = true;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && char === ":" && ++members > keys) invalidJson();
  }
  return value;
}

export function decodeJson(source: string, limits = TOOL_LIMITS): unknown {
  return decodeJsonText(source, limits);
}

export function encodeJson(value: unknown, what: Encoded, limits = TOOL_LIMITS): string {
  const source = JSON.stringify(jsonSnapshot(value, what, limits));
  if (!text(source, limits.bytes)) refuse(what, "more than 1 MiB", "");
  return source;
}

const description: Check<string> = (value): value is string => text(value, TEXT_BYTES);
function jsonText(limit: number, accepts?: (value: unknown) => boolean): Check<string> {
  return (value): value is string => {
    try {
      const decoded = decodeJsonText(value, { bytes: limit, values: MAX_VALUES });
      return accepts === undefined || accepts(decoded);
    } catch {
      return false;
    }
  };
}

const schema = jsonText(SCHEMA_BYTES, value => typeof value === "boolean" || object(value));
const args = jsonText(JSON_BYTES, object);
const result = jsonText(JSON_BYTES);
const definition = record({ name: isLocalName, description, input: schema, output: schema });
const contract = record({ name: isToolName, description, input: schema, output: schema });
const summary = record({ name: isToolName, description });
export type InvokeDefinition = Checked<typeof definition>;
export type InvokeContract = Checked<typeof contract>;
export type InvokeSummary = Checked<typeof summary>;

function choice<C extends Check[]>(...checks: C): Check<Checked<C[number]>> {
  return (value): value is Checked<C[number]> => checks.some(check => check(value));
}

function boundedRows<T>(
  value: unknown, budget: number, check: Check<T>, plain: (row: T) => object | undefined,
): value is T[] {
  if (!Array.isArray(value) || "toJSON" in value || value.length > budget) return false;
  for (let i = 0; i < value.length; i++) {
    const item = enumerableData(value, i);
    if (!item) return false;
    const row: unknown = item.value;
    if (!check(row)) return false;
    const fields = plain(row);
    if (fields === undefined) return false;
    budget -= encoder.encode(JSON.stringify(fields)).length + (i === 0 ? 0 : 1);
    if (budget < 0) return false;
  }
  return Reflect.ownKeys(value).length === value.length + 1;
}

function definitions(value: unknown): value is InvokeDefinition[] {
  if (!Array.isArray(value) || value.length > MAX_DEFINITIONS) return false;
  const names = new Set<string>();
  return boundedRows(value, JSON_BYTES - '{"type":"register","tools":[]}'.length, definition,
    ({ name, description, input, output }) => {
      if (names.has(name)) return undefined;
      names.add(name);
      return { __proto__: null, name, description, input, output };
    });
}

function summaries(value: unknown): value is InvokeSummary[] {
  return boundedRows(value, NESTED_BYTES - '{"type":"found","tools":[]}'.length, summary,
    ({ name, description }) => ({ __proto__: null, name, description }));
}
export const failureBytes = 8192;
const failureText: Check<string> = (value): value is string => text(value, failureBytes) && value.length > 0;
const failureKind = literal("invalid_arguments", "invalid_result", "failed");
const success = record({ type: literal("success"), result });
const failure = record({ type: literal("failure"), kind: failureKind, message: failureText });
const answered = record({ type: literal("rows"), rows: isFunctionRows });
const completion = (value: unknown): value is Checked<typeof success | typeof failure | typeof answered> =>
  success(value) || failure(value) || answered(value);

export const isInvokeOperation = choice(
  record({ type: literal("register"), tools: definitions }),
  record({ type: literal("search"), query: description }),
  record({ type: literal("describe"), name: isToolName }),
  record({ type: literal("call"), name: isToolName, args }),
  record({ type: literal("return"), invocation: invokeId, outcome: completion }),
);
export const isInvokeOutcome = choice(
  record({ type: literal("registered") }),
  record({ type: literal("found"), tools: summaries }),
  record({ type: literal("described"), contract }),
  record({ type: literal("called"), result }),
  record({ type: literal("returned") }),
  record({ type: literal("failed"), kind: failureKind, message: failureText }),
);
export const isInvokeEvent = choice(
  record({ type: literal("invoke"), invocation: invokeId, caller, name: isLocalName, args }),
  record({ type: literal("invoke"), invocation: invokeId, caller, name: isLocalName, args,
    read_only: (value: unknown): value is true => value === true }),
  record({ type: literal("interrupt"), invocation: invokeId }),
  record({ type: literal("write"), invocation: invokeId, change: isTableChange }),
  record({ type: literal("fetch"), invocation: invokeId, caller, function: isLocalName, args: row }),
);
export type InvokeOperation = Checked<typeof isInvokeOperation>;
export type InvokeOutcome = Checked<typeof isInvokeOutcome>;
export type InvokeEvent = Checked<typeof isInvokeEvent>;

const outcomes = {
  register: "registered", search: "found", describe: "described", call: "called", return: "returned",
} satisfies Record<InvokeOperation["type"], InvokeOutcome["type"]>;

export function matchesInvoke(operationType: InvokeOperation["type"], outcome: InvokeOutcome): boolean {
  return outcomes[operationType] === outcome.type || operationType === "call" && outcome.type === "failed";
}
