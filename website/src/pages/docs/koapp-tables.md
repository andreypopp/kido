---
layout: ../../layouts/Docs.astro
title: Tables
group: 'koapp: data'
order: 3
---

A service keeps its data in tables. You declare a table in the [service file](../koapp-services/#a-service-file) with a schema, and the dashboard makes the table in `.koapp/db` when it loads the service. You do not write `CREATE TABLE`.

```ts
// .koapp/services/billing.ts
import { arr, bool, id, int, nullable, num, obj, oneOf, opt, service, str, tool } from "ko:app/data";

const invoice = obj({
  id: id("Invoice"),
  number: int({ minimum: 1 }),
  customerId: id("Customer"),
  status: oneOf(["open", "paid", "void"]),
  total: num({ minimum: 0 }),
  dueAt: str({ format: "date-time" }),
  paid: bool(),
  note: opt(str({ maxLength: 2000 })),
  paidAt: nullable(str({ format: "date-time" })),
});

export default service("billing", {
  tables: {
    Invoice: {
      schema: invoice,
      indexes: [
        ["customerId", "dueAt desc"],
        { on: ["dueAt"], where: "status = 'open'" },
      ],
      unique: [["number"]],
    },
  },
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

The key in `tables` is the name of the table, here `Invoice`. It is the same name that `id("Invoice")` takes. A table without indexes can give only its schema: `tables: { Invoice: invoice }`. With the long form, the entry has only the keys `schema`, `indexes` and `unique`. Another key is an error. In SQL, the table has the name of the service, a period, and this name: `"billing.Invoice"`. Write it in double quotes. SQL does not tell a capital letter from a small one in a name, so `"billing.invoice"` is the same table, and a service cannot have two tables whose names differ only in this.

A table name and a field name start with a letter or `_` and have only letters, digits and `_`, 63 characters at most. A table has 128 fields at most.

## Field types

The schema of a table is one `obj({ ... })`. Each key is a field. A field holds one simple value, or a [list or an object](#lists-and-objects):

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

The dashboard applies these rules at each `INSERT` and `UPDATE`, from each service, page and agent. A value that breaks a rule fails the statement with an error of the kind `conflict`. The message names the table and the field. A rule in the table is thus stronger than a check in one tool.

Some limits of the types:

- An integer must be between -9007199254740991 and 9007199254740991, the integers that a JavaScript number holds exactly.
- A number must be finite: no `NaN` and no `Infinity`.
- `pattern` takes only `"\\S"`, which means "has a character that is not a space". Other regular expressions are not available in a table. They work in the `input` and `output` of a tool.

Each schema function also takes `title` and `description`. They are for people and agents and they are the only parts of a table that you can change later.

## Lists and objects

A field can also hold a list or an object, with `arr()` and `obj()`:

```ts
// .koapp/services/contacts.ts
import { arr, id, map, nullable, obj, opt, service, str, tool, type Static } from "ko:app/data";

const person = obj({
  id: id("Person"),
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

export default service("contacts", { tables: { Person: person }, tools });
```

- **`tags`** is a list of strings, with 20 items at most.
- **`address`** is an object with the keys `city` and `zip`, and it can be `null`. The key `lines` can be absent.
- **`phones`** is an object with free keys and one type for all values: `map(str())` accepts `{ home: "031 111", work: "031 222" }`. Use `map` when you do not know the keys before.
- **`extra`** is an object with free keys and free values: `{ open: true }` permits keys that the schema does not name, with each JSON value.
- Lists and objects can be inside each other, to 64 levels.

You write such a field as a list or an object in a parameter, and you get it back as one. [SQL and live queries](../koapp-sql/#lists-and-objects) shows how to read and search it.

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

The dashboard refuses these when it loads the service, and the **Services** view shows the error with the path, such as `Field "address.lines": keyword "uniqueItems" is not supported.`:

- `uniqueItems` of `arr()`;
- a `pattern` other than `"\\S"`, as in a simple field;
- `union()` of different types. `oneOf` of fixed values and `nullable()` are possible.

A value can be nested to 127 levels. The definition of one table can have 1 MiB.

As with all fields, you cannot change the schema of a list or an object after the table exists. An open object, or `opt()` keys, give you room for later.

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

SQL has only one empty value, `NULL`, and a row that you read has `null` for it, also for a field with `opt()`. A tool can still use the schema of the table as its `output`: koapp drops a `null` under an `opt()` key from the result of a tool. A page that reads the row with `execute` gets `null`.

Thus `nullable()` says better what a table field holds. Use it for a table field that can be empty, as the tutorial does for `dueTo`.

## Row ids

Each table has the field `id`, and you declare it as `id: id("Invoice")`, with the name of the table. The dashboard refuses a table without it, or with another form of `id`.

A row id is the table name in small letters, `_`, and 20 characters:

```
invoice_01jgc3k9x2v7m4q8t5wz
todo_01jgc3k9x2v7m4q8t5wz
```

- You do not set the id. An `INSERT` without `id` gets a new one. Use `RETURNING id` to read it.
- The ids of one table sort in the order in which the rows were made. `ORDER BY id` is thus "the oldest first".
- The prefix tells you the table. An id of one table is refused in the `id` field of another table.
- An id shows when its row was made. If that must stay private, add a field `str({ format: "uuid" })` and fill it with `gen_random_uuid()` in SQL, and show that one.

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
indexes: [
  ["customerId", "dueAt desc"],
  { on: ["dueAt"], where: "status = 'open'" },
],
unique: [["number"]],
```

`indexes` is a list. Each entry is one index:

- A list of field names makes an index on those fields, in that order. `["customerId", "dueAt desc"]` serves `WHERE "customerId" = $1 ORDER BY "dueAt" DESC`. Add ` desc` to a name for the reverse order.
- The form `{ on: [...], where: "..." }` makes an index of only the rows for which the condition is true. It is small when most queries want few rows, such as the open invoices.

`unique` is a list of the same form. Each entry names fields whose values, together, must not occur in two rows. `[["number"]]` means that no two invoices have the same number. An `INSERT` or `UPDATE` that would make a second such row fails with the kind `conflict`. With the form `{ on: [...], where: "..." }`, the rule applies only to the rows for which the condition is true.

Both lists are optional. These are errors, which the **Services** view shows:

- a name that is not a field of the table,
- a field two times in one entry, or the same entry two times,
- a `where` that is not a condition on the fields of this table.

A `where` condition is SQL. It can compare fields with fixed values and use the plain functions of SQLite. It cannot use parameters, subqueries, other tables, the date functions, `to_timestamp` or `to_uuid`.

Prefer few indexes that fit your queries. Each index makes each write to the table a little slower.

## Change the indexes

The two lists are the complete state that you want. To change the indexes, edit the lists and save the file. When the dashboard loads the service, it makes the table agree with them, before the service is ready:

- An entry that is new in a list becomes a new index.
- An entry that you removed from a list is dropped. The rows stay; only the index goes. A table for which you remove both lists loses all its indexes.
- A new entry in `unique` is refused if the table already has two rows with the same values. Nothing changes then, the service does not start, and the **Services** view shows the error. Correct the rows, or remove the entry, and save again.

The order of the entries in a list has no meaning.

While the dashboard changes the indexes of a table, all writes of all apps wait. On a large table this can take some seconds, and the **Services** view shows the step. After the change, each live query sends its result again.

## What you cannot change yet

After the dashboard made a table, its fields are fixed. You cannot:

- add or remove a field,
- change the type of a field, or make it optional,
- change a rule such as `minLength`, `maximum` or `format`,
- give the table another name, or remove the table.

If the schema in the file is different from the table, the service does not load, and the **Services** view shows a failure. Only `title` and `description` can change.

Thus plan the fields before the first start. The tutorial puts the field `eventId` into its table some steps before it uses it, for this reason.

While you develop, and the data has no value, you can start again from nothing: stop the dashboard, delete `.koapp/db`, `.koapp/db-wal` and `.koapp/db-shm`, and start the dashboard. This deletes the data of all services of the project.

To change a table whose data you must keep, declare a new table with a new name beside the old one, and copy the rows with one `INSERT … SELECT` statement in a tool.
