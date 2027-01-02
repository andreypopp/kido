import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { hostTools } from "./client.ts";
import { arr, bool, id, int, nullable, obj, oneOf, opt, str, tool, type ClientOf, type Operations, type Static } from "./definitions.ts";
import { tableFunction } from "./functions.ts";
import { tableSchema } from "./table-schema.ts";
import { runDefinition, service, serviceDefinition, table } from "./service.ts";
import { dataClient } from "./data-client.ts";
import type { Service } from "./service-types.ts";

const event = obj({ id: id("Event"), title: str() });
const eventTable = table("Event", { title: str() }, { indexes: [["title desc"]], unique: [{ on: ["title"], where: "title = ''" }] });
const calendar = service("calendar", { tables: [eventTable], tools: {
  schedule: tool({ description: "", input: obj({ title: str() }), output: event, async run({ title }) { return { id: "x", title }; } }),
  list: tool({ description: "", input: obj({}), output: arr(event), async run() { return []; } }),
} });
const add = tool({ description: "", input: obj({ title: str() }), output: event, async run({ title }, ctx) {
  return ctx.transact(async tx => tx.client<typeof calendar>("calendar").schedule({ title }));
} });
const todo = service("todo", {
  title: "Todo",
  tables: [table("Todo", { title: str() })],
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
  service("s", { start(self) { void self.changed("issues"); } });
  tool({ description: "", input: obj({}), output: str(), async run(_, ctx) { await ctx.changed("issues"); return ""; } });
  tableFunction({ description: "", input: obj({}), output: obj({ n: int() }), run: (_, context) => {
    // @ts-expect-error run() cannot say that its own rows are old
    void context.changed;
    return [];
  } });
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
  assert.throws(() => service("s", { tables: {} as never }), { message: 'Service "s": Expected tables to be a list of table(name, fields, options).' });
});

function hosted() {
  return hostTools({ socket: "/tmp/ko.sock", stateHome: "/tmp", instance: "", session: "", database: "", grant: "" },
    { signal: new AbortController().signal, onDispose() {} }).module;
}

// The type check keeps this list equal to the values which page-types.d.ts declares.
const declared: Record<keyof typeof import("./page-types.d.ts"), "host" | "page"> = {
  tool: "host", obj: "host", str: "host", int: "host", num: "host", bool: "host", arr: "host", opt: "host", lit: "host", map: "host",
  nullable: "host", union: "host", oneOf: "host", id: "host", newId: "host", service: "host", table: "host", tableFunction: "host",
  execute: "page", executeBatch: "page", watch: "page", call: "page", client: "page", search: "page", describe: "page",
  transact: "page", DataWatchError: "page", tables: "page", describeTable: "page",
};

test("the host gives each value of ko:app/data which not only a page has", () => {
  const listed = Object.entries(declared).filter(([, where]) => where === "host").map(([name]) => name);
  assert.deepEqual(Object.keys(hosted()).sort(), listed.sort());
});

test("union and oneOf work in a table, in a tool and with Static", async () => {
  const { obj, union, oneOf, lit, tool, service, table } = hosted();
  const fields = { kind: union([lit("a"), lit("b")]), size: oneOf(["s", "l"]) };
  const item = obj(fields);
  const value: Static<typeof item> = { kind: "a", size: "l" };
  // @ts-expect-error no such value
  const wrong: Static<typeof item> = { kind: "c", size: "l" };
  const echo = tool({ description: "", input: item, output: item, async run(args) { return args; } });
  const definition = serviceDefinition(service("items", { tables: [table("Item", fields)], tools: { echo } }))!;
  assert.doesNotThrow(() => tableSchema(definition.tables[0]!.schema));
  assert.deepEqual(await echo.run(value, undefined as never), value);
  await assert.rejects(echo.run(wrong as never, undefined as never), /Invalid tool arguments/);
});

