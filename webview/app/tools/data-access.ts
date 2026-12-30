import type { Schema } from "@earendil-works/pi-schema";
import type { IndexLists } from "./table-schema.ts";
import type { JsonObject, Options } from "./definitions.ts";
import { dataWatch } from "./data-watch.ts";
import { decodeRow, encodeScalar, safeInteger, type SqlRow, type SqlScalar } from "./data-values.ts";
import { batchExcess, isDataOperation, MAX_PARAMS, MAX_WATCHES, type DataOperation, type DataResult,
  type Definition, type Query, type Statement, type TableDescription } from "./data-wire.ts";
import { isTableName, type TableSummary } from "./table-wire.ts";
import type { TxHandle } from "./transaction-wire.ts";
import type { Service as Identity } from "./wire.ts";
import type { Index } from "./table-schema.ts";

export { DataWatchError } from "./data-watch.ts";
export type { SqlRow, SqlScalar } from "./data-values.ts";

export type DataPort = {
  readonly signal: AbortSignal;
  readonly watchLease?: true;
  request(op: DataOperation, signal?: AbortSignal, tx?: TxHandle): Promise<DataResult>;
};
export type SqlStatement = { readonly sql: string; readonly params?: readonly SqlScalar[] };
/** `columns` are the names in the order of the statement. */
export type SqlResult<R = SqlRow> = { readonly columns: readonly string[]; readonly rows: readonly R[]; readonly rowCount: number };
export interface SqlWatch<R = SqlRow> extends AsyncIterable<readonly R[]> {
  close(): Promise<void>;
}
export type { Index } from "./table-schema.ts";
export type { TableSummary } from "./table-wire.ts";
export type TableContract = {
  readonly name: string;
  readonly owner: Readonly<Identity>;
  readonly schema: Definition["schema"];
  readonly indexes: readonly Index[];
};
export type TableOperations = {
  tables(query?: string, options?: Options): Promise<readonly TableSummary[]>;
  describeTable(name: string, options?: Options): Promise<TableContract>;
};
export type DataClient = {
  define(name: string, schema: Definition["schema"] | Schema<JsonObject>, options?: Options & IndexLists): Promise<void>;
  execute<R = SqlRow>(sql: string, params?: readonly SqlScalar[], options?: Options): Promise<SqlResult<R>>;
  executeBatch(statements: readonly SqlStatement[], options?: Options): Promise<readonly SqlResult[]>;
  watch<R = SqlRow>(sql: string, params?: readonly SqlScalar[], options?: Options): SqlWatch<R>;
};

function mapInput<T, U>(values: readonly T[], max: number, convert: (value: T) => U): U[] {
  if (!Array.isArray(values) || values.length > max) throw new TypeError("Invalid SQL input array.");
  const output: U[] = [];
  for (let i = 0, length = values.length; i < length; i++) {
    if (!Object.hasOwn(values, i)) throw new TypeError("Missing SQL input array element.");
    output.push(convert(values[i]!));
  }
  return output;
}

function statement(sql: string, params: readonly SqlScalar[] = []): Statement {
  return { sql, params: mapInput(params, MAX_PARAMS, encodeScalar) };
}

function result(query: Query): SqlResult {
  return { columns: Object.freeze([...query.columns]), rows: Object.freeze(query.rows.map(row => decodeRow(query.columns, row))),
    rowCount: safeInteger(query.row_count) };
}

function validate(op: DataOperation) {
  if (!isDataOperation(op)) throw new TypeError("Invalid data operation.");
}

function signalFor(signal: AbortSignal, options?: Options) {
  return options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
}

export async function requestData(port: DataPort, op: DataOperation, options?: Options, current?: () => TxHandle | undefined) {
  const signal = signalFor(port.signal, options);
  signal.throwIfAborted();
  validate(op);
  return port.request(op, signal, op.type === "execute" ? current?.() : undefined);
}

export function dataExecute(port: DataPort, current?: () => TxHandle | undefined): DataClient["execute"] {
  return async function execute<R = SqlRow>(sql: string, params?: readonly SqlScalar[], options?: Options) {
    const reply = await requestData(port, { type: "execute", statement: statement(sql, params) }, options, current);
    if (reply.type !== "executed") throw new Error("Invalid execute reply.");
    return result(reply.result) as SqlResult<R>;
  };
}

function tableContract({ name, owner, definition: { schema, indexes = [] } }: TableDescription): TableContract {
  return { name, owner, schema, indexes };
}

export function tableAccess(port: DataPort): TableOperations {
  return {
    async tables(query = "", options) {
      const reply = await requestData(port, { type: "tables", query }, options);
      if (reply.type !== "tables") throw new Error("Invalid tables reply.");
      return reply.tables;
    },
    async describeTable(name, options) {
      if (!isTableName(name)) throw new TypeError('Expected a table name such as "sales.Order".');
      const reply = await requestData(port, { type: "describe_table", name }, options);
      if (reply.type !== "table") throw new Error("Invalid table reply.");
      return tableContract(reply.table);
    },
  };
}

export function dataAccess(port: DataPort, limit = MAX_WATCHES): Omit<DataClient, "define"> {
  let watches = 0;
  return {
    execute: dataExecute(port),
    async executeBatch(statements, options) {
      const encoded = mapInput(statements, Infinity, ({ sql, params }) => statement(sql, params));
      const excess = batchExcess(encoded);
      if (excess) throw Object.assign(new Error(excess), { kind: "invalid" as const });
      const reply = await requestData(port, { type: "execute_batch", statements: encoded }, options);
      if (reply.type !== "batch" || reply.results.length !== encoded.length) throw new Error("Invalid batch reply.");
      return reply.results.map(result);
    },
    watch<R = SqlRow>(sql: string, params?: readonly SqlScalar[], options?: Options) {
      const op = { type: "watch", statement: statement(sql, params) } as const;
      validate(op);
      return dataWatch<R>(port, op, () => {
        if (watches >= limit) throw new Error("Too many active data watches.");
        watches++;
        return () => { watches--; };
      }, signalFor(port.signal, options));
    },
  };
}
