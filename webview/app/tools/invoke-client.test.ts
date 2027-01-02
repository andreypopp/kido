import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import { type CallContext, arr, bool, nullable, obj, opt, str, tool } from "./definitions.ts";
import { invocationClient, invokeCalls, type InvokePort } from "./invoke-client.ts";
import { transactionClient } from "./transactions.ts";
import { decodeJson, type InvokeEvent, type InvokeOperation, type InvokeOutcome } from "./invoke-wire.ts";

const caller = { id: "00000000-0000-4000-8000-000000000001", name: "caller" };
const id = str({ format: "uuid" });
const title = str({ minLength: 1, pattern: "\\S" });
const fields = { title, startsAt: str({ format: "date-time" }), tripId: opt(nullable(str())) };
const event = obj({ ...fields, id, createdBy: str() });
const dueTo = nullable(str({ format: "date-time" }));
const todo = obj({ id, title, dueTo, done: bool(), createdBy: str(), eventId: nullable(id) });
const date = "2026-12-30T12:00:00Z";
const calendar = {
  schedule: tool({ description: "Schedule an event.", input: obj(fields), output: event,
    async run(args, ctx) { return { ...args, id: caller.id, createdBy: ctx.caller.id }; } }),
  list: tool({ description: "List events.", input: obj({}), output: arr(event), async run() { return []; } }),
};
type Calendar = typeof calendar;

function invocation(n: number, name: string, args: object = {}): Extract<InvokeEvent, { type: "invoke" }> {
  return { type: "invoke", invocation: n.toString(16).padStart(32, "0"), caller, name, args: JSON.stringify(args) };
}

function fixture(override?: (op: InvokeOperation, signal?: AbortSignal) => Promise<InvokeOutcome> | undefined,
  hook?: Parameters<typeof invocationClient>[3], statement?: () => Promise<never>,
  write: Parameters<typeof invocationClient>[4] = async () => { throw new Error("No source."); },
  functions: Parameters<typeof invocationClient>[5] = {
    async fetch() { throw new Error("No table function."); },
    async changed() { throw new Error("No table function."); },
  }) {
  const controller = new AbortController();
  const requests: InvokeOperation[] = [];
  const port: InvokePort = { signal: controller.signal, async request(op, signal) {
    requests.push(op);
    const reply = override?.(op, signal);
    if (reply) return reply;
    switch (op.type) {
      case "register": return { type: "registered" };
      case "return": return { type: "returned" };
      case "search": return { type: "found", tools: [{ name: "calendar.list", description: "List events." }] };
      case "describe": return { type: "described", contract: { name: op.name, description: "List events.", input: "{}", output: "true" } };
      case "call": return { type: "called", result: op.name.endsWith(".list") ? "[]" : JSON.stringify({ ...JSON.parse(op.args), id: caller.id }) };
    }
  } };
  const client = invocationClient(port, transactionClient({
    signal: port.signal,
    async request() { throw new Error("Unexpected transaction request."); },
    operations(signal, current) {
      return { ...invokeCalls(port, signal, current), execute: statement ?? (async () => { throw new Error("Unexpected data request."); }) };
    },
  }), async () => { throw new Error("Unexpected data request."); }, hook, write, functions);
  return { ...client, controller, requests, returns: () => requests.filter(op => op.type === "return") };
}

test("Register live calendar and todo contracts and call the typed client", async () => {
  const f = fixture();
  const todos = {
    add: tool({ description: "Add a todo.", input: obj({ title, dueTo: opt(dueTo) }), output: todo,
      async run(args, ctx) {
        const related = args.dueTo ? await ctx.client<Calendar>("calendar:team.one").schedule({ title: args.title, startsAt: args.dueTo }) : null;
        return { id: caller.id, title: args.title, dueTo: args.dueTo ?? null, done: false, createdBy: ctx.caller.id, eventId: related?.id ?? null };
      } }),
  };
  await f.service.register(todos);
  assert.deepEqual(f.requests[0], { type: "register", tools: [{ name: "add", description: "Add a todo.", input: JSON.stringify(todos.add.input), output: JSON.stringify(todo) }] });
  const proxy = f.service.client<Calendar>("calendar:team.one");
  assert.equal(await Promise.resolve(proxy), proxy);
  assert.deepEqual(await proxy.list(), []);
  assert.deepEqual(f.requests.at(-1), { type: "call", name: "calendar:team.one.list", args: "{}" });
  assert.deepEqual(await f.service.search(), [{ name: "calendar.list", description: "List events." }]);
  assert.deepEqual(await f.service.describe("calendar.list"), { name: "calendar.list", description: "List events.", input: {}, output: true });
  await f.ready(async () => { f.receive(invocation(1, "add", { title: "Meeting", dueTo: date })); });
  await setImmediate();
  assert(f.requests.some(op => op.type === "call" && op.name === "calendar:team.one.schedule"));
  const outcome = f.returns()[0]?.outcome;
  assert(outcome?.type === "success");
  assert.deepEqual(decodeJson(outcome.result), { id: caller.id, title: "Meeting", dueTo: date, done: false, createdBy: caller.id, eventId: caller.id });
  await f.close();
});

