import type { DataClient, TableOperations } from "./data-access.ts";
import type { Operations } from "./definitions.ts";
import type { TransactionContext } from "./transactions.ts";

export { DataWatchError, type TableContract, type TableSummary, type SqlResult, type SqlRow, type SqlScalar, type SqlStatement, type SqlWatch } from "./data-access.ts";
export type { ClientOf, Contract, Json, JsonObject, Options, ToolName, ToolSummary } from "./definitions.ts";
export type { Transaction } from "./transactions.ts";
export { newId } from "../row-id.ts";
export declare const execute: DataClient["execute"], executeBatch: DataClient["executeBatch"], watch: DataClient["watch"];
export declare const call: Operations["call"], client: Operations["client"];
export declare const search: Operations["search"], describe: Operations["describe"];
export declare const tables: TableOperations["tables"], describeTable: TableOperations["describeTable"];
export declare const transact: TransactionContext["transact"];

export { id } from "./definitions.ts";
export { arr, bool, int, lit, nullable, num, obj, opt, str, tool, type CallContext, type CheckedTools, type Static, type Tools } from "./definitions.ts";
export declare function enrollAndConnect(name: string, options?: { title?: string; description?: string; signal?: AbortSignal }): Promise<import("./service-types.ts").Service>;
