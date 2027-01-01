import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, {
  chmodSync, fstatSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { authorize, checkProject, servicePath } from "./dashboard-trust.ts";

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync("/tmp/koapp-trust-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project");
  mkdirSync(root);
  const app = join(root, ".koapp");
  const services = join(app, "services");
  const stateHome = join(base, "state");
  const store = join(stateHome, "koapp", "trust");
  const prompts: string[] = [];
  const terminal = {
    stateHome, interactive: true, platform: "darwin" as NodeJS.Platform, rootBirthNs: String(statSync(root, { bigint: true }).birthtimeNs),
    handoff: t.mock.fn(async () => {}), notify: t.mock.fn((_text: string) => {}),
  };
  const run = (...answers: string[]) => authorize(root, {
    ...terminal,
    async ask(prompt) { prompts.push(prompt); return answers.shift(); },
  });
  return { base, root, app, services, stateHome, store, prompts, run, terminal };
}

const cancel = { type: "cancelled" };
const unsaved = [["The answer could not be saved. It counts for this start only."]];
const notices = (notify: { mock: { calls: { arguments: unknown[] }[] } }) => notify.mock.calls.map(c => c.arguments);
const identity = (path: string) => {
  const stat = statSync(path, { bigint: true });
  return { root: path, device: String(stat.dev), inode: String(stat.ino) };
};

function external(t: TestContext) {
  const f = fixture(t);
  mkdirSync(f.app);
  const target = f.root + "-services";
  mkdirSync(target);
  symlinkSync(target, f.services);
  return { ...f, target };
}

// Changes what lstat and fstat report for one directory.
function report(t: TestContext, path: string, change: (stat: fs.BigIntStats) => void) {
  const { ino } = statSync(path, { bigint: true });
  for (const name of ["lstatSync", "fstatSync"] as const) {
    const original: any = fs[name];
    t.mock.method(fs, name, (...args: unknown[]) => {
      const stat = original(...args);
      if (stat?.ino === ino) change(stat);
      return stat;
    });
  }
}

test("only y or yes is consent; all else cancels and leaves no state or project files", async t => {
  const { base, root, terminal, run } = fixture(t);
  for (const answer of ["", " ", "n", "no", "o", "a", "once", "always", "y ", "a\ny", "cancel"]) {
    assert.deepEqual(await run(answer), cancel);
  }
  assert.deepEqual(await run(), cancel);
  assert.deepEqual(await authorize(root, { ...terminal, async ask() { throw new Error("EOF"); } }), cancel);
  assert.equal(terminal.handoff.mock.callCount(), 0);
  assert.deepEqual(readdirSync(base), ["project"]);
  for (const answer of ["y", "Y", "yes", "YES"]) {
    rmSync(join(base, "state"), { recursive: true, force: true });
    assert.equal((await run(answer)).type, "approved");
  }
  assert.equal(terminal.handoff.mock.callCount(), 4);
  assert.deepEqual(readdirSync(root), []);
});

test("yes remembers the canonical directory, not its name or its contents", async t => {
  const { base, root, terminal, store, run, prompts } = fixture(t);
  const alias = join(base, "alias");
  symlinkSync(root, alias);
  let shown = "";
  const approved = await authorize(alias, { ...terminal, async ask(prompt) { shown = prompt; return "y"; } });
  assert.equal(shown,
    `Trust this directory? "${root}"\n` +
    "Its services run as programs with your user rights, also after they change.\n" +
    "Yes is remembered for this directory.\n[y] Yes, [n] No (default): ");
  assert.deepEqual(approved, { type: "approved", ...identity(root) });
  assert.equal(statSync(store).mode & 0o777, 0o700);
  assert.equal(statSync(join(store, readdirSync(store)[0])).mode & 0o777, 0o600);
  writeFileSync(join(root, "changed.ts"), "throw Error()");
  assert.deepEqual(await run(), approved);
  assert.deepEqual(prompts, []);
  assert.deepEqual(await authorize(root, { ...terminal, interactive: false, async ask() { return "y"; } }), cancel);
  renameSync(root, join(base, "old"));
  mkdirSync(root);
  const rootBirthNs = String(statSync(root, { bigint: true }).birthtimeNs);
  const asked: string[] = [];
  assert.deepEqual(await authorize(root, {
    ...terminal, rootBirthNs, async ask(prompt) { asked.push(prompt); return "n"; },
  }), cancel);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /Yes is remembered for this directory/);
  assert.equal(approved.type, "approved");
  assert.throws(() => checkProject(approved), /changed/);
});

