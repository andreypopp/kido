import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { authorize } from "../dashboard-trust.ts";
import { tool } from "../tools/definitions.ts";
import { tableRows, type Rows } from "../tools/rows.ts";
import { service, table } from "../tools/service.ts";
import { serviceHost, type Row } from "./host.ts";

type Edge = Parameters<typeof serviceHost>[1];
type Connect = ReturnType<Edge["tools"]>["connect"];
type Scope = Parameters<Edge["tools"]>[0];
type Options = Partial<Omit<Edge, "tools" | "report">> & {
  connect?: (name: string, scope: Scope, options: Parameters<Connect>[1]) => object | Promise<object>;
};

function fakeService(over: object = {}) {
  return {
    signal: new AbortController().signal, define: async () => {}, defineFunctions: async () => {}, register: async () => {}, ready: async () => {}, ...over,
  };
}

const failed = (rows: readonly Row[]) => rows.map(row => row.kind === "failed" ? row.error : row.step);

async function fixture(t: TestContext, external = false) {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "koapp-services-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, "project");
  const dir = join(root, ".koapp", "services");
  const outside = join(scratch, "external");
  mkdirSync(join(root, ".koapp"), { recursive: true });
  mkdirSync(outside);
  if (external) symlinkSync(outside, dir);
  const project = await authorize(root, {
    stateHome: join(scratch, "state"), interactive: true, platform: process.platform,
    ask: async () => "y", notify() {}, handoff: async () => {},
  });
  assert(project.type === "approved");
  const approved = project;
  let rows: readonly Row[] = [];
  function host(module: (scope: Scope) => object, { connect = () => fakeService(), ...options }: Options = {}) {
    const made = serviceHost(approved, {
      timeoutMs: 30_000, ...options,
      tools: scope => ({
        module: { service, table, tool, ...module(scope) },
        connect: async (name, given) => await connect(name, scope, given) as Awaited<ReturnType<Connect>>,
      }),
      report(value) { rows = value; },
    });
    t.after(made.close);
    // A start goes on after its scan.
    return { ...made, started: async () => { await made.scan(); await made.idle(); } };
  }
  return { root, dir, outside, host, failures: () => rows };
}

const record = 'import { record, service } from "ko:app/data";';
const starting = (body: string, name = "main") => `export default service(${JSON.stringify(name)}, { start() { ${body} } });`;

function replace(path: string, text: string) {
  writeFileSync(`${path}.new`, text);
  renameSync(`${path}.new`, path);
}

test("isolated services collaborate through an injected SDK and close before replacement", async t => {
  const f = await fixture(t);
  const events: string[] = [];
  const calendarStarted = Promise.withResolvers<() => string>();
  const host = f.host(() => ({ record: (event: string) => events.push(event) }), {
    connect(name, { onDispose }, { title, description }) {
      assert.deepEqual({ title, description }, name === "notes" ? { title: "Notes", description: "Keep notes." } : {
        title: "Calendar", description: "Schedule events.",
      });
      onDispose(() => { events.push(`dispose:${name}`); });
      return fakeService({
        register: async (tools: object) => {
          assert.deepEqual(Object.keys(tools), name === "calendar" ? ["schedule"] : []);
          if (name === "calendar") calendarStarted.resolve(() => "scheduled");
        },
        client: () => ({ schedule: async () => (await calendarStarted.promise)() }),
        ready: async () => { events.push(`sdk-ready:${name}`); },
      });
    },
  });
  await host.started();
  assert.deepEqual(f.failures(), []);
  mkdirSync(f.dir);
  const lib = join(f.root, "lib.ts");
  writeFileSync(lib, "let count = 0; export function next(): number { return ++count; }");
  const calendar = join(f.dir, "calendar.mjs");
  const notes = join(f.dir, "notes.ts");
  writeFileSync(calendar, `
    import { service, tool, record } from 'ko:app/data';
    import { next } from '../../lib.ts';
    import { basename } from 'node:path';
    if (import.meta.main || globalThis.started) throw Error('Not isolated.');
    globalThis.started = true;
    export default service('calendar', {
      title: 'Calendar', description: 'Schedule events.',
      tools: { schedule: tool({ description: '', input: { type: 'object' }, output: { type: 'string' }, async run() { return ''; } }) },
      start() {
        record('calendar:' + next() + ':' + basename(new URL(import.meta.url).pathname));
        return () => record('close:calendar');
      },
    });
  `);
  const notesSource = `
    import { service, record } from 'ko:app/data';
    import { next } from ${JSON.stringify(pathToFileURL(lib).href)};
    if (globalThis.started) throw Error('Not isolated.');
    globalThis.started = true;
    export default service('notes', {
      title: 'Notes', description: 'Keep notes.',
      async start(self) {
        record('notes:' + next());
        record(await self.client('calendar').schedule());
        return () => record('close:notes');
      },
    });
  `;
  writeFileSync(notes, notesSource);
  symlinkSync(calendar, join(f.dir, "z-alias.ts"));
  for (const name of [".hidden.ts", "ignored.d.ts", "ignored.d.cts"]) writeFileSync(join(f.dir, name), "throw Error('Ignored');");
  mkdirSync(join(f.dir, "nested.ts"));
  writeFileSync(join(f.dir, "nested.ts", "ignored.ts"), "throw Error('Ignored');");
  await host.started();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual([...events].sort(), ["calendar:1:calendar.mjs", "notes:1", "scheduled", "sdk-ready:calendar", "sdk-ready:notes"]);
  await host.started();
  assert.equal(events.length, 5);
  replace(lib, "let count = 6; export const next = () => ++count;");
  await host.started();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events.slice(5, 9).sort(), ["close:calendar", "close:notes", "dispose:calendar", "dispose:notes"]);
  assert(events.includes("calendar:7:calendar.mjs"));
  assert(events.includes("notes:7"));
  rmSync(notes);
  await host.started();
  assert.deepEqual(events.slice(-2), ["close:notes", "dispose:notes"]);
  writeFileSync(notes, notesSource);
  await host.started();
  assert.equal(events.filter(event => event === "sdk-ready:notes").length, 3);
  await Promise.all([host.close(), host.close()]);
  assert.equal(events.filter(event => event === "close:calendar").length, 2);
});

