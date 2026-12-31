import { MAX_DEFINITION_BYTES } from "./data-wire.ts";
import { dataAccess, requestData, type DataClient, type DataPort } from "./data-access.ts";
import { checkRowId } from "../row-id.ts";
import { tableIndexes, tableSchema } from "./table-schema.ts";

export { DataWatchError, dataExecute, type DataClient, type DataPort, type SqlResult, type SqlRow, type SqlScalar, type SqlValue, type SqlStatement, type SqlWatch } from "./data-access.ts";

export function dataClient(port: DataPort): DataClient {
  return {
    ...dataAccess(port),
    async define(name, schema, options) {
      const table = tableSchema(schema);
      checkRowId(name, table);
      const known = ["signal", "indexes", "unique"];
      const unknown = Object.keys(options ?? {}).find(key => !known.includes(key));
      if (unknown !== undefined) {
        throw new TypeError(`Unknown define option "${unknown}". The options are ${known.join(", ")}.`);
      }
      const indexes = tableIndexes(options ?? {}, table);
      const definition = { name, schema: table, ...indexes.length ? { indexes } : {} };
      if (new TextEncoder().encode(JSON.stringify(definition)).byteLength > MAX_DEFINITION_BYTES) {
        throw new TypeError("Table: the definition is too large, the limit is 1 MiB.");
      }
      const reply = await requestData(port, { type: "define", definition }, options);
      if (reply.type !== "defined") throw new Error("Invalid define reply.");
    },
  };
}
