import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { buildId, fakeBrowserPath, scratch } from "./app-fixture.ts";
import { assemble, buildApp, checkApp, installApp, type AppOptions } from "./build.ts";
import { checkDir } from "./slot.ts";

const root = import.meta.dirname;
const cli = (args: string[]) => promisify(execFile)(process.execPath, [join(root, "cli.ts"), ...args], { cwd: root, timeout: 8000 });

test("koapp distinguishes usage errors, help and build errors", async () => {
  for (const args of [[], ["run"], ["build", "page.ts"], ["build", "page.ts", "--ko-unknown"]]) {
    await assert.rejects(cli(args), { code: 124, stderr: /Usage: koapp/, stdout: "" });
  }
  for (const args of [["run", "page.ts", "--ko-plugin"], ["check", "page.ts", "--ko-plugin="]]) {
    await assert.rejects(cli(args), { code: 124, stderr: /Usage: koapp/, stdout: "" });
  }
  for (const flag of ["--help", "-h"]) {
    const { stdout, stderr } = await cli([flag]);
    assert.match(stdout, /^Usage: koapp/);
    assert.ok(stdout.endsWith(`\nGuide: ${join(root, "README.md")}\n`));
    assert.equal(stderr, "");
  }
  await assert.rejects(cli(["build", "missing-page.ts", "--out", "unused"]), { code: 1 });
  assert.match((await cli(["--version"])).stdout, /^koapp \d+\.\d+\.\d+\n$/);
});