test("Reject copied definitions, duplicate names, and Ready during registration", async () => {
  const registration = Promise.withResolvers<InvokeOutcome>();
  let first = true;
  const f = fixture(op => op.type === "register" && first ? (first = false, registration.promise) : undefined);
  await assert.rejects(f.service.register({ copy: { ...calendar.list } } as never), /tool\(\)/);
  const pending = f.service.register(calendar);
  await assert.rejects(f.ready(async () => assert.fail()), /registration/);
  registration.reject(new Error("definite refusal"));
  await assert.rejects(pending, /refusal/);
  await f.service.register(calendar);
  await assert.rejects(f.service.register({ ...calendar }), /already registered/);
  await assert.rejects(f.ready(async () => { throw new Error("refusal"); }), /refusal/);
  await f.ready(async () => {});
  await assert.rejects(f.ready(async () => assert.fail()), /once/);
  await assert.rejects(f.service.register(calendar), /before readiness/);
  await f.close();
});

test("Check arguments and the exact serialized result across VM contexts", async () => {
  const f = fixture();
  const fromVm = runInNewContext(`(tool, input, output) => tool({
    description: 'Read an event.', input, output,
    async run(args, ctx) { return { ...args, id: ctx.caller.id, createdBy: ctx.caller.name }; }
  })`)(tool, obj(fields), event) as typeof calendar.schedule;
  const withToJson = tool({ description: "Invalid result.", input: obj({}), output: obj({ id }),
    async run() { return { id: caller.id, toJSON: () => ({ id: "bad" }) }; } });
  const badDate = tool({ description: "Invalid date.", input: obj({}), output: str({ format: "date-time" }), async run() { return "bad"; } });
  const fails = tool({ description: "Private error.", input: obj({}), output: str(), async run() { throw new Error("private"); } });
  const schema = obj({ id });
  const snapshot = tool({ description: "Snapshot.", input: schema, output: str(), async run(args) { return args.id; } });
  Object.assign(schema, { properties: {} });
  assert(Object.isFrozen(snapshot.input));
  await f.service.register({ fromVm, withToJson, badDate, fails, snapshot });
  await f.ready(async () => {});
  const foreign = runInNewContext(`({ title: 'Meeting', startsAt: '${date}' })`);
  await f.service.call("calendar.schedule", foreign);
  f.receive(invocation(1, "fromVm", { ...foreign, caller: "spoof" }));
  f.receive(invocation(2, "fromVm", foreign));
  f.receive(invocation(3, "withToJson"));
  f.receive(invocation(4, "badDate"));
  f.receive(invocation(5, "fails"));
  f.receive(invocation(6, "snapshot", { id: "bad" }));
  f.receive(invocation(7, "missing"));
  await setImmediate();
  const outcomes = f.returns().sort((a, b) => a.invocation.localeCompare(b.invocation)).map(op => op.outcome);
  assert.deepEqual(outcomes, [
    { type: "failure", kind: "invalid_arguments", message: "Invalid tool arguments at /caller: unknown field" },
    { type: "success", result: JSON.stringify({ ...foreign, id: caller.id, createdBy: caller.name }) },
    { type: "failure", kind: "invalid_result", message: "Invalid tool result at /toJSON: function is not a JSON value" },
    { type: "failure", kind: "invalid_result", message: "Invalid tool result at /: expected format date-time" },
    { type: "failure", kind: "failed", message: "private" },
    { type: "failure", kind: "invalid_arguments", message: "Invalid tool arguments at /id: expected format uuid" },
    { type: "failure", kind: "failed", message: "Tool is not registered." },
  ]);
  await f.close();
});

