import { appendFileSync } from "node:fs";
import { arr, int, obj, opt, service, str, table, tableFunction, tool } from "ko:app/data";

const saved = table("Saved", { id: str(), title: str() }, {
  source: {
    start: rows => rows.replace([]),
    write(changes) {
      for (const { after } of changes) appendFileSync(new URL("../../saved", import.meta.url), `${after!.title}\n`);
    },
  },
});

const issues = tableFunction({
  description: "The issues of a state.",
  input: obj({ state: str(), limit: opt(int()) }),
  output: obj({ number: int(), title: str() }),
  run: ({ state, limit = 3 }) => Array.from({ length: limit }, (_, at) => ({ number: at + 1, title: `${state} ${at + 1}` })),
});

export default service("github", {
  tables: [saved],
  functions: { issues },
  tools: {
    many: tool({
      description: "Reads the function 32 times at once.",
      input: obj({}),
      output: arr(int()),
      async run(_, ctx) {
        const results = await Promise.all(Array.from({ length: 32 }, (_, at) =>
          ctx.execute<{ n: number }>(`SELECT count(*) AS n FROM "github.issues"('open', $1)`, [at])));
        return results.map(({ rows }) => rows[0]!.n);
      },
    }),
    held: tool({
      description: "Reads the function in a transaction.",
      input: obj({}),
      output: str(),
      async run(_, ctx) {
        try { await ctx.transact(tx => tx.execute(`SELECT * FROM "github.issues"('open')`)); }
        catch (error) { return (error as Error).message; }
        return "ran";
      },
    }),
  },
});
