import type { InvocationId } from "./invoke-wire.ts";

export type TxHandle = string;
export type TxOperation =
  | { type: "begin"; invocation?: InvocationId; read_only?: true }
  | { type: "commit"; tx: TxHandle }
  | { type: "rollback"; tx: TxHandle };
export type TxOutcome =
  | { type: "begun"; tx: TxHandle }
  | { type: "committed" }
  | { type: "rolled_back" };

export function isTxHandle(value: unknown): value is TxHandle {
  return typeof value === "string" && /^[0-9a-f]{32}(?![\s\S])/.test(value);
}

function field(row: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(row, key);
  return descriptor?.enumerable && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function isRecord(value: unknown): value is object {
  if (typeof value !== "object" || value === null || Array.isArray(value) || "toJSON" in value) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isTxOperation(value: unknown): value is TxOperation {
  if (!isRecord(value)) return false;
  const count = Reflect.ownKeys(value).length;
  switch (field(value, "type")) {
    case "begin": {
      const readOnly = "read_only" in value;
      if (readOnly && field(value, "read_only") !== true) return false;
      const rest = count - (readOnly ? 1 : 0);
      return (rest === 1 && !("invocation" in value))
        || (rest === 2 && isTxHandle(field(value, "invocation")));
    }
    case "commit":
    case "rollback":
      return count === 2 && isTxHandle(field(value, "tx"));
    default:
      return false;
  }
}

export function isTxOutcome(value: unknown): value is TxOutcome {
  if (!isRecord(value)) return false;
  const count = Reflect.ownKeys(value).length;
  switch (field(value, "type")) {
    case "begun": return count === 2 && isTxHandle(field(value, "tx"));
    case "committed":
    case "rolled_back": return count === 1;
    default: return false;
  }
}

const outcomes = {
  begin: "begun", commit: "committed", rollback: "rolled_back",
} satisfies Record<TxOperation["type"], TxOutcome["type"]>;

export function matchesTx(operationType: TxOperation["type"], outcome: TxOutcome): boolean {
  return outcomes[operationType] === outcome.type;
}

/** The broker ends a transaction which is silent this long while another one waits for its lock. */
export const silenceMs = 10_000;
export const expiredMessage = "The transaction ended because it was idle. Nothing was saved. Do slow work before transact(), and use tx.execute inside it.";
