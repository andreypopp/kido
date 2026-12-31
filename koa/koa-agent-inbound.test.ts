import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { agentFixture, at, get, hold, pollUntil, text } from "./koa-agent-fixture.ts";
import { call, open } from "./koa-tree-fixture.ts";
import { contentText } from "./text.ts";
import { parseTopicId } from "./records.ts";

const parent = { name: "boss", session: "boss-session", pane: "pane_2" };
const peer = { name: "peer", session: "peer-session", pane: "pane_3" };
const returnTo = { session: "peer-session", pane: "pane_3" };

test("each kind arrives as its own kind of message", async t => {
  const s = await agentFixture(t), extension = s.root.extension;
  assert.ok(extension);
  let ids = 0;
  const receive = (message: Parameters<typeof extension.receive>[0]) => extension.receive(message, `m${++ids}`);
  const users = async () => (await s.entries(s.root)).flatMap(entry => entry.type === "message" && entry.message.role === "user" ? [contentText(entry.message.content)] : []);

  await receive({ kind: "user", text: "typed by a person" });
  await receive({ kind: "message", text: "when you can", relation: "parent", agent: parent });
  await receive({ kind: "message", text: "fyi", relation: "sibling", agent: peer });
  await receive({ kind: "message", text: "ping", relation: "sibling", agent: peer, returnTo });
  await receive({ kind: "message", text: "from a terminal", relation: undefined, agent: { name: "the user" } });
  await receive({ kind: "steer", text: "do X instead", relation: "parent", agent: parent });
  await receive({ kind: "steer", text: "now", relation: "sibling", agent: peer, returnTo, runtime: "dev" });
  await receive({ kind: "notice", text: "heads up", agent: peer });
  await receive({ kind: "system", text: "the user stopped subagent @x" });
  await s.idle(s.root);

  assert.deepEqual(await users(), ["typed by a person", "from a terminal"], "a message with no relation is plain text");
  const messages = await s.custom(s.root, "ko-message");
  assert.deepEqual(messages.map(({ text }) => text), [
    "message from @boss (your parent, who spawned you):\nwhen you can",
    "message from @peer (another agent in this session, not the user):\nfyi",
    "message from @peer (session peer-session in pane_3; another agent in this session, not the user):\nping",
  ]);
  assert.deepEqual(messages.map(({ details }) => get(details, "work")), [true, false, false], "work from the parent is marked");
  assert.deepEqual(get(at(messages, 0).details, "agent"), parent);
  const steers = await s.custom(s.root, "ko-steer");
  assert.deepEqual(steers.map(({ text }) => text), ["boss is redirecting this work: do X instead", "peer (session peer-session in pane_3) (in runtime dev) is redirecting this work: now"]);
  assert.equal(get(at(steers, 0).details, "work"), true);
  const notices = await s.custom(s.root, "ko-notice");
  assert.deepEqual(notices.map(({ text }) => text), ["notice from peer (a subagent or background job's report, not the user):\nheads up", "the user stopped subagent @x"], "a notice with no sender has no header");
  assert.equal(get(at(notices, 0).details, "inbound", "form"), "notice");
  assert.deepEqual(at(notices, 1).details, {}, "its details name no agent, so the page shows a plain notice");
});

test("a steer joins the running turn, a message waits for its end", async t => {
  const s = await agentFixture(t), tool = s.gate("tool"), after = hold("the answer");
  s.on("start", call("bash", { command: `touch '${s.dir}/up'; ${tool.wait}` }));
  s.on("redirecting this work: now", after.step);
  await s.say(s.root, "start");
  await pollUntil(() => existsSync(`${s.dir}/up`));
  await s.root.extension?.receive({ kind: "message", text: "later", relation: "sibling", agent: peer }, "m1");
  await s.root.extension?.receive({ kind: "steer", text: "now", relation: "sibling", agent: peer }, "m2");
  await tool.open();
  await after.entered;
  const kinds = async () => (await s.entries(s.root)).flatMap(entry => entry.type === "custom_message" ? [entry.customType] : []);
  assert.deepEqual(await kinds(), ["ko-steer"]);
  after.open();
  await s.idle(s.root);
  assert.deepEqual(await kinds(), ["ko-steer", "ko-message"]);
});

test("a waiting prompt from ko has a sendId, which puts it in the page's queue, only with a topic; a repeated one runs once", async t => {
  const s = await agentFixture(t), busy = hold("the answer"), topic = parseTopicId("0123456789abcdef");
  assert.ok(topic);
  s.on("start", busy.step);
  await s.say(s.root, "start");
  await busy.entered;
  for (let i = 0; i < 2; i++) {
    await s.root.extension?.receive({ kind: "user", text: "with a topic", topic }, "prompt-1");
    await s.root.extension?.receive({ kind: "user", text: "with no topic" }, "prompt-2");
  }
  assert.deepEqual(open(s.root).queued.map(({ id, sendId }) => [id, sendId]), [["prompt-1", "prompt-1"], ["prompt-2", undefined]]);
  busy.open();
  const users = async () => (await s.entries(s.root)).flatMap(entry => entry.type === "message" && entry.message.role === "user" ? [contentText(entry.message.content)] : []);
  await pollUntil(async () => (await users()).length >= 3);
  await s.idle(s.root);
  assert.deepEqual(await users(), ["start", "with a topic", "with no topic"]);
});

