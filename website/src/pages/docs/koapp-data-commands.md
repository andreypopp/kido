---
layout: ../../layouts/Docs.astro
title: Data from a terminal
group: 'koapp: data'
order: 6
---

Five commands of `koapp` use the services and the data of a running dashboard from a terminal. With them you look at the data while you write an app, and you use the data in a shell script.

```sh
koapp search todo
koapp describe todo.add
koapp call todo.add '{"title":"Buy milk"}'
koapp query 'SELECT id, title FROM "todo.Todo" WHERE done = $1' false
koapp watch 'SELECT id, title FROM "todo.Todo" WHERE done = false'
```

The examples use the todo project of the [tutorial](../koapp-data-tutorial/).

## What the commands need

- **A dashboard runs in the same ko session.** Run the commands in a pane of the session in which `koapp dashboard` runs. They find the project through the session, so the directory in which you run them has no effect. They never start a dashboard. Without one, a command prints `No dashboard runs in this ko session.` and ends with the status 1.
- **The pane is on your machine.** The commands do not work in a runtime or outside of ko.

A command has the same access as a page: all tools and all tables of the project.

## Find and describe: `search`, `describe`

`koapp search [TEXT]` prints one line for each tool and each table that matches the text. Without a text, it prints all:

```sh
$ koapp search calendar
{"kind":"table","name":"calendar.Event"}
{"kind":"tool","name":"calendar.list","description":"List all events in time order.","ready":true}
{"kind":"tool","name":"calendar.schedule","description":"Schedule an event in the calendar.","ready":true}
```

- `kind` is `tool` or `table`.
- `ready` of a tool says if its service runs at the moment.
- A table also has its `title` and `description`, if the service file gives them.

`koapp describe NAME` prints one tool or one table in full, as JSON on several lines. For a tool you get the JSON Schema of its arguments (`input`) and of its result (`output`). For a table you get the JSON Schema of a row and the indexes:

```sh
$ koapp describe todo.add
{
  "kind": "tool",
  "name": "todo.add",
  "description": "Add a todo item. Schedule an event if the item has a due date.",
  "input": {
    "type": "object",
    "properties": {
      "title": { "type": "string", "minLength": 1, "pattern": "\\S" },
      "dueTo": { "type": "string", "format": "date-time" }
    },
    "required": ["title"],
    "additionalProperties": false
  },
  "output": { ... }
}
```

The output here is shortened. If a tool and a table have the same name, the command prints both. For a name that does not exist, it prints near names:

```sh
$ koapp describe todo.lis
No tool or table has the name "todo.lis". Near names: calendar.list, todo.list.
```

## Call a tool: `call`

`koapp call TOOL [JSON]` calls a tool and prints its result as one line of JSON. The arguments are one JSON object. Put it in single quotes, so that the shell does not change it:

```sh
$ koapp call todo.add '{"title":"Call Ana","dueTo":"2031-06-07T10:00:00+02:00"}'
{"id":"todo_06hcpjk2a3c3gj8jfrwh","title":"Call Ana","dueTo":"2031-06-07T08:00:00.000000Z","done":false,"eventId":"event_06hcpjk2a3c3gg3m2v1x"}
```

- Without the JSON, the arguments are `{}`: `koapp call todo.list`.
- With `-` in place of the JSON, the command reads the object from its input: `echo '{"title":"Buy milk"}' | koapp call todo.add -`.

If the tool fails, the command prints the message of the tool and says if the tool ran:

```sh
$ koapp call todo.add '{"title":""}'
Invalid tool arguments at /title: expected at least 1 characters
The tool did not run.
```

When a tool throws an error of its own, the second line is `The tool can have run and saved changes. Check before you call it again.`

## Read and write: `query`

