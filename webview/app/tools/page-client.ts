import { dataAccess, dataExecute, tableAccess, type DataClient, type DataPort } from "./data-access.ts";
import type { Operations } from "./definitions.ts";
import { isDataResult } from "./data-wire.ts";
import { invokeCalls, invokeDiscovery, type InvokePort } from "./invoke-calls.ts";
import { isInvokeOutcome } from "./invoke-wire.ts";
import { pageToolsPath } from "./page-entry.ts";
import { authoritative, isPageErrorKind, isPageMessage, pageBodyLimit, pageCallLimit, pageError, pageWatchLimit, type PageOperation, type PageOutcome } from "./page-wire.ts";
import type { Guard } from "./guard.ts";
import { isTxOutcome, silenceMs, type TxHandle } from "./transaction-wire.ts";
import { outerData, outerOperations, transactionClient, type TransactionContext } from "./transactions.ts";

export { DataWatchError, type Index, type TableContract, type TableSummary, type SqlResult, type SqlRow, type SqlScalar, type SqlStatement, type SqlWatch } from "./data-access.ts";
export type { ClientOf, Contract, Json, JsonObject, Options, ServiceDefinition, ToolName, ToolSummary } from "./definitions.ts";
export type { TransactOptions, Transaction } from "./transactions.ts";
export { newId } from "../row-id.ts";

declare const __APP_BUILD__: string;
declare const __APP_TOOLS_OWNER__: string;
const lifetime = new AbortController();
const signal = lifetime.signal;
let active = 0;
let nextId = 0;
/** By the handle: the end of one does not wait for the end of another. */
const cleaning = new Map<string, Promise<unknown>>();
const cancels = new Set<() => Promise<unknown>>();
let cancelling = false;

async function drainCancels() {
  if (cancelling) return;
  cancelling = true;
  try {
    for (const cancel of cancels) {
      cancels.delete(cancel);
      await cancel();
    }
  } finally { cancelling = false; }
}

type Wait = { start: number; end?: number };
/** For each open transaction of the page: the calls outside of it which began since and can wait for its lock. */
const opened = new Map<TxHandle, Wait[]>();

async function post(operation: PageOperation, caller?: AbortSignal): Promise<PageOutcome> {
  const { lane, op } = operation;
  const ends = op.type === "commit" || op.type === "rollback";
  const tx = ends ? op.tx : "tx" in operation ? operation.tx : undefined;
  const locks = tx === undefined && (op.type === "execute" || op.type === "execute_batch" || op.type === "call"
    || op.type === "begin" && !op.read_only);
  const wait: Wait | undefined = locks ? { start: Date.now() } : undefined;
  if (wait) for (const waits of opened.values()) waits.push(wait);
  try {
    const reply = await exchange(operation, caller);
    if (reply.type === "begun") {
      // A readOnly one holds no write lock.
      if (op.type === "begin" && !op.read_only) opened.set(reply.tx, []);
    } else if (tx !== undefined && reply.type !== "failed") {
      // The transaction lived through the waits which have ended.
      const waits = opened.get(tx);
      if (waits) opened.set(tx, waits.filter(wait => wait.end === undefined));
    }
    return reply;
  } catch (error) {
    const { kind, message } = error as Error & { kind?: string };
    if (tx !== undefined && kind === "expired"
      && opened.get(tx)?.some(({ start, end = Date.now() }) => end - start >= silenceMs)) {
      throw pageError(kind, `${message} A call outside of the transaction waited for its lock: use tx.execute inside transact().`);
    }
    throw error;
  } finally {
    if (wait) wait.end = Date.now();
    if (ends) opened.delete(op.tx);
  }
}

