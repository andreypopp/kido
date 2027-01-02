import { appendFileSync, existsSync, readFileSync } from "node:fs";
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
  output: obj({ title: str(), number: int() }),
  run: ({ state, limit = 3 }) => {
    const file = new URL("../../suffix", import.meta.url);
    const suffix = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (state === "live") appendFileSync(new URL("../../calls", import.meta.url), "run\n");
    if (suffix === "throw") throw new Error("no titles");
    return Array.from({ length: limit }, (_, at) => ({ number: at + 1, title: `${state} ${at + 1}${suffix}` }));
  },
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
    stale: tool({
      description: "Says that the issues are old.",
      input: obj({}),
      output: str(),
      async run(_, ctx) {
        await ctx.changed("issues");
        return "ok";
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
