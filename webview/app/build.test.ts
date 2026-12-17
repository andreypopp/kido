import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { browserChild, buildId } from "./app-fixture.ts";
import { assemble, buildApp, installApp, type AppOptions } from "./build.ts";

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
  const build = buildId(document);
  const manifestPath = join(share, "build.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifest.build, build);
  assert.match(server, new RegExp(`^const __APP_SERVER__ = "${manifest.server}";`));
  assert.match(document, /<style>[\s\S]*#root/);
  await t.test("the install contains a server source map without source content", async () => {
    const sourceMap = JSON.parse(await readFile(join(share, "server.js.map"), "utf8"));
    assert.ok(sourceMap.sources.includes("testdata/app/main.ts"));
    assert.equal(sourceMap.sources.some((path: string) => path.startsWith("/")), false);
    assert.equal(sourceMap.sourcesContent, undefined);
  });
  await t.test("the launcher maps server stack frames to source", async () => {
    await assert.rejects(promisify(execFile)(join(out, "bin/fixture"), ["--fail"], { timeout: 5000 }), {
      code: 1, stderr: /at .*testdata\/app\/main\.ts:4:\d+/,
    });
  });
  const launcher = join(out, "bin/fixture");
  async function start(context: TestContext) {
    const child = spawn(launcher, [], { stdio: ["pipe", "pipe", "inherit"] });
    const closed = once(child, "close");
    const deadline = setTimeout(() => child.kill(), 5000);
    context.after(async () => { child.stdin.end(); await closed; clearTimeout(deadline); });
    const lines = createInterface({ input: child.stdout });
    const [line] = await Promise.race([once(lines, "line"), closed.then(() => { throw new Error("fixture exited before serving"); })]);
    const { url, note } = JSON.parse(line);
    return { child, closed, lines, url, note };
  }
  const { child, closed, lines, url, note } = await start(t);
  assert.deepEqual(note, { text: "ready: main" });
  const request = (path: string, init?: RequestInit, origin = url) => fetch(new URL(path, origin), { ...init, signal: AbortSignal.timeout(2000) });
  assert.equal(await (await request("/")).text(), document);
  assert.equal(await (await request("/?x=1")).text(), document);
  assert.equal((await request("/nope")).status, 404);
  assert.equal((await request(`/@rpc/@dev?b=${build}`)).status, 404);
  const call = (id: string, origin = url) => request("/@rpc/testdata/app/notes/read", { method: "POST",
    headers: { "Content-Type": "application/json", "X-App-Build": id }, body: '[{"text":"RPC"}]' }, origin);
  assert.deepEqual(await (await call(build)).json(), { text: "ready: RPC" });
  assert.equal((await call("stale")).status, 409);

  const refresh = async () => {
    const reply = Promise.race([once(lines, "line"), closed.then(() => { throw new Error("fixture exited during refresh"); })]);
    child.stdin.write("refresh\n");
    const [result] = await reply;
    return JSON.parse(result);
  };
  const html = join(out, "page.html");
  await writeFile(html, '<!doctype html><title>Page update</title><!-- style --><div id="root"></div><!-- script -->');
  const options = { root, entry: "testdata/app/page.ts", main: "testdata/app/main.ts", html, out, name: "fixture",
    external: [], runtime: "bundled" } satisfies AppOptions & { out: string; name: string };
  await t.test("an unchanged build stays current", async () => {
    assert.equal(await refresh(), "current");
  });
  await t.test("a page rebuild serves the new page and rejects RPCs from the old build", async sub => {
    await installApp(options, await assemble(options, await buildApp(options)));
    assert.equal(await (await request("/")).text(), document);
    assert.equal(await refresh(), "page");
    const updated = await (await request("/")).text();
    assert.equal(updated, await readFile(join(share, "index.html"), "utf8"));
    assert.match(updated, /<title>Page update<\/title>/);
    const oldCall = await call(build);
    assert.equal(oldCall.status, 409);
    assert.deepEqual(await oldCall.json(), { reload: true });
    assert.equal(await (await request(`/@rpc/testdata/app/notes/events?a=[]&b=${build}`)).text(), "event: reload\ndata:\n\n");
    assert.deepEqual(await (await call(buildId(updated))).json(), { text: "ready: RPC" });
    assert.equal(await refresh(), "current");
    assert.equal(await readFile(join(share, "server.js"), "utf8"), server);
    const fresh = await start(sub);
    assert.equal(await (await request("/", undefined, fresh.url)).text(), updated);
    assert.deepEqual(await (await call(buildId(updated), fresh.url)).json(), { text: "ready: RPC" });
  });
  const served = await (await request("/")).text();
  await t.test("a staging failure preserves the installed publication", async sub => {
    const previous = await readFile(manifestPath, "utf8");
    await rename(launcher, `${launcher}.saved`);
    await mkdir(launcher);
    sub.after(async () => { await rm(launcher, { recursive: true }); await rename(`${launcher}.saved`, launcher); });
    const changed = { ...options, main: undefined };
    await assert.rejects(installApp(changed, await assemble(changed, await buildApp(changed))), /Cannot publish app file over directory/);
    assert.equal(await readFile(manifestPath, "utf8"), previous);
    assert.equal(await readFile(join(share, "index.html"), "utf8"), served);
    assert.equal(await readFile(join(share, "server.js"), "utf8"), server);
  });
  await t.test("a server rebuild leaves the served page unchanged", async () => {
    const changed = { ...options, main: undefined };
    await installApp(changed, await assemble(changed, await buildApp(changed)));
    assert.notEqual(await readFile(join(share, "index.html"), "utf8"), served);
    assert.equal(await refresh(), "server");
    assert.equal(await (await request("/")).text(), served);
    assert.deepEqual(await (await call(buildId(served))).json(), { text: "ready: RPC" });
    await writeFile(join(share, "server.js"), server);
    await assert.rejects(promisify(execFile)(join(out, "bin/fixture"), [], { timeout: 5000 }), {
      code: 1, stderr: /Installed app server changed before startup/,
    });
  });
  await t.test("an unpublished build leaves the served page unchanged", async () => {
    await rm(join(share, "build.json"));
    assert.match(await refresh(), /ENOENT.+build\.json/);
    assert.equal(await (await request("/")).text(), served);
  });
});

