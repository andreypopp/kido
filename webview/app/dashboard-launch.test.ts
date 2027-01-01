import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appView } from "./dashboard-launch.ts";
import { authorize } from "./dashboard-trust.ts";

type Edge = Parameters<typeof appView>[1];
const placement = { session: "session_3", window: "window_18446744073709551615", pane: "pane_0" };

async function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync("/tmp/koapp-launch-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project");
  const apps = join(root, ".koapp", "apps");
  const external = join(base, "services");
  mkdirSync(apps, { recursive: true });
  mkdirSync(external);
  symlinkSync(external, join(root, ".koapp", "services"));
  const project = await authorize(root, {
    stateHome: join(base, "state"), interactive: true, platform: process.platform, async ask() { return "y"; }, notify() {}, async handoff() {},
  });
  assert.equal(project.type, "approved");
  assert.equal(project.external?.root, external);
  const calls: Parameters<Edge["postIfCurrent"]>[0][] = [];
  const edge: Edge = {
    session: placement.session, owner: "pane_2",
    async postIfCurrent(body) { calls.push(body); return placement; },
    async floatIfCurrent(body) { calls.push(body); return placement.pane; },
  };
  function directory(id: string) {
    const path = join(apps, id);
    mkdirSync(path);
    writeFileSync(join(path, "page.ts"), "not valid TypeScript !!!");
    return path;
  }
  return { base, root, apps, external, edge, calls, directory, view: () => appView(project, edge) };
}

test("launches exact IDs as page commands and uses the fresh directory name", async t => {
  const { base, root, apps, calls, directory, view } = await fixture(t);
  const todo = directory("todo");
  const foo = directory("foo.ts");
  writeFileSync(join(foo, "page.html"), "<html></html>");
  const file = join(apps, "todo.ts");
  const marker = join(base, "ran");
  writeFileSync(file, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');`);
  symlinkSync(marker, join(apps, "todo.html"));
  symlinkSync(marker, join(apps, "todo.json"));
  const original = await view();
  assert.deepEqual(original.apps.map(({ id, name }) => [id, name]), [
    ["foo.ts", "foo.ts"], ["todo", "todo"], ["todo.ts", "todo"],
  ]);
  writeFileSync(join(todo, "app.json"), '{"name":"New title","path":"/elsewhere","argv":["cmd"]}');
  for (const id of ["todo.ts", "todo", "foo.ts"]) assert.deepEqual(await original.open(id), placement.pane);
  const bound = {
    session: placement.session, parent: "pane_2", cwd: root,
    env: [{ name: "NODE_OPTIONS", value: "" }, { name: "NODE_PATH", value: "" }],
  };
  const runner = [process.execPath, "--require", join(import.meta.dirname, "start.cjs"), join(import.meta.dirname, "cli.ts"), "run"];
  assert.deepEqual(calls, [
    { ...bound, name: "todo", command: { type: "page", argv: [...runner, file, "--ko-page-only", "--ko-watch"] } },
    { ...bound, name: "New title", command: { type: "page", argv: [...runner, join(todo, "page.ts"), "--ko-watch"] } },
    { ...bound, name: "foo.ts", command: { type: "page", argv: [...runner, join(foo, "page.ts"), "--ko-watch"] } },
  ]);
  assert.equal(existsSync(marker), false);
});

test("only the original view authorizes IDs and kinds", async t => {
  const { apps, calls, directory, view } = await fixture(t);
  writeFileSync(join(apps, "swap.ts"), "");
  directory("stale");
  const original = await view();
  const swap = original.apps.find(app => app.id === "swap.ts")!;
  swap.kind = "directory";
  rmSync(join(apps, "swap.ts"));
  directory("swap.ts");
  directory("new");
  rmSync(join(apps, "stale"), { recursive: true });
  const current = await view();
  original.apps.push(current.apps.find(app => app.id === "new")!);
  for (const id of ["new", "stale", "swap.ts"]) await assert.rejects(original.open(id), /view/);
  for (const id of ["", ".", "..", "../apps/new", "new/page.ts", "/new", "new\0", { id: "new" }, 1, null]) {
    await assert.rejects(current.open(id as string), /Invalid app ID/);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await current.open("swap.ts"), placement.pane);
});

test("refuses missing launch paths and links even into approved services", async t => {
  const { base, root, apps, external, calls, directory, view } = await fixture(t);
  const dir = directory("todo");
  const page = join(dir, "page.ts");
  const html = join(dir, "page.html");
  mkdirSync(join(external, "todo"));
  const externalPage = join(external, "todo", "page.ts");
  writeFileSync(externalPage, "");
  const original = await view();
  const refused = () => assert.rejects(original.open("todo"), /no longer available|Cannot list|Cannot use/);
  symlinkSync(externalPage, html);
  await refused();
  rmSync(html);
  mkdirSync(html);
  await refused();
  rmSync(html, { recursive: true });
  rmSync(page);
  await refused();
  symlinkSync(externalPage, page);
  await refused();
  rmSync(dir, { recursive: true });
  symlinkSync(join(external, "todo"), dir);
  await refused();
  rmSync(apps, { recursive: true });
  await refused();
  symlinkSync(external, apps);
  await refused();
  renameSync(root, join(base, "old-project"));
  await assert.rejects(original.open("todo"), /dashboard path/);
  symlinkSync(join(base, "old-project"), root);
  await assert.rejects(original.open("todo"), /Project directory changed/);
  assert.deepEqual(calls, []);
});

test("refusals and unknown outcomes never cause a second dispatch", async t => {
  const { calls, directory, edge, view } = await fixture(t);
  directory("todo");
  const failure = new Error("Connection ended before reply.");
  edge.postIfCurrent = async body => { calls.push(body); throw failure; };
  const current = await view();
  await assert.rejects(current.open("todo"), error => error === failure);
  assert.equal(calls.length, 1);
  for (const invalid of [
    { session: "session_4" }, { window: "window_18446744073709551616" }, { window: "window_1\n" },
    { pane: "pane_01" }, { pane: "window_1" }, { pane: "pane_" }, { pane: 1 },
  ]) {
    edge.postIfCurrent = async body => { calls.push(body); return { ...placement, ...invalid } as typeof placement; };
    const current = await view();
    const before: number = calls.length;
    await assert.rejects(current.open("todo"), /Invalid app placement/);
    assert.equal(calls.length, before + 1);
  }
  edge.owner = "pane_02";
  await assert.rejects(view(), /Invalid app launch binding/);
});

test("a new list of the view finds added and removed apps, and a failed one keeps the last", async t => {
  const { apps, directory, view } = await fixture(t);
  writeFileSync(join(apps, "old.ts"), "");
  const dashboard = await view();
  directory("added");
  rmSync(join(apps, "old.ts"));
  assert.deepEqual((await dashboard.list()).apps.map(app => app.id), ["added"]);
  assert.deepEqual(await dashboard.open("added"), placement.pane);
  await assert.rejects(dashboard.open("old.ts"), /view/);
  renameSync(apps, `${apps}-moved`);
  writeFileSync(apps, "");
  await assert.rejects(dashboard.list(), /Cannot list the apps directory/);
  rmSync(apps);
  renameSync(`${apps}-moved`, apps);
  assert.deepEqual(await dashboard.open("added"), placement.pane);
});
