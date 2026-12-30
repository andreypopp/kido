import { addAbortListener } from "node:events";
import { toolHandler, type CallContext, type CheckedTools, type Json, type JsonSchema, type Operations, type Options, type ToolName, type Tools } from "./definitions.ts";
import { decodeJson, encodeJson, isInvokeEvent, isInvokeOperation, isInvokeOutcome, type InvocationId, type InvokeEvent, type InvokeOperation, type InvokeOutcome } from "./invoke-wire.ts";
import { interruptible } from "./interruptible.ts";
import type { TxHandle } from "./transaction-wire.ts";
import type { transactionClient } from "./transactions.ts";

export interface InvokePort {
  readonly signal: AbortSignal;
  readonly returnSlots?: number;
  // Abort the port before rejecting a registration whose outcome is unknown.
  // Return uses reserved control credit and commits to dispatch synchronously.
  request(op: InvokeOperation, signal?: AbortSignal, tx?: TxHandle): Promise<InvokeOutcome>;
}

async function request<T extends InvokeOutcome["type"]>(
  port: InvokePort, op: InvokeOperation, expect: T, signal: AbortSignal,
  options?: { onInvalid?: (error: Error) => void; current?: () => TxHandle | undefined },
) {
  signal.throwIfAborted();
  if (!isInvokeOperation(op)) throw new Error("Invalid tools request.");
  // A dispatched Call or Register keeps the port's authoritative outcome.
  const outcome = op.type === "call" ? await port.request(op, signal, options?.current?.())
    : op.type === "register" ? await port.request(op, signal)
      : await interruptible(signal, () => port.request(op, signal));
  if (!isInvokeOutcome(outcome) || outcome.type !== expect) {
    const error = new Error("Invalid tools reply.");
    options?.onInvalid?.(error);
    throw error;
  }
  return outcome as Extract<InvokeOutcome, { type: T }>;
}

function operationSignal(scope: AbortSignal, options?: Options) {
  return options?.signal ? AbortSignal.any([scope, options.signal]) : scope;
}

export function invokeCalls(port: InvokePort, scope: AbortSignal, current?: () => TxHandle | undefined): Pick<Operations, "call" | "client"> {
  const call: Operations["call"] = async (name, args, options) => {
    const signal = operationSignal(scope, options);
    signal.throwIfAborted();
    const { result } = await request(port, { type: "call", name, args: encodeJson(args) }, "called", signal, { current });
    return decodeJson(result) as Json;
  };
  return {
    call,
    client<T>(service: string): T {
      return new Proxy(Object.create(null), {
        get(_, key) {
          if (typeof key !== "string" || key === "then") return undefined;
          return (args = {}) => call(`${service}.${key}`, args);
        },
      });
    },
  };
}

function invokeDiscovery(port: InvokePort, scope: AbortSignal): Pick<Operations, "search" | "describe"> {
  return {
    async search(query = "", options) {
      const { tools } = await request(port, { type: "search", query }, "found", operationSignal(scope, options));
      return tools.map(({ name, description }) => ({ name: name as ToolName, description }));
    },
    async describe(name, options) {
      const { contract } = await request(port, { type: "describe", name }, "described", operationSignal(scope, options));
      if (contract.name !== name) throw new Error("Invalid tool contract.");
      return { name: contract.name, description: contract.description, input: decodeJson(contract.input) as JsonSchema, output: decodeJson(contract.output) as JsonSchema };
    },
  };
}

