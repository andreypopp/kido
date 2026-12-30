import { addAbortListener } from "node:events";
import type { DataClient } from "./data-client.ts";
import type { Operations, Options } from "./definitions.ts";
import type { InvocationId } from "./invoke-wire.ts";
import type { TxHandle, TxOperation, TxOutcome } from "./transaction-wire.ts";

type ScopedOperations = Pick<DataClient, "execute"> & Pick<Operations, "call" | "client">;
declare const transaction: unique symbol;
export interface Transaction extends ScopedOperations {
  readonly [transaction]: true;
  readonly signal: AbortSignal;
}
type Work<T> = (tx: Transaction) => Promise<T>;

export interface TransactionPort {
  readonly signal: AbortSignal;
  request(op: TxOperation, signal?: AbortSignal): Promise<TxOutcome>;
  operations(signal: AbortSignal, current: () => TxHandle | undefined): ScopedOperations;
}

function combine(signal: AbortSignal, options?: Options) {
  return options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
}

async function interruptible<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const abort = Promise.withResolvers<never>();
  using listener = addAbortListener(signal, () => abort.reject(signal.reason));
  const pending = Promise.resolve().then(() => {
    signal.throwIfAborted();
    return work();
  });
  return await Promise.race([pending, abort.promise]);
}

export function transactionClient(port: TransactionPort) {
  async function participate<T>(tx: TxHandle, parent: AbortSignal, work: Work<T>): Promise<T> {
    const scope = new AbortController();
    const signal = AbortSignal.any([parent, scope.signal]);
    try {
      return await interruptible(signal, () => {
        const { execute, call, client } = port.operations(signal, () => tx);
        return work({ signal, execute, call, client } as Transaction);
      });
    } finally {
      scope.abort(new Error("The transaction callback has returned."));
    }
  }

  async function begin(signal: AbortSignal, invocation?: InvocationId) {
    signal.throwIfAborted();
    const reply = await port.request(invocation === undefined ? { type: "begin" } : { type: "begin", invocation }, signal);
    if (reply.type !== "begun") throw new Error("Invalid transaction begin reply.");
    return reply.tx;
  }

  async function commit(tx: TxHandle) {
    const reply = await port.request({ type: "commit", tx });
    if (reply.type !== "committed") throw new Error("Invalid transaction commit reply.");
  }

  async function rollback(tx: TxHandle) {
    try {
      await port.request({ type: "rollback", tx });
    } catch {
      // Preserve the error that caused rollback.
    }
  }

  async function transact<T>(work: Work<T>, options?: Options): Promise<T> {
    const signal = combine(port.signal, options);
    const tx = await begin(signal);
    let result: T;
    try {
      result = await participate(tx, signal, work);
      signal.throwIfAborted();
    } catch (error) {
      await rollback(tx);
      throw error;
    }
    await commit(tx);
    return result;
  }

  function invocation(id: InvocationId, inherited: TxHandle | undefined, parent: AbortSignal) {
    const scope = new AbortController();
    const lifetime = AbortSignal.any([port.signal, parent]);
    const signal = AbortSignal.any([lifetime, scope.signal]);
    let tx = inherited;
    let opening: Promise<TxHandle> | undefined;
    let busy = false;
    let finishing = false;
    const { execute, call, client } = port.operations(signal, () => {
      if (tx === undefined && opening !== undefined) throw new Error("Wait for the transaction to begin.");
      return tx;
    });
    const context = {
      execute, call, client,
      signal,
      transact<T>(work: Work<T>, options?: Options): Promise<T> {
        const pending = (async () => {
          signal.throwIfAborted();
          if (busy) throw new Error("Wait for the previous transaction callback.");
          busy = true;
          try {
            const workSignal = combine(signal, options);
            if (tx === undefined) {
              tx = await (opening = begin(workSignal, id));
              opening = undefined;
            }
            return await participate(tx, workSignal, work);
          } catch (error) {
            scope.abort(error);
            throw error;
          } finally {
            busy = false;
          }
        })();
        void pending.catch(() => {});
        return pending;
      },
    };
    async function finish<T>(work: () => Promise<T>): Promise<T> {
      if (finishing) throw new Error("The tool transaction is already finishing or finished.");
      finishing = true;
      let result: T;
      try {
        result = await interruptible(signal, work);
        signal.throwIfAborted();
        if (busy) throw new Error("The tool returned before its transaction callback.");
        scope.abort();
        lifetime.throwIfAborted();
      } catch (error) {
        scope.abort(error);
        if (inherited === undefined) {
          const owned = tx ?? await opening?.catch(() => undefined);
          if (owned !== undefined) await rollback(owned);
        }
        throw error;
      }
      if (tx !== undefined && inherited === undefined) await commit(tx);
      return result;
    }
    return { context, finish };
  }

  return { transact, invocation };
}
