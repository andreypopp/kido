import assert from "node:assert/strict";
import { test } from "node:test";
import type { SqlResult } from "./data-client.ts";
import type { Json, ToolName } from "./definitions.ts";
import type { InvocationId } from "./invoke-wire.ts";
import { isTxOperation, type TxHandle, type TxOutcome } from "./transaction-wire.ts";
import { transactionClient, type Transaction, type TransactionPort } from "./transactions.ts";

const invocationId = "1".repeat(32) as InvocationId;
const root = "2".repeat(32);
const localTx = "3".repeat(32);
const late = "4".repeat(32);
const newPort = (request: TransactionPort["request"], operations?: TransactionPort["operations"]): TransactionPort => ({
  signal: new AbortController().signal,
  request(op, signal) {
    assert(isTxOperation(op));
    return request(op, signal);
  },
  operations: operations ?? ((signal, current) => ({
    async execute() { signal.throwIfAborted(); current(); return { rows: [], rowCount: 0 }; },
    async call() { signal.throwIfAborted(); current(); return null; },
    client<T>(): T { signal.throwIfAborted(); throw new Error("Unexpected client."); },
  })),
});

test("Planner, todo and calendar use one transaction with distinct frames", async () => {
  const failure = new Error("Calendar failed.");
  for (const fail of [false, true]) {
    const frames: { service: string; tx: string }[] = [];
    const writes: [TxHandle | undefined, string][] = [];
    const events: string[] = [];
    function current(service: string, tx: TxHandle | undefined) {
      assert.deepEqual(frames.at(-1), { service, tx });
    }
    function connection(service: string) {
      return transactionClient(newPort(async op => {
        assert.equal(service, "planner");
        events.push(op.type);
        switch (op.type) {
          case "begin":
            frames.push({ service, tx: root });
            return { type: "begun", tx: root };
          case "commit":
            current(service, op.tx);
            assert.equal(frames.length, 1);
            frames.pop();
            return { type: "committed" };
          case "rollback":
            current(service, op.tx);
            assert.equal(frames.length, 1);
            frames.pop();
            return { type: "rolled_back" };
        }
      }, (signal, tx) => {
        const call = async (name: ToolName): Promise<Json> => {
          signal.throwIfAborted();
          current(service, tx());
          const callee = name.split(".")[0]!;
          events.push(name);
          const frame = { service: callee, tx: (frames.length + 4).toString(16).repeat(32) };
          frames.push(frame);
          const { context: incoming, finish } = connection(callee).invocation(invocationId, frame.tx, signal);
          try {
            return await finish(async () => {
              await incoming.execute(callee);
              if (callee === "todo") {
                await incoming.transact(async nested => {
                  await nested.client<{ schedule(): Promise<Json> } & ReturnType<Transaction["client"]>>("calendar").schedule();
                });
              } else {
                try {
                  await incoming.transact(async nested => {
                    await nested.execute("event");
                    if (fail) throw failure;
                  });
                } catch (error) {
                  assert.equal(error, failure);
                }
              }
              return "ok";
            });
          } finally {
            assert.equal(frames.pop(), frame);
          }
        };
        return {
          async execute<R>(sql: string): Promise<SqlResult<R>> {
            signal.throwIfAborted();
            current(service, tx());
            writes.push([tx(), sql]);
            return { rows: [], rowCount: 1 };
          },
          call,
          define() { assert.fail("Unexpected define."); },
          client<T>(name: string): T {
            return { schedule: () => call(`${name}.schedule`) } as T;
          },
        };
      }));
    }
    let stale!: Transaction;
    const result = connection("planner").transact(async tx => {
      stale = tx;
      assert.deepEqual(Object.keys(tx).sort(), ["call", "client", "execute", "signal"]);
      await tx.execute("plan");
      return tx.call("todo.add", {});
    });
    if (fail) await assert.rejects(result, error => error === failure);
    else assert.equal(await result, "ok");
    await assert.rejects(stale.execute("late"), /callback has returned/);
    assert.deepEqual(events, ["begin", "todo.add", "calendar.schedule", fail ? "rollback" : "commit"]);
    assert.deepEqual(writes, [[root, "plan"], ["5".repeat(32), "todo"], ["6".repeat(32), "calendar"], ["6".repeat(32), "event"]]);
    assert.deepEqual(frames, []);
  }
});