test("page tools builds only the consumer API and checks types from real service sources", { timeout: 15_000 }, async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts");
  const serviceFixtures = fileURLToPath(new URL("../../ko_e2e/tests/e2e/dashboard_fixtures/", import.meta.url));
  await Promise.all(["todo.ts", "calendar.ts"].map(file => cp(join(serviceFixtures, file), join(dir, file))));
  const input = { root: dir, entry: page, runtime: "source", dir: join(dir, "slot"), pageOnly: true, inputs: new Set<string>() } as const;
  const source = `import { client, execute } from 'ko:app/data';
import type service from './todo.ts';
const todo = client<typeof service>('todo');
document.onclick = () => { void todo.add({ title: 'test' }); void execute('SELECT 1'); };
`;
  await writeFile(page, source);
  const graph = await buildApp(input);
  assert.equal(graph.pageTools, true);
  assert.deepEqual(graph.modules, []);
  const identity = (code: string) => /page:[a-f0-9]{64}/.exec(code)?.[0];
  const name = identity(graph.code);
  assert.ok(name);
  assert.doesNotMatch(graph.script, /KO_PANE_TOKEN|todo\.Todo|Add a todo item/);
  assert.deepEqual(await checkApp(input, graph), []);
  await writeFile(page, source.replace("title: 'test'", "title: 42"));
  const rebuilt = await buildApp(input);
  assert.equal(identity(rebuilt.code), name);
  const wrong = await checkApp(input, rebuilt);
  assert.ok(wrong.some(item => item.location.includes("page.ts") && item.message.includes("not assignable to type 'string'")), JSON.stringify(wrong));

  await writeFile(page, `import type service from './todo.ts'; import type { ClientOf, Options } from 'ko:app/data';
export type Inputs = [ClientOf<typeof service>, Options]; document.body.textContent = 'type only';`);
  const typesOnly = await buildApp(input);
  assert.equal(typesOnly.pageTools, false);
  assert.equal(identity(typesOnly.code), undefined);
  assert.ok(typesOnly.serverInputs.every(({ path }) => !path.includes("/tools/")));
  await writeFile(page, `import type service from './todo.ts';
import type { CallContext, CheckedTools, Cleanup, ClientOf, ConnectedService, Contract, ErrorKind, IndexEntry, Json, JsonObject,
  JsonSchema, Operations, Options, RunningService, Schema, ServiceDefinition, ServiceError, ServiceIdentity, SqlResult, SqlRow,
  SqlScalar, SqlStatement, SqlValue, SqlWatch, Start, Static, Table, TableOptions, Tool, ToolName, ToolSummary, Tools, Transaction,
  TransactionContext, TransactOptions,
  Index, TableContract, TableOperations, TableSummary } from 'ko:app/data';
export type Named = [CallContext, CheckedTools<Tools>, Cleanup, ClientOf<typeof service>, ConnectedService, Contract, ErrorKind,
  IndexEntry, Json, JsonObject, JsonSchema, Operations, Options, RunningService, Schema<Json>, ServiceDefinition, ServiceError,
  ServiceIdentity, SqlResult, SqlRow, SqlScalar, SqlStatement, SqlValue, SqlWatch, Start, Static<Schema<Json>>, Table, TableOptions,
  Tool<Schema<JsonObject>, Schema<Json>>, ToolName, ToolSummary, Tools, Transaction, TransactionContext, TransactOptions,
  Index, TableContract, TableOperations, TableSummary];
export const kinds: ErrorKind[] = ['failed', 'invalid', 'expired'];
export function kindOf(error: ServiceError): ErrorKind { return error.kind; }`);
  assert.deepEqual(await checkApp(input, await buildApp(input)), []);
  const ordinary = join(dir, "ordinary.ts");
  await writeFile(ordinary, `${source}\nimport { read } from './rpc.ts';\nvoid read();`);
  await writeFile(join(dir, "rpc.ts"), `"use server"; export async function read() { return 1; }`);
  const ordinaryOptions: AppOptions = { ...input, entry: ordinary, pageOnly: false, plugins: [], external: [] };
  const both = await buildApp(ordinaryOptions);
  assert.notEqual(identity(both.code), name);
  assert.ok(identity(both.code));
  assert.deepEqual(both.modules.map(module => module.id), ["rpc"]);
  assert.deepEqual(await checkApp(ordinaryOptions, both), []);
  for (const text of [
    `import { tool } from 'ko:app/data'; document.title = String(tool);`,
    `import * as tools from 'ko:app/data'; document.title = String(tools.tool);`,
  ]) {
    await writeFile(page, text);
    await assert.rejects(buildApp(input), /tool.*(export|undefined)|(?:export|undefined).*tool/i);
  }
  const renamed = /page\.ts:2:\d+:[^]*"ko:app\/tools" is now "ko:app\/data"\./;
  await writeFile(page, `\nimport { client } from 'ko:app/tools'; document.title = String(client);`);
  await assert.rejects(buildApp(input), renamed);
  await writeFile(page, `import { read } from './old.ts'; void read();`);
  await writeFile(join(dir, "old.ts"), `"use server";\nimport { tool } from 'ko:app/tools'; export async function read() { return String(tool); }`);
  await assert.rejects(buildApp({ ...ordinaryOptions, entry: page }), /old\.ts:2:\d+:[^]*"ko:app\/tools" is now "ko:app\/data"\./);
  await writeFile(page, `\nimport type { Options } from 'ko:app/tools'; document.title = String(1 as unknown as Options);`);
  const typed = await checkApp(input, await buildApp(input));
  assert.deepEqual(typed.map(({ message }) => message), ['"ko:app/tools" is now "ko:app/data".']);
  assert.match(typed[0]!.location, /page\.ts\(2,/);
});

test("check and build accept an app behind a symlinked directory", async t => {
  const dir = await scratch(t), app = join(dir, "app"), link = join(dir, "link");
  await mkdir(app);
  await symlink(app, link);
  await Promise.all([
    writeFile(join(app, "package.json"), '{"type":"module"}'),
    writeFile(join(app, "page.ts"), 'import { read } from "./clock.ts"; document.onclick = () => void read();'),
    writeFile(join(app, "clock.ts"), '"use server"; export async function read() { return process.env.FIXTURE; }'),
  ]);
  const flags = [join(link, "page.ts"), "--ko-shared", `--ko-host-file=${join(link, "clock.ts")}`];
  await cli(["check", ...flags]);
  await cli(["build", ...flags, "--out", dir]);
  await stat(join(dir, "bin/page"));
});

