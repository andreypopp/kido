// The example "notes" on a real directory, with rows of the test in place of the table.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once, EventEmitter } from "node:events";
import fs, { existsSync, mkdirSync, renameSync, type FSWatcher } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { serviceDefinition } from "../tools/service.ts";

type Note = { id: string; text: string };

async function example(t: TestContext) {
  const project = await realpath(await mkdtemp(join(tmpdir(), "koapp-notes-")));
  t.after(() => rm(project, { recursive: true, force: true }));
  const service = join(project, ".koapp/services/notes.ts");
  await mkdir(join(project, ".koapp/services"), { recursive: true });
  await copyFile(join(import.meta.dirname, "../examples/notes/notes.ts"), service);
  const sdk = ["definitions", "service"].map(name => `export * from "${pathToFileURL(join(import.meta.dirname, `../tools/${name}.ts`)).href}";`);
  const hooks = registerHooks({ resolve: (specifier, context, next) => specifier === "ko:app/data"
    ? { url: `data:text/javascript,${encodeURIComponent(sdk.join(""))}`, shortCircuit: true } : next(specifier, context) });
  const definition = serviceDefinition((await import(pathToFileURL(service).href)).default)!;
  hooks.deregister();
  return { notes: join(project, "notes"), source: definition.tables[0]!.source! };
}

/** Runs `start` of the source into a map in place of the table. */
function run(t: TestContext, source: Awaited<ReturnType<typeof example>>["source"], replaced?: () => Promise<unknown>) {
  // The minute after which the source reads all again is one of the test.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const minute = () => t.mock.timers.tick(60_000);
  const table = new Map<string, string>();
  const calls = new EventEmitter();
  /**
   * Waits until the calls of the source have made the table `expected`. A watcher can lose an event, so
   * with `lost` the minute passes when no call comes.
   */
  const holds = async (expected: Record<string, string>, lost = true) => {
    const end = Date.now() + 10_000;
    const wanted = JSON.stringify(Object.entries(expected).sort());
    while (JSON.stringify([...table].sort()) !== wanted) {
      if (Date.now() > end) assert.deepEqual(Object.fromEntries(table), expected);
      await once(calls, "call", { signal: AbortSignal.timeout(1000) }).catch(() => { if (lost) minute(); });
    }
  };
  const rows = {
    async replace(all: readonly Note[]) {
      table.clear();
      for (const { id, text } of all) table.set(id, text);
      await replaced?.();
      replaced = undefined;
      calls.emit("call");
    },
    async put(note: Note | readonly Note[]) {
      for (const { id, text } of [note].flat() as Note[]) table.set(id, text);
      calls.emit("call");
    },
    async delete(ids: string | readonly string[]) {
      for (const id of [ids].flat() as string[]) table.delete(id);
      calls.emit("call");
    },
  };
  const stop = new AbortController();
  const running = Promise.resolve(source.start(rows as never, stop.signal));
  running.catch(() => {});
  t.after(() => stop.abort());
  const write = async (...list: { before?: Note; after?: Note }[]) =>
    source.write!(list as never, AbortSignal.timeout(5000));
  return { table, minute, holds, write, stop, running };
}

const note = (id: string, text: string): Note => ({ id, text });

