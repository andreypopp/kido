import { compile } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { dataExecute, type DataPort } from "./data-access.ts";
import { decodeRow, encodeValue, type SqlValue } from "./data-values.ts";
import { DATA_BYTES, type Cell, type DataOperation, type Definition, type TableChange } from "./data-wire.ts";
import { dropNulls } from "./definitions.ts";
import { refuseInside, type Guard } from "./guard.ts";
import { interruptible } from "./interruptible.ts";
import type { TxHandle } from "./transaction-wire.ts";

/** What a source writes into its table. */
export type Rows<T> = {
  /** The complete set. */
  replace(rows: readonly T[]): Promise<void>;
  /** Inserts or updates by id. */
  put(rows: T | readonly T[]): Promise<void>;
  delete(ids: string | readonly string[]): Promise<void>;
};
export type Change<T> = { before?: T; after?: T };
export type Source<T> = {
  start(rows: Rows<T>, signal: AbortSignal): void | Promise<void>;
  /** SQL changed these rows. A throw refuses the whole change. */
  write?(changes: Change<T>[], signal: AbortSignal): void | Promise<void>;
};

export type SourceTable = {
  name: string;
  schema: Definition["schema"];
  unique: boolean;
  write?: Source<unknown>["write"];
  /** Runs a call of `write`, so that a stop waits for it. */
  track(work: () => Promise<void>): Promise<void>;
};
type Opened = {
  rows: Rows<unknown>;
  /** start() returned: the table is filled when the calls of `rows` so far end. */
  started(): Promise<void>;
};
type Factory = (table: SourceTable, signal: AbortSignal) => Opened;
/** The schemas of the tables with a source. */
export const sourceSchemas = new WeakSet<object>();
/** The sources of each connected service. */
export const tableRows = new WeakMap<object, Factory>();

type Held = (signal: AbortSignal, work: (tx: TxHandle) => Promise<void>) => Promise<void>;
type Part = { put: Cell[][]; delete: string[] };
type Row = { id: string; cells: Cell[] };

const encoder = new TextEncoder();
const size = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength + 1;
// A page of ids stays below the limits of a result.
const ID_BYTES = 128 * 1024;
const PAGE_ROWS = 10_000;
const PAGE_BYTES = 7_000_000;

/** The broker has the fields by name, and refuses function rows in another order. */
export const columnsOf = (schema: Definition["schema"]) => Object.keys(schema.properties).sort();

/** Makes the cells of one row of `schema`. `label` names the table, `row` the row. */
export function rowEncoder(schema: Definition["schema"]) {
  const columns = columnsOf(schema);
  const compiled = compile(schema, { formats });
  return (value: unknown, label: string, row: string): Cell[] => {
    const parsed = compiled.validate(value);
    if (!parsed.ok) {
      const first = parsed.errors[0];
      const field = first?.path.split("/")[1];
      throw new TypeError(`${label}: ${row}${field ? `, field "${field}"` : ""}: ${first?.message ?? "schema mismatch"}`);
    }
    const record = value as Record<string, unknown>;
    return columns.map((column, i) => {
      const field = Object.hasOwn(record, column) ? record[column] : undefined;
      try {
        if (typeof field === "string" && !field.isWellFormed()) throw new Error("a text has a lone surrogate");
        return encodeValue((field ?? null) as SqlValue, i + 1);
      } catch (error) {
        throw new TypeError(`${label}: ${row}, field "${column}": ${(error as Error).message}`);
      }
    });
  };
}

/** A row of a change in the form which `put` takes. */
function decoder(schema: Definition["schema"], columns: string[]) {
  const json = columns.map(column => {
    const field = schema.properties[column] as { type?: string; anyOf?: { type?: string }[] };
    const type = (field.anyOf?.find(entry => entry.type !== "null") ?? field).type;
    return type === "array" || type === "object";
  });
  return (cells: Cell[]) => dropNulls(schema, decodeRow(columns,
    cells.map((cell, i): Cell => json[i] && cell.type === "text" ? { type: "json", value: cell.value } : cell)));
}

