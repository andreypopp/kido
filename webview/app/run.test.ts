import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, cp, mkdir, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { browserChild, buildId, scratch } from "./app-fixture.ts";

const cli = join(import.meta.dirname, "cli.ts");

function pageOnlyFixture(cwd: string, command = cli) {
  const cache = join(cwd, "cache");
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CACHE_HOME: cache };
  delete env.KO_PANE;
  delete env.KO_PANE_TOKEN;
  const invoke = (...args: string[]) => promisify(execFile)(process.execPath, [command, ...args], { cwd, env, timeout: 8000 });
  return { cache, invoke };
}

test("page-only run rejects server modules even with a warm unrestricted slot", { timeout: 20000 }, async t => {
  const cwd = await scratch(t);
  const page = join(cwd, "page.ts"), server = join(cwd, "rpc.ts"), marker = join(cwd, "node-ran");
  const effect = `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "executed");`;
  await Promise.all([
    writeFile(join(cwd, "package.json"), "{}"), writeFile(page, 'import "./rpc.ts";'),
    writeFile(server, `"use server"; ${effect} export async function read() { return 1; }`),
    writeFile(join(cwd, "bridge.ts"), 'void import("./rpc.ts");'),
  ]);
  const { invoke } = pageOnlyFixture(cwd);
  const run = (...flags: string[]) => invoke("run", page, ...flags, "--help");
  await run();
  assert.equal(await readFile(marker, "utf8"), "executed");
  await rm(marker);
  const reject = async () => {
    await assert.rejects(run("--ko-page-only"), { code: 1, stderr: /Page-only runs cannot import server modules: .*rpc\.ts/ });
    await assert.rejects(stat(marker), { code: "ENOENT" });
  };
  await reject();
  await writeFile(page, 'import "./bridge.ts";');
  await reject();
  await writeFile(server, `"use server"; ${effect}`);
  await reject();
});

test("page-only run ignores companion HTML and isolates its cache slot", { timeout: 20000 }, async t => {
  const cwd = await scratch(t);
  const { cache, invoke } = pageOnlyFixture(cwd);
  const slots = join(cache, "koapp");
  const page = join(cwd, "page.ts"), html = join(cwd, "page.html");
  await Promise.all([
    writeFile(join(cwd, "package.json"), "{}"),
    writeFile(page, 'import { title } from "./title.ts"; import "./page.css"; document.title = title;'),
    writeFile(join(cwd, "title.ts"), 'export const title = "page-only browser import";'),
    writeFile(join(cwd, "page.css"), "body { color: red; }"),
    symlink(cwd, html),
  ]);
  const socket = join(cwd, "host.sock");
  const run = (...flags: string[]) => invoke("run", page, "--help", ...flags);
  await using child = browserChild(process.execPath, [cli, "run", "page.ts", "--ko-page-only", "--ko-browser"], { cwd, env: { XDG_CACHE_HOME: cache } });
  const url = await child.address();
  const reply = await fetch(url, { signal: AbortSignal.timeout(2000) });
  assert.equal(reply.status, 200);
  const served = await reply.text();
  const [key] = await readdir(slots);
  const dir = join(slots, key), stamp = join(dir, "current");
  const { tree, inputs, flags } = JSON.parse(await readFile(stamp, "utf8"));
  assert.deepEqual(flags, ["--ko-page-only"]);
  assert.equal(Object.hasOwn(inputs, html), false);
  const document = await readFile(join(dir, "trees", tree, "index.html"), "utf8");
  assert.equal(served, document);
  assert.match(document, /<div id="root"><\/div>/);
  assert.match(document, /page-only browser import/);
  assert.match(document, /color: red/);
  const before = (await stat(stamp)).ino;
  await rm(html);
  await writeFile(html, "Invalid companion HTML without insertion markers");
  await run("--ko-page-only", "--", `--ko-host=${socket}`);
  assert.equal((await stat(stamp)).ino, before);
  await assert.rejects(stat(socket), { code: "ENOENT" });
  await writeFile(html, '<title>Ordinary companion HTML</title><!-- style --><!-- script -->');
  await run("--", "--ko-page-only");
  const keys = await readdir(slots);
  assert.equal(keys.length, 2);
  const ordinary = join(slots, keys.find(value => value !== key)!);
  const current = JSON.parse(await readFile(join(ordinary, "current"), "utf8"));
  assert.deepEqual(current.flags, []);
  assert.ok(current.inputs[html]);
  assert.match(await readFile(join(ordinary, "trees", current.tree, "index.html"), "utf8"), /Ordinary companion HTML/);
});

