import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { appLauncher, NotStarted, type PaneFacts } from "./dashboard-place.ts";

const names = new Map([["a", "Notes"], ["b", "Todo"], ["c", "Mail"]]);
const facts = (pane: string, more: Partial<PaneFacts> = {}): PaneFacts =>
  ({ pane, state: "live", beside: true, serving: true, closeable: false, children: false, ...more });
const signal = new AbortController().signal;

function fixture() {
  const panes: PaneFacts[] = [];
  const calls: string[] = [];
  const fails = new Set<string>();
  let next = 1;
  let onPause = () => {};
  let holding: Promise<void> | undefined;
  let onGrace: () => void | Promise<void> = () => {};
  const held = new Map<string, Promise<void>>();
  let time = 0;
  const launcher = appLauncher({
    async panes() { calls.push("panes"); return structuredClone(panes); },
    async place(pane, over) {
      calls.push(`place ${pane} ${over ?? "-"}`);
      await held.get(`place ${pane}`);
      if (fails.has("place")) return false;
      Object.assign(panes.find(row => row.pane === pane)!, { beside: true, state: "live" });
      if (over) panes.find(row => row.pane === over)!.beside = false;
      return !fails.has("reply");
    },
    async close(pane) {
      calls.push(`close ${pane}`);
      await holding;
      if (fails.has("close")) return false;
      panes.splice(panes.findIndex(row => row.pane === pane), 1);
      return true;
    },
  }, {
    name: id => names.get(id),
    async open(id) {
      const pane = `pane_${next++}`;
      calls.push(`open ${id}`);
      panes.push(facts(pane, { beside: false, serving: false, state: "starting" }));
      return pane;
    },
  }, {
    async pause(_, ms) {
      if (ms === 500) return onGrace();
      time += 100;
      onPause();
    },
    now: () => time,
  });
  const serve = (pane: string) => Object.assign(panes.find(row => row.pane === pane)!, { serving: true, state: "live" });
  const hold = () => {
    const gate = Promise.withResolvers<void>();
    holding = gate.promise;
    return gate.resolve;
  };
  return { launcher, panes, calls, fails, serve, hold, held, during(run: () => void) { onPause = run; },
    grace(run: () => void | Promise<void>) { onGrace = run; } };
}

async function withNotes() {
  const made = fixture();
  assert.deepEqual(await made.launcher.open("a", "beside", signal), { pane: "pane_1" });
  made.serve("pane_1");
  made.calls.length = 0;
  return made;
}

test("a first app is placed at once, a second launch of it returns its pane", async () => {
  const { launcher, calls } = fixture();
  await launcher.open("a", "beside", signal);
  assert.deepEqual(calls, ["open a", "place pane_1 -"]);
  calls.length = 0;
  assert.deepEqual(await launcher.open("a", "beside", signal), { pane: "pane_1" });
  assert.deepEqual(calls, ["panes"]);
  assert.deepEqual(await launcher.state(signal), { open: "a" });
});

test("a tab launch leaves the place", async () => {
  const { launcher, calls } = await withNotes();
  assert.deepEqual(await launcher.open("b", "tab", signal), { pane: "pane_2" });
  assert.deepEqual(calls, ["open b"]);
  assert.deepEqual(await launcher.state(signal), { open: "a" });
});

test("another app takes the place when it serves, and the old one closes", async () => {
  const { launcher, calls, serve, during } = await withNotes();
  during(() => serve("pane_2"));
  assert.deepEqual(await launcher.open("b", "beside", signal), { pane: "pane_2" });
  await setImmediate();
  assert.deepEqual(calls, ["panes", "open b", "panes", "panes", "place pane_2 pane_1", "panes", "close pane_1"]);
  assert.deepEqual(await launcher.state(signal), { open: "b" });
});

test("an app which asks before it closes, or has other panes, is kept", async () => {
  for (const [more, reason] of [
    [{ closeable: true }, "Notes asks before it closes. Close it, then open Todo again."],
    [{ children: true }, "Notes has other panes open. Close them, then open Todo again."],
  ] as const) {
    const { launcher, panes, calls } = await withNotes();
    Object.assign(panes[0]!, more);
    assert.deepEqual(await launcher.open("b", "beside", signal), { pane: "pane_1", kept: reason });
    assert.deepEqual(calls, ["panes"]);
    assert.deepEqual(await launcher.state(signal), { open: "a", kept: { id: "b", reason } });
    panes.length = 0;
    assert.deepEqual(await launcher.state(signal), {});
  }
});

