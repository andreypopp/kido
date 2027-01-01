import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { cleanTitle, entryName, titleWriter, viewTitle } from "./title.ts";

test("a title loses controls, format marks and lone surrogates, and is cut on a character", () => {
  assert.equal(cleanTitle("a\u001b]0;b\u0007c\u009bd"), "a ]0;b c d");
  assert.equal(cleanTitle("  one\n\t two ‮three‏ "), "one two three");
  assert.equal(cleanTitle("x\ud800y"), "x�y");
  assert.equal(cleanTitle("é".repeat(200)), "é".repeat(96));
  assert.equal(cleanTitle("a" + "€".repeat(80)), "a" + "€".repeat(63));
});

test("the writer has one write in work, sends only the latest title, and not twice", async () => {
  const sent: string[] = [];
  let gate = Promise.withResolvers<void>();
  const writer = titleWriter("Todo", title => { sent.push(title); return gate.promise; });
  writer.page("early");
  writer.arm();
  writer.page("one");
  writer.page("two");
  await Promise.resolve();
  assert.deepEqual(sent, ["early"]);
  const first = gate;
  gate = Promise.withResolvers();
  first.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ["early", "two"]);
  writer.page("two\u0007");
  writer.page("");
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  writer.page(" ");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ["early", "two", "Todo"]);
});

test("a stopped writer writes no more and gives the write in work", async () => {
  const sent: string[] = [];
  const gate = Promise.withResolvers<void>();
  const writer = titleWriter("Todo", title => { sent.push(title); return gate.promise; });
  writer.arm();
  await Promise.resolve();
  const work = writer.stop();
  writer.page("late");
  assert.ok(work);
  gate.resolve();
  await work;
  assert.deepEqual(sent, ["Todo"]);
  assert.equal(writer.stop(), undefined);
});

test("a restarted writer waits for the page before it writes", async () => {
  const sent: string[] = [];
  const writer = titleWriter("Todo", async title => { sent.push(title); }, true);
  writer.arm();
  await Promise.resolve();
  assert.deepEqual(sent, []);
  writer.page("");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ["Todo"]);
});

test("an app has the name of app.json, else of its directory or file", async t => {
  const dir = await mkdtemp("/tmp/ko-title-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = join(dir, "notes");
  await mkdir(app);
  const page = join(app, "page.ts");
  assert.equal(entryName(page), "notes");
  assert.equal(entryName(join(dir, "todo.ts")), "todo");
  const manifest = join(app, "app.json");
  for (const [text, name] of [['{"name":"My notes"}', "My notes"], ['{"name":" "}', "notes"], ['{"name":3}', "notes"],
    ['{"name":"a\\u0007b"}', "notes"], ["not json", "notes"], [`{"name":"a","x":"${"x".repeat(17000)}"}`, "notes"]] as const) {
    await writeFile(manifest, text);
    assert.equal(entryName(page), name, text.slice(0, 40));
  }
  await rm(manifest);
  await writeFile(join(dir, "other.json"), '{"name":"Linked"}');
  await symlink(join(dir, "other.json"), manifest);
  assert.equal(entryName(page), "notes");
});

const terminal = { surface: { type: "terminal" }, status: async () => {} } as unknown as Parameters<typeof viewTitle>[0]["view"];
const named = `\x1b]0;Notes\x1b\\\x1b]7501;state=idle:title=${Buffer.from("Notes").toString("base64")}\x1b\\`;
const shell = "\x1b]0;shell\x1b\\";
const cleared = "\x1b]7501;state=clear\x1b\\";

test("a terminal title is also the title of a root record, which the end and a crash clear", async () => {
  for (const crash of [false, true]) {
    const written: string[] = [];
    const title = viewTitle({ view: terminal, name: "Notes", env: {}, saved: "shell", write: text => { written.push(text); } })!;
    title.arm();
    await new Promise(resolve => setImmediate(resolve));
    if (crash) title.restore(text => written.push(text));
    else await title.end();
    assert.deepEqual(written, [named, shell + cleared]);
  }
});

test("after the app takes the status the end and a crash leave its record", async () => {
  for (const crash of [false, true]) {
    const written: string[] = [];
    const title = viewTitle({ view: terminal, name: "Notes", env: {}, saved: "shell", write: text => { written.push(text); } })!;
    title.arm();
    await new Promise(resolve => setImmediate(resolve));
    await title.release();
    if (crash) title.restore(text => written.push(text));
    else await title.end();
    assert.deepEqual(written, [named, shell]);
  }
});

test("a crash before the first title writes nothing", () => {
  const written: string[] = [];
  viewTitle({ view: terminal, name: "Notes", env: {}, saved: "shell", write: () => {} })!.restore(text => written.push(text));
  assert.deepEqual(written, []);
});