test("Leave out an undefined property of arguments and results at every depth", async () => {
  const f = fixture();
  const schema = obj({ tripId: opt(str()), nested: obj({ note: opt(str()) }), list: opt(arr(obj({ note: opt(str()) }))) });
  const echo = tool({ description: "Return undefined.", input: schema, output: schema,
    async run(args) { return args.tripId ? { tripId: undefined, nested: {}, list: [{ note: undefined }] } : { nested: { note: undefined } }; } });
  await f.service.register({ echo });
  await f.service.call("calendar.echo", { tripId: undefined, nested: { note: undefined }, list: [{ note: undefined }] } as never);
  assert.deepEqual(f.requests.at(-1), { type: "call", name: "calendar.echo", args: '{"nested":{},"list":[{}]}' });
  await f.ready(async () => {});
  f.receive(invocation(1, "echo", { tripId: "trip", nested: {} }));
  f.receive(invocation(2, "echo", { nested: {} }));
  await setImmediate();
  assert.deepEqual(f.returns().sort((a, b) => a.invocation.localeCompare(b.invocation)).map(op => op.outcome), [
    { type: "success", result: '{"nested":{},"list":[{}]}' },
    { type: "success", result: '{"nested":{}}' },
  ]);
  await f.close();
});

test("A required field which is left out gets the error of the schema", async () => {
  const f = fixture();
  const schema = obj({ title: str() });
  const input = tool({ description: "", input: schema, output: str(), async run(args) { return args.title; } });
  const output = tool({ description: "", input: obj({}), output: schema,
    async run() { return { title: undefined } as unknown as { title: string }; } });
  await f.service.register({ input, output });
  await f.service.call("calendar.input", { title: undefined } as never);
  const sent = f.requests.at(-1);
  assert(sent?.type === "call");
  assert.equal(sent.args, "{}");
  await f.ready(async () => {});
  f.receive({ ...invocation(1, "input"), args: sent.args });
  f.receive(invocation(2, "output"));
  await setImmediate();
  assert.deepEqual(f.returns().sort((a, b) => a.invocation.localeCompare(b.invocation)).map(op => op.outcome), [
    { type: "failure", kind: "invalid_arguments", message: "Invalid tool arguments at /title: missing" },
    { type: "failure", kind: "invalid_result", message: "Invalid tool result at /title: missing" },
  ]);
  await f.close();
});

test("A value which is not JSON says where and why", async () => {
  const f = fixture();
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const cases: [unknown, string, string][] = [
    [[undefined], "/tags/0", "undefined is not a JSON value"],
    [[1, , 2], "/tags/1", "undefined is not a JSON value"],
    [1n, "/tags", "bigint is not a JSON value"],
    [() => 1, "/tags", "function is not a JSON value"],
    [[Infinity], "/tags/0", "a number must be finite"],
    ["\ud800", "/tags", "a text has a lone surrogate"],
    [{ "\ud800": 1 }, "/tags", "a text has a lone surrogate"],
    [new Date(0), "/tags", "only a plain object is a JSON object"],
    [Object.assign([], { extra: 1 }), "/tags", "only a plain array is a JSON array"],
    [{ get a() { return assert.fail("ran a getter"); } }, "/tags/a", "an accessor is not a JSON value"],
    [{ [Symbol("a")]: 1 }, "/tags", "a symbol key is not a JSON value"],
    [Object.defineProperty({}, "a", { value: 1 }), "/tags/a", "a hidden property is not a JSON value"],
    [{ "a/b~c": 1n }, "/tags/a~1b~0c", "bigint is not a JSON value"],
    [cycle, `/tags${"/self".repeat(63)}`, "deeper than 64 levels"],
    ["x".repeat(1024 * 1024 + 1), "/tags", "more than 1 MiB"],
    [Array(65_536).fill(1), "/tags/65534", "more than 65536 values"],
    [Array(65_537), "/tags", "more than 65536 values"],
    [Array(2).fill(Object.fromEntries(Array.from({ length: 40_000 }, (_, i) => [`k${i}`, undefined]))), "/tags/1", "more than 65536 values"],
  ];
  for (const [tags, path, reason] of cases) {
    await assert.rejects(f.service.call("calendar.list", { tags } as never),
      { name: "TypeError", message: `Invalid tool arguments at ${path}: ${reason}` });
  }
  assert.equal(f.requests.length, 0);
  const nothing = tool({ description: "", input: obj({}), output: str(), async run() { return undefined as unknown as string; } });
  const long = tool({ description: "", input: obj({}), output: str(), async run() { return { ["é".repeat(10_000)]: 1n } as unknown as string; } });
  await f.service.register({ nothing, long });
  await f.ready(async () => {});
  f.receive(invocation(1, "nothing"));
  f.receive(invocation(2, "long"));
  await setImmediate();
  const [first, second] = f.returns().sort((a, b) => a.invocation.localeCompare(b.invocation)).map(op => op.outcome);
  assert.deepEqual(first, { type: "failure", kind: "invalid_result", message: "Invalid tool result at /: undefined is not a JSON value" });
  assert(second?.type === "failure" && second.message.startsWith("Invalid tool result at /é"));
  assert(second.message.endsWith("é…: bigint is not a JSON value"), second.message.slice(-80));
  assert(Buffer.byteLength(second.message) <= 8192);
  await f.close();
});

