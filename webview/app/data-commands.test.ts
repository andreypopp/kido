import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { parseDataCommand, UsageError } from "./args.ts";
import { migrationReport, prepareMigration } from "./migrate.ts";
import type { Cell, Query } from "./tools/data-wire.ts";
import { decodeFrame, encodeFrame, type Credential, type ErrorKind, type Reply, type Request } from "./tools/wire.ts";

const token = "b".repeat(32), session = "session_1", pane = "pane_1";
const database = "00000000-0000-4000-8000-000000000001";
const owner = { id: "00000000-0000-4000-8000-000000000002", name: "sales" };
const NO_DASHBOARD = 'No dashboard runs in this ko session. Start "koapp dashboard" in this session.\n';
const int = (value: number): Cell => ({ type: "integer", value: String(value) });
const QUERIES: Record<string, Query> = {
  read: { columns: ["a", "b"], rows: [[int(1), { type: "null" }], [int(2), { type: "text", value: "x" }]], row_count: "2" },
  empty: { columns: ["a"], rows: [], row_count: "0" },
  write: { columns: [], rows: [], row_count: "1" },
  mixed: { columns: ["a"], rows: [[{ type: "json", value: "1" }]], row_count: "1" },
  "SELECT big": { columns: ["a"], rows: [[{ type: "integer", value: "9007199254740993" }]], row_count: "1" },
  big: { columns: ["a"], rows: [[{ type: "integer", value: "9007199254740993" }]], row_count: "1" },
};
const contract = { name: "sales.order", owner, definition: { name: "order", schema: {
  type: "object" as const, properties: { id: { type: "string" as const } }, required: ["id"], additionalProperties: false as const }, indexes: [] } };