test("syntax, export and missing import failures settle without restarting healthy services", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const path = join(f.dir, "bad.ts");
  const helper = join(f.root, "helper.ts");
  const events: string[] = [];
  let scopes = 0;
  const host = f.host(() => (++scopes, { record: (event: string) => events.push(event) }));
  writeFileSync(join(f.dir, "ok.ts"), `${record} ${starting("record('ok')", "ok")}`);
  writeFileSync(path, "export default service( {");
  await host.started();
  assert.deepEqual(events, ["ok"]);
  assert.match(failed(f.failures())[0], /^Build failed: \.koapp\/services\/bad\.ts:1:\d+: Expected /);
  assert.doesNotMatch(failed(f.failures())[0], /[\n\r]/);
  replace(path, "export const wrong = 0;");
  await host.started();
  assert.equal(failed(f.failures())[0], "Expected a default export from service().");
  await host.started();
  assert.equal(scopes, 2);
  replace(path, `${record} import { value } from '../../helper'; ${starting("record(value)")}`);
  await host.started();
  assert.match(failed(f.failures())[0], /Could not resolve/);
  await host.started();
  assert.equal(scopes, 2);
  writeFileSync(helper, "export const value = 'recovered';");
  await host.started();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events, ["ok", "recovered"]);
  rmSync(helper);
  await host.started();
  assert.match(failed(f.failures())[0], /Could not resolve/);
  writeFileSync(helper, "export const value = 'restored';");
  await host.started();
  assert.deepEqual(events, ["ok", "recovered", "restored"]);
});

test("links which leave the project load, run and reload after a change or a new target", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const dep = join(f.outside, "node_modules", "dep");
  mkdirSync(dep, { recursive: true });
  writeFileSync(join(dep, "package.json"), '{"main":"a.js"}');
  writeFileSync(join(dep, "a.js"), "export const name = 'a';");
  writeFileSync(join(dep, "b.js"), "export const name = 'b';");
  const first = join(f.outside, "first.ts");
  const second = join(f.outside, "second.ts");
  const body = (label: string) =>
    `${record} import { name } from 'dep'; ${starting(`record('${label}:' + name)`, "linked")}`;
  writeFileSync(first, body("first"));
  writeFileSync(second, body("second"));
  const entry = join(f.dir, "linked.ts");
  symlinkSync(first, entry);
  const events: string[] = [];
  const host = f.host(() => ({ record: (event: string) => events.push(event) }));
  const step = async (expected: string) => {
    await host.started();
    assert.deepEqual(f.failures(), []);
    assert.equal(events.at(-1), expected);
  };
  await step("first:a");
  replace(first, body("edited"));
  await step("edited:a");
  replace(join(dep, "package.json"), '{"main":"b.js"}');
  await step("edited:b");
  rmSync(entry);
  symlinkSync(second, entry);
  await step("second:b");
  assert.equal(events.length, 4);
});

test("checks file URLs, package aliases, links out and the post-build input identity", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const escaped = join(f.outside, "escaped.js");
  writeFileSync(escaped, "export const value = 'escaped';");
  const helper = join(f.root, "helper.js");
  const entry = join(f.dir, "main.ts");
  const modules = join(f.root, "node_modules");
  const pkg = join(modules, "helper-package");
  const local = join(f.root, "local-package");
  const external = join(f.outside, "package");
  for (const path of [modules, local, external]) mkdirSync(path);
  for (const path of [local, external]) {
    writeFileSync(join(path, "package.json"), '{"main":"index.js"}');
    writeFileSync(join(path, "index.js"), `export const from = ${JSON.stringify(path === local ? "local" : "outside")};`);
  }
  symlinkSync(local, pkg);
  const events: string[] = [];
  let swap = false;
  const host = f.host(() => {
    if (swap) {
      swap = false;
      rmSync(helper);
      symlinkSync(escaped, helper);
    }
    return { record: (event: string) => events.push(event) };
  });
  writeFileSync(helper, "export const value = 'safe';");
  writeFileSync(join(f.root, "tsconfig.json"), '{"compilerOptions":{"paths":{"helper-package":["./helper.js"],"ko:app/data":["./helper.js"]}}}');
  writeFileSync(entry, `${record}
    import { from } from 'helper-package';
    import { value } from ${JSON.stringify(pathToFileURL(helper).href)};
    ${starting("record(from + ':' + value)")}
  `);
  await host.started();
  assert.deepEqual(events, ["local:safe"]);
  rmSync(pkg);
  symlinkSync(external, pkg);
  await host.started();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events, ["local:safe", "outside:safe"]);
  replace(join(external, "index.js"), "export const from = 'changed';");
  swap = true;
  await host.started();
  assert.equal(events.length, 2);
  assert.match(failed(f.failures())[0], /changed/);
  await host.started();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events.slice(2), ["changed:escaped"]);
});

test("a changed external services directory closes services and cannot be restored by changing the link back", async t => {
  const f = await fixture(t, true);
  const events: string[] = [];
  const host = f.host(() => ({ record: (event: string) => events.push(event) }));
  writeFileSync(join(f.outside, "main.ts"), `${record} ${starting("record('start'); return () => record('close');")}`);
  await host.started();
  rmSync(f.dir);
  symlinkSync(f.root, f.dir);
  await host.started();
  assert.deepEqual(events, ["start", "close"]);
  assert.equal(f.failures().length, 1);
  assert.match(failed(f.failures())[0], /Start the dashboard again/);
  rmSync(f.dir);
  symlinkSync(f.outside, f.dir);
  await host.started();
  assert.deepEqual(events, ["start", "close"]);
});

test("replacement at the project path revokes the grant", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const host = f.host(() => ({ record: (event: string) => events.push(event) }));
  const source = `${record} ${starting("record('start'); return () => record('close');")}`;
  writeFileSync(join(f.dir, "main.ts"), source);
  await host.started();
  renameSync(f.root, `${f.root}.old`);
  mkdirSync(f.dir, { recursive: true });
  writeFileSync(join(f.dir, "main.ts"), source);
  await host.started();
  assert.deepEqual(events, ["start", "close"]);
  assert.equal(f.failures().length, 1);
  assert.match(failed(f.failures())[0], /Project directory changed/);
});