test("A schema of a tool keeps each undefined keyword as an error", () => {
  const input = { type: "object", properties: { title: { type: "string", minLength: undefined } } };
  assert.throws(() => tool({ description: "", input: input as never, output: str(), async run() { return ""; } }),
    { message: "Invalid tool input schema at /properties/title/minLength: undefined is not a JSON value" });
  assert.throws(() => tool({ description: "", input: obj({}), output: { type: "string", pattern: undefined } as unknown as ReturnType<typeof str>, async run() { return ""; } }),
    { message: "Invalid tool output schema at /pattern: undefined is not a JSON value" });
});

test("Dispatched Call keeps the port's authoritative outcome", async () => {
  const dispatched = Promise.withResolvers<void>();
  const called = Promise.withResolvers<InvokeOutcome>();
  const f = fixture(op => {
    if (op.type !== "call") return;
    dispatched.resolve();
    return called.promise;
  });
  const caller = new AbortController();
  const pending = f.service.call("calendar.list", {}, { signal: caller.signal });
  await dispatched.promise;
  caller.abort();
  called.resolve({ type: "called", result: "[]" });
  assert.deepEqual(await pending, []);
});

test("Dispatched Ready keeps the port's authoritative outcome", async () => {
  const f = fixture();
  const announcing = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const outcome = f.ready(async () => {
    announcing.resolve();
    await ready.promise;
  });
  const rejected = assert.rejects(outcome, { kind: "unknown_outcome" });
  await announcing.promise;
  f.controller.abort(new Error("Service broker disconnected."));
  ready.reject(Object.assign(new Error("Service operation outcome is unknown."), { kind: "unknown_outcome" }));
  await rejected;
});

test("Interrupt aborts nested calls and suppresses late replies", async () => {
  const began = Promise.withResolvers<AbortSignal>();
  const late = Promise.withResolvers<string>();
  const f = fixture((op, signal) => {
    if (op.type !== "call") return;
    began.resolve(signal!);
    return new Promise(() => {});
  });
  const wait = tool({ description: "Wait.", input: obj({}), output: str(), async run(_, ctx) {
    await assert.rejects(ctx.call("calendar.list", {}), { name: "AbortError" });
    return late.promise;
  } });
  await f.service.register({ wait });
  await f.ready(async () => {});
  const one = invocation(1, "wait");
  f.receive(one);
  const signal = await began.promise;
  f.receive({ type: "interrupt", invocation: one.invocation });
  assert(signal.aborted);
  const close = f.close();
  assert.equal(close, f.close());
  await close;
  late.resolve("late");
  await setImmediate();
  assert.deepEqual(f.returns(), []);
  await assert.rejects(f.service.search(), { name: "AbortError" });
});

test("Release admission slots after an immediate interrupt and reject duplicate active IDs", async () => {
  const f = fixture();
  await f.service.register(calendar);
  await f.ready(async () => {});
  for (let i = 0; i < 32; i++) {
    const event = invocation(i, "list");
    f.receive(event);
    f.receive({ type: "interrupt", invocation: event.invocation });
  }
  await setImmediate();
  f.receive(invocation(32, "list"));
  await setImmediate();
  assert.deepEqual(f.returns().map(op => op.outcome), [{ type: "success", result: "[]" }]);
  const duplicate = invocation(33, "list");
  f.receive(duplicate);
  assert.throws(() => f.receive(duplicate), /Invalid tool invocation/);
  await f.close();
  assert.equal(f.returns().length, 1);
});

test("Reject unsolicited Invoke and ignore Ready completion after close", async () => {
  const stale = fixture();
  assert.throws(() => stale.receive(invocation(1, "missing")), /Invalid tool invocation/);
  await stale.close();
  const f = fixture();
  const latch = Promise.withResolvers<void>();
  const ready = f.ready(() => latch.promise);
  await setImmediate();
  const rejection = assert.rejects(ready, { name: "AbortError" });
  await f.close();
  latch.resolve();
  await rejection;
  await assert.rejects(f.service.register(calendar), { name: "AbortError" });
});

