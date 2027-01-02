import { addAbortListener } from "node:events";
import { isAbsolute } from "node:path";
import { credential } from "./credentials.ts";
import { tableAccess } from "./data-access.ts";
import { dataClient, dataExecute } from "./data-client.ts";
import { refuseInside } from "./guard.ts";
import { nodeGuard as guard } from "./node-guard.ts";
import { arr, bool, id, int, lit, map, newId, nullable, union, oneOf, num, obj, opt, str, tool } from "./definitions.ts";
import { functionRows, tableFunction } from "./functions.ts";
import { invocationClient, invokeCalls, type ToolFailure } from "./invoke-client.ts";
import { checkSignal, RETURN_SLOTS, socketPath, ToolsSocket } from "./socket.ts";
import { sourceRows, tableRows } from "./rows.ts";
import { outerData, outerOperations, transactionClient } from "./transactions.ts";
import { service as defineService, table } from "./service.ts";
import { isServiceName, type Reply, type Service as Identity } from "./wire.ts";
import type { Service } from "./service-types.ts";

export type { Index, TableContract, TableSummary } from "./data-access.ts";
export type { ConnectedService, Service } from "./service-types.ts";

type Binding = {
  socket: string;
  stateHome: string;
  instance: string;
  session: string;
  database: string;
  grant: string;
};
type Scope = { signal: AbortSignal; onDispose(fn: () => Promise<void>): void };
type Options = { signal?: AbortSignal };
type ConnectOptions = Options & { title?: string; description?: string; onSecret(secret: string): void; onToolFailure?: ToolFailure };
export type Connect = (name: string, options: ConnectOptions) => Promise<Service>;
export async function connectService(link: ToolsSocket, { stateHome, database, name, title, description, onSecret, onToolFailure }: {
  stateHome: string; database: string; name: string; title?: string; description?: string; onSecret?(secret: string): void;
  onToolFailure?: ToolFailure;
}, track: (acquisition: Promise<unknown>) => void): Promise<Service> {
  link.signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  using _listener = addAbortListener(link.signal, () => stopped.reject(link.signal.reason));
  const metadata = { title, description };
  const acquire = credential({
    stateHome, database, name, signal: link.signal,
    async enroll(name, secret) {
      onSecret?.(secret);
      const { service } = await link.request({ type: "enroll", name, secret, ...metadata });
      return service;
    },
  });
  track(acquire);
  const saved = await Promise.race([stopped.promise, acquire]);
  onSecret?.(saved.secret);
  const { service } = await link.request({ type: "auth", credential: saved, ...metadata });
  if (service.id !== saved.service.id || service.name !== saved.service.name) {
    throw new Error("Invalid service authentication identity.");
  }
  return authenticatedService(link, service, onToolFailure);
}

export type ServicePort = Pick<ToolsSocket, "signal" | "close" | "data" | "invoke" | "transaction">;
const ports = new WeakMap<Service, ServicePort>();
export const servicePort = (service: Service) => ports.get(service)!;