test("koapp applies ordered plugins and minification only to the browser bundle", async t => {
  const dir = await scratch(t);
  const pkg = join(dir, "node_modules/label"), page = join(dir, "page.ts");
  const replace = join(dir, "replace.ts"), minify = join(dir, "minify.mjs");
  await mkdir(pkg, { recursive: true });
  await Promise.all([
    writeFile(join(dir, "package.json"), '{"type":"module"}'),
    writeFile(join(pkg, "package.json"), '{"exports":"./index.ts"}'),
    writeFile(join(pkg, "index.ts"), 'export { label } from "./value.ts";'),
    writeFile(join(pkg, "value.ts"), 'export const label = "original package label";'),
    writeFile(join(dir, "replacement.ts"), 'export const label = "replacement package label";'),
    writeFile(page, 'import { label } from "label"; import { read } from "./rpc.ts"; document.title = label; document.onclick = () => void read();'),
    writeFile(join(dir, "rpc.ts"), '"use server"; import { label } from "label"; export async function read() { return label; }'),
    writeFile(replace, `import { fileURLToPath } from "node:url";
export default { name: "replace", setup(build) {
  build.onResolve({ filter: /^\\.\\/value\\.ts$/ }, () => ({ path: fileURLToPath(new URL("./replacement.ts", import.meta.url)) }));
} };`),
    writeFile(minify, `export default { name: "minify", setup(build) {
  build.initialOptions.minify = true;
  build.onResolve({ filter: /^\\.\\/value\\.ts$/ }, () => { throw new Error("replacement plugin did not run first"); });
} };`),
  ]);
  const args = ["build", page, "--out", dir];
  const html = join(dir, "share/page/index.html"), server = join(dir, "share/page/server.js");
  await cli(args);
  assert.match(await readFile(html, "utf8"), /document\.title = label;/);
  const originalServer = await readFile(server, "utf8");
  assert.match(originalServer, /original package label/);
  await cli([...args, `--ko-plugin=${relative(root, replace)}`, `--ko-plugin=${minify}`]);
  const document = await readFile(html, "utf8");
  assert.match(document, /document\.title=\S/);
  assert.match(document, /replacement package label/);
  assert.doesNotMatch(document, /original package label/);
  assert.equal(await readFile(server, "utf8"), originalServer);
});