export function sourceRows(port: DataPort, held: Held, guard: Guard, service: string): {
  open: Factory;
  write(change: TableChange, signal: AbortSignal): Promise<void>;
} {
  const tables = new Map<string, SourceTable & { filled: boolean }>();

  async function write({ table, columns, rows }: TableChange, signal: AbortSignal) {
    const label = `"${service}.${table}"`;
    const entry = tables.get(table);
    const handler = entry?.write;
    if (!handler) throw new Error(`${label} gets its rows from its service, so SQL cannot write it`);
    if (!entry.filled) throw new Error(`${label} still reads its rows. Try again.`);
    const decode = decoder(entry.schema, columns);
    const changes = rows.map(({ before, after }) => ({
      ...(before && { before: decode(before) }), ...(after && { after: decode(after) }),
    }));
    await entry.track(() => guard.enter(async close => {
      try { await handler(changes, signal); }
      finally { close(); }
    }, "A source cannot use the database in write()."));
  }

  const open: Factory = (source, signal) => {
    const { name, schema, unique } = source;
    const entry = { ...source, filled: false };
    tables.set(name, entry);
    const label = `Table "${name}"`;
    const columns = columnsOf(schema);
    const toCells = rowEncoder(schema);
    const target = `"${`${service}.${name}`.replaceAll('"', '""')}"`;

    function encode(rows: readonly unknown[]): Row[] {
      if (!Array.isArray(rows)) throw new TypeError(`${label}: Expected a list of rows.`);
      return Array.from(rows, (given, at) => {
        const value = dropNulls(schema, given) as Record<string, unknown>;
        const id = (value as { id?: unknown } | null)?.id;
        const row = typeof id === "string" ? `row ${JSON.stringify(id)}` : `row at position ${at}`;
        if (typeof id === "string" && encoder.encode(id).byteLength > ID_BYTES) {
          throw new TypeError(`${label}: row ${JSON.stringify(id.slice(0, 100))}: the id is larger than 128 KiB.`);
        }
        const cells = toCells(value, label, row);
        return { id: id as string, cells };
      });
    }

    const operation = (part: Part): DataOperation => ({ type: "rows", rows: { table: name, columns, ...part } });

    /** Each part fits one message. The deletes come first. */
    function parts(ids: readonly string[], rows: readonly Row[]): Part[] {
      const base = size(operation({ put: [], delete: [] }));
      const out: Part[] = [];
      let used = Infinity;
      function add(bytes: number, what: string): Part {
        if (base + bytes > DATA_BYTES) {
          throw new TypeError(`${label}: ${what} is too large: ${(bytes / 1024 / 1024).toFixed(1)} MiB; the limit is 15.9 MiB.`);
        }
        if (used + bytes > DATA_BYTES) {
          out.push({ put: [], delete: [] });
          used = base;
        }
        used += bytes;
        return out.at(-1)!;
      }
      for (const id of ids) add(size(id), `the id ${JSON.stringify(id.slice(0, 100))}`).delete.push(id);
      for (const { id, cells } of rows) add(size(cells), `row ${JSON.stringify(id.slice(0, 100))}`).put.push(cells);
      return out;
    }

    async function send(part: Part, tx?: TxHandle) {
      const reply = await port.request(operation(part), signal, tx);
      if (reply.type !== "rows") throw new Error("Invalid rows reply.");
    }

    async function existing(tx: TxHandle): Promise<string[]> {
      const execute = dataExecute({ signal, request: port.request }, () => tx);
      const ids: string[] = [];
      for (let after = false; ; after = true) {
        const { rows } = await execute<{ id: string }>(`SELECT "id" FROM (SELECT "id", sum(64 + 6 * octet_length("id")) `
          + `OVER (ORDER BY "id") - 64 - 6 * octet_length("id") AS "before" FROM ${target} WHERE "id" >${after ? "" : "="} $1 `
          + `ORDER BY "id" LIMIT ${PAGE_ROWS}) WHERE "before" < ${PAGE_BYTES} ORDER BY "id"`, [after ? ids.at(-1)! : ""]);
        if (!rows.length) return ids;
        for (const { id } of rows) ids.push(id);
      }
    }

    /** With a unique index, the order of the rows alone can refuse a valid new set: then delete them first. */
    async function ordered(work: (clear: boolean) => Promise<void>) {
      try { await work(false); }
      catch (error) {
        if (!unique || (error as { kind?: unknown }).kind !== "conflict") throw error;
        await work(true);
      }
    }

    function write(ids: readonly string[], rows: readonly Row[]) {
      return ordered(async clear => {
        const cut = parts(clear ? [...ids, ...rows.map(row => row.id)] : ids, rows);
        if (cut.length === 1) await send(cut[0]!);
        else if (cut.length) await held(signal, async tx => { for (const part of cut) await send(part, tx); });
      });
    }

    // The calls run in the order in which the source made them.
    let last: Promise<unknown> = Promise.resolve();
    /** `prepare` runs at the call, so a later change of its arguments changes nothing. */
    function queued(prepare: () => () => Promise<void>): Promise<void> {
      const result: Promise<void> = (async () => {
        refuseInside(guard, "A source cannot write its rows inside transact().");
        const work = prepare();
        const next = last.then(() => { signal.throwIfAborted(); return work(); });
        last = next.catch(() => {});
        // A call which the source does not await must not stop the process when the source stops.
        const stopped = () => { result.catch(() => {}); };
        signal.addEventListener("abort", stopped, { once: true });
        try { await interruptible(signal, () => next); }
        finally { signal.removeEventListener("abort", stopped); }
      })();
      if (signal.aborted) result.catch(() => {});
      return result;
    }

    const api: Rows<unknown> = {
      put(given) {
        return queued(() => {
          const rows = encode(Array.isArray(given) ? given : [given]);
          return () => write([], rows);
        });
      },
      delete(given) {
        return queued(() => {
          const ids: unknown[] = typeof given === "string" ? [given] : Array.isArray(given) ? [...given] : [undefined];
          if (!ids.every((id): id is string => typeof id === "string" && id.isWellFormed())) {
            throw new TypeError(`${label}: Expected an id or a list of ids.`);
          }
          return () => write(ids, []);
        });
      },
      replace(given) {
        return queued(() => {
          const rows = encode(given);
          const wanted = new Set<string>();
          for (const { id } of rows) {
            if (wanted.has(id)) throw new TypeError(`${label}: two rows have the id ${JSON.stringify(id)}.`);
            wanted.add(id);
          }
          return async () => {
            await ordered(clear => held(signal, async tx => {
              const ids = await existing(tx);
              for (const part of parts(clear ? ids : ids.filter(id => !wanted.has(id)), rows)) await send(part, tx);
            }));
            entry.filled = true;
          };
        });
      },
    };
    return {
      rows: api,
      async started() {
        await last;
        entry.filled = true;
      },
    };
  };
  return { open, write };
}