export function authenticatedService(link: ServicePort & Pick<ToolsSocket, "closed" | "bindEvents"> & {
    request(op: { type: "ready" | "list_services" }, signal?: AbortSignal): Promise<Reply>;
  }, service: Identity, onToolFailure?: ToolFailure): Service {
  link.signal.throwIfAborted();
  const data = link.data.bind(link);
  const invoke = { signal: link.signal, returnSlots: RETURN_SLOTS, request: link.invoke.bind(link) };
  const transactions = transactionClient({ signal: link.signal, guard, request: link.transaction.bind(link),
    operations(signal, current) {
      return { execute: dataExecute({ signal, request: data }, current), ...invokeCalls(invoke, signal, current) };
    },
  });
  const sources = sourceRows({ signal: link.signal, request: data }, transactions.held, guard, service.name);
  const tables = functionRows({ signal: link.signal, request: data }, guard, service.name);
  const invokes = invocationClient(invoke, transactions, data, onToolFailure, sources.write, tables);
  const retire = () => { if (!link.signal.aborted) void link.close(); };
  if (invokes.signal.aborted) retire();
  else {
    const watch = addAbortListener(invokes.signal, retire);
    void link.closed.then(() => {
      watch[Symbol.dispose]();
      return invokes.close();
    });
  }
  link.signal.throwIfAborted();
  link.bindEvents(invokes.receive);
  const { define, execute, executeBatch, watch } = dataClient({ signal: link.signal, request: data });
  const before = () => refuseInside(guard, "Do this before transact().");
  const authenticated: Service = {
    identity: Object.freeze(service),
    signal: link.signal,
    ...invokes.service,
    ...tableAccess({ signal: link.signal, request: data }),
    ...outerOperations(guard, { execute, call: invokes.service.call }),
    async define(...args) {
      before();
      return define(...args);
    },
    ...outerData(guard, { executeBatch, watch }),
    async defineFunctions(functions) {
      before();
      return tables.define(functions);
    },
    async changed(name) {
      before();
      return tables.changed(name);
    },
    async register(tools) {
      before();
      return invokes.service.register(tools);
    },
    transact: transactions.transact,
    async ready(options: Options = {}) {
      checkSignal(options.signal);
      await invokes.ready(async options => {
        const reply = await link.request({ type: "ready" }, options?.signal);
        if (reply.type !== "ready") throw new Error("Invalid service readiness reply.");
        await tables.started();
      }, options);
    },
    async listServices({ signal }: Options = {}) {
      const reply = await link.request({ type: "list_services" }, signal);
      if (reply.type !== "services") throw new Error("Invalid service list reply.");
      return reply.rows.map(({ connected_at, ...row }) => ({ ...row, connectedAt: connected_at }));
    },
    close: () => link.close(),
  };
  ports.set(authenticated, link);
  tableRows.set(authenticated, sources.open);
  return authenticated;
}

type ServiceModule = Pick<typeof import("./definitions.ts"), "tool" | "obj" | "str" | "int" | "num" | "bool" | "arr" | "opt" | "lit" | "map" | "nullable" | "union" | "oneOf" | "id" | "newId">
  & { service: typeof defineService; table: typeof table; tableFunction: typeof tableFunction };

/** What a service module gets as ko:app/data. */
export const serviceModule: ServiceModule = { tool, obj, str, int, num, bool, arr, opt, lit, map, nullable, union, oneOf, id, newId, service: defineService, table, tableFunction };

export function hostTools(binding: Readonly<Binding>, scope: Scope): {
  /** What a service module gets as ko:app/data. */
  module: ServiceModule;
  connect: Connect;
} {
  const { socket, stateHome, instance, session, database, grant } = binding;
  const path = socketPath(socket);
  if (typeof stateHome !== "string" || !isAbsolute(stateHome) || stateHome.includes("\0")) {
    throw new Error("Invalid service host paths.");
  }
  const sockets = new Set<ToolsSocket>();
  const acquisitions = new Set<Promise<unknown>>();
  const { signal: lifetime } = scope;
  let disposing: Promise<void> | undefined;
  const dispose = () => disposing ??= Promise.resolve().then(async () => {
    await Promise.allSettled([...acquisitions, ...[...sockets].map(link => link.close())]);
  });
  if (lifetime.aborted) throw new Error("Service host scope closed.");
  const listener = addAbortListener(lifetime, () => { void dispose(); });
  try {
    scope.onDispose(async () => {
      listener[Symbol.dispose]();
      await dispose();
    });
  } catch (error) {
    listener[Symbol.dispose]();
    throw error;
  }

  return {
    module: serviceModule,
    async connect(name, { title, description, signal, onSecret, onToolFailure }) {
      refuseInside(guard, "Do this before transact().");
      if (disposing || lifetime.aborted) throw new Error("Service host scope closed.");
      checkSignal(signal);
      if (!isServiceName(name)) throw new Error("Invalid service name.");
      const link = new ToolsSocket(path);
      sockets.add(link);
      void link.closed.then(() => sockets.delete(link));
      using _caller = signal && addAbortListener(signal, () => { void link.close(); });
      try {
        const welcome = await link.hello({ type: "host_hello", version: 1, grant });
        if (welcome.instance !== instance || welcome.session !== session || welcome.database !== database) {
          throw new Error("Service broker welcome does not match the host binding.");
        }
        return await connectService(link, { stateHome, database: welcome.database, name, title, description, onSecret, onToolFailure }, acquire => {
          acquisitions.add(acquire);
          const remove = () => { acquisitions.delete(acquire); };
          void acquire.then(remove, remove);
        });
      } catch (error) {
        await link.close();
        throw error;
      }
    },
  };
}
