import { isDataOperation, type DataOperation, type DataResult } from "./data-wire.ts";
import { isInvokeOperation, type InvokeOperation, type InvokeOutcome } from "./invoke-wire.ts";
import { expiredMessage, isTxHandle, isTxOperation, type TxHandle, type TxOperation, type TxOutcome } from "./transaction-wire.ts";

export const pageBodyLimit = 1024 * 1024;
/** Of the unsettled ordinary requests of a page, in bytes. */
export const pagePendingBytes = 64 * 1024 * 1024;
/** The ordinary operations of one document which did not end. The broker has this number for a connection. */
export const pageOperationLimit = 16_384;

export type PageOperation =
  | { lane: "data"; op: Exclude<DataOperation, { type: "define" | "rows" | "next" }>; tx?: TxHandle }
  | { lane: "invoke"; op: Exclude<InvokeOperation, { type: "register" | "return" }>; tx?: TxHandle }
  | { lane: "transaction"; op: TxOperation };
export type PageOutcome = DataResult | InvokeOutcome | TxOutcome;

export function pageOperation(input: unknown): PageOperation | undefined {
  if (!input || typeof input !== "object" || !("lane" in input) || !("op" in input)) return;
  const { lane, op } = input;
  const tx = "tx" in input ? input.tx : undefined;
  if (Object.keys(input).length !== (tx === undefined ? 2 : 3) || tx !== undefined && !isTxHandle(tx)) return;
  switch (lane) {
    case "data":
      if (isDataOperation(op) && op.type !== "define" && op.type !== "rows" && op.type !== "migrate" && op.type !== "next" && (tx === undefined || op.type === "execute")) return { lane, op, tx };
      break;
    case "invoke":
      if (isInvokeOperation(op) && op.type !== "register" && op.type !== "return" && (tx === undefined || op.type === "call")) return { lane, op, tx };
      break;
    case "transaction":
      if (tx === undefined && isTxOperation(op) && (op.type !== "begin" || op.invocation === undefined)) return { lane, op };
      break;
  }
}

export type PageEntry = { id: number; operation: PageOperation } | { id: number; cancel: true };
export type PageRecord =
  | { id: number; reply: PageOutcome }
  | { id: number; error: PageErrorKind; message?: string }
  | { watch: string; update: DataResult }
  | { watch: string; error: PageErrorKind; message?: string };

/** All entries of a request body, or nothing. */
export function pageEntries(input: unknown): PageEntry[] | undefined {
  if (!Array.isArray(input) || !input.length) return;
  const ids = new Set<number>();
  const entries: PageEntry[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object") return;
    const { id, ...rest } = item as { id?: unknown; cancel?: unknown };
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return;
    if ("cancel" in rest) {
      if (rest.cancel !== true || Object.keys(rest).length !== 1) return;
      entries.push({ id, cancel: true });
      continue;
    }
    const operation = pageOperation(rest);
    if (!operation || ids.has(id)) return;
    ids.add(id);
    entries.push({ id, operation });
  }
  return entries;
}

/** An end, or an operation of a transaction: it never waits behind others and is never refused as busy. */
export function control(request: PageOperation) {
  return request.op.type === "unwatch" || request.op.type === "commit" || request.op.type === "rollback"
    || "tx" in request && request.tx !== undefined;
}

export function authoritative(request: PageOperation) {
  return request.lane === "data" && ["execute", "execute_batch", "watch", "unwatch"].includes(request.op.type)
    || request.lane === "invoke" && request.op.type === "call" || request.lane === "transaction";
}

export const pageErrorKinds = ["invalid", "refused", "credential", "conflict", "busy", "unavailable", "internal", "cancelled", "unknown_outcome", "expired"] as const;
export type PageErrorKind = typeof pageErrorKinds[number];
export const isPageErrorKind = (value: unknown): value is PageErrorKind => pageErrorKinds.some(kind => kind === value);
/** The limit of a message of the broker, in bytes. */
const pageMessageBytes = 1024;
export const isPageMessage = (value: unknown): value is string =>
  typeof value === "string" && value !== "" && new TextEncoder().encode(value).byteLength <= pageMessageBytes;

/** Without the message of the broker, the text of the kind. */
export function pageError(kind: PageErrorKind, message = kind === "expired" ? expiredMessage
  : kind === "unknown_outcome" ? "Page tools operation outcome is unknown."
    : kind === "cancelled" ? "Page tools operation cancelled." : `Page tools request failed (${kind}).`) {
  return Object.assign(new Error(message), { kind });
}