test("A local tool transaction starts once, routes context operations, and commits before transact() resolves", async () => {
  for (const valid of [false, true]) {
    const events: unknown[] = [];
    const validation = new Error("Invalid result.");
    const controller = new AbortController();
    const client = transactionClient(newPort(async op => {
      events.push(op);
      if (op.type === "begin") return { type: "begun", tx: localTx };
      if (op.type === "commit") {
        assert.equal("finish" in ctx, false);
        return { type: "committed" };
      }
      throw new Error("Rollback failed.");
    }, (_signal, tx) => ({
      async execute() { events.push(["execute", tx()]); return { rows: [], rowCount: 0 }; },
      async call() { events.push(["call", tx()]); return null; },
      watch() { assert.fail("Unexpected watch."); },
      client<T>(): T {
        return { call: async () => assert.fail("The context has its own client.") } as T;
      },
    })));
    const { context: ctx, finish } = client.invocation(invocationId, undefined, controller.signal);
    assert.deepEqual(Object.keys(ctx).sort(), ["call", "client", "execute", "signal", "transact"]);
    const proxy = ctx.client<{ call(): Promise<void> } & ReturnType<Transaction["client"]>>("tool");
    const result = finish(async () => {
      await ctx.execute("before");
      await proxy.call();
      await ctx.transact(async tx => { await tx.execute("first"); });
      await ctx.call("tool.call", {});
      await proxy.call();
      await ctx.transact(async tx => { await tx.execute("second"); });
      events.push("validate");
      if (!valid) throw validation;
      return "valid";
    });
    await assert.rejects(finish(async () => assert.fail("Concurrent finish ran.")), /already finishing or finished/);
    if (valid) assert.equal(await result, "valid");
    else await assert.rejects(result, error => error === validation);
    await assert.rejects(finish(async () => assert.fail("Repeated finish ran.")), /already finishing or finished/);
    assert(ctx.signal.aborted);
    assert.deepEqual(events, [
      ["execute", undefined], ["call", undefined],
      { type: "begin", invocation: invocationId }, ["execute", localTx], { type: "commit", tx: localTx },
      ["call", undefined], ["call", undefined],
      { type: "begin", invocation: invocationId }, ["execute", localTx], { type: "commit", tx: localTx },
      "validate",
    ]);
  }
});

test("Returning before a transaction callback stops it and rolls back a late begin", { timeout: 1000 }, async () => {
  const begun = Promise.withResolvers<TxOutcome>();
  const beginStarted = Promise.withResolvers<AbortSignal>();
  const events: string[] = [];
  const client = transactionClient(newPort(async (op, signal) => {
    events.push(op.type);
    if (op.type === "begin") {
      beginStarted.resolve(signal!);
      return begun.promise;
    }
    return { type: "rolled_back" };
  }));
  const { context: ctx, finish } = client.invocation(invocationId, undefined, new AbortController().signal);
  const pending = finish(async () => {
    void ctx.transact(async () => assert.fail("Work ran after abort."));
    await assert.rejects(ctx.transact(async () => {}), /previous transaction callback/);
    return "too soon";
  });
  const signal = await beginStarted.promise;
  if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  begun.resolve({ type: "begun", tx: late });
  await assert.rejects(pending, /returned before its transaction callback/);
  assert.deepEqual(events, ["begin", "rollback"]);
});

test("Abort stops an uncooperative service or tool callback and rolls back", { timeout: 1000 }, async () => {
  for (const local of [false, true]) {
    const entered = Promise.withResolvers<Transaction>();
    const controller = new AbortController();
    const events: string[] = [];
    const client = transactionClient(newPort(async op => {
      events.push(op.type);
      return op.type === "begin" ? { type: "begun", tx: root } : { type: "rolled_back" };
    }));
    const work = async (tx: Transaction) => {
      entered.resolve(tx);
      return new Promise<never>(() => {});
    };
    const { context, finish } = client.invocation(invocationId, undefined, controller.signal);
    const pending = local ? finish(() => context.transact(work)) : client.transact(work, { signal: controller.signal });
    const tx = await entered.promise;
    controller.abort();
    await assert.rejects(pending, error => error === controller.signal.reason);
    assert.equal(tx.signal.reason, controller.signal.reason);
    assert.deepEqual(events, ["begin", "rollback"]);
  }
});

test("A sent commit waits for the authoritative result despite abort", { timeout: 1000 }, async () => {
  const unknown = Object.assign(new Error("Unknown commit outcome."), { kind: "unknown_outcome" });
  for (const failure of [undefined, new Error("Commit rejected."), unknown]) {
    const committed = Promise.withResolvers<TxOutcome>();
    const commitStarted = Promise.withResolvers<void>();
    const controller = new AbortController();
    const events: string[] = [];
    const client = transactionClient(newPort(async (op, signal) => {
      events.push(op.type);
      if (op.type === "begin") return { type: "begun", tx: root };
      if (op.type === "rollback") return { type: "rolled_back" };
      assert.equal(signal, undefined);
      commitStarted.resolve();
      return committed.promise;
    }));
    const result = client.transact(async () => 42, { signal: controller.signal });
    await commitStarted.promise;
    controller.abort();
    if (failure === undefined) {
      committed.resolve({ type: "committed" });
      assert.equal(await result, 42);
    } else {
      committed.reject(failure);
      await assert.rejects(result, error => error === failure);
    }
    assert.deepEqual(events, ["begin", "commit"]);
  }
});

test("a refusal in a readOnly transaction names readOnly and keeps its kind", async () => {
  const refused = Object.assign(new Error("Refused."), { kind: "refused" });
  const client = transactionClient(newPort(async op => op.type === "begin"
    ? { type: "begun", tx: localTx } : { type: "rolled_back" }, () => ({
    async execute() { throw refused; },
    async call() { throw refused; },
    client<T>(): T { throw refused; },
  })));
  for (const work of [(tx: Transaction) => tx.execute("write"), (tx: Transaction) => tx.call("todo.add", {})]) {
    await assert.rejects(client.transact(work, { readOnly: true }),
      { kind: "refused", message: "The broker refused the operation. A readOnly transaction cannot write." });
    await assert.rejects(client.transact(work), error => error === refused);
  }
});
