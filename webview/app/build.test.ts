import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";

const root = import.meta.dirname;
const cli = (args: string[]) => promisify(execFile)(process.execPath, [join(root, "cli.ts"), ...args], { cwd: root, timeout: 8000 });

async function scratch(t: TestContext) {
  const build = join(root, "build");
  await mkdir(build, { recursive: true });
  const dir = await mkdtemp(join(build, "test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("koapp installs one build and serves its document and RPCs", async t => {
  const out = await scratch(t);
  await cli(["build", "testdata/app/page.ts", "--main", "testdata/app/main.ts", "--name", "fixture", "--out", out]);
  const share = join(out, "share/fixture");
  const [server, document] = await Promise.all([readFile(join(share, "server.js"), "utf8"), readFile(join(share, "index.html"), "utf8")]);
  const build = /^const __APP_BUILD__ = "([a-f0-9]{64})";/.exec(server)?.[1];
  assert.ok(build);
  assert.ok(document.includes(`const __APP_BUILD__ = "${build}";`));
  assert.match(document, /<style>[\s\S]*#root/);
  const child = spawn(join(out, "bin/fixture"), [], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(child, "close");
  const deadline = setTimeout(() => child.kill(), 5000);
  t.after(async () => { child.stdin.end(); await closed; clearTimeout(deadline); });
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([once(lines, "line"), closed.then(() => { throw new Error("fixture exited before serving"); })]);
  const { url, note } = JSON.parse(line);
  assert.deepEqual(note, { text: "ready: main" });
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, url), { ...init, signal: AbortSignal.timeout(2000) });
  assert.equal(await (await request("/")).text(), document);
  assert.equal(await (await request("/?x=1")).text(), document);
  assert.equal((await request("/nope")).status, 404);
  assert.equal((await request(`/@rpc/@dev?b=${build}`)).status, 404);
  const call = (id: string) => request("/@rpc/testdata/app/notes/read", { method: "POST",
    headers: { "Content-Type": "application/json", "X-App-Build": id }, body: '[{"text":"RPC"}]' });
  assert.deepEqual(await (await call(build)).json(), { text: "ready: RPC" });
  assert.equal((await call("stale")).status, 409);
});

test("koapp refuses invalid wire types without installing the app", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts");
  await writeFile(page, 'export * from "./notes.ts";\n');
  await writeFile(join(dir, "notes.ts"), `"use server";
import type { Upload } from "@kido/app";
import type { Stats } from "node:fs";
export async function buffer(value: Buffer) { return value.length; }
export async function stats(): Promise<Stats> { throw new Error("fixture"); }
export async function array(): Promise<(string | undefined)[]> { return [undefined]; }
export async function tuple(value: [undefined]) { return value.length; }
export async function missing(value: string | undefined) { return value ?? ""; }
export async function date(value: Date) { return value.getTime(); }
export async function map() { return new Map<string, string>(); }
export async function optional(value?: string) { return value ?? ""; }
export async function rest(...values: string[]) { return values.length; }
export async function nested(value: { upload: Upload }) { return value.upload.size; }
interface UploadLike {
  readonly name?: string;
  readonly type: string;
  readonly size: number;
  stream(): ReadableStream<Uint8Array>;
}
export async function imitation(value: UploadLike) { return value.size; }
`);
  const out = join(dir, "out");
  await assert.rejects(cli(["build", page, "--out", out]), (error: unknown) => {
    assert(error instanceof Error && "code" in error);
    assert.equal(error.code, 1);
    for (const name of ["buffer parameter", "stats result", "array result", "tuple parameter", "missing parameter",
      "date parameter", "map result", "optional parameter", "rest rest parameter", "nested parameter", "imitation parameter"]) {
      assert.ok(error.message.includes(name), error.message);
    }
    return true;
  });
  await assert.rejects(readFile(join(out, "share/page/server.js")), { code: "ENOENT" });
  await assert.rejects(cli(["check", page, "--out", out]), { code: 1, message: /Usage: koapp/ });
});

