import { dataAccess, requestData, type DataClient, type DataPort } from "./data-access.ts";
import { tableSchema } from "./table-schema.ts";

export { DataWatchError, dataExecute, type DataClient, type DataPort, type SqlResult, type SqlRow, type SqlScalar, type SqlStatement, type SqlWatch } from "./data-access.ts";

export function dataClient(port: DataPort): DataClient {
  return {
    ...dataAccess(port),
    async define(name, schema, options) {
      const reply = await requestData(port, { type: "define", definition: { name, schema: tableSchema(schema) } }, options);
      if (reply.type !== "defined") throw new Error("Invalid define reply.");
    },
  };
}
