import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { parseApps } from "./metadata.ts";

const ok = (app: object) => ({ type: "ok", app });
const error = (line: number, column: number, message: string) => ({ type: "error", line, column, message });

test("the accepted and the refused forms of `export const app`", async () => {
  const literal = "`app` must be an object literal with `title` and `description`";
  const keys = "write each key as `title: \"…\"` or `description: \"…\"`";
  const cases: [string, object][] = [
    ["", ok({})],
    ['export const app = { title: "Todos", description: "Due" };', ok({ title: "Todos", description: "Due" })],
    ['export const app = { "title": `T` } as const;', ok({ title: "T" })],
    ['export const app = ({ description: "" }) satisfies { description: string };', ok({ description: "" })],
    ['export const x = 1, app = {};', ok({})],
    ['export/* the */const\n// app\n\\u0061pp = { title: "E" };', ok({ title: "E" })],
    ['// export const app = { titel: 1 };\nconst text = "export const app = 1";', ok({})],
    ['const app = 1;\nfunction f() { const app = { titel: "" }; }', ok({})],
    ['export let app = {};', error(1, 12, "write `export const app`")],
    ['export const app = make();', error(1, 20, literal)],
    ['export const app = {} as object;', error(1, 20, literal)],
    ['export const app = { titel: "T" };', error(1, 22, "unknown key `titel`; use title or description")],
    ['const a = {};\nexport const app = { ...a };', error(2, 22, keys)],
    ['const title = "";\nexport const app = { title };', error(2, 22, keys)],
    ['export const app = { ["title"]: "T" };', error(1, 22, keys)],
    ['export const app = { title: "a", title: "b" };', error(1, 34, "duplicate key `title`")],
    ['export const app = { title: "a" + "b" };', error(1, 29, "`title` must be a literal string")],
    ['export const app = { description: `${1}` };', error(1, 35, "`description` must be a literal string")],
    ['export const app = { title: " " };', error(1, 29, "`title` is empty")],
    ['export const app = { title: "a\\n" };', error(1, 29, "`title` must be at most 256 bytes with no control characters")],
    ['export const app = { title: "T" ;', { type: "syntax" }],
  ];
  const parsed = await parseApps(cases.map(([text], i) => ({ path: `/a/${i}.ts`, text })));
  assert.deepEqual(parsed, cases.map(([, expected]) => expected));
});

test("only a text which can have the export starts a compiler, and its read does not block", async t => {
  const exporting = { path: "/a/a.ts", text: "export const app = {};" };
  await parseApps([exporting]);
  let turned = false;
  setImmediate(() => { turned = true; });
  await parseApps([exporting]);
  assert.ok(turned, "the read held the event loop");
  // No compiler can start without a cache.
  const old = process.env.XDG_CACHE_HOME;
  t.after(() => { if (old === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = old; });
  process.env.XDG_CACHE_HOME = "/dev/null/none";
  assert.deepEqual(await parseApps([{ path: "/a/b.ts", text: "export const application = 1;" }]), [ok({})]);
  await assert.rejects(parseApps([exporting]));
});

async function project(t: TestContext, files: Record<string, string>) {
  const root = await realpath(await mkdtemp("/tmp/koapp-meta-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(root, name, ".."), { recursive: true });
    await writeFile(join(root, name), text);
  }
  return (page: string) => promisify(execFile)(join(import.meta.dirname, "bin/koapp"), ["check", join(root, page)],
    { env: { ...process.env, XDG_CACHE_HOME: join(root, "cache") } });
}

test("check reports the metadata of a file app and of a directory app", { timeout: 60_000 }, async t => {
  const check = await project(t, {
    "package.json": "{}",
    "todo.ts": 'export const app = { titel: "T" };\n',
    "good.tsx": 'export const app = { title: "Good" };\n',
    "dir/page.ts": 'document.title = "x";\n',
    "dir/app.json": '{"name":" "}',
  });
  await assert.rejects(check("todo.ts"), { code: 1, stderr: "koapp: todo.ts(1,22): error: unknown key `titel`; use title or description\n" });
  await assert.rejects(check("dir/page.ts"), { code: 1, stderr: "koapp: dir/app.json: error: Invalid app name.\n" });
  await check("good.tsx");
});
