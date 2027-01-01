import { appendFileSync, existsSync } from "node:fs";
import { service, str, table } from "ko:app/data";

const log = (line: string) => appendFileSync(new URL("../../seen", import.meta.url), `${line}\n`);
const gate = async (name: string, signal: AbortSignal) => {
  while (!existsSync(new URL(`../../${name}`, import.meta.url))) {
    signal.throwIfAborted();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

const note = table("Note", { id: str(), text: str() }, {
  unique: [["text"]],
  source: {
    async start(rows, signal) {
      await rows.replace([{ id: "/a", text: "a" }, { id: "/b", text: "b" }]);
      // Two rows swap a value.
      await rows.put([{ id: "/a", text: "b" }, { id: "/b", text: "a" }]);
      await gate("large", signal);
      // More ids than one result of SQL holds, with the first and the last of all texts.
      const many = ["", "\u{1F600}", ...Array.from({ length: 12_000 }, (_, at) => `/old/${at}`)];
      await rows.replace(many.map((id, at) => ({ id, text: `old ${at}` })));
      // Larger than one message.
      await rows.replace(Array.from({ length: 400 }, (_, at) => ({ id: `/large/${at}`, text: `${at}:`.padEnd(50_000, "x") })));
      await gate("small", signal);
      await rows.replace([{ id: "/a", text: "b" }, { id: "/b", text: "a" }]);
    },
  },
});

export default service("notes", {
  tables: [note],
  start(self) {
    void (async () => {
      for await (const [row] of self.watch(`SELECT count(*) AS "n", group_concat(substr("text", 1, 1), '' ORDER BY "id") AS "first" FROM "notes.Note"`)) {
        const { n, first } = row as { n: number; first: string };
        log(`${n} ${n < 10 ? first : ""}`);
      }
    })().catch(() => {});
  },
});