test("a child marks its work in its parent's document: a message of the parent and the user's own text", async t => {
  const s = await agentFixture(t), kid = await s.spawn("kid", "the task"), work = () => s.root.extension?.childState(kid.id)?.work ?? 0;
  await pollUntil(async () => (await s.data(s.root, "koa.report")).length === 1);
  const before = work();
  await kid.extension?.receive({ kind: "message", text: "fyi", relation: "sibling", agent: peer }, "m1");
  await s.idle(kid);
  assert.equal(work(), before);
  await kid.extension?.receive({ kind: "message", text: "more", relation: "parent", agent: parent }, "m2");
  await pollUntil(() => work() === before + 1);
  await s.idle(kid);
  await s.say(kid, "typed in the child's view");
  await pollUntil(() => work() === before + 2);
});

test("an interrupt aborts at once and delivers its text when the turn settles; idle, it delivers at once", async t => {
  const s = await agentFixture(t), turn = hold("never said");
  s.on("start", turn.step);
  await s.say(s.root, "start");
  await turn.entered;
  await s.root.extension?.receive({ kind: "interrupt", text: "new work", relation: "parent", agent: parent }, "m1");
  await s.idle(s.root);
  await s.root.extension?.receive({ kind: "interrupt", text: "more", relation: "parent", agent: parent }, "m2");
  await s.idle(s.root);
  const rows = (await s.entries(s.root)).flatMap(entry => entry.type === "custom_message" ? [contentText(entry.content).split("\n").at(-1)] : entry.type === "message" && entry.message.role === "assistant" ? [entry.message.stopReason] : []);
  assert.deepEqual(rows, ["aborted", "new work", "stop", "more", "stop"]);
});

test("a child that resumes with no task reports nothing at an idle turn", async t => {
  const s = await agentFixture(t, { selection: { type: "new", id: "saved-session" } });
  s.on("old question", "old answer");
  await s.say(s.root, "old question");
  await s.idle(s.root);
  await s.open({ type: "new", id: "self-session" });
  assert.match(text(await s.run(s.root, "spawn_agent", { topic: "work", name: "kid", task: "", resume_from: "saved-session" })), /^spawned kid/);
  const kid = s.agent("kid");
  s.on("fyi", "nothing was asked");
  await kid.extension?.receive({ kind: "notice", text: "fyi", agent: peer }, "m1");
  await s.idle(kid);
  assert.deepEqual(await s.data(s.root, "koa.report"), []);
  s.on("real work", "new answer");
  await s.run(s.root, "message_agent", { to: "kid", message: "real work" });
  await pollUntil(async () => (await s.data(s.root, "koa.report")).length > 0);
  await s.idle(kid);
  assert.deepEqual((await s.data(s.root, "koa.report")).map(({ text }) => text), ["new answer"]);
});

test("resume_from of a saved session with a task reports only the answer of the task", async t => {
  const s = await agentFixture(t, { selection: { type: "new", id: "saved-session" } });
  s.on("old question", "old answer");
  await s.say(s.root, "old question");
  await s.idle(s.root);
  await s.open({ type: "new", id: "self-session" });
  s.on("real work", "new answer");
  await s.run(s.root, "spawn_agent", { topic: "work", name: "kid", task: "real work", resume_from: "saved-session" });
  await pollUntil(async () => (await s.data(s.root, "koa.report")).length > 0);
  await s.idle(s.agent("kid"));
  assert.deepEqual((await s.data(s.root, "koa.report")).map(({ text }) => text), ["new answer"]);
});

test("the files of a prompt with images stay when its submit fails after the commit, and go when nothing was stored", async t => {
  const s = await agentFixture(t), session = open(s.root), submit = session.submit, data = Buffer.from("\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01", "latin1").toString("base64");
  const paths: string[] = [];
  const receive = (id: string) => assert.rejects(Promise.resolve(s.root.extension?.receive({ kind: "user", text: "see", images: [{ data }] }, id)), /submit failed/);
  const named = (input: Parameters<typeof submit>[0]) => { assert.ok(input.type === "user" && Array.isArray(input.attachments)); paths.push(String(get(input.attachments[0], "path"))); };
  session.submit = async input => { named(input); throw Error("submit failed"); };
  await receive("never-stored");
  session.submit = async (input, options) => { named(input); await submit(input, options); throw Error("submit failed"); };
  await receive("stored");
  session.submit = submit;
  assert.deepEqual(paths.map(path => existsSync(path)), [false, true]);
  await s.idle(s.root);
});
