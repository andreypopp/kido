import { test } from "node:test";
import assert from "node:assert/strict";
import { agentFixture, at, failing, hold, pollUntil, type AgentFixture } from "./koa-agent-fixture.ts";
import type { Agent } from "./koa-agents.ts";
import { jobRecord } from "./koa-status.ts";
import { call } from "./koa-tree-fixture.ts";

const reports = async (s: AgentFixture, parent: Agent = s.root) => (await s.data(parent, "koa.report")).map(({ text }) => text);
const told = (s: AgentFixture, ...texts: string[]) => pollUntil(async () => (await reports(s)).length >= texts.length, 5000, `report ${texts.length}: ${texts.at(-1)}`).then(async () => assert.deepEqual(await reports(s), texts));
const job = (name: string, command: string, more: object = {}) => call("async_bash", { name, command, ...more });

test("a child reports completed work only before queued parent input or after settle", async t => {
  const s = await agentFixture(t), own = s.gate("own"), waiting = s.gate("waiting"), never = s.gate("never");
  s.on('job "own"', "first result");
  const kid = await s.spawn("worker", "the task", job("service", never.wait, { service: true }), job("own", own.wait), "I wait");
  await s.idle(kid);
  assert.deepEqual(await reports(s), [], "a live job holds the report");
  await own.open();
  await told(s, "first result");

  const second = hold("second result"), third = hold("follow-up result");
  s.on("next task", second.step);
  s.on("follow up", third.step);
  await s.say(kid, "next task");
  await second.entered;
  await s.run(s.root, "message_agent", { to: "worker", message: "follow up" });
  assert.deepEqual(await reports(s), ["first result"]);
  second.open();
  await third.entered;
  await told(s, "first result", "second result");
  third.open();
  const before = ["first result", "second result", "follow-up result"];
  await told(s, ...before);

  s.on("fyi", "follow-up result");
  await kid.extension?.receive({ kind: "notice", text: "fyi", agent: { name: "peer", session: "peer-session" } }, "fyi");
  await s.idle(kid);
  assert.deepEqual(await reports(s), before, "the same words with no new work are no new report");

  s.on("build it", job("build", never.wait), "build result");
  await s.say(kid, "build it");
  await pollUntil(() => kid.host.jobs.running("build"));
  await s.idle(kid);
  assert.deepEqual(await reports(s), before, "a live non-service job holds the report");
  const stopped = hold("stop result");
  s.on("stop build", call("stop_async_bash", { job: "build" }), stopped.step);
  await s.say(kid, "stop build");
  await stopped.entered;
  before.push("build result");
  await told(s, ...before);
  stopped.open();
  before.push("stop result");
  await told(s, ...before);

  s.on("wait for it", job("waiting", waiting.wait), "");
  s.on('job "waiting"', "job notice result");
  await s.say(kid, "wait for it");
  await pollUntil(() => kid.host.jobs.running("waiting"));
  await s.idle(kid);
  assert.deepEqual(await reports(s), before, "an empty turn with a live job holds the report");
  await waiting.open();
  before.push("job notice result");
  await told(s, ...before);

  s.on("say nothing", "");
  await s.say(kid, "say nothing");
  before.push('subagent "worker" ended its turn with no message');
  await told(s, ...before);

  const page = hold("before page steer"), after = hold("after page steer");
  s.on("page task", page.step);
  s.on("page steer", after.step);
  await s.say(kid, "page task");
  await page.entered;
  await s.say(kid, "page steer", { mode: "steer" });
  page.open();
  await after.entered;
  before.push("before page steer");
  await told(s, ...before);
  after.open();
  before.push("after page steer");
  await told(s, ...before);
});

