import { MAX_DEFINITION_BYTES } from "./data-wire.ts";
import { dataAccess, requestData, type DataClient, type DataPort } from "./data-access.ts";
import { checkRowId } from "../row-id.ts";
import { tableIndexes, tableSchema } from "./table-schema.ts";
import type { Definition } from "./data-wire.ts";

export { DataWatchError, dataExecute, type DataClient, type DataPort, type SqlResult, type SqlRow, type SqlScalar, type SqlValue, type SqlStatement, type SqlWatch } from "./data-access.ts";
import { sourceSchemas } from "./rows.ts";

/** The definition of a table on the wire. */
export function tableDefinition(name: string, schema: unknown, options?: object): Definition {
  const table = tableSchema(schema);
  const source = sourceSchemas.has(schema as object);
  if (!source) checkRowId(name, table);
  const known = ["signal", "indexes", "unique"];
  const unknown = Object.keys(options ?? {}).find(key => !known.includes(key));
  if (unknown !== undefined) {
    throw new TypeError(`Unknown define option "${unknown}". The options are ${known.join(", ")}.`);
  }
  const indexes = tableIndexes(options ?? {}, table);
  const definition = { name, schema: table, ...indexes.length ? { indexes } : {}, ...source ? { source: true } : {} };
  if (new TextEncoder().encode(JSON.stringify(definition)).byteLength > MAX_DEFINITION_BYTES) {
    throw new TypeError("Table: the definition is too large, the limit is 1 MiB.");
  }
  return definition;
}

export function dataClient(port: DataPort): DataClient {
  return {
    ...dataAccess(port),
    async define(name, schema, options) {
      const definition = tableDefinition(name, schema, options);
      const reply = await requestData(port, { type: "define", definition }, options);
      if (reply.type !== "defined") throw new Error("Invalid define reply.");
    },
  };
}
