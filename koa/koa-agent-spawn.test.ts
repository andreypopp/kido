import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hook, ToolTask } from "@earendil-works/pi-durable";
import { parentSession, refusal } from "../.pi/extensions/no-git-writes/policy.ts";
import { agentFixture, at, get, getStr, pollUntil, selfPane, text, type Bind } from "./koa-agent-fixture.ts";
import type { Agent } from "./koa-agents.ts";
import { call, open } from "./koa-tree-fixture.ts";

test("a toplevel spawn is one POST with the session and neither parent nor close nor edge, and records no child", async t => {
  const s = await agentFixture(t, { panes: [selfPane({ session: "session_3" })] });
  const reply = text(await s.run(s.root, "spawn_agent", { topic: "work", name: "peer", task: "go", toplevel: true }));
  const [body] = s.fx.posts("/panes");
  assert.ok(body);
  assert.equal(s.fx.posts("/panes").length, 1);
  assert.deepEqual({ session: body.session, parent: body.parent, close: body.close, env: body.env }, { session: "session_3", parent: undefined, close: undefined, env: undefined });
  const session = getStr(body.vars, "koa.session"), model = `${s.root.session?.model?.provider}/${s.root.session?.model?.id}:${s.root.session?.thinking}`;
  assert.match(session, /^[0-9a-f]{32}$/);
  assert.deepEqual(body.command, { type: "koa", start: { type: "new", session_id: session }, name: "peer", model, browser: false });
  assert.equal(get(body.vars, "koa.task", "text"), "go");
  assert.match(reply, /independent peer; no report or ending notice$/);
  assert.equal(s.tree.all().length, 1);
  assert.deepEqual(await s.data(s.root, "koa.agent"), []);
  await s.run(s.root, "spawn_agent", { topic: "work", name: "copy", task: "go", toplevel: true, fork: true });
  const copy = at(s.fx.posts("/panes"), 1);
  assert.deepEqual(copy.command, { type: "koa", start: { type: "fork", session: s.root.file, session_id: getStr(copy.vars, "koa.session") }, name: "copy", model, browser: false });
});

test("a file that is no session returns a tool error for resume and child revival", async t => {
  const s = await agentFixture(t), kid = await s.spawn("kid", "the task", "done"), { id, file } = kid;
  assert.ok(file);
  await pollUntil(async () => (await s.data(s.root, "koa.report")).length === 1);
  await s.run(s.root, "stop_agent", { agent: "kid" });
  writeFileSync(file, "{}");
  assert.match(text(await s.run(s.root, "spawn_agent", { topic: "work", name: "kid", task: "", resume_from: id })), /^could not spawn agent: /);
  assert.match(text(await s.run(s.root, "message_agent", { to: "kid", message: "continue" })), /^could not message kid: /);
  assert.equal(readFileSync(file, "utf8"), "{}");
  assert.equal(s.tree.all().length, 1);
});

test("the root delivers a task from another session as a message with its sender header, once, and an unreadable layout leaves the variable", async t => {
  const task = { text: "please look", id: "task-1", from: { session: "stranger-session", name: "stranger", pane: "pane_8" } };
  const s = await agentFixture(t, { panes: [selfPane({ vars: { "koa.task": task } })], env: { KO_FAKE_LAYOUT_FAIL: "1" } });
  await pollUntil(() => s.fx.apiCalls().some(({ path }) => path === "/layout"));
  assert.deepEqual(s.fx.row("pane_1")?.vars?.["koa.task"], task, "a read that failed leaves the variable for the next attempt");
  assert.deepEqual(await s.custom(s.root, "ko-message"), []);
  for (const _ of [1, 2]) {
    await s.reopen("reload", { KO_FAKE_LAYOUT_FAIL: "" });
    await pollUntil(() => s.fx.row("pane_1")?.vars?.["koa.task"] === undefined, 5000, "the variable to go");
    assert.deepEqual((await s.custom(s.root, "ko-message")).map(({ text }) => text), ["message from @stranger (another agent in this session, not the user):\nplease look"]);
    s.fx.setPanes([selfPane({ vars: { "koa.task": task } })]);
  }
});

test("a subagent reads no task variable: its task is its first user message", async t => {
  const task = { text: "not for the child", id: "task-1", from: { session: "boss-session" } };
  const s = await agentFixture(t, { panes: [selfPane({ vars: { "koa.task": { ...task, text: "for the root" } } })] });
  await pollUntil(() => s.fx.row("pane_1")?.vars?.["koa.task"] === undefined, 5000, "the root to read its own task");
  s.fx.setPanes([selfPane({ vars: { "koa.task": task } })]);
  const kid = await s.spawn("kid", "the task", "done");
  await pollUntil(async () => (await s.data(s.root, "koa.report")).length === 1);
  const inputs = (await s.entries(kid)).flatMap(entry => entry.type === "message" && entry.message.role === "user" ? [JSON.stringify(entry.message.content)] : entry.type === "custom_message" ? [entry.customType] : []);
  assert.equal(inputs.length, 1);
  assert.match(at(inputs, 0), /the task/);
  assert.deepEqual(s.fx.row("pane_1")?.vars?.["koa.task"], task);
});

test("a spawn with a bad name or model is refused, and makes no pane and no child", async t => {
  const s = await agentFixture(t), spawn = async (more: { name: string; model?: string }) => text(await s.run(s.root, "spawn_agent", { topic: "work", task: "x", ...more }));
  assert.match(await spawn({ name: "bad/name" }), /^could not spawn agent: refusing agent name "bad\/name"/);
  assert.match(await spawn({ name: "x".repeat(65) }), /^could not spawn agent: refusing agent name .* it is over 64 bytes/);
  assert.match(await spawn({ name: "worker", model: "acme/nonexistent" }), /^could not spawn agent: model "acme\/nonexistent" is not a model of a configured provider/);
  assert.deepEqual(s.fx.posts("/panes"), []);
  assert.deepEqual(await s.data(s.root, "koa.agent"), []);
});