test("Keep interrupted handlers charged and drain a dispatched return", async () => {
  const late = Promise.withResolvers<string>();
  const returned = Promise.withResolvers<InvokeOutcome>();
  const f = fixture(op => op.type === "return" ? returned.promise : undefined);
  let runs = 0;
  const wait = tool({ description: "Wait.", input: obj({}), output: str(), async run() {
    runs++;
    return late.promise;
  } });
  await f.service.register({ wait });
  await f.ready(async () => {});
  const events = Array.from({ length: 32 }, (_, i) => invocation(i, "wait"));
  for (const event of events) f.receive(event);
  await setImmediate();
  for (const { invocation } of events) f.receive({ type: "interrupt", invocation });
  const overflow = invocation(32, "wait");
  f.receive(overflow);
  await setImmediate();
  assert.equal(runs, 32);
  assert.deepEqual(f.returns(), [{ type: "return", invocation: overflow.invocation, outcome: { type: "failure", kind: "failed", message: "The service has too many calls. Try again." } }]);
  f.receive({ type: "interrupt", invocation: overflow.invocation });
  returned.resolve({ type: "returned" });
  late.resolve("late");
  await setImmediate();
  assert.equal(f.returns().length, 1);
  await f.close();
});

test("Retire the registration guard when the transport cannot confirm a mutation", async () => {
  const registering = Promise.withResolvers<InvokeOutcome>();
  const f = fixture(op => op.type === "register" ? registering.promise : undefined);
  const pending = assert.rejects(f.service.register(calendar));
  await setImmediate();
  f.controller.abort();
  registering.reject(new Error("unknown outcome"));
  await pending;
  await assert.rejects(f.ready(async () => assert.fail()), { name: "AbortError" });
  await f.close();
});

test("Retire the owner signal on an asynchronous Return failure", async () => {
  const dispatch = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<InvokeOutcome>();
  const f = fixture(op => {
    if (op.type !== "return") return;
    dispatch.resolve();
    return reply.promise;
  });
  await f.service.register(calendar);
  await f.ready(async () => {});
  const aborted = Promise.withResolvers<void>();
  f.signal.addEventListener("abort", () => {
    void f.close();
    aborted.resolve();
  });
  f.receive(invocation(1, "list"));
  await dispatch.promise;
  reply.reject(new Error("private transport details"));
  await aborted.promise;
  assert.match(String(f.signal.reason), /Cannot return the tool result/);
  assert.doesNotMatch(String(f.signal.reason), /private/);
  f.receive(invocation(2, "list"));
  await f.close();
  assert.equal(f.returns().length, 1);
});

test("Close without waiting for a handler that stops abort propagation", async () => {
  const started = Promise.withResolvers<void>();
  const f = fixture();
  const wait = tool({ description: "Wait.", input: obj({}), output: str(), async run(_, ctx) {
    ctx.signal.addEventListener("abort", event => event.stopImmediatePropagation());
    started.resolve();
    return new Promise(() => {});
  } });
  await f.service.register({ wait });
  await f.ready(async () => {});
  f.receive(invocation(1, "wait"));
  await started.promise;
  await f.close();
  assert.deepEqual(f.returns(), []);
});

test("Reject excess argument and result bytes and recover after draining", async () => {
  const finish = Promise.withResolvers<void>();
  const drain = Promise.withResolvers<InvokeOutcome>();
  const f = fixture(op => op.type === "return" ? drain.promise : undefined);
  const payload = "x".repeat(1_000_000);
  const large = tool({ description: "Echo.", input: obj({ payload: str() }), output: str(), async run(args) {
    await finish.promise;
    return args.payload;
  } });
  const result = tool({ description: "Produce a large result.", input: obj({}), output: str(), async run() {
    return payload;
  } });
  await f.service.register({ large, result });
  await f.ready(async () => {});
  for (let i = 1; i <= 9; i++) f.receive(invocation(i, "large", { payload }));
  await setImmediate();
  assert.deepEqual(f.returns().map(op => op.outcome), [{ type: "failure", kind: "failed", message: "The service has too many calls. Try again." }]);
  finish.resolve();
  await setImmediate();
  assert.equal(f.returns().filter(op => op.outcome.type === "success").length, 8);
  f.receive(invocation(10, "result"));
  await setImmediate();
  assert.deepEqual(f.returns().at(-1)?.outcome, { type: "failure", kind: "invalid_result", message: "The results of the service that wait are too large. Try again." });
  drain.resolve({ type: "returned" });
  await setImmediate();
  f.receive(invocation(11, "large", { payload }));
  await setImmediate();
  assert.equal(f.returns().at(-1)?.outcome.type, "success");
  await f.close();
});

