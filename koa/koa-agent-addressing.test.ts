import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { agentFixture, agentPane, at, get, getStr, hold, jsonRows, pollUntil, selfPane, text, type AgentFixture } from "./koa-agent-fixture.ts";
import type { Agent } from "./koa-agents.ts";

// Self > worker > kid, Self > Peer > cousin; roots of other panes: rootpeer, two twins, and one in another ko session.
async function family(t: TestContext) {
  const s = await agentFixture(t, { panes: [
    selfPane(),
    agentPane({ pane: "pane_6", session: "rootpeer-session", name: "rootpeer" }),
    agentPane({ pane: "pane_7", session: "elsewhere-session", name: "elsewhere", koSession: "session_2" }),
    agentPane({ pane: "pane_8", session: "abc12345-one", name: "twin" }),
    agentPane({ pane: "pane_9", session: "abc12345-two", name: "twin" }),
  ] });
  const worker = await s.spawn("worker", "the work"), peer = await s.spawn("Peer", "the peer's work");
  const child = async (parent: Agent, name: string, task: string, answer: string) => {
    s.on(task, answer);
    assert.match(text(await s.run(parent, "spawn_agent", { name, task })), /^spawned /);
    await pollUntil(async () => (await s.data(parent, "koa.report")).length === 1);
    return s.agent(name);
  };
  return { s, worker, peer, kid: await child(worker, "kid", "the kid's work", "x".repeat(1500)), cousin: await child(peer, "cousin", "the cousin's work", "done") };
}

const list = async (s: AgentFixture, agent: Agent, which?: "peers" | "subagents") => jsonRows(await s.run(agent, "list_agents", which ? { which } : {}));
const inbound = async (s: AgentFixture, agent: Agent, type: "ko-message" | "ko-steer") => (await s.custom(agent, type)).map(({ details }) => [get(details, "inbound", "form"), get(details, "body"), get(details, "inbound", "relation")]);

test("list_agents lists the scope with each relationship, depth and the own subagent's report; another pane's subagents never list", async t => {
  const { s, worker, peer, kid } = await family(t), busy = hold("done");
  s.on("stay busy", busy.step);
  await s.say(peer, "stay busy");
  await busy.entered;
  const rows = await list(s, worker), byName = new Map(rows.map(row => [row.name, row]));
  busy.open();
  assert.deepEqual(
    rows.map(row => [row.name, row.relationship, row.depth, row.kind, JSON.stringify(row.where)]).sort(),
    [
      ["Peer", "peer", 1, "subagent", '{"type":"process"}'],
      ["Self", "parent", 0, "agent", '{"type":"process"}'],
      ["kid", "own", 2, "subagent", '{"type":"process"}'],
      ["rootpeer", "relative", 0, "agent", '{"type":"pane","pane":"pane_6","window":"window_6"}'],
      ["twin", "relative", 0, "agent", '{"type":"pane","pane":"pane_8","window":"window_8"}'],
      ["twin", "relative", 0, "agent", '{"type":"pane","pane":"pane_9","window":"window_9"}'],
    ],
    "no cousin, and no agent of another ko session",
  );
  const own = byName.get("kid");
  assert.ok(own);
  assert.deepEqual([own.state, own.reported, own.parent, own.canMessage], ["running", true, worker.id, true]);
  assert.equal(own.model, `${kid.session?.model?.provider}/${kid.session?.model?.id}:${kid.session?.thinking}`);
  assert.equal(getStr(own, "report").length, 1000, "the report is capped at 1000 bytes");
  assert.deepEqual([byName.get("Peer")?.status, byName.get("Peer")?.parent], ["working", s.root.id]);
  assert.ok(rows.every(row => !("pane" in row) && !("window" in row)), "where is the one place of a row's pane and window");
  assert.deepEqual((await list(s, worker, "peers")).map(row => row.name), ["Peer"]);
  assert.deepEqual((await list(s, worker, "subagents")).map(row => row.name), ["kid"]);
  assert.deepEqual((await list(s, kid)).filter(row => get(row, "where", "type") === "process").map(row => [row.name, row.relationship]).sort(), [["Peer", "relative"], ["Self", "relative"], ["worker", "parent"]]);
});

