# Webview apps

- [Setup](#setup)
- [What an app is](#what-an-app-is)
- [A walkthrough](#a-walkthrough)
- [The look of an app](#the-look-of-an-app)
- [Server functions](#server-functions)
- [The lifecycle](#the-lifecycle)
- [The sidebar](#the-sidebar)
- [Voice](#voice)
- [Files and packages](#files-and-packages)
- [Running, checking and building](#running-checking-and-building)

A webview app is a TypeScript program that runs in a browser-like runtime
within Kido.app.

An app renders directly inside a Kido.app pane and fully integrates into the
layout and the sidebar. It can also have server code, which runs in Node.

We provide an SDK to build webview apps:

- The `koapp` command-line tool, which builds, checks and runs apps
- The `ko:app` TypeScript module, which exposes the Kido.app webview runtime

## Setup

```sh
brew install andreypopp/tap/koapp
```

`koapp --version` prints the version, and `koapp --help` prints the
path of this guide as installed. The files that this guide names, such
as `build.ts` and `examples/shelf/`, are beside it.

In a checkout of the [repository](https://github.com/andreypopp/kido),
`koapp` is `webview/app/bin/koapp`, after one `npm ci` in
`webview/app`. `koapp dashboard` also needs `make build` and
`make -C webview/app dashboard`.

## What an app is

An app is a directory with these files:

- **The page.** One `.ts` or `.tsx` file is the entry. It runs in
  the pane's WebKit view, or in the browser. It has the DOM, and it
  cannot import `node:` modules.
- **Server modules.** A module whose first statement is the
  directive `"use server"` runs in Node. It has all of Node. A module
  that a server module imports also runs in Node.
- **An HTML file and CSS**, which are optional. The HTML file has the
  page's name: `page.html` for `page.ts`. It contains the two
  comments `<!-- style -->` and `<!-- script -->`; the build puts the
  styles and the script there. Without the file, the build uses a
  default document with one element, `<div id="root">`, and
  [Kido's look](#the-look-of-an-app), so a page needs no CSS. A page
  imports CSS of its own: `import "./page.css"`.

No configuration file exists, and an app needs no `package.json`.

**The title and the description.** Give each app a title and a short
description. The dashboard shows them. An app which is one file states
them in the file:

```ts
export const app = { title: "Todos", description: "Things to do, with due dates" };
```

Both keys are optional, and their values must be literal strings.
`koapp` reads them without a run of the file. An app which is a
directory with `page.ts` has `app.json` instead:

```json
{ "name": "Todos", "description": "Things to do, with due dates" }
```

`koapp check` reports a wrong key or value.

The page imports the functions of a server module and calls them:

```ts
// notes.ts
"use server";
import { readFile } from "node:fs/promises";

export async function read(path: string): Promise<{ text: string }> {
  return { text: await readFile(path, "utf8") };
}
```

```ts
// page.ts
import { read } from "./notes.ts";

const { text } = await read("/tmp/a.md");
```

The build does not put `notes.ts` into the page. It replaces the
module with stubs that send each call to the server. The function
body, and all that it imports, stay in Node.

Both sides import the runtime under the one name `ko:app`. The build
gives each side its own half:

- In the page, `ko:app` is `client.ts`: `url`, `onProgress`,
  `keepControlD`, `beforeStop`, `ko`, `RpcError`, `TransportError` and
  the types `Upload`, `RecordId`, `ShownRecord` and `Selection`.
- In a server module, `ko:app` is `app.ts`, which lists every name
  that server code can import.

`ko:app` is not an npm package. Only `koapp` resolves the name, so
an app installs nothing to use it.

`examples/shelf/` is a complete app that uses the `ko:app` API.

## A walkthrough

This section makes an app from nothing. Each step was checked with
`koapp check`.

**1. The page.** Make a directory with one file:

```ts
// hello/page.ts
document.body.innerHTML = `<main><h1>Hello</h1><p>Hello from the page</p></main>`;
```

Start it in watch mode:

```sh
koapp run hello/page.ts --ko-watch
```

In a shell of a Kido.app pane, the page shows over the terminal.
Outside a pane, `koapp` opens the page in your browser and prints its
URL. Edit the text and save: the page reloads.

**2. A server function.** Add a server module beside the page:

```ts
// hello/clock.ts
"use server";

export async function greet(from: string): Promise<{ text: string }> {
  return { text: `Hello, ${from}, from Node ${process.version}` };
}
```

Call it from the page:

```ts
// hello/page.ts
import { greet } from "./clock.ts";

document.body.innerHTML = `<main><h1>Hello</h1><p></p></main>`;
document.querySelector("p")!.textContent = (await greet("page")).text;
```

When you save, the watch restarts the server, because the server
code changed, and the page loads again.

**3. A stream.** An exported async generator is a stream. Add one to
`clock.ts`:

```ts
import { setTimeout as sleep } from "node:timers/promises";

export async function* ticks(ms: number, signal?: AbortSignal): AsyncGenerator<{ time: string }> {
  try {
    while (!signal?.aborted) {
      yield { time: new Date().toLocaleTimeString() };
      await sleep(ms, undefined, { signal });
    }
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
}
```

Read it in the page with `for await`. The page's own signal stops
the stream:

```ts
// hello/page.ts
import { greet, ticks } from "./clock.ts";

document.body.innerHTML = `<main><h1>Hello</h1><p></p></main>`;
document.querySelector("p")!.textContent = (await greet("page")).text;

const stop = new AbortController();
const clock = document.createElement("p");
const button = document.createElement("button");
button.textContent = "Stop";
button.onclick = () => stop.abort();
document.querySelector("main")!.append(clock, button);
for await (const { time } of ticks(1000, stop.signal)) clock.textContent = time;
clock.textContent += " (stopped)";
```

**4. An option.** `onInit` declares the app's command line and runs
at the start. Add this to `clock.ts`, and use `owner` in `greet`:

```ts
import { onInit } from "ko:app";

let owner = "nobody";

onInit({
  options: { owner: { type: "value", short: "o", value: "NAME", help: "The name in the greeting" } },
}, async args => {
  owner = args.owner ?? owner;
});
```

```sh
koapp run hello/page.ts --ko-watch --owner Ada
```

**5. Check and install.**

```sh
koapp check hello/page.ts
koapp build hello/page.ts --out ~/.local --name hello
hello --owner Ada
```

The last line needs `~/.local/bin` on `PATH`.

## The look of an app

An app with no HTML file of its own gets Kido's look: the colours and the
font size of the user's Kido.app theme, light and dark, and in a browser
the system colours. Write plain HTML and no CSS:

```ts
// notes/page.ts
document.body.innerHTML = `
  <main>
    <h1>Notes</h1>
    <form>
      <label>Title<input name="title" required></label>
      <button>Add</button>
      <button type="button">Clear</button>
    </form>
    <p role="alert"></p>
    <h2>Today</h2>
    <ul role="list" data-empty="No notes yet.">
      <li><span>Buy coffee beans</span><time>10:30</time></li>
    </ul>
  </main>`;
```

- Put the page in `<main>`: it has the side margin and a maximum width.
  Start with one `<h1>`: it is the title line.
- Use `<h2>` for a part, `<p>` for text, `<small>` or `<time>` for
  secondary text, `<s>` for something done.
- For a list of rows, write `<ul role="list">`. In a row, the first
  element takes the room and the next elements stand at the end. A list
  whose items start with `<label>` (a checkbox and a text) is a list of
  rows without the attribute. Another `<ul>` or `<ol>` is a text list.
- `data-empty="No items yet."` on an element shows the text while the
  element is empty: no child, and no space or line break either.
- In a form, write `<label>Name<input></label>`: the text stands above
  the field. The submit button is the main button; the other buttons are
  quiet.
- For numbers in a table, add `data-num` to the cell. A `<dl>` is two
  columns: the name, then the value.
- For an error, use `<p role="alert">`. It takes no room while it is
  empty.

### Your own CSS

Your CSS always wins over a rule of the look, also with a plain element
selector and without `!important`, because all its rules are in the layer
`ko-base`. Import a CSS file, or use a `style` attribute. Set the background
of the page on `:root`: on `body` it ends where the text ends.

Use these variables, so that your colours follow the theme. To change one
for the whole page, set it on `:root`:

| Variable | Use |
| --- | --- |
| `--bg`, `--fg` | The background and the text. |
| `--secondary` | Secondary text. |
| `--faint-text` | Fainter text, such as a placeholder. |
| `--line-color` | Lines and edges. |
| `--accent` | A filled button, a mark, the focus. |
| `--action` | Text that you can click. |
| `--error` | Text of an error. |
| `--code` | The font of code. |
| `--side` | The side margin of the page: 8px at 13px type. The dashboard's line above the app has the same left edge. |

A plain block element directly in `body`, such as `<h1>`, `<p>` or
`<form>`, gets the side margin too. A `div`, a `canvas` or the root element
of a framework in `body` gets no margin, so an app that fills its pane has
nothing to undo. With React, render a `<main>` into `#root`.

### No look

An app with its own HTML file (`page.html` for `page.ts`) gets none of
this: no rules and none of these variables. The page still gets the
`--ko-*` variables of the theme in Kido.app. `base.css`, beside this guide,
is the complete look.

## Write a dashboard service

A service is a file in `.koapp/services` with one default export:

```ts
// .koapp/services/todo.ts
import { arr, bool, obj, service, str, table, tool, type Static } from "ko:app/data";

const todo = table("Todo", { title: str({ minLength: 1 }), done: bool() }, { indexes: [["done"]] });
type Todo = Static<typeof todo>;

const list = tool({
  description: "List all todo items. Show open items first.",
  input: obj({}),
  output: arr(todo),
  async run(_args, ctx) {
    return (await ctx.execute<Todo>(`SELECT * FROM "todo.Todo" ORDER BY done, id`)).rows;
  },
});

export default service("todo", {
  title: "Todo",
  description: "List todo items.",
  tables: [todo],
  tools: { list },
});
```

- `table(name, fields, options)` makes a table. It adds the field `id`,
  the row id of the table. Only a table with a
  [`source`](#keep-the-rows-of-a-table-outside-the-database) can declare
  its own. The options are `title`, `description`, `indexes`, `unique` and
  `source`.
- The table is also the schema of its rows. Use it in a tool, in `arr()`,
  in `nullable()` and in `Static`. A changed copy of it, such as
  `{ ...todo }`, is only a schema: `service()` refuses it.
- SQL uses `"service.table"` with the name of the table, in any case of
  its letters. Another table refers to a row with `id("Todo")`.
- An index is a list of field names, each with an optional ` desc`:
  `["customerId", "dueAt desc"]`. `{ on: ["dueAt"], where: "done = 0" }`
  is an index of some rows. `unique` takes the same entries.
- `indexes` and `unique` are the complete set of the table. A table
  without them loses its earlier indexes.
- `functions` gives SQL the rows of a function
  ([Read the rows of a function with SQL](#read-the-rows-of-a-function-with-sql)).
- You can change a tool at any time: its arguments, its result and its
  description. The tools in the file replace the earlier tools of the
  service, and a tool that you remove goes away. A caller that still sends
  the old arguments gets an error of the kind `invalid`.
- A change of the fields of a table that exists needs `koapp migrate`
  ([Change the fields of a table](#change-the-fields-of-a-table)). Until
  then the service does not start, and its error names the table and the
  field.
- `start(service, signal)` is optional. It runs after the tables exist
  and before other code can call the tools. It has 60 seconds. For longer
  work, begin the work, do not await it, and return a function that ends
  it. Do not wait for another service in `start()`.
- The connection is closed when that function runs, so it cannot use the
  database. It can close a watch. It has four seconds. If it does not end,
  the service cannot start again until you start the dashboard again.
- Catch the errors of work that goes on. An uncaught one stops all
  services of the dashboard.
- The dashboard shows each error, and the output of `console` with its
  time, in the details of the service. The same text is in
  `.koapp/logs/services.log`. Output of `process.stdout.write` and of
  child processes goes nowhere.
- The dashboard creates `.koapp/.gitignore` for the database and the logs
  if there is none. Commit `.koapp/services` and `.koapp/apps`.
- If a tool throws, its caller gets an error with the same message and the
  kind `failed`. The stack is only in the log of the service. Changes that the
  tool committed before stay saved. If the SQL of the tool fails in a
  transaction of the caller, the message is only `A statement in the
  transaction failed.` The error of the SQL is in the log of the service of
  the tool.
- `opt()` accepts a missing key or `undefined`, not null: a call and a
  result leave out a key that is `undefined`. A tool drops a null under an
  `opt()` key from its arguments and its result, so a row of a table with
  an optional field is a valid result. In other code the row has null. For
  a table field that can be empty, `nullable()` says it better.
- Use `oneOf(["open", "done"])` for a field with a fixed set of values.
- Another service calls these tools with
  `tx.client<typeof todo>("todo")`, after
  `import type todo from "./todo.ts"`. If two services use each other's
  tools, TypeScript needs the return type of one `run`.

### Trust a project

The first `koapp dashboard` in a directory asks if you trust it, because
its services run as programs with your user rights. Answer `y` or `yes`.
All other answers cancel the start. The answer is remembered, also for
later changes of the files. The dashboard asks again if the directory
moves or is replaced. The answer also covers services that link to files
out of the project.

To take the trust back, stop the dashboard and run this in the project:

```sh
grep -lF "\"root\":\"$(pwd -P)\"" ~/.local/state/koapp/trust/* | xargs rm -v
```

The command prints the file that it deletes. If it does not print one, it
did not find the project, for example because the path contains a quote.
Then delete the directory `~/.local/state/koapp/trust`. This takes back
the trust of all projects. If `XDG_STATE_HOME` is set, use it in place
of `~/.local/state`.

### Open an app from the dashboard

The dashboard starts with its home: a tile for each `page.ts` in a
directory of `.koapp/apps` and for each `.ts` file there. A click or
Return opens the app in the dashboard. Its top line has the name of the
project, which goes home.

- In Kido.app, the sidebar also lists the apps, under the row of the
  dashboard. Open that row to see them. A click there opens the app.
- An app that you opened stays loaded, with what you typed and where you
  scrolled. It runs until the dashboard ends or until you undock it.
  There is no limit, and each app is a process, so many open apps use
  much memory.
- "undock ↗" shows after the app's name while the pointer is on the line
  above the app, and "↗" at the top right of the app's tile on home while
  the pointer is on the tile. It moves the app to a floating window. The page
  starts again there, so text that you typed is lost. A click on the tile
  then goes to that window. Close the window, and the app opens in the
  dashboard again.
- Command-click or Command-Return opens the app in a new tab.
- The app watches its files, as with `--ko-watch`. It reloads after an
  edit of the page, of its modules or of a service whose types it
  imports. A build error shows in the page.
- If an app does not start, its tile and the app's page say why. Use
  "Start again" there.

An app in the dashboard shares its page with the other apps:

- `localStorage` is the same for all of them. Use the app's name in the
  keys.
- All open apps together have five requests at a time, without the
  streams of `ko:app`. Do not keep a call open: use a stream.
- `document.title` does not show, and the app has no selection in the
  sidebar, no context menu of Kido.app, no WebSocket and no voice. All
  work after Undock.
- `location` is the one of the dashboard. Use `url()` and the functions of
  `ko:app`, not addresses that start with `/`.

### Services in the dashboard

One line under the apps says how many services run. Click it to see
them. A service that failed also has its own row above that line. Click a
service to see its error or its tools and tables, and its output.

With the keyboard: type to filter the apps, use the arrow keys to move
through the tiles and the services, and Return to open one.

### Use the data from a terminal

These commands use the services and the data of the running dashboard.
Run them in a host pane of ko, in the ko session of `koapp dashboard`.
They do not work in a runtime or outside of ko, and they never start a
dashboard.

```sh
koapp search todo
koapp describe todo.list
koapp call todo.add '{"title":"Buy paint"}'
koapp query 'SELECT id, title FROM "todo.Todo" WHERE done = $1' false
koapp watch 'SELECT id, title FROM "todo.Todo" WHERE done = 0'
```

`koapp migrate` changes stored tables:
[Change the fields of a table](#change-the-fields-of-a-table).

- **`koapp search [TEXT]`** prints one JSON object for each tool and table
  that matches, with its `kind`. Without a text it prints all. A tool has
  `ready`: whether its service runs now.
- **`koapp describe NAME`** prints the full definition of a tool or a
  table. If a tool and a table have the name, it prints both.
- **`koapp call TOOL [JSON]`** calls a tool with one JSON object and prints
  the result as JSON. `-` reads the object from stdin. Without it, the
  arguments are `{}`.
- **`koapp query SQL [PARAM...]`** runs one statement. It can read and
  write, with the same rights as `execute` in a service. It prints one JSON
  object for each row. After a write without `RETURNING` it prints the
  number of changed rows to stderr.
- **`koapp watch SQL [PARAM...]`** keeps a query open and prints a line for
  each row that changes: `{"added":row}`, `{"removed":row}` or
  `{"changed":row,"was":{...}}`, with the old values of the changed columns.

Each `PARAM` is JSON, so that a number, a text and null stay apart: `5`,
`'"ana"'`, `null`, `'["a"]'`. A list or an object is a parameter for a
column of that type. Rows print such a column as a JSON value. The
statement `-` is read from stdin.

About `koapp watch`:

- It does not print the rows that are there at the start. `--initial`
  prints them as added rows. A change that is made before the first result
  arrives is part of that result.
- `--no-removed` leaves out the removed rows.
- If each row has a unique `id` that is not null, an update is one changed
  row. Otherwise it is a removed and an added row. Rows in another order
  are no change.
- It compares lists and objects by content: another key order or spacing
  of the stored text is no change.
- It holds the complete result in memory and compares all rows at each
  change.
- It sees that its reader has gone only when it prints the next line.
- It ends with an error if the dashboard stops. It does not connect again.
  Start it again with `--initial` to see also what changed in between.

Data goes to stdout and all messages go to stderr. The exit status is 0 for
success, 1 for an error and 124 for wrong arguments. If the reader of stdout
closes it, as `head` does, a command ends with 0. Control-C ends `watch` with
0 and each other command with 1. No command repeats a call or a statement. If the outcome of a write is unknown, the command says
so: check the data before you run it again.

A tool sees the service `koapp:cli` in `ctx.caller` for all these commands,
in each terminal. It does not show which person or program ran the command.

## Keep the rows of a table outside the database

Use a table with a `source` when the data has a home already, such as
files, and people or programs also change it there. The service copies the
data into the table and follows its changes. With `write`, a change by SQL
goes to the home first.

For the reader it is a normal table, with joins, indexes and live queries.
Here, the list in `links.json` of the project is the table `"links.Link"`.
The file must exist, with `[]` as its smallest content:

```ts
// .koapp/services/links.ts
import { on } from "node:events";
import { watch } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { service, str, table } from "ko:app/data";

type Link = { id: string; title: string };
const directory = fileURLToPath(new URL("../..", import.meta.url));
const file = join(directory, "links.json");
const read = async (): Promise<Link[]> => JSON.parse(await readFile(file, "utf8"));

const link = table("Link", { id: str({ minLength: 1 }), title: str() }, {
  source: {
    async start(rows, signal) {
      // Watch before the first read, or a change between the two is lost.
      const watcher = watch(directory, { signal });
      const events = on(watcher, "change", { signal });
      // A watcher can lose an event, so read all again each minute.
      const again = setInterval(() => watcher.emit("change", "rename", null), 60_000);
      signal.addEventListener("abort", () => clearInterval(again));
      await rows.replace(await read());
      // One event after the other: a slow read must not overwrite a newer one.
      for await (const [, name] of events) {
        if (name === null || name === "links.json") await rows.replace(await read());
      }
    },
    async write(changes) {
      const links = new Map((await read()).map(link => [link.id, link]));
      // Check all rows before the file changes, so that a refusal changes nothing.
      for (const { before, after } of changes) {
        const id = (before ?? after)!.id;
        if (links.get(id)?.title !== before?.title) throw new Error(`${id} changed in links.json. Read it again.`);
        if (after) links.set(id, after);
        else links.delete(id);
      }
      // A rename replaces the file in one step, so nobody reads half of it.
      await writeFile(`${file}.tmp`, JSON.stringify([...links.values()], null, 2));
      await rename(`${file}.tmp`, file);
    },
  },
});

export default service("links", { title: "Links", tables: [link] });
```

`examples/notes/notes.ts` is a larger example: each Markdown file of a
directory is one row.

The table:

- Such a table can declare its own `id`, a required `str()`, such as a file
  name. Another table refers to it with `str()`. Without it, the table has
  the usual row id.
- When the service does not run, a read gives the last copy and a write is
  refused.
- A page cannot import the type of a service that imports `node:` modules:
  `koapp check` refuses it. The page uses SQL, and `call` for the tools.

`start(rows, signal)` brings the data into the table:

- `rows.replace(list)` gives the complete set: it deletes each row that is
  not in the list. `rows.put` inserts or updates one row or a list of rows
  by `id`. `rows.delete` takes one id or a list. A row that is equal to the
  stored one is no change.
- Use this order: start to watch, read all, call `replace`, then handle the
  events one after the other.
- A watcher can lose an event. Read all again from time to time, such as
  each minute: an equal row is no change.
- Call `replace` first. Before it ends, or before `start` returns, each SQL
  write is refused with `still reads its rows. Try again.`
- A `start` that returns has done its work. Its table still takes writes.
- If `start` throws, only its service stops. It starts again and reads all.
- The signal aborts when the service stops. End the work then.

`write(changes, signal)` is optional. Without it, SQL cannot change the
table:

- It gets the net change of one transaction, with one entry for each id. An
  entry without `before` is an insert, and one without `after` is a delete.
  A changed id is one delete and one insert.
- It runs before the commit, and the caller gets its result only after
  that. If `write` throws, nothing is saved and the caller gets the message.
- Compare the outside with `before`, and throw if it is different: somebody
  changed it, and the table does not have that change yet.
- Check all entries before you change something. If a throw can leave a
  part changed, the source must see its own change and bring it in with
  `rows`, as a file watcher does.
- It cannot use the database. It must not wait for a lock whose holder
  waits for `rows`.
- All other writes of the dashboard wait while `write` runs. If another one
  waits, `write` has 10 seconds.
- When the outside can be ahead of the table, for example after those 10
  seconds, the service starts again and reads all: the outside wins.

Limits: one row, and the change of one table in one transaction, can have
15.9 MiB. An id can have 128 KiB. A larger row or id is an error of the
source: its service stops and tries again until the row is smaller. A
larger change by SQL is refused.

To give a `source` to a table that has rows, first write the rows to the
outside, because the first `replace` deletes each row that is not there.
Then add `source` and run `koapp migrate --empty links.Link`. The removal of a
`source` needs `koapp migrate` too.

## Read the rows of a function with SQL

A table function gives SQL the rows that a function of a service returns for
some arguments. Use it when the data is too large to copy, or when each
question has arguments, such as a search. A table with a `source` is better
when the data is small enough to copy, when SQL must write it, or when a
live query must follow each change.

Here, the commits of the git repository of the project are the function
`"git.commits"`:

```ts
// .koapp/services/git.ts
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { int, obj, opt, service, str, tableFunction } from "ko:app/data";

const directory = fileURLToPath(new URL("../..", import.meta.url));

const commits = tableFunction({
  description: "The newest commits of the project, of all authors or of one.",
  input: obj({ limit: int({ minimum: 1, maximum: 10_000 }), author: opt(str()) }),
  output: obj({ hash: str(), author: str(), date: str(), subject: str() }),
  async run({ limit, author }, { signal }) {
    // A name and a subject have no NUL and no line end, so these two separate them safely.
    const args = ["log", `--max-count=${limit}`, "--format=%H%x00%an%x00%aI%x00%s"];
    // One argument without a shell: each text in `author` is safe.
    if (author !== undefined) args.push("--fixed-strings", `--author=${author}`);
    const { stdout } = await promisify(execFile)("git", args, { cwd: directory, signal, maxBuffer: 64 << 20 });
    return stdout.split("\n").filter(Boolean).map(line => {
      const [hash, author, date, subject] = line.split("\0");
      // The same form for each time zone, so that ORDER BY date sorts by time.
      return { hash, author, date: new Date(date).toISOString(), subject };
    });
  },
});

export default service("git", {
  title: "Git",
  functions: { commits },
  start(service) {
    // Nothing tells the service about a new commit, so live queries ask again each 10 seconds.
    const timer = setInterval(() => { service.changed("commits").catch(() => {}); }, 10_000);
    return () => clearInterval(timer);
  },
});
```

```sql
SELECT date, subject FROM "git.commits"(20, 'Ann') ORDER BY date DESC;
SELECT author, count(*) AS commits FROM "git.commits"($1) GROUP BY author;
```

The first query reads the 20 newest commits of each author whose name or
address contains `Ann`.

`tableFunction({ description, input, output, run })` makes it, and
`functions` of `service()` gives it its name:

- The arguments go by position, in the order of the fields of `input`. Each
  one is a text, a number, a boolean, or one value of a `oneOf` list. The
  `opt` ones are last. A query leaves them out or gives `NULL`.
- `run(args, { caller, signal })` returns the list of rows. koapp checks the
  arguments against `input` before it and the rows against `output` after
  it. A throw refuses the query with its message.
- `run` cannot use the database or call a tool. It has no time limit. The
  signal aborts when nobody needs the rows: give it to the work.
- The rows of one call can have 15.9 MiB.
- A function cannot have the name of a table of the service. A new or
  changed function needs no `koapp migrate`.
- A page cannot import the type of a service that imports `node:` modules:
  `koapp check` refuses it. The page uses SQL, and `call` for the tools.

A function is read-only, and a query uses it as a table:

- An argument is a value or a parameter, never a column or an expression.
- The query waits for `run`. Equal calls in one query run once, and
  different calls run one after the other.
- The rows have no fixed order. Use `ORDER BY`.
- `SELECT *` gives the columns in the order of their names, as for a table.
- `INSERT … SELECT` and `executeBatch` can read a function. `transact()`,
  and a tool in the transaction of its caller, refuse it: read the rows
  before.
- Nothing is stored. When the service does not run, the query fails.

A live query can read a function. It keeps the rows of each call:

- A change of a table of the query gives a new result from the kept rows. It
  does not call `run`.
- When the outside changed, call `service.changed("commits")`, or
  `ctx.changed("commits")` in a tool. Then each live query calls `run`
  again. A start of the service does this for all its functions.
- A service that cannot know when the outside changes calls `changed` from a
  timer in `start`, as the example does. Return a function that stops the
  timer.
- If a later `run` throws, the live query keeps its last rows, and the error
  is in the log of the service. If the first `run` throws, the live query
  fails.
- A live query waits for a service that is not ready. Thus `start` must not
  wait for the first rows of a live query over a function of its own
  service.

## Call dashboard services from a page

Use `ko:app/data` in a host pane with a dashboard in the same session.
This works in an ordinary app and in a single-file dashboard app. No
server module or npm package is necessary. A browser start, including
`--ko-browser`, cannot use this connection.

For example, a page can call the `list` tool of the `todo` service with
the types of that service. `import type` does not load the service:

```ts
// .koapp/apps/today.ts
import { client } from "ko:app/data";
import type todo from "../services/todo.ts";

const todos = client<typeof todo>("todo");
const rows = await todos.list();
document.body.innerHTML = `<main><h1>Today</h1><ul role="list" data-empty="Nothing to do."></ul></main>`;
document.querySelector("ul")!.append(...rows.map(row => {
  const item = document.createElement("li");
  item.textContent = row.title;
  return item;
}));
```

- Use `search`, `describe` and `call` for tools whose names you get at
  run time. `client` uses the same calls with the types of the service.
- A page cannot import the type of a service that imports `node:`
  modules: `koapp check` refuses it. Use `call` for the tools of such a
  service.
- Use `execute` or `executeBatch` to read or change data. Pass SQL
  parameters separately from the statement. A result has `columns`, `rows`
  and `rowCount`.
- A field of a table can be a list or an object, see below.
- Use `tables(query)` to find the tables of all services by name, title or
  description, and `describeTable(name)` for the schema of one table.
- Use `watch` to read snapshots of a query with `for await`. Close the
  watch when you no longer need it.
- Use `transact(async tx => { ... })` to commit SQL and tool calls
  together. Use `tx.execute`, `tx.call` or `tx.client` in the callback,
  never `execute` or `call`. Await each operation before you return.
  Throw to roll back. Do not keep `tx` or a client made from it after
  the callback returns.
- A transaction blocks the writes of all other apps from its start to its
  end. Do slow work, such as `fetch` or a call of a model, before
  `transact`. If the callback runs no statement for ten seconds while
  another app waits to write, the transaction ends with an error of the
  kind `expired`, and nothing is saved.
- Before the first `await` of the callback, an `execute` or `call` that is
  not of `tx` fails at once. After an `await` a page cannot notice it. A
  read then does not see the changes of the transaction. A write waits for
  the transaction itself until that expires, and can then succeed although
  the transaction saved nothing.
- To read several results from one state of the database, use
  `transact(async tx => { ... }, { readOnly: true })`. It blocks nobody and
  cannot write.

### Lists and objects in tables

A table takes `arr()`, `obj()` and `map()` fields, nested and optional:

```ts
const todo = table("Todo", { tags: arr(str()), address: opt(obj({ city: str(), zip: str() })) });
// In start(service), with `tables: [todo]`:
await service.execute('INSERT INTO "todo.Todo" (tags, address) VALUES ($1, $2)',
  [["home"], { city: "Bern", zip: "3000" }]);
const { rows } = await service.execute(
  `SELECT tags, address FROM "todo.Todo" WHERE address ->> 'city' = $1`, ["Bern"]);
// All todos with one tag:
await service.execute(
  `SELECT * FROM "todo.Todo" t WHERE EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = $1)`,
  ["home"]);
```

- The column holds JSON text. A parameter that is a list or a plain object
  becomes compact JSON with sorted keys. A string is taken as JSON text and
  refused if it has not the shape of the field. Null is SQL `NULL`.
  A refused value is a `conflict` error whose message names the path, such
  as `todo.Todo.tags[0]: expected a string, got a number`.
  Also in a part without a schema, a number beyond binary64 such as
  `1e400` and an escaped lone surrogate are refused.
  An `int()` part refuses an integer outside the safe range, as an `int()`
  column does.
- For TypeScript a value of an `interface` is no parameter; use a `type`
  or `Static<typeof schema>`.
- SQL compares, sorts and groups the text as written. Equal values are
  equal only if their text is equal, so use values that the SDK wrote for
  `=`, `DISTINCT` and `GROUP BY`, and `->>` for a part of a value.
- A column of a result is a list or an object if it comes from such a
  column of a table, also through an alias, a join, a subquery or
  `RETURNING`. Do not mix such a column with other text in a `UNION`;
  select `json(col)` in each arm: at the top level the first arm decides
  the type, in a subquery or `WITH` the last one. Such a value is
  frozen. The merged column of a `FULL JOIN ... USING` is text.
  `json(address)`, `address -> 'x'`, `max(tags)` and
  `coalesce(tags, '[]')` give JSON text. `json_object('a', address)` embeds
  a string; write `json(address)` in it to embed the object.
  A list from a subquery is text there too: write
  `json_object('items', json((SELECT json_group_array(…) …)))`.
- A definition has at most 1 MiB, a schema at most 64 levels and a value
  at most 127 levels.

In a tool handler, `ctx.transact` commits when its callback ends. If the
caller of the tool used a transaction, the handler joins it, and the
caller commits.

A page has no limit of the number of watches or operations. Tool calls wait for one of 8
places and do not fail because of their number. The first
operation opens one stream for all results. A watch gives the newest
rows: it skips snapshots that you did not read. If the stream is lost,
the page opens a new one. A write that was on the way then fails with
`unknown_outcome`, and a watch goes on. A page with 64 MiB of requests
without a result gets `busy`. The page cannot publish tools or define
tables.

An error has a `kind` (the type `ErrorKind`). For a call of a tool:

- `invalid`: the name or the arguments are wrong. The tool did not run.
- `failed`: the tool threw or gave an invalid result. The message is the
  one of the tool. It can have saved changes before that, so do not repeat
  a write only because of this kind.
- `unknown_outcome`: the reply was lost. Do not assume that the call had
  no effect. The runtime does not repeat it.

## Change the fields of a table

A service whose table differs from the stored one does not start. It
waits, and the other services run. To change the table:

1. Change the fields in the service file and save it. The service fails
   with a text that names the table and the field. Give the new field a
   value in each `INSERT` of the service's own code too, else its tool
   fails after the migration with `NOT NULL constraint failed`.
2. Write the SQL that fills the new table from the old one, as
   `todo.sql`. The old table has its usual name. The new one is
   `new."todo.Todo"`, and only tables of `new` can be written.

   ```sql
   INSERT INTO new."todo.Todo" (id, title, priority)
   SELECT id, title, 2 FROM "todo.Todo";
   ```

3. `koapp migrate todo.sql --check` does the complete migration and then
   takes it back.
4. `koapp migrate todo.sql` commits it. The services start again by
   themselves, and pages get the new rows.

```text
koapp migrate [FILE.sql | -] [--drop NAME]... [--empty NAME]... [--check] [--no-backup]
```

Run it in a pane of the ko session of the dashboard, in the project. It
runs the code of each service file to read the definitions, not their
`start()`. All changed tables of all services go in one command. It is one
transaction: after a failure all is as before. Other writes wait while it
runs, and all live queries run again after it. The SQL, with the table
names in it, is read as written: nothing remembers earlier migrations.

Name the columns in each `INSERT`: the columns of a table are in the order
of their names, not of the file.

- **Add a column:** give its value in the `SELECT`, as above. An `opt()`
  or `nullable()` field can stay out of the list.
- **Remove a column:** leave it out of both lists.
- **Rename a column:**
  `INSERT INTO new."todo.Todo" (id, name) SELECT id, title FROM "todo.Todo"`.
- **Another type or rule:** convert in the `SELECT`, for example
  `iif(done, 'done', 'open')`, `CAST(count AS TEXT)` or `ifnull(note, '')`.
  Each new row is checked against the new schema.
- **Split a table:** declare the new table and insert into it, and into the
  old one only if its columns change.
- **Rename a table:** ids start with the name of their table, so change
  the prefix, here `todo_` to `task_`, also in the columns of other tables
  that refer to these rows. The old table stays until you `--drop` it:

  ```sql
  INSERT INTO new."todo.Task" (id, title)
  SELECT 'task_' || substr(id, 6), title FROM "todo.Todo";
  ```

  Then `koapp migrate task.sql --drop todo.Todo`.

  For a rename and a split, the service has already made the new table,
  empty. The command fills it. If the service has put rows into it, the
  command refuses.

- **Drop a table:** remove it from the service file, then
  `koapp migrate --drop todo.Todo`. A table that no file declares stays
  with its rows, and can be read, until you drop it.

Copy each row with its `id`, so that the references to it stay. A changed
table that had rows and keeps none of their ids is refused, so that a
forgotten `INSERT` or `id` loses nothing. If that is what you want, add
`--empty todo.Todo`. `WHERE` can leave rows out; the output says how many
rows are not copied, and how many are added.

Before the change, `migrate` copies the database to `.koapp/backups/` and
prints its path. The last five copies stay. `--no-backup` skips the copy,
which needs as much free space as the database has. To go back, put the
earlier service files back, stop the dashboard with Control-D in its pane,
and run in the project:

```sh
rm -f .koapp/db .koapp/db-wal .koapp/db-shm
cp .koapp/backups/NAME.sqlite .koapp/db && chmod 600 .koapp/db
```

All writes made after the migration are lost then.

Before you remove or rename a column or a table, find its users: search
`.koapp` for the name of the table, and for the name of its service, as in
`client<typeof todo>("todo")` and the calls of its tools. After the change
run `koapp check` for each app. Queries of other programs and agents are
not in these files.

## Server functions

Each value export of a server module is one of three forms. The
build reads the form from the declaration:

| The export | The form | The page gets |
| --- | --- | --- |
| `async function` with a `Promise` result | a call | a `Promise` of the result |
| `async function*` | a stream | an async iterable |
| `async function` with a `Promise<Blob>` or `Promise<File>` result | a byte call | a `Promise<Blob>`, or a URL through `url` |

An export must be a named `async function` or `async function*`
declaration. A default export, `export const`, `export *` and a
re-export are build errors. Type exports are permitted.

Server modules are in one bundle, so they share their state. The
state is lost when the app restarts.

### Arguments and results are JSON

Arguments, results and the values of a stream cross as JSON.
`koapp check` refuses a signature that is not JSON; the rule is the
type `Json` in `json.d.ts`. In short:

- Strings, numbers, booleans, `null`, arrays, tuples and objects of
  these are JSON. An interface is permitted.
- `any`, `unknown`, `bigint`, functions and types with methods
  (`Date`, `Map`, `Buffer`, a class) are refused.
- An object property can be optional or `undefined`. An array
  element cannot.
- A parameter can be optional, as in any TypeScript function. An
  argument that the page omits or gives as `undefined` arrives as
  `undefined`, so a default value applies. A rest parameter is
  refused, and an `Upload` parameter is required.
- A call with more arguments than the function's parameters is
  refused, and the function does not run.
- A call can return nothing (`Promise<void>`).

The check is static. Nothing validates a value at run time: a value
whose real type differs from its declared type arrives as
`JSON.stringify` writes it. A server function must also validate
its arguments itself, as `imageDir` does in
`examples/shelf/shelf.ts`.

The runtime has two size limits, both in `client.ts`: the arguments
of a call are at most 1 MiB of JSON (`MAX_BODY`), and the URL of a
stream or a byte call, which holds its arguments, is at most 8 KiB
(`MAX_TARGET`). A larger request fails in the page before it is
sent.

### Cancel

A function of any form can end with the parameter
`signal?: AbortSignal`. The page passes its own signal in that
position, or omits it when it does not cancel; `url(fn, …)` takes the
arguments without the signal. The server function always gets a
signal of the server, which aborts when the page aborts or when the
request closes. In `examples/shelf/`:

```ts
// shelf.ts
export async function add(file: Upload, signal?: AbortSignal): Promise<{ id: string }> { … }
```

```ts
// page.ts
const stop = new AbortController();
await add(file, stop.signal);
```

### Streams

A stream is the only way for the server to push to the page.

- The request starts when the iteration starts, not when the page
  calls the function.
- A `break` out of the loop, or the page's signal, cancels the
  stream. On the server, the generator's `finally` runs, so it can
  release what it holds; `changes` in `examples/shelf/shelf.ts`
  closes its file watcher there.
- The server takes the next value only when the page can receive
  it.
- A document can have at most four open streams (`MAX_STREAMS` in
  `client.ts`). The fifth fails at once. An app that needs more
  kinds of events sends tagged records on one stream. With `--ko-watch`,
  a page that uses `ko:app/data` can have only three, because the build
  stream and the data stream each take one of the six fetches of a page.
- The runtime does not reconnect a stream that fails. An app that
  must resume passes its own cursor as an argument.

### Uploads

A parameter of the type `Upload` takes bytes from the page. The page
passes a `Blob` or a `File`; the server reads `stream()`. `types.ts`
defines `Upload`.

```ts
// server
import type { Upload } from "ko:app";

export async function save(source: Upload): Promise<number> {
  let bytes = 0;
  for await (const chunk of source.stream()) bytes += chunk.length;
  return bytes;
}
```

```ts
// page
import { onProgress } from "ko:app";

onProgress(file, sent => { bar.value = sent; });
await save(file);
```

- `Upload` is permitted only as a required parameter of a call. A
  stream and a byte call cannot take one, and an `Upload` inside an
  object is refused.
- `onProgress(blob, callback)` reports the bytes of that blob that
  the server took. Call it before the upload call.
- An upload has no size limit of the runtime. The app sets its own:
  `source.size` is the size that the page declared, and the stream
  fails if the bytes do not agree with it.
- A function that does not read gets no bytes. With more than one
  `Upload`, the function reads them in any order.
- One upload call runs at a time for each document (`MAX_UPLOADS` in
  `client.ts`). The next one waits in the page until the active one
  ends.
- The page's signal cancels an upload, also one that waits. The
  server function's signal also aborts when the page sends no request
  for the call for 30 s, for example because the page is gone.

`add` in `examples/shelf/shelf.ts` and `upload` in
`examples/shelf/page.ts` show an upload with progress and cancel.

### Byte calls and `url`

A function that returns a `Blob` or a `File` is a byte call. The
bytes go to the page as they are, with the blob's type.

```ts
// server
import { openAsBlob } from "node:fs";

export async function image(id: string): Promise<Blob> {
  return openAsBlob(pathOf(id), { type: "image/png" });
}
```

```ts
// page
import { url } from "ko:app";

img.src = url(image, id);      // the element loads the bytes
const blob = await image(id);  // or the script gets them
```

- Use `url(fn, ...args)` for an element. A `blob:` URL does not work
  as an image source in a pane.
- A byte call takes only JSON parameters.
- A byte call is a GET that an element can repeat. Its function must
  only read, with no other effect. The types cannot check this.

### Errors

An error that a server function throws arrives in the page as an
`RpcError` with the message and no stack. To send data with it,
throw an `RpcError` with data:

```ts
// server
import { RpcError } from "ko:app";

throw new RpcError("A name is necessary", { field: "from" });
```

`RpcError` is one class on both sides (`types.ts`): `data` is the
data that the server gave, and `undefined` for any other error that
the function threw.

A failure that the function did not throw is a `TransportError`
(`client.ts`): a lost connection, a refused size or limit, the
fifth stream, an invalid frame, or an app that stops. Its
`cause.type` is `failed`, with the HTTP `status` if one exists, or
`reload`: the page is from an older build than the server, and the
runtime reloads the page itself. Only a `failed` call is safe to try
again.

```ts
// page
import { RpcError } from "ko:app";

try { await greet(""); }
catch (error) {
  if (error instanceof RpcError) show(error.message, error.data);
  else throw error;
}
```

## The lifecycle

### `onInit` and the arguments

A server module registers its start with `onInit` at its top level,
while the module loads. A later call of `onInit` throws. `onInit`
is the only registration: the callback gets the parsed arguments and
a context, and can return what the app does at its stop and its
restart (`Lifecycle` in `lifecycle.ts`):

```ts
"use server";
import { onInit } from "ko:app";

onInit({
  options: {
    verbose: { type: "flag", short: "v", help: "Print more" },
    port: { type: "value", value: "PORT", help: "The port of the service" },
    tag: { type: "values", value: "TAG", help: "A tag; can repeat" },
  },
  positionals: [{ type: "one", name: "dir", help: "The directory to show" }],
}, async (args, { view, argv }) => {
  // args.verbose: boolean, args.port: string | undefined,
  // args.tag: string[], args.dir: string
  const db = await open(args.dir);
  return { stop: async reason => { await db.close(); } };
});
```

`args.ts` defines the specification (`ArgSpec`) and the type of the
parsed arguments (`Args`). The rules that a user of the app sees:

- A value is `--port 80` or `--port=80`. A value that starts with
  `-` needs the `=` form. Short options do not combine and take no
  attached value.
- An unknown option, a missing value or a missing positional is a
  usage error: the app prints the fault and exits with 124, and no
  page opens.
- `--help` and `-h` print the options of all specifications and exit
  with 0.
- The names `help` and each name that starts with `ko-` are
  reserved. The runtime owns `--ko-browser`, which opens the app in
  a browser also inside a pane.
- A module can call `onInit` with no specification. More than one
  module can call `onInit`; their options make one command line. Two
  specifications with the same name, or with positionals in both,
  are a fault of the app: it exits with 1 at the start.
- For a rule between options that a specification cannot give, throw
  `UsageError` from the callback: the app exits with 124.

**The title.** The pane and its tab show `document.title` and follow
its changes. Until the page sets one, they show the app's name: `name`
in `app.json` or `title` in `export const app`, else the name of the
directory or the file. When an app
that started from a shell ends, the shell gets its title back. An app
that sets the title of its pane itself uses `title: false` in the
specification. The runtime also leaves the title alone after the app
calls `view.status(…)`.

**Commands.** A specification can have `commands`: words that do
their work in the terminal, without a page.

```ts
onInit({ commands: {
  add: { usage: "add WORD", help: "Add a word", async run(args, { env, cwd, write }) {
    if (args.length !== 1) throw new UsageError("Usage: add WORD");
    write(`added ${args[0]}\n`);
    return 0;
  } },
} }, async (args, { view }) => { … });
```

- Only the first word of the command line names a command. The words
  after it are the `args` of `run`; the runtime does not parse them,
  except that `--help` or `-h` prints the usage and exits with 0.
- `run` gives the exit code. A `UsageError` exits with 124. Another
  error prints `NAME: message` and exits with 1; without a build,
  there is no `NAME:`.
- The process serves nothing, asks ko for nothing and runs no
  `onInit` callback. The signals have their default effect.
- `--help` of the app lists the commands.
- A build with `--ko-shared` must also name them with
  `--ko-command`.

The context (`Init` in `lifecycle.ts`):

- `view` is the `Webview` of the webview SDK (`webview/index.ts`).
  `view.status(…)` reports the pane's status record, with its
  title (`RootStatus` there). `view.url` exists only in a browser.
  `view.asked` resolves when the page is asked for the first time:
  Kido.app does this when the pane is first shown. It never rejects,
  and it can stay pending.
- `argv` is the app's arguments without the runtime's own options.

### The order of the start

1. The runtime parses the arguments.
2. It serves the page and shows it.
3. It runs each `onInit` callback, one after the other.

Calls and streams wait until the last callback ends, so a function
never runs in an app that has not fully started. The page does not
wait: it shows its own starting state. Thus keep a callback short,
and move long work to the background.

If a callback throws, the start fails: the teardowns of the earlier
callbacks run with the reason `failed`, and the app exits with 1.

### The stop and the teardowns

The runtime owns `SIGTERM`, `SIGINT`, `SIGHUP` and the end of the
view. An app installs no signal handler. To stop itself, an app
calls `stop("user")` or `stop("shutdown")`.

At a stop, new calls and streams are refused, and the teardowns run
in reverse order with the reason (`StopReason` in `lifecycle.ts`).
All teardowns together have 5 s. After that the app exits, also if a
teardown has not ended.

The pane can go away while the app stops for a restart. Then no new
process starts, and the runtime calls `abandoned` of the callback's
result at once, also while the teardowns still run. Use it only when
work of the app goes on over a restart, and end that work there.

**Control-D ends the app**, as it ends a shell. The runtime owns this
key in each page. The app stops with the reason `user`, with no
question, also when a text field has the focus or holds text, while
the app starts, and when the page's own code failed. The app writes
no code for it. An app whose page uses Control-D for itself calls
`keepControlD()` once at its start:

```ts
// page
import { keepControlD } from "ko:app";

keepControlD();
```

The app must then have another way to end. A page that must store
something before Control-D ends the app gives a callback to
`beforeStop`:

```ts
// page
import { beforeStop } from "ko:app";

beforeStop(async () => { await save(text); });
```

The stop waits for the callback at most 1 s, and it also comes when the
callback fails. A second call replaces the first. The callback runs only
for Control-D, not when the app ends in another way.

In a browser, Control-D
ends the app too; the tab stays open, and its page has no server.

### Restart

An app can start itself again, for example after an upgrade:

```ts
import { onInit, restart } from "ko:app";

onInit(spec, async args => ({
  restart: () => ({ args: [args.dir], env: {} }),
}));

export async function upgrade(): Promise<void> {
  restart();
}
```

- `restart()` finds the command of the new start at the call, and
  throws if it finds none, while the app still runs and before
  anything stops. Then it stops the app with the reason `restart` and
  replaces the process. The pane and the process id stay.
- `restart(after)` stops only when the promise `after` resolves, for
  example after the page has the answer of the call; if `after`
  rejects, nothing stops.
- The command depends on how the app started: `koapp run` again for
  an app from source, the watch again under `--ko-watch`, and the
  launcher of the app's name on `PATH` for a built app.
- The `restart` function of an `onInit` result is optional, and only
  one `onInit` can return one. Its answer gives the arguments and
  the added environment of the new process. Without it, the new
  process gets the arguments of the start. The watch's restart after
  a server edit uses the same answer. Its optional `cwd` is the
  directory for the new process when the directory of the start does
  not exist.
- A restart loses the state of the server. Keep the state that must
  survive in files.

### Move one pane to a new process

`restart()` of an app with `--ko-shared` restarts all panes of its
host. The context's `generation` moves only its own pane, and it can
check the new process first:

```ts
const problems = await generation.check(id);
if (!problems.length) {
  const move = generation.prepare(id);
  await finishWork();
  move();
}
```

- `id` names the new process: letters, digits, `.`, `_` and `-`, at
  most 64. Use a new id for each reload. Panes that move to the same
  id share one process.
- `check(id)` starts the new process and runs the third argument of
  `onInit` there, `check(args, { argv, taken, env, cwd })`. It returns a list
  of problems (`Problem`), and this process continues.
- `prepare(id)` throws if the move is not possible. The function that
  it returns stops this pane with the reason `restart`. In a browser,
  the new process takes the same port, so the open tab stays usable.

### `refresh`

`refresh()` takes a newer build of the page without a restart, for
an app with its own reload command. It answers:

- `current`: the served page is the newest.
- `page`: the server now serves the new page. A page of the old
  build reloads at its next call or stream.
- `server`: the server code also changed. Nothing changes; only a
  restart takes the new build.

## Context menus

In Kido.app a page can replace the standard menu for a right-click or
Control-click. Handle `contextmenu` on the element that needs the menu.
Check for support before you cancel the default action. This keeps the
browser's menu outside Kido.app.

```ts
import { ko } from "ko:app";

paragraph.addEventListener("contextmenu", async event => {
  if (!ko.contextMenu) return;
  event.preventDefault();
  const choice = await ko.contextMenu(event, [
    { id: "comment", title: "Add Comment…" },
  ]);
  if (choice === "comment") addComment(paragraph);
});
```

Pass the original mouse event (`event.nativeEvent` in React). Call
`ko.contextMenu` once, before the first `await` in the handler. Give
each item a distinct, nonempty id and a short, plain title on one line.
The promise resolves to the chosen item's id, or `null` if the user
dismisses the menu or the app refuses the request.

## The sidebar

Kido.app draws the status records of a pane as rows under the pane's
row. `ko` connects the page to these rows: the page says which record it
shows, and gets the user's clicks.

```ts
// page
import { ko } from "ko:app";

ko.onSelect(async ({ id }) => { await show(id); });
if (ko.selected) await show(ko.selected.id);

async function show(id: string): Promise<void> {
  await open(id);
  ko.select({ id, title: titleOf(id) });
}
```

- `ko.select(id)` marks the row of that record. The empty id is the
  pane's own row. `ko.select(undefined)` says that the page shows no
  record.
- `ko.select(record)` also gives the fields of the record
  (`ShownRecord`: `id`, `title`, `msg`, `colour`, `label` and the state).
  When the server has no record with that id, the app draws a row for it
  while the page selects it. When the server has one, its fields win.
  The row needs a root record of the pane (`view.status`). Call `select`
  again when a field changes.
- `select` throws a `TypeError` for a bad id, for a text that is too long
  or empty or has a control character, and for a field that only the
  program can give (`closeable`, `promptable`, `app`, `started`,
  `selectable`).
- `ko.selected` is what the page shows. When the app loads a page for a
  view, it has the id from the start.
- `ko.onSelect(listener)` runs the listener when the user picks a row,
  and returns the function that removes it. The app marks the picked row
  until the listener's promise settles. If the page cannot show the
  record, it calls `select` with what it shows. Add the listener
  before the first `await` of the page: a pick without a listener is
  refused.

Outside Kido.app `ko` keeps `selected` for the page, and no pick comes.

## Voice

Kido.app can hold a voice chat with the user. While a pane has the
focus, its app gives the voice model a short context and takes the
user's spoken requests. An app joins with `onVoice` in a server
module, at its top level, at most once:

```ts
import { onVoice } from "ko:app";

onVoice({
  async *context(location, signal) {
    for await (const _ of changes(signal)) yield await summary(location, signal);
  },
  async *request(location, text, signal) {
    yield { type: "note", text: "The search runs." };
    yield { type: "say", text: await search(text, signal) };
  },
});
```

- `location` is the path and query that the client shows. It is the
  only fact about the view that the server gets, so an app that wants
  its selection in the context writes it into its location.
- `context` yields plain text. Each value replaces the one before it.
  Keep it short: Kido.app cuts it to 800 bytes of UTF-8.
- `request` gets the words of the user, as a transcript that can have
  wrong words. Its return is the end of the request; a throw tells
  the user its message.
- `voice.ts` defines the updates (`VoiceUpdate`): `say` is spoken, in
  the words of the voice model; `note` is only known to it;
  `location` names the place for later requests. Two open requests
  that report the same event give it the same `id`, and the user
  hears it once.
- The texts go to the provider of the voice model. Give no secrets
  and no content that the user did not ask for.
- `signal` finds the app's state through the accessor of `onInit`.
  Its abort means that nobody listens; it does not mean that the
  user cancels the work. A generator that waits must watch it:
  without that, a closed request holds the generator for ever.
- The page has no part in this and gets no stub.

`examples/shelf/shelf.ts` registers a voice.

## Files and packages

**The root.** The app's root is the directory of the nearest
`package.json` at or above the page, or the page's directory when no
`package.json` exists. `koapp` reads nothing from that file. Each
server module must be inside the root.

**Files of the app.** An app reads a file of its own through an
import attribute, so the file is in the bundle and no file must
stand beside an installed app:

```ts
import greeting from "./greeting.txt" with { type: "text" };
import config from "./config.json" with { type: "json" };
```

An import `with { type: "text" }` is a string, of any file with an
extension that is not a source (`.ts`, `.tsx`, `.js`, `.json`,
`.css`); the check declares it, so an app declares nothing.

**TypeScript settings.** The `tsconfig.json` of the app's root is the
one configuration, for both sides, the bundles and the check. koapp
sets only what differs between the sides (the module options, `lib`
and `types`); `compilerOptions` in `build.ts` gives the defaults.

**Packages.** Both sides import npm packages; the build puts them
into the bundles. They resolve from `node_modules` in the usual
way, or from the root `tsconfig.json`'s `paths`, which the bundles
and the check read alike. For a package with separate types, give
the types first and the code second; the check takes the first
target and the bundle the first with code:

```json
{ "compilerOptions": { "paths": { "react": ["../ui/node_modules/@types/react", "../ui/node_modules/react"] } } }
```

koa's `tsconfig.json` is an example. `--ko-external PKG` of
`koapp build`, `check` and `run` keeps a package out of the server
bundle, for a package that cannot be bundled; it can repeat. Under
`koapp run`, the package resolves from the app's root. A built app
imports it by its name, so Node must find it from the installed
bundle.

**A `.tsx` page.** The default JSX setting is `react-jsx`; the app
supplies the package. koa's page is an example.

**Shared modules.** A module that both the page and a server module
import is in both bundles. Each side has its own copy, so the module
must not hold state, and it can use neither Node nor the DOM.

**The sandbox.** The page runs in the sandbox of a pane
([docs/design-webview.md](https://github.com/andreypopp/kido/blob/main/docs/design-webview.md), "Sandbox
boundary"), which gives it no general network access. Server
functions do such work.

## Running, checking and building

`cli.ts` defines the command line. As for an app, a usage error of
`koapp` exits with 124, and `koapp --help` exits with 0.

### `koapp run PAGE [args…]`

`koapp run` builds the app and starts it. The words after the page
go to the app, except for `koapp`'s own flags (`--ko-watch`,
`--ko-external`, `--ko-shared`, `--ko-host-file` and `--ko-plugin`). After `--`, all words go to
the app.

Where the page shows:

- In a terminal pane of Kido.app, the page shows over the terminal
  while the app runs. When the app ends, the terminal is back.
- As the program of a page pane
  ([docs/design-webview.md](https://github.com/andreypopp/kido/blob/main/docs/design-webview.md), "Page
  panes"), the page is the whole pane.
- Outside a pane, or with `--ko-browser`, the app opens the page in
  the system browser and prints its URL.

The build is in a cache, `$XDG_CACHE_HOME/koapp` (`~/.cache/koapp`
without the variable), not in the app's directory:

- The first start builds. It does not run the type check.
- A later start with unchanged sources runs the cached build and
  loads no build tool.
- A changed source builds again. A build that fails exits with 1;
  `koapp` never starts an older build in its place.
- Many starts at the same time are safe, also of the same page.
- `koapp` removes a cached build that was not used for 30 days.

### `koapp run PAGE --ko-watch`

The watch mode is for development. `koapp` stays as the program,
watches each file of the app and builds after each change:

- A change of the page only, with its CSS and HTML, reloads the
  page.
- A change of the server code runs the teardowns with the reason
  `restart` and restarts the app in place. The server's state is
  lost.
- The type check runs after each build. It never delays a reload.
- Build errors and type errors print to the output of `koapp`. The
  page also shows them in a panel at its bottom, because a pane
  hides that output. The panel goes when the errors are fixed. With
  a build error, the last good page continues to run.
- If the first build fails, the watch shows only the panel and
  starts the app at the first good build.

In a browser, a restart takes a new port, so the old tab is dead.

### `koapp run PAGE --ko-browser`

With `--ko-browser`, the app opens in your default browser instead of
the pane:

```sh
koapp run hello/page.ts --ko-watch --ko-browser
```

`koapp` prints the URL, such as `http://127.0.0.1:52341/`, and keeps
running in the terminal. End it with Control-C there. Outside a
pane, you do not need the flag.

Use it for these reasons:

- **Developer tools.** The browser's own inspector, network panel and
  profiler work on the page.
- **Visible output.** In a terminal pane, the page covers the output
  of the app. With `--ko-browser`, you see the page and the output
  of the app at the same time.
- **Browser automation.** A tool such as Playwright can open the
  printed URL.
- **No Kido.app.** The app also works where only Node and a browser
  are installed.

A browser is not a pane, so check the app in a pane too:

- The page does not run in the pane's sandbox. A request to the
  network can work in the browser and fail in the pane.
- Nothing appears in the sidebar, the user cannot pick a record
  there, and voice does not reach the app.
- The page does not get the user's Kido.app theme.

The page has its address only on this computer. The port changes at
each start.

### `koapp check PAGE`

`koapp check` builds and runs the type check, and installs nothing.
It checks the page with the DOM types and no Node types, the server
code with Node's types, and each signature against the JSON rule. A
signature that is not JSON gives one line for each fault, with the
file and line of the export, its module and name, the path of the
value and the reason:

```
notes.ts(2): error: notes.created result.created: not JSON (an object with methods)
```

Run it before a commit; `koapp run` without `--ko-watch` does not
check types.

### `koapp build PAGE --out DIR [--name N]`

`koapp build` runs the same check and then installs the app. A
failed check installs nothing. It writes:

- `DIR/bin/N`, the launcher;
- `DIR/share/N/`, the page as one document and the server as one
  bundle, with its source map.

Without `--name`, the name is the page's file name without its
extension.

An installed app needs no `koapp`, no `node_modules` (except for
`--ko-external` packages) and no source. It needs Node 24 or later
on `PATH`; in a pane, that is the `PATH` of the ko server, not of
your login shell. The launcher takes the app's arguments and
`--ko-browser`. It refuses `--ko-watch`.

`--ko-command=NAME,…` names the commands of the app (`commands` of
the specification). In a pane, the launcher of a `--ko-shared` app
gives its arguments to the shared program; with one of these names as
the first word it runs Node in the terminal instead. `koapp` does not
compare the names with the specification: a test of the app must.

With `--ko-shared`, use `--ko-own-flag=NAME` to let the user start
one pane in its own process. Declare `NAME` as a flag in the app's
specification. For example, with `--ko-own-flag=isolated`, the launcher
runs the app in its own process when it sees `--isolated` before `--`.
The app gets the flag too. Keep it in the restart arguments to stay
in that mode. Unlike `--ko-browser`, it does not change the view.

A build over a running app does not change that app until it
restarts or calls `refresh()`.

### `--ko-plugin=PATH`

`build`, `check` and `run` take `--ko-plugin=PATH`, also more than
once. PATH is a module whose default export is one esbuild plugin.
`koapp` adds the plugins, in the order of the flags, before its own
plugin of the page's bundle. They do not apply to the server code.
A plugin can replace modules (`onResolve`), change the options
(`initialOptions`, for example `minify`) or check the result
(`onEnd`). A change of the plugin file builds again; under
`--ko-watch`, it restarts the watch. A change of a file that the
plugin imports does not. Give the same flags to `check`, `build` and
`run`: different flags are different builds.
