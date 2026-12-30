import { addAbortListener } from "node:events";
import { isAbsolute } from "node:path";
import { connectService, type Service } from "./client.ts";
import { NoBrokerError, paneDiscovery, type PaneFacts } from "./pane.ts";
import { checkSignal, socketPath, ToolsSocket } from "./socket.ts";
import { isServiceName } from "./wire.ts";

type Connection = {
  stop: AbortController;
  waiters: Set<PromiseWithResolvers<Service>>;
  service?: Service;
};

// A stale socket refuses, and the file can go away after discovery.
function absent(error: unknown) {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof Error && "code" in cause && (cause.code === "ECONNREFUSED" || cause.code === "ENOENT");
}

export function paneClient(facts: Readonly<PaneFacts>, options: {
  stateHome: string;
  name: string;
  title?: string;
  description?: string;
  signal: AbortSignal;
}) {
  const { stateHome, name, title, description, signal: lifetime } = options;
  if (typeof stateHome !== "string" || !isAbsolute(stateHome) || !stateHome.isWellFormed() || stateHome.includes("\0")) {
    throw new Error("Invalid service state path.");
  }
  if (!isServiceName(name)) throw new Error("Invalid service name.");
  for (const value of [title, description]) {
    if (value !== undefined && (typeof value !== "string" || !value.isWellFormed())) {
      throw new Error("Invalid service metadata.");
    }
  }
  const discovery = paneDiscovery(facts);
  let current: Connection | undefined;
  let draining: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  function clear(connection: Connection) {
    if (current === connection) current = undefined;
  }

  async function open(connection: Connection) {
    const { stop: { signal }, waiters } = connection;
    let link: ToolsSocket | undefined;
    let listener: ReturnType<typeof addAbortListener> | undefined;
    const work = new Set<Promise<unknown>>();
    try {
      const attempt = await discovery.discover(signal);
      checkSignal(signal);
      const socket = link = new ToolsSocket(socketPath(attempt.socket));
      listener = addAbortListener(signal, () => { void socket.close(); });
      const welcome = await socket.hello(attempt.hello).catch(error => {
        throw absent(error) ? new NoBrokerError() : error;
      });
      attempt.accept(welcome);
      socket.signal.throwIfAborted();
      const service = await connectService(socket, { stateHome, database: welcome.database, name, title, description }, task => {
        work.add(task);
        const remove = () => { work.delete(task); };
        void task.then(remove, remove);
      });
      signal.throwIfAborted();
      socket.signal.throwIfAborted();
      connection.service = service;
      addAbortListener(service.signal, () => clear(connection));
      for (const waiter of waiters) waiter.resolve(service);
      waiters.clear();
      await socket.closed;
    } catch (error) {
      clear(connection);
      const closed = link?.close();
      for (const waiter of waiters) waiter.reject(error);
      waiters.clear();
      await closed;
    } finally {
      listener?.[Symbol.dispose]();
      await Promise.allSettled(work);
    }
  }

  function stop(connection: Connection, error: Error) {
    clear(connection);
    for (const waiter of connection.waiters) waiter.reject(error);
    connection.waiters.clear();
    connection.stop.abort(error);
  }

  function close(): Promise<void> {
    if (!closing) {
      closing = draining ?? Promise.resolve();
      lifetimeListener[Symbol.dispose]();
      if (current) stop(current, new Error("Service pane scope closed."));
    }
    return closing;
  }

  const lifetimeListener = addAbortListener(lifetime, () => { void close(); });
  if (lifetime.aborted) void close();

  return {
    async get(signal?: AbortSignal): Promise<Service> {
      if (closing) throw new Error("Service pane scope closed.");
      checkSignal(signal);
      if (current?.service?.signal.aborted) current = undefined;
      if (current?.service) return current.service;
      const connection = current ??= { stop: new AbortController(), waiters: new Set() };
      draining ??= Promise.resolve().then(async () => {
        try {
          while (!closing && current) await open(current);
        } finally { draining = undefined; }
      });
      const waiter = Promise.withResolvers<Service>();
      connection.waiters.add(waiter);
      using _listener = signal && addAbortListener(signal, () => {
        if (!connection.waiters.delete(waiter)) return;
        const error = new Error("Service operation cancelled.");
        if (connection.waiters.size === 0) stop(connection, error);
        waiter.reject(error);
      });
      const service = await waiter.promise;
      if (closing) throw new Error("Service pane scope closed.");
      checkSignal(signal);
      service.signal.throwIfAborted();
      return service;
    },
    close,
  };
}
