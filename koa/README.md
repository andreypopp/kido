# Koa

For setup and checks, see [Develop Koa](../docs/dev-koa.md).

## Use dashboard tools

Start `koapp dashboard` in the project directory. Approve the project.
In another host pane of the same ko session, start `koa --tools`.
Without this flag, Koa does not add the dashboard tools.

- `kodb_search` finds tools by name or description. An empty query lists them.
- `kodb_describe` shows the input and output schemas for a tool.
- `kodb_call` calls a tool with the supplied arguments. A call can change data.

Koa can repeat a search or description request after a restart. It does
not repeat a call. If the connection fails during a write, check the
result before you ask for another write.

Each host agent in this process tree, including each host subagent,
uses its own `koa:<session-id>` identity. An agent does not publish
tools. A peer in a new pane does not inherit the flag. Browser sessions,
agents inside a runtime and agents that route commands to a runtime
cannot use the dashboard tools.
