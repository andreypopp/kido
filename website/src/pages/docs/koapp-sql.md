---
layout: ../../layouts/Docs.astro
title: SQL and live queries
group: 'koapp: data'
order: 6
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

## Names in SQL

- A table is `"service.Table"`, in double quotes: the name of the service, a period, and the name of the table as the service file declares it. Examples are `"todo.Todo"` and `"billing.Invoice"`.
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

Use it when the statements do not depend on results of each other. When the second statement needs a value from the first, use `transact`. `executeBatch` is not available inside `transact`, and a tool's `ctx` does not have it.

## Which SQL is allowed

You can use `SELECT`, `INSERT`, `UPDATE` and `DELETE` with all their usual parts, on the tables of all services of the project. You cannot change the tables (`CREATE`, `ALTER`, `DROP`), control transactions (`BEGIN`, `COMMIT`) or use `PRAGMA`: the service file and `transact` do that. A result can have 10,000 rows at most, so put a `LIMIT` on a query whose table can grow.

[Implementation details](../koapp-implementation/#sql) has the complete lists and the limits of one statement.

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

The form `$1 IN (SELECT value FROM json_each(p.tags))` does the same, and `NOT` before either form finds the rows without the item. With a path, `json_each(p.address, '$.lines')` reads a list inside an object. As a [live query](#live-queries), such a search updates from the changed rows.

A subquery can also give a value from the list of its row, such as the number of its items:

```sql
SELECT p.id, p.name, (SELECT count(*) FROM json_each(p.tags)) AS tag_count
FROM "contacts.Person" p
ORDER BY p.id
```

Such a subquery also updates from the changed rows, as long as it reads only the list of its own row. Without an `ORDER BY`, the items come in the order of the list.

In `FROM`, after its table, `json_each` gives one row for each item of each list. This query counts the persons for each tag:

```sql
SELECT j.value AS tag, count(*) AS n
FROM "contacts.Person" p, json_each(p.tags) j
GROUP BY j.value
ORDER BY j.value
```

A list of ids joins to its table in the same way: `FROM "team.Team" t, json_each(t.memberIds) m JOIN "team.Person" p ON p.id = m.value`. Both forms update from the changed rows.

Inside the parentheses, `id`, `key` and `type` are columns of `json_each`. Write `p.id` there for the id of the row.

With `execute`, such a search reads all rows of the table, because no index covers the items of a list. For a table with many rows, see [When a second table is better](../koapp-tables/#when-a-second-table-is-better).

You get a list or an object when you select the field itself. An expression on it, such as `json(address)` or `address -> 'lines'`, gives JSON text. To compare complete values, compare their parts: `address ->> 'city' = $1`. [Implementation details](../koapp-implementation/#lists-and-objects) describes how the values are stored and compared.

### Build a list from rows

`json_group_array` joins the rows of a group into one list, and `json_group_object` into one object. `group_concat` and `string_agg` join them into one text. The usual use is a row with its children. This query gives each list with its todo items:

```sql
SELECT l.id, l.name,
  (SELECT json_group_array(json_object('id', i.id, 'title', i.title) ORDER BY i.title, i.id)
   FROM "todo.Item" i WHERE i."listId" = l.id) AS items
FROM "todo.List" l
ORDER BY l.name, l.id
```

- The result is JSON text, because `items` is an expression and not a field of a table. Read it with `JSON.parse(row.items)`.
- A list without items gives `[]`.
- You can write `ORDER BY`, `FILTER` and `DISTINCT` inside the call. Without an `ORDER BY`, the items come in the order of their ids.
- To put such a list from a subquery into `json_object`, write `json()` around the subquery: `json_object('name', l.name, 'items', json((SELECT json_group_array(...) ...)))`. Without `json()`, the list arrives as a string in the object.

As a [live query](#live-queries), these functions update from the changed rows: a new item computes only its own list again. This applies also with `GROUP BY`, in joins, in a query in `FROM` or in `WITH`, and with `UNION ALL`.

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

In TypeScript, `new Date().toISOString()` gives a text that `to_timestamp` accepts, and `new Date(row.startsAt)` reads the stored text.

`to_uuid($1)` does the same for a `format: "uuid"` field: it gives the one usual form, in small letters, and refuses text that is not a UUID. `gen_random_uuid()` makes a new one.

For the time of now, pass `new Date().toISOString()` as a parameter. Do not compare a stored time with `datetime('now')` of SQLite: its text has another form, and the comparison is wrong without an error. [Implementation details](../koapp-implementation/#the-time-of-now) shows the correct SQL form.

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

A live query must be a `SELECT`. Each `SELECT` that you can run with `execute` is also correct as a live query.

A live query can read a [table function](../koapp-functions/#live-queries). It keeps the rows of the function and asks for them again only when the service calls `changed`.

Three points keep a live query correct and fast:

- **Pass the time as a parameter.** The dashboard computes a live query again only when a table of the query changes, not because the clock moved. A query with `'now'` thus keeps old rows.
- **End the `ORDER BY` with `id`** when the order matters. SQL does not define the order of rows that the `ORDER BY` does not tell apart.
- **Give the table an [index](../koapp-tables/#indexes-and-unique-lists)** that fits the `WHERE` and the `JOIN` of the query.

The dashboard updates most live queries from the rows that a commit changed, without a new run of the query. [Implementation details](../koapp-implementation/#live-queries) lists the forms that run again as a whole, and describes the order of tied rows.