async function exchange(operation: PageOperation, caller?: AbortSignal): Promise<PageOutcome> {
  caller?.throwIfAborted();
  signal.throwIfAborted();
  if (typeof __APP_TOOLS_OWNER__ !== "string" || globalThis.location?.protocol !== "ko:") throw pageError("unavailable");
  const cleanup = operation.op.type === "unwatch" || operation.op.type === "rollback" || operation.op.type === "commit";
  // A transaction's own operation must not get busy because other operations wait for its lock.
  const free = cleanup || operation.lane !== "transaction" && operation.tx !== undefined;
  if (!free && active >= pageCallLimit) throw pageError("busy");
  const body = JSON.stringify(operation);
  if (new TextEncoder().encode(body).byteLength > pageBodyLimit) throw pageError("invalid");
  const id = String(++nextId);
  const headers = { "content-type": "application/json", "x-app-build": __APP_BUILD__, "x-app-tools-owner": __APP_TOOLS_OWNER__, "x-app-tools-id": id };
  const send = (body: string, stop: AbortSignal) => fetch(pageToolsPath, {
    method: "POST", headers, body, signal: stop, redirect: "error", credentials: "omit", mode: "same-origin", cache: "no-store",
  });
  const decisive = authoritative(operation);
  const sendCancel = () => send("null", AbortSignal.timeout(5000)).then(reply => reply.body?.cancel()).catch(() => undefined);
  const cancel = () => { cancels.add(sendCancel); void drainCancels(); };
  async function run() {
    const http = AbortSignal.any([signal, ...(!decisive && caller ? [caller] : [])]);
    let reply: unknown;
    try {
      const response = await send(body, http);
      if (response.status === 409) throw pageError("unavailable");
      if (response.headers.get("content-type") !== "application/json") throw new Error("Invalid page tools response.");
      reply = await response.json();
    } catch (error) {
      if (!decisive && caller?.aborted) throw pageError("cancelled");
      if (error instanceof Error && "kind" in error) throw error;
      throw pageError(decisive ? "unknown_outcome" : "unavailable");
    }
    if (reply && typeof reply === "object" && "error" in reply && isPageErrorKind(reply.error)) {
      throw pageError(reply.error, "message" in reply && isPageMessage(reply.message) ? reply.message : undefined);
    }
    if ((operation.lane === "data" && isDataResult(reply)) || (operation.lane === "invoke" && isInvokeOutcome(reply))
      || (operation.lane === "transaction" && isTxOutcome(reply))) return reply;
    throw pageError(decisive ? "unknown_outcome" : "unavailable");
  }
  const handle = operation.op.type === "unwatch" ? operation.op.watch
    : operation.op.type === "commit" || operation.op.type === "rollback" ? operation.op.tx : undefined;
  if (handle !== undefined) {
    const pending = (cleaning.get(handle) ?? Promise.resolve()).then(run);
    const settled = pending.then(() => undefined, () => undefined);
    cleaning.set(handle, settled);
    void settled.then(() => { if (cleaning.get(handle) === settled) cleaning.delete(handle); });
    return pending;
  }
  const stop = caller && AbortSignal.any([caller]);
  if (decisive) stop?.addEventListener("abort", cancel, { once: true });
  if (!free) active++;
  try { return await run(); }
  finally {
    if (!free) active--;
    cancels.delete(sendCancel);
    stop?.removeEventListener("abort", cancel);
  }
}

const data: DataPort = { signal, watchLease: true, request: (op, caller, tx) => {
  if (op.type === "define") return Promise.reject(pageError("refused"));
  return post({ lane: "data", op, tx }, caller).then(reply => { if (!isDataResult(reply)) throw pageError("invalid"); return reply; });
} };
const invokes: InvokePort = { signal, request: (op, caller, tx) => {
  if (op.type === "register" || op.type === "return") return Promise.reject(pageError("refused"));
  return post({ lane: "invoke", op, tx }, caller).then(reply => { if (!isInvokeOutcome(reply)) throw pageError("invalid"); return reply; });
} };
/** A page cannot follow a callback over an `await`: this marks only its part before the first one. */
let inCallback = false;
const guard: Guard = {
  inside: () => inCallback,
  enter(work) {
    inCallback = true;
    try { return work(() => {}); }
    finally { inCallback = false; }
  },
  outside: work => work(),
};
const accessed = dataAccess(data, pageWatchLimit);
export const { execute, call, client } = outerOperations(guard, { execute: accessed.execute, call: invokeCalls(invokes, signal).call }) as
  Pick<DataClient, "execute"> & Pick<Operations, "call" | "client">;
export const { executeBatch, watch } = outerData(guard, accessed);
export const { search, describe } = invokeDiscovery(invokes, signal);
export const { tables, describeTable } = tableAccess(data);
const transactions = transactionClient({ signal, guard,
  request: (op, caller) => post({ lane: "transaction", op }, caller).then(reply => {
    if (!isTxOutcome(reply)) throw pageError("invalid");
    return reply;
  }),
  operations(scope, current) { return { execute: dataExecute({ ...data, signal: scope }, current), ...invokeCalls(invokes, scope, current) }; },
});
export const transact: TransactionContext["transact"] = transactions.transact;