test("map works in a table, as a parameter and as a row", () => {
  const { obj, map, str, id, service, table } = hosted();
  const fields = { labels: map(str()), stops: map(obj({ city: str() })) };
  const item = obj({ id: id("Item"), ...fields });
  const row: Static<typeof item> = { id: "item_1" as Static<typeof item>["id"], labels: { a: "b" }, stops: { home: { city: "Bern" } } };
  const params: import("./data-values.ts").SqlValue[] = [row.labels, row.stops];
  const read = (value: import("./data-values.ts").SqlRow) => value as Static<typeof item>;
  assert.deepEqual(read(row).stops.home, params[1] && { city: "Bern" });
  // @ts-expect-error a value of the map is a string
  const wrong: Static<typeof item>["labels"] = { a: 1 };
  const definition = serviceDefinition(service("items", { tables: [table("Item", fields)] }))!;
  assert.doesNotThrow(() => tableSchema(definition.tables[0]!.schema));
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

const invoiceFields = { number: int({ minimum: 1 }), customerId: id("Customer"), status: oneOf(["open", "paid", "void"]) };
const invoice = table("Invoice", invoiceFields, { indexes: [["customerId", "number desc"]], unique: [["number"]] });
const plain = obj({ id: id("Invoice"), ...invoiceFields });

/** Only tsc reads this. */
export function tableTypes() {
  const one = {} as Static<typeof plain>;
  const two = {} as Static<typeof invoice>;
  const same: [Static<typeof invoice>, Static<typeof plain>] = [one, two];
  const status: "open" | "paid" | "void" = two.status;
  const lists: [Static<ReturnType<typeof arr<Static<typeof plain>>>>] = [{} as Static<ReturnType<typeof arr<Static<typeof invoice>>>>];
  const nested = obj({ a: arr(invoice), b: nullable(invoice), c: opt(invoice), d: invoice });
  const nestedPlain = obj({ a: arr(plain), b: nullable(plain), c: opt(plain), d: plain });
  const both: [Static<typeof nested>, Static<typeof nestedPlain>] = [{} as Static<typeof nestedPlain>, {} as Static<typeof nested>];
  tool({ description: "", input: invoice, output: invoice, async run(args) { return { ...args, number: args.number + 1 }; } });
  // @ts-expect-error id is there already
  table("Invoice", { id: id("Invoice") });
  // @ts-expect-error not a field
  table("Invoice", invoiceFields, { indexes: [["total"]] });
  // @ts-expect-error not a field
  table("Invoice", invoiceFields, { unique: [{ on: ["total desc"], where: "1" }] });
  // @ts-expect-error wrong option
  table("Invoice", invoiceFields, { indexs: [] });
  table("Invoice", invoiceFields, { indexes: [["id", "status asc"]] });
  // @ts-expect-error obj() is not a table
  service("s", { tables: [plain] });
  // @ts-expect-error a copy is not a table
  service("s", { tables: [{ ...invoice }] });
  return [same, status, lists, both];
}

test("table() gives a plain object schema with id first, and hides the name and the lists", () => {
  assert.deepEqual(Object.keys(invoice.properties as object), ["id", "number", "customerId", "status"]);
  assert.equal(JSON.stringify(invoice), JSON.stringify(plain));
  const titled = table("Invoice", invoiceFields, { title: "T", description: "D" });
  assert.equal(JSON.stringify(titled), JSON.stringify(obj({ id: id("Invoice"), ...invoiceFields }, { title: "T", description: "D" })));
  assert.deepEqual(Reflect.ownKeys(invoice), Reflect.ownKeys(plain));
  assert.equal(inspect(invoice, { showHidden: true, depth: 20 }), inspect(plain, { showHidden: true, depth: 20 }));
  const contract = (output: typeof plain) => { const made = tool({ description: "", input: obj({}), output, async run() { return {} as never; } }); return JSON.stringify(made.output); };
  assert.equal(contract(invoice), contract(plain));
});

test("service() takes only the values of table(), each name once", () => {
  const bad = (entry: unknown) => () => service("billing", { tables: [invoice, entry as never] });
  const message = 'Service "billing": tables[1] is not a table. Make it with table(name, fields, options).';
  for (const entry of [plain, { ...invoice }, structuredClone(invoice), JSON.parse(JSON.stringify(invoice)), { schema: plain, indexes: [] }, "Invoice", null, 1, undefined]) {
    assert.throws(bad(entry), { name: "TypeError", message });
  }
  assert.throws(() => service("billing", { tables: new Array(1) }), { message: message.replace("tables[1]", "tables[0]") });
  assert.throws(() => service("billing", { tables: { Invoice: plain } as never }),
    { name: "TypeError", message: 'Service "billing": Expected tables to be a list of table(name, fields, options).' });
  assert.throws(() => service("billing", { functions: { issues: {} as never } }),
    { name: "TypeError", message: 'Service "billing": functions.issues is not a table function. Make it with tableFunction().' });
  assert.throws(() => service("billing", { tables: [invoice, table("Invoice", {})] }),
    { name: "TypeError", message: 'Service "billing": Two tables have the name "Invoice".' });
  assert.throws(() => service("billing", { tables: [invoice, table("INVOICE", {})] }),
    { name: "TypeError", message: 'Service "billing": Two tables have the name "INVOICE". Upper and lower case are the same.' });
});

test("table() names the table in each error", () => {
  const cases: [() => unknown, string][] = [
    [() => table("No Name", {}), '"No Name" is not a table name.'],
    [() => table("Invoice", 1 as never), 'Table "Invoice": Expected the fields to be an object.'],
    [() => table("Invoice", [] as never), 'Table "Invoice": Expected the fields to be an object.'],
    [() => table("Invoice", { id: str() } as never), 'Table "Invoice": The field "id" is there already. Remove it.'],
    [() => table("Invoice", {}, null as never), 'Table "Invoice": Expected the options to be an object.'],
    [() => table("Invoice", {}, { indexs: [] } as never), 'Table "Invoice": Unknown option "indexs".'],
    [() => table("Invoice", {}, { title: 1 as never }), 'Table "Invoice": Expected title to be a string.'],
    [() => table("Invoice", {}, { description: 1 as never }), 'Table "Invoice": Expected description to be a string.'],
    [() => table("Invoice", {}, { indexes: [["x" as never]] }), 'Table "Invoice": Index indexes[0]: "x" is not a field of the table.'],
    [() => table("Invoice", {}, { unique: "id" as never }), 'Table "Invoice": Option "unique" must be a list of indexes.'],
    [() => table("Invoice", {}, { indexes: [["id"]], unique: [["id"], ["id asc"]] }), 'Table "Invoice": Index on id is listed twice.'],
  ];
  for (const [make, message] of cases) assert.throws(make, { name: "TypeError", message });
});

async function defined(run: (define: Service["define"]) => Promise<void>) {
  const sent: string[] = [];
  const client = dataClient({ signal: new AbortController().signal,
    async request(op) { sent.push(JSON.stringify(op)); return { type: "defined" }; } });
  await run(client.define);
  return sent;
}

test("runDefinition sends the bytes of obj() with define(), in the order of the list", async () => {
  const fields = { note: opt(str()), due: nullable(str()), tags: arr(str()), address: obj({ city: str() }), done: bool() };
  const names = { title: "Items", description: "All items." };
  const lists = { indexes: [["note", "due desc"], { on: ["done"], where: "done = 0" }], unique: [["id", "due"]] } as const;
  const item = table("X", fields, { ...names, indexes: [["note", "due desc"], { on: ["done"], where: "done = 0" }], unique: [["id", "due"]] });
  const old = obj({ id: id("X"), ...fields }, names);
  const definition = serviceDefinition(service("s", { tables: [item, table("Y", {})] }))!;
  const steps: string[] = [];
  const sent = await defined(async define => {
    await runDefinition(definition, { define, defineFunctions: async () => {}, register: async () => {}, ready: async () => {} } as never, new AbortController().signal,
      { step: (label, work) => { steps.push(label); return work(); }, source() {}, write: (_, work) => work(), start: async () => {} });
  });
  assert.equal(sent[0], (await defined(define => define("X", old, lists)))[0]);
  assert.equal(sent[1], (await defined(define => define("Y", obj({ id: id("Y") }))))[0]);
  assert.deepEqual(steps, ["Define table functions", 'Define table "X" and its indexes', 'Define table "Y"', "Register tools", "Report readiness"]);
});

test("an error of define() has one label", async () => {
  let deep = str() as ReturnType<typeof arr>;
  for (let level = 0; level < 70; level++) deep = arr(deep) as typeof deep;
  const client = dataClient({ signal: new AbortController().signal, async request() { return { type: "defined" }; } });
  for (const fields of [{ a: undefined as never }, { a: deep }, { a: str({ description: "x".repeat(1 << 20) }) }]) {
    const definition = serviceDefinition(service("s", { tables: [table("A", fields)] }))!;
    await assert.rejects(runDefinition(definition, { define: client.define, defineFunctions: async () => {} } as never, new AbortController().signal,
      { step: (_, work) => work(), source() {}, write: (_, work) => work(), start: async () => {} }), (error: Error) => /^Table "A": (?!Table)/.test(error.message));
  }
});

test("a later change of the caller's lists does nothing", async () => {
  const on = ["title"], indexes = [on, { on: ["title desc"], where: "1" }];
  const item = table("Item", { title: str() }, { indexes: indexes as never });
  on.push("id"); indexes.push(["id"]);
  const definition = serviceDefinition(service("s", { tables: [item] }))!;
  assert.deepEqual(definition.tables[0]!.indexes, [["title"], { on: ["title desc"], where: "1" }]);
});

test("runDefinition registers the whole list, also an empty one, and labels its errors", async () => {
  const run = async (definition: object, refuse?: Error) => {
    const registered: string[][] = [];
    await runDefinition(serviceDefinition(definition)!, {
      async defineFunctions() {},
      async register(tools: object) {
        if (refuse) throw refuse;
        registered.push(Object.keys(tools));
      },
      async ready() {},
    } as unknown as Service, new AbortController().signal, { step: (_, work) => work(), source() {}, write: (_, work) => work(), start: async () => {} });
    return registered;
  };
  const one = (text = "") => tool({ description: "", input: obj({}, { description: text }), output: str(), async run() { return ""; } });
  const many = (count: number, text?: string) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`t${at}`, one(text)]));
  assert.deepEqual(await run(service("none")), [[]]);
  await assert.rejects(run(service("s", { tools: { a: one() } }), new Error("The tool is taken.")),
    { message: "Tools: The tool is taken." });
  await assert.rejects(run(service("s", { tools: many(65) })), { message: "Tools: A service can have at most 64 tools." });
  await assert.rejects(run(service("s", { tools: many(64, "x".repeat(20_000)) })), { message: "Tools: The definitions are larger than 1 MiB." });
});

