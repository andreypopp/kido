import assert from "node:assert/strict";
import { test } from "node:test";
import { arr, id, obj, str, tool, type ClientOf, type Operations } from "./definitions.ts";
import { service, serviceDefinition } from "./service.ts";

const event = obj({ id: id("Event"), title: str() });
const calendar = service("calendar", { tables: { Event: event }, tools: {
  schedule: tool({ description: "", input: obj({ title: str() }), output: event, async run({ title }) { return { id: "x", title }; } }),
  list: tool({ description: "", input: obj({}), output: arr(event), async run() { return []; } }),
} });
const add = tool({ description: "", input: obj({ title: str() }), output: event, async run({ title }, ctx) {
  return ctx.transact(async tx => tx.client<typeof calendar>("calendar").schedule({ title }));
} });
const todo = service("todo", {
  title: "Todo",
  tables: { Todo: { schema: event, indexes: [["title desc"]], unique: [{ on: ["title"], where: "title = ''" }] } },
  tools: { add },
  start(self, signal) {
    const timer = setInterval(() => void self.client<typeof calendar>("calendar").list(), 1000);
    signal.throwIfAborted();
    return () => clearInterval(timer);
  },
});

/** Only tsc reads this. */
export function types(client: Operations["client"]) {
  const todos = client<typeof todo>("todo");
  const added: Promise<{ title: string }> = todos.add({ title: "x" });
  const same: ClientOf<typeof todo> = todos;
  void client<typeof calendar>("calendar").list();
  // @ts-expect-error wrong name
  client<typeof todo>("calendar");
  // @ts-expect-error wrong argument
  void todos.add({ title: 1 });
  // @ts-expect-error unknown tool
  void todos.nope();
  // @ts-expect-error unknown option
  service("s", { tabels: {} });
  // @ts-expect-error not tool()
  service("s", { tools: { x: { description: "" } } });
  // @ts-expect-error lifecycle is the host's
  service("s", { start(self) { self.ready(); } });
  service("s", { async start() {} });
  return [added, same];
}

test("only a value of service() is a definition, and its errors name the service", () => {
  assert.equal(serviceDefinition(todo)?.name, "todo");
  assert.equal(serviceDefinition({ ...todo }), undefined);
  assert.equal(serviceDefinition(undefined), undefined);
  assert.equal(serviceDefinition(service("bare"))?.tables.length, 0);
  assert.throws(() => service("No Name"), { name: "TypeError", message: 'Service "No Name": Invalid service name.' });
  assert.throws(() => service("s", { title: 1 as never }), { message: 'Service "s": Expected title to be a string.' });
  assert.throws(() => service("s", { tables: [] as never }), { message: 'Service "s": Expected tables to be an object.' });
});