// TypeScript checks this fixture. Do not execute it.
async function checkTypes(f: ReturnType<typeof fixture>) {
  const proxy = f.service.client<Calendar>("calendar");
  const item = await proxy.schedule({ title: "Meeting", startsAt: date });
  const _: string = item.id;
  await proxy.list();
  // @ts-expect-error A zero-field tool takes no arguments.
  await proxy.list({});
  // @ts-expect-error Scheduling requires a start time.
  await proxy.schedule({ title: "Meeting" });
  // @ts-expect-error The result list is readonly.
  (await proxy.list()).push(item);
  // @ts-expect-error A copy does not have the opaque registration identity.
  await f.service.register({ list: { ...calendar.list } });
  // @ts-expect-error The result must match the output schema.
  tool({ description: "Wrong type.", input: obj({}), output: str(), async run() { return 1; } });
}
void checkTypes;

test("the error of a handler is its message, made fit to send", async () => {
  const hooked: [string, string, unknown][] = [];
  const thrown: Record<string, unknown> = {
    breaks: new Error("a\r\nb\nc\u0001d\te\u200bf \ud800"),
    text: "a thrown string",
    empty: { message: "" },
    number: 7,
    getter: { get message(): string { throw new Error("PRIVATE"); } },
    own: Object.assign(new Error("Invalid SQL."), { kind: "invalid" }),
    lost: Object.assign(new Error("Lost."), { kind: "unknown_outcome" }),
    long: new Error(`${"é".repeat(4092)}SECRET-VALUE`),
    hidden: new Error("key SECRET-VALUE"),
  };
  const f = fixture(undefined, (tool, text, failure) => {
    hooked.push([tool, text, failure?.error]);
    return text.replaceAll("SECRET-VALUE", "[redacted]");
  });
  const names = Object.keys(thrown);
  await f.service.register(Object.fromEntries(names.map(name => [name,
    tool({ description: name, input: obj({}), output: str(), async run(): Promise<string> { throw thrown[name]; } })])));
  await f.ready(async () => {});
  for (const [i, name] of names.entries()) f.receive(invocation(i + 1, name));
  await setImmediate();
  const sent = f.returns().sort((a, b) => a.invocation.localeCompare(b.invocation)).map(op => op.outcome);
  const messages = sent.map(outcome => {
    assert(outcome.type === "failure" && outcome.kind === "failed");
    return outcome.message;
  });
  assert.deepEqual(messages.slice(0, 7), ["a\nb\nc d e f \ufffd", "a thrown string", "Unknown error.", "Unknown error.", "Unknown error.", "Invalid SQL.", "Lost."]);
  // The secret goes before the cut: no part of it stays.
  assert.equal(messages[7], `${"é".repeat(4092)}[reda…`);
  assert(Buffer.byteLength(messages[7]!) <= 8192);
  assert.equal(messages[8], "key [redacted]");
  assert.equal(hooked.length, names.length);
  for (const [i, name] of names.entries()) assert.equal(hooked[i]![2], thrown[name]);
  await f.close();
});

test("the hook logs no error for invalid arguments or an abort, and it logs an invalid result", async () => {
  const hooked: [string, boolean][] = [];
  const f = fixture(undefined, (tool, text, failure) => { hooked.push([tool, failure !== undefined]); return text; });
  const started = Promise.withResolvers<void>();
  let saved = 0;
  await f.service.register({
    saves: tool({ description: "", input: obj({ id }), output: str(), async run() { saved++; return 7 as unknown as string; } }),
    waits: tool({ description: "", input: obj({}), output: str(), async run(_, { signal }) {
      started.resolve();
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      return "";
    } }),
  });
  await f.ready(async () => {});
  f.receive(invocation(1, "saves", {}));
  f.receive(invocation(2, "saves", { id: caller.id }));
  f.receive(invocation(3, "waits"));
  await started.promise;
  f.receive({ type: "interrupt", invocation: invocation(3, "waits").invocation });
  await setImmediate();
  assert.deepEqual(hooked.sort(), [['Tool "saves"', false], ['Tool "saves"', true], ['Tool "waits"', false]]);
  // An invalid result comes after the handler saved.
  assert.equal(saved, 1);
  await f.close();
});

test("a failed call throws its message, and only a check of the call gives invalid", async () => {
  for (const [kind, expected] of [["invalid_arguments", "invalid"], ["invalid_result", "failed"], ["failed", "failed"]] as const) {
    const f = fixture(async op => ({ type: "failed", kind, message: `No ${op.type}.` }));
    for (const call of [() => f.service.call("calendar.list", {}), () => f.service.client<Calendar>("calendar").list()]) {
      await assert.rejects(call(), { name: "Error", message: "No call.", kind: expected });
    }
    await assert.rejects(f.service.search(), /Invalid tools reply\./);
    await f.close();
  }
});

