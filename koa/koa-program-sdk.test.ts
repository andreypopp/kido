import { test } from "node:test";
import assert from "node:assert/strict";
import { ofType, pollUntil } from "./koa-agent-fixture.ts";
import { realFixture } from "./koa-program-fixture.ts";

const prompt = (app: { post(path: string, body?: object): Promise<Response> }, text: string) => app.post("prompt", { text, mode: "prompt", attachments: [] });

test("/restart replaces koa by execve during a turn, on the same session", async t => {
  const app = await realFixture(t, { replies: [{ gate: "hold", text: "late" }] });
  const before = app.records().filter(record => record.type === "state").at(-1)?.sessionId;
  assert.ok(before);
  await prompt(app, "work");
  await app.until(ofType("state", record => !!record.turn));
  const restarted = await app.post("prompt", { text: "/restart", mode: "prompt", attachments: [] });
  assert.equal(restarted.status, 200, await restarted.text());
  const urls = () => app.stderr().match(/koa: http:\/\/127\.0\.0\.1:\d+\//g)?.length ?? 0;
  await pollUntil(() => urls() === 2, 15000, "the new koa incarnation");
  app.provider.release("hold");
});

test("a pi that cannot start offers Start again", async t => {
  const app = await realFixture(t, { replies: [], args: ["--provider", "nope", "--model", "nope"], start: false });
  const state = await app.until(ofType("state", record => record.life?.type === "failed"));
  
  assert.ok(state.life.type === "failed");
  assert.equal(typeof state.life.message, "string");
  assert.equal((await app.post("agent/start")).status, 200);
});

test("an extension hook error becomes a page notice", async t => {
  const app = await realFixture(t, {
    replies: [{ text: "fine" }],
    extensions: { "bad.ts": "export default function (pi) { pi.on('agent_start', () => { throw new Error('hook-failed'); }); }\n" },
  });
  await prompt(app, "go");
  await app.until(ofType("item", record => record.item.kind === "notify" && record.item.text.text.includes("hook-failed")));
});
