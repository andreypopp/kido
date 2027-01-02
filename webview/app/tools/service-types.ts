import type { DataClient, TableOperations } from "./data-access.ts";
import type { CheckedTools, Operations, Options, Tools } from "./definitions.ts";
import type { TableFunction } from "./functions.ts";
import type { TransactionContext } from "./transactions.ts";
import type { Service as Identity, ServiceRow } from "./wire.ts";

export type ConnectedService = Omit<ServiceRow, "connected_at"> & { connectedAt: string };
export type Service = DataClient & Operations & TableOperations & Pick<TransactionContext, "transact"> & {
  readonly identity: Readonly<Identity>;
  readonly signal: AbortSignal;
  /** Replaces the table functions of the service. */
  defineFunctions(functions: Readonly<Record<string, TableFunction>>): Promise<void>;
  /** Live queries over the table function `name` ask for its rows again. */
  changed(name: string): Promise<void>;
  register<T extends Tools>(tools: T & CheckedTools<NoInfer<T>>): Promise<void>;
  ready(options?: Options): Promise<void>;
  listServices(options?: Options): Promise<ConnectedService[]>;
  close(): Promise<void>;
};

/** What start() gets: the host owns the life of the connection. */
export type RunningService = Omit<Service, "define" | "defineFunctions" | "register" | "ready" | "close" | "signal">;