test("a name from a variable can call a tool, and a bad name says which one", async () => {
  const f = fixture(() => undefined);
  const name: string = "calendar";
  for (const [run, message] of [
    [() => f.service.call(name, {}), 'Invalid tool name "calendar".'],
    [() => f.service.describe(name), 'Invalid tool name "calendar".'],
    [() => f.service.call("x".repeat(500), {}), `Invalid tool name "${"x".repeat(80)}…".`],
  ] as const) await assert.rejects(run(), { message, kind: "invalid" });
  assert.equal(f.requests.length, 0);
  await f.close();
});

test("a very long thrown string is shortened for the hook and the reply", async () => {
  const hooked: number[] = [];
  const f = fixture(undefined, (_, text, failure) => {
    hooked.push(text.length, (failure!.error as { message: string }).message.length);
    return text;
  });
  await f.service.register({ long: tool({ description: "", input: obj({}), output: str(), async run(): Promise<string> {
    throw "x".repeat(1_000_000);
  } }) });
  await f.ready(async () => {});
  f.receive(invocation(1, "long"));
  await setImmediate();
  assert.deepEqual(hooked, [65536, 65536]);
  assert.deepEqual(f.returns().map(op => op.outcome), [{ type: "failure", kind: "failed", message: `${"x".repeat(8189)}…` }]);
  await f.close();
});

test("a hook which throws leaves the connection, and the reply says nothing", async () => {
  const f = fixture(undefined, () => { throw new Error("no log"); });
  await f.service.register({ bad: tool({ description: "", input: obj({}), output: str(), async run(): Promise<string> {
    throw new Error("PRIVATE");
  } }) });
  await f.ready(async () => {});
  f.receive(invocation(1, "bad"));
  await setImmediate();
  assert.deepEqual(f.returns()[0]!.outcome, { type: "failure", kind: "failed", message: "Unknown error." });
  // The connection goes on: the next call gets its reply too.
  f.receive(invocation(2, "bad"));
  await setImmediate();
  assert.equal(f.returns().length, 2);
  await f.close();
});

/** A tool which runs one statement in the transaction of its caller, and the log entries of its client. */
async function statementFixture(t: { after(fn: () => unknown): void }, statement: () => Promise<never>,
  run: (ctx: CallContext) => Promise<string> = ctx => ctx.transact(async tx => { await tx.execute("x"); return "no"; })) {
  const entries: string[] = [];
  const stacks: string[] = [];
  const f = fixture(undefined, (tool, text, failure) => {
    if (failure) {
      entries.push(`${tool}: ${text}`);
      stacks.push((failure.error as Error).stack ?? "");
    }
    return text;
  }, statement);
  t.after(f.close);
  await f.service.register({ bad: tool({ description: "", input: obj({}), output: str(), run: (_, ctx) => run(ctx) }) });
  await f.ready(async () => {});
  return { ...f, entries, stacks };
}
const statementError = (kind: string) => Object.assign(new Error("no such column: nope"), { kind });
const interrupt = (n: number) => ({ type: "interrupt" as const, invocation: invocation(n, "bad").invocation });
const inherited = "c".repeat(32);

test("a failed statement in the transaction of the caller gives one log entry, in both orders", async t => {
  const runs: ((ctx: CallContext) => Promise<string>)[] = [
    ctx => ctx.transact(async tx => { await tx.execute("x"); return "no"; }),
    async ctx => { await ctx.execute("x"); return "no"; },
    async ctx => { try { await ctx.execute("x"); } catch {} return "caught"; },
    async ctx => { try { await ctx.execute("x"); } catch { throw new Error("wrapped"); } return "no"; },
  ];
  for (const run of runs) {
    for (const interruptFirst of [false, true]) {
      const reply = Promise.withResolvers<never>(), sent = Promise.withResolvers<void>();
      const f = await statementFixture(t, () => { sent.resolve(); return reply.promise; }, run);
      f.receive(invocation(1, "bad"), inherited);
      await sent.promise;
      // The two arrive in one read of the socket.
      if (interruptFirst) f.receive(interrupt(1));
      reply.reject(statementError("invalid"));
      if (!interruptFirst) {
        queueMicrotask(() => f.receive(interrupt(1)));
      }
      await setImmediate();
      assert.deepEqual(f.entries, ['Tool "bad": no such column: nope'], `${run} ${interruptFirst}`);
      assert.match(f.stacks[0]!, /invoke-client\.test\.ts/);
    }
  }
});

