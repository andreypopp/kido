import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { resolveTrust } from "./koa-context.ts";
import { agentFixture, pollUntil, text, type AgentFixture } from "./koa-agent-fixture.ts";
import { contentText } from "./text.ts";

const skillPath = join(import.meta.dirname, "skills");

async function systemPrompt(s: AgentFixture): Promise<string> {
  let prompt = "";
  s.on("show", ({ context }) => { prompt = context.messages.flatMap(message => message.role === "system" ? [contentText(message.content), ...Object.values(message.sections ?? {})] : []).join("\n"); return "ok"; });
  await s.say(s.root, "show");
  await s.idle(s.root);
  assert.notEqual(prompt, "");
  return prompt;
}

for (const inside of [true, false]) test(`the ko skills and the guideline are ${inside ? "available inside ko" : "absent outside ko"}`, async t => {
  const prompt = await systemPrompt(await agentFixture(t, { options: { skills: { ko: join(skillPath, 'ko'), app: join(skillPath, 'ko-app'), extension: join(skillPath, 'koa-extension') } }, ...(inside ? {} : { env: { KO_SOCKET: "" } }) }));
  assert.equal(prompt.includes(join(skillPath, "ko/SKILL.md")), inside);
  assert.equal(prompt.includes(join(skillPath, "ko-app/SKILL.md")), inside);
  assert.equal(prompt.includes("The user runs the ko terminal multiplexer, and this pi runs in one of its panes."), inside);
});

for (const pathEditor of [true, false]) test(`the path guideline is ${pathEditor ? "present with" : "absent without"} a path editor`, async t => {
  assert.equal((await systemPrompt(await agentFixture(t, { options: { pathEditor } }))).includes("The user clicks such a span"), pathEditor);
});

test("a root session writes its pane variables; a reload keeps them and quitting deletes them", async t => {
  const s = await agentFixture(t), calls = (method: string) => s.fx.apiCalls().filter(call => call.method === method).map(call => [call.path, JSON.parse(call.body)]);
  const own = [["/panes/pane_1/vars/koa.session", "self-session"], ["/panes/pane_1/vars/koa.name", "Self"]];
  await pollUntil(() => calls("PUT").length === 2);
  assert.deepEqual(calls("PUT"), own);
  await s.reopen("reload");
  await pollUntil(() => calls("PUT").length === 4);
  assert.deepEqual([calls("DELETE"), calls("PUT").slice(2)], [[], own]);
  await s.tree.close("quit");
  assert.deepEqual(calls("DELETE"), [["/panes/pane_1/vars", { names: ["koa.session", "koa.name", "koa.activity"], if: { name: "koa.session", value: "self-session" } }]]);
  assert.equal(s.fx.row("pane_1")?.vars?.["koa.session"], undefined, "the conditional delete took effect");
});

test("a session with no pane writes no variable", async t => {
  const s = await agentFixture(t, { env: { KO_PANE: "" } });
  await s.run(s.root, "list_agents", {});
  await s.tree.close("quit");
  assert.deepEqual(s.fx.apiCalls().filter(call => call.path.includes("/vars")), []);
});

test("a subagent writes no pane variable and unsets none: only the pane's root names the pane", async t => {
  const s = await agentFixture(t), writes = () => s.fx.apiCalls().filter(call => call.path.includes("/vars")).length;
  await pollUntil(() => writes() === 2);
  await s.spawn("kid", "the task");
  await s.agent("kid").session?.setName("other");
  await s.run(s.root, "stop_agent", { agent: "kid" });
  assert.equal(writes(), 2);
});

test("a grant of trust holds only for the real path of its directory", async t => {
  const s = await agentFixture(t), trusted = join(s.dir, "trusted"), other = join(s.dir, "other");
  for (const dir of [trusted, other]) mkdirSync(join(dir, ".pi", "extensions"), { recursive: true });
  const ask = async (cwd: string, granted?: string) => (await resolveTrust({ dirs: s.dirs, cwd, ...(granted ? { granted } : {}) })).trusted;
  assert.deepEqual([await ask(trusted, trusted), await ask(join(trusted, "..", "trusted"), trusted), await ask(other, trusted), await ask(trusted)], [true, true, false, false]);
});

test("a trusted root grants its trust to a child in another worktree of its repository, and to no other directory", async t => {
  const asked: { cwd: string; granted: string | undefined }[] = [];
  const s = await agentFixture(t, { kit: { resolveTrust: async ({ cwd, granted }) => { asked.push({ cwd, granted }); return { trusted: true, projects: [], grants: true }; } } });
  const git = (...args: string[]) => execFileSync("git", ["-C", s.dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { env: { PATH: process.env.PATH, HOME: s.dir } });
  const tree = join(s.dir, "tree"), other = join(s.dir, "other");
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "first");
  git("worktree", "add", "-q", "--detach", tree);
  mkdirSync(other);
  execFileSync("git", ["-C", other, "init", "-q"], { env: { PATH: process.env.PATH, HOME: s.dir } });
  for (const [name, cwd] of [["same", tree], ["else", other]] as const) assert.match(text(await s.run(s.root, "spawn_agent", { topic: "work", name, task: "x", cwd })), /^spawned/);
  assert.deepEqual(asked.slice(1), [{ cwd: tree, granted: tree }, { cwd: other, granted: undefined }]);
});
