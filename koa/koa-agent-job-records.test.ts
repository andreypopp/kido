import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { makeFixture, selfPane, startSession, pollUntil, gatedCommand, processGone, captureStatusRecords, getRows, jobId, liveRegistry, backgroundJob, liveJobs } from "./koa-agent-fixture.ts";

test("a refused ending stays pending until the next drain accepts it once", async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const sink = s.channel.host.extension;
    assert.ok(sink);
    const original = sink.jobNotice.bind(sink);
    let release: (() => void) | undefined;
    let attempted = false;
    sink.jobNotice = (_text, _details, outcome) => {
      attempted = true;
      release = () => outcome("refused");
    };
    const id = jobId(await s.tool("async_bash").execute("a", { topic: '00000000', command: "echo done", name: "retry" }));
    await pollUntil(() => attempted);
    assert.ok(release);
    release();
    const job = backgroundJob(id);
    assert.ok(job.state.type === "ended");
    assert.equal(job.state.announced, "pending", "a refused notice must remain unannounced");
    assert.equal(s.messages.length, 0);
    sink.jobNotice = original;
    liveJobs().drain();
    liveJobs().drain();
    await pollUntil(() => s.messages.length === 1);
    assert.match(s.messages[0]?.message.content ?? "", /job "retry"/);
    liveJobs().drain();
    assert.equal(s.messages.length, 1);
  } finally { await fx.restore(); }
});

test("the registry exit handler stops only owned jobs", async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const gate = join(fx.dir, "gate");
    await s.tool("async_bash").execute("a", { topic: '00000000', command: gatedCommand(gate), name: "live" });
    await pollUntil(async () => !(await processGone(gate)));
    liveRegistry().exit();
    await pollUntil(() => processGone(gate));
  } finally { await fx.restore(); }
});

test("service snapshots stay idle, text is bounded, and synthetic jobs must be registered", async (t) => {
  captureStatusRecords(t);
  const fx = makeFixture();
  const reports = () => fx.posts(`/panes/${process.env.KO_PANE}/status`);
  const latest = (id: string) => getRows(reports().at(-1), "records").find(record => typeof record.id === "string" && record.id.endsWith(`/j/${id}`));
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const id = jobId(await s.tool("async_bash").execute("s", { topic: '00000000', command: gatedCommand(join(fx.dir, "service")), name: "server", service: true }));
    await pollUntil(() => latest(id)?.state === "idle");
    const job = backgroundJob(id), registry = liveRegistry();
    assert.ok(registry.owner);
    const encoded = { ...job, id: "encoded", command: "a:b;\n\x1b\x9b λ", mode: { ...job.mode, name: "a:b;\tλ" } };
    const bounded = { ...job, id: "bounded", command: "λ".repeat(1100), mode: { ...job.mode, name: "λ".repeat(100) } };
    registry.jobs.set(encoded.id, encoded); registry.jobs.set(bounded.id, bounded);
    registry.owner.onStart(encoded); registry.owner.onStart(bounded);
    await s.channel.host.records.drain();
    assert.equal(latest("encoded")?.title, "a:b; λ");
    assert.equal(latest("encoded")?.msg, undefined);
    assert.equal(latest("bounded")?.title, "λ".repeat(96));
    assert.equal(latest("bounded")?.msg, "λ".repeat(1024));
    assert.equal(latest(id)?.state, "idle");
    registry.jobs.delete(encoded.id); registry.jobs.delete(bounded.id);
  } finally { await fx.restore(); }
});
