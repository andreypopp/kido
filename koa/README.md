# Koa

For setup and checks, see [Develop Koa](../docs/dev-koa.md).

## Use dashboard tools

An agent in a host pane of ko has the dashboard tools when `koapp` is on
its `PATH`. Koa looks for `koapp` once, when the agent opens. If you
install it later, start the agent again or type `/reload`.

Start `koapp dashboard` in the project directory, in the same ko
session. Approve the project. Koa connects at the first use of a tool.
If no dashboard runs, the tool says so, and the next use tries again.

- `service_search` finds service tools by name or description. An empty
  query lists them.
- `service_describe` shows the input and output schemas of a service tool.
- `service_call` calls a service tool with the supplied arguments. A call
  can change data. If the tool fails, the agent gets its message and the
  warning that the tool can have saved changes before that.
- `data_search` finds tables by the name, title or description of a table
  or a field. An empty query lists them.
- `data_describe` shows the fields of a table with their JSON Schema.
- `data_query` runs one SQL statement on the tables of the services. It has
  the rights of `execute` in a service: it can read and change rows, but
  it cannot change a table definition or control a transaction. The agent
  sees at most 2,000 rows and 50 KB, and the number of rows left out.

Koa can repeat a search or description request after a restart. It does
not repeat a call or a query. If the connection fails during a write,
check the result before you ask for another write.

Each host agent in this process tree, including each host subagent,
uses its own `koa:<session-id>` identity. An agent does not publish
tools. Browser sessions, agents inside a runtime and agents that route
commands to a runtime cannot use the dashboard tools.
