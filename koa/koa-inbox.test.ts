import { test } from "node:test";
import assert from "node:assert/strict";
import { makeFixture, selfPane, pollUntil } from "./koa-agent-fixture.ts";
import { handleMessage, openInbox } from "./koa-inbox.ts";
import type { InProcessMessage } from "./records.ts";

type Api = Parameters<typeof handleMessage>[0];
const pane = { type: "pane", pane: "pane_2", session: "boss-session", name: "boss" } as const;
const api = (value: object): Api => Object.assign(Object.create(null), value);
const message = (extra: object): Api => api({ seq: 1, id: "message-id-1", kind: "message", text: "hello", from: pane, relation: "sibling", ...extra });

function recorder() {
  const log: Array<{ to: string | undefined; message: InProcessMessage }> = [];
  const closes: string[] = [], ids: string[] = [];
  let stops = 0;
  return {
    log, closes, ids, stops: () => stops,
    dispatch: { user: async (record: string, text: string, topic: string | undefined, id: string, images: { data: string }[] | undefined) => { ids.push(id); log.push({ to: record, message: { kind: "user", text, ...(topic !== undefined ? { topic } : {}), ...(images ? { images } : {}) } }); return "ack" as const; }, message: async (to: string | undefined, m: InProcessMessage) => { log.push({ to, message: m }); return to === "gone" ? "refuse" as const : "ack" as const; }, close: async (record: string) => { closes.push(record); return "ack" as const; }, stop: () => { stops++; } },
  };
}

test("data.to picks the agent, data.from names the sender with its return address, and a malformed address is refused", async () => {
  const r = recorder();
  assert.equal(await handleMessage(message({}), r.dispatch), "ack");
  assert.equal(await handleMessage(message({ data: { to: "kid-session", from: { session: "0123456789abcdef", name: "reviewer" }, runtime: "dev" } }), r.dispatch), "ack");
  assert.equal(await handleMessage(message({ data: { to: "gone" } }), r.dispatch), "refuse");
  assert.equal(await handleMessage(message({ data: { to: 7 } }), r.dispatch), "refuse");
  assert.equal(await handleMessage(message({ data: { from: { session: "x" } } }), r.dispatch), "refuse");
  assert.deepEqual(r.log.map(entry => entry.to), [undefined, "kid-session", "gone"]);
  assert.deepEqual(r.log[0]?.message, { kind: "message", text: "hello", agent: { name: "boss", session: "boss-session", pane: "pane_2" }, relation: "sibling" });
  assert.deepEqual(r.log[1]?.message, { kind: "message", text: "hello", agent: { name: "reviewer", session: "0123456789abcdef", pane: "pane_2" }, relation: "sibling", runtime: "dev", returnTo: { session: "0123456789abcdef", pane: "pane_2" } });
});

test("a user text is plain, only a user can close a record, and a stop with a target is refused", async () => {
  const r = recorder();
  const user = { type: "user", person: { login: "ana", owner: true } } as const;
  assert.equal(await handleMessage(api({ seq: 1, id: "user-id-0001", kind: "user", text: "typed", record: "agents/kid", from: user }), r.dispatch), "ack");
  assert.deepEqual(r.log[0], { to: "agents/kid", message: { kind: "user", text: "typed" } });
  assert.equal(await handleMessage(api({ seq: 3, id: "user-topic-01", kind: "user", text: "filed", record: "", topic: "Release notes", from: user }), r.dispatch), "ack");
  assert.deepEqual(r.log[1], { to: "", message: { kind: "user", text: "filed", topic: "Release notes" } });
  assert.equal(await handleMessage(api({ seq: 2, id: "user-no-record", kind: "user", text: "lost", from: user }), r.dispatch), "refuse");
  const images = [{ name: "shot.png", data: "iVBORw0KGgo=" }];
  assert.equal(await handleMessage(api({ seq: 8, id: "user-images-1", kind: "user", text: "", record: "", images, from: user }), r.dispatch), "ack");
  assert.deepEqual(r.log[2], { to: "", message: { kind: "user", text: "", images } });
  assert.equal(await handleMessage(api({ seq: 6, id: "close-id-001", kind: "close", text: "agents/kid", from: user }), r.dispatch), "ack");
  assert.equal(await handleMessage(api({ seq: 7, id: "close-id-002", kind: "close", text: "agents/kid", from: pane, relation: "sibling" }), r.dispatch), "refuse");
  assert.deepEqual(r.closes, ["agents/kid"]);
  assert.equal(await handleMessage(api({ seq: 4, id: "stop-id-0001", kind: "stop", text: "", from: user, data: { to: "kid" } }), r.dispatch), "refuse");
  assert.equal(r.stops(), 0);
  assert.equal(await handleMessage(api({ seq: 5, id: "stop-id-0002", kind: "stop", text: "", from: user }), r.dispatch), "ack");
  assert.equal(r.stops(), 1);
});

test("a message of a person brings the person, and one of a pane none", async () => {
  const person = { login: "ana", name: "Ana Lind", owner: false };
  const seen: unknown[] = [];
  const dispatch = { ...recorder().dispatch, user: async (...args: unknown[]) => { seen.push(args[5]); return "ack" as const; }, message: async (_to: string | undefined, message: InProcessMessage) => { seen.push("person" in message ? message.person : undefined); return "ack" as const; } };
  const from = { type: "user", person } as const;
  await handleMessage(api({ seq: 1, id: "user-id-0001", kind: "user", text: "typed", record: "", from }), dispatch);
  await handleMessage(message({ from, relation: undefined }), dispatch);
  await handleMessage(message({}), dispatch);
  await handleMessage(api({ seq: 2, id: "user-id-0002", kind: "user", text: "bad", record: "", from: { type: "user", person: { login: "ana" } } }), dispatch);
  assert.deepEqual(seen, [person, person, undefined, undefined]);
});

test("the stream acks what it delivered, gives a repeat again with its id, and survives a dropped stream", async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const r = recorder();
    const inbox = openInbox("ko", "pane_1", process.env, r.dispatch, async () => {});
    await pollUntil(() => fx.streamOpens("/panes/pane_1/messages?images=true") === 1, 2000, "the stream");
    fx.feed({ id: "once-0001", kind: "user", text: "hello", record: "", from: { type: "user", person: { login: "ana", owner: true } } });
    await pollUntil(() => fx.acks().length === 1, 2000, "the ack");
    assert.deepEqual(fx.acks(), [{ type: "ack", id: "once-0001" }]);
    fx.feedRaw({ id: "weird-0001", kind: "weird", text: "?", relation: "sibling" });
    await pollUntil(() => fx.acks().length === 2, 2000, "the refusal");
    assert.deepEqual(fx.acks().at(-1), { type: "refuse", id: "weird-0001" });
    fx.forgetAcks();
    fx.dropStream();
    await pollUntil(() => fx.streamOpens("/panes/pane_1/messages?images=true") === 2, 2000, "the stream to open again");
    await pollUntil(() => fx.acks().some(ack => ack.id === "once-0001"), 2000, "the repeat to be acked");
    assert.deepEqual(r.ids, ["once-0001", "once-0001"], "the session drops the repeat by its id");
    inbox.close();
  } finally {
    await fx.restore();
  }
});
