import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { listApps } from "./dashboard-apps.ts";
import { appView } from "./dashboard-launch.ts";
import type { Approved } from "./dashboard-trust.ts";
import { dashboardCalls } from "./dashboard-host.ts";
import { appRecord, recordWriter } from "./dashboard-records.ts";
import { authorize } from "./dashboard-trust.ts";

async function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync("/tmp/koapp-apps-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project");
  const external = join(base, "external");
  const app = join(root, ".koapp");
  const apps = join(app, "apps");
  mkdirSync(app, { recursive: true });
  mkdirSync(external);
  symlinkSync(external, join(app, "services"));
  const project = await authorize(root, {
    stateHome: join(base, "state"), interactive: true, platform: process.platform, async ask() { return "y"; }, notify() {}, async handoff() {},
  });
  assert.equal(project.type, "approved");
  function add(id: string, manifest?: string | Buffer) {
    const dir = join(apps, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "page.ts"), "not valid TypeScript !!!");
    if (manifest !== undefined) writeFileSync(join(dir, "app.json"), manifest);
    return dir;
  }
  return { base, root, project, apps, external, add, list: () => listApps(project) };
}

test("only direct pages count, and listing never runs or builds a page", async t => {
  const { base, apps, list, add } = await fixture(t);
  assert.deepEqual(await list(), { apps: [], issues: [] });
  const marker = join(base, "ran");
  const dir = add(".hidden", JSON.stringify({
    name: "Z", description: "one", id: "fake", path: base, argv: [], flags: [], package: {}, serve: true,
  }));
  writeFileSync(join(dir, "page.ts"), `import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(marker)}, 'ran'); throw Error('unexpected import');`);
  writeFileSync(join(dir, "package.json"), "not JSON");
  add("a", '{"name":"Z"}');
  add("z", '{"name":"A"}');
  add("default");
  add("no-entry/nested");
  writeFileSync(join(apps, "no-entry", "app.json"), "invalid");
  mkdirSync(join(apps, "no\nentry"));
  writeFileSync(join(apps, "notes"), "");
  assert.deepEqual(await list(), {
    apps: [
      { kind: "directory", id: "z", name: "A", description: "" },
      { kind: "directory", id: ".hidden", name: "Z", description: "one" },
      { kind: "directory", id: "a", name: "Z", description: "" },
      { kind: "directory", id: "default", name: "default", description: "" },
    ], issues: [],
  });
  assert.equal(existsSync(marker), false);
});

test("a TypeScript file and a directory can have the same name but different IDs", async t => {
  const { base, apps, add, list } = await fixture(t);
  add("todo");
  add("foo.ts");
  const marker = join(base, "ran");
  const page = join(apps, "todo.ts");
  writeFileSync(page, `import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(marker)}, 'ran'); throw Error('unexpected import');`);
  writeFileSync(join(apps, "todo.d.ts"), "");
  writeFileSync(join(apps, "todo.json"), "invalid");
  writeFileSync(join(apps, "todo.html"), "invalid");
  writeFileSync(join(apps, "broken.ts"), "not valid TypeScript !!!");
  writeFileSync(join(apps, "bad\nid.ts"), "");
  symlinkSync(page, join(apps, "link.ts"));
  const read = t.mock.method(fs, "readFile");
  const result = await list();
  assert.deepEqual(result.apps, [
    { kind: "file", id: "broken.ts", name: "broken", description: "" },
    { kind: "directory", id: "foo.ts", name: "foo.ts", description: "" },
    { kind: "directory", id: "todo", name: "todo", description: "" },
    { kind: "file", id: "todo.ts", name: "todo", description: "" },
  ]);
  assert.deepEqual(result.issues.map(i => i.id), ["bad\nid.ts", "link.ts"]);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(existsSync(marker), false);
});

test("invalid metadata and unsafe IDs do not hide valid apps at the byte limits", async t => {
  const { add, list } = await fixture(t);
  const name = "é".repeat(128);
  const valid = JSON.stringify({ name, description: "text" });
  const full = valid.padEnd(16 * 1024 - Buffer.byteLength(valid) + valid.length);
  add("ok", full);
  add("long", full + " ");
  add("object", "[]");
  add("null", "null");
  add("invalid", "{");
  add("bytes", Buffer.concat([Buffer.from('{"name":"'), Buffer.from([255]), Buffer.from('"}')]));
  add("description", '{"description":null}');
  add("bad\nID", '{"name":"safe"}');
  for (const [id, value] of Object.entries({ blank: " \t", control: "a\u009f", wide: name + "a", type: 1 })) {
    add(id, JSON.stringify({ name: value }));
  }
  const result = await list();
  // A wrong app.json keeps the app, by the name of its directory.
  const wrong = ["blank", "bytes", "control", "description", "invalid", "null", "object", "type", "wide"];
  assert.deepEqual(result.apps, [...wrong.map(id => ({ kind: "directory", id, name: id, description: "" })),
    { kind: "directory", id: "ok", name, description: "text" }]);
  assert.deepEqual(result.issues.map(i => i.id), [
    "bad\nID", "blank", "bytes", "control", "description", "invalid", "long", "null", "object", "type", "wide",
  ]);
});

