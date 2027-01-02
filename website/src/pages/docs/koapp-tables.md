---
layout: ../../layouts/Docs.astro
title: Tables
group: 'koapp: data'
order: 3
---

A service keeps its data in tables. You declare a table in the [service file](../koapp-services/#a-service-file) with a schema, and the dashboard makes the table in `.koapp/db` when it loads the service. You do not write `CREATE TABLE`.

```ts
// .koapp/services/billing.ts
import { arr, bool, id, int, nullable, num, obj, oneOf, opt, service, str, table, tool } from "ko:app/data";

const invoice = table("Invoice", {
  number: int({ minimum: 1 }),
  customerId: id("Customer"),
  status: oneOf(["open", "paid", "void"]),
  total: num({ minimum: 0 }),
  dueAt: str({ format: "date-time" }),
  paid: bool(),
  note: opt(str({ maxLength: 2000 })),
  paidAt: nullable(str({ format: "date-time" })),
}, {
  indexes: [
    ["customerId", "dueAt desc"],
    { on: ["dueAt"], where: "status = 'open'" },
  ],
  unique: [["number"]],
});

export default service("billing", {
  tables: [invoice],
  tools: {
    open: tool({
      description: "List the numbers of the open invoices, the next due date first.",
      input: obj({}),
      output: arr(int()),
      async run(_args, ctx) {
        const { rows } = await ctx.execute<{ number: number }>(
          `SELECT number FROM "billing.Invoice" WHERE status = 'open' ORDER BY "dueAt", id`,
        );
        return rows.map(row => row.number);
      },
    }),
  },
});
```

`table(name, fields, options)` makes a table, here `Invoice`. You then list it in `tables` of the service. In SQL, the table has the name of the service, a period, and this name, in double quotes: `"billing.Invoice"`.

- `table()` adds the field `id`, the [row id](#row-ids). Do not write it.
- A table can also get its rows from files or another place outside the database, with the option `source`: see [Tables of outside data](../koapp-sources/). Only such a table can declare its own `id`.
- For data that is too large to copy, a service can give SQL the rows of a function: see [Table functions](../koapp-functions/).
- The options are `title`, `description`, `indexes`, `unique` and `source`. All are optional.
- The table is also the schema of its rows. Use it for the result of a tool, in `arr()`, in `nullable()` and in `Static<typeof invoice>`.

## Field types

The second argument of `table()` has the fields. Each key is a field. A field holds one simple value, or a [list or an object](#lists-and-objects):

| Schema | The field holds | Rules that you can add |
| --- | --- | --- |
| `str()` | Text | `minLength`, `maxLength`, `format`, `pattern: "\\S"` |
| `int()` | An integer | `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf` |
| `num()` | A number with a fraction | The same as `int()` |
| `bool()` | `true` or `false` | |
| `lit(value)` | Only this one value | |
| `oneOf([...])` | One value of a fixed list of strings, numbers or booleans | |
| `id("Table")` | A row id of that table | |

`format` is one of `"date-time"`, `"date"`, `"time"`, `"uuid"`, `"email"` and `"uri"`.

The dashboard applies these rules at each `INSERT` and `UPDATE`, from each service, page and agent. A value that breaks a rule fails the statement with an error of the kind `conflict`. A rule in the table is thus stronger than a check in one tool.

Each schema function also takes `title` and `description`. They are for people and agents and they are the only parts of a table that you can change later.

## Lists and objects

A field can also hold a list or an object, with `arr()` and `obj()`:

```ts
// .koapp/services/contacts.ts
import { arr, map, nullable, obj, opt, service, str, table, tool, type Static } from "ko:app/data";

const person = table("Person", {
  name: str({ minLength: 1 }),
  tags: arr(str({ minLength: 1 }), { maxItems: 20 }),
  address: nullable(obj({
    city: str(),
    zip: str(),
    lines: opt(arr(str())),
  })),
  phones: opt(map(str({ minLength: 1 }))),
  extra: opt(obj({}, { open: true })),
});
export type Person = Static<typeof person>;

const tools = {
  add: tool({
    description: "Add a person.",
    input: obj({ name: str({ minLength: 1 }), tags: arr(str({ minLength: 1 })) }),
    output: person,
    async run(args, ctx) {
      const { rows } = await ctx.execute<Person>(
        `INSERT INTO "contacts.Person" (name, tags) VALUES ($1, $2)
           RETURNING id, name, tags, address, phones, extra`,
        [args.name, args.tags],
      );
      if (!rows[0]) throw new Error("The insert did not return a person.");
      return rows[0];
    },
  }),
};

export default service("contacts", { tables: [person], tools });
```

- **`tags`** is a list of strings, with 20 items at most.
- **`address`** is an object with the keys `city` and `zip`, and it can be `null`. The key `lines` can be absent.
- **`phones`** is an object with free keys and one type for all values: `map(str())` accepts `{ home: "031 111", work: "031 222" }`. Use `map` when you do not know the keys before.
- **`extra`** is an object with free keys and free values: `{ open: true }` permits keys that the schema does not name, with each JSON value.
- Lists and objects can be inside each other.

You write such a field as a list or an object in a parameter, and you get it back as one. [SQL and live queries](../koapp-sql/#lists-and-objects) shows how to read and search it.

The dashboard checks the complete value at each `INSERT` and `UPDATE`. A wrong value fails the statement with the kind `conflict`, and the message gives the path to the wrong part: `contacts.Person.address.city: expected a string, got a number`. [Implementation details](../koapp-implementation/#lists-and-objects) lists the checks and what such a field cannot have.

### When a second table is better

A list in a field is good for small values that belong to one row and that you read together with it: tags, the lines of an address, settings.

Use a second table, with a [reference](#references) to the first one, in these cases:

- **Other rows refer to the items.** An item of a list has no row id. An order line that a shipment names must be a row.
- **You search the items often.** An [index](#indexes-and-unique-lists) names complete fields. No index helps a search inside a list or an object, so each such search reads all rows.
- **The list grows without a limit.** Each change writes the complete value again, and each read gets all of it.
- **Two writers change different items at the same time.** A write replaces the complete value.

## Optional and nullable

```ts
note: opt(str({ maxLength: 2000 })),                 // can be absent
paidAt: nullable(str({ format: "date-time" })),      // can be null
```

In the table both are the same: a field that can be empty. An `INSERT` can leave such a field out. Each other field must get a value in each `INSERT`, except `id`.

A row that you read has `null` for an empty field, also for a field with `opt()`. Thus `nullable()` says better what a table field holds, and the tutorial uses it for `dueTo`.

## Row ids

Each table has the field `id`. `table()` adds it, so you do not declare it. A table with a [`source`](../koapp-sources/) can declare its own.

A row id is the table name in small letters, `_`, and 20 characters:

```
invoice_01jgc3k9x2v7m4q8t5wz
todo_01jgc3k9x2v7m4q8t5wz
```

- You do not set the id. An `INSERT` without `id` gets a new one. Use `RETURNING id` to read it.
- The ids of one table sort in the order in which the rows were made. `ORDER BY id` is thus "the oldest first".
- The prefix tells you the table. An id of one table is refused in the `id` field of another table.
To make an id before the insert, call `newId("Invoice")` in TypeScript or `new_id('invoice')` in SQL, and give the value to the `INSERT`.

## References

To point from one row to another, declare a field with the id of the other table:

```ts
customerId: id("Customer"),          // each invoice has a customer
eventId: nullable(id("Event")),      // a todo item can have an event
```

The field accepts only text of the form `customer_…`. That is all it checks. It is not a foreign key:

- The dashboard does not check that the row exists.
- When you delete the customer, its invoices stay, with the old id.
- The other table can be in another service, and it does not have to exist.

Keep references correct in your tools: delete or update the rows that point to a row in the same [transaction](../koapp-services/#transactions).

## Indexes and unique lists

An index makes a query fast that filters or sorts by the fields of the index. Without one, the database reads each row of the table. A table of some hundred rows needs none. The `id` field always has an index.

```ts
const invoice = table("Invoice", { /* the fields */ }, {
  indexes: [
    ["customerId", "dueAt desc"],
    { on: ["dueAt"], where: "status = 'open'" },
  ],
  unique: [["number"]],
});
```

`indexes` is a list. Each entry is one index:

- TypeScript checks the field names in both lists. If you keep the options in a variable, write `as const` after the object.
- A list of field names makes an index on those fields, in that order. `["customerId", "dueAt desc"]` serves `WHERE "customerId" = $1 ORDER BY "dueAt" DESC`. Add ` desc` to a name for the reverse order.
- The form `{ on: [...], where: "..." }` makes an index of only the rows for which the condition is true. It is small when most queries want few rows, such as the open invoices.

`unique` is a list of the same form. Each entry names fields whose values, together, must not occur in two rows. `[["number"]]` means that no two invoices have the same number. An `INSERT` or `UPDATE` that would make a second such row fails with the kind `conflict`. With the form `{ on: [...], where: "..." }`, the rule applies only to the rows for which the condition is true.

Both lists are optional. Prefer few indexes that fit your queries. Each index makes each write to the table a little slower.

## Change the indexes

The two lists are the complete state that you want. To change the indexes, edit the lists and save the file: the dashboard adds each new entry and drops each index that is no longer in a list. The rows stay. A new `unique` entry is refused if the table already has two rows with the same values.

## Change the fields of a table

The title, the description and the [indexes](#change-the-indexes) of a table change when you save the service file. A change of the fields needs one more step, because the rows must go into the new form. A service whose table is different from the stored one does not start: it waits, the data is as before, and the other services run.

This example gives the todo items of the [tutorial](../koapp-data-tutorial/) a priority.

1. **Change the service file.** Add `priority: int()` to the table, give the field a value in the `INSERT` of the tool `add`, and save. The dashboard shows the failure of the service:

   ```text
   Table "Todo": table "todo.Todo" exists: field "priority" is new. Write the SQL and run koapp migrate.
   ```

2. **Write the SQL that fills the new table from the old one**, in a file outside `.koapp`, for example `priority.sql`. The old table has its usual name, and the new one is `new."todo.Todo"`:

   ```sql
   INSERT INTO new."todo.Todo" (id, title, done, "dueTo", "eventId", priority)
   SELECT id, title, done, "dueTo", "eventId", 2 FROM "todo.Todo";
   ```

   Name the columns in the `INSERT`, and copy each row with its `id`, so that the references to it stay.

3. **Try it.** This does the complete change and takes it back:

   ```sh
   koapp migrate priority.sql --check
   ```

   ```text
   Check only: nothing was changed. The migration would do this:
   todo.Todo: 2 rows, 2 copied
   ```

4. **Run it.** Run the command in a pane of the ko session of the dashboard, in the project directory:

   ```sh
   koapp migrate priority.sql
   ```

   ```text
   todo.Todo: 2 rows, 2 copied
   Backup: /Users/you/planner/.koapp/backups/db-20261231T173749.325064Z.sqlite
   ```

   Before the change, the command copies the database to `.koapp/backups/`. The service starts again by itself, and the pages get the new rows.

5. **Check the users of the table.** Run `koapp check` for each app, and look at the result with `koapp query`.

All changed tables of all services go in one command, and in one file. If a part fails, all is as before.

Other changes use the same steps:

- **Remove a field:** leave it out of both lists of columns.
- **Rename a field:** `INSERT INTO new."todo.Todo" (id, name) SELECT id, title FROM "todo.Todo"`.
- **Another type or rule:** convert the value in the `SELECT`, for example `iif(done, 'done', 'open')`, `CAST(count AS TEXT)` or `ifnull(note, '')`. The dashboard checks each new row against the new schema.
- **Rename a table:** give the table its new name in the service file and save. The service starts and makes the new table, empty; the command fills it. An id starts with the name of its table, so change the prefix, also in the fields of other tables that refer to these rows:

  ```sql
  INSERT INTO new."todo.Task" (id, title)
  SELECT 'task_' || substr(id, 6), title FROM "todo.Todo";
  ```

  ```sh
  koapp migrate task.sql --drop todo.Todo
  ```

  ```text
  todo.Task: new, 2 rows
  todo.Todo: dropped, 2 rows
  Backup: /Users/you/planner/.koapp/backups/db-20261231T174558.437018Z.sqlite
  ```

- **Split a table:** declare the new table, and write one `INSERT` into it. Write one into the old table only if its fields change too.
- **Drop a table:** remove it from the service file, then run `koapp migrate --drop todo.Todo`, which prints `todo.Todo: dropped, 2 rows` and the path of a backup. A table that no file declares stays with its rows, and you can read it, until you drop it.
- **Start a table again without its rows:** a changed table that had rows and keeps none of their ids is refused with `table "todo.Todo" would keep none of its 2 rows`, so that a forgotten `INSERT` or a forgotten `id` loses nothing. If you want this, add `--empty todo.Todo`.

Before you remove or rename a field or a table, search `.koapp` for its users: the name of the table, and the name of its service in `client<typeof todo>("todo")`. [Implementation details](../koapp-implementation/#a-change-of-fields) tells how to go back to a backup, and what the command does while it runs.