test("runtime agent placement uses the row before routed pi variables", async t => {
  const status = { since: 0, state: { type: "idle" } }, wrong = { "koa.runtime": { name: "wrong", cwd: "/wrong" } };
  const s = await agentFixture(t, { panes: [
    selfPane(),
    { ...agentPane({ pane: "pane_2", session: "runtime-session", name: "runtime-pi", cwd: "/runtime/work", vars: wrong }), runtime: "actual", status: { kind: { type: "runtime", pane: { type: "koa_agent", session: "classified-session", status } } } },
    agentPane({ pane: "pane_3", session: "host-session", name: "host-pi", cwd: "/host", vars: { "koa.runtime": { name: "route", cwd: "/routed" } } }),
    { ...agentPane({ pane: "pane_4", session: "stale-session", name: "stale-shell", vars: wrong }), status: { kind: { type: "host", pane: { type: "terminal", phase: { type: "idle" } } } } },
    { ...agentPane({ pane: "pane_5", session: "ssh-session", name: "ssh-agent", vars: wrong }), status: { kind: { type: "ssh", destination: "host", foreground: 1, pane: { type: "agent", name: "pi", status } } } },
  ] });
  assert.deepEqual((await list(s, s.root)).map(row => [row.name, row.id, row.runtime, row.cwd]).sort(), [
    ["host-pi", "host-session", "route", "/routed"],
    ["runtime-pi", "classified-session", "actual", "/runtime/work"],
  ]);
});

test("an ended subagent lists with its cause: stopped, or koa restarted when nothing says so; a fork of the session lists none", async t => {
  const s = await agentFixture(t);
  for (const name of ["kid", "old"]) await s.spawn(name, `the work of ${name}`);
  await pollUntil(async () => (await s.data(s.root, "koa.report")).length === 2);
  await s.run(s.root, "stop_agent", { agent: "old" });
  await s.reopen("quit");
  assert.deepEqual((await list(s, s.root)).map(row => [row.name, row.state, row.ended, row.canMessage]).sort(), [["kid", "ended", "koa restarted", false], ["old", "ended", "stopped", false]]);
  await s.open({ type: "fork", file: String(s.root.file) });
  assert.deepEqual(await list(s, s.root), []);
});

test("list_agents lists only the newest 20 ended agents without removing access to older reports", async t => {
  const s = await agentFixture(t), peer = "0123456789abcdef", children = Array.from({ length: 21 }, (_, i) => `child-${i}`);
  await s.saved(peer);
  s.fx.setClientPanes([selfPane(), agentPane({ pane: "pane_2", session: peer, name: "old-peer" })]);
  await pollUntil(async () => (await s.peers()).length === 1, 5000, "the peer's record");
  for (const name of children) await s.spawn(name, `the work of ${name}`, `Report of ${name}`);
  await pollUntil(async () => (await s.data(s.root, "koa.report")).length === children.length, 5000, "the reports");
  s.fx.setClientPanes([selfPane()]);
  await s.reopen("quit");
  s.fx.setPanes([selfPane(), agentPane({ pane: "pane_3", session: "live-session", name: "live" })]);

  const page = async (params: { which?: string } = {}) => {
    const result = await s.run(s.root, "list_agents", params), rows = jsonRows(result);
    assert.deepEqual(result.details, rows);
    return { ended: rows.filter(row => row.state === "ended").map(row => row.name), live: rows.filter(row => row.state !== "ended").map(row => row.name), more: result.content.slice(1).map(({ text }) => text) };
  };
  const omitted = (count: number) => [`Older ended agents not listed: ${count}. They still resolve by name or ID.`];
  assert.deepEqual(await page({ which: "peers" }), { ended: ["old-peer"], live: ["live"], more: [] });
  assert.deepEqual(await page(), { ended: children.slice(1), live: ["live"], more: omitted(2) });
  assert.equal(text(await s.run(s.root, "read_report", { agent: "child-0" })), "Report of child-0");
  assert.match(text(await s.run(s.root, "message_agent", { to: "child-0", message: "once more" })), /^restarted child-0/);
  await s.run(s.root, "stop_agent", { agent: "child-0" });
  const newest = [...children.slice(2), "child-0"];
  assert.deepEqual(await page(), { ended: newest, live: ["live"], more: omitted(2) });
  assert.deepEqual(await page({ which: "subagents" }), { ended: newest, live: [], more: omitted(1) });
});

