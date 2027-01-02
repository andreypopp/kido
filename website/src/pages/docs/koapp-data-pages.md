---
layout: ../../layouts/Docs.astro
title: Data in pages
group: 'koapp: data'
order: 7
---

A page imports `ko:app/data` to call the tools of the services and to read and change their data. This works in a page of one file in `.koapp/apps`, and in an ordinary [koapp app](../koapp-getting-started/). The page needs no server module and no npm package for it.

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

## The look of a page

An app without an HTML file of its own gets the look of Kido: the colours and the font size of your Kido.app theme, in light and dark. Write plain HTML and no CSS:

```ts
document.body.innerHTML = `
  <main>
    <h1>Notes</h1>
    <form>
      <label>Title<input name="title" required></label>
      <button>Add</button>
    </form>
    <p role="alert"></p>
    <ul role="list" data-empty="No notes yet.">
      <li><span>Buy coffee beans</span><time>10:30</time></li>
    </ul>
  </main>`;
```

- Put the page in `<main>`, which has the side margin and a maximum width. Start with one `<h1>`, and use `<h2>` for a part.
- `<ul role="list">` is a list of rows. In a row, the first element takes the room, and the next elements stand at the end. A list whose items start with a `<label>` is a list of rows without the attribute.
- `data-empty` on an element is the text that shows while the element is empty: no child, and no space or line break either.
- `<small>` and `<time>` are secondary text, and `<s>` is something done.
- In a form, `<label>Name<input></label>` puts the text above the field. The submit button is the main button.
- `<p role="alert">` is the place for an error. It takes no room while it is empty.

Your own CSS always wins over the look, also with a plain element selector. Set the background of the page on `:root`, not on `body`. So that your colours follow the theme, use the variables of the look: `--bg`, `--fg`, `--secondary`, `--faint-text`, `--line-color`, `--accent`, `--action`, `--error`, `--code` for the font of code, and `--side` for the side margin. An app with its own HTML file (`page.html` beside `page.ts`) gets no look at all. The koapp guide has all rules in its section "The look of an app".

## Call tools

`client<typeof service>(name)` gives an object with one method for each tool. The type comes from a type import of the service file:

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
- `call(name, args)` calls a tool by its full name, a string. The result is a JSON value without a type.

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

To find the tables when the program runs, `tables(query?)` lists the tables of all services, each with its name, its owner and its fields. `describeTable("todo.Todo")` gives one table with its schema and its indexes.

A page can write with SQL, too. For a change that has rules, call a tool of the service that owns the table: the tool applies the rules, and each page and agent gets the same behaviour.

## Live queries

`watch` gives the result of a `SELECT` again each time it changes. [SQL and live queries](../koapp-sql/#live-queries) describes it. These points are special for a page:

- A page has no fixed number of live queries. Close a watch that the page no longer shows.
- When the user leaves or reloads the page, its watches end by themselves.
- When the dashboard stops, a live query ends with an error. Start it again, or load the page again, after the dashboard runs again.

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

In a page, an `execute` or a `call` that does not go through `tx` is a mistake that the page cannot always find. If a transaction ends with the kind `expired`, look for such an operation in its function.

## Many operations at a time

A page has no fixed number of live queries, operations or transactions. All of them use one connection to the dashboard, which the page opens at its first operation. You can start many operations together:

```ts
// .koapp/apps/together.ts
import { client, execute } from "ko:app/data";
import type todo from "../services/todo.ts";

const todos = client<typeof todo>("todo");
const [list, counts] = await Promise.all([
  todos.list(),
  execute<{ n: number }>(`SELECT count(*) AS n FROM "todo.Todo" WHERE done = false`),
]);
console.log(list.length, counts.rows[0]?.n);
```

Operations that cannot run at once, such as two writes, wait for their turn. They do not fail because of their number. [Implementation details](../koapp-implementation/#pages) has the limits.

## What a page cannot do

- Declare a table or a tool. Only a [service](../koapp-services/) does that.
- Import a value such as `tool`, `obj` or `id` from `ko:app/data`. The build of the page refuses it. A type import, and `newId`, are permitted.
- Use the data from a server module of the app. `ko:app/data` is for the page.

## Errors and lost replies

Each failed operation throws an `Error` with a `kind`. [Services and tools](../koapp-services/#errors) lists the kinds.

A tool that throws gives the page an error of the kind `failed` with the message of the tool. Show it to the user. The tool can have saved changes before it failed.

koapp never repeats an operation by itself. If a call throws `unknown_outcome`, the reply did not arrive, and the change can be saved. For both kinds, read the data before you repeat a write, or the user gets two rows.

Each operation takes `signal`, an `AbortSignal`, in its last argument. If you abort a read, it ends with the kind `cancelled`. If you abort a write or a tool call after it started, the page still waits for the real result.

If the connection to the dashboard breaks, the page opens a new one by itself, and a live query goes on. [Implementation details](../koapp-implementation/#a-lost-connection) says what happens to an operation that was on its way.