test("a command runs in the terminal without a page, and the launcher does not ask ko for it", { timeout: 30000 }, async t => {
  const dir = await scratch(t), page = join(dir, "page.ts"), run = promisify(execFile);
  await writeFile(join(dir, "package.json"), '{"type":"module"}');
  await writeFile(page, 'export * from "./main.ts";\n');
  await writeFile(join(dir, "main.ts"), `"use server";
import { onInit, UsageError } from "ko:app";
onInit({ take: ["SECRET"], options: { solo: { type: "flag", help: "Run alone" } }, positionals: [{ type: "optional", name: "file", help: "A file" }], commands: { add: { usage: "add WORD", help: "Add a word", async run(args, { env, cwd, write }) {
  if (!args.length) throw new UsageError("Usage: add WORD");
  if (args[0] === "bad") throw new Error("no such word");
  write(JSON.stringify({ args, cwd, secret: env.SECRET, own: env.OWN }) + "\\n");
  return args.length;
} } } }, async () => { throw new Error("the app started"); });
export async function read() { return 1; }
`);
  for (const value of ["", "Add", "--add", "add,"]) await assert.rejects(cli(["build", page, "--out", dir, `--ko-command=${value}`]), { code: 124 });
  await assert.rejects(cli(["check", page, "--ko-command=add"]), { code: 124 });
  const own = "--ko-own-flag=solo";
  for (const flags of [[own], ["--ko-shared", own, own], ...["", "Solo", "--solo", "one,two", "x|*", "help", "ko-browser", "ko-test"].map(name => ["--ko-shared", `--ko-own-flag=${name}`])]) {
    await assert.rejects(cli(["build", page, "--out", dir, ...flags]), { code: 124 });
  }
  for (const command of ["run", "check", "schema"]) await assert.rejects(cli([command, page, "--ko-shared", own]), { code: 124 });
  await cli(["build", page, "--name", "fixture", "--out", dir, "--ko-shared=HOME", "--ko-command=add,other", own]);
  const launcher = join(dir, "bin/fixture"), bin = join(dir, "fake");
  await mkdir(bin);
  await writeFile(join(bin, "ko"), '#!/bin/sh\necho "ko $*"\n', { mode: 0o755 });
  const env = { HOME: dir, PATH: `${bin}:${process.env.PATH}`, KO_PANE: "pane_1", SECRET: "x", OWN: "y" }, options = { env, cwd: dir, timeout: 5000 };
  assert.deepEqual(JSON.parse((await run(launcher, ["add", "--ko-browser"], options).catch(error => error)).stdout), { args: ["--ko-browser"], cwd: dir, own: "y" });
  for (const [args, code, stderr] of [[["add", "one", "two"], 2, ""], [["add"], 124, "Usage: add WORD\n"], [["add", "bad"], 1, "fixture: no such word\n"]] as const) await assert.rejects(run(launcher, [...args], options), { code, stderr });
  assert.equal((await run(launcher, ["add", "--help"], options)).stdout, "Usage: add WORD\nAdd a word\n");
  assert.match((await run(launcher, ["--solo", "--help"], options)).stdout, /--solo  Run alone/);
  assert.equal((await run(launcher, ["--ko-check", "--solo"], options)).stdout, "[]\n");
  assert.match((await run(launcher, ["--isolated"], options)).stdout, /^ko webview attach .* -- --isolated\n$/);
  assert.match((await run(launcher, ["file", "add"], options)).stdout, /^ko webview attach .* -- file add\n$/);
  assert.match((await run(launcher, ["--ko-browser", "--help"], options)).stdout, /\nCommands, as the first word:\n  add WORD  Add a word\n$/);
  await assert.rejects(run(process.execPath, [join(root, "cli.ts"), "run", page, "add", "one"], { ...options, env: { ...env, XDG_CACHE_HOME: join(dir, "cache") } }), { code: 1, stdout: `${JSON.stringify({ args: ["one"], cwd: dir, own: "y" })}\n`, stderr: "" });
});

test("shared builds check pane reads and key the launcher by the server", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts"), notes = join(dir, "notes.ts");
  await writeFile(join(dir, "package.json"), "{}");
  await writeFile(page, 'export * from "./notes.ts";\n');
  await writeFile(notes, '"use server";\nexport async function read() { return process.env.FIXTURE; }\n');
  for (const name of ["bad", "PATH", "KO_PANE", "KO_PANE_TOKEN", "KO_SOCKET"]) {
    await assert.rejects(cli(["check", page, `--ko-shared=${name}`]), { code: 124 });
  }
  await assert.rejects(cli(["check", page, "--ko-shared"]), {
    code: 1, stderr: /notes\.ts\(2\): error: process\.env reads the host, not the pane; use the init's context/,
  });
  await cli(["check", page]);
  await cli(["build", page, "--name", "fixture", "--out", dir, "--ko-shared=FIXTURE", `--ko-host-file=${notes}`]);
  const { server } = JSON.parse(await readFile(join(dir, "share/fixture/build.json"), "utf8"));
  assert.ok((await readFile(join(dir, "bin/fixture"), "utf8")).includes(`exec ko webview attach --key "${server}:FIXTURE=\${FIXTURE-}\${ko_generation:+:generation=$ko_generation}" --host-env FIXTURE --program fixture -- "$@"`));
});