test("page-only run rejects incompatible options before loading plugins", { timeout: 15000 }, async t => {
  const cwd = await scratch(t);
  const page = join(cwd, "page.ts"), plugin = join(cwd, "plugin.mjs"), marker = join(cwd, "plugin-ran");
  const { cache, invoke } = pageOnlyFixture(cwd), socket = join(cwd, "host.sock");
  await Promise.all([
    writeFile(page, "document.title = 'fixture';"),
    writeFile(plugin, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "executed");`),
  ]);
  for (const flags of [[`--ko-plugin=${plugin}`],
    ["--ko-shared"], ["--ko-shared=FOO", `--ko-host-file=${page}`], [`--ko-host-file=${page}`], ["--ko-external", "fixture"], [`--ko-host=${socket}`], ["--ko-page-only"]]) {
    await assert.rejects(invoke("run", page, ...flags, "--ko-page-only"), { code: 124 });
  }
  await assert.rejects(invoke("run", page, "--ko-page-only="), { code: 124 });
  for (const command of ["build", "check", "schema"]) {
    await assert.rejects(invoke(command, page, "--ko-page-only"), { code: 124 });
  }
  await assert.rejects(stat(marker), { code: "ENOENT" });
  await assert.rejects(stat(socket), { code: "ENOENT" });
  await assert.rejects(stat(cache), { code: "ENOENT" });
});

async function copyTooling(cwd: string) {
  const tooling = join(cwd, "tooling/app");
  await mkdir(tooling, { recursive: true });
  // Everything, so that an import from another directory needs no change here.
  for (const name of await readdir(import.meta.dirname)) {
    if (name !== "node_modules" && name !== "build") await cp(join(import.meta.dirname, name), join(tooling, name), { recursive: true });
  }
  await cp(join(import.meta.dirname, "../document.ts"), join(tooling, "../document.ts"));
  await cp(join(import.meta.dirname, "../index.ts"), join(tooling, "../index.ts"));
  await symlink(join(import.meta.dirname, "node_modules"), join(tooling, "node_modules"));
  return tooling;
}

test("the base look is a build input and a part of the build id", { timeout: 20000 }, async t => {
  const cwd = await scratch(t), tooling = await copyTooling(cwd);
  const { cache, invoke } = pageOnlyFixture(cwd, join(tooling, "cli.ts"));
  await Promise.all([writeFile(join(cwd, "package.json"), "{}"), writeFile(join(cwd, "page.ts"), "export {};")]);
  const published = async () => {
    await invoke("run", "page.ts", "--help");
    const slots = join(cache, "koapp"), [key] = await readdir(slots);
    const slot = join(slots, key!);
    const { tree } = JSON.parse(await readFile(join(slot, "current"), "utf8"));
    return readFile(join(slot, "trees", tree, "index.html"), "utf8");
  };
  const before = await published();
  await appendFile(join(tooling, "base.css"), "/* changed */");
  const after = await published();
  assert.match(after, /\/\* changed \*\//);
  assert.notEqual(buildId(after), buildId(before));
});

test("a watch publishes nothing after a build file of koapp changed", { timeout: 20000 }, async t => {
  const cwd = await scratch(t), tooling = await copyTooling(cwd), cache = join(cwd, "cache"), page = join(cwd, "page.ts");
  await Promise.all([writeFile(join(cwd, "package.json"), "{}"), writeFile(page, 'document.title = "first";')]);
  const watch = () => browserChild(process.execPath, [join(tooling, "cli.ts"), "run", "page.ts", "--ko-watch"],
    { cwd, env: { XDG_CACHE_HOME: cache } });
  const current = async () => {
    const slots = join(cache, "koapp"), [key] = (await readdir(slots)).filter(name => !name.startsWith("."));
    return JSON.parse(await readFile(join(slots, key!, "current"), "utf8")).tree as string;
  };
  // The stop of a watch waits for its publication.
  {
    await using child = watch();
    await child.address();
  }
  const published = await current();
  {
    await using child = watch();
    const url = await child.address();
    const get = async (path: string) => (await fetch(new URL(path, url), { signal: AbortSignal.timeout(5000) })).text();
    const events = await fetch(new URL(`/@rpc/@dev?b=${buildId(await get("/"))}`, url), { signal: AbortSignal.timeout(5000) });
    await appendFile(join(tooling, "page-title.ts"), "// changed\n");
    await writeFile(page, 'document.title = "second";');
    assert.match(await events.text(), /event: reload/);
    assert.match(await get("/"), /"second"/);
  }
  assert.equal(await current(), published);
  {
    await using child = watch();
    await child.address();
  }
  assert.notEqual(await current(), published);
});

// More than 20 starts in sequence, each with its own limit, so only the limit of the suite applies.
test("run publishes and reuses a source install", async t => {
  const cwd = await scratch(t);
  const tooling = await copyTooling(cwd);
  const cli = join(tooling, "cli.ts");
  const root = join(cwd, "app"), pages = join(root, "pages");
  const page = join(pages, "page.ts"), html = join(pages, "page.html");
  const server = join(root, "rpc.ts"), file = join(root, "support.txt");
  const cache = join(cwd, "cache"), slots = join(cache, "koapp");
  const packages = join(root, "node_modules"), lock = join(packages, ".package-lock.json");
  const browser = 'import { read } from "../rpc.ts"; import { title } from "label"; import "fixture-pkg"; document.title = title; const unchecked: number = "unchecked"; void read;';
  const base = join(pages, "base.json"), config = '{"compilerOptions":{"paths":{"label":["./label.ts"]}}}';
  const rpc = '"use server"; import label from "./support.txt" with { type: "text" }; import { onInit, refresh } from "ko:app"; export async function update() { return await refresh(); } if (process.env.FIXTURE_MAP_FAILURE) throw new Error("map check"); onInit({ options: { name: { type: "value", value: "NAME", help: "Set the name" } } }, async (args, ctx) => { process.stdout.write(`pid=${process.pid} ${args.name} ${ctx.argv.join(" ")}\\n`); }); export async function read() { return label; }';
  await Promise.all([mkdir(pages, { recursive: true }), mkdir(join(packages, "fixture-pkg"), { recursive: true })]);
  await Promise.all([
    writeFile(join(root, "package.json"), '{"type":"module"}'), writeFile(page, browser), writeFile(server, rpc),
    writeFile(html, '<title>Fixture HTML</title><!-- style --><!-- script -->'), writeFile(file, "first"),
    writeFile(join(root, "tsconfig.json"), '{"extends":"./pages/base.json"}'), writeFile(base, config),
    writeFile(join(pages, "label.ts"), 'export const title = "resolved by root config";'),
    writeFile(join(packages, "fixture-pkg", "index.js"), 'globalThis.fixturePackage = true;'),
  ]);
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CACHE_HOME: cache };
  delete env.KO_PANE;
  delete env.KO_PANE_TOKEN;
  const run = (entry = page, build: string[] = [], node: string[] = []) => promisify(execFile)(process.execPath,
    [...node, cli, "run", entry, ...build, "--help"], { cwd, env, timeout: 8000 });
  await run();
  const keys = await readdir(slots);
  assert.equal(keys.length, 1);
  const slot = join(slots, keys[0]), stamp = join(slot, "current");
  const tree = async (dir = slot) => join(dir, "trees", JSON.parse(await readFile(join(dir, "current"), "utf8")).tree);
  const initialTree = await tree();
  const document = async () => readFile(join(await tree(), "index.html"), "utf8");
  assert.match(await document(), /Fixture HTML/);
  assert.match(await document(), /resolved by root config/);
  await using child = browserChild(process.execPath, [cli, "run", page, "--name", "fixture", "--ko-browser"], { cwd, env: { XDG_CACHE_HOME: cache } });
  const [url, started] = await Promise.all([child.address(), child.stdout(/^pid=/)]);
  assert.equal(started, `pid=${child.pid} fixture --name fixture`);
  const served = await (await fetch(url, { signal: AbortSignal.timeout(2000) })).text();
  assert.equal(served, await document());
  const call = async (name: string, document: string) => {
    const reply = await fetch(new URL(`/@rpc/rpc/${name}`, url), { method: "POST", body: "[]", signal: AbortSignal.timeout(2000),
      headers: { "Content-Type": "application/json", "X-App-Build": buildId(document) } });
    return reply.json();
  };
  assert.equal(await call("read", served), "first");

  const identity = async () => (await stat(stamp)).ino;
  const initial = await identity();
  await utimes(initialTree, 1, 1);
  const hook = join(cwd, "warm.mjs");
  await writeFile(hook, `import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  if (/esbuild|typescript|\\/build\\.ts$/.test(specifier)) throw new Error("Warm run tried to load " + specifier);
  return next(specifier, context);
} });`);
  await writeFile(join(tooling, "dev-page.ts"), "throw new Error('not part of the build');");
  await run(page, [], ["--import", hook]);
  assert.equal(await identity(), initial);
  assert.ok((await stat(initialTree)).mtimeMs > 1000);
  await utimes(page, 1, 1);
  await run(page, [], ["--import", hook]);
  assert.notEqual(await identity(), initial);
  assert.equal(await tree(), initialTree);
  await writeFile(page, browser + ' document.body.id = "changed";');
  await run();
  const newer = await tree();
  assert.notEqual(newer, initialTree);
  assert.equal(await readFile(join(initialTree, "index.html"), "utf8"), served);
  assert.equal(await (await fetch(url, { signal: AbortSignal.timeout(2000) })).text(), served);
  assert.equal(await call("update", served), "page");
  const refreshed = await document();
  assert.equal(await (await fetch(url, { signal: AbortSignal.timeout(2000) })).text(), refreshed);
  await writeFile(page, browser);
  await run();
  assert.equal(await tree(), initialTree);
  assert.equal(await call("update", refreshed), "page");
  assert.equal(await (await fetch(url, { signal: AbortSignal.timeout(2000) })).text(), served);
  await writeFile(page, browser + ' document.body.id = "changed";');
  await run();
  assert.equal(await call("update", served), "page");
  const mapFailure = () => promisify(execFile)(process.execPath, [cli, "run", page, "--help"],
    { cwd, env: { ...env, FIXTURE_MAP_FAILURE: "1" }, timeout: 8000 });
  await assert.rejects(mapFailure(), { code: 1, stderr: /map check[\s\S]*rpc\.ts:1:\d+/ });
  await writeFile(server, `\n${rpc}`);
  await assert.rejects(mapFailure(), { code: 1, stderr: /map check[\s\S]*rpc\.ts:2:\d+/ });
  assert.notEqual(await tree(), newer);
  assert.equal(await document(), refreshed);
  await writeFile(server, rpc.replace("return label", 'return label + "!"'));
  await run();
  assert.equal(await call("update", refreshed), "server");
  assert.equal(await call("read", refreshed), "first");
  const intermediate = await tree();
  await writeFile(file, "second");
  await run();
  assert.notEqual(await tree(), intermediate);
  assert.equal(await call("update", refreshed), "server");
  await using rebuilt = browserChild(process.execPath, [cli, "run", page, "--name", "fixture"], { cwd, env: { XDG_CACHE_HOME: cache } });
  const rebuiltUrl = await rebuilt.address();
  const rebuiltReply = await fetch(new URL("/@rpc/rpc/read", rebuiltUrl), { method: "POST", body: "[]", signal: AbortSignal.timeout(2000),
    headers: { "Content-Type": "application/json", "X-App-Build": buildId(await document()) } });
  assert.equal(await rebuiltReply.json(), "second!");
  for (const [path, content] of [
    [html, '<title>New HTML</title><!-- style --><!-- script -->'], [lock, '{}'], [lock, '{"changed":true}'], [base, config + "\n"]]) {
    const before = await identity();
    await writeFile(path, content);
    await run();
    assert.notEqual(await identity(), before, path);
  }
  assert.match(await document(), /New HTML/);
  const before = await identity();
  await writeFile(page, "export {");
  await assert.rejects(run(), { code: 1, stdout: "", stderr: /page\.ts.*end of file/ });
  assert.equal(await identity(), before);
  await writeFile(page, browser);
  await writeFile(join(packages, "fixture-pkg", "index.js"), 'module.exports = "external";');
  await writeFile(server, rpc.replace('import label from "./support.txt" with { type: "text" };', 'import label from "fixture-pkg";'));
  const externalFlags = ["--ko-external", "fixture-pkg"];
  await run(page, externalFlags);
  const other = (await readdir(slots)).find(key => key !== keys[0]);
  assert.ok(other);
  const now = Date.now() / 1000;
  const old = now - 31 * 86400, recent = now - 29 * 86400;
  const externalTree = await tree(join(slots, other));
  assert.ok((await readFile(join(externalTree, "server.js"), "utf8")).includes('/node_modules/fixture-pkg/index.js'));
  const currentTree = await tree();
  await utimes(newer, old, old);
  await utimes(intermediate, recent, recent);
  await utimes(currentTree, old, old);
  await utimes(externalTree, old, old);
  const checkout = join(cwd, "checkout"), copy = join(checkout, "pages/page.ts");
  await cp(root, checkout, { recursive: true });
  await Promise.all(Array.from({ length: 4 }, () => run(copy, externalFlags)));
  await Promise.all(Array.from({ length: 4 }, () => run(copy, externalFlags, ["--import", hook])));
  const remaining = await readdir(slots);
  assert.equal(remaining.includes(keys[0]), true);
  assert.equal(remaining.includes(other), false);
  const concurrent = remaining.find(key => key !== keys[0]);
  assert.ok(concurrent);
  assert.equal(remaining.length, 2);
  assert.equal(await stat(newer).catch((error: NodeJS.ErrnoException) => error.code), "ENOENT");
  assert.ok((await stat(intermediate)).isDirectory());
  assert.ok((await stat(currentTree)).isDirectory());
  const published = await tree(join(slots, concurrent));
  assert.deepEqual(await readdir(join(slots, concurrent, "trees")), [published.split("/").at(-1)]);
  assert.deepEqual((await readdir(published)).sort(), ["build.json", "index.html", "server.js", "server.js.map"]);
  const manifest = JSON.parse(await readFile(join(published, "build.json"), "utf8"));
  assert.equal(manifest.build, buildId(await readFile(join(published, "index.html"), "utf8")));
  assert.ok((await readFile(join(published, "server.js"), "utf8")).startsWith(`const __APP_SERVER__ = "${manifest.server}";`));

  const noServer = join(cwd, "browser.ts");
  await writeFile(noServer, 'document.title = "Browser only";');
  await using plain = browserChild(process.execPath, [cli, "run", noServer, "--ko-browser"], { cwd, env: { XDG_CACHE_HOME: cache } });
  const origin = await plain.address();
  assert.match(await (await fetch(origin, { signal: AbortSignal.timeout(2000) })).text(), /Browser only/);
  await writeFile(join(cwd, "outside.ts"), rpc);
  await writeFile(page, 'export { read } from "../../outside.ts";');
  await assert.rejects(run(), { code: 1, stderr: /Server module outside app root/ });
});

test("run invalidates a cached page when its OpenAPI schema appears or changes", async t => {
  const cwd = await scratch(t);
  const cache = join(cwd, "cache"), slots = join(cache, "koapp");
  const schema = join(cwd, "openapi.json");
  await Promise.all([
    writeFile(join(cwd, "package.json"), "{}"),
    writeFile(join(cwd, "page.ts"), 'document.title = "Fixture";'),
  ]);
  const run = () => promisify(execFile)(process.execPath, [cli, "run", "page.ts", "--help"],
    { cwd, env: { ...process.env, XDG_CACHE_HOME: cache }, timeout: 8000 });
  await run();
  const [key] = await readdir(slots);
  const dir = join(slots, key);
  const document = async () => {
    const { tree } = JSON.parse(await readFile(join(dir, "current"), "utf8"));
    return readFile(join(dir, "trees", tree, "index.html"), "utf8");
  };
  const initial = await document();
  assert.doesNotMatch(initial, /__APP_SCHEMA__/);
  let previous = buildId(initial);
  for (const version of ["a".repeat(64), "b".repeat(64)]) {
    await writeFile(schema, JSON.stringify({ info: { version } }));
    await run();
    const html = await document();
    const build = buildId(html);
    assert.ok(html.includes(`const __APP_BUILD__ = "${build}";\nconst __APP_SCHEMA__ = "${version}";\n`));
    assert.notEqual(build, previous);
    previous = build;
  }
});

test("run keys slots by the ordered plugin list and invalidates a changed plugin", async t => {
  const cwd = await scratch(t);
  const cache = join(cwd, "cache"), slots = join(cache, "koapp");
  const plugin = (label: string) => `export default { name: ${JSON.stringify(label)}, setup(build) {
  build.initialOptions.define = { TITLE: ${JSON.stringify(JSON.stringify(label))} };
} };`;
  await Promise.all([
    writeFile(join(cwd, "package.json"), '{"type":"module"}'),
    writeFile(join(cwd, "page.ts"), 'declare const TITLE: string; document.title = TITLE;'),
    writeFile(join(cwd, "one.mjs"), plugin("first plugin")),
    writeFile(join(cwd, "two.mjs"), plugin("second plugin")),
    writeFile(join(cwd, "warm.mjs"), `import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  if (/\\/(one|two)\\.mjs$/.test(specifier)) throw new Error("Warm run tried to load " + specifier);
  return next(specifier, context);
} });`),
  ]);
  const run = (plugins: string[], node: string[] = []) => promisify(execFile)(process.execPath,
    [...node, cli, "run", "page.ts", ...plugins.map(path => `--ko-plugin=${path}`), "--help"],
    { cwd, env: { ...process.env, XDG_CACHE_HOME: cache }, timeout: 8000 });
  const plugins = ["one.mjs", "two.mjs"];
  await run(plugins);
  const [key] = await readdir(slots);
  const dir = join(slots, key);
  const current = async () => JSON.parse(await readFile(join(dir, "current"), "utf8")).tree as string;
  const document = async () => readFile(join(dir, "trees", await current(), "index.html"), "utf8");
  const initial = await current();
  assert.match(await document(), /second plugin/);
  await run(plugins, ["--import", join(cwd, "warm.mjs")]);
  assert.equal(await current(), initial);
  await writeFile(join(cwd, "two.mjs"), plugin("edited plugin"));
  await run(plugins);
  assert.notEqual(await current(), initial);
  assert.match(await document(), /edited plugin/);
  await run([...plugins].reverse());
  assert.equal((await readdir(slots)).length, 2);
});

test("watch restarts in place after a plugin edit", async t => {
  const cwd = await scratch(t);
  const plugin = join(cwd, "plugin.cjs");
  const source = (title: string) => `module.exports = { name: "title", setup(build) {
  build.initialOptions.define = { TITLE: ${JSON.stringify(JSON.stringify(title))} };
} };`;
  await Promise.all([
    writeFile(join(cwd, "package.json"), '{}'),
    writeFile(join(cwd, "page.ts"), 'declare const TITLE: string; document.title = TITLE;'),
    writeFile(plugin, source("original page")),
  ]);
  await using child = browserChild(process.execPath, [cli, "run", "page.ts", "--ko-watch", "--ko-plugin=plugin.cjs", "--ko-browser"],
    { cwd, env: { XDG_CACHE_HOME: join(cwd, "cache") } });
  const document = async (url: string) => (await fetch(url, { signal: AbortSignal.timeout(2000) })).text();
  assert.match(await document(await child.address()), /original page/);
  const restarted = child.address();
  await writeFile(`${plugin}.tmp`, source("new page"));
  await rename(`${plugin}.tmp`, plugin);
  assert.match(await document(await restarted), /new page/);
});

test("source restart builds again after an imported text edit", { timeout: 15000 }, async t => {
  const cwd = await scratch(t);
  const page = join(cwd, "page.ts"), server = join(cwd, "rpc.ts"), support = join(cwd, "support.txt");
  await writeFile(join(cwd, "package.json"), '{"type":"module"}');
  await writeFile(page, 'import { read, again } from "./rpc.ts"; document.title = await read(); document.onclick = () => void again();');
  await writeFile(support, "old");
  await writeFile(server, `"use server";
