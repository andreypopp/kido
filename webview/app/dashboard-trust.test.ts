import assert from "node:assert/strict";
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
    stateHome, interactive: true, rootBirthNs: String(statSync(root, { bigint: true }).birthtimeNs),
    handoff: t.mock.fn(async () => {}),
  };
  const run = (...answers: string[]) => authorize(root, {
    ...terminal,
    async ask(prompt) { prompts.push(prompt); return answers.shift(); },
  });
  return { base, root, app, services, stateHome, store, prompts, run, terminal };
}

const cancel = { type: "cancelled" };

test("cancel, incomplete consent and Once leave no state or project files", async t => {
  const { base, root, terminal, run } = fixture(t);
  for (const answer of ["", " ", "yes", "a\no", "cancel"]) assert.deepEqual(await run(answer), cancel);
  assert.deepEqual(await run(), cancel);
  assert.deepEqual(await authorize(root, { ...terminal, async ask() { throw new Error("EOF"); } }), cancel);
  assert.equal(terminal.handoff.mock.callCount(), 0);
  assert.equal((await run("Once")).type, "approved");
  assert.equal(terminal.handoff.mock.callCount(), 1);
  assert.deepEqual(await run(), cancel);
  assert.deepEqual(readdirSync(root), []);
  assert.deepEqual(readdirSync(base), ["project"]);
});

test("Always remembers the canonical directory, not its name or its contents", async t => {
  const { base, root, terminal, store, run, prompts } = fixture(t);
  const alias = join(base, "alias");
  symlinkSync(root, alias);
  let shown = "";
  const approved = await authorize(alias, { ...terminal, async ask(prompt) { shown = prompt; return "Always"; } });
  assert.ok(shown.includes(root));
  const stat = statSync(root, { bigint: true });
  assert.deepEqual(approved, { type: "approved", root, device: String(stat.dev), inode: String(stat.ino) });
  assert.equal(statSync(store).mode & 0o777, 0o700);
  assert.equal(statSync(join(store, readdirSync(store)[0])).mode & 0o777, 0o600);
  writeFileSync(join(root, "changed.ts"), "throw Error()");
  assert.deepEqual(await run(), approved);
  assert.deepEqual(prompts, []);
  assert.deepEqual(await authorize(root, { ...terminal, interactive: false, async ask() { return "o"; } }), cancel);
  renameSync(root, join(base, "old"));
  mkdirSync(root);
  assert.deepEqual(await run(), cancel);
  assert.equal(prompts.length, 1);
  assert.equal(approved.type, "approved");
  assert.throws(() => checkProject(approved), /changed/);
});

test("without a verified creation time, Once works but Always cannot save or reuse trust", async t => {
  const { root, terminal, run, base } = fixture(t);
  const edge = { ...terminal, rootBirthNs: undefined };
  let shown = "";
  assert.deepEqual(await authorize(root, { ...edge, async ask(prompt) { shown = prompt; return "a"; } }), cancel);
  assert.match(shown, /Always is unavailable/);
  assert.deepEqual(readdirSync(base), ["project"]);
  assert.equal((await run("always")).type, "approved");
  for (const rootBirthNs of [undefined, "0", "invalid", String(BigInt(terminal.rootBirthNs) + 1n)]) {
    assert.deepEqual(await authorize(root, { ...terminal, rootBirthNs, async ask() { return ""; } }), cancel);
  }
  assert.equal((await authorize(root, { ...edge, async ask() { return "o"; } })).type, "approved");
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
        return "always";
      },
    }), /Project directory changed/);
  }
  assert.ok(!readdirSync(base).includes("state"));
});

test("the prompt quotes hostile directory names and names each consequence", async t => {
  const { base, root, terminal } = fixture(t);
  const hostile = join(base, 'a"\n\x1b[2J\u009b\u202e');
  renameSync(root, hostile);
  let shown = "";
  await authorize(hostile, { ...terminal, async ask(prompt) { shown = prompt; return ""; } });
  assert.ok(shown.includes('a\\"\\n\\u001b[2J\\u009b\\u202e'));
  assert.doesNotMatch(shown, /[^ -~\n]/);
  assert.match(shown, /your user.*future edits.*Pages, apps and agents.*unrestricted read and write.*transactions.*tools/s);
});