test("shutdown aborts pending startup, disposes clients and closes a late result without reporting it", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const began = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const events: string[] = [];
  const host = f.host(({ signal, onDispose }) => ({
    async wait() {
      onDispose(() => { assert(signal.aborted); events.push("dispose"); });
      began.resolve();
      await gate.promise;
    },
    record(event: string) { events.push(event); closed.resolve(); },
  }), { timeoutMs: 500 });
  writeFileSync(join(f.dir, "main.js"), `${record}
    import { wait } from 'ko:app/data';
    export default service('main', { async start() { await wait(); return () => record('late close'); } });
  `);
  await host.scan();
  await began.promise;
  await host.close();
  gate.resolve();
  await closed.promise;
  await host.scan();
  assert.deepEqual(events, ["dispose", "late close"]);
  assert.deepEqual(f.failures(), []);
});

test("startup failure and timeout both dispose the acquired clients", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const hung = Promise.withResolvers<void>();
  const disposed = Promise.withResolvers<void>();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = f.host(({ signal, onDispose }) => ({
    acquire(name: string) {
      onDispose(() => { assert(signal.aborted); events.push(name); if (name === "broken") disposed.resolve(); });
      if (name === "stalled") hung.resolve();
    },
  }), { startMs: 250 });
  for (const [name, body] of [["broken", "throw Error('startup failed');"], ["stalled", "await new Promise(() => {});"]]) {
    writeFileSync(join(f.dir, `${name}.ts`), `
      import { acquire, service } from 'ko:app/data';
      export default service('${name}', { async start() { acquire(${JSON.stringify(name)}); ${body} } });
    `);
  }
  const started = host.started();
  await Promise.all([hung.promise, disposed.promise]);
  t.mock.timers.tick(250);
  await started;
  assert.deepEqual(events.sort(), ["broken", "stalled"]);
  const stalled = "Start the dashboard again. start(): did not end in 0.25 seconds.";
  assert.deepEqual(failed(f.failures()), ["start(): startup failed", stalled]);
  for (const name of ["broken", "stalled"]) {
    replace(join(f.dir, `${name}.ts`), `import { acquire, service } from 'ko:app/data'; ${starting("acquire('" + name + " again')", name)}`);
  }
  await host.started();
  assert.deepEqual(failed(f.failures()), [stalled]);
  assert.deepEqual(events, ["broken", "stalled"]);
  await host.close();
  assert.deepEqual(events, ["broken", "stalled", "broken again"]);
});

test("a close timeout quarantines both the original entry and its canonical target", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const closing = Promise.withResolvers<void>();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = f.host(({ onDispose }) => ({
    record(event: string) { events.push(event); onDispose(() => { events.push(`dispose:${event}`); }); },
    closing: () => closing.resolve(),
  }), { timeoutMs: 250 });
  const entry = join(f.dir, "service.ts");
  const target = join(f.root, "work.ts");
  symlinkSync(target, entry);
  writeFileSync(target, `${record} import { closing } from "ko:app/data";
    ${starting("record('start'); return () => { closing(); return new Promise(() => {}); };")}`);
  await host.started();
  replace(target, `${record} ${starting("record('canonical retry')")}`);
  rmSync(entry);
  symlinkSync(target, join(f.dir, "alias.ts"));
  writeFileSync(entry, `${record} ${starting("record('logical retry')")}`);
  writeFileSync(join(f.dir, "unrelated.ts"), `${record} ${starting("record('unrelated')")}`);
  const started = host.started();
  await closing.promise;
  t.mock.timers.tick(250);
  await started;
  assert.deepEqual(events, ["start", "dispose:start", "unrelated"]);
  assert.deepEqual(failed(f.failures()), ["Start the dashboard again. Service close timed out."]);
  await host.started();
  assert.deepEqual(events, ["start", "dispose:start", "unrelated"]);
});

test("dynamic imports use the injected SDK and checked builtin require", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const host = f.host(() => ({ record: (event: string) => events.push(event) }));
  writeFileSync(join(f.dir, "main.ts"), `import { service } from 'ko:app/data';
  export default service('main', { async start() {
    const { record } = await import('ko:app/data');
    const { basename } = await import('node:path');
    record(basename('/sdk/loaded'));
  } });`);
  await host.started();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events, ["loaded"]);
});

test("package manifest changes reload imports whose entry symlinks leave the package", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const modules = join(f.root, "node_modules");
  const pkg = join(f.root, "lib", "package");
  const first = join(f.root, "first.js");
  const second = join(f.root, "second.js");
  const manifest = join(pkg, "package.json");
  mkdirSync(modules);
  mkdirSync(pkg, { recursive: true });
  symlinkSync(pkg, join(modules, "helper-package"));
  writeFileSync(first, "export const value = 'first';");
  writeFileSync(second, "export const value = 'second';");
  symlinkSync(first, join(pkg, "one.js"));
  symlinkSync(second, join(pkg, "two.js"));
  writeFileSync(manifest, '{"main":"one.js"}');
  writeFileSync(join(f.dir, "main.ts"), `${record} import { value } from 'helper-package'; ${starting("record(value)")}`);
  const events: string[] = [];
  const host = f.host(() => ({ record: (event: string) => events.push(event) }));
  await host.started();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events, ["first"]);
  replace(manifest, '{"main":"two.js"}');
  await host.started();
  assert.deepEqual(f.failures(), []);
  replace(manifest, '{"main":"two.js","exports":"./one.js"}');
  await host.started();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events, ["first", "second", "first"]);
});

test("a throwing error proxy cannot prevent scope cleanup or hide the exact entry path", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const path = join(f.dir, "bad\tentry.ts");
  const events: string[] = [];
  const host = f.host(({ onDispose }) => ({
    acquire() { onDispose(() => { events.push("disposed"); }); },
    record: (event: string) => events.push(event),
  }));
  writeFileSync(path, `
    import { acquire, service } from 'ko:app/data';
    export default service('main', { start() {
      acquire();
      throw new Proxy({}, { get() { throw Error('getter'); }, getPrototypeOf() { throw Error('prototype'); } });
    } });
  `);
  await host.started();
  assert.deepEqual(events, ["disposed"]);
  assert.deepEqual(f.failures(), [{ kind: "failed", path, error: "start(): Unknown error." }]);
  replace(path, `${record} ${starting("record('recovered')")}`);
  await host.started();
  assert.deepEqual(events, ["disposed", "recovered"]);
  assert.deepEqual(f.failures(), []);
});

