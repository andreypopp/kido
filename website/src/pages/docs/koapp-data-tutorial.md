---
layout: ../../layouts/Docs.astro
title: Your first data app
group: 'koapp: data'
order: 1
---

In this tutorial you build a todo app with koapp. You write a service that keeps the todo items in a table, and a page that shows a list which updates by itself. Then you add a calendar service and save a todo item and its calendar event together, in one transaction.

You need [Kido.app](../), [koapp](../koapp-getting-started/#install) and a little TypeScript and SQL. Each step ends with something that you can see.

## 1. Make the project

A project is a directory with a `.koapp` directory in it. Make the two parts that hold your code:

```sh
mkdir -p ~/planner/.koapp/services ~/planner/.koapp/apps
cd ~/planner
```

## 2. Write a service

A **service** is one TypeScript file in `.koapp/services`. It has a name, it owns tables, and it has **tools**. A tool is a function with a description, a schema for its arguments and a schema for its result. Pages, other services and agents call it by its name, here `todo.add` and `todo.list`.

Make the file `.koapp/services/todo.ts`:

```ts
// .koapp/services/todo.ts
import { arr, bool, id, nullable, obj, opt, service, str, tool, type Static } from "ko:app/data";

// The fields of one row of the table Todo.
const title = str({ minLength: 1, pattern: "\\S" });
const todo = obj({
  id: id("Todo"),
  title,
  dueTo: nullable(str({ format: "date-time" })),
  done: bool(),
  eventId: nullable(id("Event")),
});
type Todo = Static<typeof todo>;

const columns = `id, title, "dueTo", done, "eventId"`;

const tools = {
  add: tool({
    description: "Add a todo item.",
    input: obj({ title, dueTo: opt(str({ format: "date-time" })) }),
    output: todo,
    async run(args, ctx) {
      const { rows } = await ctx.execute<Todo>(
        `INSERT INTO "todo.Todo" (title, "dueTo", done)
           VALUES ($1, to_timestamp($2), false)
           RETURNING ${columns}`,
        [args.title, args.dueTo ?? null],
      );
      if (!rows[0]) throw new Error("The insert did not return a todo item.");
      return rows[0];
    },
  }),
  list: tool({
    description: "List all todo items. Open items come first.",
    input: obj({}),
    output: arr(todo),
    async run(_args, ctx) {
      const { rows } = await ctx.execute<Todo>(
        `SELECT ${columns} FROM "todo.Todo" ORDER BY done, "dueTo" NULLS LAST, id`,
      );
      return rows;
    },
  }),
};

export default service("todo", {
  title: "Todo",
  description: "Add, list and complete todo items.",
  tables: { Todo: { schema: todo, indexes: [["done", "dueTo"]] } },
  tools,
});
```

Some points about this file:

- `obj`, `str`, `bool` and the others make a **schema**: a description of a value that koapp checks when the program runs and that TypeScript reads as a type. `Static<typeof todo>` is that type.
- The table `Todo` of the service `todo` has the name `"todo.Todo"` in SQL: the service name, a period, and the table name as you declared it. The double quotes are necessary because of the period.
- `id("Todo")` is the id of a row. You do not set it in the `INSERT`: the dashboard gives each new row an id such as `todo_01jgc3k9x2v7m4q8t5wz`.
- `console.log` in a tool writes to the log of the service, which the **Services** view shows.
- `$1` and `$2` are parameters. Their values are in the array after the SQL text. Never put a value from a user into the SQL text itself.
- `to_timestamp` writes each date in the same form, so that `ORDER BY "dueTo"` sorts by time. [SQL and live queries](../koapp-sql/#dates-and-times) explains it.
- `tables` gives the table `Todo` its schema and one index, for the order of the list. [Tables](../koapp-tables/#indexes-and-unique-lists) explains indexes.
- The field `eventId` is not used yet. It is here now because you cannot change the fields of a table after the dashboard made it. Step 7 uses the field.

## 3. Start the dashboard

In a terminal pane of Kido.app, in `~/planner`, run:

```sh
koapp dashboard
```

The terminal asks if you trust this directory, because the service runs as your user. Type `o` and press Return to start once. [Dashboard](../koapp-dashboard/#the-approval-question) explains the answers.

The dashboard shows in the pane. Select **Services ›**. You see the service `todo` with its tools `todo.add` and `todo.list`. If the list shows a failure for `todo.ts`, read its reason, correct the file and save it. The dashboard loads the file again when you save it.

The dashboard made the file `.koapp/db`, which holds the table, and `.koapp/.gitignore`, which keeps the data out of git.

## 4. Write a page

An **app** is a page in `.koapp/apps`. The page imports `ko:app/data` to call tools and to read data. Open a second terminal pane, and make the file `.koapp/apps/todos.ts`:

```ts
// .koapp/apps/todos.ts
import { client } from "ko:app/data";
import type todo from "../services/todo.ts";

const todos = client<typeof todo>("todo");

document.body.innerHTML = `
  <main style="font: 14px system-ui; max-width: 480px; margin: 24px">
    <h1>Todos</h1>
    <form>
      <input name="title" placeholder="What to do" required>
      <button>Add</button>
    </form>
    <p id="error" style="color: #c33"></p>
    <ul style="list-style: none; padding: 0"></ul>
  </main>`;
const form = document.querySelector("form")!;
const list = document.querySelector("ul")!;
const error = document.querySelector("#error")!;

async function attempt(work: () => Promise<unknown>) {
  error.textContent = "";
  try {
    await work();
  } catch (e) {
    error.textContent = String(e);
  }
}

async function show() {
  const rows = await todos.list();
  list.replaceChildren(...rows.map(row => {
    const item = document.createElement("li");
    item.textContent = row.title;
    return item;
  }));
}

form.onsubmit = event => {
  event.preventDefault();
  const data = new FormData(form);
  void attempt(async () => {
    await todos.add({ title: String(data.get("title")) });
    form.reset();
    await show();
  });
};

void attempt(show);
```

`client<typeof todo>("todo")` gives an object with one method for each tool of the service `todo`. The import of the service file is a type import (`import type`): the page gets the types of the arguments and results, and none of the service's code. TypeScript also checks the name: `client<typeof todo>("calendar")` is an error.

Check the types of the page and of the service that it imports:

```sh
koapp check .koapp/apps/todos.ts
```

Go to the pane of the dashboard and select **‹ Apps**. After a moment the view has the tile `todos`; you do not have to start the dashboard again. Select the tile. The app opens in a new tab. Add an item: it shows in the list.

## 5. Make the list live

The page asks for the list again after each change that it makes itself. It does not see a change that another page, a service or an agent makes. A **live query** solves this: the page gives a `SELECT` statement to `watch`, and gets the complete result again each time it changes.

In `.koapp/apps/todos.ts`, change the import and replace the function `show` and the last line:

```ts
import { client, watch } from "ko:app/data";

type Row = { id: string; title: string; dueTo: string | null; done: boolean };

async function show() {
  const rows = watch<Row>(
    `SELECT id, title, "dueTo", done FROM "todo.Todo" ORDER BY done, "dueTo" NULLS LAST, id`,
  );
  for await (const items of rows) {
    list.replaceChildren(...items.map(row => {
      const item = document.createElement("li");
      item.textContent = row.title;
      return item;
    }));
  }
}

void attempt(show);
```

Remove `await show();` from `form.onsubmit`. The loop gets the first result at once, also when the table is empty. Then it waits, and runs again each time the result is different.

Reload the app. Open the same tile a second time from the dashboard, add an item in one tab and look at the other: both lists show it.

## 6. Add a tool that changes a row

Add the tool `complete` to the `tools` object in `.koapp/services/todo.ts`, after `list`:

```ts
  complete: tool({
    description: "Mark a todo item as complete.",
    input: obj({ id: id("Todo") }),
    output: todo,
    async run(args, ctx) {
      const { rows } = await ctx.execute<Todo>(
        `UPDATE "todo.Todo" SET done = true WHERE id = $1 RETURNING ${columns}`,
        [args.id],
      );
      if (!rows[0]) throw new Error("Todo item not found.");
      return rows[0];
    },
  }),
```

Save the file. The dashboard loads the service again, and **Services** shows three tools.

In the page, show a checkbox for each row. Replace the body of the `for await` loop:

```ts
    list.replaceChildren(...items.map(row => {
      const item = document.createElement("li");
      const label = document.createElement("label");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = row.done;
      box.disabled = row.done;
      box.onchange = () => void attempt(() => todos.complete({ id: row.id }));
      label.append(box, ` ${row.title}${row.dueTo ? ` (due ${new Date(row.dueTo).toLocaleString()})` : ""}`);
      item.append(label);
      return item;
    }));
```

Reload the app and select a checkbox. The page does not change the list itself: the tool changes the row, and the live query gives the new list to each open page.

## 7. A second service and one transaction

Now a todo item with a date also gets an event in a calendar. The calendar is a second service with its own table. Make `.koapp/services/calendar.ts`:

```ts
// .koapp/services/calendar.ts
import { arr, id, obj, service, str, tool, type Static } from "ko:app/data";

const fields = {
  title: str({ minLength: 1, pattern: "\\S" }),
  startsAt: str({ format: "date-time" }),
};
const event = obj({ id: id("Event"), ...fields });
type Event = Static<typeof event>;

const tools = {
  schedule: tool({
    description: "Schedule an event in the calendar.",
    input: obj(fields),
    output: event,
    async run(args, ctx) {
      const { rows } = await ctx.execute<Event>(
        `INSERT INTO "calendar.Event" (title, "startsAt")
           VALUES ($1, to_timestamp($2))
           RETURNING id, title, "startsAt"`,
        [args.title, args.startsAt],
      );
      if (!rows[0]) throw new Error("The insert did not return an event.");
      return rows[0];
    },
  }),
  list: tool({
    description: "List all events in time order.",
    input: obj({}),
    output: arr(event),
    async run(_args, ctx) {
      const { rows } = await ctx.execute<Event>(
        `SELECT id, title, "startsAt" FROM "calendar.Event" ORDER BY "startsAt", id`,
      );
      return rows;
    },
  }),
};

export default service("calendar", {
  title: "Calendar",
  description: "Schedule and list events.",
  tables: { Event: { schema: event, indexes: [["startsAt"]] } },
  tools,
});
```

When you save the file, the dashboard starts the new service. You do not have to start the dashboard again for a service.

The tool `todo.add` must now do two things: schedule the event and insert the todo item. If the second one fails, the event must not stay in the calendar. A **transaction** gives you this: all changes in it are saved together, or none is saved.

In `.koapp/services/todo.ts`, import the type of the calendar service and replace the tool `add`:

```ts
import type calendar from "./calendar.ts";
```

```ts
  add: tool({
    description: "Add a todo item. Schedule an event if the item has a due date.",
    input: obj({ title, dueTo: opt(str({ format: "date-time" })) }),
    output: todo,
    async run(args, ctx) {
      return ctx.transact(async tx => {
        let eventId: string | null = null;
        if (args.dueTo !== undefined) {
          const event = await tx.client<typeof calendar>("calendar")
            .schedule({ title: args.title, startsAt: args.dueTo });
          eventId = event.id;
        }
        const { rows } = await tx.execute<Todo>(
          `INSERT INTO "todo.Todo" (title, "dueTo", done, "eventId")
             VALUES ($1, to_timestamp($2), false, $3)
             RETURNING ${columns}`,
          [args.title, args.dueTo ?? null, eventId],
        );
        if (!rows[0]) throw new Error("The insert did not return a todo item.");
        return rows[0];
      });
    },
  }),
```

`ctx.transact` runs the function that you give it and commits when the function returns. Inside the function, use `tx` for each operation: `tx.execute` for SQL and `tx.client` or `tx.call` for tools. The call of `calendar.schedule` through `tx` is a part of the same transaction, although another service does the insert. If the function throws, nothing is saved, in neither table.

## 8. Show the date and the calendar

In the page, add a checkbox to the form, send a date with the item, and show the events with a second live query. Add this line to the form in the HTML text, before the button:

```html
<label><input name="due" type="checkbox"> Tomorrow, on the calendar</label>
```

Add `<h2>Calendar</h2><ol></ol>` after the `<ul>` element in the HTML text. Then replace `form.onsubmit` and add the second query:

```ts
form.onsubmit = event => {
  event.preventDefault();
  const data = new FormData(form);
  const dueTo = data.has("due") ? new Date(Date.now() + 86_400_000).toISOString() : undefined;
  void attempt(async () => {
    await todos.add({ title: String(data.get("title")), dueTo });
    form.reset();
  });
};

const events = document.querySelector("ol")!;

async function showEvents() {
  const rows = watch<{ title: string; startsAt: string }>(
    `SELECT title, "startsAt" FROM "calendar.Event" ORDER BY "startsAt", id`,
  );
  for await (const items of rows) {
    events.replaceChildren(...items.map(row => {
      const item = document.createElement("li");
      item.textContent = `${new Date(row.startsAt).toLocaleString()}: ${row.title}`;
      return item;
    }));
  }
}

void attempt(showEvents);
```

Reload the app. Add an item with the checkbox selected. The item shows in the list with its date, and the event shows in the calendar. Both live queries got the change at the commit of the one transaction.

Now see what the transaction does when a step fails. In `todo.ts`, add the line `throw new Error("Stop.");` before the `return rows[0];` of `add`, and save. Add one more item with the checkbox selected. The page shows the error `Stop.`: the message of an error that a tool throws goes to its caller. The list has no new item and the calendar has no new event, although `calendar.schedule` ran without an error. Remove the line again.

## The complete files

`.koapp/services/calendar.ts` is as in step 7. These are the other two files after the last step.

```ts
// .koapp/services/todo.ts
import { arr, bool, id, nullable, obj, opt, service, str, tool, type Static } from "ko:app/data";
import type calendar from "./calendar.ts";

const title = str({ minLength: 1, pattern: "\\S" });
const todo = obj({
  id: id("Todo"),
  title,
  dueTo: nullable(str({ format: "date-time" })),
  done: bool(),
  eventId: nullable(id("Event")),
});
type Todo = Static<typeof todo>;

const columns = `id, title, "dueTo", done, "eventId"`;

const tools = {
  add: tool({
    description: "Add a todo item. Schedule an event if the item has a due date.",
    input: obj({ title, dueTo: opt(str({ format: "date-time" })) }),
    output: todo,
    async run(args, ctx) {
      return ctx.transact(async tx => {
        let eventId: string | null = null;
        if (args.dueTo !== undefined) {
          const event = await tx.client<typeof calendar>("calendar")
            .schedule({ title: args.title, startsAt: args.dueTo });
          eventId = event.id;
        }
        const { rows } = await tx.execute<Todo>(
          `INSERT INTO "todo.Todo" (title, "dueTo", done, "eventId")
             VALUES ($1, to_timestamp($2), false, $3)
             RETURNING ${columns}`,
          [args.title, args.dueTo ?? null, eventId],
        );
        if (!rows[0]) throw new Error("The insert did not return a todo item.");
        return rows[0];
      });
    },
  }),
  list: tool({
    description: "List all todo items. Open items come first.",
    input: obj({}),
    output: arr(todo),
    async run(_args, ctx) {
      const { rows } = await ctx.execute<Todo>(
        `SELECT ${columns} FROM "todo.Todo" ORDER BY done, "dueTo" NULLS LAST, id`,
      );
      return rows;
    },
  }),
  complete: tool({
    description: "Mark a todo item as complete.",
    input: obj({ id: id("Todo") }),
    output: todo,
    async run(args, ctx) {
      const { rows } = await ctx.execute<Todo>(
        `UPDATE "todo.Todo" SET done = true WHERE id = $1 RETURNING ${columns}`,
        [args.id],
      );
      if (!rows[0]) throw new Error("Todo item not found.");
      return rows[0];
    },
  }),
};

export default service("todo", {
  title: "Todo",
  description: "Add, list and complete todo items.",
  tables: { Todo: { schema: todo, indexes: [["done", "dueTo"]] } },
  tools,
});
```

```ts
// .koapp/apps/todos.ts
import { client, watch } from "ko:app/data";
import type todo from "../services/todo.ts";

type Row = { id: string; title: string; dueTo: string | null; done: boolean };

const todos = client<typeof todo>("todo");

document.body.innerHTML = `
  <main style="font: 14px system-ui; max-width: 480px; margin: 24px">
    <h1>Todos</h1>
    <form>
      <input name="title" placeholder="What to do" required>
      <label><input name="due" type="checkbox"> Tomorrow, on the calendar</label>
      <button>Add</button>
    </form>
    <p id="error" style="color: #c33"></p>
    <ul style="list-style: none; padding: 0"></ul>
    <h2>Calendar</h2><ol></ol>
  </main>`;
const form = document.querySelector("form")!;
const list = document.querySelector("ul")!;
const events = document.querySelector("ol")!;
const error = document.querySelector("#error")!;

async function attempt(work: () => Promise<unknown>) {
  error.textContent = "";
  try {
    await work();
  } catch (e) {
    error.textContent = String(e);
  }
}

form.onsubmit = event => {
  event.preventDefault();
  const data = new FormData(form);
  const dueTo = data.has("due") ? new Date(Date.now() + 86_400_000).toISOString() : undefined;
  void attempt(async () => {
    await todos.add({ title: String(data.get("title")), dueTo });
    form.reset();
  });
};

async function show() {
  const rows = watch<Row>(
    `SELECT id, title, "dueTo", done FROM "todo.Todo" ORDER BY done, "dueTo" NULLS LAST, id`,
  );
  for await (const items of rows) {
    list.replaceChildren(...items.map(row => {
      const item = document.createElement("li");
      const label = document.createElement("label");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = row.done;
      box.disabled = row.done;
      box.onchange = () => void attempt(() => todos.complete({ id: row.id }));
      label.append(box, ` ${row.title}${row.dueTo ? ` (due ${new Date(row.dueTo).toLocaleString()})` : ""}`);
      item.append(label);
      return item;
    }));
  }
}

async function showEvents() {
  const rows = watch<{ title: string; startsAt: string }>(
    `SELECT title, "startsAt" FROM "calendar.Event" ORDER BY "startsAt", id`,
  );
  for await (const items of rows) {
    events.replaceChildren(...items.map(row => {
      const item = document.createElement("li");
      item.textContent = `${new Date(row.startsAt).toLocaleString()}: ${row.title}`;
      return item;
    }));
  }
}

void attempt(show);
void attempt(showEvents);
```

## Where to go next

- [Services and tools](../koapp-services/): schemas, the context of a tool, transactions and errors.
- [Tables](../koapp-tables/): field types, lists and objects in a field, row ids and indexes.
- [SQL and live queries](../koapp-sql/): which SQL you can use, and what makes a live query fast.
- [Data in pages](../koapp-data-pages/): all that a page can do with `ko:app/data`.
- [Data from a terminal](../koapp-data-commands/): look at the data and call the tools with commands such as `koapp query`.
- [Agents](../koapp-agents/): let an agent call your tools and read your data.
