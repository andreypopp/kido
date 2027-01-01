import assert from "node:assert/strict";
import { test } from "node:test";
import { appRecord, recordWriter } from "./dashboard-records.ts";
import type { AppState, DashboardRow } from "./dashboard-types.ts";

const row = (id: string, state?: AppState, title = id): DashboardRow =>
  ({ app: { kind: "file", id, name: title, description: "", record: `app/${id}`, title }, ...(state && { state }) });

function writer() {
  const writes: any[] = [];
  let answer = Promise.withResolvers<void>();
  const records = recordWriter("project: dashboard", body => {
    writes.push(body);
    return answer.promise;
  });
  /** Ends the write in work and gives it. The writer then starts its next one. */
  async function settle(fail = false) {
    const made = writes.splice(0), work = answer;
    answer = Promise.withResolvers();
    if (fail) work.reject(new Error("refused"));
    else work.resolve();
    await new Promise(setImmediate);
    return made;
  }
  return { records, writes, settle };
}
const record = (id: string, state: string, more: object = {}) => ({ id: `app/${id}`, title: id, selectable: true, state, ...more });
const root = (state: string) => ({ type: "set", id: "", state, title: "project: dashboard" });

test("an app key is 32 hex digits of its ID", () => {
  assert.match(appRecord("a/b c.ts"), /^app\/[0-9a-f]{32}$/);
  assert.notEqual(appRecord("a"), appRecord("b"));
});

test("the writer gives one record for each app and then the root", async () => {
  const { records, settle } = writer();
  records.set([row("a"), row("b", { state: "starting" }), row("c", { state: "failed", reason: "no\nbuild" }), row("d", { state: "undocked" })]);
  assert.deepEqual(await settle(), [
    { type: "replace_subtrees", roots: ["app"], records: [record("a", "idle"), record("b", "working"),
      record("c", "error", { msg: "no build" }), record("d", "idle", { label: "Undocked" })] },
  ]);
  assert.deepEqual(await settle(), [root("working")]);
});

test("one write is in work at a time, the newest state wins, and an equal state writes nothing", async () => {
  const { records, writes, settle } = writer();
  records.set([row("a")]);
  records.set([row("b")]);
  records.set([row("c")]);
  assert.equal(writes.length, 1);
  await settle();
  assert.deepEqual(await settle(), [root("idle")]);
  assert.deepEqual((await settle())[0].records, [record("c", "idle")]);
  await settle();
  records.set([row("c")]);
  assert.deepEqual(writes, []);
});

test("a write which failed is made again at the next set", async () => {
  const { records, writes, settle } = writer();
  records.set([row("a")]);
  await settle(true);
  assert.deepEqual(writes, []);
  records.set([row("a")]);
  assert.equal(writes.length, 1);
});

test("a further failure makes the root idle before the records, so that it counts", async () => {
  const { records, settle } = writer();
  const failed = { state: "failed", reason: "x" } as const;
  const drain = async () => {
    const all = [];
    for (let part = await settle(); part.length; part = await settle()) all.push(...part);
    return all.map(write => write.type === "set" ? write.state : "records");
  };
  records.set([row("a", failed), row("b")]);
  assert.deepEqual(await drain(), ["records", "error"]);
  records.set([row("a", failed), row("b", failed)]);
  assert.deepEqual(await drain(), ["idle", "records", "error"]);
  records.set([row("a"), row("b", failed)]);
  assert.deepEqual(await drain(), ["records", "error"]);
});

test("a stopped writer gives the write in work and writes no more", async () => {
  const { records, writes, settle } = writer();
  records.set([row("a")]);
  const work = records.stop();
  records.set([row("b")]);
  await settle();
  await settle();
  await work;
  assert.equal(writes.length, 0);
});