test("koapp refuses an upload parameter on a byte call", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts");
  await writeFile(page, 'export { byteUpload } from "./notes.ts";\n');
  await writeFile(join(dir, "notes.ts"), `"use server";
import type { Upload } from "@kido/app";
export async function byteUpload(value: Upload): Promise<Blob> { return new Blob([value.type]); }
`);
  await assert.rejects(cli(["build", page, "--out", join(dir, "out")]), { code: 1, message: /byteUpload/ });
});

test("koapp isolates Node from the browser graph", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts");
  const bridge = join(dir, "bridge.ts");
  await writeFile(page, 'import "./bridge.ts";\n');
  await writeFile(bridge, 'import "node:fs";\n');
  await assert.rejects(cli(["check", page]), { code: 1, message: /page\.ts -> .*bridge\.ts -> node:fs/ });
  await writeFile(bridge, 'document.title = process.version;\n');
  await assert.rejects(cli(["check", page]), { code: 1, message: /Cannot find name 'process'/ });
  await writeFile(bridge, 'import type { serve } from "@kido/app"; export type Server = typeof serve;\n');
  await assert.rejects(cli(["check", page]), { code: 1, message: /bridge\.ts.*has no exported member 'serve'/ });
  await writeFile(bridge, 'import { save } from "./notes.ts"; void save(3);\n');
  await writeFile(join(dir, "notes.ts"), `"use server";
import type { Upload } from "@kido/app";
export async function save(source: Upload): Promise<number> { return source.size; }
`);
  await assert.rejects(cli(["check", page]), { code: 1, message: /bridge\.ts.*number.*not assignable.*Upload/ });
  const main = join(dir, "main.ts");
  await writeFile(main, 'import "./page.ts";\n');
  await assert.rejects(cli(["check", page, "--main", main]), { code: 1, message: /Server graph imports the browser entry/ });
});

test("koapp checks the browser base project's roots and paths", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts"), config = join(dir, "tsconfig.json");
  await writeFile(page, 'document.title = "page";\n');
  await writeFile(config, JSON.stringify({ compilerOptions: { noUnusedLocals: true, paths: { shape: ["./shape.ts"] } }, include: ["*.ts"] }));
  await writeFile(join(dir, "shape.ts"), 'export type Shape = { text: string };\n');
  const extra = join(dir, "extra.ts");
  await writeFile(extra, 'import type { Shape } from "shape"; const extra: Shape = { text: "ready" };\n');
  const args = ["check", page, "--tsconfig", config];
  await assert.rejects(cli(args), { code: 1, message: /extra\.ts.*'extra' is declared but its value is never read/ });
  await writeFile(extra, 'import type { Shape } from "shape"; export const extra: Shape = { text: "ready" };\n');
  await cli(args);
});

test("koapp checks shared sources with both environments", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts"), main = join(dir, "main.ts"), shared = join(dir, "shared.ts");
  await writeFile(page, 'export { value } from "./shared.ts";\n');
  await writeFile(main, 'export { value } from "./shared.ts";\n');
  const args = ["check", page, "--main", main];
  await writeFile(shared, 'export const value = process.version;\n');
  const nodeError = { code: 1, message: /shared\.ts\(1,22\): error TS2591: Cannot find name 'process'/ };
  await assert.rejects(cli(args), nodeError);
  await writeFile(main, 'import type { value } from "./shared.ts"; export type Value = typeof value;\n');
  await assert.rejects(cli(args), nodeError);
  await writeFile(shared, 'export const value = document.title;\n');
  await assert.rejects(cli(args), { code: 1, message: /shared\.ts.*Cannot find name 'document'/ });
  await writeFile(join(dir, "notes.ts"), 'import type { Stats } from "node:fs";\nexport type Item = { size: Stats["size"] };\n');
  await writeFile(shared, 'import type { Item } from "./notes.ts";\nexport const value: Item = { size: 3 };\n');
  await cli(args);
});
