# Services and tables

Services are in `.koapp/services`, one file each, and the apps of the
dashboard in `.koapp/apps` (`NAME.ts` or `NAME/page.ts`). `koapp dashboard`
in the project runs them; it starts a service again when its file changes,
and shows its errors. The output of `console` of a service is in
`.koapp/logs/services.log`. The look of a page: [APPS.md](APPS.md).

## A service

```ts
// .koapp/services/todo.ts
import { arr, bool, id, obj, opt, service, str, table, tool, type Static } from "ko:app/data";

const list = table("List", { name: str({ minLength: 1 }) }, { unique: [["name"]] });
const todo = table("Todo", {
  title: str({ minLength: 1 }),
  done: bool(),
  list: id("List"),
  tags: arr(str()),
  note: opt(str()),
}, { indexes: [["list", "done"]] });
type Todo = Static<typeof todo>;

const add = tool({
  description: "Add a todo to a list, which is made if it does not exist.",
  input: obj({ list: str(), title: str(), tags: opt(arr(str())) }),
  output: todo,
  async run(args, ctx) {
    return ctx.transact(async tx => {
      await tx.execute('INSERT INTO "todo.List" (name) VALUES ($1) ON CONFLICT DO NOTHING', [args.list]);
      const { rows } = await tx.execute<Todo>(
        `INSERT INTO "todo.Todo" (title, done, list, tags)
         SELECT $1, FALSE, id, $2 FROM "todo.List" WHERE name = $3 RETURNING *`,
        [args.title, args.tags ?? [], args.list]);
      return rows[0]!;
    });
  },
});

const open = tool({
  description: "List the open todos with a tag.",
  input: obj({ tag: str() }),
  output: arr(todo),
  async run(args, ctx) {
    return (await ctx.execute<Todo>(
      `SELECT * FROM "todo.Todo" t WHERE NOT done
       AND EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = $1) ORDER BY id`,
      [args.tag])).rows;
  },
});

export default service("todo", {
  title: "Todo",
  description: "Lists of things to do.",
  tables: [list, todo],
  tools: { add, open },
});
```

- **Field types:** `str`, `int`, `num`, `bool`, `id("Table")`,
  `oneOf(["a", "b"])`, and `arr`, `obj`, `map` for lists and objects.
  `opt(x)` may be missing and `nullable(x)` may be null.
- **Ids:** `table()` adds `id`, such as `todo_01jgc3k9x2v7m4q8t5wz`: the
  name of the table in lower case, `_`, 20 characters. An `INSERT` without
  `id` gets one; ids sort by the time of creation. `id("List")` is a
  reference. SQL does not check that the row exists.
- **Indexes:** `indexes` and `unique` are lists of field lists, each name
  with an optional ` desc`; `{ on: ["title"], where: "done = 0" }` covers
  some rows. They are the complete set of the table.
- `start(service, signal)` of `service()` is optional; see the guide.

## A table of files or other outside data

When the data has a home already, such as files that the user also edits,
give the table a `source`. Readers see a normal table.

```ts
const link = table("Link", { id: str({ minLength: 1 }), title: str() }, {
  source: {
    async start(rows, signal) {
      const events = on(watch(directory, { signal }), "change", { signal }); // watch first
      await rows.replace(await read());          // the complete set: other rows are deleted
      for await (const _ of events) await rows.replace(await read());   // one after the other
    },
    async write(changes) {                       // optional: without it SQL cannot write
      for (const { before, after } of changes) { /* no before: insert; no after: delete */ }
    },
  },
});
```

- Copy from `examples/notes/notes.ts` beside the guide (`koapp --help`
  prints its path), and read "Keep the rows of a table outside the
  database" there before you write one.
- Such a table can have its own `id`, a required `str()`. `rows.put` and
  `rows.delete` change single rows by `id`.
- `write` runs before the commit. It compares the outside with `before`
  and throws if it is different. It checks all entries before it changes
  something. A throw refuses the SQL with its message. It cannot use the
  database.
- A watcher can lose an event: read all again each minute, as the example
  does. An equal row is no change.
- Ask the user before a source writes files outside the project.
- A service with `node:` imports cannot give its type to a page: use SQL
  and `call` there.
- For a table that has rows: write them outside first, add `source`, then
  `koapp migrate --empty links.Link`.

## A function that SQL reads as a table

When the data is too large to copy, or each question has arguments, such as
a search, give the service a table function. Nothing is stored.

```ts
const commits = tableFunction({
  description: "The newest commits, of all authors or of one.",
  input: obj({ limit: int(), author: opt(str()) }),   // by position; opt ones last
  output: obj({ hash: str(), subject: str() }),
  async run({ limit, author }, { signal }) { return []; },   // the rows, checked against output
});
// service("git", { functions: { commits }, ... })
// SELECT subject FROM "git.commits"(20, $1) ORDER BY subject
```

- Read "Read the rows of a function with SQL" in the guide before you
  write one: it has a complete program.
- An argument is a text, a number or a boolean, and in SQL a value or a
  parameter, never a column.
- `run` cannot use the database or call a tool. A throw refuses the query.
- Read-only. The rows have no fixed order. `transact()` refuses a
  function: read before. When the service does not run, a query fails.
- A live query keeps the rows and does not call `run` again by itself.
  Call `service.changed("commits")` in `start`, such as from a timer, or
  `ctx.changed("commits")` in a tool, when the outside changed.
