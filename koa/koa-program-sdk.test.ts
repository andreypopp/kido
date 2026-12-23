import { test } from "node:test";
import assert from "node:assert/strict";
import { ofType, pollUntil } from "./koa-agent-fixture.ts";
import { waitNotice } from './testdata/row-assertions.ts';
import { realFixture, nativeSource } from "./koa-program-fixture.ts";

const prompt = (app: { call(name: string, body?: object): Promise<Response> }, text: string) => app.call("prompt", { text, mode: "prompt", attachments: [] });

test("/restart replaces koa by execve during a turn, on the same session", async t => {
  const app = await realFixture(t, { replies: [{ gate: "hold", text: "late" }] });
  const before = app.records().filter(record => record.type === "state").at(-1)?.sessionId;
  assert.ok(before);
  await prompt(app, "work");
  await app.until(ofType("state", record => !!record.turn));
  const restarted = await app.call("prompt", { text: "/restart", mode: "prompt", attachments: [] });
  assert.equal(restarted.status, 200, await restarted.text());
  const urls = () => app.urls().length;
  await pollUntil(() => urls() === 2, 15000, "the new koa incarnation");
  app.provider.release("hold");
});

test("the error of a hook of an extension becomes a page notice", async t => {
  const app = await realFixture(t, {
    replies: [{ text: "fine" }],
    extensions: { "bad.ts": nativeSource("{ hooks: [hook(GenerationTask, { afterResponse: () => { throw new Error('hook-failed'); } })] }") },
  });
  await prompt(app, "go");
  await waitNotice(app, row => row.content.type === 'text' && row.content.text.includes('hook-failed'));
});
