import assert from "node:assert/strict";
import { test } from "node:test";
import { hostTools } from "./client.ts";
import { arr, id, obj, str, tool, type ClientOf, type Operations, type Static } from "./definitions.ts";
import { tableSchema } from "./table-schema.ts";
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

function hosted() {
  return hostTools({ socket: "/tmp/ko.sock", stateHome: "/tmp", instance: "", session: "", database: "", grant: "" },
    { signal: new AbortController().signal, onDispose() {} }).module;
}

// The type check keeps this list equal to the values which page-types.d.ts declares.
const declared: Record<keyof typeof import("./page-types.d.ts"), "host" | "page"> = {
  tool: "host", obj: "host", str: "host", int: "host", num: "host", bool: "host", arr: "host", opt: "host", lit: "host", map: "host",
  nullable: "host", union: "host", oneOf: "host", id: "host", newId: "host", service: "host",
  execute: "page", executeBatch: "page", watch: "page", call: "page", client: "page", search: "page", describe: "page",
  transact: "page", DataWatchError: "page", tables: "page", describeTable: "page",
};

test("the host gives each value of ko:app/data which not only a page has", () => {
  const listed = Object.entries(declared).filter(([, where]) => where === "host").map(([name]) => name);
  assert.deepEqual(Object.keys(hosted()).sort(), listed.sort());
});

test("union and oneOf work in a table, in a tool and with Static", async () => {
  const { obj, union, oneOf, lit, tool, service } = hosted();
  const item = obj({ kind: union([lit("a"), lit("b")]), size: oneOf(["s", "l"]) });
  const value: Static<typeof item> = { kind: "a", size: "l" };
  // @ts-expect-error no such value
  const wrong: Static<typeof item> = { kind: "c", size: "l" };
  const echo = tool({ description: "", input: item, output: item, async run(args) { return args; } });
  const definition = serviceDefinition(service("items", { tables: { Item: item }, tools: { echo } }))!;
  assert.doesNotThrow(() => tableSchema(definition.tables[0]![1]));
  assert.deepEqual(await echo.run(value, undefined as never), value);
  await assert.rejects(echo.run(wrong as never, undefined as never), /Invalid tool arguments/);
});

test("map works in a table, as a parameter and as a row", () => {
  const { obj, map, str, id, service } = hosted();
  const item = obj({ id: id("Item"), labels: map(str()), stops: map(obj({ city: str() })) });
  const row: Static<typeof item> = { id: "item_1" as Static<typeof item>["id"], labels: { a: "b" }, stops: { home: { city: "Bern" } } };
  const params: import("./data-values.ts").SqlValue[] = [row.labels, row.stops];
  const read = (value: import("./data-values.ts").SqlRow) => value as Static<typeof item>;
  assert.deepEqual(read(row).stops.home, params[1] && { city: "Bern" });
  // @ts-expect-error a value of the map is a string
  const wrong: Static<typeof item>["labels"] = { a: 1 };
  const definition = serviceDefinition(service("items", { tables: { Item: item } }))!;
  assert.doesNotThrow(() => tableSchema(definition.tables[0]![1]));
});

test("a tool drops a null which only says that an optional field is not there", async () => {
  const { obj, str, int, arr, opt, nullable, lit, union, tool } = hosted();
  const row = obj({ title: str(), note: opt(str()), due: opt(nullable(str())), any: opt(union([lit(null), lit("a")])) });
  const seen: unknown[] = [];
  const echo = tool({ description: "", input: obj({ value: str() }), output: row, async run() { return result as never; } });
  const result = { title: "t", note: null, due: null, any: null };
  assert.deepEqual(await echo.run({ value: "v" }, undefined as never), { title: "t", due: null, any: null });
  assert.deepEqual(result, { title: "t", note: null, due: null, any: null });
  await assert.rejects(tool({ description: "", input: obj({}), output: row, async run() { return { title: null } as never; } })
    .run({}, undefined as never), /tool result at \/title/);
  await assert.rejects(tool({ description: "", input: obj({}), output: row, async run() { return { title: "t", other: null } as never; } })
    .run({}, undefined as never), /tool result at \/other/);
  await assert.rejects(tool({ description: "", input: obj({}), output: arr(str()), async run() { return [null] as never; } })
    .run({}, undefined as never), /tool result at \/0/);
  const take = tool({ description: "", input: obj({ all: arr(row), box: opt(nullable(row)), size: opt(int()), either: opt(union([lit("x"), lit("y")])), free: opt({} as ReturnType<typeof str>) }), output: obj({}),
    async run(args) { seen.push(args); return {}; } });
  await take.run({ all: [{ title: "t", note: null }], box: { title: "b", note: null }, size: null, either: null, free: null } as never, undefined as never);
  assert.deepEqual(seen, [{ all: [{ title: "t" }], box: { title: "b" }, free: null }]);
});

test("a null under items stays where the schema has prefixItems", async () => {
  const { obj, str, opt, nullable, tool } = hosted();
  const output = { type: "array", prefixItems: [obj({ a: opt(nullable(str())) })], items: obj({ a: opt(str()) }) };
  const echo = tool({ description: "", input: obj({}), output: output as never, async run() { return [{ a: null }] as never; } });
  assert.deepEqual(await echo.run({}, undefined as never), [{ a: null }]);
});