/** Only tsc reads this. */
export function sourceTableTypes() {
  const note = table("Note", { id: str({ minLength: 1 }), text: str() }, {
    indexes: [["text"]],
    source: {
      async start(rows, signal) {
        signal.throwIfAborted();
        await rows.replace([{ id: "/a", text: "x" }]);
        await rows.put({ id: "/a", text: "y" });
        await rows.delete(["/a"]);
        // @ts-expect-error a field is missing
        await rows.put({ id: "/a" });
        // @ts-expect-error wrong type
        await rows.replace([{ id: 1, text: "x" }]);
      },
      write(changes, signal) {
        signal.throwIfAborted();
        const text: string | undefined = changes[0]?.before?.text ?? changes[0]?.after?.id;
        // @ts-expect-error before can be absent
        changes[0]?.before.text;
        return void text;
      },
    },
  });
  const value: Static<typeof note> = { id: "/a", text: "x" };
  const counted = table("Count", { n: int() }, { source: { start: async rows => rows.put({ id: "count_1" as never, n: 1 }) } });
  const number: number = ({} as Static<typeof counted>).n;
  // @ts-expect-error id is there already
  table("Note", { id: str() });
  // @ts-expect-error id must be a str()
  table("Note", { id: int() }, { source: { start() {} } });
  // @ts-expect-error not a field
  table("Note", { id: str() }, { indexes: [["text"]], source: { start() {} } });
  return [value, number];
}

test("table() with a source takes its own id", () => {
  const source = { start() {} };
  const note = table("Note", { id: str(), text: str() }, { source });
  assert.equal(JSON.stringify(note), JSON.stringify(obj({ id: str(), text: str() })));
  const plain = table("Note", { text: str() }, { source });
  assert.equal(JSON.stringify(plain), JSON.stringify(obj({ id: id("Note"), text: str() })));
  assert.throws(() => table("Note", { id: str() } as never), { message: 'Table "Note": The field "id" is there already. Remove it.' });
  assert.throws(() => table("Note", { id: opt(str()) } as never, { source }), { message: 'Table "Note": The field "id" must be a required str().' });
  assert.throws(() => table("Note", {}, { source: {} as never }), { message: 'Table "Note": Expected source to be an object with a start() function.' });
});