test("links to local apps and approved services, directories and FIFOs are not app inputs", async t => {
  const { apps, external, add, list } = await fixture(t);
  const ok = add("ok", "{}");
  writeFileSync(join(external, "page.ts"), "");
  symlinkSync(ok, join(apps, "inside"));
  symlinkSync(external, join(apps, "outside"));
  symlinkSync("missing", join(apps, "broken"));
  symlinkSync(join(ok, "app.json"), join(add("manifest"), "app.json"));
  mkdirSync(join(add("directory"), "app.json"));
  for (const id of ["entry", "pipe"]) mkdirSync(join(apps, id));
  symlinkSync(join(external, "page.ts"), join(apps, "entry", "page.ts"));
  execFileSync("mkfifo", [join(apps, "pipe", "page.ts"), join(add("fifo"), "app.json")], { timeout: 5000 });
  const result = await list();
  assert.deepEqual(result.apps, [{ kind: "directory", id: "ok", name: "ok", description: "" }]);
  assert.deepEqual(result.issues.map(i => i.id), ["broken", "directory", "entry", "fifo", "inside", "manifest", "outside", "pipe"]);
  assert.ok(result.issues.every(i => !i.message.includes("/")));
});

test("a directory swap after validation cannot expose a manifest from approved services", async t => {
  const { base, external, add, list } = await fixture(t);
  const swap = add("swap");
  const restore = add("restore", "{}");
  writeFileSync(join(external, "page.ts"), "");
  writeFileSync(join(external, "app.json"), '{"name":"outside"}');
  const { realpath, open } = fs;
  const swapped = new Set<string>();
  let reads = 0;
  t.mock.method(fs, "realpath", async (path: string, encoding: "buffer") => {
    const result = await realpath(path, encoding);
    if ((path === swap || path === restore) && !swapped.has(path)) {
      renameSync(path, join(base, path === swap ? "swap" : "restore"));
      symlinkSync(external, path);
      swapped.add(path);
    }
    return result;
  });
  t.mock.method(fs, "open", async (path: string, flags: number) => {
    const file = await open(path, flags);
    if (path === join(restore, "app.json")) {
      rmSync(restore);
      renameSync(join(base, "restore"), restore);
    }
    t.mock.method(file, "read", () => { reads++; throw new Error(); });
    return file;
  });
  const result = await list();
  assert.equal(swapped.size, 2);
  assert.equal(reads, 0);
  assert.deepEqual(result.apps, []);
  assert.deepEqual(result.issues.map(i => i.id), ["restore", "swap"]);
});

test("a swap at the last page lookup invalidates the directory app", async t => {
  const { base, external, add, list } = await fixture(t);
  const dir = add("swap");
  const page = join(dir, "page.ts");
  writeFileSync(join(external, "page.ts"), "");
  const { lstat } = fs;
  let lookups = 0;
  t.mock.method(fs, "lstat", async (path: string | Buffer, options?: { bigint: true }) => {
    if (path === page && ++lookups === 2) {
      renameSync(dir, join(base, "old"));
      symlinkSync(external, dir);
    }
    return lstat(path, options);
  });
  const result = await list();
  assert.equal(lookups, 2);
  assert.deepEqual(result.apps, []);
  assert.deepEqual(result.issues.map(i => i.id), ["swap"]);
});

test("invalid UTF-8 names give issues only for app candidates", async t => {
  const { apps, add, list } = await fixture(t);
  add("_app");
  mkdirSync(join(apps, "_empty"));
  for (const name of ["_notes", "_types.d.ts", "_page.ts"]) writeFileSync(join(apps, name), "");
  const { lstat, readdir } = fs;
  t.mock.method(fs, "readdir", async (path: string) => {
    const entries = await readdir(path, { encoding: "buffer" });
    for (const entry of entries) entry[0] = 255;
    return entries;
  });
  t.mock.method(fs, "lstat", async (path: string | Buffer, options?: { bigint: true }) => {
    if (Buffer.isBuffer(path)) path = path.toString().replace("\ufffd", "_");
    return lstat(path, options);
  });
  const result = await list();
  assert.deepEqual(result.apps, []);
  assert.deepEqual(result.issues.map(i => i.id), ["", ""]);
});

test("a redirected or invalid apps root and a replaced project stop discovery", async t => {
  const { root, apps, external, list } = await fixture(t);
  symlinkSync(external, apps);
  await assert.rejects(list(), { message: "Cannot list the apps directory." });
  rmSync(apps);
  writeFileSync(apps, "");
  await assert.rejects(list(), { message: "Cannot list the apps directory." });
  rmSync(apps);
  mkdirSync(apps);
  const pending = list();
  renameSync(root, root + "-old");
  mkdirSync(root);
  await assert.rejects(pending, /Project directory changed/);
  await assert.rejects(list(), /Project directory changed/);
});

