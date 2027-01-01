import { tableAccess, type DataPort } from "./data-access.ts";
import { toolHandler, type CallContext, type CheckedTools, type Operations, type Options, type Tools } from "./definitions.ts";
import { invokeCalls, invokeDiscovery, requestInvoke, type InvokePort } from "./invoke-calls.ts";
import type { Fetch } from "./functions.ts";
import { interruptible } from "./interruptible.ts";
import type { Service } from "./service-types.ts";
import type { TableChange } from "./data-wire.ts";
import type { TxHandle } from "./transaction-wire.ts";
import { cut } from "../dashboard-services/errors.ts";
import { decodeJson, failureBytes, isInvokeEvent, isInvokeOutcome, type InvocationId, type InvokeEvent, type InvokeOperation } from "./invoke-wire.ts";
import type { transactionClient } from "./transactions.ts";

export { invokeCalls, type InvokePort } from "./invoke-calls.ts";

/**
 * The host of the service gets each failure of a tool or of the write() of a source, which `label`
 * names. It gives the text back without its secrets.
 * `failure` is there for an error which goes to the log of the host.
 */
export type ToolFailure = (label: string, text: string, failure?: { error: unknown }) => string;

const busy = "The service has too many calls. Try again.";

/** A message has not more characters than this, so that no later step can fail for its length. */
const rawLength = 64 * 1024;

/** Only the message of an error leaves its handler. Each read of the value can throw. */
function thrown(error: unknown): { message: string; logged: unknown } {
  let message: unknown;
  try { message = typeof error === "string" ? error : (error as { message?: unknown }).message; } catch {}
  const text = typeof message === "string" && message ? message : "Unknown error.";
  const short = text.slice(0, rawLength);
  let logged = error;
  if (text.length > rawLength) {
    let stack: unknown;
    try { stack = (error as { stack?: unknown }).stack; } catch {}
    logged = { message: short, stack: typeof stack === "string" ? stack.slice(0, rawLength) : undefined };
  }
  return { message: short.replaceAll("\r\n", "\n").replace(/[^\P{Cc}\n]|\p{Cf}/gu, " ").toWellFormed(), logged };
}

