const TEXT_BYTES = 4096;
const SCHEMA_BYTES = 64 * 1024;
const JSON_BYTES = 1024 * 1024;
const NESTED_BYTES = 16 * JSON_BYTES - SCHEMA_BYTES;
const MAX_DEFINITIONS = 64;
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

const serviceName = pattern(/^[a-z][a-z0-9_]{0,47}(?::[A-Za-z0-9._-]+)?(?![\s\S])/);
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

function jsonBudget(limits: JsonLimits) {
  let count = 0;
  let units = 0;
  function string(value: string): void {
    units += value.length;
    if (units > limits.bytes || !value.isWellFormed()) invalidJson();
  }
  function container(value: unknown, depth: number): value is object {
    if (++count > limits.values) invalidJson();
    if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return false;
    if (typeof value === "string") {
      string(value);
      return false;
    }
    if (depth >= MAX_DEPTH || typeof value !== "object") invalidJson();
    return true;
  }
  return { string, container };
}

function jsonSnapshot(value: unknown, limits: JsonLimits): unknown {
  const budget = jsonBudget(limits);
  function visit(value: unknown, depth: number): unknown {
    if (!budget.container(value, depth)) return value;
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (Array.isArray(value)) {
      if (!prototype || !builtinPrototype(prototype, "Array") || "toJSON" in value
        || value.length > limits.values || Reflect.ownKeys(value).length !== value.length + 1) invalidJson();
      const snapshot: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const descriptor = enumerableData(value, i);
        if (!descriptor) invalidJson();
        snapshot.push(visit(descriptor.value, depth + 1));
      }
      return Object.setPrototypeOf(snapshot, null);
    }
    if (prototype && (!builtinPrototype(prototype, "Object") || Object.getPrototypeOf(prototype) !== null
      || Object.hasOwn(prototype, "toJSON"))) invalidJson();
    const snapshot = Object.create(null) as Record<string, unknown>;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") invalidJson();
      budget.string(key);
      const descriptor = enumerableData(value, key);
      if (!descriptor) invalidJson();
      snapshot[key] = visit(descriptor.value, depth + 1);
    }
    return snapshot;
  }
  return visit(value, 0);
}

function decodeJsonText(source: unknown, limits: JsonLimits): unknown {
  if (!text(source, limits.bytes)) invalidJson();
  const value: unknown = JSON.parse(source);
  const budget = jsonBudget(limits);
  let keys = 0;
  function visit(value: unknown, depth: number): void {
    if (!budget.container(value, depth)) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
    } else if (object(value)) {
      for (const key of Object.keys(value)) {
        budget.string(key);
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

export function encodeJson(value: unknown, limits = TOOL_LIMITS): string {
  const source = JSON.stringify(jsonSnapshot(value, limits));
  if (!text(source, limits.bytes)) invalidJson();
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
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_DEFINITIONS) return false;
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
const completion = (value: unknown): value is Checked<typeof success | typeof failure> => success(value) || failure(value);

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
