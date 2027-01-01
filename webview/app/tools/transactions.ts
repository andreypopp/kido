import type { DataClient } from "./data-access.ts";
import type { Operations, Options } from "./definitions.ts";
import { refuseInside, type Guard } from "./guard.ts";
import { interruptible } from "./interruptible.ts";
import { clientProxy } from "./invoke-calls.ts";
import type { InvocationId } from "./invoke-wire.ts";
import type { TxHandle, TxOperation, TxOutcome } from "./transaction-wire.ts";

type ScopedOperations = Pick<DataClient, "execute"> & Pick<Operations, "call" | "client">;
declare const transaction: unique symbol;
export interface Transaction extends ScopedOperations {
  readonly [transaction]: true;
  readonly signal: AbortSignal;
}
type Work<T> = (tx: Transaction) => Promise<T>;

export interface TransactOptions extends Options {
  readonly readOnly?: boolean;
}

export interface TransactionContext extends ScopedOperations {
  readonly signal: AbortSignal;
  transact<T>(work: Work<T>, options?: TransactOptions): Promise<T>;
}

export interface TransactionPort {
  readonly signal: AbortSignal;
  /** The one of a page covers only the part of the callback before its first `await`. */
  readonly guard?: Guard;
  request(op: TxOperation, signal?: AbortSignal): Promise<TxOutcome>;
  operations(signal: AbortSignal, current: () => TxHandle | undefined): ScopedOperations;
}

const readOnlyNesting = "This transaction is readOnly. A nested transact() must also be readOnly.";

function combine(signal: AbortSignal, options?: Options) {
  return options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
}

/** `execute`, `call` and `client` of a service or a tool context: they refuse work in a callback. */
export function outerOperations(guard: Guard | undefined, { execute, call }: Pick<ScopedOperations, "execute" | "call">): ScopedOperations {
  const guarded = (text: string): Operations["call"] => async (name, args, options) => {
    refuseInside(guard, text);
    return call(name, args, options);
  };
  return {
    async execute<R>(sql: string, params?: Parameters<DataClient["execute"]>[1], options?: Options) {
      refuseInside(guard, "Use tx.execute inside transact().");
      return execute<R>(sql, params, options);
    },
    call: guarded("Use tx.call inside transact()."),
    client: <T>(service: string) => clientProxy<T>(guarded("Use tx.client inside transact()."), service),
  };
}

export function outerData(guard: Guard | undefined, { executeBatch, watch }: Pick<DataClient, "executeBatch" | "watch">) {
  return {
    async executeBatch(...args: Parameters<DataClient["executeBatch"]>) {
      refuseInside(guard, "Use tx.execute for each statement inside transact().");
      return executeBatch(...args);
    },
    watch<R>(...args: Parameters<DataClient["watch"]>) {
      refuseInside(guard, "Start a watch outside of transact().");
      return watch<R>(...args);
    },
  };
}