export function invocationClient(port: InvokePort, transactions: Pick<ReturnType<typeof transactionClient>, "invocation" | "outside">,
  data: DataPort["request"], hook: ToolFailure = (_, text) => text,
  write: (change: TableChange, signal: AbortSignal) => Promise<void> = async () => { throw new Error("No source."); },
  fetch: Fetch = async () => { throw new Error("No table function."); }) {
  const lifetime = new AbortController();
  const signal: AbortSignal = AbortSignal.any([port.signal, lifetime.signal]);
  const handlers = new Map<string, NonNullable<ReturnType<typeof toolHandler>>>();
  const active = new Map<InvocationId, { scope: AbortController; task: Promise<void> }>();
  const maxHandlers = 32;
  const maxBytes = 8 * 1024 * 1024;
  let handlersInFlight = 0;
  let argBytes = 0;
  let resultBytes = 0;
  let returnsInFlight = 0;
  const returnWaiters = new Set<() => void>();
  let writing: Promise<void> | undefined;
  /** The broker sends at most 8 at once, and they have no part in the limits of the handlers. */
  const fetches = new Map<InvocationId, { scope: AbortController; task: Promise<void> }>();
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
      await requestInvoke(port, { type: "register", tools: contracts }, "registered", signal, { onInvalid: error => lifetime.abort(error) });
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
  type Failed = Extract<Return, { type: "failure" }>["kind"];
  /** `stage` gets the kind which a throw has from here on. */
  async function run(event: Extract<InvokeEvent, { type: "invoke" }>, context: CallContext,
    reserve: (result: string) => boolean, stage: (kind: Failed) => void): Promise<Return> {
    const handler = handlers.get(event.name);
    if (!handler) throw new Error("Tool is not registered.");
    stage("invalid_arguments");
    const args = handler.checkInput(decodeJson(event.args));
    stage("failed");
    const value = await handler.run(args, context);
    context.signal.throwIfAborted();
    stage("invalid_result");
    const { text } = handler.encodeResult(value);
    if (!reserve(text)) {
      throw new Error(Buffer.byteLength(text) > maxBytes ? "The tool result is too large."
        : "The results of the service that wait are too large. Try again.");
    }
    return { type: "success", result: text };
  }

  const short = (text: string) => Buffer.byteLength(text) > failureBytes
    ? `${cut(text, failureBytes - Buffer.byteLength("…"))}…` : text;

  /** `log` is false where the log of the host must have no entry. */
  function failure(label: string, error: unknown, kind: Failed, log: boolean): Return {
    const { message, logged } = thrown(error);
    let text = "Unknown error.";
    try { text = hook(label, message, log ? { error: logged } : undefined); }
    catch {}
    return { type: "failure", kind, message: short(text) };
  }

  /** Waits for a place and sends the result. `scoped` ends the wait for an outcome which nobody wants. */
  async function send(invocation: InvocationId, outcome: Return, scoped: AbortSignal, sent: () => void) {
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
        sent();
        // Drain a dispatched Return even if its invocation is interrupted.
        return port.request({ type: "return", invocation, outcome }, signal);
      });
      if (!isInvokeOutcome(reply) || reply.type !== "returned") throw new Error("Invalid tool return reply.");
    } finally {
      returnsInFlight--;
      for (const wake of returnWaiters) wake();
      returnWaiters.clear();
    }
  }

  function returnFailed() {
    lifetime.abort(new Error("Cannot return the tool result."));
  }

  /** It has a place of its own, so that calls which wait for the database cannot stop the writer. */
  function startWrite({ invocation, change }: Extract<InvokeEvent, { type: "write" }>) {
    if ((phase !== "announcing" && phase !== "ready") || writing) fault();
    writing = Promise.resolve().then(async () => {
      let outcome: Return = { type: "success", result: "null" };
      try { await write(change, signal); }
      catch (error) { outcome = failure(`Table "${change.table}" write`, error, "failed", !signal.aborted); }
      // The broker sends the next write only after this one has its answer.
      await send(invocation, outcome, signal, () => { writing = undefined; });
    }).catch(() => {
      if (!signal.aborted) returnFailed();
    });
  }

  function startFetch({ invocation, caller, function: name, args }: Extract<InvokeEvent, { type: "fetch" }>) {
    if ((phase !== "announcing" && phase !== "ready") || fetches.has(invocation) || active.has(invocation)) fault();
    const scope = new AbortController();
    const scoped = AbortSignal.any([signal, scope.signal]);
    let sent = false;
    const task = Promise.resolve().then(async () => {
      let outcome: Return;
      let kind = "failed" as Failed;
      try {
        const context = { caller: Object.freeze({ ...caller }), signal: scoped };
        outcome = { type: "rows", rows: await interruptible(scoped, () => fetch(name, args, context, value => { kind = value; })) };
      } catch (error) {
        outcome = failure(`Table function "${name}"`, error, kind, kind !== "invalid_arguments" && !scoped.aborted);
      }
      await send(invocation, outcome, scoped, () => { sent = true; });
    }).catch(() => {
      if (!signal.aborted && (sent || !scoped.aborted)) returnFailed();
    }).finally(() => {
      scope.abort();
      fetches.delete(invocation);
    });
    fetches.set(invocation, { scope, task });
  }

  function fault(): never {
    const error = new Error("Invalid tool invocation event.");
    lifetime.abort(error);
    throw error;
  }

  // A handler does not belong to the callback of the code which made the connection, or which called it.
  function receive(event: InvokeEvent, inherited?: TxHandle) {
    transactions.outside(() => start(event, inherited));
  }

  function start(event: InvokeEvent, inherited?: TxHandle) {
    if (signal.aborted) return;
    if (event.type === "write") return startWrite(event);
    if (!isInvokeEvent(event)) fault();
    if (event.type === "fetch") return startFetch(event);
    const current = active.get(event.invocation);
    if (event.type === "interrupt") {
      (current ?? fetches.get(event.invocation))?.scope.abort();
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
      if (!admitted) return { type: "failure", kind: "failed", message: busy };
      let kind = "failed" as Failed;
      let started = false;
      // A failed statement closes the transaction of the caller, and the broker interrupts the call with it:
      // the error of the handler then has no entry, so the statement gets the one entry of this call.
      let reported = false;
      const failed = inherited === undefined ? undefined : (error: Error, stack?: string) => {
        const { kind } = error as { kind?: string };
        // These are not failures of the statement. An error without a kind did not come from the broker.
        if (reported || !kind || kind === "cancelled" || kind === "expired" || kind === "unknown_outcome") return;
        reported = true;
        const { message } = thrown(error);
        try { hook(`Tool "${event.name}"`, message, { error: { message, stack: `Error: ${message}\n${stack?.slice(stack.indexOf("\n") + 1)}` } }); }
        catch {}
      };
      const releaseWork = () => {
        handlersInFlight--;
        argBytes -= bytes;
        running = false;
        release();
      };
      try {
        scoped.throwIfAborted();
        const frame = transactions.invocation(invocation, inherited, scoped, "read_only" in event, failed);
        const context: CallContext = { ...invokeDiscovery(port, frame.context.signal),
          ...tableAccess({ signal: frame.context.signal, request: data }), ...frame.context,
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
          }, value => { kind = value; }).finally(releaseWork);
        });
      } catch (error) {
        // The log has no error of the caller, and none which an abort causes.
        return failure(`Tool "${event.name}"`, error, kind,
          !reported && kind !== "invalid_arguments" && !scoped.aborted);
      } finally {
        if (!started) releaseWork();
        finishing = false;
        release();
      }
    });
    let returnSent = false;
    const task = Promise.resolve().then(async () => {
      const outcome = await interruptible(scoped, () => pending);
      await send(invocation, outcome, scoped, () => { returnSent = true; });
    }).catch(() => {
      if (!signal.aborted && (returnSent || !scoped.aborted)) {
        returnFailed();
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
    closing = Promise.all([...[...active.values(), ...fetches.values()].map(({ task }) => task), writing]).then(() => {});
    lifetime.abort(new DOMException("Tool invocation client closed.", "AbortError"));
    handlers.clear();
    return closing;
  }

  // The owner checks for an earlier abort and listens for later aborts.
  // Retire the transport only once, including if its teardown calls close().
  const service: Operations & Pick<Service, "register"> = { register, ...invokeCalls(port, signal), ...invokeDiscovery(port, signal) };
  return { signal, service, ready, receive, close } as const;
}
