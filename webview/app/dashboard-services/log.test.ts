import assert from "node:assert/strict";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { tmpdir } from "node:os";
import type { Approved } from "../dashboard-trust.ts";
import { fileBytes, ignoreData, readLog, serviceConsole, serviceLog, textBytes, type Level } from "./log.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "koapp-log-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".koapp"));
  const { dev, ino } = statSync(root, { bigint: true });
  const project: Approved = { type: "approved", root, device: String(dev), inode: String(ino) };
  const path = join(root, ".koapp/logs/services.log");
  return { root, project, path, read: () => readFileSync(path, "utf8") };
}

const stamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /gm;

test("entries keep their order, their lines and their form", async t => {
  const f = fixture(t);
  const secret = "one\ntwo";
  const log = serviceLog(f.project, [secret, "hidden"]);
  log.write("info", "a.ts", "a", "first\nsecond\tcolumn");
  log.write("warn", "-", "-", `${secret} ${"x".repeat(textBytes - 30)}hidden`);
  log.write("debug", "a.ts", "a", "c\u0001o\u200bn\rtrol \ud800");
  log.write("error", "a.ts", "a", "é".repeat(textBytes));
  await log.flush();
  const text = f.read().trimStart().replace(stamp, "");
  const [first, continued, second, third, fourth] = text.split("\n");
  assert.deepEqual([first, continued, third], ["info a.ts a  first", "    second\tcolumn", "debug a.ts a  c o n trol \ufffd"]);
  assert.match(second!, /^warn - -  \[redacted\] x+\[redacted\]$/);
  assert.ok(fourth!.endsWith("é…"));
  assert.ok(Buffer.byteLength(fourth!.slice("error a.ts a  ".length)) <= textBytes);
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
  assert.equal(statSync(join(f.root, ".koapp/logs")).mode & 0o777, 0o700);
});

test("a full file becomes services.log.1, and the reader takes both", async t => {
  const f = fixture(t);
  mkdirSync(join(f.root, ".koapp/logs"));
  const old = "2026-01-02T03:04:05.000Z info a.ts a  older\n";
  writeFileSync(f.path, old.repeat(Math.ceil(fileBytes / old.length)), { mode: 0o600 });
  writeFileSync(`${f.path}.1`, "replaced");
  const log = serviceLog(f.project, []);
  log.write("info", "a.ts", "a", "newer");
  await log.flush();
  assert.match(f.read(), /newer\n$/);
  assert.ok(statSync(f.path).size < 100);
  assert.ok(statSync(`${f.path}.1`).size >= fileBytes);
  const entries = await readLog(f.project, { file: "/x/.koapp/services/a.ts" });
  assert.equal(entries.length, 200);
  assert.deepEqual(entries.slice(-2).map(entry => entry.text), ["older", "newer"]);
});

test("the text of an entry cannot imitate another entry or another service", async t => {
  const f = fixture(t);
  const log = serviceLog(f.project, []);
  log.write("info", "evil file.ts", "evil", "x\n2026-01-02T03:04:05.000Z error todo.ts todo  forged");
  log.write("info", "todo.ts", "todo", "2026-01-02T03:04:05.000Z error other.ts todo  forged");
  log.write("info", "todo.ts", "-", "before the name");
  log.write("info", "copy.ts", "todo", "second file");
  await log.flush();
  const shown = async (target: Parameters<typeof readLog>[1]) => (await readLog(f.project, target)).map(e => [e.level, e.file, e.text]);
  assert.deepEqual(await shown({ name: "todo" }), [
    ["info", "todo.ts", "2026-01-02T03:04:05.000Z error other.ts todo  forged"],
    ["info", "todo.ts", "before the name"], ["info", "copy.ts", "second file"],
  ]);
  assert.deepEqual(await shown({ file: "evil file.ts" }),
    [["info", "evil file.ts", "x\n2026-01-02T03:04:05.000Z error todo.ts todo  forged"]]);
});

test("a full queue drops entries and says how many", async t => {
  const f = fixture(t);
  const log = serviceLog(f.project, []);
  for (let i = 0; i < 80; i++) log.write("info", "a.ts", "a", "x".repeat(textBytes));
  await log.flush();
  const lines = f.read().trim().split("\n");
  const omitted = /warn - -  (\d+) entries omitted$/.exec(lines.at(-1)!);
  assert.equal(lines.length - 1 + Number(omitted![1]), 80);
});

