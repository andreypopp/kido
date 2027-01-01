---
layout: ../../layouts/Docs.astro
title: Tables of outside data
group: 'koapp: data'
order: 4
---

Use a [table](../koapp-tables/) with a `source` when the data has a home already, such as files, and people or programs also change it there. The service copies the data into the table and follows its changes. With `write`, a change by SQL goes to the home first.

For the reader it is a normal table, with joins, indexes and [live queries](../koapp-sql/). Here, the list in `links.json` of the project is the table `"links.Link"`. The file must exist, with `[]` as its smallest content:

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

[`notes.ts`](https://github.com/andreypopp/kido/blob/main/webview/app/examples/notes/notes.ts) in the repository is a larger example: each Markdown file of a directory is one row.

## The table

- Such a table can declare its own `id`, a required `str()`, such as a file name. Another table refers to it with `str()`. Without it, the table has the usual [row id](../koapp-tables/#row-ids).
- When the service does not run, a read gives the last copy and a write is refused.
- A page cannot import the type of a service that imports `node:` modules: `koapp check` refuses it. The page uses SQL, and `call` for the tools.

## `start`: bring the data in

- `rows.replace(list)` gives the complete set: it deletes each row that is not in the list. `rows.put` inserts or updates one row or a list of rows by `id`. `rows.delete` takes one id or a list. A row that is equal to the stored one is no change.
- Use this order: start to watch, read all, call `replace`, then handle the events one after the other.
- A watcher can lose an event. Read all again from time to time, such as each minute: an equal row is no change.
- Call `replace` first. Before it ends, or before `start` returns, each SQL write is refused with `still reads its rows. Try again.`
- A `start` that returns has done its work. Its table still takes writes.
- If `start` throws, only its service stops. It starts again and reads all.
- The signal aborts when the service stops. End the work then.

## `write`: take the changes of SQL

`write(changes, signal)` is optional. Without it, SQL cannot change the table.

- It gets the net change of one transaction, with one entry for each id. An entry without `before` is an insert, and one without `after` is a delete. A changed id is one delete and one insert.
- It runs before the commit, and the caller gets its result only after that. If `write` throws, nothing is saved and the caller gets the message.
- Compare the outside with `before`, and throw if it is different: somebody changed it, and the table does not have that change yet.
- Check all entries before you change something. If a throw can leave a part changed, the source must see its own change and bring it in with `rows`, as a file watcher does.
- It cannot use the database. It must not wait for a lock whose holder waits for `rows`.
- All other writes of the dashboard wait while `write` runs. If another one waits, `write` has 10 seconds.
- When the outside can be ahead of the table, for example after those 10 seconds, the service starts again and reads all: the outside wins.

## Limits

One row, and the change of one table in one transaction, can have 15.9 MiB. An id can have 128 KiB. A larger row or id is an error of the source: its service stops and tries again until the row is smaller. A larger change by SQL is refused.

## Give a source to a table with rows

First write the rows to the outside, because the first `replace` deletes each row that is not there. Then add `source` and run `koapp migrate --empty links.Link`. The removal of a `source` needs [`koapp migrate`](../koapp-tables/#change-the-fields-of-a-table) too.