test("koapp reports one line for each invalid RPC value", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts");
  await writeFile(join(dir, "package.json"), "{}");
  await writeFile(page, 'export * from "./notes.ts";\n');
  await writeFile(join(dir, "notes.ts"), `"use server";
export async function created() { return { created: new Date() }; }
export async function nested(value: { callbacks: (() => void)[] }) { return value.callbacks.length; }
export async function both(value: any, other?: string) { return ""; }
export async function call(value?: Date) {}
export async function* stream(signal: AbortSignal, value?: string) { yield 1; }
export async function bytes(value: string | undefined, signal?: AbortSignal): Promise<Blob> { return new Blob([]); }
export async function dictionary(): Promise<Record<string, bigint>> { return { value: 1n }; }
const wrong: string = 42;
`);
  const platformPackage = `@typescript/typescript-${process.platform}-${process.arch}/package.json`;
  const compiler = join(dirname(fileURLToPath(import.meta.resolve(platformPackage))), "lib/tsc");
  const hook = join(dir, "compiler.mjs");
  await mkdir(join(dir, "lib"));
  await writeFile(join(dir, "lib/tsc"), `#!/bin/sh
: > "$(dirname "$0")/ran"
printf '%s\\n' 'context canceled' >&2
exec '${compiler.replaceAll("'", "'\\''")}' "$@"
`, { mode: 0o700 });
  await writeFile(hook, `import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  return next(specifier === ${JSON.stringify(platformPackage)} ? new URL('./package.json', import.meta.url).href : specifier, context);
} });
`);
  await assert.rejects(promisify(execFile)(process.execPath, ["--import", hook, join(root, "cli.ts"), "check", page], { cwd: root, timeout: 8000 }), (error: unknown) => {
    assert(error instanceof Error && "stderr" in error && typeof error.stderr === "string");
    assert.deepEqual(error.stderr.trim().replace(/^koapp: /, "").split("\n").sort(), [
      "notes.ts(2): error: notes.created result.created: not JSON (an object with methods)",
      "notes.ts(3): error: notes.nested parameter 0.callbacks[]: not JSON (function)",
      "notes.ts(4): error: notes.both parameter 0: not JSON (any)",
      "notes.ts(5): error: notes.call parameter 0: not JSON (an object with methods)",
      "notes.ts(6): error: notes.stream parameter 0: not JSON (an object with methods)",
      "notes.ts(8): error: notes.dictionary result[*]: not JSON (bigint)",
      "notes.ts(9,7): error TS2322: Type 'number' is not assignable to type 'string'.",
    ]);
    return true;
  });
  assert.ok((await stat(join(dir, "lib/ran"))).isFile());
});