test("the example notes reads its files, follows them and writes them", { timeout: 30_000 }, async t => {
  const { notes, source } = await example(t);
  const file = (name: string) => join(notes, name);
  const read = (name: string) => readFile(file(name), "utf8");
  // A rename, so that the service never reads a half written file.
  const save = async (name: string, text: string | Buffer) => {
    await writeFile(file(".save"), text);
    await rename(file(".save"), file(name));
  };
  await mkdir(file("x.md"), { recursive: true });
  await save("a.md", "one");
  await save("bom.md", "﻿marked");
  await save("bad.md", Buffer.from([0xff, 0x41]));
  await save("other.txt", "no note");
  const errors = t.mock.method(console, "error", () => {});

  const watchers = () => process.getActiveResourcesInfo().filter(kind => kind === "FSEventWrap").length;
  const before = watchers();
  // The watcher of the source, for its events: a second one would make it lose some.
  let watcher: FSWatcher | undefined;
  const watch = fs.watch;
  const spy = t.mock.method(fs, "watch", (...args: Parameters<typeof watch>) => watcher = watch(...args));
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  // An event which arrives during the first replace, before the source asks for one.
  const { table, minute, holds, write, stop, running } = run(t, source, async () => {
    let seen = false;
    watcher!.once("change", () => { seen = true; });
    for (let turn = 0; !seen && turn < 50; turn++) {
      await save("late.md", "during");
      await delay(200);
    }
    assert.ok(seen);
  });

  const start = { "a.md": "one", "bom.md": "﻿marked", "late.md": "during" };
  // Only the event can bring late.md.
  await holds(start, false);
  // The minute reads all again.
  table.delete("a.md");
  minute();
  await holds(start);
  assert.match(String(errors.mock.calls[0]?.arguments[0]), /notes\/bad\.md is not valid UTF-8/);
  await save("b.md", "two");
  await holds({ ...start, "b.md": "two" });
  await save("b.md", "three");
  await holds({ ...start, "b.md": "three" });
  await rm(file("b.md"));
  await holds(start);

  await write({ after: note("c.md", "new") });
  assert.equal(await read("c.md"), "new");
  await write({ before: note("bom.md", "﻿marked"), after: note("bom.md", "﻿marked!") });
  assert.equal(await read("bom.md"), "﻿marked!");
  await write({ before: note("c.md", "new") }, { after: note("d.md", "new") });
  assert.equal(await read("d.md"), "new");
  await write({ before: note("d.md", "new") });
  await holds({ ...start, "bom.md": "﻿marked!" });
  assert.deepEqual((await readdir(notes)).sort(), ["a.md", "bad.md", "bom.md", "late.md", "other.txt", "x.md"]);

  // A state which the disk does not have refuses the whole change.
  await assert.rejects(write({ after: note("new.md", "n") }, { before: note("a.md", "old"), after: note("a.md", "mine") }),
    { message: "a.md changed on disk. Read it again." });
  await assert.rejects(write({ before: note("gone.md", "old") }), /gone\.md changed on disk/);
  for (const id of ["a.md", "bad.md", "x.md"]) {
    await assert.rejects(write({ after: note(id, "over") }), /changed on disk/);
  }
  for (const id of ["../y.md", "sub/y.md", "y.txt", "y\0.md"]) {
    await assert.rejects(write({ after: note(id, "y") }), /is not a file name/);
  }
  assert.equal(await read("a.md"), "one");
  assert.ok(!existsSync(file("new.md")) && !existsSync(file("../y.md")));

  // The second file cannot be replaced after the first one was: the file events bring the table back to the disk.
  if (process.platform === "darwin") {
    const flag = (value: string) => promisify(execFile)("chflags", [value, file("late.md")]);
    await flag("uchg");
    try {
      await assert.rejects(write({ before: note("a.md", "one"), after: note("a.md", "half") },
        { before: note("late.md", "during"), after: note("late.md", "half") }), /EPERM/);
      await holds({ ...start, "a.md": "half", "bom.md": "﻿marked!" });
    } finally { await flag("nouchg"); }
  }

  stop.abort();
  await assert.rejects(running, { name: "AbortError" });
  // A closed handle goes in the close phase of the loop.
  for (let turn = 0; turn < 2; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(watchers(), before);
});

test("the example notes lets the disk decide which names are one file", { timeout: 30_000 }, async t => {
  const { notes, source } = await example(t);
  const file = (name: string) => join(notes, name);
  const read = (name: string) => readFile(file(name), "utf8");
  await mkdir(notes, { recursive: true });
  await writeFile(file("readme.md"), "read me");
  await writeFile(file("p.md"), "p");
  const one = existsSync(file("README.md"));
  const { holds, write } = run(t, source);
  await holds({ "readme.md": "read me", "p.md": "p" });

  await rename(file("readme.md"), file("README.md"));
  await holds({ "README.md": "read me", "p.md": "p" });
  await assert.rejects(write({ before: note("readme.md", "read me") }), /readme\.md changed on disk/);
  assert.equal(await read("README.md"), "read me");

  if (one) {
    await assert.rejects(write({ after: note("readme.md", "over") }), /EEXIST/);
    await assert.rejects(write({ before: note("p.md", "p") }, { after: note("P.md", "p2") }), /EEXIST/);
    assert.equal(await read("p.md"), "p");
    // The first of two such names is saved, and the refusal says that the change is not.
    await assert.rejects(write({ after: note("q.md", "1") }, { after: note("Q.md", "2") }), /EEXIST/);
    assert.equal(await read("q.md"), "1");
    assert.equal(await read("README.md"), "read me");
    assert.deepEqual((await readdir(notes)).sort(), ["README.md", "p.md", "q.md"]);
  }
});

test("the example notes keeps the mode of a file", { timeout: 30_000 }, async t => {
  const { notes, source } = await example(t);
  await mkdir(notes, { recursive: true });
  await writeFile(join(notes, "a.md"), "one");
  await chmod(join(notes, "a.md"), 0o600);
  const { holds, write } = run(t, source);
  await holds({ "a.md": "one" });
  await write({ before: note("a.md", "one"), after: note("a.md", "two") });
  assert.equal((await stat(join(notes, "a.md"))).mode & 0o777, 0o600);
});

for (const replaced of [false, true]) {
  test(`the example notes fails when its directory is moved away${replaced ? " and made again" : ""}`, { timeout: 30_000 }, async t => {
    const { notes, source } = await example(t);
    await mkdir(notes, { recursive: true });
    await writeFile(join(notes, "a.md"), "one");
    const { minute, holds, running } = run(t, source);
    await holds({ "a.md": "one" });
    // In one tick: on Linux the event of the move arrives between two awaited calls.
    renameSync(notes, `${notes}.away`);
    if (replaced) mkdirSync(notes);
    // The event of the move can be lost.
    AbortSignal.timeout(1000).addEventListener("abort", minute);
    const late = new Promise((_, reject) => AbortSignal.timeout(10_000).addEventListener("abort", () => reject(new Error("still runs"))));
    // A new start reads the directory which is there then.
    await assert.rejects(Promise.race([running, late]), replaced ? /notes\/ was moved/ : /ENOENT/);
  });
}