test("an end of a statement which is not its own failure gives no log entry", async t => {
  const ends = [statementError("cancelled"), statementError("expired"), statementError("unknown_outcome"),
    new DOMException("aborted", "AbortError")];
  for (const error of ends) {
    const reply = Promise.withResolvers<never>(), sent = Promise.withResolvers<void>();
    const f = await statementFixture(t, () => { sent.resolve(); return reply.promise; });
    f.receive(invocation(1, "bad"), inherited);
    await sent.promise;
    f.receive(interrupt(1));
    reply.reject(error);
    await setImmediate();
    assert.deepEqual(f.entries, [], error.message);
  }
});

test("a statement which the tool catches in its own transaction gives no log entry", async t => {
  const f = await statementFixture(t, async () => { throw statementError("invalid"); },
    async ctx => { try { await ctx.execute("x"); } catch {} return "done"; });
  f.receive(invocation(1, "bad"));
  await setImmediate();
  assert.deepEqual(f.returns().map(op => op.outcome.type), ["success"]);
  assert.deepEqual(f.entries, []);
});

test("write() has a place beside 32 handlers, returns its throw, and one runs at a time", async () => {
  const gate = Promise.withResolvers<void>();
  const labels: string[] = [];
  let calls = 0;
  const f = fixture(undefined, (label, text) => { labels.push(label); return text; }, undefined, async change => {
    calls++;
    if (change.table === "Bad") throw new Error("disk full");
    if (change.table === "Slow") await gate.promise;
  });
  const wait = tool({ description: "Wait.", input: obj({}), output: str(), async run() { await gate.promise; return ""; } });
  await f.service.register({ wait });
  await f.ready(async () => {});
  for (let n = 1; n <= 32; n++) f.receive(invocation(n, "wait"));
  const write = (n: number, table: string): InvokeEvent =>
    ({ type: "write", invocation: n.toString(16).padStart(32, "0"), change: { table, columns: ["id"], rows: [] } });
  f.receive(write(100, "Good"));
  await setImmediate();
  f.receive(write(101, "Bad"));
  await setImmediate();
  assert.deepEqual(f.returns().map(op => op.outcome), [
    { type: "success", result: "null" }, { type: "failure", kind: "failed", message: "disk full" },
  ]);
  assert.deepEqual(labels, ['Table "Bad" write']);
  f.receive(write(102, "Slow"));
  assert.throws(() => f.receive(write(103, "Good")), /Invalid tool invocation event/);
  assert.equal(f.signal.aborted, true);
  gate.resolve();
  await f.close();
  assert.equal(calls, 3);
});

test("a fetch runs beside 32 handlers, sends its rows or its throw, and an interrupt ends it", async () => {
  const gate = Promise.withResolvers<void>();
  const labels: string[] = [];
  const signals: AbortSignal[] = [];
  // After an interrupt the hook only hides secrets: it gets nothing to log.
  const f = fixture(undefined, (label, text, failure) => { if (failure) labels.push(label); return text; }, undefined, undefined,
    { async changed(name) { labels.push(`changed ${name}`); }, async fetch(name, _args, context, stage) {
      assert.equal("changed" in context, false);
      signals.push(context.signal);
      if (name === "bad") { stage("invalid_result"); throw new Error("wrong rows"); }
      if (name === "slow") await gate.promise;
      return { columns: ["id"], rows: [] };
    } });
  const wait = tool({ description: "Wait.", input: obj({}), output: str(), async run(_, ctx) {
    if (labels.length === 0) { await ctx.changed("ids"); }
    await gate.promise; return "";
  } });
  await f.service.register({ wait });
  await f.ready(async () => {});
  for (let n = 1; n <= 32; n++) f.receive(invocation(n, "wait"));
  const fetch = (n: number, name: string): InvokeEvent =>
    ({ type: "fetch", invocation: n.toString(16).padStart(32, "0"), caller, function: name, args: [] });
  f.receive(fetch(100, "good"));
  f.receive(fetch(101, "bad"));
  f.receive(fetch(102, "slow"));
  await setImmediate();
  f.receive(interrupt(102));
  await setImmediate();
  assert.equal(signals[2]!.aborted, true);
  assert.deepEqual(f.returns().map(op => op.outcome), [
    { type: "rows", rows: { columns: ["id"], rows: [] } },
    { type: "failure", kind: "invalid_result", message: "wrong rows" },
  ]);
  assert.deepEqual(labels, ['changed ids', 'Table function "bad"']);
  gate.resolve();
  await f.close();
});