test("message_agent resolves by name, session id, unique prefix and pane, delivers in process or posts to a pane, and explains every refusal", async t => {
  const { s, worker, peer } = await family(t), outcomes = new Map<string, unknown>();
  const send = async (to: string, message = "x") => {
    const result = await s.run(worker, "message_agent", { to, message });
    outcomes.set(to, get(result.details, "outcome"));
    if (to === "peer") assert.deepEqual(get(result.details, "agent"), { name: "Peer", session: peer.id });
    return text(result);
  };
  assert.equal(await send("peer"), "delivered to Peer", "a name is caseless");
  assert.equal(await send("@Peer"), "delivered to Peer", "a leading @ is ignored");
  assert.equal(await send(peer.id), "delivered to Peer");
  assert.equal(await send(`@Peer (session ${peer.id})`), "delivered to Peer", "a mention names the session");
  assert.equal(await send("abc12345-one"), "delivered to twin", "an exact session id wins over a prefix");
  assert.equal(await send("rootpeer-s"), "delivered to rootpeer", "a unique prefix resolves");
  assert.equal(await send("pane_6"), "delivered to rootpeer", "a pane id is an address");
  assert.equal(await send("abc12345"), 'could not message abc12345: "abc12345" matches several by id: abc12345-one (twin), abc12345-two (twin)');
  assert.equal(await send("abc"), "could not message abc: id prefixes need at least 8 characters");
  assert.equal(await send("twin"), 'could not message twin: "twin" matches several by name: abc12345-one (twin), abc12345-two (twin)');
  assert.equal(await send("nope"), 'could not message nope: no agent session matches "nope"');
  assert.equal(await send("worker"), "worker is this agent");
  assert.deepEqual(outcomes.get("peer"), { ok: true });
  assert.deepEqual(outcomes.get("nope"), { ok: false, failure: "not_found", message: 'no agent session matches "nope"' });
  assert.deepEqual(outcomes.get("twin"), { ok: false, failure: "ambiguous", message: '"twin" matches several by name: abc12345-one (twin), abc12345-two (twin)' });
  assert.equal(await send("elsewhere"), "could not message elsewhere: elsewhere (elsewhere-session) is in another session, not this one");
  assert.equal(await send("Peer", ""), "could not message Peer: the message is empty; nothing sent");
  assert.equal(await send("Peer", "bad:\ud800:end"), "could not message Peer: the message is not valid UTF-8");

  await s.idle(peer);
  assert.deepEqual(await inbound(s, peer, "ko-message"), Array.from({ length: 4 }, () => ["message", "x", "sibling"]));
  assert.equal(s.fx.posts("/panes/pane_8/messages").length, 1);
  const posts = s.fx.posts("/panes/pane_6/messages");
  assert.equal(posts.length, 2);
  assert.match(getStr(at(posts, 0), "id"), /^[0-9a-f]{32}$/);
  assert.notEqual(at(posts, 0).id, at(posts, 1).id, "one id for each intent");
  const { id: _id, ...body } = at(posts, 0), from = { session: worker.id, name: "worker" };
  assert.deepEqual(body, { kind: "message", text: "x", data: { from } }, "a sender that is not its pane's root names itself");
  assert.equal(await send("pane_7/0123456789abcdef", "hi"), "delivered to pane_7/0123456789abcdef");
  assert.deepEqual(at(s.fx.posts("/panes/pane_7/messages"), 0).data, { to: "0123456789abcdef", from });
});

