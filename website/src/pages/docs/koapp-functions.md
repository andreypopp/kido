---
layout: ../../layouts/Docs.astro
title: Table functions
group: 'koapp: data'
order: 5
---

A table function gives SQL the rows that a function of a service returns for some arguments. Use it when the data is too large to copy, or when each question has arguments, such as a search. A [table with a `source`](../koapp-sources/) is better when the data is small enough to copy, when SQL must write it, or when a [live query](../koapp-sql/#live-queries) must follow each change.

Here, the commits of the git repository of the project are the function `"git.commits"`:

```ts
// .koapp/services/git.ts
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { int, obj, opt, service, str, tableFunction } from "ko:app/data";

const directory = fileURLToPath(new URL("../..", import.meta.url));

const commits = tableFunction({
  description: "The newest commits of the project, of all authors or of one.",
  input: obj({ limit: int({ minimum: 1, maximum: 10_000 }), author: opt(str()) }),
  output: obj({ hash: str(), author: str(), date: str(), subject: str() }),
  async run({ limit, author }, { signal }) {
    // A name and a subject have no NUL and no line end, so these two separate them safely.
    const args = ["log", `--max-count=${limit}`, "--format=%H%x00%an%x00%aI%x00%s"];
    // One argument without a shell: each text in `author` is safe.
    if (author !== undefined) args.push("--fixed-strings", `--author=${author}`);
    const { stdout } = await promisify(execFile)("git", args, { cwd: directory, signal, maxBuffer: 64 << 20 });
    return stdout.split("\n").filter(Boolean).map(line => {
      const [hash, author, date, subject] = line.split("\0");
      // The same form for each time zone, so that ORDER BY date sorts by time.
      return { hash, author, date: new Date(date).toISOString(), subject };
    });
  },
});

export default service("git", {
  title: "Git",
  functions: { commits },
  start(service) {
    // Nothing tells the service about a new commit, so live queries ask again each 10 seconds.
    const timer = setInterval(() => { service.changed("commits").catch(() => {}); }, 10_000);
    return () => clearInterval(timer);
  },
});
```

```sql
SELECT date, subject FROM "git.commits"(20, 'Ann') ORDER BY date DESC;
SELECT author, count(*) AS commits FROM "git.commits"($1) GROUP BY author;
```

The first query reads the 20 newest commits of each author whose name or address contains `Ann`.

## The function

`tableFunction({ description, input, output, run })` makes it, and `functions` of `service()` gives it its name:

- The arguments go by position, in the order of the fields of `input`. Each one is a text, a number, a boolean, or one value of a `oneOf` list. The `opt` ones are last. A query leaves them out or gives `NULL`.
- `run(args, { caller, signal })` returns the list of rows. koapp checks the arguments against `input` before it and the rows against `output` after it. A throw refuses the query with its message.
- `run` cannot use the database or call a tool. It has no time limit. The signal aborts when nobody needs the rows: give it to the work.
- The rows of one call can have 15.9 MiB.
- A function cannot have the name of a table of the service. A new or changed function needs no `koapp migrate`.
- A page cannot import the type of a service that imports `node:` modules: `koapp check` refuses it. The page uses SQL, and `call` for the tools.

## The query

A function is read-only, and a query uses it as a table:

- An argument is a value or a parameter, never a column or an expression.
- The query waits for `run`. Equal calls in one query run once, and different calls run one after the other.
- The rows have no fixed order. Use `ORDER BY`.
- `SELECT *` gives the columns in the order of their names, as for a table.
- `INSERT … SELECT` and `executeBatch` can read a function. `transact()`, and a tool in the transaction of its caller, refuse it: read the rows before.
- Nothing is stored. When the service does not run, the query fails.

## Live queries

A live query can read a function. It keeps the rows of each call:

- A change of a table of the query gives a new result from the kept rows. It does not call `run`.
- When the outside changed, call `service.changed("commits")`, or `ctx.changed("commits")` in a tool. Then each live query calls `run` again. A start of the service does this for all its functions.
- A service that cannot know when the outside changes calls `changed` from a timer in `start`, as the example does. Return a function that stops the timer.
- If a later `run` throws, the live query keeps its last rows, and the error is in the log of the service. If the first `run` throws, the live query fails.
- A live query waits for a service that is not ready. Thus `start` must not wait for the first rows of a live query over a function of its own service.
