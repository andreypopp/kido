import { test } from "node:test";
import assert from "node:assert/strict";
import { agentFixture, agentPane, at, getRows, getStr, pollUntil, selfPane, text } from "./koa-agent-fixture.ts";

const peer = (more: { inbox?: boolean } = {}) => agentPane({ pane: "pane_3", session: "peer-session", name: "peer", ...more });

test("stop_agent stops a peer with a stop message and then the pane, and says so", async t => {
  const s = await agentFixture(t, { panes: [selfPane(), peer()] });
  assert.equal(text(await s.run(s.root, "stop_agent", { agent: "peer" })), "stopped peer");
  const stop = at(s.fx.posts("/panes/pane_3/messages"), 0);
  assert.deepEqual({ kind: stop.kind, text: stop.text }, { kind: "stop", text: "" });
  assert.match(getStr(stop, "id"), /^[0-9a-f]{32}$/);
  assert.deepEqual(s.fx.posts("/panes/pane_3/stop"), [{ wait_ms: 5000 }]);
  assert.equal(s.fx.row("pane_3"), undefined, "the pane is gone");
  const order = s.fx.apiCalls().filter(call => call.method === "POST" && call.path.startsWith("/panes/pane_3/")).map(call => call.path);
  assert.deepEqual(order, ["/panes/pane_3/messages", "/panes/pane_3/stop"]);
});

test("stop_agent without an open stream refuses unless forced, and force kills without the request", async t => {
  const s = await agentFixture(t, { panes: [selfPane(), peer({ inbox: false })] });
  const refused = await s.run(s.root, "stop_agent", { agent: "peer" });
  assert.deepEqual([text(refused), refused.isError], ["peer is not receiving messages; pass force to kill its pane", true]);
  assert.deepEqual(s.fx.posts("/panes/pane_3/stop"), []);
  assert.equal(text(await s.run(s.root, "stop_agent", { agent: "peer", force: true })), "stopped peer");
  assert.deepEqual(s.fx.posts("/panes/pane_3/messages"), [], "force sends no stop message");
  assert.equal(s.fx.posts("/panes/pane_3/stop").length, 1);
});

test("stop_agent refuses only the caller, reports an ended child, and names a failed stop request", async t => {
  const s = await agentFixture(t, { panes: [selfPane(), peer()] });
  await s.spawn("kid", "the task");
  await pollUntil(async () => (await s.data(s.root, "koa.report")).length === 1);
  await s.reopen("quit");
  assert.equal(text(await s.run(s.root, "stop_agent", { agent: "Self" })), "refusing to stop Self: it is this agent");
  const before = s.fx.posts("/panes/pane_1/status").length;
  assert.equal(text(await s.run(s.root, "stop_agent", { agent: "kid" })), "kid had already ended: koa restarted");
  await pollUntil(() => s.fx.posts("/panes/pane_1/status").slice(before).some(post => post.type === "replace_subtrees" && !getRows(post, "records").some(record => record.title === "kid")), 2000, "the replacement without the ended child");
  s.fx.scriptSends(Array.from({ length: 3 }, () => ({ status: 500, body: { kind: "io", message: "queue" } })));
  assert.equal(text(await s.run(s.root, "stop_agent", { agent: "peer" })), "stopped peer; the stop request failed: queue");
  assert.match(text(await s.run(s.root, "stop_agent", { agent: "nobody" })), /no agent session matches "nobody"/);
});
