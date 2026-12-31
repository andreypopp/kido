import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { listApps } from "./dashboard-apps.ts";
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
    stateHome: join(base, "state"), interactive: true, async ask() { return "y"; }, notify() {}, async handoff() {},
  });
  assert.equal(project.type, "approved");
  function add(id: string, manifest?: string | Buffer) {
    const dir = join(apps, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "page.ts"), "not valid TypeScript !!!");
    if (manifest !== undefined) writeFileSync(join(dir, "app.json"), manifest);
    return dir;
  }
  return { base, root, apps, external, add, list: () => listApps(project) };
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
  const opened = t.mock.method(fs, "open");
  const read = t.mock.method(fs, "readFile");
  const result = await list();
  assert.deepEqual(result.apps, [
    { kind: "file", id: "broken.ts", name: "broken", description: "" },
    { kind: "directory", id: "foo.ts", name: "foo.ts", description: "" },
    { kind: "directory", id: "todo", name: "todo", description: "" },
    { kind: "file", id: "todo.ts", name: "todo", description: "" },
  ]);
  assert.deepEqual(result.issues.map(i => i.id), ["bad\nid.ts", "link.ts"]);
  assert.equal(opened.mock.callCount(), 0);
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
  assert.deepEqual(result.apps, [{ kind: "directory", id: "ok", name, description: "text" }]);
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
