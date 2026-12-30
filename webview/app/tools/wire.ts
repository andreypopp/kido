import { isDataOperation, isDataResult } from "./data-wire.ts";
import { isInvokeEvent, isInvokeOperation, isInvokeOutcome } from "./invoke-wire.ts";
import { isTxHandle, isTxOperation, isTxOutcome } from "./transaction-wire.ts";

export const MAX_REQUEST_ID = 0xffff_ffff;
export const PRE_AUTH_BYTES = 65_536;
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export type FrameLimit = "pre_auth" | "established";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function invalid(): never {
  throw new Error("invalid service frame");
}

type Check<T = unknown> = (value: unknown) => value is T;
type Checks = Record<string, Check>;
type Checked<C> = C extends Check<infer T> ? T : never;
type Fields<S extends Checks> = { [K in keyof S]: Checked<S[K]> };

function record<R extends Checks, O extends Checks = Record<never, never>>(
  required: R, optional?: O, valid?: (value: Fields<R> & Partial<Fields<O>>) => boolean,
): Check<Fields<R> & Partial<Fields<O>>> {
  const requiredEntries = Object.entries(required);
  return (value): value is Fields<R> & Partial<Fields<O>> => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const row = value as Record<string, unknown>;
    return requiredEntries.every(([key, check]) => Object.hasOwn(row, key) && check(row[key]))
      && Object.keys(row).every(key => Object.hasOwn(required, key)
        || (optional !== undefined && Object.hasOwn(optional, key) && optional[key](row[key])))
      && (valid === undefined || valid(row as Fields<R> & Partial<Fields<O>>));
  };
}

function oneOf<C extends Check[]>(...checks: C): Check<Checked<C[number]>> {
  return (value): value is Checked<C[number]> => checks.some(check => check(value));
}

function literal<const T extends string | number>(...values: T[]): Check<T> {
  return (value): value is T => values.some(expected => value === expected);
}

function text(min: number, max: number): Check<string> {
  return (value): value is string => {
    if (typeof value !== "string" || value.length > max || !value.isWellFormed()) return false;
    const length = encoder.encode(value).length;
    return length >= min && length <= max;
  };
}

function pattern(regex: RegExp): Check<string> {
  return (value): value is string => typeof value === "string" && regex.test(value);
}

function koId(regex: RegExp): Check<string> {
  return (value): value is string => typeof value === "string" && regex.test(value)
    && BigInt(value.slice(value.indexOf("_") + 1)) <= 18_446_744_073_709_551_615n;
}

const version = literal(1);
const instance = pattern(/^[0-9a-f]{32}$/);
const session = koId(/^session_(0|[1-9][0-9]{0,19})$/);
const pane = koId(/^pane_(0|[1-9][0-9]{0,19})$/);
const uuid = pattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const capability = pattern(/^[0-9a-f]{64}$/);
const id: Check<number> = (value): value is number => typeof value === "number"
  && Number.isInteger(value) && value >= 1 && value <= MAX_REQUEST_ID;
const name: Check<string> = (value): value is string => typeof value === "string"
  && value.length <= 256 && /^[a-z][a-z0-9_]{0,47}(:[A-Za-z0-9._-]+)?$/.test(value);
const title = text(0, 256);
const description = text(0, 4096);
const message = text(1, 1024);
const kind = literal("invalid", "refused", "credential", "conflict", "busy", "unavailable", "internal",
  "cancelled", "unknown_outcome", "expired");
const service = record({ id: uuid, name });
const credential = record({ service, secret: capability });
export { instance as isInstance, session as isSession, uuid as isUuid, name as isServiceName, capability as isSecret, service as isService, credential as isCredential };
const connectedAt: Check<string> = (value): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
};
const boolean: Check<boolean> = (value): value is boolean => typeof value === "boolean";
function array<T>(check: Check<T>): Check<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.every(check);
}
const rowShape = record({
  connection: instance, id: uuid, name, title, description, connected_at: connectedAt, ready: boolean,
  tools: array((value): value is string => typeof value === "string" && value.length <= 305),
});
const serviceRow: Check<Checked<typeof rowShape>> = (value): value is Checked<typeof rowShape> => {
  if (!rowShape(value)) return false;
  const prefix = `${value.name}.`;
  return value.tools.every(tool => tool.startsWith(prefix)
    && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(tool.slice(prefix.length)));
};

export { serviceRow as isServiceRow };

