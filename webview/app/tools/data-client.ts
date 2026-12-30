import { dataAccess, requestData, type DataClient, type DataPort } from "./data-access.ts";
import { checkRowId } from "../row-id.ts";
import { tableSchema } from "./table-schema.ts";

export { DataWatchError, dataExecute, type DataClient, type DataPort, type SqlResult, type SqlRow, type SqlScalar, type SqlStatement, type SqlWatch } from "./data-access.ts";

export function dataClient(port: DataPort): DataClient {
  return {
    ...dataAccess(port),
    async define(name, schema, options) {
      const table = tableSchema(schema);
      checkRowId(name, table);
      const reply = await requestData(port, { type: "define", definition: { name, schema: table } }, options);
      if (reply.type !== "defined") throw new Error("Invalid define reply.");
    },
  };
}
