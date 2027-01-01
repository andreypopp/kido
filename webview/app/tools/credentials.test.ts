import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import fs, { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { credential } from "./credentials.ts";

const database = "00000000-0000-4000-8000-000000000001";
const otherDatabase = "00000000-0000-4000-8000-000000000002";
const name = "notes:Exact";
const service = { id: "00000000-0000-4000-8000-000000000003", name };
const secret = "ab".repeat(32);
const pending = { version: 1, state: "pending", database, name, secret };

async function scratch(t: TestContext) {
  const stateHome = await mkdtemp(join(await realpath("/tmp"), "koapp-credentials-"));
  t.after(() => rm(stateHome, { recursive: true, force: true }));
  const store = join(stateHome, "koapp", "credentials");
  const key = join(store, "afcc88cb83874ac9ace6da8e1ede553bfa24f2bfac126a4096f8daa86021bf58");
  return { stateHome, database, name, store, key, record: join(key, "record") };
}

const unexpectedEnroll = async (): Promise<never> => assert.fail("unexpected enrollment");

test("durable pending precedes enrollment, and saved credentials bind database and exact name", async t => {
  const input = await scratch(t);
  await chmod(input.stateHome, 0o777);
  const first = await credential({ ...input, enroll: async (actualName, actualSecret) => {
    assert.equal(actualName, name);
    assert.match(actualSecret, /^[0-9a-f]{64}$/);
    assert.deepEqual(JSON.parse(await readFile(input.record, "utf8")), { ...pending, secret: actualSecret });
    assert.equal((await stat(input.record)).mode & 0o777, 0o600);
    return service;
  } });
  const otherDb = await credential({ ...input, database: otherDatabase, enroll: async () => service });
  const otherName = await credential({ ...input, name: "notes:exact", enroll: async name => ({ ...service, name }) });
  assert.equal(new Set([first.secret, otherDb.secret, otherName.secret]).size, 3);
  assert.deepEqual(await credential({ ...input, enroll: unexpectedEnroll }), first);
});

test("explicit attempts reuse pending after failures or invalid replies", async t => {
  const input = await scratch(t);
  const controller = new AbortController();
  let captured: string | undefined;
  let calls = 0;
  const failures = [
    { message: /lost reply/, reply: () => { throw new Error("lost reply"); } },
    { message: /conflict/, reply: () => { throw new Error("conflict"); } },
    { message: /aborted/, signal: controller.signal, reply: () => {
      controller.abort();
      controller.signal.throwIfAborted();
      return service;
    } },
    { message: /enrollment identity/, reply: () => ({ ...service, name: "wrong" }) },
    { message: /enrollment identity/, reply: () => ({ ...service, id: database.toUpperCase().replace(/.$/, "A") }) },
  ];
  for (const [index, failure] of failures.entries()) {
    await assert.rejects(credential({ ...input, signal: failure.signal, enroll: async (_name, secret, signal) => {
      calls++;
      captured ??= secret;
      assert.equal(secret, captured);
      assert.equal(signal, failure.signal);
      return failure.reply();
    } }), failure.message);
    assert.equal(calls, index + 1);
    assert.deepEqual(await readdir(input.key), ["record"]);
  }
  assert.deepEqual(await credential({ ...input, enroll: async () => service }), { service, secret: captured });
});

test("pending dispatch syncs the published directory chain before contacting the broker", async t => {
  const input = await scratch(t);
  await mkdir(input.key, { recursive: true, mode: 0o700 });
  await writeFile(input.record, JSON.stringify(pending), { mode: 0o600 });
  const chain = [input.key];
  while (dirname(chain.at(-1)!) !== chain.at(-1)) chain.push(dirname(chain.at(-1)!));
  const synced: string[] = [];
  const { open } = fs;
  let fail = true;
  t.mock.method(fs, "open", async (path: string, flags: number | string, mode?: number) => {
    const fd = await open(path, flags, mode);
    if (typeof flags === "number" && (flags & constants.O_DIRECTORY)) {
      const sync = fd.sync.bind(fd);
      t.mock.method(fd, "sync", async () => {
        synced.push(path);
        if (fail && path === input.stateHome) throw Object.assign(new Error(secret), { code: "EINVAL" });
        await sync();
      });
    }
    return fd;
  });
  await assert.rejects(credential({ ...input, enroll: unexpectedEnroll }), {
    message: "Cannot use the private service credential store",
  });
  assert.deepEqual(synced, chain.slice(0, chain.indexOf(input.stateHome) + 1));
  assert.deepEqual(JSON.parse(await readFile(input.record, "utf8")), pending);
  fail = false;
  synced.length = 0;
  await credential({ ...input, enroll: async (_name, attemptSecret) => {
    assert.deepEqual(synced, chain);
    assert.equal(attemptSecret, secret);
    return service;
  } });
  synced.length = 0;
  assert.deepEqual(await credential({ ...input, enroll: unexpectedEnroll }), { service, secret });
  assert.deepEqual(synced, [input.key]);
});

test("abort during a fresh lookup propagates the cancellation reason", async t => {
  const input = await scratch(t);
  const controller = new AbortController();
  const attempt = credential({ ...input, signal: controller.signal, enroll: unexpectedEnroll });
  const reason = new Error("stop startup");
  controller.abort(reason);
  await assert.rejects(attempt, error => error === reason);
  assert.deepEqual(await readdir(input.store), []);
});

test("abort prevents dispatch but permits saving a verified reply", async t => {
  const input = await scratch(t);
  const controller = new AbortController();
  await assert.rejects(credential({ ...input, signal: controller.signal, enroll: async () => {
    controller.abort();
    return service;
  } }), /aborted/);
  const saved = await credential({ ...input, enroll: unexpectedEnroll });
  assert.deepEqual(saved.service, service);
  await assert.rejects(credential({ ...input, signal: controller.signal, enroll: unexpectedEnroll }), /aborted/);
});

test("contenders publish once, converge on a single secret and cannot replace a saved identity", { timeout: 5000 }, async t => {
  const input = await scratch(t);
  const arrived = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  const secrets: string[] = [];
  const attempts = [service, service, { ...service, id: otherDatabase }].map((reply, index) =>
    credential({ ...input, enroll: async (_name, secret) => {
      const record = JSON.parse(await readFile(input.record, "utf8"));
      assert.deepEqual(record, { ...pending, secret });
      secrets.push(secret);
      if (secrets.length === 3) arrived.resolve();
      await arrived.promise;
      if (index === 2) await late.promise;
      return reply;
    } }));
  const loser = assert.rejects(attempts[2], /private service credential store/);
  try {
    const [first, second] = await Promise.all(attempts.slice(0, 2));
    assert.deepEqual(secrets, [first.secret, first.secret, first.secret]);
    assert.deepEqual(second, first);
    assert.deepEqual(await credential({ ...input, enroll: unexpectedEnroll }), first);
  } finally { late.resolve(); }
  await loser;
  assert.deepEqual(await readdir(input.key).then(entries => entries.sort()), ["record", "saved"]);
  assert.deepEqual(await readdir(input.store), [input.key.split("/").at(-1)]);
  assert.deepEqual((await credential({ ...input, enroll: unexpectedEnroll })).service, service);
});

test("replacement during enrollment cannot receive a saved identity", async t => {
  const input = await scratch(t);
  await assert.rejects(credential({ ...input, enroll: async () => {
    const old = join(input.key, "old");
    await rename(input.record, old);
    await writeFile(input.record, await readFile(old), { mode: 0o600 });
    return service;
  } }), /private service credential store/);
  assert.deepEqual((await readdir(input.key)).sort(), ["old", "record"]);
});

test("invalid bindings do not write state", async t => {
  const input = await scratch(t);
  for (const [db, requested] of [["invalid", name], [database, "NOTES"]]) {
    await assert.rejects(credential({ ...input, database: db, name: requested, enroll: unexpectedEnroll }), /binding/);
  }
  assert.deepEqual(await readdir(input.stateHome), []);
});

test("unsafe records fail closed without clobbering or disclosing state", { timeout: 5000 }, async t => {
  for (const kind of ["missing", "malformed", "wrong-database", "wrong-name", "unknown-field", "oversized", "utf8",
    "symlink", "hardlink", "fifo", "file-mode", "parent-mode", "redirect", "non-directory", "saved-mismatch"]) {
    await t.test(kind, async t => {
      const input = await scratch(t);
      await mkdir(input.key, { recursive: true, mode: 0o700 });
      const external = join(input.stateHome, "external");
      const fixture = (value: unknown) => writeFile(input.record, JSON.stringify(value), { mode: 0o600 });
      switch (kind) {
        case "missing": break;
        case "malformed": await writeFile(input.record, `{${secret}`, { mode: 0o600 }); break;
        case "wrong-database": await fixture({ ...pending, database: otherDatabase }); break;
        case "wrong-name": await fixture({ ...pending, name: "notes:exact" }); break;
        case "unknown-field": await fixture({ ...pending, extra: true }); break;
        case "oversized": await writeFile(input.record, "x".repeat(4097), { mode: 0o600 }); break;
        case "utf8": await writeFile(input.record, Buffer.from([255]), { mode: 0o600 }); break;
        case "symlink":
        case "hardlink":
          await writeFile(external, JSON.stringify(pending), { mode: 0o600 });
          await (kind === "symlink" ? symlink : link)(external, input.record);
          break;
        case "fifo": execFileSync("mkfifo", ["-m", "600", input.record], { timeout: 1000 }); break;
        case "file-mode": await fixture(pending); await chmod(input.record, 0o640); break;
        case "parent-mode": await fixture(pending); await chmod(input.store, 0o770); break;
        case "redirect":
          await fixture(pending);
          await rename(input.store, external);
          await symlink(external, input.store);
          break;
        case "non-directory": await rm(input.key, { recursive: true }); await writeFile(input.key, secret); break;
        case "saved-mismatch": {
          await fixture(pending);
          const saved = join(input.key, "saved");
          await mkdir(saved, { mode: 0o700 });
          await writeFile(join(saved, "record"), JSON.stringify({ ...pending, state: "saved", service, secret: "cd".repeat(32) }), { mode: 0o600 });
          break;
        }
      }
      function snapshot() {
        return Promise.all([
          readdir(input.store),
          kind === "non-directory" ? readFile(input.key) : readdir(input.key),
          ["missing", "fifo", "non-directory"].includes(kind) ? undefined : readFile(input.record),
        ]);
      }
      const before = await snapshot();
      await assert.rejects(credential({ ...input, enroll: unexpectedEnroll }), {
        message: "Cannot use the private service credential store",
      });
      assert.deepEqual(await snapshot(), before);
    });
  }
});