const checks = {
  clientHello: oneOf(
    record({ type: literal("hello"), version, instance, session, pane, token: instance }, { database: uuid }),
    record({ type: literal("host_hello"), version, grant: capability }),
  ),
  serverHello: oneOf(
    record({ type: literal("welcome"), version, instance, session, database: uuid, connection: instance }),
    record({ type: literal("refused"), kind, message }),
  ),
  request: oneOf(
    record({ type: literal("enroll"), id, name, secret: capability }, { title, description }),
    record({ type: literal("auth"), id, credential }, { title, description }),
    record({ type: literal("ready"), id }),
    record({ type: literal("list_services"), id }),
    record({ type: literal("data"), id, op: isDataOperation }, { tx: isTxHandle },
      row => row.tx === undefined || row.op.type === "execute"),
    record({ type: literal("invoke"), id, op: isInvokeOperation }, { tx: isTxHandle },
      row => row.tx === undefined || row.op.type === "call"),
    record({ type: literal("transaction"), id, op: isTxOperation }),
    record({ type: literal("cancel"), id, target: id }),
  ),
  reply: oneOf(
    record({ type: literal("enrolled"), id, service }),
    record({ type: literal("authenticated"), id, service }),
    record({ type: literal("ready"), id }),
    record({ type: literal("services"), id, rows: array(serviceRow) }),
    record({ type: literal("data"), id, outcome: isDataResult }),
    record({ type: literal("invoke"), id, outcome: isInvokeOutcome }),
    record({ type: literal("event"), event: isInvokeEvent }, { tx: isTxHandle },
      row => row.event.type === "invoke" ? !("read_only" in row.event) || row.tx !== undefined : row.tx === undefined),
    record({ type: literal("transaction"), id, outcome: isTxOutcome }),
    record({ type: literal("cancel_ack"), id }),
    record({ type: literal("error"), id, kind, message }),
  ),
};

type Direction = keyof typeof checks;
type Frame<D extends Direction> = Checked<(typeof checks)[D]>;
type Limit<D extends Direction> = [D] extends ["clientHello" | "serverHello"] ? [] : [limit: FrameLimit];
type EncodeArgs = { [D in Direction]: [direction: D, value: Frame<D>, ...limit: Limit<D>] }[Direction];
export type ClientHello = Frame<"clientHello">;
export type ServerHello = Frame<"serverHello">;
export type Request = Frame<"request">;
export type ServerFrame = Frame<"reply">;
export type Reply = Exclude<ServerFrame, { type: "event" }>;
export type Service = Checked<typeof service>;
export type Credential = Checked<typeof credential>;
export type ServiceRow = Checked<typeof serviceRow>;
export type ErrorKind = Checked<typeof kind>;

function bytesLimit(direction: Direction, limit: FrameLimit | undefined): number {
  return (direction === "request" || direction === "reply") && limit === "established"
    ? MAX_FRAME_BYTES : PRE_AUTH_BYTES;
}

function parse<D extends Direction>(direction: D, body: string): Frame<D> {
  let value: unknown;
  try {
    value = JSON.parse(body, (_key: string, value: unknown, context?: { source?: string }) => {
      if (typeof value === "number" && !/^[0-9]+$/.test(context?.source ?? "")) invalid();
      return value;
    });
  } catch {
    invalid();
  }
  if (!checks[direction](value)) invalid();
  return value as Frame<D>;
}

export function decodeFrame<D extends Direction>(direction: D, line: Uint8Array, ...limit: Limit<D>): Frame<D> {
  if (line.length > bytesLimit(direction, limit[0])) throw new Error("service frame exceeds byte limit");
  if (line.at(-1) !== 10) invalid();
  const bytes = line.subarray(0, -1);
  if (bytes.includes(10) || bytes.includes(13)) invalid();
  let body: string;
  try {
    body = decoder.decode(bytes);
  } catch {
    invalid();
  }
  return parse(direction, body);
}

type OperationRequest = Extract<Request, { type: "data" | "invoke" | "transaction" }>;

type OperationBody = { [K in OperationRequest["type"]]: Omit<Extract<OperationRequest, { type: K }>, "id"> }[OperationRequest["type"]];

export function prepareOperationFrame(request: OperationBody) {
  const prefix = (id: number) => `{"id":${id},`;
  const encoded = encodeFrame("request", { id: MAX_REQUEST_ID, ...request }, "established");
  const payload = encoded.subarray(prefix(MAX_REQUEST_ID).length);
  return { bytes: encoded.length, encode(id: number) {
    const head = encoder.encode(prefix(id));
    const frame = new Uint8Array(head.length + payload.length);
    frame.set(head);
    frame.set(payload, head.length);
    return frame;
  } };
}

export function encodeFrame(...[direction, value, limit]: EncodeArgs): Uint8Array {
  let body: string;
  try {
    body = JSON.stringify(value);
  } catch {
    invalid();
  }
  const line = encoder.encode(`${body}\n`);
  if (line.length > bytesLimit(direction, limit)) throw new Error("service frame exceeds byte limit");
  parse(direction, body);
  return line;
}
