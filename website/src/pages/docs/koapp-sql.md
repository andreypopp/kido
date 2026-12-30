---
layout: ../../layouts/Docs.astro
title: SQL and live queries
group: 'koapp: data'
order: 4
---

You read and change the data with SQL. The database is SQLite, so the SQL is the SQL of SQLite. A tool uses `ctx.execute`, and a page imports `execute` from `ko:app/data`. Both work in the same way.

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

A value in a row is a string, a number, a boolean or `null`. A `bool()` field comes back as `true` or `false`.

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
- A value is a string, a finite number, a boolean or `null`. `undefined` is not a value: write `value ?? null`.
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
| Parameters | 256 |
| Columns in a result | 128 |
| Rows in a result | 10,000, and 250,000 values in total |

A result above the limit is an error; it is not cut. Thus put a `LIMIT` on each query whose table can grow, and read more rows with a second query that starts after the last row.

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

For the time of now in SQL, SQLite has `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')` and `current_timestamp`. It is simpler to pass `new Date().toISOString()` as a parameter.

## Live queries

A live query is a `SELECT` whose result you get again each time it changes. You start it with `watch`. It is available in a [page](../koapp-data-pages/).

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

To stop, call `todos.close()`, or leave the loop with `break` or `return`. Stop each watch that you no longer need: a page can have three at a time. The `signal` option does the same with an `AbortSignal`:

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

A live query must be a `SELECT`. It ends with an error when the dashboard stops; start it again after the dashboard runs again.

A function that depends on the time or on chance, such as `current_timestamp` or `random()`, is computed when the result is computed. A live query does not run again because the clock moved. Pass the time as a parameter and start a new watch when you need a new time.

## What makes a live query fast

The dashboard keeps a live query current in one of two ways. You do not select the way, and you get a correct result with both.

- **From the changes:** the dashboard looks at the rows that a commit changed and updates the result from them.
- **Run again as a whole:** after each commit that changes a table of the query, the dashboard runs the complete statement again and compares the result. This is correct, but it is more work for each change.

The dashboard can use the first way when the statement has this form:

- One `SELECT` on one table, or on more tables with `JOIN` or `LEFT JOIN` (one `LEFT JOIN` at most). Each `ON` compares one field of each side with `=`.
- The selected columns are fields, `*`, or the aggregates `COUNT`, `SUM`, `AVG`, `TOTAL`, `MIN` and `MAX` on a field, with `GROUP BY` and `HAVING`. `SELECT DISTINCT` is possible for plain fields.
- `WHERE` compares a field with a parameter or a fixed value (`=`, `!=`, `<`, `<=`, `>`, `>=`, `IS NULL`, `IS NOT NULL`, `IN (…)`), and combines such tests with `AND`, `OR` and parentheses.
- `ORDER BY` names fields, aggregates or their names from `AS`, with `ASC`, `DESC` and `NULLS FIRST` or `NULLS LAST`. It is optional.
- `LIMIT` and `OFFSET` are numbers or parameters.

The query is run again as a whole when it has other parts, for example:

- a function or a computation in the selected columns or in `WHERE`, such as `lower(title)`, `total * 2` or `LIKE`;
- a subquery, `WITH`, `UNION` or a window function;
- `COUNT(DISTINCT …)`;
- a comparison of two fields in `WHERE`, or `NOT (…)`.

One rule gives you the first way for most lists: **filter with plain comparisons against parameters**, and compute a derived value, such as a formatted date, in the page.

The dashboard can change the way of a query while it runs, for example when a value in the data does not fit the first way. You see no error. The result can then show tied rows in another order; the next section tells how to prevent that.

## The order of tied rows

Two rows are tied when the `ORDER BY` does not decide which one comes first, for example two todo items with the same `dueTo` in `ORDER BY "dueTo"`. Without `ORDER BY`, all rows are tied. SQL does not define the order of tied rows.

For you this means:

- A live query and an `execute` of the same statement can give tied rows in a different order.
- With `LIMIT`, they can give different rows, when the tie is at the end of the list.
- A live query keeps one order of tied rows while it runs in one way. When the dashboard changes the way, the tied rows can change their order, or other tied rows can show at the end of a `LIMIT`.

If the order matters, add a field that is different in each row, usually `id`, as the last part of the `ORDER BY`. Then no two rows are tied, and each way gives the same order.
