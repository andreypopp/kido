---
layout: ../../layouts/Docs.astro
title: SQL and live queries
group: 'koapp: data'
order: 4
---

You read and change the data with SQL. The database is SQLite 3.55, so the SQL is the SQL of SQLite. A tool uses `ctx.execute`, and a page imports `execute` from `ko:app/data`. Both work in the same way.

## `execute`

```ts
// .koapp/apps/open-invoices.ts
import { execute } from "ko:app/data";

type Invoice = { id: string; number: number; total: number };

const { rows, rowCount } = await execute<Invoice>(
  `SELECT id, number, total FROM "billing.Invoice" WHERE status = $1 ORDER BY "dueAt", id LIMIT 50`,
  ["open"],
);
console.log(rowCount, rows.map(row => row.number));
```

`execute` runs one statement and returns an object with three parts:

- `columns`: the names of the result columns, in the order of the statement.
- `rows`: the rows that the statement returns, each one an object with a key for each column. A statement without result columns gives an empty array.
- `rowCount`: for a `SELECT`, or a statement with `RETURNING`, the number of rows that it returns. For each other statement, the number of rows that it changed.

A value in a row is a string, a number, a boolean or `null`, or a list or an object for a [field of that kind](#lists-and-objects). A `bool()` field comes back as `true` or `false`.

The type argument, `execute<Invoice>`, tells TypeScript the form of a row. koapp does not check it. Keep it equal to the columns of the statement.

A change that one `execute` makes is saved when the call returns. For several changes that belong together, use `executeBatch` or a [transaction](../koapp-services/#transactions).

Two columns of one result cannot have the same name. Give one of them another name with `AS`:

```sql
SELECT i.id, c.id AS "customerId" FROM "billing.Invoice" i JOIN "billing.Customer" c ON c.id = i."customerId"
```

## Names in SQL

- A table is `"service.Table"`, in double quotes: the name of the service, a period, and the name of the table as the service file declares it. Examples are `"todo.Todo"` and `"billing.Invoice"`. SQL does not tell a capital letter from a small one in a name, so `"todo.todo"` is the same table. Error messages use the declared spelling.
- A field has its name from the schema. The examples put double quotes around a name with a capital letter, such as `"dueTo"`.
- Text is in single quotes: `'open'`. Text in double quotes is a name, not a value.

## Parameters

Pass each value that is not a fixed part of the statement as a parameter. Write `$1`, `$2` in the text and give the values in an array:

```ts
// .koapp/apps/parameters.ts
import { execute } from "ko:app/data";

const status = "open";
const least = 100;
await execute(
  `SELECT id FROM "billing.Invoice" WHERE status = $1 AND total >= $2`,
  [status, least],
);
```

- `$1` is the first value of the array. You can use a number more than one time in a statement.
- You can write `?` for each value in place of the numbers. Then the values are taken in order. Do not use both forms in one statement.
- A value is a string, a finite number, a boolean or `null`. For a [list or object field](#lists-and-objects), it is a list or a plain object. `undefined` is not a value: write `value ?? null`.
- The number of values must agree with the statement.

Do not build a statement from the text of a user with `+` or `${}`. A parameter cannot change the meaning of the statement; pasted text can.

## `executeBatch`

`executeBatch` runs a list of statements as one unit. All are saved, or none. It returns one result for each statement, in order.

```ts
// .koapp/apps/batch.ts
import { executeBatch } from "ko:app/data";

const [, updated] = await executeBatch([
  { sql: `UPDATE "billing.Invoice" SET paid = true, status = 'paid' WHERE id = $1`, params: ["invoice_01jgc3k9x2v7m4q8t5wz"] },
  { sql: `SELECT count(*) AS open FROM "billing.Invoice" WHERE status = 'open'` },
]);
console.log(updated?.rows[0]?.open);
```

A batch has no limit for the number of its statements. Their texts and parameters together can have 8 MiB. Use it when the statements do not depend on results of each other. When the second statement needs a value from the first, use `transact`. `executeBatch` is not available inside `transact`, and a tool's `ctx` does not have it.

## Which SQL is allowed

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

## Lists and objects

A field of a table can hold a [list or an object](../koapp-tables/#lists-and-objects). The examples use the table `"contacts.Person"` of that page, with the fields `tags` (a list of strings) and `address` (an object with `city` and `zip`, or `null`).

### Write and read

Pass a list or an object as a parameter, and you get a list or an object back in the row:

```ts
// .koapp/apps/people.ts
import { execute } from "ko:app/data";

type Person = { id: string; name: string; tags: string[]; address: { city: string; zip: string } | null };

await execute(
  `INSERT INTO "contacts.Person" (name, tags, address) VALUES ($1, $2, $3)`,
  ["Ana", ["family", "bern"], { city: "Bern", zip: "3000" }],
);
const { rows } = await execute<Person>(
  `SELECT id, name, tags, address FROM "contacts.Person" WHERE address ->> 'city' = $1 ORDER BY name, id`,
  ["Bern"],
);
console.log(rows[0]?.tags[0], rows[0]?.address?.zip);
```

- To change a list or an object, write the complete new value: `UPDATE "contacts.Person" SET tags = $1 WHERE id = $2`.
- A value in a row cannot be changed in place. Copy it first: `[...row.tags, "new"]`.
- `null` as a parameter is SQL `NULL`: the field is empty.
- In TypeScript, a parameter must be a list or a plain object of JSON values. A value whose type is an `interface` is refused by the type check; declare it with `type`, or with `Static<typeof schema>`.

### Use a part of the value

The operator `->>` reads one part of an object or a list as an SQL value. `json_extract` does the same with a path:

```sql
address ->> 'city'                  -- the key city of the object
tags ->> 0                          -- the first item of the list
json_extract(address, '$.city')     -- the same as the first line
json_array_length(tags)             -- the number of items
```

You can use such a part in `WHERE`, `GROUP BY` and `ORDER BY`, as you use a field:

```sql
SELECT address ->> 'city' AS city, count(*) AS n
FROM "contacts.Person"
WHERE address IS NOT NULL
GROUP BY address ->> 'city'
ORDER BY city
```

To find the rows whose list has one item, use `json_each`, which gives one row for each item of a list:

```sql
SELECT p.id, p.name
FROM "contacts.Person" p
WHERE EXISTS (SELECT 1 FROM json_each(p.tags) WHERE value = $1)
ORDER BY p.name, p.id
```

Such a search reads all rows of the table, because no index covers the items of a list. For a table with many rows, see [When a second table is better](../koapp-tables/#when-a-second-table-is-better).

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

## Dates and times

A field with `format: "date-time"` holds text, such as `2031-06-07T10:09:10+02:00`. The table accepts each correct date-time text and keeps it as you wrote it. SQL compares and sorts this text as text. Two forms of the same moment are then different values, and `ORDER BY` can put a later time before an earlier one if the texts have different time zones.

To prevent this, write each date through `to_timestamp`:

```sql
INSERT INTO "calendar.Event" (title, "startsAt") VALUES ($1, to_timestamp($2))
```

`to_timestamp` changes the text to one fixed form in UTC, `2031-06-07T08:09:10.000000Z`. All values of the field then have the same form, and the order of the text is the order of the time. Use it also on a parameter that you compare with the field:

```sql
SELECT id FROM "calendar.Event" WHERE "startsAt" >= to_timestamp($1) ORDER BY "startsAt", id
```

- In TypeScript, `new Date().toISOString()` gives a text that `to_timestamp` accepts, and `new Date(row.startsAt)` reads the stored text.
- `to_timestamp(NULL)` is `NULL`.
- It refuses text that is not a date-time, a small `t` or `z` in place of `T` or `Z`, and a year before 0001 or after 9999.

`to_uuid($1)` does the same for a `format: "uuid"` field: it gives the one usual form, in small letters, and refuses text that is not a UUID. `gen_random_uuid()` makes a new one.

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

A live query is a `SELECT` whose result you get again each time it changes. You start it with `watch`. It is available in a [page](../koapp-data-pages/), and in the `start` function of a [service](../koapp-services/#work-at-the-start).

```ts
// .koapp/apps/live.ts
import { watch } from "ko:app/data";

type Row = { id: string; title: string; done: boolean };

const todos = watch<Row>(
  `SELECT id, title, done FROM "todo.Todo" WHERE done = $1 ORDER BY "dueTo" NULLS LAST, id`,
  [false],
);
for await (const rows of todos) {
  document.body.textContent = rows.map(row => row.title).join(", ");
}
```

`watch` takes the same SQL text and parameters as `execute`. It returns an object that you read with `for await`:

- The first value comes at once. It is the complete result at that moment, also when it is empty.
- Each later value is the complete new result, not a list of changes. You can draw the list again from it.
- A value comes only when the result is different. A change to a row that the query does not select gives nothing.
- A change shows after its commit, from each source: a tool, another page, an agent.
- If your loop is slow and the result changes several times, the loop gets the latest result and not each step between.

Each value is a new array, and the rows in it cannot be changed. Do not build on the identity of a row object from one value to the next: compare rows by their `id`.

To stop, call `todos.close()`, or leave the loop with `break` or `return`. Stop each watch that you no longer need: the dashboard keeps its result current until then. The `signal` option does the same with an `AbortSignal`:

```ts
// .koapp/apps/live-stop.ts
import { watch } from "ko:app/data";

const stop = new AbortController();
const counts = watch<{ n: number }>(`SELECT count(*) AS n FROM "todo.Todo"`, [], { signal: stop.signal });
document.querySelector("button")?.addEventListener("click", () => stop.abort());
try {
  for await (const [row] of counts) document.title = `${row?.n ?? 0} todos`;
} catch (error) {
  if (!stop.signal.aborted) throw error;
}
```

A live query must be a `SELECT`. Each `SELECT` that you can run with `execute` is also correct as a live query. It ends with an error when the dashboard stops; start it again after the dashboard runs again.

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

## What makes a live query fast

After a commit, the dashboard updates most live queries from the rows that the commit changed. It does not read the tables again. This applies to joins, `GROUP BY` and aggregates, expressions and functions, a part of an object such as `address ->> 'city'`, subqueries, `WITH`, `EXISTS`, `IN`, `UNION` and window functions such as `row_number()`.

Some forms are different. After each commit that changes one of its tables, the dashboard runs such a query again as a whole and compares the result. The result is correct, and you get a value only when it changed, but each change costs one full run of the query. The common ones are:

- `WITH RECURSIVE`;
- a window with a frame, such as `ROWS BETWEEN ...`;
- `group_concat`, `json_group_array` and `json_group_object`;
- `json_each` and `json_tree`, for example a search for one item of a list;
- the time of now and `random()`;
- `LIMIT` in a subquery in `FROM`;
- `NATURAL JOIN`. Write `JOIN ... USING (...)` or `JOIN ... ON` in its place.

You do not select the way, and no error tells you which one a query has. The dashboard can also change the way of a query while it runs, for example because of a value in the data. The result can then show tied rows in another order; the next section tells how to prevent that.

One tip applies to all live queries: give the table an [index](../koapp-tables/#indexes-and-unique-lists) that fits the `WHERE` and the `JOIN` of the query. The first result is a usual run of the query, and so is each run of a query of the list above. An index makes these runs fast.

## The order of tied rows

Two rows are tied when the `ORDER BY` does not decide which one comes first, for example two todo items with the same `dueTo` in `ORDER BY "dueTo"`. Without `ORDER BY`, all rows are tied. SQL does not define the order of tied rows.

For you this means:

- A live query and an `execute` of the same statement can give tied rows in a different order.
- With `LIMIT`, they can give different rows, when the tie is at the end of the list.
- A live query keeps one order of tied rows while it runs in one way. When the dashboard changes the way, the tied rows can change their order, or other tied rows can show at the end of a `LIMIT`.

If the order matters, add a field that is different in each row, usually `id`, as the last part of the `ORDER BY`. Then no two rows are tied, and each way gives the same order.
