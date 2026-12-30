---
layout: ../../layouts/Docs.astro
title: Data in pages
group: 'koapp: data'
order: 5
---

<!-- PENDING: data-module -->

A page imports `ko:app/data` to call the tools of the services and to read and change their data. This works in a page of one file in `.koapp/apps`, and in an ordinary [koapp app](../koapp-getting-started/). The page needs no server module and no npm package for it.

<!-- PENDING: service-form -->

```ts
// .koapp/apps/today.ts
import { client } from "ko:app/data";
import type todo from "../services/todo.ts";

const todos = client<typeof todo>("todo");
const rows = await todos.list();
document.body.textContent = rows.map(row => row.title).join(", ");
```

## What a page needs

- A [dashboard](../koapp-dashboard/) that runs **in the same ko session** as the page. The page finds it through the session. You do not give it an address.
- A pane of Kido.app on your machine. A page that you open in a browser, also with `--ko-browser`, has no connection to the dashboard.

Without these, each operation fails with an error of the kind `unavailable`. The page itself still loads, so catch the error and show a text.

The page connects at its first operation. An app that you open from the dashboard and an app that you start with `koapp run` in a pane of the same session have the same access: all tools and all data of the project.

## Call tools

`client<typeof service>(name)` gives an object with one method for each tool. The type comes from a type import of the service file:

<!-- PENDING: service-form -->

```ts
// .koapp/apps/add.ts
import { client } from "ko:app/data";
import type todo from "../services/todo.ts";

const todos = client<typeof todo>("todo");
const added = await todos.add({ title: "Buy milk" });
await todos.complete({ id: added.id });
```

Import the service with `import type`. The page then has the types of the service and none of its code. `koapp check` checks your calls against the schemas of the tools, and the name in `client` against the name of the service.

When you do not know the tools before the program runs, find them:

```ts
// .koapp/apps/discover.ts
import { call, describe, search } from "ko:app/data";

for (const tool of await search("todo")) {
  console.log(tool.name, tool.description);
}
const contract = await describe("todo.add");
console.log(contract.input, contract.output);
const result = await call("todo.add", { title: "Buy milk" });
console.log(result);
```

- `search(query?)` lists the tools of all services that run, each with `name` and `description`. With a query, it lists the tools that match the text.
- `describe(name)` gives one tool with its `input` and `output` as JSON Schema.
- `call(name, args)` calls a tool by its full name. The result is a JSON value without a type.

## Read and write data

`execute`, `executeBatch` and `watch` are the same as in [SQL and live queries](../koapp-sql/):

```ts
// .koapp/apps/counts.ts
import { execute } from "ko:app/data";

const { rows } = await execute<{ done: boolean; n: number }>(
  `SELECT done, count(*) AS n FROM "todo.Todo" GROUP BY done ORDER BY done`,
);
console.log(rows);
```

A page can write with SQL, too. For a change that has rules, call a tool of the service that owns the table: the tool applies the rules, and each page and agent gets the same behaviour.

## Live queries

`watch` gives the result of a `SELECT` again each time it changes. [SQL and live queries](../koapp-sql/#live-queries) describes it. Three points are special for a page:

- A page can have **three** live queries at a time. A fourth one throws when you start to read it. Close one first, or put the data into one query.
- Read the values in a `for await` loop, and do no slow work in the loop. A watch that nobody reads for 90 seconds ends.
- When the user leaves or reloads the page, its watches end by themselves.

In a framework, start the watch when the component shows and close it when the component goes away. With React, for example:

```ts
// .koapp/apps/use-rows.ts
import { watch } from "ko:app/data";

// Call it in an effect: useEffect(() => liveRows(sql, setRows), [sql]).
export function liveRows<R>(sql: string, set: (rows: readonly R[]) => void): () => void {
  const rows = watch<R>(sql);
  void (async () => {
    for await (const value of rows) set(value);
  })().catch(error => console.error(error));
  return () => void rows.close();
}
```

## Transactions

`transact` commits several operations together, or none of them:

```ts
// .koapp/apps/archive.ts
import { transact } from "ko:app/data";
import type todo from "../services/todo.ts";

await transact(async tx => {
  const { rows } = await tx.execute<{ id: string }>(`SELECT id FROM "todo.Todo" WHERE done = false`);
  const todos = tx.client<typeof todo>("todo");
  for (const row of rows) await todos.complete({ id: row.id });
});
```

The rules are those of a [transaction in a tool](../koapp-services/#transactions):

- Inside the function, use `tx.execute`, `tx.call` and `tx.client`. Throw to save nothing.
- A write transaction makes each other writer of the project wait, from its start to its end. Do a `fetch` or other slow work before it.
- Pass `{ readOnly: true }` as the second argument to read several results of one moment. It makes nobody wait and cannot write.

A page has one more risk than a tool. In a tool, `ctx.execute` inside `transact` throws at once, with a text that names the mistake. A page cannot find this mistake: an `execute` that you call in place of `tx.execute` inside the function is a different writer. It waits for your transaction, your transaction waits for it, and after ten seconds the transaction ends with the kind `expired`. If you see `expired` in a page, look for an operation in the function that does not go through `tx`.

## Limits of a page

| What | Limit | When you reach it |
| --- | --- | --- |
| Live queries | 3 at a time | The next `watch` throws. |
| Operations at the same time | 4 | The next one throws with the kind `busy`. |
| Size of one request | 1 MiB | It throws with the kind `invalid`. |

"Operations" are calls of `execute`, `executeBatch`, `call`, a client method, `search`, `describe` and the start of a `transact` that did not return yet. A live query that waits for its next value is also one operation. The operations inside a transaction, through `tx`, do not count.

Thus a page with three live queries can run only one more operation at a time. Do not start many calls at once with `Promise.all`: `await` them in turn, or put the statements into one `executeBatch`. If the page needs much data at the same time, use fewer live queries.

## What a page cannot do

- Declare a table or a tool. Only a [service](../koapp-services/) does that.
- Import a value such as `tool`, `obj` or `id` from `ko:app/data`. The build of the page refuses it. A type import, and `newId`, are permitted.
- Use the data from a server module of the app. `ko:app/data` is for the page.

## Errors and lost replies

Each failed operation throws an `Error` with a `kind`. [Services and tools](../koapp-services/#errors) lists the kinds.

koapp never repeats an operation by itself. If a call throws `unknown_outcome`, the write or the tool call did start, and its reply did not arrive. The change can be saved. Read the data before you repeat the call, or the user gets two rows.

Each operation takes `signal`, an `AbortSignal`, in its last argument. If you abort a read, it ends with the kind `cancelled`. If you abort a write or a tool call after it started, the page still waits for the real result.
