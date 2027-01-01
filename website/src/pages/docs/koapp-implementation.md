---
layout: ../../layouts/Docs.astro
title: Implementation details
group: 'koapp: data'
order: 10
---

This page has the details behind the other pages of this group: how the parts work, the limits, and the cases at the edges. You do not need it to write an app. Read [Getting started](../koapp-dashboard/) and the [tutorial](../koapp-data-tutorial/) first, and come here when a page sends you or when something behaves in a way that you did not expect.

## Approval of a directory

The first `koapp dashboard` in a directory asks if you trust the directory, before it reads any file of the project:

```
Trust this directory? "/Users/you/planner"
Its services run as programs with your user rights, also after they change.
Yes is remembered for this directory.
[y] Yes, [n] No (default):
```

- `y` or `yes` starts the dashboard. Each other answer, also only Return, starts nothing.
- koapp saves a yes outside the project, below `~/.local/state/koapp/trust`. It stays valid when the files of the project change.
- The dashboard asks again if the directory moves, or if another directory replaces it at the same path.
- The yes covers all that the services load, also files outside the project that they link to.

To take the trust back, stop the dashboard and run this in the project:

```sh
grep -lF "\"root\":\"$(pwd -P)\"" ~/.local/state/koapp/trust/* | xargs rm -v
```

The command prints the file that it deletes. If `XDG_STATE_HOME` is set, use it in place of `~/.local/state`.

## The `.koapp` directory

All files of the dashboard are in `.koapp` in the project directory:

```
planner/
  .koapp/
    apps/
      todos.ts          a page in one file
      trips/
        page.ts         a page in a directory
        app.json        the name and the description
    services/
      todo.ts           one service
      calendar.ts       one more service
    db                  the data
    logs/
      services.log      the output of the services
    .gitignore          keeps the data and the logs out of git
```

If the project has no `.koapp` directory, the dashboard makes it. It also makes `.koapp/.gitignore`, if there is none, with entries for the data and the logs. Commit `.koapp/apps` and `.koapp/services`: they are your source code.

### `.koapp/apps`

Each entry is one app. There are two forms:

- A file `NAME.ts` is an app of one page. It has no other file. It can use [data and tools](../koapp-data-pages/), but it has no server functions. It states its title and its description in the file: `export const app = { title: "Todos", description: "Things to do, with due dates" };`. Both keys are optional. The values must be literal strings, because the dashboard reads them without a run of the file.
- A directory with a `page.ts` is a full koapp app, as in [Getting started](../koapp-getting-started/). An optional `app.json` gives the app its title and its description: `{ "name": "Trips", "description": "Plan a trip." }`.

Give each app a title and a short description, because the dashboard shows them. Without a title, the app has the name of its file or directory. `koapp check` reports a wrong key or value in both forms.

The dashboard looks at this directory again and again while it runs. A new, changed or removed app shows in the list after a moment, without a restart. A link in place of a file or a directory is not accepted.

### `.koapp/services`

Each `.ts` file directly in this directory is one service. Put shared code in a subdirectory: the dashboard does not start the files there as services, but a service can import them. A file whose name starts with a period and a `.d.ts` file are not services.

The dashboard starts each service at its own start. When you save a service file, or a file that it imports, the dashboard stops that service and starts the new code. You do not have to start the dashboard again. If one service fails to load, the others still start.

[Services and tools](../koapp-services/) tells you what such a file contains.

### `.koapp/db`

The dashboard keeps all tables of all services in this one file. It is a SQLite database. Beside it you can see `db-wal` and `db-shm`, which belong to it. Do not delete only one of the three files and do not open them with another program while the dashboard runs.

The data is not source code. The `.gitignore` that the dashboard makes keeps these files out of git.

Only the user who made the files can read them.

## The page of the dashboard

The dashboard shows its apps inside itself. Its first view, home, has one tile for each app of `.koapp/apps`, with the title and the description of the app, then one line for the services. In a project without apps it tells you how to add the first one.