test("replacement waits for cleanup of a pending SDK acquisition registered in advance", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const path = join(f.dir, "service.ts");
  const events: string[] = [];
  const release = Promise.withResolvers<void>();
  const disposal = Promise.withResolvers<void>();
  const host = f.host(({ onDispose, signal }) => ({
    record: (event: string) => events.push(event),
    acquire() {
      onDispose(async () => {
        disposal.resolve();
        await acquisition;
        events.push("disposed");
      });
      const acquisition = release.promise.then(() => {
        assert(signal.aborted);
        assert.throws(() => onDispose(() => assert.fail("late registration ran")), { name: "AbortError" });
        events.push("acquired");
      });
      return acquisition;
    },
  }));
  writeFileSync(path, `import { acquire, service } from 'ko:app/data'; ${starting("void acquire()")}`);
  await host.started();
  replace(path, `${record} ${starting("record('replacement')")}`);
  const scan = host.scan();
  await Promise.race([disposal.promise, scan.then(() => assert.fail("Cleanup did not start."))]);
  assert.deepEqual(events, []);
  release.resolve();
  await scan;
  await host.idle();
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events, ["acquired", "disposed", "replacement"]);
});

test("a slow connection does not hold the scan, shows its step and stops without quarantine", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const began = Promise.withResolvers<void>();
  const other = Promise.withResolvers<void>();
  let hold = true;
  const host = f.host(() => ({ record: (event: string) => { events.push(event); if (event === "other") other.resolve(); } }), {
    progressMs: 0,
    connect(name, { onDispose }) {
      if (name !== "slow" || !hold) return fakeService();
      onDispose(() => { events.push("disposed"); });
      began.resolve();
      return new Promise<object>(() => {});
    },
  });
  const path = join(f.dir, "slow.ts");
  writeFileSync(path, `${record} ${starting("record('slow')", "slow")}`);
  writeFileSync(join(f.dir, "other.ts"), `${record} ${starting("record('other')", "other")}`);
  await host.scan();
  await Promise.all([began.promise, other.promise]);
  await host.scan();
  assert.deepEqual(f.failures().find(row => row.path === path), { kind: "starting", path, step: "Connect" });
  hold = false;
  replace(path, `${record} ${starting("record('replacement')", "slow")}`);
  await host.started();
  assert.deepEqual(events, ["other", "disposed", "replacement"]);
  assert.deepEqual(f.failures(), []);
});

test("an edit aborts a running start() and runs its late cleanup before the replacement", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const began = Promise.withResolvers<void>();
  const host = f.host(() => ({ record: (event: string) => { events.push(event); began.resolve(); } }));
  const path = join(f.dir, "main.ts");
  writeFileSync(path, `${record} export default service('main', { async start(self, signal) {
    record('start');
    await new Promise(resolve => signal.addEventListener('abort', resolve));
    return () => record('cleanup');
  } });`);
  await host.scan();
  await began.promise;
  replace(path, `${record} ${starting("record('replacement')")}`);
  await host.started();
  assert.deepEqual(events, ["start", "cleanup", "replacement"]);
  assert.deepEqual(f.failures(), []);
});

test("a start() which ignores its stop is quarantined", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const began = Promise.withResolvers<void>();
  const host = f.host(() => ({ record: () => began.resolve() }), { timeoutMs: 500 });
  const path = join(f.dir, "main.ts");
  writeFileSync(path, `${record} export default service('main', { async start() { record(); await new Promise(() => {}); } });`);
  await host.scan();
  await began.promise;
  replace(path, `${record} ${starting("")}`);
  await host.started();
  assert.deepEqual(failed(f.failures()), ["Start the dashboard again. start(): did not end after the service stopped."]);
});

test("tables, tools and start() of a definition run in order, and each error names its part", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: unknown[] = [];
  const members: string[] = [];
  const host = f.host(() => ({ record: (keys: string[]) => members.push(...keys) }), {
    connect: name => fakeService({
      define: async (table: string, _schema: unknown, options: object) => {
        if (table === "Bad") throw new Error("Index indexes[0]: \"x\" is not a field of the table.");
        events.push([name, table, JSON.parse(JSON.stringify(options))]);
      },
      register: async (tools: object) => { events.push([...Object.keys(tools)]); },
      tables: async () => { events.push("tables"); return []; },
      describeTable: async (table: string) => { events.push(table); return { name: table, owner: { id: "", name }, schema: { type: "object", properties: {}, required: [], additionalProperties: false } }; },
      ready: async () => { events.push("ready"); },
    }),
  });
  writeFileSync(join(f.dir, "a.ts"), `${record} import { table, tool } from 'ko:app/data';
    const run = tool({ description: '', input: { type: 'object' }, output: { type: 'null' }, async run() { return null; } });
    export default service('a', {
      tables: [table('One', {}), table('Two', { x: { type: 'string' } }, { unique: [['x']] })],
      tools: { run },
      async start(self) { record(Object.keys(self)); await self.tables(); await self.describeTable('a.One'); },
    });`);
  await host.started();
  assert.deepEqual(events, [["a", "One", {}], ["a", "Two", { unique: [["x"]] }], ["run"], "tables", "a.One", "ready"]);
  assert.deepEqual(members.sort(), ["call", "changed", "client", "describe", "describeTable", "execute", "executeBatch", "identity", "listServices", "search", "tables", "transact", "watch"]);
  events.length = 0;
  for (const [name, body] of [
    ["b", "tables: [table('Bad', {})]"],
    ["c", "tools: { add: {} }"],
    ["d", "tabels: {}"],
    ["e", "start() { return 1; }"],
    ["f", "start: 1"],
    ["g", "tables: [table('Todo', {}, { indexs: [] })]"],
    ["h", "tables: { Todo: { schema: { type: 'object' }, indexes: [] } }"],
    ["i", "tables: [table('Todo', {}, { indexes: [['x']] })]"],
    ["j", "tables: [table('Todo', {}, { unique: 'id' })]"],
  ]) writeFileSync(join(f.dir, `${name}.ts`), `${record} import { table } from 'ko:app/data'; export default service('${name}', { ${body} });`);
  await host.started();
  assert.deepEqual(failed(f.failures()), [
    'Table "Bad": Index indexes[0]: "x" is not a field of the table.',
    'Tool "add": Use tool() to define it.',
    'Service "d": Unknown option "tabels".',
    "Expected start() to return a cleanup function or nothing.",
    'Service "f": Expected start to be a function.',
    'Table "Todo": Unknown option "indexs".',
    'Service "h": Expected tables to be a list of table(name, fields, options).',
    'Table "Todo": Index indexes[0]: "x" is not a field of the table.',
    'Table "Todo": Option "unique" must be a list of indexes.',
  ]);
  // "e" registers its empty list before its start() fails.
  assert.deepEqual(events, [[]]);
});