test("a malformed, shared or redirected record cannot grant trust", async t => {
  const { run, store, base } = fixture(t);
  assert.equal((await run("a")).type, "approved");
  const record = join(store, readdirSync(store)[0]);
  const bytes = readFileSync(record);
  writeFileSync(record, Buffer.alloc(bytes.length));
  assert.deepEqual(await run(), cancel);
  assert.equal((await run("a")).type, "approved");
  assert.deepEqual(readFileSync(record), bytes);
  chmodSync(record, 0o644);
  assert.deepEqual(await run(), cancel);
  await assert.rejects(run("a"), /select Once/);
  chmodSync(record, 0o600);
  const copy = join(base, "copy");
  linkSync(record, copy);
  assert.deepEqual(await run(), cancel);
  unlinkSync(record);
  symlinkSync(copy, record);
  assert.deepEqual(await run(), cancel);
  await assert.rejects(run("a"), /select Once/);
  assert.equal((await run("o")).type, "approved");
});

test("the state path cannot cross the project, a writable parent or a symlink", async t => {
  const { base, run, root, store, stateHome, terminal } = fixture(t);
  assert.equal((await run("a")).type, "approved");
  for (const path of [store, join(stateHome, "koapp"), stateHome]) {
    chmodSync(path, 0o777);
    assert.deepEqual(await run(), cancel);
    chmodSync(path, 0o700);
    const moved = join(root, "moved");
    renameSync(path, moved);
    symlinkSync(moved, path);
    assert.deepEqual(await run(), cancel);
    await assert.rejects(run("a"), /select Once/);
    unlinkSync(path);
    renameSync(moved, path);
  }
  renameSync(stateHome, join(base, "old"));
  for (const stateHome of [root, join(root, "state"), "relative"]) {
    const edge = { ...terminal, stateHome, async ask() { return "a"; } };
    await assert.rejects(authorize(root, edge), /select Once/);
    assert.equal((await authorize(root, { ...edge, async ask() { return "o"; } })).type, "approved");
  }
  assert.deepEqual(readdirSync(root), []);
});

test("remembered projects still reject redirected data and dangling services", async t => {
  const { base, app, services, run } = fixture(t);
  const approved = await run("a");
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
  const project = await run("o");
  assert.equal(project.type, "approved");
  assert.equal(servicePath(project, entry), file);
  assert.equal(servicePath(project, services), services);
  unlinkSync(entry);
  symlinkSync(join(sibling, "local.ts"), entry);
  assert.throws(() => servicePath(project, entry), /outside/);
  assert.throws(() => servicePath(project, join(sibling, "local.ts")), /outside/);
  renameSync(services, join(root, "old"));
  symlinkSync(sibling, services);
  assert.throws(() => servicePath(project, file), /changed/);
});

test("only fresh consent permits the external services subtree, even with Always", async t => {
  const { root, app, services, prompts, run } = fixture(t);
  mkdirSync(app);
  const target = root + "-services\n";
  mkdirSync(target);
  symlinkSync(target, services);
  const file = join(target, "entry.ts");
  writeFileSync(file, "");
  assert.deepEqual(await run("a", "a"), cancel);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].includes(JSON.stringify(target)));
  const approved = await run("a", "once");
  assert.equal(approved.type, "approved");
  assert.equal(approved.external?.root, target);
  assert.equal(servicePath(approved, join(services, "entry.ts")), file);
  assert.deepEqual(await run(), cancel);
  assert.deepEqual(await run("o"), approved);
  assert.equal(prompts.length, 6);
  mkdirSync(target + "other");
  assert.throws(() => servicePath(approved, target + "other"), /outside/);
  renameSync(target, target + "old");
  mkdirSync(target);
  assert.throws(() => checkProject(approved), /changed/);
  unlinkSync(services);
  assert.throws(() => checkProject(approved), /changed/);
});

test("external consent cannot follow a move during the prompt", async t => {
  const { app, services, base, run, root, terminal } = fixture(t);
  assert.equal((await run("a")).type, "approved");
  mkdirSync(app);
  symlinkSync(base, services);
  await assert.rejects(authorize(root, {
    ...terminal,
    async ask() {
      unlinkSync(services);
      symlinkSync(root, services);
      return "once";
    },
  }), /Service directory changed/);
  unlinkSync(services);
  symlinkSync(base, services);
  await assert.rejects(authorize(root, {
    ...terminal,
    async ask() {
      symlinkSync(base, join(app, "db-wal"));
      return "once";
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
    async ask() {
      pin = opened.mock.calls.find(call => call.arguments[0] === target)?.result;
      return "once";
    },
    async handoff(project) {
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
