import { isDataOperation, type DataOperation, type DataResult } from "./data-wire.ts";
import { isInvokeOperation, type InvokeOperation, type InvokeOutcome } from "./invoke-wire.ts";
import { expiredMessage, isTxHandle, isTxOperation, type TxHandle, type TxOperation, type TxOutcome } from "./transaction-wire.ts";

export const pageWatchLimit = 3;
export const pageCallLimit = 4;
export const pageBodyLimit = 1024 * 1024;

export type PageOperation =
  | { lane: "data"; op: Exclude<DataOperation, { type: "define" }>; tx?: TxHandle }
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
      if (isDataOperation(op) && op.type !== "define" && (tx === undefined || op.type === "execute")) return { lane, op, tx };
      break;
    case "invoke":
      if (isInvokeOperation(op) && op.type !== "register" && op.type !== "return" && (tx === undefined || op.type === "call")) return { lane, op, tx };
      break;
    case "transaction":
      if (tx === undefined && isTxOperation(op) && (op.type !== "begin" || op.invocation === undefined)) return { lane, op };
      break;
  }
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