import { onInit, restart } from "ko:app";
import label from "./support.txt" with { type: "text" };
export async function read() { return label; }
onInit(async () => {
  if (process.env.APP_RESTARTED) console.log("support=" + await read());
  return {
    restart: () => ({ args: [], env: { APP_RESTARTED: "yes" } }),
    stop(reason) { console.log(reason, process.env.APP_RESTARTED); },
  };
});
export async function again(): Promise<void> {
  const reply = Promise.withResolvers<void>();
  restart(reply.promise);
  setImmediate(reply.resolve);
}
`);
  await using child = browserChild(process.execPath, [cli, "run", page], { cwd, env: { XDG_CACHE_HOME: cwd } });
  const url = await child.address();
  const build = buildId(await (await fetch(url)).text());
  await writeFile(support, "new");
  const stopped = child.stdout(/^restart undefined$/), started = child.stdout(/^support=new$/);
  const reply = await fetch(new URL("/@rpc/rpc/again", url), { method: "POST", body: "[]", headers: { "Content-Type": "application/json", "X-App-Build": build } });
  assert.equal(reply.status, 204);
  await Promise.all([stopped, started]);
});

test("publication keeps concurrent trees and rechecks an expired tree after retirement", { timeout: 15000 }, async t => {
  const cwd = await scratch(t), cache = join(cwd, "cache"), page = join(cwd, "page.ts");
  await writeFile(join(cwd, "package.json"), "{}");
  const env = { ...process.env, XDG_CACHE_HOME: cache };
  const invoke = (entry = page, node: string[] = [], extra = {}) => promisify(execFile)(process.execPath,
    [...node, cli, "run", entry, "--help"], { cwd, env: { ...env, ...extra }, timeout: 7000 });
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  t.after(() => listener.close());
  await once(listener, "listening");
  const port = (listener.address() as AddressInfo).port;
  const hook = join(cwd, "gate.mjs");
  await writeFile(hook, `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createConnection } from 'node:net';