test("errors keep their text, show source positions and hide the secrets of the host", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const grant = "a".repeat(64);
  const credential = "c".repeat(64);
  const other = "d".repeat(64);
  const host = f.host(() => ({}), {
    secrets: [grant],
    connect(_name, _scope, { onSecret }) { onSecret(credential); return fakeService(); },
  });
  writeFileSync(join(f.dir, "main.ts"), `import { service } from 'ko:app/data';
type Unused = { value: string };
export default service('main', { start() {
  throw new Error('${grant} ${credential} ${other}\\nsec\\u200bond');
} });
`);
  await host.started();
  const [row] = f.failures();
  assert(row.kind === "failed");
  assert.equal(row.error, `start(): [redacted] [redacted] ${other} sec ond`);
  assert.match(row.stack!, /\(\.koapp\/services\/main\.ts:4:\d+\)/);
  assert.equal(row.stack!.includes(grant) || row.stack!.includes(credential) || row.stack!.includes(f.root), false);
});

test("an uncaught error names the service whose work threw it", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const caught = Promise.withResolvers<unknown>();
  const host = f.host(() => ({
    record: (error: unknown) => caught.resolve(host.fatal(error)),
  }));
  const path = join(f.dir, "main.ts");
  writeFileSync(path, `${record} export default service('main', { start() { setTimeout(() => record('boom'), 0); } });`);
  await host.started();
  assert.deepEqual(await caught.promise, { kind: "failed", path, error: "Uncaught error, all services stopped: boom" });
  assert.equal(host.fatal("outside").path, f.dir);
});

const gone = (controller: AbortController) => controller.abort(new Error("Service broker disconnected."));
const lostRow = "Connection lost: Service broker disconnected. The service starts again.";

test("a lost connection cleans up, shows why and starts again after a doubling wait", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const links: AbortController[] = [];
  let time = 0;
  const host = f.host(() => ({ record: (event: string) => events.push(event) }), {
    now: () => time,
    progressMs: Infinity,
    connect() {
      const link = new AbortController();
      links.push(link);
      return fakeService({ signal: link.signal });
    },
  });
  writeFileSync(join(f.dir, "main.ts"), `${record} ${starting("record('start'); return () => record('cleanup');")}`);
  await host.started();
  async function lose(wait: number) {
    const count = links.length;
    gone(links.at(-1)!);
    await host.idle();
    assert.deepEqual(failed(f.failures()), [lostRow]);
    assert.equal(events.at(-1), "cleanup");
    time += wait - 1;
    await host.started();
    assert.equal(links.length, count);
    time += 1;
    await host.started();
    assert.equal(links.length, count + 1);
    assert.deepEqual(f.failures(), []);
  }
  for (const wait of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) await lose(wait);
  time += 60_000;
  await lose(1000);
});

test("a connection which ends during the start gives its reason and starts again; own errors do not", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  let time = 0;
  const counts = { define: 0, start: 0, connect: 0, own: 0 };
  const host = f.host(() => ({ record: () => {} }), {
    now: () => time,
    progressMs: Infinity,
    connect(name) {
      const link = new AbortController();
      const count = ++counts[name as keyof typeof counts];
      if (name === "connect" && count === 1) throw new Error("Service broker disconnected.");
      return fakeService({
        signal: link.signal,
        define: async () => {
          if (name === "own") throw new Error("bad index");
          if (name === "define" && count === 1) { gone(link); throw new DOMException("aborted", "AbortError"); }
        },
        ready: async () => {
          if (name === "start" && count === 1) { gone(link); link.signal.throwIfAborted(); }
        },
      });
    },
  });
  for (const name of Object.keys(counts)) {
    writeFileSync(join(f.dir, `${name}.ts`), `${record} import { table } from 'ko:app/data'; export default service('${name}', { tables: [table('T', {})] });`);
  }
  await host.started();
  assert.deepEqual(failed(f.failures()), [
    "Service broker disconnected.", lostRow, 'Table "T": bad index', lostRow,
  ]);
  time += 1000;
  await host.started();
  assert.deepEqual(counts, { define: 2, start: 2, connect: 2, own: 1 });
  assert.deepEqual(failed(f.failures()), ['Table "T": bad index']);
});