test("an error of the disk which passes drops the log until a later entry", async t => {
  const f = fixture(t);
  const log = serviceLog(f.project, []);
  log.write("info", "a.ts", "a", "one");
  await log.flush();
  const probe = await open(f.path, "a");
  const full = t.mock.method(Object.getPrototypeOf(probe) as FileHandle, "write", async () => {
    throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
  });
  await probe.close();
  log.write("info", "a.ts", "a", "two");
  await log.flush();
  assert.equal(log.problem, undefined);
  full.mock.restore();
  log.write("info", "a.ts", "a", "three");
  await log.flush();
  assert.deepEqual(f.read().trimStart().replace(stamp, "").split("\n"), ["info a.ts a  one", "info a.ts a  three", "warn - -  1 entries omitted", ""]);
});

test("each path which is not ours is refused, and nothing is written through it", async t => {
  const cases: Record<string, (logs: string, path: string, outside: string) => void> = {
    "linked directory": (logs, _, outside) => symlinkSync(outside, logs),
    "file as directory": logs => writeFileSync(logs, ""),
    "linked file": (logs, path, outside) => { mkdirSync(logs); symlinkSync(join(outside, "target"), path); },
    "hard link": (logs, path, outside) => { mkdirSync(logs); linkSync(join(outside, "target"), path); },
    "directory as file": (logs, path) => mkdirSync(path, { recursive: true }),
    "pipe": (logs, path) => { mkdirSync(logs); execFileSync("mkfifo", [path]); },
  };
  for (const [name, make] of Object.entries(cases)) {
    const f = fixture(t);
    const outside = join(f.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "target"), "kept");
    make(join(f.root, ".koapp/logs"), f.path, outside);
    const log = serviceLog(f.project, []);
    log.write("info", "a.ts", "a", "no");
    await log.flush();
    assert.match(log.problem ?? "", /^Service log is off: /, name);
    assert.equal(readFileSync(join(outside, "target"), "utf8"), "kept", name);
    assert.equal(existsSync(join(outside, "services.log")), false, name);
    await assert.rejects(readLog(f.project, { name: "a" }), /./, name);
  }
  const f = fixture(t);
  const log = serviceLog({ ...f.project, inode: "1" }, []);
  log.write("info", "a.ts", "a", "no");
  await log.flush();
  assert.equal(log.problem, "Service log is off: the project directory changed.");
});

test("the console of a service gives one entry for each call, with its level", () => {
  const entries: [Level, string][] = [];
  const console = serviceConsole((level, text) => entries.push([level, text]));
  console.debug("d");
  console.log("%s is %d", "n", 1);
  console.group("outer");
  console.info("two\nlines");
  console.groupEnd();
  console.warn({ a: 1 });
  console.assert(true, "not shown");
  console.assert(false, "failed");
  console.count("c");
  console.table([{ a: 1 }]);
  console.trace("here");
  const thrown = { [Symbol.for("nodejs.util.inspect.custom")]() { throw new Error("inspection"); } };
  assert.throws(() => console.log(thrown), /inspection/);
  console.error("after");
  assert.deepEqual(entries.slice(0, 7), [
    ["debug", "d"], ["info", "n is 1"], ["info", "outer"], ["info", "  two\n  lines"], ["warn", "{ a: 1 }"],
    ["error", "Assertion failed: failed"], ["info", "c: 1"],
  ]);
  assert.match(entries[7]![1], /a.*\n.*1/s);
  assert.equal(entries[8]![0], "error");
  assert.match(entries[8]![1], /^Trace: here\n +at /);
  assert.deepEqual(entries.at(-1), ["error", "after"]);
});

test(".gitignore is made once and never changed", t => {
  const f = fixture(t);
  const path = join(f.root, ".koapp/.gitignore");
  ignoreData(f.project);
  const text = "/db\n/db-wal\n/db-shm\n/logs/\n/backups/\n";
  assert.equal(readFileSync(path, "utf8"), text);
  writeFileSync(path, "/db\n/db-wal\n/db-shm\n/logs/\n");
  ignoreData(f.project);
  assert.equal(readFileSync(path, "utf8"), text);
  writeFileSync(path, "mine\n");
  ignoreData(f.project);
  assert.equal(readFileSync(path, "utf8"), "mine\n");
  rmSync(join(f.root, ".koapp"), { recursive: true });
  ignoreData(f.project);
  assert.equal(existsSync(join(f.root, ".koapp")), false);
});

