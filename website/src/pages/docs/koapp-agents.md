---
layout: ../../layouts/Docs.astro
title: Agents
group: 'koapp: data'
order: 6
---

<!-- PENDING: data-module -->

An agent in [koa](../koa-getting-started/) can use the services and the data of your project. It gets six tools for this. With them it finds the tools of your services, calls them, and reads and changes the tables with SQL.

<!-- PENDING: agent-tools -->

For example, with the todo project of the [tutorial](../koapp-data-tutorial/) and its dashboard open, you can write to the agent:

> Add a todo item "Send the invoice" for tomorrow at 9, and tell me what is still open.

The agent looks for a tool that adds a todo item, reads its schema, and calls `todo.add`. Then it reads the open items, with `todo.list` or with a `SELECT`. The page of the todo app shows the new item at once, because its [live query](../koapp-sql/#live-queries) sees the commit of the agent.

## What the agent needs

- **koapp is installed.** The tools are on by default when koa finds koapp. You do not configure them.
- **A dashboard runs in the same ko session** as the agent. The agent finds the project through the session, as a page does. Without a dashboard, a call fails and tells the agent the reason.
- **The agent runs on your machine.** An agent that works in a runtime or on a remote host does not have these tools.

An agent has the same access as a page: all tools and all tables of the project. The [approval question](../koapp-dashboard/#the-approval-question) of the dashboard says this. Do not start a dashboard for a project whose data the agents of that session must not change.

## The six tools

<!-- PENDING: agent-tools -->

Three tools are for the tools of your services:

| Tool | What it does |
| --- | --- |
| `service_search` | Lists the tools of the services that run, with their names and descriptions. With a text, it lists the tools that match. |
| `service_describe` | Gives one tool, by its full name such as `todo.add`, with the schema of its arguments and of its result. |
| `service_call` | Calls a tool with arguments and returns its result. |

Three tools are for the data:

| Tool | What it does |
| --- | --- |
| `data_search` | Lists the tables of the project. |
| `data_describe` | Gives one table, such as `todo.Todo`, with its fields, their types and rules, and its indexes. |
| `data_query` | Runs one SQL statement. It can read and it can write: `SELECT`, `INSERT`, `UPDATE` and `DELETE`. |

They are the same operations that a page has in `ko:app/data`: `search`, `describe`, `call` and `execute`. The same rules apply: [which SQL is allowed](../koapp-sql/#which-sql-is-allowed), the rules of the fields, and the [error kinds](../koapp-services/#errors).

## Write services that agents use well

An agent knows your service only from the text and the schemas that you give it.

- **Write the description of each tool for a reader who does not see the code.** Say what the tool does and when to use it: "Add a todo item. Schedule an event if the item has a due date."
- **Give a description to a field that is not clear from its name**: `str({ format: "date-time", description: "When the item is due, with a time zone." })`.
- **Use `id("Table")` for ids.** Its schema tells the agent the form of the id and gives an example.
- **Put the rules into the table.** `data_query` writes to a table directly, without your tool. A rule in the schema of the table, such as `minLength` or a unique list, applies there too. A check that is only in the code of a tool does not.
- **Return an expected failure as a value**, not as a thrown error. A thrown error reaches the agent as "outcome unknown", without your text. See [An error in your tool](../koapp-services/#an-error-in-your-tool).

## Writes by an agent

`data_query` can change and delete rows, and there is no undo. Each change of an agent is a commit as each other one. If the data has value, stop the dashboard and copy `.koapp/db`, `.koapp/db-wal` and `.koapp/db-shm` before you let an agent write, and tell the agent in your instructions which tables it must only read.
