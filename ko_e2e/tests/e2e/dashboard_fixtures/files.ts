import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { service, str, table } from "ko:app/data";

const directory = new URL("../../files/", import.meta.url);
const file = (id: string) => new URL(id, directory);

const note = table("File", { id: str(), text: str() }, {
  source: {
    start: rows => rows.replace(readdirSync(directory).map(id => ({ id, text: readFileSync(file(id), "utf8") }))),
    write(changes) {
      for (const { before, after } of changes) {
        if (after?.text === "refused") throw new Error("the disk says no");
        if (after) writeFileSync(file(after.id), after.text);
        else rmSync(file(before!.id));
      }
    },
  },
});

export default service("files", { tables: [note] });