export function invocationClient(port: InvokePort, transactions: Pick<ReturnType<typeof transactionClient>, "invocation">) {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([port.signal, lifetime.signal]);
  const handlers = new Map<string, NonNullable<ReturnType<typeof toolHandler>>>();
  const active = new Map<InvocationId, { scope: AbortController; task: Promise<void> }>();
  const maxHandlers = 32;
  const maxBytes = 8 * 1024 * 1024;
  let handlersInFlight = 0;
  let argBytes = 0;
  let resultBytes = 0;
  let returnsInFlight = 0;
  const returnWaiters = new Set<() => void>();
  let phase: "open" | "registering" | "announcing" | "ready" = "open";
  let closing: Promise<void> | undefined;

  async function register<T extends Tools>(tools: T & CheckedTools<NoInfer<T>>) {
    signal.throwIfAborted();
    if (phase !== "open") throw new Error("Register tools before readiness, one batch at a time.");
    phase = "registering";
    try {
      const entries = Object.entries(tools).map(([name, value]) => {
        const handler = toolHandler(value);
        if (!handler) throw new Error(`Use tool() to define ${name}.`);
        if (handlers.has(name)) throw new Error(`Tool already registered: ${name}.`);
        return [name, handler] as const;
      });
      const contracts = entries.map(([name, { description, input, output }]) => ({ name, description, input, output }));
      await request(port, { type: "register", tools: contracts }, "registered", signal, { onInvalid: error => lifetime.abort(error) });
      signal.throwIfAborted();
      for (const [name, handler] of entries) handlers.set(name, handler);
    } finally {
      phase = "open";
    }
  }

  // Send Ready on this port's connection. Abort the port before rejecting an unknown outcome.
  async function ready(send: (options?: Options) => Promise<void>, options?: Options) {
    const scoped = options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
    scoped.throwIfAborted();
    if (phase !== "open") throw new Error("Wait for tool registration before readiness. Call readiness once.");
    try {
      // Only the sender knows whether Ready already reached the broker.
      phase = "announcing";
      await send({ signal: scoped });
      if (closing) lifetime.signal.throwIfAborted();
      phase = "ready";
    } catch (error) {
      phase = "open";
      throw error;
    }
  }

  type Return = Extract<InvokeOperation, { type: "return" }>["outcome"];
  const invalidArguments = Symbol();
  const invalidResult = Symbol();
  async function run(event: Extract<InvokeEvent, { type: "invoke" }>, context: CallContext,
    reserve: (result: string) => boolean): Promise<Return> {
    const handler = handlers.get(event.name);
    if (!handler) throw new Error("Tool is not registered.");
    let args;
    try {
      args = handler.checkInput(decodeJson(event.args));
    } catch {
      throw invalidArguments;
    }
    const value = await handler.run(args, context);
    context.signal.throwIfAborted();
    try {
      const { text } = handler.encodeResult(value);
      if (reserve(text)) return { type: "success", result: text };
    } catch {
      // Do not send error details from the handler.
    }
    throw invalidResult;
  }

  function fault(): never {
    const error = new Error("Invalid tool invocation event.");
    lifetime.abort(error);
    throw error;
  }

  function receive(event: InvokeEvent, inherited?: TxHandle) {
    if (signal.aborted) return;
    if (!isInvokeEvent(event)) fault();
    const current = active.get(event.invocation);
    if (event.type === "interrupt") {
      current?.scope.abort();
      return;
    }
    if ((phase !== "announcing" && phase !== "ready") || current || active.size >= 2 * maxHandlers) fault();
    const { invocation } = event;
    const bytes = Buffer.byteLength(event.args);
    const admitted = handlersInFlight < maxHandlers && argBytes + bytes <= maxBytes;
    const scope = new AbortController();
    const scoped = AbortSignal.any([signal, scope.signal]);
    let running = admitted;
    let finishing = admitted;
    let returned = false;
    let reserved = 0;
    const release = () => {
      if (!running && !finishing && returned) {
        resultBytes -= reserved;
        active.delete(invocation);
      }
    };
    if (admitted) {
      handlersInFlight++;
      argBytes += bytes;
    }
    const pending = Promise.resolve().then(async (): Promise<Return> => {
      if (!admitted) return { type: "failure", kind: "failed" };
      let started = false;
      const releaseWork = () => {
        handlersInFlight--;
        argBytes -= bytes;
        running = false;
        release();
      };
      try {
        scoped.throwIfAborted();
        const frame = transactions.invocation(invocation, inherited, scoped);
        const context: CallContext = { ...invokeDiscovery(port, frame.context.signal), ...frame.context,
          caller: Object.freeze({ ...event.caller }) };
        return await frame.finish(() => {
          started = true;
          return run(event, context, result => {
            if (context.signal.aborted) return false;
            const bytes = Buffer.byteLength(result);
            if (resultBytes + bytes > maxBytes) return false;
            resultBytes += bytes;
            reserved = bytes;
            return true;
          }).finally(releaseWork);
        });
      } catch (error) {
        return { type: "failure", kind: error === invalidArguments ? "invalid_arguments"
          : error === invalidResult ? "invalid_result" : "failed" };
      } finally {
        if (!started) releaseWork();
        finishing = false;
        release();
      }
    });
    let returnSent = false;
    const task = Promise.resolve().then(async () => {
      const outcome = await interruptible(scoped, () => pending);
      while (returnsInFlight >= (port.returnSlots ?? Infinity)) {
        const available = Promise.withResolvers<void>();
        returnWaiters.add(available.resolve);
        try { await interruptible(scoped, () => available.promise); }
        finally { returnWaiters.delete(available.resolve); }
      }
      scoped.throwIfAborted();
      returnsInFlight++;
      try {
        const reply = await interruptible(signal, () => {
          scoped.throwIfAborted();
          returnSent = true;
          // Drain a dispatched Return even if its invocation is interrupted.
          return port.request({ type: "return", invocation, outcome }, signal);
        });
        if (!isInvokeOutcome(reply) || reply.type !== "returned") throw new Error("Invalid tool return reply.");
      } finally {
        returnsInFlight--;
        for (const wake of returnWaiters) wake();
        returnWaiters.clear();
      }
    }).catch(() => {
      if (!signal.aborted && (returnSent || !scoped.aborted)) {
        lifetime.abort(new Error("Cannot return the tool result."));
      }
    }).finally(() => {
      scope.abort();
      returned = true;
      release();
    });
    active.set(invocation, { scope, task });
  }

  function close() {
    if (closing) return closing;
    closing = Promise.all([...active.values()].map(({ task }) => task)).then(() => {});
    lifetime.abort(new DOMException("Tool invocation client closed.", "AbortError"));
    handlers.clear();
    return closing;
  }

  // The owner checks for an earlier abort and listens for later aborts.
  // Retire the transport only once, including if its teardown calls close().
  return { signal, service: { register, ...invokeCalls(port, signal), ...invokeDiscovery(port, signal) }, ready, receive, close } as const;
}
