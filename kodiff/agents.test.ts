import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fakeKo } from "./testdata/ko.ts";
import type { State, Agents, Sent } from "./records.ts";

test("program agents and send use checked wire targets, revisions and one-shot delivery", async () => {
  const root = await mkdtemp("/tmp/kodiff-send-");
  await fakeKo(root);
  for (const name of ["open", "xdg-open"]) await writeFile(join(root, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const child = spawn(process.execPath, [resolve("../build/kodiff/share/kodiff/kodiff.js"), "--browser"], { env: { HOME: root, PATH: `${root}:${process.env.PATH}`, KO_PANE: "pane_9" }, stdio: "pipe" });
  const exited = once(child, "exit");
  child.stdin.end(await readFile(new URL("testdata/fixture.patch", import.meta.url), "utf8"));
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("URL deadline")), 5000); let output = "";
    child.stdout.on("data", bytes => { output += bytes; const found = output.match(/http:\/\/127\.0\.0\.1:\d+\//); if (found) { clearTimeout(timer); resolve(found[0]); } }); child.once("error", reject);
  });
  const planPath = join(root, "ko-plan.json");
  const plan = JSON.parse(await readFile(planPath, "utf8"));
  plan.pane.parent = "pane_3"; plan.expectedText = "Markdown";
  plan.layout.panes[3].status.kind = { type: "runtime", pane: { type: "some_agent", name: "pi", status: { state: { type: "idle" } } } };
  plan.layout.panes[4].status.kind = { type: "ssh", pane: { type: "agent", name: "pi", status: { state: { type: "waiting" } } } };
  await writeFile(planPath, JSON.stringify(plan));
  const calls = async () => (await readFile(join(root, "ko-calls.jsonl"), "utf8")).trim().split("\n").map(text => JSON.parse(text));
  const get = async <T>(path: string): Promise<T> => fetch(url + path).then(async response => JSON.parse(await response.text()));
  const post = (path: string, value: unknown, method = "POST") => fetch(url + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
  try {
    let agents = await get<Agents>("agents"); assert.equal(agents.type, "agents");
    if (agents.type !== "agents") throw Error("No agents");
    assert.equal(agents.nearest, "pane_3"); assert.deepEqual(agents.rows.map(row => [row.window, row.state?.type]), [["this", "running"], ["this", "idle"], ["other", "idle"], ["other", "waiting"]]);
    plan.candidates.push(...["pane_10","pane_11"].map(pane=>({...plan.candidates[0],target:{pane,record:""},title:"resolve/layout race"})));
    await writeFile(planPath,JSON.stringify(plan));
    const raced = await get<Agents>("agents");
    assert.equal(raced.type,"agents");
    if(raced.type!=="agents")throw Error("No agents during race");
    assert.deepEqual(raced.rows.slice(-2).map(row=>row.state),[undefined,undefined]);
    plan.candidates.splice(-2);
    plan.pane.parent = "pane_99";
    plan.candidates.push({ ...plan.candidates[0], target: { pane: "pane_1", record: "agents/child" }, title: "child" });
    await writeFile(planPath, JSON.stringify(plan)); agents = await get<Agents>("agents");
    assert.equal(agents.type === "agents" && agents.nearest, "pane_1");
    assert.equal(agents.type === "agents" && agents.rows.at(-1)?.state, undefined);
    let state = await get<State>("state");
    const comment = { id: "one", file: 0, place: { type: "file" }, text: "original" };
    const put = async (text: string) => {
      await post("review", { revision: state.revision, review: { ...state.review, comments: [{ ...comment, text }] } }, "PUT"); state = await get<State>("state");
    };
    await put("original");
    const body = () => ({ revision: state.revision, target: "pane_1/agents/child", text: "Markdown", comments: ["one"] });
    assert.equal((await post("send", { ...body(), revision: 0 })).status, 409);
    assert.equal((await post("send", { ...body(), comments: ["missing"] })).status, 400);
    assert.deepEqual(await post("send", { ...body(), text: "x".repeat(1 << 20) }).then(async response => JSON.parse(await response.text())), { type: "too_large" });
    plan.sends = [{ type: "sent", gate: "release" }, { type: "refused", message: "Not now" }, { type: "sent" }, { type: "timeout" }];
    await writeFile(planPath, JSON.stringify(plan));
    const sending = post("send", body());
    const deadline = Date.now() + 3000;
    while (!(await calls()).some(call => call.args.at(-1) === "/prompt")) { if (Date.now() > deadline) throw Error("send gate deadline"); await new Promise(resolve => setImmediate(resolve)); }
    assert.equal((await post("send", body()).then(async response => JSON.parse(await response.text()))).type, "refused");
    await put("edited while sending"); await writeFile(join(root, "release"), "");
    assert.equal((await sending.then(async response => JSON.parse(await response.text()))).type, "sent");
    state = await get<State>("state"); assert.equal(state.review.comments[0].sent, undefined);
    assert.equal((await post("send", body()).then(async response => JSON.parse(await response.text()))).type, "refused");
    assert.equal((await post("send", body()).then(async response => JSON.parse(await response.text()))).type, "sent");
    state = await get<State>("state"); assert.equal(state.review.comments[0].sent?.title, "child");
    await put("another round");
    const uncertain: Sent = await post("send", body()).then(async response => JSON.parse(await response.text())); assert.equal(uncertain.type, "uncertain");
    const prompts = (await calls()).filter(call => call.args.at(-1) === "/prompt"); assert.equal(prompts.length, 4);
    const bodies = prompts.map(call => JSON.parse(call.input));
    assert.deepEqual(bodies[0].target, { pane: "pane_1", record: "agents/child" });
    assert.equal(bodies[0].from, "pane_9"); assert.equal(new Set(bodies.map(body => body.id)).size, 4);
    assert.match(bodies[0].id, /^[A-Za-z0-9_-]{8,64}$/);
    assert.equal(prompts.every(call => JSON.stringify(call.args) === JSON.stringify(["api", "-X", "POST", "--input", "-", "/prompt"])), true);
  } finally { child.kill(); await exited; await rm(root, { recursive: true, force: true }); }
});