async function broker(t: TestContext) {
  const root = await fs.mkdtemp(join(await fs.realpath("/tmp"), "kc-"));
  const instance = randomBytes(16).toString("hex");
  const directory = `/tmp/koapp-${process.getuid!()}`;
  const socket = `${directory}/${instance}-${session}.sock`;
  await fs.mkdir(directory, { mode: 0o700, recursive: true });
  const env = { PATH: `${root}:${process.execPath.replace(/\/[^/]+$/, "")}:/usr/bin:/bin`, HOME: root,
    KO_PANE: pane, KO_PANE_TOKEN: token, KO_SOCKET: join(root, "socket") };
  const layout = { revision: 1, panes: [{ id: pane, dead: null }],
    layout: { sessions: [{ id: session, state: "open", windows: [{ tree: { pane } }], floats: [] }] } };
  await fs.writeFile(join(root, "ko"), `#!/bin/sh
case "$2" in
  /version) printf '%s' '${JSON.stringify({ instance })}';;
  /layout) printf '%s' '${JSON.stringify(layout)}';;
esac
`, { mode: 0o700 });

  const requests: Request[] = [], names: string[] = [];
  const credentials = new Map<string, Credential>();
  const peers = new Set<Socket>();
  let rows = [[int(1), int(0)]], version = 1, held: number | undefined;
  const waiting = new Map<number, () => void>();
  const arrived = { next: Promise.withResolvers<void>(), held: Promise.withResolvers<void>() };
  const server = createServer(link => {
    peers.add(link);
    link.on("error", () => {});
    link.on("close", () => peers.delete(link));
    let phase: "pre_auth" | "established" = "pre_auth", greeted = false;
    createInterface({ input: link }).on("error", () => {}).on("line", text => {
      const line = Buffer.from(`${text}\n`);
      if (!greeted) {
        greeted = true;
        decodeFrame("clientHello", line);
        link.write(encodeFrame("serverHello", { type: "welcome", version: 1, instance, session, database, connection: "c".repeat(32) }));
        return;
      }
      const frame = decodeFrame("request", line, phase);
      requests.push(frame);
      const { id } = frame;
      const reply = (body: object) => link.write(encodeFrame("reply", { id, ...body } as Reply, phase));
      const refuse = (kind: ErrorKind, message: string) => reply({ type: "error", kind, message });
      const reset = () => reply({ type: "data", outcome: { type: "reset", watch: "1", version: String(version),
        columns: ["id", "done"], items: rows.map((row, i) => ({ key: String(i + 1), row })) } });
      if (frame.type === "enroll") {
        const known = credentials.get(frame.name);
        if (known) assert.equal(frame.secret, known.secret);
        else credentials.set(frame.name, { service: { id: randomUUID(), name: frame.name }, secret: frame.secret });
        names.push(frame.name);
        reply({ type: "enrolled", service: credentials.get(frame.name)!.service });
      } else if (frame.type === "auth") {
        assert.deepEqual(frame.credential, credentials.get(frame.credential.service.name));
        reply({ type: "authenticated", service: frame.credential.service });
        phase = "established";
      } else if (frame.type === "cancel" && frame.target !== held) {
        link.write(encodeFrame("reply", { type: "cancel_ack", id }, phase));
        link.write(encodeFrame("reply", { type: "error", id: frame.target, kind: "cancelled", message: "cancelled" }, phase));
        waiting.delete(frame.target);
      } else if (frame.type === "list_services") {
        reply({ type: "services", rows: [{ connection: "d".repeat(32), ...owner, title: "", description: "", connected_at: "2026-01-01T00:00:00.000Z", ready: true, tools: [] }] });
      } else if (frame.type === "data") {
        const { op } = frame;
        if (op.type === "execute") {
          const query = QUERIES[op.statement.sql];
          if (query) reply({ type: "data", outcome: { type: "executed", result: query } });
          else if (op.statement.sql === "lose") link.end();
          else if (op.statement.sql === "hang") arrived.held.resolve();
          else refuse("invalid", `near "${op.statement.sql}": syntax error`);
        } else if (op.type === "migrate") {
          if (op.sql === "lose") link.end();
          else if (op.sql === "hang") arrived.held.resolve();
          else reply({ type: "data", outcome: { type: "migrated", backup: "/p/db.sqlite", tables: [] } });
        } else if (op.type === "watch") {
          if (op.statement.sql === "write") refuse("invalid", "a watch can only read");
          else reset();
        } else if (op.type === "next") {
          waiting.set(id, reset);
          arrived.next.resolve();
        } else if (op.type === "unwatch") reply({ type: "data", outcome: { type: "unwatched", watch: op.watch } });
        else if (op.type === "tables") reply({ type: "data", outcome: { type: "tables", tables: [{ name: contract.name, owner, title: "Orders", fields: [] }] } });
        else if (op.type === "describe_table" && op.name === contract.name) reply({ type: "data", outcome: { type: "table", table: contract } });
        else refuse("unavailable", "Table does not exist.");
      } else if (frame.type === "invoke") {
        const { op } = frame;
        if (op.type === "search") reply({ type: "invoke", outcome: { type: "found", tools: [{ name: "sales.add", description: "Add an order." }, { name: "gone.old", description: "" }] } });
        else if (op.type === "describe") {
          if (op.name === "sales.order" || op.name === "sales.add") reply({ type: "invoke", outcome: { type: "described", contract: {
            name: op.name, description: "Add an order.", input: '{"type":"object"}', output: '{"type":"null"}' } } });
          else if (op.name === "sales.busy") refuse("busy", "The broker cannot do the operation now");
          else refuse("unavailable", "The service or the tool is not available");
        } else if (op.type === "call") {
          const args = JSON.parse(op.args) as { fail?: "failed" | "invalid_arguments" | "lose" | "hang" };
          if (args.fail === "lose") link.end();
          else if (args.fail === "hang") { held = id; arrived.held.resolve(); }
          else if (args.fail) reply({ type: "invoke", outcome: { type: "failed", kind: args.fail, message: "No customer." } });
          else reply({ type: "invoke", outcome: { type: "called", result: op.args } });
        }
      } else if (frame.type !== "cancel") assert.fail(`Unexpected request: ${frame.type}`);
    });
  });
  server.listen(socket);
  await once(server, "listening");
  const children = new Set<ChildProcess>();
  t.after(async () => {
    for (const child of children) child.kill("SIGKILL");
    for (const peer of peers) peer.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(root, { force: true, recursive: true });
  });

  function start(args: string[], overrides: NodeJS.ProcessEnv = {}, input?: string | Buffer, stdout: "pipe" | number = "pipe") {
    const child = spawn(join(import.meta.dirname, "bin/koapp"), args, { cwd: overrides.PWD, env: { ...env, ...overrides }, stdio: ["pipe", stdout, "pipe"] });
    children.add(child);
    let out = "", err = "";
    let wake = Promise.withResolvers<void>();
    child.stdout?.on("data", chunk => { out += chunk; wake.resolve(); });
    child.stderr!.on("data", chunk => { err += chunk; });
    child.stdin!.on("error", () => {});
    child.stdin!.end(input);
    const done = once(child, "close").then(([status]) => {
      assert.ok(!(out + err).includes(token), "the token is in the output");
      return { status: status as number | null, out, err };
    });
    return {
      child, done,
      async line(count: number) {
        while (out.split("\n").length <= count) { await wake.promise; wake = Promise.withResolvers<void>(); }
        return out.split("\n").slice(0, count);
      },
    };
  }
  return {
    socket, root, requests, names, start, arrived,
    run: (args: string[], overrides?: NodeJS.ProcessEnv, input?: string | Buffer, stdout?: number) => start(args, overrides, input, stdout).done,
    change(next: Cell[][]) {
      rows = next;
      version++;
      const [first] = waiting;
      assert.ok(first);
      waiting.delete(first[0]);
      first[1]();
    },
    drop() {
      for (const peer of peers) peer.destroy();
    },
    renewNext() { arrived.next = Promise.withResolvers<void>(); },
  };
}