`koapp query SQL [PARAM...]` runs one SQL statement, with the same rules as [`execute`](../koapp-sql/#execute). It prints each row as one line of JSON:

```sh
$ koapp query 'SELECT id, title FROM "todo.Todo" WHERE done = $1 AND title = $2' false '"Buy milk"'
{"id":"todo_06hcpjk1xgn7xnje0s8f","title":"Buy milk"}
```

A field that holds a list or an object prints as a list or an object, inside the row:

```sh
$ koapp query 'SELECT name, tags, address FROM "contacts.Person" ORDER BY name'
{"name":"Ana","tags":["family","bern"],"address":null}
{"name":"Ben","tags":["work"],"address":{"city":"Bern","zip":"3000"}}
```

Put the statement in single quotes: it has double quotes around the table name, and `$1` must not reach the shell as a variable.

### Parameters are JSON

Each parameter after the statement is one JSON value. Thus the command can tell the number `5` from the text `"5"`:

| You want | You write |
| --- | --- |
| A number | `5` or `1.5` |
| A boolean | `true` or `false` |
| No value | `null` |
| A text | `'"ana"'`: JSON quotes inside shell quotes |
| A list or an object, for a [field of that kind](../koapp-sql/#lists-and-objects) | `'["work"]'` or `'{"city":"Bern","zip":"3000"}'` |

A bare word is an error, with the status 124:

```sh
$ koapp query 'SELECT id FROM "todo.Todo" WHERE title = $1' ana
koapp: The parameter ana is not a JSON value with safe numbers. Write text with JSON quotes inside shell quotes: '"ana"'.
```

In a script, let `jq` make the JSON text from a shell variable:

```sh
title='Call "Ana"'
koapp query 'SELECT id FROM "todo.Todo" WHERE title = $1' "$(jq -n --arg v "$title" '$v')"
```

### Writes

`query` can also write. A write prints the number of changed rows as a message, not as data:

```sh
$ koapp query 'UPDATE "todo.Todo" SET title = $1 WHERE title = $2' '"Call Ana today"' '"Call Ana"'
1 row changed
```

With `RETURNING`, a write prints the rows as a read does:

```sh
$ koapp query 'DELETE FROM "todo.Todo" WHERE done = true RETURNING id, title'
{"id":"todo_06hcpjk1xgn7xnje0s8f","title":"Buy milk"}
```

A write with SQL does not go through the tools of the service. The rules of the table apply, the checks in the code of a tool do not. There is no undo.

### Long statements

With `-` in place of the statement, the command reads it from its input:

```sh
koapp query - 5 < report.sql
```

The `5` is the parameter `$1` of the statement in the file.

## See changes: `watch`

`koapp watch SQL [PARAM...]` keeps a [live query](../koapp-sql/#live-queries) open and prints one line for each row that changes. It runs until you stop it with Control-C.

```sh
$ koapp watch 'SELECT id, title, done FROM "todo.Todo" WHERE done = false'
{"added":{"id":"todo_06hcpjk1xgn7xnje0s8f","title":"Buy milk","done":false}}
{"changed":{"id":"todo_06hcpjk2a3c3gj8jfrwh","title":"Call Ana today","done":false},"was":{"title":"Call Ana"}}
{"removed":{"id":"todo_06hcpjk1xgn7xnje0s8f","title":"Buy milk","done":false}}
```

Each line is one of three objects:

- `{"added": row}`: a row that is new in the result.
- `{"removed": row}`: a row that left the result. In the example, somebody completed the item, so it no longer fits `done = false`.
- `{"changed": row, "was": {...}}`: a row with new values. `was` has the old values of the columns that changed.

Two options change what you see:

- **`--initial`** prints also the rows that are in the result at the start, as added rows. Without it, the command prints only later changes.
- **`--no-removed`** prints no removed rows.

Some rules:

- **Select the `id`.** If each row of the result has an `id`, the command follows a row by it, and an update is one `changed` line. Without an `id`, an update is a `removed` line and an `added` line, as in a query with `GROUP BY`.
- Rows that only change their place in the order are no change.
- The command compares a list or an object by its content. A write that only changes the order of the keys or the spaces of the stored text is no change.
- The command keeps the complete result in memory and compares it at each change. Give it a query with a small result.
- In a terminal, the command prints `watching, N rows` when it starts, as a message.
- When the dashboard stops, the command prints `The connection to the dashboard is lost.` and ends with the status 1. It does not connect again. Start it again with `--initial` to see also what changed in between.

## Use the commands in a script

Data goes to the standard output, one JSON object for each line, except for `describe`. All messages and errors go to the standard error. Thus you can pipe the output into `jq`:

```sh
# The titles of the open items, as plain text.
koapp query 'SELECT title FROM "todo.Todo" WHERE done = false' | jq -r .title

# The id of one item, in a variable.
id=$(koapp query 'SELECT id FROM "todo.Todo" WHERE title = $1' '"Buy milk"' | jq -r .id)
koapp call todo.complete "{\"id\":\"$id\"}"

# Run a program for each new item.
koapp watch --no-removed 'SELECT id, title FROM "todo.Todo" WHERE done = false' |
  jq -r --unbuffered '.added.title // empty' |
  while read -r title; do echo "New item: $title"; done
```

The exit status of each command:

| Status | Meaning |
| --- | --- |
| 0 | Success. Also when the reader of the output closed it, as `head` does, and when you stop `watch` with Control-C. |
| 1 | An error: no dashboard, an error of the statement or of the tool, a lost connection. Also Control-C during `query`, `call`, `search` or `describe`. |
| 124 | Wrong arguments: an unknown option, a parameter that is not JSON, a missing statement. |

No command repeats a statement or a call. If the connection breaks during a write, or you stop the command then, it tells you that the outcome is unknown. Read the data before you run the write again.

A number in a result that a JSON number cannot hold exactly, above 9007199254740991, is an error. Select it as text: `CAST(n AS TEXT)`.

## What a tool sees

For a tool, the caller of each of these commands is the service `koapp:cli`, in [`ctx.caller`](../koapp-services/#the-context-of-a-tool). The name is the same in each terminal. A tool cannot tell which person or program ran the command.
