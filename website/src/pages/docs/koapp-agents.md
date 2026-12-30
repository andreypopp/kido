---
layout: ../../layouts/Docs.astro
title: Agents
group: 'koapp: data'
order: 6
---

An agent in [koa](../koa-getting-started/) can use the services and the data of your project. It gets six tools for this. With them it finds the tools of your services, calls them, and reads and changes the tables with SQL.

For example, with the todo project of the [tutorial](../koapp-data-tutorial/) and its dashboard open, you can write to the agent:

> Add a todo item "Send the invoice" for tomorrow at 9, and tell me what is still open.

The agent looks for a tool that adds a todo item, reads its schema, and calls `todo.add`. Then it reads the open items, with `todo.list` or with a `SELECT`. The page of the todo app shows the new item at once, because its [live query](../koapp-sql/#live-queries) sees the commit of the agent.

## What the agent needs

- **koapp is installed.** The agent has the tools when `koapp` is on its `PATH`. You do not configure them. koa looks for `koapp` one time, when the agent opens. If you install koapp later, start the agent again or type `/reload`.
- **A dashboard runs in the same ko session** as the agent. The agent finds the project through the session, as a page does. It connects at the first use of a tool. If no dashboard runs, the tool says so, and the next use tries again.
- **The agent runs on your machine.** An agent that works in a runtime or on a remote host, and an agent that sends its commands to a runtime, do not have these tools. Subagents on your machine have them.

An agent has the same access as a page: all tools and all tables of the project. The [approval question](../koapp-dashboard/#the-approval-question) of the dashboard says this. Do not start a dashboard for a project whose data the agents of that session must not change.

## The six tools

Three tools are for the tools of your services:

| Tool | Arguments | What it does |
| --- | --- | --- |
| `service_search` | `query` (optional) | Finds tools of the services by name or description. Without a query it lists all. |
| `service_describe` | `name` | Gives one tool, by its full name such as `todo.add`, with the JSON Schema of its arguments and of its result. |
| `service_call` | `name`, `args` | Calls a tool with arguments and returns its result. A call can change data. |

Three tools are for the data:

| Tool | Arguments | What it does |
| --- | --- | --- |
| `data_search` | `query` (optional) | Finds tables by the name, title or description of a table or a field. Without a query it lists all. |
| `data_describe` | `table` | Gives one table, such as `todo.Todo`, with its fields, their JSON Schema and descriptions, and its indexes. |
| `data_query` | `sql`, `params` (optional) | Runs one SQL statement, with `$1`, `$2` for the parameters. It can read and it can write: `SELECT`, `INSERT`, `UPDATE` and `DELETE`. |

They are the same operations that a page has in `ko:app/data`: `search`, `describe`, `call`, `tables`, `describeTable` and `execute`. The same rules apply: [which SQL is allowed](../koapp-sql/#which-sql-is-allowed), the rules of the fields, and the [error kinds](../koapp-services/#errors).

Some points are special for an agent:

- `data_query` shows the agent 2,000 rows and 50 KB at most, and tells it how many rows it left out.
- If a tool of a service fails, the agent gets the message of the tool, and a warning that the tool can have saved changes before that.
- koa does not repeat a call or a query. After a lost connection during a write, ask the agent to check the result before it writes again.
- An agent cannot publish tools or declare tables.

## Write services that agents use well

An agent knows your service only from the text and the schemas that you give it.

- **Write the description of each tool for a reader who does not see the code.** Say what the tool does and when to use it: "Add a todo item. Schedule an event if the item has a due date."
- **Give a description to a field that is not clear from its name**: `str({ format: "date-time", description: "When the item is due, with a time zone." })`.
- **Use `id("Table")` for ids.** Its schema tells the agent the form of the id and gives an example.
- **Put the rules into the table.** `data_query` writes to a table directly, without your tool. A rule in the schema of the table, such as `minLength` or a unique list, applies there too. A check that is only in the code of a tool does not.
- **Write error messages for the agent.** When a tool throws, the agent reads the message. "Todo item not found." helps it; a stack does not, and the agent does not get one.

## Writes by an agent

`data_query` can change and delete rows, and there is no undo. The description of the tool tells the agent to prefer a tool of a service for a write. Each change of an agent is a commit as each other one. If the data has value, stop the dashboard and copy `.koapp/db`, `.koapp/db-wal` and `.koapp/db-shm` before you let an agent write, and tell the agent in your instructions which tables it must only read.
