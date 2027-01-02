import assert from "node:assert/strict";
import test from "node:test";
import { arr, bool, int, nullable, num, obj, opt, str } from "./definitions.ts";
import type { DataPort } from "./data-access.ts";
import type { DataOperation } from "./data-wire.ts";
import { functionRows, tableFunction } from "./functions.ts";
import { nodeGuard } from "./node-guard.ts";

const context = { caller: { id: "", name: "cli" }, signal: new AbortController().signal };

function host() {
  const sent: DataOperation[] = [];
  const port: DataPort = {
    signal: new AbortController().signal,
    async request(op) { sent.push(op); return { type: op.type === "changed" ? "changed" : "defined" }; },
  };
  return { sent, rows: functionRows(port, nodeGuard, "gh") };
}

const output = obj({ number: int(), title: str(), draft: opt(bool()), labels: arr(str()) });

test("the definition has the arguments in the order of the source", async () => {
  const { sent, rows } = host();
  await rows.define({ issues: tableFunction({ description: "Issues.", input: obj({ state: str(), draft: opt(bool()), limit: opt(int()) }), output, run: () => [] }) });
  const [op] = sent;
  assert.equal(op?.type, "functions");
  const [definition] = (op as Extract<DataOperation, { type: "functions" }>).functions;
  assert.deepEqual(definition!.args!.map(({ name, optional }) => [name, optional]), [["state", false], ["draft", true], ["limit", true]]);
  assert.equal(definition!.schema.description, "Issues.");
});

test("a definition which cannot be a function is refused with the name", async () => {
  const define = (input: unknown) => host().rows.define({
    issues: tableFunction({ description: "", input: input as never, output, run: () => [] }) });
  await assert.rejects(define(obj({ labels: arr(str()) })),
    { message: 'Table function "issues": input "labels": an argument must be a text, a number or a boolean.' });
  await assert.rejects(define(obj({ limit: opt(int()), state: nullable(str()) })),
    { message: 'Table function "issues": input "state": a required argument cannot follow an optional one. Move it before "limit".' });
  await assert.rejects(define(obj({ state: str({ default: "open" }) })), /^TypeError: Table function "issues": /);
});

test("a call checks its arguments and its rows", async () => {
  const { rows } = host();
  let given: unknown, result: unknown = [];
  await rows.define({ issues: tableFunction({ description: "", input: obj({ state: nullable(str()), draft: opt(bool()), limit: opt(int()) }), output,
    run: args => { given = args; return result as []; } }) });
  const stages: string[] = [];
  const call = (...args: Parameters<typeof rows.fetch>[1]) => rows.fetch("issues", args, context, stage => stages.push(stage));
  await call({ type: "null" }, { type: "integer", value: "1" }, { type: "null" });
  assert.deepEqual(given, { state: null, draft: true });
  await assert.rejects(call(), /Invalid arguments of "gh.issues" at/);
  await assert.rejects(call({ type: "integer", value: "1" }), /Invalid arguments of "gh.issues" at \/state/);
  assert.equal(stages.at(-1), "invalid_arguments");
  await assert.rejects(call({ type: "null" }, { type: "null" }, { type: "integer", value: "9007199254740993" }), /safe number range/);

  result = [{ number: 7, title: "a", labels: ["x"] }];
  assert.deepEqual(await call({ type: "null" }), { columns: ["draft", "labels", "number", "title"],
    rows: [[{ type: "null" }, { type: "text", value: '["x"]' }, { type: "integer", value: "7" }, { type: "text", value: "a" }]] });
  result = [{ number: 7, title: "a", labels: [] }, { number: 8, title: 1, labels: [] }];
  await assert.rejects(call({ type: "null" }), /^TypeError: "gh.issues": row 2, field "title": /);
  assert.equal(stages.at(-1), "invalid_result");
  result = {};
  await assert.rejects(call({ type: "null" }), { message: '"gh.issues": Expected run() to return a list of rows.' });
  result = [{ number: 1, title: "x".repeat(17 * 1024 * 1024), labels: [] }];
  await assert.rejects(call({ type: "null" }), { message: '"gh.issues" returned 17.0 MiB; the limit is 15.9 MiB. Return fewer rows.' });
});

test("run() cannot use the database", async () => {
  const { rows } = host();
  await rows.define({ issues: tableFunction({ description: "", input: obj({}), output,
    run: () => { const inside = nodeGuard.inside(); throw new Error(String(inside)); } }) });
  await assert.rejects(rows.fetch("issues", [], context, () => {}), { message: "A table function cannot use the database or call a tool." });
  assert.equal(nodeGuard.inside(), false);
});

test("an integer field takes -0 as 0 and refuses a number which is not a safe integer", async () => {
  const { rows } = host();
  let result: unknown;
  await rows.define({ issues: tableFunction({ description: "", input: obj({}), output: obj({ n: int(), m: nullable(int()), x: num() }),
    run: () => result as [] }) });
  const call = () => rows.fetch("issues", [], context, () => {});
  result = [{ n: -0, m: -0, x: -0 }];
  const zero = { type: "integer", value: "0" };
  assert.deepEqual((await call()).rows, [[zero, zero, { type: "real", value: "8000000000000000" }]]);
  for (const [field, row] of [["n", { n: 1e20, m: null, x: 0 }], ["m", { n: 1, m: -1e20, x: 0 }]] as const) {
    result = [{ n: 1, m: null, x: 0 }, row];
    await assert.rejects(call(), { message: `"gh.issues": row 2, field "${field}": the number is not a safe integer` });
  }
});

test("changed() names a defined function and is refused where the database is", async () => {
  const { sent, rows } = host();
  await rows.started();
  assert.equal(sent.length, 0);
  const none = () => tableFunction({ description: "", input: obj({}), output, run: () => [] });
  await rows.define({ issues: none(), pulls: none() });
  await rows.started();
  await rows.changed("pulls");
  assert.deepEqual(sent.slice(1), [{ type: "changed", functions: ["issues", "pulls"] }, { type: "changed", functions: ["pulls"] }]);
  await assert.rejects(rows.changed("isues"),
    { name: "TypeError", message: 'Table function "isues" is not defined. The functions are: issues, pulls.' });
  await assert.rejects(nodeGuard.enter(async () => rows.changed("issues"), "No database here."), { message: "No database here." });
  await assert.rejects(nodeGuard.enter(async () => rows.changed("issues")), { message: "Call changed() after transact()." });
  assert.equal(sent.length, 3);
});

test("the columns and cells of the rows are in the order of the names, as the broker reads them", async () => {
  const { rows } = host();
  await rows.define({ commits: tableFunction({ description: "", input: obj({}),
    output: obj({ hash: str(), author: str(), date: str(), Subject: str() }),
    run: () => [{ hash: "h", author: "a", date: "d", Subject: "s" }] }) });
  assert.deepEqual(await rows.fetch("commits", [], context, () => {}), { columns: ["Subject", "author", "date", "hash"],
    rows: [["s", "a", "d", "h"].map(value => ({ type: "text", value }))] });
});
