import type { ClientOf, Json, JsonSchema, Operations, Options, ServiceDefinition, ToolName, Tools } from "./definitions.ts";
import { interruptible } from "./interruptible.ts";
import { decodeJson, encodeJson, isInvokeOperation, isInvokeOutcome, isToolName, type InvokeOperation, type InvokeOutcome } from "./invoke-wire.ts";
import type { TxHandle } from "./transaction-wire.ts";

export interface InvokePort {
  readonly signal: AbortSignal;
  readonly returnSlots?: number;
  // Abort the port before rejecting a registration whose outcome is unknown.
  // Return uses reserved control credit and commits to dispatch synchronously.
  request(op: InvokeOperation, signal?: AbortSignal, tx?: TxHandle): Promise<InvokeOutcome>;
}

export async function requestInvoke<T extends InvokeOutcome["type"]>(
  port: InvokePort, op: InvokeOperation, expect: T, signal: AbortSignal,
  options?: { onInvalid?: (error: Error) => void; current?: () => TxHandle | undefined },
) {
  signal.throwIfAborted();
  if ((op.type === "call" || op.type === "describe") && !isToolName(op.name)) {
    const name = String(op.name);
    const shown = name.length > 80 ? `${name.slice(0, 80)}…` : name;
    throw Object.assign(new Error(`Invalid tool name "${shown.toWellFormed()}".`), { kind: "invalid" });
  }
  if (!isInvokeOperation(op)) throw new Error("Invalid tools request.");
  // A dispatched Call or Register keeps the port's authoritative outcome.
  const outcome = op.type === "call" ? await port.request(op, signal, options?.current?.())
    : op.type === "register" ? await port.request(op, signal)
      : await interruptible(signal, () => port.request(op, signal));
  // The error of a tool, or of its check: `invalid` means that the handler did not run.
  if (op.type === "call" && isInvokeOutcome(outcome) && outcome.type === "failed") {
    throw Object.assign(new Error(outcome.message), { kind: outcome.kind === "invalid_arguments" ? "invalid" : "failed" });
  }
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
    const { result } = await requestInvoke(port, { type: "call", name, args: encodeJson(args, "tool arguments") }, "called", signal, { current });
    return decodeJson(result) as Json;
  };
  return { call, client: <S extends ServiceDefinition | Tools>(service: string) => clientProxy<ClientOf<S>>(call, service) };
}

export function clientProxy<T>(call: Operations["call"], service: string): T {
  return new Proxy(Object.create(null), {
    get(_, key) {
      if (typeof key !== "string" || key === "then") return undefined;
      return (args = {}) => call(`${service}.${key}`, args);
    },
  });
}

export function invokeDiscovery(port: InvokePort, scope: AbortSignal): Pick<Operations, "search" | "describe"> {
  return {
    async search(query = "", options) {
      const { tools } = await requestInvoke(port, { type: "search", query }, "found", operationSignal(scope, options));
      return tools.map(({ name, description }) => ({ name: name as ToolName, description }));
    },
    async describe(name, options) {
      const { contract } = await requestInvoke(port, { type: "describe", name }, "described", operationSignal(scope, options));
      if (contract.name !== name) throw new Error("Invalid tool contract.");
      return { name: contract.name as ToolName, description: contract.description, input: decodeJson(contract.input) as JsonSchema, output: decodeJson(contract.output) as JsonSchema };
    },
  };
}