test("a definition conflict keeps the connection, and its end starts the service again", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const links: AbortController[] = [];
  const events: string[] = [];
  let time = 0, conflicts = 2;
  const host = f.host(() => ({ record: (event: string) => events.push(event) }), {
    now: () => time,
    progressMs: Infinity,
    connect(_name, { onDispose }) {
      const link = new AbortController();
      links.push(link);
      onDispose(() => { events.push("dispose"); });
      return fakeService({
        signal: link.signal,
        define: async () => {
          if (conflicts > 0) { conflicts--; throw Object.assign(new Error("Table: it differs"), { kind: "conflict" }); }
        },
        ready: async () => { events.push("ready"); },
      });
    },
  });
  const path = join(f.dir, "main.ts");
  writeFileSync(path, `${record} import { table } from 'ko:app/data';
    export default service('main', { tables: [table('T', {})], start() { record('start'); } });`);
  const row = [{ kind: "failed" as const, path, error: 'Table "T": it differs' }];
  const errors = () => readFileSync(join(f.root, ".koapp/logs/services.log"), "utf8").split(" error ").length - 1;
  const rows = () => f.failures().map(({ kind, path }) => ({ kind, path }));
  await host.started();
  time += 60_000;
  await host.started();
  assert.equal(links.length, 1);
  assert.deepEqual(events, []);
  assert.deepEqual(rows(), [{ kind: "failed", path }]);
  assert.deepEqual(failed(f.failures()), [row[0]!.error]);
  for (const count of [2, 3]) {
    gone(links.at(-1)!);
    await host.idle();
    assert.equal(events.at(-1), "dispose");
    time += 1000;
    await host.started();
    assert.equal(links.length, count);
  }
  assert.deepEqual(f.failures(), []);
  assert.deepEqual(events, ["dispose", "dispose", "start", "ready"]);
  await host.close();
  assert.equal(errors(), 1);
});

test("a conflict from start() or from the tools is an error like any other", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const conflict = () => Object.assign(new Error("taken"), { kind: "conflict" });
  const host = f.host(() => ({ conflict: () => { throw conflict(); } }), {
    progressMs: Infinity,
    connect(name, { onDispose }) {
      onDispose(() => { events.push(name); });
      return fakeService({ register: async () => { if (name === "tools") throw conflict(); } });
    },
  });
  writeFileSync(join(f.dir, "start.ts"), `import { service, conflict } from 'ko:app/data';
    export default service('start', { start() { conflict(); } });`);
  writeFileSync(join(f.dir, "tools.ts"), `import { service } from 'ko:app/data'; export default service('tools', {});`);
  await host.started();
  assert.deepEqual(failed(f.failures()), ["start(): taken", "Tools: taken"]);
  assert.deepEqual(events.sort(), ["start", "tools"]);
});

test("an edit and a stop end a service which holds a definition conflict", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const host = f.host(() => ({}), {
    progressMs: Infinity,
    connect(_name, { onDispose }) {
      onDispose(() => { events.push("dispose"); });
      return fakeService({ define: async () => { throw Object.assign(new Error("differs"), { kind: "conflict" }); } });
    },
  });
  const path = join(f.dir, "main.ts");
  const source = "import { service, table } from 'ko:app/data'; export default service('main', { tables: [table('T', {})] });";
  writeFileSync(path, source);
  await host.started();
  assert.deepEqual(events, []);
  replace(path, `${source} // changed`);
  await host.started();
  assert.deepEqual(events, ["dispose"]);
  await host.close();
  assert.deepEqual(events, ["dispose", "dispose"]);
});

test("a start() whose connection ends gets the short limit: it starts again, or it is quarantined", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const links = new Map<string, AbortController>();
  const began = new Map([["ends", Promise.withResolvers<void>()], ["stays", Promise.withResolvers<void>()]]);
  const starts: string[] = [];
  let time = 0;
  // True for the first start of a service.
  const firstStart = (name: string) => { began.get(name)!.resolve(); return !starts.includes(name) && starts.push(name) > 0; };
  const host = f.host(() => ({ record: firstStart }), {
    now: () => time,
    progressMs: Infinity,
    timeoutMs: 500,
    connect(name) {
      const link = new AbortController();
      links.set(name, link);
      return fakeService({ signal: link.signal });
    },
  });
  for (const [name, after] of [["ends", "await new Promise(resolve => signal.addEventListener('abort', resolve));"],
    ["stays", "await new Promise(() => {});"]]) {
    writeFileSync(join(f.dir, `${name}.ts`), `${record} export default service('${name}', { async start(self, signal) {
      if (record('${name}')) ${after} } });`);
  }
  await host.scan();
  await Promise.all([...began.values()].map(gate => gate.promise));
  for (const link of links.values()) gone(link);
  await host.idle();
  assert.deepEqual(failed(f.failures()), [
    lostRow, "Start the dashboard again. start(): did not end after its connection ended.",
  ]);
  const first = links.get("ends");
  time += 1000;
  await host.scan();
  await host.idle();
  assert.notEqual(links.get("ends"), first);
  assert.deepEqual(failed(f.failures()), ["Start the dashboard again. start(): did not end after its connection ended."]);
});

test("a cleanup which throws or rejects has ended: an edit and a restart go on", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  let link = new AbortController();
  let time = 0;
  const host = f.host(({ onDispose }) => ({
    record: (event: string) => { events.push(event); onDispose(() => { events.push("disposed"); }); },
  }), {
    now: () => time,
    progressMs: Infinity,
    connect() {
      link = new AbortController();
      return fakeService({ signal: link.signal });
    },
  });
  const path = join(f.dir, "main.ts");
  writeFileSync(path, `${record} ${starting("record('thrown'); return () => { throw new Error('no'); };")}`);
  await host.started();
  replace(path, `${record} ${starting("record('rejected'); return async () => { throw new Error('no'); };")}`);
  await host.started();
  assert.deepEqual(failed(f.failures()), []);
  gone(link);
  await host.idle();
  assert.deepEqual(failed(f.failures()), [lostRow]);
  time += 1000;
  await host.started();
  assert.deepEqual(failed(f.failures()), []);
  // A throwing cleanup at the stop of the host fails the stop, so none is left to run there.
  rmSync(path);
  await host.started();
  assert.deepEqual(events, ["thrown", "disposed", "rejected", "disposed", "rejected", "disposed"]);
});

test("the step of a row is cleaned like an error", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const began = Promise.withResolvers<void>();
  const secret = "e".repeat(40);
  const host = f.host(() => ({}), {
    progressMs: 0, secrets: [secret],
    connect: () => fakeService({ define: () => { began.resolve(); return new Promise<void>(() => {}); } }),
  });
  writeFileSync(join(f.dir, "main.ts"), `import { service, table } from 'ko:app/data';
    export default service('main', { tables: [table('t_${secret}', {})] });`);
  await host.scan();
  await began.promise;
  await host.scan();
  assert.deepEqual(failed(f.failures()), ['Define table "t_[redacted]"']);
});

