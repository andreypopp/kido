import type { DataClient, TableOperations } from "./data-access.ts";
import type { Operations } from "./definitions.ts";
import type { TransactionContext } from "./transactions.ts";

export { DataWatchError, type Index, type TableContract, type TableSummary, type SqlResult, type SqlRow, type SqlScalar, type SqlValue, type SqlStatement, type SqlWatch } from "./data-access.ts";
export type { TableOperations } from "./data-access.ts";
export type { CallContext, CheckedTools, ClientOf, Contract, ErrorKind, Json, JsonObject, JsonSchema, Operations, Options, Schema,
  ServiceDefinition, ServiceError, Static, Tool, ToolName, Tools, ToolSummary } from "./definitions.ts";
export type { Transaction, TransactionContext, TransactOptions } from "./transactions.ts";
export type { Cleanup, IndexEntry, Start, Table, TableOptions } from "./service.ts";
export type { ConnectedService, RunningService } from "./service-types.ts";
export type { Service as ServiceIdentity } from "./wire.ts";
export { newId } from "../row-id.ts";
export declare const execute: DataClient["execute"], executeBatch: DataClient["executeBatch"], watch: DataClient["watch"];
export declare const call: Operations["call"], client: Operations["client"];
export declare const search: Operations["search"], describe: Operations["describe"];
export declare const tables: TableOperations["tables"], describeTable: TableOperations["describeTable"];
export declare const transact: TransactionContext["transact"];

export { arr, bool, id, int, lit, map, nullable, num, obj, oneOf, opt, str, tool, union } from "./definitions.ts";
export { service, table } from "./service.ts";
export { tableFunction } from "./functions.ts";
export type { TableFunction } from "./functions.ts";