- **Open an app.** Click a tile, or press Return on it. The app shows in the dashboard, in place of home. The name of the project above the app goes back to home.
- **Apps stay loaded.** An app that you opened runs until the dashboard stops, also while you look at home or at another app. You thus see it again at once, in the state in which you left it.
- **The sidebar of Kido.app.** Each app is also a row under the row of the dashboard. The rows are folded at the start, and the fold mark of the dashboard's row shows them. A click on the row of an app shows that app, and the row of the dashboard itself goes to home. A dashboard that you use in a browser or in the terminal client has no such rows; home works there too.
- **Undock.** Move the pointer to the line above the app: `undock ↗` shows after the name. On home, `↗` shows at the top right of a tile under the pointer. It opens the app in a floating window of its own, and the app starts again there.
- **A tab.** Command-click or Command-Return on a tile opens the app in a new tab.
- **One run for each app.** An app does not run two times. If it has a window or a tab of its own, home marks it as `Undocked`, and a click on its tile moves the focus there.
- **Apps reload.** An app that you open from the dashboard loads again when its files change, also an app of one `.ts` file. An edit of the page reloads the page, and an edit of server code starts that part again. An app that you start by hand with `koapp run` does this only with `--ko-watch`.
- **The filter.** From nine apps, home has a filter. With fewer apps, `/` or a typed letter shows it. Escape clears it. It searches the titles, the descriptions and the file names.
- **The keyboard.** The arrow keys move through the tiles and the rows. Return opens an app or the details of a service.
- **Titles.** The pane and the tab of the dashboard have the title `PROJECT: dashboard`, where PROJECT is the name of the project directory. An app in a window or a tab of its own shows its `document.title`. Without one it shows its title from `export const app` or `app.json`, or else the name of its directory or file.

The line under the apps tells how many services run, such as `3 services run`. Click it to see them. A service that failed always has a row of its own, with its error. Click a service for its details:

- A service that runs shows its tools and its tables.
- A service that takes long to start shows its present step, such as `Define table "Todo" and its indexes`.
- A service that failed shows the file with the position, and the message of the error.
- Each of them shows its output: the errors of the service, with the stack for an error of your code, and each line that its code writes with `console`, with the time. The same text is in the file `.koapp/logs/services.log`. When that file reaches 5 MiB, the dashboard renames it to `services.log.1` and starts a new one.

## Services

When the dashboard loads a service file, it makes the tables, then publishes the tools, then runs `start`. After that the service is ready, and calls arrive.

### When a service fails

If the file does not load, a table or a tool is wrong, or `start` throws, the service does not become ready. The dashboard shows the error with the file and the part, for example:

```
Table "Note": Index indexes[0]: "txet" is not a field of the table.
```

For an error of your own code, the view shows the message and the stack with the positions in your source. The stack shows only there and in the log file.

### The log of a service

Each line that the code of a service writes with `console.log`, `console.warn`, `console.error` and the other `console` functions goes to the log of that service, with the time and the level. The dashboard shows the log of the selected service, and the file `.koapp/logs/services.log` has the same text for all services. Errors of the service are in the same log.

Output of `process.stdout.write`, and of a child process that the service starts, is not in the log. It goes nowhere.

### Rules for `start`