import { once } from 'node:events';
const gate = process.env.FIXTURE_GATE;
async function wait() {
  const socket = createConnection({ port: ${port}, host: '127.0.0.1' });
  socket.resume();
  await once(socket, 'end', { signal: AbortSignal.timeout(6000) });
}
for (const name of ['rename', 'rm', 'writeFile']) {
  const action = fs[name];
  fs[name] = async (...args) => {
    if (gate === args[0] || gate === 'publish' && name === 'rename' && args[0].endsWith('/app') ||
      gate === 'after-build' && name === 'writeFile' && args[0].includes('/app/index.html.')) await wait();
    return action(...args);
  };
}
syncBuiltinESMExports();`);
  async function paused(gate: string, entry = page) {
    let socket: Socket | undefined;
    const connected = once(listener, "connection", { signal: AbortSignal.timeout(5000) });
    const child = invoke(entry, ["--import", hook], { FIXTURE_GATE: gate });
    void child.catch(() => {});
    t.after(() => socket?.destroy());
    [socket] = await Promise.race([connected, child.then(() => { throw new Error("Child exited before the gate"); })]);
    return { release: () => socket?.end(), child };
  }
  const a = 'import { read } from "./rpc.ts"; document.title = "Tree A"; void read;';
  const b = a.replace("Tree A", "Tree B");
  const rpc = join(cwd, "rpc.ts");
  await writeFile(rpc, '"use server"; export async function read() { return "ready"; }');
  await writeFile(page, a);
  const first = await paused("publish");
  await writeFile(page, b);
  await invoke();
  const slots = join(cache, "koapp");
  const dirs = (await readdir(slots)).filter(name => !name.startsWith("."));
  const dir = join(slots, dirs[0]), pointer = join(dir, "current");
  const current = async () => JSON.parse(await readFile(pointer, "utf8")).tree as string;
  const latest = await current();
  first.release();
  await first.child;
  const previous = await current();
  assert.notEqual(previous, latest);
  assert.match(await readFile(join(dir, "trees", latest, "index.html"), "utf8"), /Tree B/);
  assert.match(await readFile(join(dir, "trees", previous, "index.html"), "utf8"), /Tree A/);
  await invoke();
  const expired = join(dir, "trees", previous);
  const old = Date.now() / 1000 - 31 * 86400;
  await utimes(expired, old, old);
  const trigger = join(cwd, "trigger.ts");
  await writeFile(trigger, 'document.title = "Sweep";');
  const pruning = await paused(expired, trigger);
  await writeFile(page, a);
  await invoke();
  pruning.release();
  await pruning.child;
  assert.equal(await current(), previous);
  assert.match(await readFile(join(expired, "index.html"), "utf8"), /Tree A/);

  await writeFile(page, b);
  const deleting = await paused("after-build");
  await rm(rpc);
  deleting.release();
  await assert.rejects(deleting.child, { code: 1, stderr: /Missing app input: .*rpc\.ts/ });
  assert.equal(await current(), previous);
});

test("run says why a pane cannot show the page", { timeout: 30000 }, async t => {
  const dir = await scratch(t), bin = join(dir, "bin"), page = join(dir, "page.ts");
  await mkdir(bin);
  await writeFile(join(dir, "package.json"), '{"type":"module"}');
  await writeFile(page, "");
  const run = () => promisify(execFile)(process.execPath, [cli, "run", page],
    { cwd: dir, env: { HOME: dir, XDG_CACHE_HOME: join(dir, "cache"), TMPDIR: dir, PATH: bin, KO_PANE: "pane_1" }, timeout: 8000 });
  await assert.rejects(run(), { code: 1, stderr: /ko was not found on PATH/ });
  const ko = async (body: string) => writeFile(join(bin, "ko"), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  await ko(`echo "error: unrecognized subcommand 'webview'" >&2; exit 124`);
  await assert.rejects(run(), { code: 1, stderr: /This ko is too old for this app\. Upgrade ko\.\nerror: unrecognized subcommand 'webview'/ });
  await ko("exit 6");
  await assert.rejects(run(), { code: 1, stderr: /no pane identity/ });
});