test("koapp build --watch keeps the last good install and republishes a corrected page", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts"), notes = join(dir, "notes.ts"), types = join(dir, "types.ts");
  const out = join(dir, "out");
  const share = join(out, "share/page");
  const document = () => readFile(join(share, "index.html"), "utf8");
  const manifest = () => readFile(join(share, "build.json"), "utf8");
  const map = () => readFile(join(share, "server.js.map"), "utf8");
  const notesSource = '"use server";\nexport async function read() { return "notes"; }\n';
  const pageSource = (title: string) => `import { read } from "./notes.ts"; void read(); document.title = ${JSON.stringify(title)};`;
  async function edit(path: string, source: string) {
    await writeFile(`${path}.tmp`, source);
    await rename(`${path}.tmp`, path);
  }
  await Promise.all([
    writeFile(page, pageSource("watch first")), writeFile(notes, notesSource), writeFile(types, "type WatchTitle = string;"),
    writeFile(join(dir, "tsconfig.json"), JSON.stringify({ files: ["page.ts", "types.ts"] })),
  ]);
  const child = browserChild(t, process.execPath,
    [join(root, "cli.ts"), "build", "page.ts", "--out", out, "--tsconfig", "tsconfig.json", "--watch"], { cwd: dir });
  const built = /^koapp: built page ([a-f0-9]{12}) in \d+ ms$/;
  const initialLine = await child.stderr(built);
  const first = await document();
  const firstManifest = await manifest();
  assert.equal(built.exec(initialLine)?.[1], buildId(first).slice(0, 12));
  assert.match(first, /watch first/);
  const missingType = /^koapp: .*types\.ts.*Cannot find name 'MissingWatchType'/;
  const failed = child.stderr(missingType);
  await edit(types, "type WatchTitle = MissingWatchType;");
  await edit(page, pageSource("watch corrected"));
  await failed;
  assert.equal(await document(), first);
  assert.equal(await manifest(), firstManifest);
  const firstId = buildId(first).slice(0, 12);
  const rebuilt = child.stderr(new RegExp(`^koapp: built page (?!${firstId})[a-f0-9]{12} in \\d+ ms$`));
  await edit(types, "type WatchTitle = string;");
  const rebuiltLine = await rebuilt;
  const corrected = await document();
  assert.match(corrected, /watch corrected/);
  const nextManifest = await manifest();
  const next = JSON.parse(nextManifest);
  assert.equal(next.build, buildId(corrected));
  assert.equal(built.exec(rebuiltLine)?.[1], next.build.slice(0, 12));
  assert.notEqual(next.build, buildId(first));
  assert.equal(next.server, JSON.parse(firstManifest).server);
  const oldMap = await map();
  const mapped = child.stderr(built);
  await edit(notes, `\n${notesSource}`);
  assert.equal(built.exec(await mapped)?.[1], next.build.slice(0, 12));
  assert.equal(await manifest(), nextManifest);
  assert.notEqual(await map(), oldMap);
  const expectedBuilds = new Set([firstId, next.build.slice(0, 12)]);
  const unexpected = child.errors.filter(line => !missingType.test(line) && !expectedBuilds.has(built.exec(line)?.[1] ?? ""));
  assert.deepEqual(unexpected, []);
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

test("koapp leaves the custom main and its private imports to the app's type checker", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts"), main = join(dir, "main.ts");
  await Promise.all([
    writeFile(page, 'export { read } from "./rpc.ts";\n'),
    writeFile(join(dir, "rpc.ts"), '"use server"; export async function read() { return "ready"; }\n'),
    writeFile(main, 'import "./private.ts";\n'),
    writeFile(join(dir, "private.ts"), 'export const value: number = "wrong";\n'),
  ]);
  for (const command of ["check", "build"]) {
    await t.test(command, async () => {
      await cli([command, page, "--main", main, ...(command === "build" ? ["--out", join(dir, "out")] : [])]);
    });
  }
});