test("the same inode with another creation time asks again", async t => {
  const { root, terminal, run, prompts } = fixture(t);
  assert.equal((await run("y")).type, "approved");
  report(t, root, stat => { stat.birthtimeNs += 1n; });
  const rootBirthNs = String(BigInt(terminal.rootBirthNs) + 1n);
  assert.deepEqual(await authorize(root, {
    ...terminal, rootBirthNs, async ask(prompt) { prompts.push(prompt); return "n"; },
  }), cancel);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Yes is remembered for this directory/);
});

test("a redirected database refuses before the yes is saved", async t => {
  const { base, app, run } = fixture(t);
  mkdirSync(app);
  symlinkSync(join(base, "missing"), join(app, "db"));
  await assert.rejects(run("y"), /Unsafe .koapp\/db/);
  assert.deepEqual(readdirSync(base), ["project"]);
});

test("a record in the stored form grants the project without a question", async t => {
  const { root, stateHome, store, prompts, run, terminal } = fixture(t);
  const { device, inode } = identity(root);
  const name = `{"root":${JSON.stringify(root)},"device":"${device}","inode":"${inode}"}`;
  for (const dir of [stateHome, join(stateHome, "koapp"), store]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(store, createHash("sha256").update(name).digest("hex")),
    `${name.slice(0, -1)},"birth":"${terminal.rootBirthNs}"}`, { mode: 0o600 });
  assert.equal((await run()).type, "approved");
  assert.deepEqual(prompts, []);
});

test("Linux takes the creation time of Node alone, and a sent one must still agree", async t => {
  const { terminal, root, prompts } = fixture(t);
  const ask = async (prompt: string) => { prompts.push(prompt); return "y"; };
  const linux = { ...terminal, platform: "linux" as const, ask };
  for (const rootBirthNs of ["0", String(BigInt(terminal.rootBirthNs) + 1n)]) {
    await authorize(root, { ...linux, rootBirthNs });
  }
  assert.equal(prompts.length, 2);
  await authorize(root, { ...linux, rootBirthNs: undefined });
  await authorize(root, { ...linux, rootBirthNs: undefined });
  assert.equal(prompts.length, 3);
  assert.match(prompts[2], /Yes is remembered/);
});

test("a project with a world-writable .koapp is accepted", async t => {
  const { run, app } = fixture(t);
  mkdirSync(app);
  chmodSync(app, 0o777);
  assert.equal((await run("y")).type, "approved");
});

test("without a verified creation time, yes counts for this start only", async t => {
  const { terminal, root, base, prompts } = fixture(t);
  for (const rootBirthNs of [undefined, "0", "invalid", String(BigInt(terminal.rootBirthNs) + 1n)]) {
    const edge = { ...terminal, rootBirthNs, async ask(prompt: string) { prompts.push(prompt); return "y"; } };
    assert.equal((await authorize(root, edge)).type, "approved");
  }
  assert.equal(prompts.length, 4);
  assert.equal(prompts[0],
    `Trust this directory? "${root}"\n` +
    "Its services run as programs with your user rights, also after they change.\n" +
    "Yes counts for this start only: the creation time of the directory cannot be verified.\n" +
    "[y] Yes, [n] No (default): ");
  assert.deepEqual(readdirSync(base), ["project"]);
  assert.deepEqual(notices(terminal.notify), []);
});