test("a file app gives its title without a run, and an unchanged file is not read again", async t => {
  const { base, apps, add, list } = await fixture(t);
  add("keep");
  const page = join(apps, "todo.ts");
  const marker = join(base, "ran");
  writeFileSync(page, `import { writeFileSync } from 'node:fs';
    import "./missing.ts";
    writeFileSync(${JSON.stringify(marker)}, 'ran'); throw Error('run');
    export const app = { title: "Todos", description: "Things to do" };`);
  const todo = { kind: "file", id: "todo.ts", name: "Todos", description: "Things to do" };
  const keep = { kind: "directory", id: "keep", name: "keep", description: "" };
  assert.deepEqual(await list(), { apps: [todo, keep], issues: [] });
  assert.equal(existsSync(marker), false);
  const opened = t.mock.method(fs, "open");
  assert.deepEqual(await list(), { apps: [todo, keep], issues: [] });
  assert.equal(opened.mock.callCount(), 0);

  writeFileSync(page, 'export const app = { title: "Half", ;');
  assert.deepEqual(await list(), { apps: [todo, keep], issues: [] });
  writeFileSync(page, 'export const app = { title: 1 };');
  const wrong = { apps: [todo, keep], issues: [{ id: "todo.ts", message: "todo.ts:1:29: `title` must be a literal string" }] };
  assert.deepEqual(await list(), wrong);
  assert.deepEqual(await list(), wrong);
  writeFileSync(page, 'export const app = { title: "Done" };');
  assert.deepEqual(await list(), { apps: [{ ...todo, name: "Done", description: "" }, keep], issues: [] });
  writeFileSync(page, "");
  assert.deepEqual((await list()).apps.map(app => app.name), ["keep", "todo"]);
});

test("a new title of a file app reaches its record, and a wrong one shows on it", async t => {
  const { apps, add, list } = await fixture(t);
  add("keep");
  const page = join(apps, "todo.ts");
  writeFileSync(page, 'export const app = { title: "Todos" };');
  const written: any[] = [];
  const records = recordWriter("dashboard", async body => { written.push(body); });
  const { refresh } = dashboardCalls({} as never, { project: "/p", apps: [], issues: [], services: { kind: "connecting" } },
    { list } as never, { show: async () => "", stop: async () => {}, failed: () => undefined }, undefined, rows => records.set(rows));
  async function record() {
    written.length = 0;
    await refresh();
    await new Promise(setImmediate);
    return written.find(body => body.records)?.records.find((found: { id: string }) => found.id === appRecord("todo.ts"));
  }
  const base = { id: appRecord("todo.ts"), selectable: true };
  assert.deepEqual(await record(), { ...base, title: "Todos", state: "idle" });
  writeFileSync(page, 'export const app = { title: "Tasks" };');
  assert.deepEqual(await record(), { ...base, title: "Tasks", state: "idle" });
  writeFileSync(page, 'export const app = { titel: "x" };');
  assert.deepEqual(await record(), { ...base, title: "Tasks", state: "error", msg: "todo.ts:1:22: unknown key `titel`; use title or description" });
});

test("an app whose app.json goes wrong stays with its last good name and description", async t => {
  const { add, list } = await fixture(t);
  const dir = add("todo", '{"name":"Todos","description":"Things"}');
  await list();
  writeFileSync(join(dir, "app.json"), "{");
  const result = await list();
  assert.deepEqual(result.apps, [{ kind: "directory", id: "todo", name: "Todos", description: "Things" }]);
  assert.deepEqual(result.issues, [{ id: "todo", message: "Invalid app.json file." }]);
});

test("a file page.ts, a name of format characters and controls in a description", async t => {
  const { apps, add, list } = await fixture(t);
  add("blank", JSON.stringify({ name: "\u200b", description: "a\u0007b\ud800" }));
  add("ok", JSON.stringify({ name: "ok", description: "a\u0007b\ud800" }));
  writeFileSync(join(apps, "page.ts"), "export const app = { title: 'x' };");
  const result = await list();
  assert.deepEqual(result.apps.map(app => [app.id, app.name, app.description]),
    [["blank", "blank", ""], ["ok", "ok", "a b\ufffd"]]);
  assert.deepEqual(result.issues, [{ id: "blank", message: "Invalid app name." },
    { id: "page.ts", message: "Give this file another name, or move it into a directory." }]);
});

test("the view which the host starts with reads no title", async t => {
  const { project, apps, add } = await fixture(t);
  add("dir");
  writeFileSync(join(apps, "start.ts"), "export const app = { title: 'Title' };");
  const old = process.env.XDG_CACHE_HOME;
  t.after(() => { if (old === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = old; });
  // No compiler can start without a cache, and a failed one leaves an issue.
  process.env.XDG_CACHE_HOME = "/dev/null/none";
  const view = await appView(project as Approved, { session: "session_1", owner: "pane_1",
    postIfCurrent: async () => { throw new Error(); }, floatIfCurrent: async () => { throw new Error(); } });
  assert.deepEqual(view.apps.map(app => app.name), ["dir", "start"]);
  assert.deepEqual(view.issues, []);
});
