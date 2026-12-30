export * from "./page-client.ts";
export { arr, bool, int, lit, nullable, num, obj, opt, str, tool, type CallContext, type CheckedTools, type Static, type Tools } from "./definitions.ts";
export declare function enrollAndConnect(name: string, options?: { title?: string; description?: string; signal?: AbortSignal }): Promise<import("./service-types.ts").Service>;
