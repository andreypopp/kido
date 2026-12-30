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
  /** Only Node has one. A page relies on the time limit of the broker. */
  readonly guard?: Guard;
  request(op: TxOperation, signal?: AbortSignal): Promise<TxOutcome>;
  operations(signal: AbortSignal, current: () => TxHandle | undefined): ScopedOperations;
}

const readOnlyRefusal = "The broker refused the operation. A readOnly transaction cannot write.";
const readOnlyNesting = "This transaction is readOnly. A nested transact() must also be readOnly.";

function combine(signal: AbortSignal, options?: Options) {
  return options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
}

function explainRefusals({ execute, call }: ScopedOperations): ScopedOperations {
  const explain = (error: unknown): never => {
    if (error instanceof Error && "kind" in error && error.kind === "refused") {
      throw Object.assign(new Error(readOnlyRefusal), { kind: error.kind });
    }
    throw error;
  };
  const explained: Operations["call"] = (name, args, options) => call(name, args, options).catch(explain);
  return {
    execute: (sql, params, options) => execute<never>(sql, params, options).catch(explain),
    call: explained,
    client: <T>(service: string) => clientProxy<T>(explained, service),
  };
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

export function transactionClient(port: TransactionPort) {
  const { guard } = port;

  function operations(signal: AbortSignal, current: () => TxHandle | undefined, readOnly: boolean) {
    const all = port.operations(signal, current);
    return readOnly ? explainRefusals(all) : all;
  }

  async function participate<T>(tx: TxHandle, parent: AbortSignal, work: Work<T>, readOnly: boolean): Promise<T> {
    const scope = new AbortController();
    const signal = AbortSignal.any([parent, scope.signal]);
    let close: (() => void) | undefined;
    try {
      return await interruptible(signal, () => {
        const { execute, call, client } = operations(signal, () => tx, readOnly);
        const run = () => work({ signal, execute, call, client } as Transaction);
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

  async function own<T>(signal: AbortSignal, work: Work<T>, readOnly: boolean, invocation?: InvocationId): Promise<T> {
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
      result = await participate(tx, signal, work, readOnly);
      signal.throwIfAborted();
    } catch (error) {
      await rollback(tx);
      throw error;
    }
    const committed = await port.request({ type: "commit", tx });
    if (committed.type !== "committed") throw new Error("Invalid transaction commit reply.");
    return result;
  }

  async function transact<T>(work: Work<T>, options?: TransactOptions): Promise<T> {
    refuseInside(guard, "Do not nest transact(). Use the tx of the outer callback.");
    return own(combine(port.signal, options), work, options?.readOnly === true);
  }

  function invocation(id: InvocationId, inherited: TxHandle | undefined, parent: AbortSignal, inheritedReadOnly = false) {
    const scope = new AbortController();
    const lifetime = AbortSignal.any([port.signal, parent]);
    const signal = AbortSignal.any([lifetime, scope.signal]);
    let running: Promise<unknown> | undefined;
    let finishing = false;
    const context: TransactionContext = {
      ...outerOperations(guard, operations(signal, () => inherited, inheritedReadOnly)),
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
            : participate(inherited, workSignal, work, inheritedReadOnly).catch(error => {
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

  return { transact, invocation, outside: <T>(work: () => T): T => guard ? guard.outside(work) : work() };
}