test("a send to a pane resends the same id on a delivered or io answer, and reports what the last answer was", async t => {
  const s = await agentFixture(t, { panes: [selfPane(), agentPane({ pane: "pane_6", session: "rootpeer-session", name: "rootpeer" })] });
  const send = async (...script: Array<{ status: number; body: unknown }>) => {
    s.fx.scriptSends(script);
    const before = s.fx.posts("/panes/pane_6/messages").length, result = await s.run(s.root, "message_agent", { to: "rootpeer", message: "hello" });
    return { said: text(result), details: result.details, outcome: get(result.details, "outcome"), posts: s.fx.posts("/panes/pane_6/messages").slice(before) };
  };
  const io = { status: 500, body: { kind: "io", message: "the queue broke" } }, delivered = { status: 200, body: { state: "delivered", seq: 1 } }, acked = { status: 200, body: { state: "acked", seq: 1 } };

  const lost = await send(delivered, io, acked);
  assert.equal(lost.said, "delivered to rootpeer");
  assert.deepEqual(lost.details, { to: "rootpeer", agent: { name: "rootpeer", session: "rootpeer-session", pane: "pane_6" }, outcome: { ok: true } });
  assert.equal(lost.posts.length, 3);
  assert.equal(new Set(lost.posts.map(post => post.id)).size, 1, "the resends carry the one id");
  const stuck = await send(delivered, delivered, delivered);
  assert.deepEqual([stuck.posts.length, stuck.said], [3, "sent to rootpeer: written to its message stream, not yet confirmed"], "three tries, then the last state");
  const down = await send(io, io, io);
  assert.equal(down.said, "could not message rootpeer: the queue broke");
  assert.deepEqual(down.outcome, { ok: false, failure: "error", message: "the queue broke" });
  const queued = await send({ status: 200, body: { state: "queued", seq: 4 } });
  assert.equal(queued.posts.length, 1, "a queued answer is final");
  assert.match(queued.said, /^queued for rootpeer: it is not receiving messages now/);
  const refused = await send({ status: 409, body: { kind: "refused", message: "pane_6 is not in your scope" } });
  assert.equal(refused.said, "could not message rootpeer: rootpeer refused the message: pane_6 is not in your scope");
  assert.deepEqual(refused.outcome, { ok: false, failure: "refused", message: "pane_6 is not in your scope" });
  const gone = await send({ status: 410, body: { kind: "gone", message: "pane_6 is dead" } });
  assert.equal(gone.said, "could not message rootpeer: rootpeer is dead: pane_6 is dead");
  assert.deepEqual(gone.outcome, { ok: false, failure: "gone", message: "pane_6 is dead" });
});

test("steer and interrupt-and-steer reach an agent of the process as their own kinds, with the relation from the tree", async t => {
  const { s, worker, kid } = await family(t);
  await s.idle(s.root);
  for (const [message, mode] of [["a", "message"], ["b", "steer"], ["c", "interrupt-and-steer"]] as const) {
    assert.equal(text(await s.run(worker, "message_agent", { to: "Self", message, mode })), "delivered to Self");
    await s.idle(s.root);
  }
  assert.deepEqual([await inbound(s, s.root, "ko-message"), await inbound(s, s.root, "ko-steer")], [[["message", "a", "child"], ["message", "c", "child"]], [["steer", "b", "child"]]]);
  const work = () => worker.extension?.childState(kid.id)?.work ?? 0, before = work();
  await s.run(worker, "message_agent", { to: "kid", message: "carry on" });
  await s.idle(kid);
  assert.deepEqual(await inbound(s, kid, "ko-message"), [["message", "carry on", "parent"]]);
  assert.ok(work() > before, "a message to an own child is work for it");
});

test("read_report returns the whole last report or all of them, only for an own subagent", async t => {
  const s = await agentFixture(t, { panes: [selfPane(), agentPane({ pane: "pane_6", session: "peer-session", name: "Peer" })] }), first = hold("first");
  await s.spawn("kid", "the task", first.step);
  const read = async (agent: string, which?: string) => text(await s.run(s.root, "read_report", { agent, ...(which ? { which } : {}) }));
  assert.equal(await read("kid"), "kid has not reported");
  first.open();
  await pollUntil(async () => (await s.data(s.root, "koa.report")).length === 1);
  s.on("more work", "y".repeat(6000));
  await s.run(s.root, "message_agent", { to: "kid", message: "more work" });
  await pollUntil(async () => (await s.data(s.root, "koa.report")).length === 2);
  assert.equal(await read("kid"), "y".repeat(6000), "the whole text, past every cap");
  assert.match(await read("@kid", "all"), /^--- report 1 of 2, .*---\nfirst\n\n--- report 2 of 2/);
  assert.match(await read("Peer"), /no agent session matches "Peer"/, "a peer is no subagent of this session");
});