test("koapp installs one build and serves its document and RPCs", async t => {
  const out = await scratch(t);
  await cli(["build", "testdata/app/page.ts", "--name", "fixture", "--out", out]);
  const env = { ...process.env, PATH: fakeBrowserPath(out) };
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
    assert.ok(sourceMap.sources.includes("testdata/app/notes.ts"));
    assert.equal(sourceMap.sources.some((path: string) => path.startsWith("/")), false);
    assert.equal(sourceMap.sourcesContent, undefined);
  });
  await t.test("the launcher maps server stack frames to source", async () => {
    await assert.rejects(promisify(execFile)(join(out, "bin/fixture"), ["--ko-browser", "--fail"], { env, timeout: 5000 }), {
      code: 1, stderr: /at .*testdata\/app\/notes\.ts:\d+:\d+/,
    });
  });
  const launcher = join(out, "bin/fixture");
  async function start(context: TestContext) {
    const child = spawn(launcher, ["--ko-browser", "--refresh-test"], { env, stdio: ["pipe", "pipe", "inherit"] });
    const closed = once(child, "close");
    const deadline = setTimeout(() => child.kill(), 5000);
    context.after(async () => { child.stdin.end(); await closed; clearTimeout(deadline); });
    const lines = createInterface({ input: child.stdout });
    const [line] = await Promise.race([once(lines, "line"), closed.then(() => { throw new Error("fixture exited before serving"); })]);
    return { child, closed, lines, url: line };
  }
  const { child, closed, lines, url } = await start(t);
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
  const options = { root, entry: "testdata/app/page.ts", html, out, name: "fixture",
    external: [], plugins: [], runtime: "bundled" } satisfies AppOptions & { out: string; name: string };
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
    await assert.rejects(installApp(options, await assemble(options, await buildApp(options))), /Cannot publish app file over directory/);
    assert.equal(await readFile(manifestPath, "utf8"), previous);
    assert.equal(await readFile(join(share, "index.html"), "utf8"), served);
    assert.equal(await readFile(join(share, "server.js"), "utf8"), server);
  });
  await t.test("a server rebuild leaves the served page unchanged", async () => {
    const changed = await buildApp(options);
    changed.code += "\nvoid 0;\n";
    await installApp(options, await assemble(options, changed));
    assert.notEqual(await readFile(join(share, "index.html"), "utf8"), served);
    assert.equal(await refresh(), "server");
    assert.equal(await (await request("/")).text(), served);
    assert.deepEqual(await (await call(buildId(served))).json(), { text: "ready: RPC" });
    await writeFile(join(share, "server.js"), server);
    await assert.rejects(promisify(execFile)(join(out, "bin/fixture"), ["--ko-browser"], { env, timeout: 5000 }), {
      code: 1, stderr: /Installed app server changed before startup/,
    });
  });
  await t.test("an unpublished build leaves the served page unchanged", async () => {
    await rm(join(share, "build.json"));
    assert.match(await refresh(), /ENOENT.+build\.json/);
    assert.equal(await (await request("/")).text(), served);
  });
});

test("koapp refuses invalid wire types without installing the app", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts");
  await writeFile(page, 'export * from "./notes.ts";\n');
  await writeFile(join(dir, "notes.ts"), `"use server";
import type { Upload } from "ko:app";
import type { Stats } from "node:fs";
export async function buffer(value: Buffer) { return value.length; }
export async function stats(): Promise<Stats> { throw new Error("fixture"); }
export async function array(): Promise<(string | undefined)[]> { return [undefined]; }
export async function tuple(value: [undefined]) { return value.length; }
export async function missing(value: string | undefined) { return value ?? ""; }
export async function date(value: Date) { return value.getTime(); }
export async function map() { return new Map<string, string>(); }
export async function optional(value?: string) { return value ?? ""; }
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
    for (const name of ["buffer parameter", "stats result", "array result", "tuple parameter",
      "date parameter", "map result", "nested parameter", "imitation parameter"]) {
      assert.ok(error.message.includes(name), error.message);
    }
    return true;
  });
  await assert.rejects(readFile(join(out, "share/page/server.js")), { code: "ENOENT" });
  await assert.rejects(cli(["check", page, "--out", out]), { code: 124, message: /Usage: koapp/ });
});

test("koapp refuses a fixed tuple rest parameter", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts");
  await writeFile(page, 'export { read } from "./notes.ts";\n');
  await writeFile(join(dir, "notes.ts"), `"use server";
export async function read(...args: [string, AbortSignal, string?]) { return args[0]; }
`);
  await assert.rejects(cli(["check", page]), { code: 1, stderr: /read rest parameter: not supported/ });
});

test("koapp refuses an upload parameter on a byte call", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts");
  await writeFile(page, 'export { byteUpload } from "./notes.ts";\n');
  await writeFile(join(dir, "notes.ts"), `"use server";
import type { Upload } from "ko:app";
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
  await writeFile(bridge, 'import type { onInit } from "ko:app"; export type Server = typeof onInit;\n');
  await assert.rejects(cli(["check", page]), { code: 1, message: /bridge\.ts.*has no exported member 'onInit'/ });
  await writeFile(bridge, 'import { save } from "./notes.ts"; void save(3);\n');
  await writeFile(join(dir, "notes.ts"), `"use server";
import type { Upload } from "ko:app";
export async function save(source: Upload): Promise<number> { return source.size; }
`);
  await assert.rejects(cli(["check", page]), { code: 1, message: /bridge\.ts.*number.*not assignable.*Upload/ });
  await writeFile(join(dir, 'notes.ts'), '"use server";\nimport "./page.ts";\nexport async function save() {}\n');
  await assert.rejects(cli(["check", page]), { code: 1, message: /Server graph imports the browser entry/ });
});

