---
name: koapp
description: Read it to write, run or debug a koapp app or any page pane of ko; to take a picture of a page, or read its console, eval, debugger or network with `ko page`; to write a dashboard service, a tool or a table; to change the fields of a table (`koapp migrate`); and to show live queries in a page. Use when the user wants an app, a dashboard, a screenshot of a page, or stored data with a UI.
---

# koapp

`koapp` builds, checks and runs small TypeScript programs for ko. It is a
tool of its own, not a part of ko or Kido.app. `ko:app` is the module that
only `koapp` resolves. No configuration file and no `package.json` are
necessary.

- An **app** is a page. It shows in a pane of Kido.app, or in a browser. A
  module whose first statement is `"use server"` runs in Node, and the page
  calls its functions.
- A **service** is a file in `.koapp/services` with tables and tools. The
  `koapp dashboard` of the project runs it and keeps the data. The apps of
  the dashboard are in `.koapp/apps`.

Always give an app a title and a short description. An app which is one
file has `export const app = { title: "Todos", description: "Things to do" };`
(literal strings only). A directory app has `app.json` with
`{ "name": "Todos", "description": "Things to do" }`.

The dashboard opens its apps in frames of one page. They share
`localStorage`, so use the app's name in the keys, and `location` is the
dashboard's. Undock gives an app a pane of its own.

Try `command -v koapp`. ko and Kido.app do not install it: else ask the
user if you may run `brew install andreypopp/tap/koapp`. It needs Node 24
or later. A checkout of <https://github.com/andreypopp/kido> has it as
`webview/app/bin/koapp`, after one `npm ci` in `webview/app`.

`koapp watch` prints the changes of a dashboard's rows; if a `koapp` does not
know the command, use the one of the checkout that runs the dashboard.
`koapp --help` prints the path of its guide, `README.md`, with the whole
API. Read it before you write more than the programs below.
`examples/shelf/` beside it uses every form of the API.

## The smallest app

```ts
// hello/clock.ts
"use server";

export async function greet(from: string): Promise<{ text: string }> {
  return { text: `Hello, ${from}, from Node ${process.version}` };
}
```

```ts
// hello/page.ts
import { greet } from "./clock.ts";

document.body.innerHTML = `<main><h1>Hello</h1><p></p></main>`;
document.querySelector("p")!.textContent = (await greet("page")).text;
```

## The smallest service

```ts
// .koapp/services/note.ts
import { arr, obj, service, str, table, tool, type Static } from "ko:app/data";

const note = table("Note", { text: str() });

export default service("note", {
  tables: [note],
  tools: {
    list: tool({
      description: "List the notes.",
      input: obj({}),
      output: arr(note),
      run: async (_args, ctx) => (await ctx.execute<Static<typeof note>>('SELECT * FROM "note.Note" ORDER BY id')).rows,
    }),
  },
});
```

## To do more

| To | Read |
| --- | --- |
| check, run, look at or debug an app or a page pane, use `ko page`, style a page, use the sidebar | [APPS.md](APPS.md) |
| write a service, a table or a tool, read or watch data from a page, use `koapp search`, `query` or `call` | [DATA.md](DATA.md) |
| change the fields of a table that exists, rename or drop a table | [DATA.md](DATA.md), "Change the fields of a table" |