test("a changed alias or replaced directory invalidates consent", async t => {
  const { base, root, terminal } = fixture(t);
  const alias = join(base, "alias");
  symlinkSync(root, alias);
  for (const path of [alias, root]) {
    await assert.rejects(authorize(path, {
      ...terminal,
      async ask() {
        if (path === alias) {
          unlinkSync(alias);
          symlinkSync(base, alias);
        } else {
          renameSync(root, join(base, "old"));
          mkdirSync(root);
        }
        return "y";
      },
    }), /Project directory changed/);
  }
  assert.ok(!readdirSync(base).includes("state"));
});

test("the prompt quotes hostile directory names", async t => {
  const { base, root, terminal } = fixture(t);
  const hostile = join(base, 'a"\n\x1b[2J\u009b\u202e');
  renameSync(root, hostile);
  let shown = "";
  await authorize(hostile, { ...terminal, async ask(prompt) { shown = prompt; return ""; } });
  assert.ok(shown.includes('a\\"\\n\\u001b[2J\\u009b\\u202e'));
  assert.doesNotMatch(shown, /[^ -~\n]/);
});

test("a malformed, shared or redirected record cannot grant trust", async t => {
  const { run, store, base, terminal } = fixture(t);
  assert.equal((await run("y")).type, "approved");
  const record = join(store, readdirSync(store)[0]);
  const bytes = readFileSync(record);
  writeFileSync(record, Buffer.alloc(bytes.length));
  assert.deepEqual(await run(), cancel);
  assert.equal((await run("y")).type, "approved");
  assert.deepEqual(readFileSync(record), bytes);
  assert.deepEqual(notices(terminal.notify), []);
  chmodSync(record, 0o644);
  assert.deepEqual(await run(), cancel);
  assert.equal((await run("y")).type, "approved");
  assert.deepEqual(notices(terminal.notify), unsaved);
  chmodSync(record, 0o600);
  const copy = join(base, "copy");
  linkSync(record, copy);
  assert.deepEqual(await run(), cancel);
  unlinkSync(record);
  symlinkSync(copy, record);
  assert.deepEqual(await run(), cancel);
  terminal.notify.mock.resetCalls();
  assert.equal((await run("y")).type, "approved");
  assert.deepEqual(notices(terminal.notify), unsaved);
});

test("the state path cannot cross the project, a writable private directory or a symlink", async t => {
  const { base, run, root, store, stateHome, terminal } = fixture(t);
  assert.equal((await run("y")).type, "approved");
  chmodSync(stateHome, 0o777);
  assert.equal((await run()).type, "approved");
  for (const path of [store, join(stateHome, "koapp"), stateHome]) {
    if (path !== stateHome) {
      chmodSync(path, 0o777);
      assert.deepEqual(await run(), cancel);
      chmodSync(path, 0o700);
    }
    const moved = join(root, "moved");
    renameSync(path, moved);
    symlinkSync(moved, path);
    assert.deepEqual(await run(), cancel);
    terminal.notify.mock.resetCalls();
    assert.equal((await run("y")).type, "approved");
    assert.deepEqual(notices(terminal.notify), unsaved);
    unlinkSync(path);
    renameSync(moved, path);
  }
  renameSync(stateHome, join(base, "old"));
  for (const stateHome of [root, join(root, "state"), "relative"]) {
    terminal.notify.mock.resetCalls();
    const edge = { ...terminal, stateHome, async ask() { return "y"; } };
    assert.equal((await authorize(root, edge)).type, "approved");
    assert.deepEqual(notices(terminal.notify), unsaved);
  }
  assert.deepEqual(readdirSync(root), []);
});

test("a changed creation time during the question refuses, and does not continue unsaved", async t => {
  const { root, terminal } = fixture(t);
  let changed = false;
  report(t, root, stat => { if (changed) stat.birthtimeNs += 1n; });
  await assert.rejects(authorize(root, {
    ...terminal,
    async ask() { changed = true; return "y"; },
  }), /Project directory changed/);
  assert.equal(terminal.handoff.mock.callCount(), 0);
  assert.deepEqual(notices(terminal.notify), []);
});