- No `koapp migrate`. The rows of one call can have 15.9 MiB.

## SQL

- Tables are `"service.Table"`, in double quotes. Parameters are `$1`, `$2`,
  never text joined into the SQL.
- Lists and objects are JSON text in their column and parameters are given
  as values. Read a part with `->>`, as `address ->> 'city'`, and the items
  of a list with `json_each`. In a JSON function, a list from a subquery needs
  `json(…)` around it: `json_object('items', json((SELECT json_group_array(…) …)))`.
- A write can end with `RETURNING`.
- `executeBatch([{ sql, params }, …])` runs several statements in one
  transaction. `transact(async tx => …)` also takes tool calls, and code
  between the statements. In it use only `tx`, await each operation, and do
  slow work before: it blocks all other writes.

## A page

```ts
// .koapp/apps/todos.ts
import { client, watch } from "ko:app/data";
import type todo from "../services/todo.ts";

const todos = client<typeof todo>("todo");
document.body.innerHTML = `<main><h1>Todos</h1>
  <form><label>What to do<input name="title" required></label><button>Add</button></form>
  <ul role="list" data-empty="Nothing to do."></ul></main>`;
const form = document.querySelector("form")!;
form.onsubmit = async event => {
  event.preventDefault();
  await todos.add({ list: "Home", title: String(new FormData(form).get("title")) });
  form.reset();
};
for await (const rows of watch<{ title: string }>('SELECT title FROM "todo.Todo" WHERE NOT done ORDER BY id')) {
  document.querySelector("ul")!.replaceChildren(...rows.map(row => {
    const item = document.createElement("li");
    item.textContent = row.title;
    return item;
  }));
}
```

A page also has `execute`, `executeBatch`, `transact`, `search`, `describe`,
`call`, `tables` and `describeTable`. It cannot publish tools or define
tables. `watch` gives all rows again after each change. Check a page, and
with it the types of the services that it imports, with
`koapp check .koapp/apps/todos.ts`. An error of the definitions of a
service shows only when the dashboard starts it.

## Commands

Run them in a pane of the ko session of `koapp dashboard`.

```sh
koapp search todo                       # tools and tables
koapp describe todo.Todo                # one tool or table
koapp query 'SELECT title FROM "todo.Todo" WHERE done = $1' false
koapp call todo.add '{"list":"Home","title":"Buy paint"}'
koapp watch 'SELECT title FROM "todo.Todo"'   # the changes
koapp migrate todo.sql                  # change stored tables
```

A parameter of `query` is JSON, so a text is `'"ana"'`. Do not repeat a
write whose outcome is unknown; read the data first.

## Change the fields of a table

The user says "Give the todos a priority".

1. Find who uses the table: search `.koapp` for `todo.Todo`, and for the
   service `todo`: `client<typeof todo>("todo")` and the calls of its tools.
   Fix these with the change. Queries of other programs and agents are not
   in the files; tell the user.
2. Add `priority: int()` to the table in the service file and save. The
   service fails with `field "priority" is new. Write the SQL and run koapp
   migrate.` It waits, and the data is as before. Give the new field a value
   in each `INSERT` of the service's own code too, else its tool fails after
   the migration with `NOT NULL constraint failed`.
3. Write the SQL outside `.koapp`, for example `priority.sql`. The old
   table has its name, the new one is `new."todo.Todo"`. Name the columns:
   they are stored in the order of their names.

   ```sql
   INSERT INTO new."todo.Todo" (id, title, done, list, tags, note, priority)
   SELECT id, title, done, list, tags, note, 2 FROM "todo.Todo";
   ```

4. `koapp migrate priority.sql --check` changes nothing and prints what
   would happen. Read the counts.
5. `koapp migrate priority.sql` prints the counts and the path of the
   backup. The service starts again by itself, and the pages get the new
   rows.
6. Check each app with `koapp check`, and the result with `koapp query`.

Other cases:

- **Remove a column:** leave it out of both lists.
- **Rename a column:** `(id, name) SELECT id, title FROM …`.
- **Another type or rule:** convert in the `SELECT`: `CAST(n AS TEXT)`,
  `iif(done, 'done', 'open')`, `ifnull(note, '')`.
- **Rename a table:** change the prefix of the ids, here `todo_` to
  `task_`, also in each column of other tables that refers to them:
  `INSERT INTO new."todo.Task" (id, …) SELECT 'task_' || substr(id, 6), …
  FROM "todo.Todo"`, run with `--drop todo.Todo`.
- **Split a table:** one `INSERT` into each new table, and into the old one
  only if its columns change.
- For a rename and a split, the service has already made the new table,
  empty. The command fills it. If the service has put rows into it, the
  command refuses.
- **Drop a table:** remove it from the file, then
  `koapp migrate --drop todo.Todo`. Without it the table stays, and can be
  read. Ask the user before you drop data.
- Copy each row with its `id`, or the references to it break. A changed
  table that keeps none of its ids is refused; `--empty todo.Todo` says
  that this is meant.

All changed tables of all services go in one command. A failed one leaves
all as before. Other writes wait while it runs. `--no-backup` skips the
backup. To restore one, put the earlier service files back, stop the
dashboard with Control-D in its pane, then `rm -f .koapp/db .koapp/db-wal .koapp/db-shm`, `cp
.koapp/backups/NAME.sqlite .koapp/db` and `chmod 600 .koapp/db`; later
writes are lost.