test("an app which became closeable during the start of the new one is kept", async () => {
  const { launcher, panes, calls, serve, during } = await withNotes();
  during(() => { serve("pane_2"); panes[0]!.closeable = true; });
  assert.deepEqual(await launcher.open("b", "beside", signal),
    { pane: "pane_1", kept: "Notes asks before it closes. Close it, then open Todo again." });
  assert.deepEqual(calls.slice(-2), ["panes", "close pane_2"]);
});

test("a new app which ends leaves the old one", async () => {
  const { launcher, panes, calls, during } = await withNotes();
  during(() => { panes.splice(1); });
  await assert.rejects(launcher.open("b", "beside", signal), new NotStarted("Todo did not start."));
  assert.deepEqual(calls.filter(call => /^(place|close)/.test(call)), []);
  assert.deepEqual(await launcher.state(signal), { open: "a" });
});

test("a place which the user emptied takes the new app at once", async () => {
  const { launcher, panes, calls, during } = await withNotes();
  during(() => { panes[0]!.beside = false; });
  assert.deepEqual(await launcher.open("b", "beside", signal), { pane: "pane_2" });
  assert.deepEqual(calls.slice(-2), ["panes", "place pane_2 -"]);
});

test("a new app which does not serve in 60 s stays in its tab", async () => {
  const { launcher } = await withNotes();
  assert.deepEqual(await launcher.open("b", "beside", signal), { pane: "pane_2", kept: "Todo is still starting in its own tab." });
  assert.deepEqual(await launcher.state(signal), { open: "a", kept: { id: "b", reason: "Todo is still starting in its own tab." } });
});

test("a refused layout edit or close is given as the reason", async () => {
  const refused = await withNotes();
  refused.fails.add("place");
  refused.during(() => refused.serve("pane_2"));
  assert.deepEqual(await refused.launcher.open("b", "beside", signal), { pane: "pane_2", kept: "Todo is open in its own tab." });
  assert.deepEqual(await refused.launcher.state(signal), { open: "a", kept: { id: "b", reason: "Todo is open in its own tab." } });

  const stuck = await withNotes();
  stuck.fails.add("close");
  stuck.during(() => stuck.serve("pane_2"));
  assert.deepEqual(await stuck.launcher.open("b", "beside", signal), { pane: "pane_2" });
  await setImmediate();
  assert.deepEqual(await stuck.launcher.state(signal),
    { open: "b", kept: { id: "b", reason: "Notes could not be closed. It is in its own tab." } });
});

test("open answers while the old app still closes, and a later refusal becomes the reason", async () => {
  const { launcher, fails, serve, hold, during } = await withNotes();
  const release = hold();
  fails.add("close");
  during(() => serve("pane_2"));
  assert.deepEqual(await launcher.open("b", "beside", signal), { pane: "pane_2" });
  assert.deepEqual(await launcher.state(signal), { open: "b" });
  release();
  await setImmediate();
  assert.deepEqual(await launcher.state(signal),
    { open: "b", kept: { id: "b", reason: "Notes could not be closed. It is in its own tab." } });
});

test("a refused close of an old app says nothing after a later launch", async () => {
  const { launcher, fails, serve, hold, during } = await withNotes();
  const release = hold();
  fails.add("close");
  during(() => serve("pane_2"));
  await launcher.open("b", "beside", signal);
  await launcher.open("b", "beside", signal);
  release();
  await setImmediate();
  assert.deepEqual(await launcher.state(signal), { open: "b" });
});

test("an ended grant stops the launch between two steps", async () => {
  const { launcher, calls, during } = await withNotes();
  const grant = new AbortController();
  during(() => grant.abort());
  await assert.rejects(launcher.open("b", "beside", grant.signal), error => error === grant.signal.reason);
  assert.equal(calls.at(-1), "panes");
});