test("koapp checks server modules and their private imports with a custom main", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts"), main = join(dir, "main.ts"), rpc = join(dir, "rpc.ts");
  const helper = join(dir, "helper.ts");
  const rpcSource = '"use server";\nimport { value } from "./helper.ts";\nexport async function read() { return value; }\n';
  await Promise.all([
    writeFile(page, 'export { read } from "./rpc.ts";\n'),
    writeFile(main, 'export {};\n'),
    writeFile(rpc, rpcSource + 'const count: number = "wrong";\n'),
    writeFile(helper, 'export const value = 3;\n'),
  ]);
  const args = ["check", page, "--main", main];
  await assert.rejects(cli(args), { code: 1, stderr: /rpc\.ts.*Type 'string' is not assignable to type 'number'/ });
  await writeFile(rpc, rpcSource);
  await writeFile(helper, 'export const value: number = "wrong";\n');
  const helperError = { code: 1, stderr: /helper\.ts.*Type 'string' is not assignable to type 'number'/ };
  await assert.rejects(cli(args), helperError);
  await writeFile(rpc, '"use server";\nimport type { value } from "./helper.ts";\nexport async function read() { return 3 as typeof value; }\n');
  await assert.rejects(cli(args), helperError);
});

test("koapp checks glob imports in the generated server bundle without a custom main", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts");
  await Promise.all([
    writeFile(page, 'export { read } from "./rpc.ts";\n'),
    writeFile(join(dir, "rpc.ts"), '"use server";\nexport async function read(name: string) { const module = await import(`./parts/${name}.ts`); return String(module.value); }\n'),
    mkdir(join(dir, "parts")),
  ]);
  await writeFile(join(dir, "parts", "item.ts"), 'export const value: number = "wrong";\n');
  await assert.rejects(cli(["check", page]), { code: 1, stderr: /parts\/item\.ts.*Type 'string' is not assignable to type 'number'/ });
});

test("koapp checks sources shared by the page and only the main as browser sources", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts"), main = join(dir, "main.ts"), shared = join(dir, "shared.ts");
  const entry = 'export { value } from "./shared.ts";\n';
  await Promise.all([writeFile(page, entry), writeFile(main, entry), writeFile(shared, 'export const value = document.title;\n')]);
  const args = ["check", page, "--main", main];
  await cli(args);
  await writeFile(shared, 'export const value = process.version;\n');
  await assert.rejects(cli(args), { code: 1, stderr: /shared\.ts.*Cannot find name 'process'/ });
});

test("koapp checks shared sources with both environments", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts"), main = join(dir, "main.ts"), shared = join(dir, "shared.ts");
  const rpc = join(dir, "rpc.ts");
  await writeFile(page, 'export { value } from "./shared.ts"; export { read } from "./rpc.ts";\n');
  await writeFile(main, 'export {};\n');
  await writeFile(rpc, '"use server"; import { value } from "./shared.ts"; export async function read() { return String(value); }\n');
  const args = ["check", page, "--main", main];
  await writeFile(shared, 'export const value = process.version;\n');
  const nodeError = { code: 1, message: /shared\.ts\(1,22\): error TS2591: Cannot find name 'process'/ };
  await assert.rejects(cli(args), nodeError);
  await writeFile(rpc, '"use server"; import type { value } from "./shared.ts"; export type Value = typeof value; export async function read() { return "ready"; }\n');
  await assert.rejects(cli(args), nodeError);
  await writeFile(shared, 'export const value = document.title;\n');
  await assert.rejects(cli(args), { code: 1, message: /shared\.ts.*Cannot find name 'document'/ });
  await writeFile(join(dir, "notes.ts"), 'import type { Stats } from "node:fs";\nexport type Item = { size: Stats["size"] };\n');
  await writeFile(shared, 'import type { Item } from "./notes.ts";\nexport const value: Item = { size: 3 };\n');
  await cli(args);
});