test("the arguments of the commands", () => {
  assert.deepEqual(parseDataCommand("query", ["SELECT $1", "-5", "null", "true", '"ana"', "1.5"]),
    { name: "query", sql: "SELECT $1", params: [-5, null, true, "ana", 1.5] });
  assert.deepEqual(parseDataCommand("watch", ["--initial", "--", "--x"]),
    { name: "watch", sql: "--x", params: [], initial: true, removed: true });
  assert.deepEqual(parseDataCommand("watch", ["-", "--no-removed"]), { name: "watch", sql: "-", params: [], initial: false, removed: false });
  assert.deepEqual(parseDataCommand("search", []), { name: "search", text: "" });
  assert.deepEqual(parseDataCommand("call", ["a.b"]), { name: "call", tool: "a.b", args: {} });
  assert.deepEqual(parseDataCommand("query", ["x", '["a"]', '{"b":[1]}']), { name: "query", sql: "x", params: [["a"], { b: [1] }] });
  for (const param of ["ana", "[9007199254740993]", "9007199254740993", "1e999", '"\\ud800"']) {
    assert.throws(() => parseDataCommand("query", ["x", param]), { constructor: UsageError, message: /Write text with JSON quotes/ }, param);
  }
  for (const [name, args] of [["query", []], ["query", ["x", "--initial"]], ["watch", ["--x", "a"]], ["search", ["a", "b"]],
    ["describe", []], ["describe", ["a", "b"]], ["call", []], ["call", ["a.b", "[]"]], ["call", ["a.b", "{}", "{}"]],
    ["query", ["x".repeat(64 * 1024 + 1)]]] as const) {
    assert.throws(() => parseDataCommand(name, args), UsageError, `${name} ${args.join(" ").slice(0, 40)}`);
  }
});