test("start() which throws a value without text", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const host = f.host(() => ({}));
  writeFileSync(join(f.dir, "a.ts"), `import { service } from 'ko:app/data'; export default service('a', { start() { throw { code: 1 }; } });`);
  writeFileSync(join(f.dir, "b.ts"), `import { service } from 'ko:app/data'; export default service('b', { start() { throw ""; } });`);
  await host.started();
  assert.deepEqual(failed(f.failures()), ["start(): Unknown error.", "start(): Unknown error."]);
});

const logged = (root: string) => readFileSync(join(root, ".koapp/logs/services.log"), "utf8").trimStart().replace(/^\S+ /gm, "");

test("the log holds what a service and its host did, and writing it restarts nothing", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const secret = "e".repeat(64);
  const events: string[] = [];
  const host = f.host(() => ({ record: (event: string) => events.push(event) }), { secrets: [secret] });
  // The service imports a file beside the log and .gitignore.
  writeFileSync(join(f.root, ".koapp/helper.ts"), "export const word = 'helped';");
  writeFileSync(join(f.dir, "main.ts"), `import { record, service } from 'ko:app/data';
    import own, { warn } from 'node:console';
    import { word } from '../helper.ts';
    console.log('loading', require('console') === console, own === console);
    export default service('main', { start() {
      record('start');
      console.log(word, '${secret}');
      warn('named');
      return () => { throw new Error('at the end'); };
    } });`);
  await host.started();
  writeFileSync(join(f.root, ".koapp/logs/other"), "");
  await host.started();
  assert.deepEqual(events, ["start"]);
  rmSync(join(f.dir, "main.ts"));
  await host.started();
  const text = logged(f.root);
  assert.equal(text.split("\n    ")[0], [
    "info main.ts -  start", "info main.ts -  loading true true", "info main.ts main  helped [redacted]",
    "warn main.ts main  named", "info main.ts main  ready", "info main.ts main  stop", "error main.ts main  cleanup: at the end",
  ].join("\n"));
  // The head of the stack would repeat the message.
  assert.match(text, /cleanup: at the end\n        at .*\.koapp\/services\/main\.ts:\d+:\d+/);
  assert.match(readFileSync(join(f.root, ".koapp/.gitignore"), "utf8"), /^\/db\n/);
});

test("a refused log gives one row and leaves the services as they are", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  writeFileSync(join(f.root, ".koapp/logs"), "");
  const events: string[] = [];
  const host = f.host(() => ({ record: (event: string) => events.push(event) }));
  writeFileSync(join(f.dir, "main.ts"), `${record} ${starting("console.log('x'); record('start')")}`);
  await host.started();
  await host.started();
  assert.deepEqual(events, ["start"]);
  assert.deepEqual(failed(f.failures()), ["Service log is off: .koapp/logs is not a directory."]);
});

test("console output shows the positions of the source files", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const host = f.host(() => ({}));
  writeFileSync(join(f.root, ".koapp/helper.ts"), "\n\nexport const make = () => new Error('imported');");
  writeFileSync(join(f.dir, "main.ts"), `import { service } from 'ko:app/data';
    import { make } from '../helper.ts';
    export default service('main', { start() {
      console.error(new Error('x'));
      console.trace('here');
      console.error(make());
    } });`);
  await host.started();
  const text = logged(f.root);
  assert.match(text, /error main\.ts main  Error: x\n {4} +at .*\(\.koapp\/services\/main\.ts:4:\d+\)/);
  assert.match(text, /error main\.ts main  Trace: here\n {4} +at .*\(\.koapp\/services\/main\.ts:5:\d+\)/);
  assert.match(text, /error main\.ts main  Error: imported\n {4} +at .*\(\.koapp\/helper\.ts:3:\d+\)/);
});

test("an entry of the host repeats no message, and keeps a head which says more", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const host = f.host(() => ({}));
  writeFileSync(join(f.dir, "a.ts"), `import { service } from 'ko:app/data'; export default service('a', { start() { throw new TypeError('boom'); } });`);
  writeFileSync(join(f.dir, "b.ts"), `import { service } from 'ko:app/data';
    export default service('b', { start() { const e = new Error('short'); e.stack = 'more to say\\n    at x'; throw e; } });`);
  await host.started();
  const text = logged(f.root);
  assert.match(text, /a\.ts a  start\(\): boom\n {4} {4}at /);
  assert.match(text, /b\.ts b  start\(\): short\n {4}more to say\n {4} {4}at x/);
});

test("close() ends while a service goes on printing", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  let on = true;
  t.after(() => { on = false; });
  const began = Promise.withResolvers<void>();
  const host = f.host(() => ({ more: () => on, began: () => began.resolve() }));
  writeFileSync(join(f.dir, "main.ts"), `import { service, more, began } from 'ko:app/data';
    export default service('main', { start() {
      const print = () => { if (more()) { console.log('again'); setImmediate(print); } };
      print();
      began();
    } });`);
  await host.scan();
  await began.promise;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise((_, reject) => { timer = setTimeout(() => { on = false; reject(new Error("close() did not end.")); }, 2000); });
  try { await Promise.race([host.close(), late]); }
  finally { clearTimeout(timer); }
  assert.match(logged(f.root), /main\.ts main  again/);
});

test("the old name of the data module is an error with its place", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const host = f.host(() => ({}));
  writeFileSync(join(f.dir, "main.ts"), "\nimport { service } from 'ko:app/tools'; export default service('main');");
  await host.started();
  assert.deepEqual(failed(f.failures()), ['Build failed: .koapp/services/main.ts:2:25: "ko:app/tools" is now "ko:app/data".']);
});

/** A service whose tables have rows which go nowhere. */
function sourced(signal: AbortSignal = new AbortController().signal) {
  const fake = fakeService({ signal });
  tableRows.set(fake, () => ({ rows: {} as Rows<unknown>, started: async () => {} }));
  return fake;
}

const withSource = (start: string, serviceStart = "") => `${record} import { table } from 'ko:app/data';
  export default service('main', { tables: [table('T', {}, { source: { ${start} } })]${serviceStart} });`;