test("remembered projects still reject redirected data and dangling services", async t => {
  const { base, app, services, run } = fixture(t);
  const approved = await run("y");
  assert.equal(approved.type, "approved");
  symlinkSync(base, app);
  await assert.rejects(run(), /local .koapp/);
  assert.throws(() => checkProject(approved), /local .koapp/);
  unlinkSync(app);
  mkdirSync(app);
  for (const name of ["db", "db-wal", "db-shm", "db-journal"]) {
    const path = join(app, name);
    symlinkSync(join(base, "missing"), path);
    await assert.rejects(run(), /Unsafe .koapp\/db/);
    checkProject(approved);
    assert.equal(servicePath(approved, app), app);
    unlinkSync(path);
  }
  symlinkSync(join(base, "missing"), services);
  await assert.rejects(run(), /Cannot resolve/);
  assert.throws(() => checkProject(approved), /Cannot resolve/);
  unlinkSync(services);
  writeFileSync(services, "");
  await assert.rejects(run(), /Expected a directory/);
});

test("a load checks each entry and import, including a retargeted symlink", async t => {
  const { root, services, run } = fixture(t);
  mkdirSync(services, { recursive: true });
  const sibling = root + "-other";
  mkdirSync(sibling);
  const file = join(root, "local.ts");
  const entry = join(services, "service.ts");
  writeFileSync(file, "");
  writeFileSync(join(sibling, "local.ts"), "");
  symlinkSync(file, entry);
  const project = await run("y");
  assert.equal(project.type, "approved");
  assert.equal(servicePath(project, entry), file);
  assert.equal(servicePath(project, services), services);
  unlinkSync(entry);
  symlinkSync(join(sibling, "local.ts"), entry);
  assert.equal(servicePath(project, entry), join(sibling, "local.ts"));
  renameSync(services, join(root, "old"));
  symlinkSync(sibling, services);
  assert.throws(() => servicePath(project, file), /changed/);
});

test("one question covers an external services directory, also after its target changes", async t => {
  const { root, services, store, prompts, run, target } = external(t);
  const file = join(target, "entry.ts");
  writeFileSync(file, "");
  const approved = await run("y");
  assert.equal(prompts.length, 1);
  assert.equal(approved.type, "approved");
  assert.deepEqual(approved.external, identity(target));
  assert.equal(servicePath(approved, join(services, "entry.ts")), file);
  assert.equal(readdirSync(store).length, 1);
  assert.deepEqual(await run(), approved);
  const next = root + "-next";
  mkdirSync(next);
  unlinkSync(services);
  symlinkSync(next, services);
  assert.throws(() => checkProject(approved), /changed/);
  assert.deepEqual(await run(), { ...approved, external: identity(next) });
  assert.equal(prompts.length, 1);
});

test("a database redirected during the question refuses", async t => {
  const { app, base, root, terminal } = fixture(t);
  mkdirSync(app);
  await assert.rejects(authorize(root, {
    ...terminal,
    async ask() {
      symlinkSync(base, join(app, "db-wal"));
      return "y";
    },
  }), /Unsafe .koapp\/db-wal/);
});

test("the external directory stays open from consent until the handoff rejects a replacement", async t => {
  const { root, app, services, terminal } = fixture(t);
  const target = root + "-services";
  mkdirSync(app);
  mkdirSync(target);
  symlinkSync(target, services);
  const opened = t.mock.method(fs, "openSync");
  let pin: number | undefined;
  const original = statSync(target, { bigint: true });
  await assert.rejects(authorize(root, {
    ...terminal, rootBirthNs: undefined,
    async ask() { return "y"; },
    async handoff(project) {
      pin = opened.mock.calls.find(call => call.arguments[0] === target)?.result;
      assert.ok(pin !== undefined);
      assert.equal(project.external?.inode, String(original.ino));
      renameSync(target, target + "-old");
      mkdirSync(target);
      await Promise.resolve();
      assert.equal(fstatSync(pin, { bigint: true }).ino, original.ino);
      checkProject(project);
    },
  }), /Service directory changed/);
  const closed = pin;
  assert.ok(closed !== undefined);
  assert.throws(() => fstatSync(closed), { code: "EBADF" });
});