test("koapp checks with the app's own Node types", async t => {
  const dir = await scratch(t);
  const packages = join(dir, "node_modules");
  await mkdir(join(packages, "@types"), { recursive: true });
  await Promise.all([
    cp(join(root, "node_modules/@types/node"), join(packages, "@types/node"), { recursive: true }),
    cp(join(root, "node_modules/undici-types"), join(packages, "undici-types"), { recursive: true }),
    writeFile(join(dir, "page.ts"), 'import { read } from "./rpc.ts"; void read(new AbortController().signal);\n'),
    writeFile(join(dir, "rpc.ts"), '"use server";\nimport "./private.ts";\nexport async function read(signal: AbortSignal): Promise<string> { return String(signal.aborted); }\n'),
    writeFile(join(dir, "private.ts"), 'export function session(): { signal: AbortSignal } { return { signal: new AbortController().signal }; }\n'),
  ]);
  const options = { root: dir, entry: "page.ts", external: [], plugins: [], runtime: "bundled" } as const satisfies AppOptions;
  assert.deepEqual(await checkApp(options, await buildApp(options)), []);
  const check = checkDir(options);
  const { fileNames } = JSON.parse(await readFile(join(check, "server.tsbuildinfo"), "utf8")) as { fileNames: string[] };
  const nodeTypes = fileNames.filter(file => file.endsWith("/node_modules/@types/node/index.d.ts"));
  assert.equal(nodeTypes.length, 1);
  assert.equal((await stat(join(check, nodeTypes[0]))).ino, (await stat(join(packages, "@types/node/index.d.ts"))).ino);
});

test("koapp uses root paths for both bundles and both projects", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page", "page.ts");
  await mkdir(join(dir, "page"));
  await mkdir(join(dir, "vendor"));
  await Promise.all([
    writeFile(join(dir, "package.json"), '{"type":"module"}'),
    writeFile(join(dir, "tsconfig.json"), '{"compilerOptions":{"paths":{"outside":["./vendor"]}}}'),
    writeFile(join(dir, "vendor", "package.json"), '{"main":"index.js","types":"index.d.ts"}'),
    writeFile(join(dir, "vendor", "index.js"), 'export const label = "mapped vendor";'),
    writeFile(join(dir, "vendor", "index.d.ts"), 'export const label: string;'),
    writeFile(join(dir, "rpc.ts"), '"use server"; import { label } from "outside"; export async function read() { return label; }'),
    writeFile(page, 'import { read } from "../rpc.ts"; import { label } from "outside"; document.title = label; void read();'),
  ]);
  const out = join(dir, "out");
  await cli(["build", page, "--out", out]);
  assert.match(await readFile(join(out, "share/page/index.html"), "utf8"), /mapped vendor/);
  assert.match(await readFile(join(out, "share/page/server.js"), "utf8"), /mapped vendor/);
  await assert.rejects(cli(["check", page, "--ko-node-path", dir]), { code: 124, stderr: /Usage: koapp/ });
});

test("koapp ignores a tsconfig beside the page", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page", "page.ts");
  await mkdir(join(dir, "page"));
  await Promise.all([
    writeFile(join(dir, "package.json"), "{}"),
    writeFile(join(dir, "page", "tsconfig.json"), '{"compilerOptions":{"noUnusedLocals":true},"files":["extra.ts"]}'),
    writeFile(join(dir, "page", "extra.ts"), 'export const value: number = "wrong";'),
    writeFile(page, 'const unused = 1; export const ready = true;'),
  ]);
  await cli(["check", page]);
});