test("a source which waits holds back neither readiness nor start(), and the stop ends it", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const host = f.host(() => ({ record: (event: string) => events.push(event) }), { connect: () => sourced() });
  writeFileSync(join(f.dir, "main.ts"), withSource(
    `async start(_rows, signal) { record('source'); await new Promise(resolve => signal.addEventListener('abort', resolve)); record('ended'); }`,
    `, start() { record('start'); return () => record('cleanup'); }`));
  await host.scan();
  while (!events.includes("start")) await new Promise(setImmediate);
  await host.close();
  assert.deepEqual(events, ["source", "start", "ended", "cleanup"]);
});

test("the stop waits for a running write()", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const done = Promise.withResolvers<void>();
  let write: ((work: () => Promise<void>) => Promise<void>) | undefined;
  const fake = fakeService({ signal: new AbortController().signal });
  tableRows.set(fake, table => {
    write = table.track;
    return { rows: {} as Rows<unknown>, started: async () => {} };
  });
  const host = f.host(() => ({ record: (event: string) => events.push(event) }), { connect: () => fake });
  writeFileSync(join(f.dir, "main.ts"), withSource(`start() { record('source'); }`, `, start() { return () => record('cleanup'); }`));
  await host.scan();
  while (!events.includes("source")) await new Promise(setImmediate);
  await host.idle();
  const written = write!(async () => { await done.promise; events.push("written"); });
  const closed = host.close();
  await new Promise(setImmediate);
  await assert.rejects(write!(async () => { events.push("late"); }), { message: "The service stops." });
  done.resolve();
  await Promise.all([written, closed]);
  assert.deepEqual(events, ["source", "written", "cleanup"]);
});

for (const [name, source] of [
  ["rejects after readiness", `async start() { record('source'); await new Promise(setImmediate); await new Promise(setImmediate); throw new Error('no network'); }`],
  ["throws at once", `start() { record('source'); throw new Error('no network'); }`],
] as const) {
  test(`a source which ${name} stops its service once and starts it again`, async t => {
    const f = await fixture(t);
    mkdirSync(f.dir);
    const events: string[] = [];
    let time = 0;
    const host = f.host(() => ({ record: (event: string) => events.push(event) }), {
      now: () => time, progressMs: Infinity,
      connect: (_name, { onDispose }) => { onDispose(() => { events.push("dispose"); }); return sourced(); },
    });
    writeFileSync(join(f.dir, "main.ts"), withSource(source));
    const round = async () => {
      await host.started();
      while (events.at(-1) !== "dispose") await new Promise(setImmediate);
      await host.idle();
      assert.deepEqual(failed(f.failures()), ['Table "T" source: no network']);
    };
    await round();
    for (const wait of [1000, 2000]) {
      const count = events.length;
      time += wait - 1;
      await host.started();
      assert.equal(events.length, count);
      time += 1;
      await round();
    }
    assert.deepEqual(events, ["source", "dispose", "source", "dispose", "source", "dispose"]);
  });
}

test("a source which does not end keeps its service stopped", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const host = f.host(() => ({ record: (event: string) => events.push(event) }), {
    timeoutMs: 200, connect: () => sourced(),
  });
  const path = join(f.dir, "main.ts");
  writeFileSync(path, withSource(`start() { record('source'); return new Promise(() => {}); }`,
    `, start() { return () => record('cleanup'); }`));
  await host.started();
  rmSync(path);
  await host.started();
  assert.deepEqual(events, ["source", "cleanup"]);
  assert.deepEqual(failed(f.failures()), ['Start the dashboard again. Table "T" source: did not end after the service stopped.']);
});

test("a write() which does not end keeps its service stopped", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  let write: ((work: () => Promise<void>) => Promise<void>) | undefined;
  const fake = fakeService({ signal: new AbortController().signal });
  tableRows.set(fake, table => {
    write = table.track;
    return { rows: {} as Rows<unknown>, started: async () => {} };
  });
  const host = f.host(() => ({ record: (event: string) => events.push(event) }), { timeoutMs: 200, connect: () => fake });
  const path = join(f.dir, "main.ts");
  writeFileSync(path, withSource(`start() { record('source'); }`, `, start() { return () => record('cleanup'); }`));
  await host.started();
  void write!(() => new Promise(() => {}));
  rmSync(path);
  await host.started();
  assert.deepEqual(events, ["source", "cleanup"]);
  assert.deepEqual(failed(f.failures()), ['Start the dashboard again. Table "T" write: did not end after the service stopped.']);
});

test("a source which throws while start() waits cleans up once and starts again once", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  let time = 0;
  const host = f.host(() => ({ record: (event: string) => events.push(event) }), {
    now: () => time, progressMs: Infinity,
    connect: (_name, { onDispose }) => { onDispose(() => { events.push("dispose"); }); return sourced(); },
  });
  writeFileSync(join(f.dir, "main.ts"), withSource(
    `async start() { await new Promise(setImmediate); throw new Error('no network'); }`,
    `, async start(_service, signal) { record('start'); await new Promise(resolve => signal.addEventListener('abort', resolve)); return () => record('cleanup'); }`));
  const round = async () => {
    await host.started();
    while (!events.includes("dispose")) await new Promise(setImmediate);
    await host.idle();
    assert.deepEqual(events.splice(0), ["start", "cleanup", "dispose"]);
    assert.deepEqual(failed(f.failures()), ['Table "T" source: no network']);
  };
  await round();
  time += 1000;
  await round();
});

test("a stop gives a hanging start() and a hanging source one limit together", async t => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  const events: string[] = [];
  const host = f.host(() => ({ record: (event: string) => events.push(event) }), {
    timeoutMs: 1000, progressMs: Infinity,
    connect: (_name, { onDispose }) => { onDispose(() => { events.push("dispose"); }); return sourced(); },
  });
  writeFileSync(join(f.dir, "main.ts"), withSource(`start() { return new Promise(() => {}); }`,
    `, start() { record('start'); return new Promise(() => {}); }`));
  await host.scan();
  while (!events.includes("start")) await new Promise(setImmediate);
  const from = performance.now();
  await host.close();
  assert.ok(performance.now() - from < 1900);
  assert.deepEqual(events, ["start", "dispose"]);
});