test("the arguments and the report of migrate", () => {
  const plain = { name: "migrate", file: undefined, drop: [], empty: [], check: false, backup: true };
  assert.deepEqual(parseDataCommand("migrate", []), plain);
  assert.deepEqual(parseDataCommand("migrate", ["-", "--check", "--no-backup", "--drop", "todo.Old", "--drop=todo.Older", "--empty", "todo.Todo"]),
    { ...plain, file: "-", check: true, backup: false, drop: ["todo.Old", "todo.Older"], empty: ["todo.Todo"] });
  for (const args of [["a", "b"], ["--drop"], ["--drop", "--check"], ["--force"]]) {
    assert.throws(() => parseDataCommand("migrate", args), UsageError, args.join(" "));
  }
  const report = migrationReport({ type: "migrated", backup: "/p/.koapp/backups/db.sqlite", tables: [
    { name: "todo.Todo", old: "120", new: "100", kept: "100", kind: "rebuilt" }, { name: "todo.Split", old: "1", new: "3", kept: "1", kind: "rebuilt" },
    { name: "todo.Tag", old: "0", new: "1", kept: "0", kind: "created" }, { name: "todo.Old", old: "12", new: "0", kept: "0", kind: "dropped" },
  ] }, false);
  assert.equal(report, "todo.Todo: 120 rows, 100 copied, 20 not copied\ntodo.Split: 1 row, 1 copied, 2 added\ntodo.Tag: new, 1 row\n"
    + "todo.Old: dropped, 12 rows\nBackup: /p/.koapp/backups/db.sqlite\n");
  assert.equal(migrationReport({ type: "migrated", tables: [] }, true), "Check only: nothing was changed. The migration would do this:\n");
});

const SERVICE = 'import { service, str, table } from "ko:app/data"; export default service("a", { tables: [table("T", { x: str() })] });';
const migrateCommand = { name: "migrate", drop: [] as string[], empty: [] as string[], check: false, backup: true } as const;

test("migrate refuses before the send what it cannot do", { timeout: 60_000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "koapp-migrate-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const command = { ...migrateCommand, drop: [], empty: [] };
  const prepare = (sql = "", free?: () => number) => prepareMigration(root, command, sql, signal, free);
  await assert.rejects(prepare(), /has \.koapp/);
  const services = join(root, ".koapp/services");
  await fs.mkdir(services, { recursive: true });
  await fs.writeFile(join(root, ".koapp/db"), "x".repeat(1024));
  await fs.writeFile(join(services, "a.ts"), SERVICE);
  await assert.rejects(prepare("", () => 1023), /not enough free space for the backup: .*--no-backup/);
  await assert.rejects(prepare("x".repeat(16 * 1024 * 1024)), /larger than one request can be/);
  const ready = await prepare();
  ready.request();
  await fs.writeFile(join(services, "b.ts"), SERVICE.replace('"a"', '"b"'));
  assert.throws(() => ready.request(), /b\.ts: the file is new/);
  await fs.writeFile(join(services, "b.ts"), SERVICE);
  await assert.rejects(prepare(), /b\.ts: Another file has the service "a" too/);
  await fs.rm(join(services, "b.ts"));
  const gone = await prepare();
  await fs.rm(join(services, "a.ts"));
  assert.throws(() => gone.request(), /a\.ts/);
});

test("migrate says what it knows after a Control-C, a lost connection and a closed stdout", { timeout: 60_000 }, async t => {
  const b = await broker(t);
  await fs.mkdir(join(b.root, ".koapp/services"), { recursive: true });
  await fs.writeFile(join(b.root, ".koapp/services/a.ts"), SERVICE);
  const args = ["migrate", "-", "--no-backup"], env = { PWD: b.root };
  const running = b.start(args, env, "hang");
  await b.arrived.held.promise;
  running.child.kill("SIGINT");
  assert.deepEqual(await running.done, { status: 1, out: "", err: "Stopped. Nothing was changed.\n" });
  assert.deepEqual(await b.run(args, env, "lose"),
    { status: 1, out: "", err: "The outcome is unknown: the migration can have run. See it with: koapp describe NAME\n" });
  const closed = await fs.open(join(b.root, ".koapp/services/a.ts"), "r");
  t.after(() => closed.close());
  const unwritten = await b.run(args, env, "", closed.fd);
  assert.equal(unwritten.status, 1);
  assert.match(unwritten.err, /^Cannot write to stdout: .*\. The migration is committed\. Backup: \/p\/db\.sqlite\n$/);
});