test("the reason of a first app which stayed in its tab lasts until that pane is gone", async () => {
  const { launcher, panes, fails } = fixture();
  fails.add("place");
  const reason = "Notes is open in its own tab.";
  assert.deepEqual(await launcher.open("a", "beside", signal), { pane: "pane_1", kept: reason });
  for (let n = 0; n < 2; n++) assert.deepEqual(await launcher.state(signal), { kept: { id: "a", reason } });
  panes.length = 0;
  assert.deepEqual(await launcher.state(signal), {});
});

test("a reason ends when its pane closes, also with an app beside", async () => {
  const { launcher, panes, fails, serve, during } = await withNotes();
  fails.add("place");
  during(() => serve("pane_2"));
  await launcher.open("b", "beside", signal);
  panes.splice(1);
  assert.deepEqual(await launcher.state(signal), { open: "a" });
});

test("a new app which cannot close is named as open in its own tab", async () => {
  const { launcher, panes, fails, serve, during } = await withNotes();
  fails.add("close");
  during(() => { serve("pane_2"); panes[0]!.closeable = true; });
  assert.deepEqual(await launcher.open("b", "beside", signal),
    { pane: "pane_1", kept: "Notes asks before it closes. Close it, then open Todo again. Todo is open in its own tab." });
});

test("a layout edit which is done but answered with an error counts as done", async () => {
  const { launcher, calls, fails, serve, during } = fixture();
  fails.add("reply");
  assert.deepEqual(await launcher.open("a", "beside", signal), { pane: "pane_1" });
  assert.deepEqual(calls, ["open a", "place pane_1 -", "panes"]);
  serve("pane_1");
  calls.length = 0;
  during(() => serve("pane_2"));
  assert.deepEqual(await launcher.open("b", "beside", signal), { pane: "pane_2" });
  await setImmediate();
  assert.deepEqual(calls.slice(-4), ["place pane_2 pane_1", "panes", "panes", "close pane_1"]);
  assert.deepEqual(await launcher.state(signal), { open: "b" });
});

test("a new app which goes away soon after it took the place gives it back", async () => {
  const { launcher, panes, calls, serve, during, grace } = await withNotes();
  during(() => serve("pane_2"));
  grace(() => { panes.splice(1); });
  assert.deepEqual(await launcher.open("b", "beside", signal), { pane: "pane_2" });
  await setImmediate();
  assert.equal(panes[0]!.beside, true);
  assert.equal(calls.includes("close pane_1"), false);
  assert.deepEqual(await launcher.state(signal), { open: "a", kept: { id: "b", reason: "Todo did not start." } });
});

test("a later launch in the grace time closes the first old app", async () => {
  const { launcher, panes, calls, serve, during, grace } = await withNotes();
  const gate = Promise.withResolvers<void>();
  grace(() => gate.promise);
  during(() => serve("pane_2"));
  await launcher.open("b", "beside", signal);
  during(() => serve("pane_3"));
  await launcher.open("c", "beside", signal);
  gate.resolve();
  await setImmediate();
  assert.deepEqual(panes.map(row => row.pane), ["pane_3"]);
  assert.equal(calls.includes("place pane_1 -"), false);
  assert.deepEqual(await launcher.state(signal), { open: "c" });
});

test("a launch waits while the old app goes back to its place", async () => {
  const { launcher, panes, serve, during, grace, held } = await withNotes();
  const gate = Promise.withResolvers<void>();
  during(() => serve("pane_2"));
  grace(() => { panes.splice(1); });
  held.set("place pane_1", gate.promise);
  await launcher.open("b", "beside", signal);
  await setImmediate();
  const again = launcher.open("a", "beside", signal);
  gate.resolve();
  assert.deepEqual(await again, { pane: "pane_1" });
  assert.deepEqual(await launcher.state(signal), { open: "a" });
});

test("a new app which stops serving and goes away later gives the place back", async () => {
  const { launcher, panes, calls, serve, during, grace } = await withNotes();
  let waits = 0;
  during(() => serve("pane_2"));
  grace(() => {
    panes[1]!.serving = false;
    during(() => { if (++waits === 3) panes.splice(1); });
  });
  assert.deepEqual(await launcher.open("b", "beside", signal), { pane: "pane_2" });
  await setImmediate();
  assert.equal(panes[0]!.beside, true);
  assert.equal(calls.includes("close pane_1"), false);
  assert.deepEqual(await launcher.state(signal), { open: "a", kept: { id: "b", reason: "Todo did not start." } });
});