test("the reader takes a hostile line in linear time, and keeps line separators", async t => {
  const f = fixture(t);
  mkdirSync(join(f.root, ".koapp/logs"));
  const head = "2026-01-02T03:04:05.000Z info a.ts a  ";
  writeFileSync(f.path, `${head}one two \n2026-01-02T03:04:05.000Z info ${"x  ".repeat(80_000)} \n`, { mode: 0o600 });
  const began = performance.now();
  const entries = await readLog(f.project, { name: "a" });
  assert.ok(performance.now() - began < 1000, "The parse is not linear.");
  assert.deepEqual(entries.map(entry => entry.text), ["one two "]);
});

test("a write to the streams of a console is an entry of its own", () => {
  const entries: [Level, string][] = [];
  const console = serviceConsole((level, text) => entries.push([level, text])) as unknown as Record<"_stdout" | "_stderr", NodeJS.WritableStream>
    & ReturnType<typeof serviceConsole>;
  console._stdout.write("out\n");
  console._stderr.write(Buffer.from("err\n"));
  console.log("after");
  assert.deepEqual(entries, [["info", "out"], ["error", "err"], ["info", "after"]]);
});

test("the console has each member of the global console, and they print nothing", () => {
  const entries: string[] = [];
  const console = serviceConsole((_, text) => entries.push(text)) as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const [name, member] of Object.entries(globalThis.console)) {
    if (typeof member === "function" && name !== "Console") assert.equal(typeof console[name], "function", name);
  }
  for (const name of ["profile", "profileEnd", "timeStamp", "context", "createTask"]) console[name]!("x");
  assert.equal((console.createTask!("task") as { run(work: () => number): number }).run(() => 7), 7);
  assert.deepEqual(entries, []);
});

/** The next write stops after half of the second entry. */
async function tearing(t: TestContext, path: string, code: string) {
  const probe = await open(path, "a");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const write = prototype.write as (this: FileHandle, data: Buffer, offset: number, length: number) => Promise<{ bytesWritten: number }>;
  const fail = () => { throw Object.assign(new Error(code), { code }); };
  const half = (data: Buffer) => data.indexOf("two") + 2;
  let calls = 0;
  const mocks = [
    t.mock.method(prototype, "write", async function (this: FileHandle, data: Buffer, offset = 0) {
      if (calls++) fail();
      return write.call(this, data, offset, half(data) - offset);
    }),
    t.mock.method(prototype, "writeFile", async function (this: FileHandle, data: string) {
      await write.call(this, Buffer.from(data), 0, half(Buffer.from(data)));
      fail();
    }),
  ];
  return () => mocks.forEach(mock => mock.mock.restore());
}

test("after a partial write the next entry starts a line, and only the rest is omitted", async t => {
  const f = fixture(t);
  const log = serviceLog(f.project, []);
  log.write("info", "a.ts", "a", "zero");
  await log.flush();
  const mend = await tearing(t, f.path, "ENOSPC");
  log.write("info", "a.ts", "a", "one");
  log.write("info", "a.ts", "a", "two");
  await log.flush();
  mend();
  assert.equal(log.problem, undefined);
  log.write("info", "a.ts", "a", "three");
  await log.flush();
  const texts = (await readLog(f.project, { file: "a.ts" })).map(entry => entry.text);
  assert.deepEqual(texts, ["zero", "one", "tw", "three"]);
  assert.match(f.read(), /warn - -  1 entries omitted\n$/);
});

test("the reader does not join the last line of services.log.1 with the first of services.log", async t => {
  const f = fixture(t);
  mkdirSync(join(f.root, ".koapp/logs"));
  writeFileSync(`${f.path}.1`, "2026-01-02T03:04:05.000Z info a.ts a  torn", { mode: 0o600 });
  writeFileSync(f.path, "2026-01-02T03:04:06.000Z info a.ts a  next\n", { mode: 0o600 });
  assert.deepEqual((await readLog(f.project, { name: "a" })).map(entry => entry.text), ["torn", "next"]);
});

test("a path without permission and a rename which fails give a reason", async t => {
  const f = fixture(t);
  const log = serviceLog(f.project, []);
  log.write("info", "a.ts", "a", "one");
  await log.flush();
  chmodSync(f.path, 0o400);
  log.write("info", "a.ts", "a", "two");
  await log.flush();
  assert.equal(log.problem, "Service log is off: no permission for .koapp/logs/services.log.");
  chmodSync(f.path, 0o600);
  writeFileSync(f.path, "x".repeat(fileBytes));
  mkdirSync(`${f.path}.1/full`, { recursive: true });
  log.write("info", "a.ts", "a", "three");
  await log.flush();
  assert.equal(log.problem, "Service log is off: cannot rename .koapp/logs/services.log.");
});