export function transactionClient(port: TransactionPort) {
  const { guard } = port;

  async function participate<T>(tx: TxHandle, parent: AbortSignal, work: Work<T>,
    scoped = (signal: AbortSignal) => port.operations(signal, () => tx)): Promise<T> {
    const scope = new AbortController();
    const signal = AbortSignal.any([parent, scope.signal]);
    let close: (() => void) | undefined;
    try {
      return await interruptible(signal, () => {
        const operations = scoped(signal);
        const started: Promise<unknown>[] = [];
        const track = <A extends unknown[], R>(operation: (...args: A) => Promise<R>) => (...args: A) => {
          const promise = operation(...args);
          // Nothing awaits it if the callback throws.
          promise.catch(() => {});
          started.push(promise);
          return promise;
        };
        const execute = track(operations.execute) as ScopedOperations["execute"];
        const call = track(operations.call) as Operations["call"];
        const client = <T>(service: string) => clientProxy<T>(call, service);
        const run = async () => {
          const result = await work({ signal, execute, call, client } as Transaction);
          // Also one which the callback did not await or caught: its failure fails the transaction.
          // The loop also sees one which unawaited code starts during the wait.
          for (const promise of started) await promise;
          return result;
        };
        if (!guard) return run();
        return guard.enter(end => {
          close = end;
          return run();
        });
      });
    } finally {
      // Before the commit or the rollback.
      close?.();
      scope.abort(new Error("The transaction callback has returned."));
    }
  }

  async function rollback(tx: TxHandle) {
    try {
      await port.request({ type: "rollback", tx });
    } catch {
      // Preserve the error that caused rollback.
    }
  }

  /** Begins, commits or rolls back a transaction around `work`. */
  async function held<T>(signal: AbortSignal, work: (tx: TxHandle) => Promise<T>, readOnly = false, invocation?: InvocationId): Promise<T> {
    signal.throwIfAborted();
    const reply = await port.request({
      type: "begin",
      ...(invocation === undefined ? {} : { invocation }),
      ...(readOnly ? { read_only: true as const } : {}),
    }, signal);
    if (reply.type !== "begun") throw new Error("Invalid transaction begin reply.");
    const { tx } = reply;
    let result: T;
    try {
      result = await work(tx);
      signal.throwIfAborted();
    } catch (error) {
      await rollback(tx);
      throw error;
    }
    const committed = await port.request({ type: "commit", tx });
    if (committed.type !== "committed") throw new Error("Invalid transaction commit reply.");
    return result;
  }

  function own<T>(signal: AbortSignal, work: Work<T>, readOnly: boolean, invocation?: InvocationId): Promise<T> {
    return held(signal, tx => participate(tx, signal, work), readOnly, invocation);
  }

  async function transact<T>(work: Work<T>, options?: TransactOptions): Promise<T> {
    refuseInside(guard, "Do not nest transact(). Use the tx of the outer callback.");
    return own(combine(port.signal, options), work, options?.readOnly === true);
  }

  /** `failed` gets the error of each statement, with the stack of the code which ran it. */
  function invocation(id: InvocationId, inherited: TxHandle | undefined, parent: AbortSignal, inheritedReadOnly = false,
    failed?: (error: Error, stack?: string) => void) {
    const scope = new AbortController();
    const lifetime = AbortSignal.any([port.signal, parent]);
    const signal = AbortSignal.any([lifetime, scope.signal]);
    let running: Promise<unknown> | undefined;
    let finishing = false;
    const operations = (signal: AbortSignal) => {
      const own = port.operations(signal, () => inherited);
      if (!failed) return own;
      const execute = ((...args) => {
        const { stack } = new Error();
        const result = own.execute(...args);
        // Before the code which ran it sees the error.
        result.catch(error => failed(error, stack));
        return result;
      }) as ScopedOperations["execute"];
      return { ...own, execute };
    };
    const context: TransactionContext = {
      ...outerOperations(guard, operations(signal)),
      signal,
      transact<T>(work: Work<T>, options?: TransactOptions): Promise<T> {
        const pending = (async () => {
          refuseInside(guard, "Do not nest transact(). Use the tx of the outer callback.");
          signal.throwIfAborted();
          if (inheritedReadOnly && !options?.readOnly) throw new Error(readOnlyNesting);
          if (running) throw new Error("Wait for the previous transaction callback.");
          const workSignal = combine(signal, options);
          const task = inherited === undefined
            ? own(workSignal, work, options?.readOnly === true, id)
            : participate(inherited, workSignal, work, operations).catch(error => {
              // There is no savepoint: the whole transaction of the caller ends.
              scope.abort(error);
              throw error;
            });
          running = task;
          try { return await task; }
          finally { running = undefined; }
        })();
        void pending.catch(() => {});
        return pending;
      },
    };
    async function finish<T>(work: () => Promise<T>): Promise<T> {
      if (finishing) throw new Error("The tool transaction is already finishing or finished.");
      finishing = true;
      try {
        const result = await interruptible(signal, work);
        signal.throwIfAborted();
        if (running) throw new Error("The tool returned before its transaction callback.");
        scope.abort();
        lifetime.throwIfAborted();
        return result;
      } catch (error) {
        scope.abort(error);
        // The rollback, or the reply to a commit, comes before the return of the tool.
        await running?.catch(() => {});
        throw error;
      }
    }
    return { context, finish };
  }

  return { transact, held, invocation, outside: <T>(work: () => T): T => guard ? guard.outside(work) : work() };
}