test("koapp declares text imports on both sides and refuses text of a source type", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts");
  await Promise.all([
    writeFile(join(dir, "package.json"), '{}'),
    writeFile(join(dir, "label.data"), "ready"),
    writeFile(join(dir, "label.ts"), 'export { default as label } from "./label.data" with { type: "text" };'),
    writeFile(join(dir, "rpc.ts"), '"use server"; import { label } from "./label.ts"; export async function read(): Promise<string> { return label; }'),
    writeFile(page, 'import { read } from "./rpc.ts"; import { label } from "./label.ts"; document.title = label; void read();'),
  ]);
  await cli(["check", page]);
  await writeFile(join(dir, "label.json"), "{}");
  await writeFile(join(dir, "rpc.ts"), '"use server"; import label from "./label.json" with { type: "text" }; export async function read(): Promise<string> { return label; }');
  const app = { root: dir, entry: page, external: [], plugins: [], runtime: "bundled" } satisfies AppOptions;
  await assert.rejects(buildApp(app), /Cannot import .+\.json as text/);
});

test("koapp checks server modules and their private imports", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts"), rpc = join(dir, "rpc.ts");
  const helper = join(dir, "helper.ts");
  const rpcSource = '"use server";\nimport { value } from "./helper.ts";\nexport async function read() { return value; }\n';
  await Promise.all([
    writeFile(page, 'export { read } from "./rpc.ts";\n'),

    writeFile(rpc, rpcSource + 'const count: number = "wrong";\n'),
    writeFile(helper, 'export const value = 3;\n'),
  ]);
  const args = ["check", page];
  await assert.rejects(cli(args), { code: 1, stderr: /rpc\.ts.*Type 'string' is not assignable to type 'number'/ });
  await writeFile(rpc, rpcSource);
  await writeFile(helper, 'export const value: number = "wrong";\n');
  const helperError = { code: 1, stderr: /helper\.ts.*Type 'string' is not assignable to type 'number'/ };
  await assert.rejects(cli(args), helperError);
  await writeFile(rpc, '"use server";\nimport type { value } from "./helper.ts";\nexport async function read() { return 3 as typeof value; }\n');
  await assert.rejects(cli(args), helperError);
});

test("koapp checks shared sources with both environments", async t => {
  const dir = await scratch(t);
  const page = join(dir, "page.ts"), shared = join(dir, "shared.ts");
  const rpc = join(dir, "rpc.ts");
  await writeFile(page, 'export { value } from "./shared.ts"; export { read } from "./rpc.ts";\n');

  await writeFile(rpc, '"use server"; import { value } from "./shared.ts"; export async function read() { return String(value); }\n');
  const args = ["check", page];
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

test("the default document has the base look before the app's style, and an app's own HTML has none", async t => {
  const dir = await scratch(t), page = join(dir, "page.ts");
  const base = `<style>${await readFile(join(root, "base.css"), "utf8")}</style>`;
  await Promise.all([
    writeFile(join(dir, "package.json"), "{}"),
    writeFile(page, 'import "./page.css";'),
    writeFile(join(dir, "page.css"), "body { color: red; }"),
    writeFile(join(dir, "own.html"), "<!doctype html><!-- style --><!-- script -->"),
  ]);
  const options = { root: dir, entry: page, dir: join(dir, "slot"), pageOnly: false as const, plugins: [] as string[], external: [] as string[], inputs: new Set<string>(), runtime: "source" as const };
  const document = async (input: AppOptions) => (await assemble(input, await buildApp(input))).document;
  for (const input of [options, { ...options, pageOnly: true, plugins: undefined, external: undefined } as const]) {
    const built = await document(input);
    const at = built.indexOf(base);
    assert.ok(at > 0 && built.indexOf("color: red") > at + base.length, "base first");
  }
  assert.doesNotMatch(await document({ ...options, html: join(dir, "own.html") }), /ko-base/);
});