- The first argument has `execute`, `executeBatch`, `watch`, `transact`, `client`, `call`, `search`, `describe`, `tables` and `describeTable`, as a [page](../koapp-data-pages/) has them. It also has `identity`, the id and name of this service, and `listServices()`, which gives the services that are connected.
- No tool call arrives before `start` has ended. Thus `start` can fill a table, or set a variable, that the tools use. If `start` throws, the service does not become ready.
- `start` has 60 seconds. Do not `await` work that goes on for longer. Begin it, return, and stop it in the function that you return.
- `signal` aborts when the service stops, for example because you saved the file. Then the dashboard calls the function that `start` returned. The connection to the data is closed at that time, so this function cannot use the database. It can close a watch.
- That function has four seconds. If it throws, the service can still start again. If it does not end in that time, the service cannot start again until you start the dashboard again.
- A service that loses its connection to the dashboard starts again by itself, after 1 to 30 seconds. `start` then runs again.
- Do not wait in `start` for a tool of another service. That service can wait for this one in the same way, and then no one becomes ready. Call it from the work that goes on.
- Work that goes on must catch its errors. An error that nothing catches stops all services of the dashboard. The dashboard then names the file.

### Limits of services and tools

- The name of a service or a tool starts with a small letter and has only small letters, digits and `_`, 48 characters at most.
- A service can have 64 tools.
- The arguments and the result of a tool are JSON, of 1 MiB at most each.
- A service runs 32 calls of its tools at the same time. A call above that fails with the kind `failed` and a message that says so; try it again.
- At the border of a tool, koapp drops a `null` under an `opt()` key from the arguments and from the result. Thus a row of a table, in which an empty field is `null`, is a valid result for a schema with `opt()`.
- If the tools of two services call each other in this way, TypeScript cannot find the types of both. Write the result type on one `run` then: `async run(args, ctx): Promise<Note> { ... }`.

A service runs 32 calls of its tools at the same time. A call above that fails with the kind `failed` and a message that says so; try it again.

### Errors of a tool

- Only the message goes to the caller. The stack is in the output of the service and in the log file.
- Write the message for the caller: a page shows it to a user, and an agent reads it.
- A value that does not fit `output` is also `failed`.
- `failed` does not say that nothing was saved. Changes that the tool committed before the error stay. To save all or nothing, do the work in one `ctx.transact` and throw inside its function.

The message of a SQL error is the text of the database, with the position in the statement, or with the field that refused the value.

Some mistakes in the use of the SDK throw an ordinary `Error` without a kind, before anything is sent: for example `ctx.execute` inside `transact`. Their text names the correct call.

## Transactions