test("a toplevel spawn in a runtime names the runtime, and ko decides where its koa runs", async t => {
  const s = await agentFixture(t);
  for (const [koa, name] of [["host", "routed"], ["runtime", "inside"]] as const) {
    s.fx.setRuntimes({ dev: { paths: [], koa } });
    assert.match(text(await s.run(s.root, "spawn_agent", { topic: "work", name, task: "go", toplevel: true, runtime: "dev" })), /^spawned/);
  }
  assert.deepEqual(s.fx.posts("/panes").map(({ runtime, command }) => [runtime, get(command, "type"), get(command, "name")]), [["dev", "koa", "routed"], ["dev", "koa", "inside"]]);
});

// The policy of this repository on the entries of each agent, as its extension applies it.
const policy: Bind = ({ id, session }) => [{ name: "no-git-writes", hooks: [hook(ToolTask, {
  async beforeTool(call) {
    const block = refusal(call.name, call.arguments, parentSession(await session().store.since(0), id));
    return block === undefined ? undefined : { block };
  },
})] }];

const WAIT_MS = 30_000;

async function repository(t: Parameters<typeof agentFixture>[0]) {
  const s = await agentFixture(t, { plugins: policy });
  const repo = join(s.dir, "repo"), git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: s.dir } }).trim();
  mkdirSync(repo);
  git("init", "-q");
  const commit = (message: string) => call("bash", { command: `cd '${repo}' && git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m ${message}` });
  const results = async (agent: Agent) => (await s.entries(agent)).flatMap(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "bash" ? [text(entry.message)] : []);
  const commits = () => git("log", "--all", "--format=%s");
  // A failure tells a commit that the guard let through from a wait that ran out.
  const guarded = () => assert.doesNotMatch(commits(), /child|again/, "THE GUARD FAILED: a commit of a child was not refused");
  const came = async (agent: Agent, what: string, ready: () => Promise<boolean>) => {
    let event = Promise.withResolvers<boolean>();
    const stop = open(agent).subscribe(() => { event.resolve(true); event = Promise.withResolvers(); });
    const late = AbortSignal.timeout(WAIT_MS), ended = new Promise<boolean>(resolve => { late.addEventListener("abort", () => resolve(false), { once: true }); });
    try {
      for (let next = event.promise; !await ready(); next = event.promise) if (!await Promise.race([next, ended])) {
        guarded();
        throw new Error(`only the wait ran out after ${WAIT_MS} ms, no commit of a child was made: ${what} of ${agent.name || "the root"}`);
      }
    } finally { stop(); }
  };
  const refused = async (agent: Agent, count: number) => {
    await came(agent, `bash result ${count}`, async () => (await results(agent)).length >= count);
    guarded();
    assert.match(at(await results(agent), -1), /No git writes in this repo; the top-level session commits/);
  };
  const edge = async (agent: Agent) => (await s.data(agent, "koa.edge")).at(-1);
  // The control: the root can commit, so a commit of a child would show.
  s.on("root commits", commit("root"));
  await s.say(s.root, "root commits");
  await came(s.root, "the bash result", async () => (await results(s.root)).length === 1);
  assert.equal(commits(), "root", "the control: the root can commit");
  return { s, repo, commit, results, came, refused, edge, guarded };
}

for (const kind of ["fresh", "forked"] as const) test(`a ${kind} child is refused a git commit in its first turn and after a reopen`, async t => {
  const { s, repo, commit, results, came, refused, edge, guarded } = await repository(t);
  s.on("child commits", commit("child"));
  assert.match(text(await s.run(s.root, "spawn_agent", { topic: "work", name: "kid", task: "child commits", cwd: repo, fork: kind === "forked" })), /^spawned kid/);
  const kid = s.agent("kid"), before = kind === "forked" ? 1 : 0;
  await refused(kid, before + 1);
  assert.deepEqual([(await edge(kid))?.owner, (await edge(kid))?.parent], [kid.id, s.root.id]);
  await came(s.root, "the report of kid", async () => (await s.data(s.root, "koa.report")).length > 0);
  await s.idle(kid);
  assert.deepEqual((await s.data(s.root, "koa.report")).map(({ text }) => text), ["ok"]);
  await s.reopen();
  s.on("child tries again", commit("again"));
  await s.say(s.agent("kid"), "child tries again");
  await refused(s.agent("kid"), before + 2);
  assert.equal((await results(s.agent("kid"))).length, before + 2);
  guarded();
});

test("a fork of a child, which has an edge of its own, gets its own edge and is refused a git commit", async t => {
  const { s, repo, commit, refused, edge, guarded } = await repository(t);
  const kid = await s.spawn("kid", "the task", call("spawn_agent", { name: "grandkid", task: "grandchild commits", fork: true, cwd: repo }));
  s.on("grandchild commits", commit("grandchild"));
  await pollUntil(() => s.tree.all().some(({ name, session }) => name === "grandkid" && session), 5000, "the fork");
  const grandkid = s.agent("grandkid");
  await refused(grandkid, 1);
  assert.deepEqual([(await edge(kid))?.owner, (await edge(grandkid))?.owner, (await edge(grandkid))?.parent], [kid.id, grandkid.id, kid.id]);
  guarded();
});
