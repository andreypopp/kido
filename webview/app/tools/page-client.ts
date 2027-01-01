import { dataAccess, dataExecute, signalFor, tableAccess, watchOperation, type DataClient, type DataPort } from "./data-access.ts";
import type { Operations } from "./definitions.ts";
import { isDataResult } from "./data-wire.ts";
import { invokeCalls, invokeDiscovery, type InvokePort } from "./invoke-calls.ts";
import { isInvokeOutcome } from "./invoke-wire.ts";
import { request as send } from "./page-link.ts";
import { pageError, type PageOperation, type PageOutcome } from "./page-wire.ts";
import { pageWatch } from "./page-watch.ts";
import type { Guard } from "./guard.ts";
import { isTxOutcome, silenceMs, type TxHandle } from "./transaction-wire.ts";
import { outerData, outerOperations, transactionClient, type TransactionContext } from "./transactions.ts";

export { DataWatchError, type Index, type TableContract, type TableSummary, type SqlResult, type SqlRow, type SqlScalar, type SqlValue, type SqlStatement, type SqlWatch } from "./data-access.ts";
export type { ClientOf, Contract, Json, JsonObject, Options, ServiceDefinition, ToolName, ToolSummary } from "./definitions.ts";
export type { TransactOptions, Transaction } from "./transactions.ts";
export { newId } from "../row-id.ts";

const lifetime = new AbortController();
const signal = lifetime.signal;
// The stream of `--ko-watch` leaves one slot less for the streams of the app (client.ts).
(globalThis as { __koDataStream?: true }).__koDataStream = true;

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
    signal.throwIfAborted();
    const reply = await send(operation, caller);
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

const data: DataPort = { signal, request: (op, caller, tx) => {
  if (op.type === "define" || op.type === "rows" || op.type === "next") return Promise.reject(pageError("refused"));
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
const accessed = dataAccess(data);
export const { execute, call, client } = outerOperations(guard, { execute: accessed.execute, call: invokeCalls(invokes, signal).call }) as
  Pick<DataClient, "execute"> & Pick<Operations, "call" | "client">;
export const { executeBatch, watch } = outerData(guard, {
  executeBatch: accessed.executeBatch,
  watch: <R>(...[sql, params, options]: Parameters<DataClient["watch"]>) =>
    pageWatch<R>(watchOperation(sql, params), signalFor(signal, options)),
});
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
