---
layout: ../../layouts/Docs.astro
title: Services and tools
group: 'koapp: data'
order: 2
---

A service is one TypeScript file in `.koapp/services`. The [dashboard](../koapp-dashboard/) runs it in Node while it is open. A service has a name, tables and tools. A **tool** is a function that pages, other services and agents call by name.

This page describes the service file, the tools, transactions and errors. [Tables](../koapp-tables/) describes the tables.

## A service file

```ts
// .koapp/services/notes.ts
import { arr, id, obj, service, str, tool, type Static } from "ko:app/data";

const note = obj({ id: id("Note"), text: str({ minLength: 1 }) });
type Note = Static<typeof note>;

const tools = {
  add: tool({
    description: "Add a note.",
    input: obj({ text: str({ minLength: 1 }) }),
    output: note,
    async run(args, ctx) {
      const { rows } = await ctx.execute<Note>(
        `INSERT INTO "notes.Note" (text) VALUES ($1) RETURNING id, text`,
        [args.text],
      );
      if (!rows[0]) throw new Error("The insert did not return a note.");
      return rows[0];
    },
  }),
  list: tool({
    description: "List all notes, the oldest first.",
    input: obj({}),
    output: arr(note),
    async run(_args, ctx) {
      return (await ctx.execute<Note>(`SELECT id, text FROM "notes.Note" ORDER BY id`)).rows;
    },
  }),
};

export default service("notes", {
  title: "Notes",
  description: "Keep short notes.",
  tables: { Note: note },
  tools,
});
```

The file has one default export, the result of `service(name, options)`. One file is one service. All options are optional:

| Part | Meaning |
| --- | --- |
| `name` | The name of the service. It starts with a small letter and has only small letters, digits and `_`, 48 characters at most. It is the first part of each tool name (`notes.add`) and of each table name in SQL (`"notes.Note"`). |
| `title` | A short name for people. The dashboard shows it. |
| `description` | One or two sentences about the service. |
| `tables` | The tables that the service owns: for each name, a schema, or `{ schema, indexes, unique }`. See [Tables](../koapp-tables/). |
| `tools` | The tools, one for each key. Each one comes from `tool()`. A service can have 64 tools. |
| `start` | A function for work that the service does by itself. See [Work at the start](#work-at-the-start). |

When the dashboard loads the file, it makes the tables, then publishes the tools, then runs `start`. After that the service is ready, and calls arrive.

Pages and other services import the default export as a type, to call the tools with types:

```ts
import type notes from "../services/notes.ts";
```

The dashboard loads the file again each time you save it. A new load starts with new variables, so put each state that must stay into a table.

### When a service fails

If the file does not load, a table or a tool is wrong, or `start` throws, the service does not become ready. The **Services** view of the dashboard shows the error with the file and the part, for example:

```
Table "Note": Index indexes[0]: "txet" is not a field of the table.
```

For an error of your own code, the view shows the message and the stack with the positions in your source. The stack shows only there and in the log file.

### The log of a service

Each line that the code of a service writes with `console.log`, `console.warn`, `console.error` and the other `console` functions goes to the log of that service, with the time and the level. The **Services** view of the dashboard shows the log of the selected service, and the file `.koapp/logs/services.log` has the same text for all services. Errors of the service are in the same log.

Output of `process.stdout.write`, and of a child process that the service starts, is not in the log. It goes nowhere.

## A tool

`tool()` takes four parts:

- `description`: what the tool does, in a sentence. An [agent](../koapp-agents/) reads this text to decide if it calls the tool, so write it for a reader who does not see the code.
- `input`: the schema of the arguments. It is always an object, `obj({ ... })`. Use `obj({})` for a tool without arguments.
- `output`: the schema of the result. It can be any JSON value: an object, an array, a string, `nullable(...)`.
- `run(args, ctx)`: the `async` function that does the work. `args` has the type of `input`, and the result must have the type of `output`.

The dashboard checks the arguments against `input` before `run` starts. A call with wrong arguments fails with the kind `invalid`, and `run` does not start. It checks the result against `output` after `run` returns. Thus `run` can use `args` without more checks.

The arguments and the result are JSON, of 1 MiB at most each. A `Date`, a `Map` or a class does not pass. Send a date as text.

## Schemas

A schema is a value that describes other values. koapp uses it for the check when the program runs, and TypeScript reads the type from it with `Static<typeof schema>`.

```ts
// .koapp/services/lib/schemas.ts
import { arr, bool, int, lit, nullable, num, obj, opt, str, type Static } from "ko:app/data";

const order = obj({
  number: int({ minimum: 1 }),
  customer: str({ minLength: 1, maxLength: 200 }),
  total: num({ minimum: 0 }),
  paid: bool(),
  kind: lit("order"),
  note: opt(str()),                  // the key can be absent
  shippedAt: nullable(str({ format: "date-time" })),   // the value can be null
  lines: arr(obj({ item: str(), count: int({ minimum: 1 }) })),
});
export type Order = Static<typeof order>;
```

This file has no service, so it is in a subdirectory: each file directly in `.koapp/services` must be a service.

- `str()`: a string. Options: `minLength`, `maxLength`, `format`, `pattern`.
- `int()`: an integer. Options: `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`.
- `num()`: a number. The same options as `int()`.
- `bool()`: `true` or `false`.
- `lit(value)`: exactly this string, number, boolean or `null`.
- `oneOf([...])`: one value of a fixed list, such as `oneOf(["open", "done"])`.
- `obj({ ... })`: an object with these keys and no others.
- `arr(items)`: an array. Options: `minItems`, `maxItems`, `uniqueItems`.
- `map(values)`: an object with free keys, in which each value fits `values`.
- `opt(schema)`: marks a key of `obj()` as optional.
- `nullable(schema)`: the value or `null`.
- `union([a, b])`: a value that fits one of the schemas.
- `id("Table")`: the id of a row of that table.

`opt()` accepts a key that is not there. It does not accept `null`. At the border of a tool, koapp drops a `null` under an `opt()` key from the arguments and from the result. Thus a row of a table, in which an empty field is `null`, is a valid result for a schema with `opt()`.

Each function also takes `title` and `description`. A description of a field helps an agent to fill it in correctly.

The schema of a tool can use all of these. The schema of a table can use fewer: [Tables](../koapp-tables/#field-types) lists them.

## The context of a tool

The second argument of `run` is the context, `ctx`. It is the tool's connection to the data and to the other services.

| Member | Use |
| --- | --- |
| `ctx.execute(sql, params?)` | Run one SQL statement. See [SQL and live queries](../koapp-sql/). |
| `ctx.transact(work, options?)` | Run several operations as one transaction. See below. |
| `ctx.client<T>(service)` | An object with a typed method for each tool of another service. |
| `ctx.call(name, args)` | Call a tool by its full name, without types. |
| `ctx.search(query?)`, `ctx.describe(name)` | Find tools and read their schemas. |
| `ctx.tables(query?)`, `ctx.describeTable(name)` | Find tables of all services and read their schemas and indexes. |
| `ctx.caller` | Who called the tool: `{ id, name }`. |
| `ctx.signal` | An `AbortSignal` that aborts when the call is cancelled or the service stops. |

`ctx.caller.name` is the service name of the caller. For a page it starts with `page:`. `ctx.caller.id` is a stable id of that caller. Use it to record who made a row. It is not a login: each page and agent in the session has full access to the data.

A tool has no `watch` and no `executeBatch`. Live queries are for [pages](../koapp-data-pages/#live-queries) and for the function `start`.

## Call another service

Import the other service as a type, and ask the context for a client:

```ts
// .koapp/services/digest.ts
import { obj, service, str, tool } from "ko:app/data";
import type notes from "./notes.ts";

const tools = {
  latest: tool({
    description: "Give the text of the newest note.",
    input: obj({}),
    output: str(),
    async run(_args, ctx) {
      const all = await ctx.client<typeof notes>("notes").list();
      return all.at(-1)?.text ?? "";
    },
  }),
};

export default service("digest", { tools });
```

The import is a type import. Your service does not load the code of the other service; the dashboard sends the call to it. The name that you give to `client` must be the name of that service, and TypeScript checks it.

A tool with an empty `input` takes no argument: `.list()`. Each other tool takes one object: `.add({ text: "Milk" })`.

If the tools of two services call each other in this way, TypeScript cannot find the types of both. Write the result type on one `run` then: `async run(args, ctx): Promise<Note> { ... }`.

If the other service does not run, or has no such tool, the call fails with the kind `unavailable`. A service runs 32 calls of its tools at the same time. A call above that fails with the kind `failed` and a message that says so; try it again.

`ctx.call("notes.add", { text: "Milk" })` does the same without types. The name is a string. It returns a JSON value that you check yourself. Use it for a tool whose name you learn when the program runs, together with `ctx.search` and `ctx.describe`.

A service can also read and write the tables of another service with SQL. A tool call is the better choice when the other service has rules for its data, because its tool applies them.

## Work at the start

`start` is for work that the service does without a call: fill a table at the first start, or do a task again and again. The dashboard runs it after it made the tables and before the service is ready.

```ts
// .koapp/services/cleaner.ts
import { bool, id, obj, service, str } from "ko:app/data";

const job = obj({ id: id("Job"), name: str(), done: bool() });

export default service("cleaner", {
  tables: { Job: job },
  start(service, signal) {
    const timer = setInterval(() => {
      if (signal.aborted) return;
      // Catch each error: the work tries again at the next hour.
      service.execute(`DELETE FROM "cleaner.Job" WHERE done`).catch(() => {});
    }, 3_600_000);
    return () => clearInterval(timer);
  },
});
```

- The first argument has `execute`, `executeBatch`, `watch`, `transact`, `client`, `call`, `search`, `describe`, `tables` and `describeTable`, as a [page](../koapp-data-pages/) has them. It also has `identity`, the id and name of this service, and `listServices()`, which gives the services that are connected.
- No tool call arrives before `start` has ended. Thus `start` can fill a table, or set a variable, that the tools use. If `start` throws, the service does not become ready.
- `start` has 60 seconds. Do not `await` work that goes on for longer. Begin it, return, and stop it in the function that you return.
- `signal` aborts when the service stops, for example because you saved the file. Then the dashboard calls the function that `start` returned. The connection to the data is closed at that time, so this function cannot use the database. It can close a watch.
- That function has four seconds. If it throws, the service can still start again. If it does not end in that time, the service cannot start again until you start the dashboard again.
- A service that loses its connection to the dashboard starts again by itself, after 1 to 30 seconds. `start` then runs again.
- Do not wait in `start` for a tool of another service. That service can wait for this one in the same way, and then no one becomes ready. Call it from the work that goes on.
- Work that goes on must catch its errors. An error that nothing catches stops all services of the dashboard. The **Services** view then names the file.

## Transactions

One `ctx.execute` saves its change at once. When a tool makes several changes that belong together, use a **transaction**: all its changes are saved together at the end, or none is saved.

```ts
// .koapp/services/transfer.ts
import { id, int, obj, service, tool } from "ko:app/data";

const account = obj({ id: id("Account"), balance: int({ minimum: 0 }) });

const tools = {
  move: tool({
    description: "Move an amount from one account to another.",
    input: obj({ from: id("Account"), to: id("Account"), amount: int({ minimum: 1 }) }),
    output: obj({}),
    async run(args, ctx) {
      await ctx.transact(async tx => {
        await tx.execute(`UPDATE "transfer.Account" SET balance = balance - $1 WHERE id = $2`, [args.amount, args.from]);
        await tx.execute(`UPDATE "transfer.Account" SET balance = balance + $1 WHERE id = $2`, [args.amount, args.to]);
      });
      return {};
    },
  }),
};

export default service("transfer", { tables: { Account: account }, tools });
```

If the first account has too little money, its `minimum: 0` refuses the first `UPDATE`. `tx.execute` throws, the function that you gave to `transact` ends with that error, and nothing is saved.

The rules:

- `transact` commits when your function returns, and gives you its result. If your function throws, the transaction is rolled back (nothing is saved) and `transact` throws the same error.
- Inside the function, use only `tx`: `tx.execute`, `tx.call` and `tx.client`. `ctx.execute` and `ctx.call` throw there, with a text that names the correct form.
- `await` each operation before your function returns. Do not keep `tx`, or a client made from it, for later: they stop working when the function returns.
- Do not call `transact` inside the function. Use the same `tx` for all the work.
- Start one `transact` at a time in a tool, and wait for it before the tool returns. A tool can run a second `transact` after the first one. Each one commits separately, so an error in the second does not undo the first.
- A transaction cannot make a table or start a live query.

### Tools in a transaction

A call through `tx.client` or `tx.call` is a part of your transaction. The tool that you call sees your changes that are not committed yet, and its changes are saved or dropped together with yours.

For the tool that is called, the rule is: if the caller has a transaction, `ctx.execute`, `ctx.call` and `ctx.transact` of this tool all work in the caller's transaction. Its `ctx.transact` does not commit; the caller commits, at the end of the outermost function. The tutorial uses this: `todo.add` calls `calendar.schedule` through `tx`, and one commit saves both rows.

There is no part rollback. If a tool that you called through `tx` fails, the complete transaction is lost, also when you catch the error. Catch it only to clean up or to report.

If an SQL statement of that tool fails, your call throws the kind `failed` with only the text `A statement in the transaction failed.` The text of the SQL error is in the log of the service that owns the tool, once for each call, with the place in its source: `Tool "add": no such table: missing`.

### Waiting writers

Only one write transaction runs at a time in a project. From the start of your function to its end, each other write waits: a statement of another tool, a page or an agent, and each other `transact`. They do not fail; they continue when yours ends. Reads do not wait.

Thus keep a transaction short. Do slow work, such as a `fetch` or a call of a model, before `transact`, and only save the result inside it.

### `expired`

If your function runs no statement for ten seconds while another writer waits, the dashboard ends your transaction. Nothing is saved, and the next operation in it throws an error of the kind `expired`. The usual causes are slow work inside the function, and an operation that does not go through `tx`.

### Read-only transactions

To read several results that agree with each other, use a read-only transaction:

```ts
// .koapp/services/report.ts
import { int, obj, service, tool } from "ko:app/data";

const tools = {
  counts: tool({
    description: "Count the notes and the characters in them.",
    input: obj({}),
    output: obj({ notes: int(), characters: int() }),
    async run(_args, ctx) {
      return ctx.transact(async tx => {
        const notes = await tx.execute<{ n: number }>(`SELECT count(*) AS n FROM "notes.Note"`);
        const sizes = await tx.execute<{ n: number }>(`SELECT coalesce(sum(length(text)), 0) AS n FROM "notes.Note"`);
        return { notes: notes.rows[0]?.n ?? 0, characters: sizes.rows[0]?.n ?? 0 };
      }, { readOnly: true });
    },
  }),
};

export default service("report", { tools });
```

All statements in it see the data of one moment. It makes no writer wait and waits for none. A write in it fails with the kind `refused`. A tool that you call through its `tx` can read, but it cannot start a write transaction.

The second argument of `transact` can also have `signal`, an `AbortSignal` that stops the transaction.

### What a commit does not undo

The dashboard checks the result of a tool against `output` after `run` returns. If a tool commits in `ctx.transact` and then returns a wrong result, or throws, the caller gets an error of the kind `failed`, but the changes stay saved. Make the result inside the function of `transact` if the tool must undo its changes in that case.

## Errors

A failed operation throws an `Error` that has a `kind`. The types `ServiceError` and `ErrorKind` describe it. Read the kind to decide what to do:

```ts
// .koapp/apps/errors.ts
import { client, type ServiceError } from "ko:app/data";
import type notes from "../services/notes.ts";

try {
  await client<typeof notes>("notes").add({ text: "" });
} catch (error) {
  const { kind, message } = error as ServiceError;
  if (kind === "invalid") console.log("The text is empty.");
  else if (kind === "failed") console.log(`The tool failed: ${message}`);
  else throw error;
}
```

| Kind | Meaning | What to do |
| --- | --- | --- |
| `invalid` | The request is wrong: arguments that do not fit `input`, a wrong tool name, or an error in the SQL text. A tool did not run. | Correct the code or the input. |
| `failed` | The tool threw an error or returned a value that does not fit `output`. The message is the one of the tool. | Show the message. Do not repeat a write only because of this kind: the tool can have saved changes before it failed. |
| `conflict` | The data refuses the change: a rule of a field, a unique list, a wrong row id. | Tell the user, or change the value. |
| `refused` | The operation is not permitted: SQL that is not allowed, a write in a read-only transaction. | Correct the code. |
| `unavailable` | The dashboard, the service or the tool is not there. | Start the dashboard, or try later. |
| `busy` | Too much runs at the moment. | Try again after a short time. |
| `expired` | The dashboard ended an idle transaction. Nothing was saved. | Do the slow work before `transact`. |
| `cancelled` | Your `AbortSignal` stopped the operation before it changed anything. | Nothing. |
| `unknown_outcome` | The connection or the reply was lost. koapp cannot tell if the changes were saved. | Read the data to find out. koapp does not repeat the operation, and you must not just repeat a write. |
| `internal`, `credential` | A fault in koapp or in its files. | Start the dashboard again. |

The message of a SQL error is the text of the database, with the position in the statement, or with the field that refused the value.

### An error in your tool

When `run` throws, the caller gets an error with the same message and the kind `failed`. Thus a tool reports a problem to its caller with a plain `throw`:

```ts
if (!rows[0]) throw new Error("Todo item not found.");
```

- Only the message goes to the caller. The stack is in the **Services** view and in the log.
- Write the message for the caller: a page shows it to a user, and an agent reads it.
- A value that does not fit `output` is also `failed`.
- `failed` does not say that nothing was saved. Changes that the tool committed before the error stay. To save all or nothing, do the work in one `ctx.transact` and throw inside its function.

For a result that is usual and not a fault, such as "no note with this id", a value in the result is often simpler for the caller than an error:

```ts
// .koapp/services/lookup.ts
import { id, nullable, obj, service, str, tool } from "ko:app/data";

const note = obj({ id: id("Note"), text: str() });

const tools = {
  get: tool({
    description: "Give one note, or null if there is none with this id.",
    input: obj({ id: id("Note") }),
    output: nullable(note),
    async run(args, ctx) {
      const { rows } = await ctx.execute<{ id: string; text: string }>(
        `SELECT id, text FROM "notes.Note" WHERE id = $1`, [args.id]);
      return rows[0] ?? null;
    },
  }),
};

export default service("lookup", { tools });
```

Some mistakes in the use of the SDK throw an ordinary `Error` without a kind, before anything is sent: for example `ctx.execute` inside `transact`. Their text names the correct call.