test("a user close wakes only the job owner, whose new result goes to the parent", async t => {
  const s = await agentFixture(t);
  s.on('job "build"', "cancelled result");
  const kid = await s.spawn("worker", "build it", job("build", s.gate("build").wait), "held result");
  await s.idle(kid);
  const [build] = kid.host.jobs.jobs.values();
  assert.ok(build);
  await s.tree.closeChild(jobRecord(kid, build), build.id);
  await told(s, "cancelled result");
  assert.deepEqual((await s.custom(kid, "ko-notice")).map(({ text }) => text.includes("The user stopped this job.")), [true]);
  assert.deepEqual((await s.custom(s.root, "ko-notice")).map(({ text }) => text.includes("cancelled result")), [true]);
});

test("a child preserves its report before a queued sibling message", async t => {
  const s = await agentFixture(t), first = hold("A");
  s.on("hi there", "B");
  await s.spawn("worker", "the task", first.step);
  const sibling = await s.spawn("sib", "other work", hold("never").step);
  await first.entered;
  await sibling.session?.abort();
  await s.run(sibling, "message_agent", { to: "worker", message: "hi there" });
  first.open();
  const own = async () => (await s.data(s.root, "koa.report")).filter(({ name }) => name === "worker").map(({ text }) => text);
  await pollUntil(async () => (await own()).length === 2, 5000, "both reports");
  assert.deepEqual(await own(), ["A", "B"]);
});

test("a child that owes its own parent a report holds the report until it has reported", async t => {
  const s = await agentFixture(t), below = hold("ok");
  s.on("kid work", below.step);
  s.on("notice from kid", "all done");
  const worker = await s.spawn("worker", "the task", call("spawn_agent", { name: "kid", task: "kid work" }), "waiting");
  await below.entered;
  await s.idle(worker);
  assert.deepEqual(await reports(s), []);
  below.open();
  await told(s, "all done");
});

for (const last of ["same result", ""]) test(`an interim child report holds the parent's report until the final report${last ? "" : " with no text"}`, async t => {
  const s = await agentFixture(t), first = hold("same result"), second = hold(last);
  s.on("kid work", first.step);
  s.on("follow up", second.step);
  s.on("notice from kid", "parent done");
  const worker = await s.spawn("worker", "the task", call("spawn_agent", { name: "kid", task: "kid work" }), call("message_agent", { to: "kid", message: "follow up" }), "waiting");
  await first.entered;
  await s.idle(worker);
  first.open();
  await second.entered;
  await pollUntil(async () => (await reports(s, worker)).length === 1);
  await s.idle(worker);
  assert.deepEqual(await reports(s), [], "the parent must wait while the child's queued work is pending");
  const { id } = s.agent("kid");
  assert.equal(worker.extension?.childState(id)?.owes, true);
  second.open();
  await told(s, "parent done");
  assert.equal(worker.extension?.childState(id)?.owes, false);
  assert.deepEqual(await reports(s, worker), ["same result", last || 'subagent "kid" ended its turn with no message']);
});

test("an error is told once to the parent as a notice; an abort and a stop say nothing", async t => {
  const s = await agentFixture(t), aborted = hold("late"), stopped = hold("late words");
  const notices = async () => (await s.custom(s.root, "ko-notice")).map(({ text }) => text);
  let kid = await s.spawn("worker", "the task", failing("provider down"));
  await pollUntil(async () => (await notices()).length === 1, 5000, "the error notice");
  assert.equal(at(await notices(), 0), "notice from worker (a subagent or background job's report, not the user):\nsubagent stopped on an error: provider down\nmessage it to retry, or stop_agent to end it");
  await s.reopen();
  kid = s.agent("worker");
  assert.equal(kid.view.root.value, "error");
  s.on("abort this", aborted.step);
  await s.say(kid, "abort this");
  await aborted.entered;
  await kid.session?.abort();
  await s.idle(kid);
  await s.reopen();
  kid = s.agent("worker");
  assert.equal(kid.view.root.value, "idle");
  s.on("stop this", stopped.step);
  await s.say(kid, "stop this");
  await stopped.entered;
  assert.match(at((await s.run(s.root, "stop_agent", { agent: "worker" })).content, 0).text ?? "", /^stopped worker/);
  assert.equal((await notices()).length, 1);
  assert.deepEqual(await reports(s), []);
});