A call of `transact` in a tool has these rules beside the ones in [Services and tools](../koapp-services/#transactions):

- `ctx.execute` and `ctx.call` throw inside the function of `transact`, with a text that names the correct form.
- Do not keep `tx`, or a client made from it, for later: they stop working when the function returns.
- Do not call `transact` inside the function. Use the same `tx` for all the work.
- Start one `transact` at a time in a tool, and wait for it before the tool returns. A tool can run a second `transact` after the first one. Each one commits separately, so an error in the second does not undo the first.
- A transaction cannot make a table or start a live query.
- A tool that you call through the `tx` of a read-only transaction can read, but it cannot start a write transaction.
- The second argument of `transact` can have `signal`, an `AbortSignal` that stops the transaction.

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

### What a commit does not undo

The dashboard checks the result of a tool against `output` after `run` returns. If a tool commits in `ctx.transact` and then returns a wrong result, or throws, the caller gets an error of the kind `failed`, but the changes stay saved. Make the result inside the function of `transact` if the tool must undo its changes in that case.

### Transactions in a page

A page has one more risk than a tool. In a tool, `ctx.execute` inside `transact` always throws at once, with a text that names the mistake. In a page, an `execute` or `call` that does not go through `tx` throws at once only before the first `await` of your function. After an `await`, the page cannot find the mistake:

- A read, such as a `SELECT` with `execute`, runs outside the transaction. It does not see the changes that the transaction made.
- A write waits for the transaction, and the transaction waits for it. After ten seconds the transaction ends with the kind `expired` and saves nothing. The write that waited can then succeed alone.

If you see `expired` in a page, look for an operation in the function that does not go through `tx`. The message of the error says so when this was the cause.

## Tables

- A table name and a field name start with a letter or `_` and have only letters, digits and `_`, 63 characters at most. A table has 128 fields at most.
- SQL does not tell a capital letter from a small one in a name, so `"billing.invoice"` is the same table as `"billing.Invoice"`, and a service cannot have two tables whose names differ only in this. Error messages use the declared spelling.
- The options of `table()` are only `title`, `description`, `indexes` and `unique`. Another key is an error, and so is a field `id` among the fields.
- `tables` of a service takes only values that `table()` made. A copy such as `{ ...invoice }` is only a schema, and `service()` refuses it.

### Limits of the field types

- An integer must be between -9007199254740991 and 9007199254740991, the integers that a JavaScript number holds exactly. This applies also to an `int()` inside a list or an object: `todo.Todo.counts[0]: is outside the safe integer range`. A `num()` value there is rounded to the nearest number that JavaScript holds.
- A number must be finite: no `NaN` and no `Infinity`.
- `pattern` takes only `"\\S"`, which means "has a character that is not a space". Other regular expressions are not available in a table. They work in the `input` and `output` of a tool.

### Optional fields

SQL has only one empty value, `NULL`, and a row that you read has `null` for it, also for a field with `opt()`. A tool can still use the schema of the table as its `output`: koapp drops a `null` under an `opt()` key from the result of a tool. A page that reads the row with `execute` gets `null`.

Thus `nullable()` says better what a table field holds. Use it for a table field that can be empty, as the tutorial does for `dueTo`.

### Row ids

An id shows when its row was made. If that must stay private, add a field `str({ format: "uuid" })` and fill it with `gen_random_uuid()` in SQL, and show that one.

### Rules for indexes

These are errors, which the dashboard shows:

- a name that is not a field of the table,
- a field two times in one entry, or the same entry two times,
- a `where` that is not a condition on the fields of this table.

A `where` condition is SQL. It can compare fields with fixed values and use the plain functions of SQLite. It cannot use parameters, subqueries, other tables, the date functions, `to_timestamp` or `to_uuid`.

### How the dashboard changes the indexes

The two lists are the complete state that you want. To change the indexes, edit the lists and save the file. When the dashboard loads the service, it makes the table agree with them, before the service is ready:

- An entry that is new in a list becomes a new index.
- An entry that you removed from a list is dropped. The rows stay; only the index goes. A table for which you remove both lists loses all its indexes.
- A new entry in `unique` is refused if the table already has two rows with the same values. Nothing changes then, the service does not start, and the dashboard shows the error. Correct the rows, or remove the entry, and save again.

The order of the entries in a list has no meaning.

While the dashboard changes the indexes of a table, all writes of all apps wait. On a large table this can take some seconds, and the dashboard shows the step. After the change, each live query sends its result again.

### A change of fields

`koapp migrate` changes the fields of tables, as [Tables](../koapp-tables/#change-the-fields-of-a-table) shows.

```text
koapp migrate [FILE.sql | -] [--drop NAME]... [--empty NAME]... [--check] [--no-backup]
```

- It runs the code of each service file to read the tables. It does not run `start`.
- It is one transaction. Other writes wait while it runs, and each live query sends its result again after it.
- The SQL can read all tables and write only the tables of `new`. It is read as written: nothing remembers earlier migrations.
- The columns of a table are in the order of their names, not in the order of the file. Thus name the columns in each `INSERT`.
- A field with `opt()` or `nullable()` can stay out of the list of columns. `WHERE` can leave rows out. The output tells how many rows are not copied and how many are added.
- For a new name of a table and for a split, the service has made the new table already, empty, and the command fills it. If the service has put rows into it, the command refuses.
- `--empty NAME` shows in the output as `todo.Task: 2 rows, 0 copied, 2 not copied`.
- The SQL and the table definitions together can have 16 MiB. Move the rows in the SQL from the old tables; do not write them as text.
- A change of only indexes, titles or descriptions needs no migration.

Before the change, the command copies the database to `.koapp/backups/` and prints the path. The last five copies stay, and the `.gitignore` of `.koapp` keeps them out of git. The copy needs as much free space as the database has; `--no-backup` skips it.

To go back to a backup, put the earlier service files back, stop the dashboard, and run this in the project:

```sh
rm -f .koapp/db .koapp/db-wal .koapp/db-shm
cp .koapp/backups/NAME.sqlite .koapp/db && chmod 600 .koapp/db
```

All writes that were made after the migration are lost then.

## Lists and objects

### What the dashboard checks

The dashboard checks the complete value at each `INSERT` and `UPDATE`, as for a simple field. Each value inside is a field of its own, with the rules of its type from the table above: `minLength`, `format`, `minimum`, `oneOf`, `id("Table")`, `nullable()`.

For a list, you can add `minItems` and `maxItems`. In an object, each key without `opt()` must be there, and a key that the schema does not name is an error, unless the object is open. In a `map`, each value must fit the schema of the map.

A value that breaks a rule fails the statement with the kind `conflict`. The message gives the table, the field and the path to the wrong part, and never the value:

```text
contacts.Person.address.city: expected a string, got a number
contacts.Person.address.zip: is required
contacts.Person.address: unknown property "street"
contacts.Person.tags[1]: does not meet "minLength"
contacts.Person.tags: has more items than "maxItems"
```

### What a list or an object cannot have

The dashboard refuses these when it loads the service, and the dashboard shows the error with the path, such as `Field "address.lines": keyword "uniqueItems" is not supported.`:

- `uniqueItems` of `arr()`;
- a `pattern` other than `"\\S"`, as in a simple field;
- `union()` of different types. `oneOf` of fixed values and `nullable()` are possible.

A value can be nested to 127 levels. The definition of one table can have 1 MiB.

As with all fields, a change of the schema of a list or an object needs [`koapp migrate`](../koapp-tables/#change-the-fields-of-a-table). An open object, or `opt()` keys, give you room without one.

In TypeScript, a parameter must be a list or a plain object of JSON values. A value whose type is an `interface` is refused by the type check; declare it with `type`, or with `Static<typeof schema>`.

### Which results are lists and objects

The table keeps a list or an object as JSON text. You get a list or an object when a result column is the field itself: selected directly, with `AS`, through a join, a subquery or `WITH`, or from `RETURNING`.

Each other expression gives text or a simple value:

| You select | You get |
| --- | --- |
| `tags`, `p.tags AS labels` | A list |
| `address ->> 'city'` | A simple value: here a string |
| `address -> 'lines'`, `json(address)` | JSON text, such as `'["a","b"]'` |
| `coalesce(tags, '[]')`, `max(tags)` | JSON text |
| `json_object('a', address)` | JSON text in which `address` is a string. Write `json_object('a', json(address))` to put the object in. |

Read JSON text with `JSON.parse`. Do not mix such a field with other text in one column of a `UNION`: the result can then fail with an error after the statement ran.

### Compare complete values

SQL compares, sorts and groups a list or an object as its stored text. `ko:app/data` always writes the same text for the same value: without spaces, and with the keys of each object in order. Thus these work for values that you wrote as parameters:

```sql
SELECT id FROM "contacts.Person" WHERE address = $1     -- $1 is { zip: "3000", city: "Bern" }
SELECT DISTINCT address FROM "contacts.Person"
```

They do not find a value that has another text for the same content. A value that you wrote as a string, with spaces or with another order of the keys, is such a case, and a value that SQL made, for example with `json_set`, can be one. To compare safely, compare the parts: `address ->> 'city' = $1 AND address ->> 'zip' = $2`.

### A string in such a field

If you write a string to a list or object field, the dashboard takes it as JSON text. It must be strict JSON of the right kind and fit the schema; else the statement fails with the kind `conflict`:

```sql
UPDATE "contacts.Person" SET tags = '["family"]' WHERE id = $1          -- correct
UPDATE "contacts.Person" SET tags = json_insert(tags, '$[#]', $2) WHERE id = $1   -- correct: adds one item
UPDATE "contacts.Person" SET tags = 'family' WHERE id = $1              -- fails: not a list
```

The same check applies to the result of an SQL function such as `json_insert` or `json_set`. The field keeps the text as it was written.

## SQL

You can use:

- `SELECT`, with joins, subqueries, `WITH`, `GROUP BY`, window functions, `UNION` and the other parts of a SQLite query.
- `INSERT`, `UPDATE` and `DELETE`, also with `RETURNING` and `ON CONFLICT`.
- The tables of all services of the project. The name of the service in the table name is not a border: each service, page and agent can read and write each table.
- The functions of SQLite for text, numbers, dates and aggregates, and four more: `to_timestamp`, `to_uuid`, `new_id` and `gen_random_uuid`.

You cannot use:

- More than one statement in one text. Use `executeBatch`.
- `CREATE`, `ALTER` and `DROP`. The [service file](../koapp-tables/) declares the tables and indexes.
- `BEGIN`, `COMMIT`, `ROLLBACK` and `SAVEPOINT`. Use `transact`.
- `PRAGMA`, `ATTACH`, `EXPLAIN` and `load_extension`.
- `changes()` and `last_insert_rowid()` in a single `execute`. Use `RETURNING` to get the rows that a statement changed.

A statement that is not allowed fails with the kind `refused`, and the message names the part. A statement with an error in its text fails with `invalid`, and the message gives the position.

### Limits of one statement

| What | Limit |
| --- | --- |
| SQL text | 64 KiB |
| Parameters | 256, each of 1 MiB at most |
| Columns in a result | 128 |
| Rows in a result | 10,000, and 250,000 values in total |
| Size of a result | 8 MiB |

The result of a live query has the same limits. A result above the limit is an error; it is not cut. Thus put a `LIMIT` on each query whose table can grow, and read more rows with a second query that starts after the last row.

### Results

- Two columns of one result cannot have the same name. Give one of them another name with `AS`:

  ```sql
  SELECT i.id, c.id AS "customerId" FROM "billing.Invoice" i JOIN "billing.Customer" c ON c.id = i."customerId"
  ```
- The type argument, as in `execute<Invoice>`, tells TypeScript the form of a row. koapp does not check it.
- A batch of `executeBatch` has no limit for the number of its statements. Their texts and parameters together can have 8 MiB.

### `to_timestamp`

- `to_timestamp(NULL)` is `NULL`.
- It refuses text that is not a date-time, a small `t` or `z` in place of `T` or `Z`, and a year before 0001 or after 9999.

### The time of now

The simplest way is a parameter: pass `new Date().toISOString()` and compare with `to_timestamp($1)`.

SQLite can also give the time of now, but be careful with the form of its text. `datetime('now')` and `current_timestamp` give `2031-06-07 08:09:10`, with a space and without `Z`. A stored time has a `T` there. SQL compares the two as text, and a space comes before each letter. Thus a stored time of the same day always counts as the later one, also when it is hours earlier. This condition is wrong and gives no error:

```sql
-- Wrong: the two texts have different forms.
SELECT id FROM "calendar.Event" WHERE "startsAt" >= datetime('now', '-24 hours')
```

Ask `strftime` for the form of the stored text:

```sql
SELECT id FROM "calendar.Event"
WHERE "startsAt" >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-24 hours')
ORDER BY "startsAt", id
```

Use this only with `execute`. In a [live query](#the-time-in-a-live-query), pass the time as a parameter.

## Live queries

Each value is a new array, and the rows in it cannot be changed. Do not build on the identity of a row object from one value to the next: compare rows by their `id`.

If your loop is slow and the result changes several times, the loop gets the latest result and not each step between. A slow loop stops no other watch and no other operation.

### The time in a live query

The dashboard computes a live query again only when a table of the query changes. It does not do so because the clock moved. A live query with `'now'`, `current_timestamp` or `random()` thus shows the values of its last change, and a row does not leave the result when its time has come:

```sql
-- As a live query, this keeps an event after its start, until some row changes.
SELECT id, title FROM "calendar.Event"
WHERE "startsAt" >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
```

Pass the time as a parameter. When you need a new time, close the watch and start a new one:

```ts
// .koapp/apps/upcoming.ts
import { watch } from "ko:app/data";

const events = watch<{ id: string; title: string }>(
  `SELECT id, title FROM "calendar.Event" WHERE "startsAt" >= to_timestamp($1) ORDER BY "startsAt", id`,
  [new Date().toISOString()],
);
for await (const rows of events) console.log(rows.length);
```

### What makes a live query fast

After a commit, the dashboard updates most live queries from the rows that the commit changed. It does not read the tables again. This applies to joins, `GROUP BY` and aggregates, expressions and functions, a part of an object such as `address ->> 'city'`, a subquery that reads only the list of its own row with `json_each` or `json_tree` (a search for one item, a count, a sum, one item of the list, also with `WHERE`, `GROUP BY` and `LIMIT`), `json_each` or `json_tree` in `FROM` after the table of its row, such as a count for each tag, `group_concat`, `string_agg`, `json_group_array` and `json_group_object` over the rows of a group, such as [each row with a list of its children](../koapp-sql/#build-a-list-from-rows), other subqueries, `WITH`, a `LIMIT` in a query in `FROM` or in `WITH`, `EXISTS`, `IN`, `UNION` and window functions such as `row_number()`.

Some forms are different. After each commit that changes one of its tables, the dashboard runs such a query again as a whole and compares the result. The result is correct, and you get a value only when it changed, but each change costs one full run of the query. The common ones are:

- `WITH RECURSIVE`;
- a window with a frame, such as `ROWS BETWEEN ...`;
- `group_concat`, `string_agg`, `json_group_array` or `json_group_object` with `OVER`, or inside a JSON function in a query that has a window function;
- one of these four functions over a very large group;
- `json_group_array(j.value)` or `json_group_object` over the items that `json_each` in `FROM` gives, when the items can be lists or objects;
- `jsonb_group_array` and `jsonb_group_object`;
- `json_each` or `json_tree` in `FROM` as the first or the only source, or in a query that also has a `RIGHT JOIN`, a `FULL JOIN` or `USING`;
- a JSON function on an item that `json_each` in `FROM` gives, except `->>` and `json_extract`;
- `jsonb_each` and `jsonb_tree`;
- a subquery on the list of a row that also reads another table or query, or has a `UNION`, a `WITH` or a window function;
- the time of now and `random()`;
- a `LIMIT` in a query in `FROM` or in `WITH` that is not a plain count: an expression, a negative number or `NULL`;
- a `LIMIT` in a query in `FROM` or in `WITH` that sorts by a sum or an average of decimal numbers;
- a `LIMIT` in a subquery that gives one value or that stands after `IN`, except `ORDER BY ... LIMIT 1`;
- `NATURAL JOIN`. Write `JOIN ... USING (...)` or `JOIN ... ON` in its place.

You do not select the way, and no error tells you which one a query has. The dashboard can also change the way of a query while it runs, for example because of a value in the data. The result can then show tied rows in another order; [The order of tied rows](#the-order-of-tied-rows) tells how to prevent that.

A live query with a `LIMIT` keeps all rows of the limited query in memory, not only the rows that it shows.

One tip applies to all live queries: give the table an [index](../koapp-tables/#indexes-and-unique-lists) that fits the `WHERE` and the `JOIN` of the query. The first result is a usual run of the query, and so is each run of a query of the list above. An index makes these runs fast.

### The order of tied rows

Two rows are tied when the `ORDER BY` does not decide which one comes first, for example two todo items with the same `dueTo` in `ORDER BY "dueTo"`. Without `ORDER BY`, all rows are tied. SQL does not define the order of tied rows.

For you this means:

- A live query and an `execute` of the same statement can give tied rows in a different order.
- With `LIMIT`, they can give different rows, when the tie is at the end of the list.
- A live query keeps one order of tied rows while it runs in one way. When the dashboard changes the way, the tied rows can change their order, or other tied rows can show at the end of a `LIMIT`.

If the order matters, add a field that is different in each row, usually `id`, as the last part of the `ORDER BY`. Then no two rows are tied, and each way gives the same order.

## Pages

A page has no fixed number of live queries, operations or transactions. All of them use one connection to the dashboard, which the page opens at its first operation.

Operations that cannot run at once wait for their turn. They do not fail because of their number:

- A write waits while another write or a transaction runs.
- Eight tool calls of a pane run at a time. Further calls wait.

These limits apply:

| What | Limit | When you reach it |
| --- | --- | --- |
| Size of one request: the SQL text with its parameters, or the arguments of a tool | 1 MiB | It throws with the kind `invalid`. |
| Requests that wait for their result | 64 MiB together | The next one throws with the kind `busy`. |
| [One statement and its result](#limits-of-one-statement) | As everywhere | It throws. |

A page that also uses [streams of its own server functions](../koapp-server-functions/#streams) with `koapp run --ko-watch` can have three such streams, not four: the connection to the dashboard takes one place.

### A lost connection

If the connection of the page to the dashboard breaks, the page opens a new one by itself.

- An `execute`, a tool call or a transaction that was on its way fails with `unknown_outcome`. The page cannot tell a read from a write, so a `SELECT` gets this kind too; you can repeat a read.
- A `search`, `describe`, `tables` or `describeTable` that was on its way fails with `unavailable`. You can repeat it.
- A live query goes on. Its next value is the complete result, as always.

If the page gets no connection for 90 seconds, its live queries and its open transactions end with `unavailable`.

When the dashboard stops, each operation fails with `unavailable`, and a live query ends with an error. Start the live queries again, or load the page again, after the dashboard runs again.

## Commands

About `koapp watch`:

- **Select the `id`.** If each row of the result has an `id`, the command follows a row by it, and an update is one `changed` line. Without an `id`, an update is a `removed` line and an `added` line, as in a query with `GROUP BY`.
- Rows that only change their place in the order are no change.
- The command compares a list or an object by its content. A write that only changes the order of the keys or the spaces of the stored text is no change.
- The command keeps the complete result in memory and compares it at each change. Give it a query with a small result.
- In a terminal, the command prints `watching, N rows` when it starts, as a message.
- When the dashboard stops, the command prints `The connection to the dashboard is lost.` and ends with the status 1. It does not connect again. Start it again with `--initial` to see also what changed in between.

A number in a result that a JSON number cannot hold exactly, above 9007199254740991, is an error. Select it as text: `CAST(n AS TEXT)`.

For a tool, the caller of each of these commands is the service `koapp:cli`, in [`ctx.caller`](../koapp-services/#the-context-of-a-tool). The name is the same in each terminal. A tool cannot tell which person or program ran the command.

## Agents

Some points are special for an agent:

- A parameter of `data_query` can be a list or an object, for a [field of that kind](../koapp-tables/#lists-and-objects). The agent gets such a field back as a list or an object, also in the lines of `koapp watch`.
- `data_query` shows the agent 2,000 rows and 50 KB at most, and tells it how many rows it left out.
- If a tool of a service fails, the agent gets the message of the tool, and a warning that the tool can have saved changes before that.
- koa does not repeat a call or a query. After a lost connection during a write, ask the agent to check the result before it writes again.
- An agent cannot publish tools or declare tables.