test("query, search, describe and call print the results and say what a failure means", { timeout: 60_000 }, async t => {
  const b = await broker(t);
  const ok = (out: string, err = "") => ({ status: 0, out, err });
  const failed = (err: string, status = 1) => ({ status, out: "", err: `${err}\n` });
  const [read, empty] = await Promise.all([b.run(["query", "read"]), b.run(["query", "-"], {}, "empty")]);
  assert.deepEqual(read, ok('{"a":1,"b":null}\n{"a":2,"b":"x"}\n'));
  assert.deepEqual(empty, ok(""));
  assert.deepEqual([...new Set(b.names)], ["koapp:cli"]);
  assert.deepEqual(await b.run(["query", "write"]), ok("", "1 row changed\n"));
  assert.deepEqual(await b.run(["query", "oops"]), failed('near "oops": syntax error'));
  assert.match((await b.run(["query", "mixed"])).err, /^The statement ran and a write is saved\. Do not run it again\. Column "a" is not a list or an object[^]*gives the text\.\n$/);
  assert.deepEqual(await b.run(["query", "SELECT big"]), failed("SQL integer is outside the safe number range. CAST the column to TEXT."));
  assert.deepEqual(await b.run(["query", "big"]), failed("The statement ran and a write is saved. Do not run it again. SQL integer is outside the safe number range. For a read, CAST the column to TEXT."));
  assert.deepEqual(await b.run(["query", "lose"]), failed("The outcome is unknown: the statement can have run and saved changes. Check before you run it again."));
  const hung = b.start(["query", "hang"]);
  await b.arrived.held.promise;
  hung.child.kill("SIGINT");
  assert.deepEqual(await hung.done, failed("Stopped. The statement can have run and saved changes. Check before you run it again."));

  assert.deepEqual(await b.run(["search"]), ok('{"kind":"tool","name":"gone.old","description":"","ready":false}\n{"kind":"tool","name":"sales.add","description":"Add an order.","ready":true}\n{"kind":"table","name":"sales.order","title":"Orders"}\n'));
  const both = await b.run(["describe", "sales.order"]);
  assert.equal(both.status, 0);
  assert.match(both.out, /^\{\n  "kind": "tool",\n  "name": "sales.order",[^]*\n\}\n\{\n  "kind": "table",[^]*"indexes": \[\]\n\}\n$/);
  assert.match((await b.run(["describe", "sales.add"])).out, /"input": \{\n    "type": "object"/);
  assert.deepEqual(await b.run(["describe", "shop.order"]), failed('No tool or table has the name "shop.order". Near names: sales.order.'));
  assert.deepEqual(await b.run(["describe", "no such"]), failed('No tool or table has the name "no such".'));
  assert.deepEqual(await b.run(["describe", "sales.busy"]), failed("The broker cannot do the operation now"));

  assert.deepEqual(await b.run(["call", "sales.add", '{"n": 1}']), ok('{"n":1}\n'));
  assert.deepEqual(await b.run(["call", "sales.add", "-"], {}, '{"n":2}'), ok('{"n":2}\n'));
  assert.deepEqual(await b.run(["call", "sales.add", '{"fail":"failed"}']), failed("No customer.\nThe tool can have run and saved changes. Check before you call it again."));
  assert.deepEqual(await b.run(["call", "sales.add", '{"fail":"invalid_arguments"}']), failed("No customer.\nThe tool did not run."));
  assert.deepEqual(await b.run(["call", "sales.add", '{"fail":"lose"}']), failed("The outcome is unknown: the tool can have run and saved changes. Check before you call it again."));
});

test("watch prints the changes of the rows until it is stopped or loses the dashboard", { timeout: 60_000 }, async t => {
  const b = await broker(t);
  const next = async () => { await b.arrived.next.promise; b.renewNext(); };
  const watch = b.start(["watch", "rows"]);
  await next();
  b.change([[int(1), int(1)], [int(2), int(0)]]);
  assert.deepEqual(await watch.line(2), ['{"added":{"id":2,"done":0}}', '{"changed":{"id":1,"done":1},"was":{"done":0}}']);
  await next();
  b.change([[int(2), int(0)]]);
  assert.equal((await watch.line(3))[2], '{"removed":{"id":1,"done":1}}');
  await next();
  watch.child.kill("SIGTERM");
  const stopped = await watch.done;
  assert.deepEqual([stopped.status, stopped.err, stopped.out.split("\n").length], [0, "", 4]);
  assert.ok(b.requests.some(frame => frame.type === "data" && frame.op.type === "unwatch"));

  const initial = b.start(["watch", "--initial", "--no-removed", "rows"]);
  assert.deepEqual(await initial.line(1), ['{"added":{"id":2,"done":0}}']);
  await next();
  b.change([[int(3), int(0)]]);
  await initial.line(2);
  await next();
  b.drop();
  assert.deepEqual(await initial.done, { status: 1, out: '{"added":{"id":2,"done":0}}\n{"added":{"id":3,"done":0}}\n', err: "The connection to the dashboard is lost.\n" });

  const closed = b.start(["watch", "--initial", "rows"]);
  closed.child.stdout!.destroy();
  assert.deepEqual(await closed.done.then(({ status, err }) => [status, err]), [0, ""]);

  assert.deepEqual(await b.run(["watch", "write"]), { status: 1, out: "", err: "a watch can only read\n" });
});

test("a command needs a pane of ko and a dashboard, and a usage error connects nowhere", { timeout: 30_000 }, async t => {
  const b = await broker(t);
  const outside = "Run this command in a pane of a ko session on this host, not in a runtime.\n";
  for (const env of [{ KO_PANE: undefined }, { KO_PANE_TOKEN: undefined }, { KO_SOCKET: undefined }, { KO_RUNTIME: "box" }, { PATH: `${process.execPath.replace(/\/[^/]+$/, "")}` }]) {
    assert.deepEqual(await b.run(["search"], env), { status: 1, out: "", err: outside });
  }
  for (const args of [["query", "read", "ana"], ["call", "a.b", "1"], ["watch"]]) {
    const result = await b.run(args);
    assert.deepEqual([result.status, result.out], [124, ""]);
  }
  assert.equal((await b.run(["call", "a.b", "-"], {}, "[1]")).status, 124);
  assert.equal((await b.run(["query", "-"], {}, Buffer.from([0xff]))).status, 124);
  assert.deepEqual(b.requests, []);
  assert.match((await b.run(["--help"])).out, /^Usage: koapp build [^]*need a running dashboard:\n  koapp query \[--\] SQL/);
  await fs.rm(b.socket);
  assert.deepEqual(await b.run(["watch", "rows"]), { status: 1, out: "", err: NO_DASHBOARD });
});

test("only a closed reader ends a command without an error, and a stopped call can have run", { timeout: 30_000 }, async t => {
  const b = await broker(t);
  const file = join(b.root, "out");
  await fs.writeFile(file, "");
  const readOnly = await fs.open(file, "r");
  t.after(() => readOnly.close());
  for (const [args, ran] of [[["query", "read"], " The statement ran. Do not run it again only for the output."],
    [["call", "sales.add"], " The tool ran. Do not call it again only for the output."], [["search"], ""]] as const) {
    const result = await b.run([...args], {}, undefined, readOnly.fd);
    assert.equal(result.status, 1, result.err);
    assert.match(result.err, new RegExp(`^Cannot write to stdout: .*EBADF.*\\.${ran.replaceAll(".", "\\.")}\n$`));
  }
  b.requests.length = 0;
  const call = b.start(["call", "sales.add", '{"fail":"hang"}']);
  await b.arrived.held.promise;
  call.child.kill("SIGTERM");
  assert.deepEqual(await call.done, { status: 1, out: "", err: "Stopped. The tool can have run and saved changes. Check before you call it again.\n" });
  assert.equal(b.requests.filter(frame => frame.type === "invoke").length, 1);
});

test("call refuses a number which it would change, and keeps each key as data", () => {
  for (const json of ['{"id":9007199254740993}', '{"a":[{"b":-9007199254740993}]}', '{"a":{"b":1e999}}']) {
    assert.throws(() => parseDataCommand("call", ["a.b", json]), { constructor: UsageError }, json);
  }
  const command = parseDataCommand("call", ["a.b", '{"__proto__":{"a":1},"big":1e300,"text":"9007199254740993"}']);
  assert.ok(command.name === "call" && command.args !== "-");
  assert.deepEqual(Object.keys(command.args), ["__proto__", "big", "text"]);
  assert.equal(Object.getPrototypeOf(command.args), Object.prototype);
});
