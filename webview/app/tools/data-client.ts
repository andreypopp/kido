import { snapshotSchema } from "./data-snapshot.ts";
import { dataWatch } from "./data-watch.ts";
import { decodeRow, encodeScalar, safeInteger, type SqlRow, type SqlScalar } from "./data-values.ts";
import { isDataOperation, MAX_BATCH, MAX_PARAMS, MAX_WATCHES, type DataOperation, type DataResult,
  type Definition, type Query, type Statement } from "./data-wire.ts";
import type { TxHandle } from "./transaction-wire.ts";

export { DataWatchError } from "./data-watch.ts";
export type { SqlRow, SqlScalar } from "./data-values.ts";

export type DataPort = {
  readonly signal: AbortSignal;
  request(op: DataOperation, signal?: AbortSignal, tx?: TxHandle): Promise<DataResult>;
};
export type SqlStatement = { readonly sql: string; readonly params?: readonly SqlScalar[] };
export type SqlResult<R = SqlRow> = { readonly rows: readonly R[]; readonly rowCount: number };
export interface SqlWatch<R = SqlRow> extends AsyncIterable<readonly R[]> {
  close(): Promise<void>;
}
type Options = { signal?: AbortSignal };
export type DataClient = {
  define(name: string, schema: Definition["schema"], options?: Options): Promise<void>;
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
  return { rows: Object.freeze(query.rows.map(row => decodeRow(query.columns, row))),
    rowCount: safeInteger(query.row_count) };
}

function validate(op: DataOperation) {
  if (!isDataOperation(op)) throw new TypeError("Invalid data operation.");
}

function signalFor(signal: AbortSignal, options?: Options) {
  return options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
}

async function request(port: DataPort, op: DataOperation, options?: Options, current?: () => TxHandle | undefined) {
  const signal = signalFor(port.signal, options);
  signal.throwIfAborted();
  validate(op);
  return port.request(op, signal, op.type === "execute" ? current?.() : undefined);
}

export function dataExecute(port: DataPort, current?: () => TxHandle | undefined): DataClient["execute"] {
  return async function execute<R = SqlRow>(sql: string, params?: readonly SqlScalar[], options?: Options) {
    const reply = await request(port, { type: "execute", statement: statement(sql, params) }, options, current);
    if (reply.type !== "executed") throw new Error("Invalid execute reply.");
    return result(reply.result) as SqlResult<R>;
  };
}

export function dataClient(port: DataPort): DataClient {
  let watches = 0;
  return {
    async define(name, schema, options) {
      const reply = await request(port, { type: "define", definition: { name, schema: snapshotSchema(schema) } }, options);
      if (reply.type !== "defined") throw new Error("Invalid define reply.");
    },
    execute: dataExecute(port),
    async executeBatch(statements, options) {
      const encoded = mapInput(statements, MAX_BATCH, ({ sql, params }) => statement(sql, params));
      const reply = await request(port, { type: "execute_batch", statements: encoded }, options);
      if (reply.type !== "batch" || reply.results.length !== encoded.length) throw new Error("Invalid batch reply.");
      return reply.results.map(result);
    },
    watch<R = SqlRow>(sql: string, params?: readonly SqlScalar[], options?: Options) {
      const op = { type: "watch", statement: statement(sql, params) } as const;
      validate(op);
      return dataWatch<R>(port, op, () => {
        if (watches >= MAX_WATCHES) throw new Error("Too many active data watches.");
        watches++;
        return () => { watches--; };
      }, signalFor(port.signal, options));
    },
  };
}
