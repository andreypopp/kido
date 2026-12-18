import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { pollUntil, ofType, selfPane } from "./koa-agent-fixture.ts";
import { fresh, posted, realFixture, writeSession } from "./koa-program-fixture.ts";

type App = Awaited<ReturnType<typeof realFixture>>;
const send = (app: App, text: string, mode = "prompt") => app.call("prompt", { text, mode, attachments: [] });
const note = (text: string) => ofType("item", record => record.item.kind === "notify" && record.item.text.text.includes(text));
const state = (app: App) => {
  const found = app.records().filter(ofType("state")).at(-1);
  assert.ok(found);
  return found;
};

test("koa offers its bundled ko skill from a directory removed on exit", { timeout: 10000 }, async t => {
  const app = await realFixture(t, {
    panes: [selfPane()], replies: [],
    extensions: { "skill-path.ts": `import { writeFileSync } from 'node:fs';
export default function(pi) {
  pi.registerCommand('skill-path', { description: 'Report the ko skill path', handler: async () => {
    const skill = pi.getCommands().find(command => command.source === 'skill' && command.name === 'skill:ko');
    writeFileSync('skill-path', skill.sourceInfo.path);
  } });
}` },
  });
  assert.equal((await send(app, '/skill-path')).status, 200);
  const path = await readFile(join(app.cwd, 'skill-path'), 'utf8');
  assert.match(path, new RegExp(`/koa-${app.pid}-[^/]+/skills/ko/SKILL\\.md$`));
  assert.equal(await readFile(path, 'utf8'), await readFile(new URL('./skills/ko/SKILL.md', import.meta.url), 'utf8'));
  assert.equal((await app.call('quit')).status, 200);
  assert.deepEqual(await app.close, [0, null]);
  await assert.rejects(stat(dirname(dirname(dirname(path)))), { code: 'ENOENT' });
});

test("a cancelled switch leaves the old session; a switch and a new session refresh the state; a stale body is refused", async t => {
  const app = await realFixture(t, {
    replies: [],
    extensions: { "cancel.ts": `export default function (pi) { pi.on("session_before_switch", (event) => event.reason === "resume" ? { cancel: true } : undefined); }\n` },
    setup: async ({ cwd, sessions }) => { await writeSession(cwd, sessions, 1, "other"); },
  });
  const before = state(app);
  const rows = await (await app.call("sessionsList", { scope: "current" })).json();
  assert.equal(rows.rows.length, 1);
  assert.deepEqual(await (await app.call("sessionsSwitch", { path: rows.rows[0].path })).json(), { cancelled: true });
  assert.equal(state(app).sessionId, before.sessionId);
  assert.equal(state(app).life.type, "ready");
  const stale = before.sessionId;
  assert.equal((await app.call("sessionsNew")).status, 200);
  await app.until(note("new session"));
  assert.notEqual(state(app).sessionId, stale);
  assert.equal((await app.call("prompt", { sessionId: stale, text: "late", mode: "prompt", attachments: [] })).status, 500);
  await send(app, "/name");
  await app.until(note("Session name: koa"));
  await send(app, "/name  renamed ");
  await app.until(note("Session name set: renamed"));
  assert.equal(state(app).name, "renamed");
  await send(app, "/name");
  await app.until(note("Session name: renamed"));
});

test("each queued prompt carries its own unknown-mention warning, and a removed one posts none", async t => {
  const app = await realFixture(t, { replies: [{ gate: "turn", text: "first answer" }, { text: "second" }, { text: "third" }] });
  await send(app, "start");
  await app.until(ofType("state", record => !!record.turn));
  for (const [text, mode] of [["steer one", "steer"], ["steer two", "steer"], ["later", "follow_up"]] as const) assert.equal((await send(app, text, mode)).status, 200);
  const originalQueue = await app.until(ofType("state", record => record.queue.steering.length === 2 && record.queue.followUp.length === 1));
  let cursor = app.count();
  assert.equal((await app.call("queueRemove", { id: originalQueue.queue.steering[0].id })).status, 200);
  await app.until(ofType("state", record => record.queue.steering.length === 1 && record.queue.steering[0].text === "steer two" && record.queue.followUp[0]?.text === "later"), cursor);
  cursor = app.count();
  const cleared = await (await app.call("queueClear")).json();
  assert.deepEqual([cleared.steering.map((entry: { text: string }) => entry.text), cleared.followUp.map((entry: { text: string }) => entry.text)], [["steer two"], ["later"]]);
  await app.until(ofType("state", record => record.queue.steering.length === 0 && record.queue.followUp.length === 0), cursor);
  assert.equal((await app.call("queueRemove", { id: originalQueue.queue.steering[0].id })).status, 500);
  cursor = app.count();
  for (const [text, mode] of [["dup @ghost", "steer"], ["dup @ghost", "steer"], ["gone @phantom", "follow_up"]] as const) assert.equal((await send(app, text, mode)).status, 200);
  const queued = await app.until(ofType("state", record => record.queue.steering.length === 2 && record.queue.followUp.length === 1), cursor);
  cursor = app.count();
  assert.equal((await app.call("queueRemove", { id: queued.queue.followUp[0].id })).status, 200);
  await app.until(ofType("state", record => record.queue.followUp.length === 0 && record.queue.steering.length === 2), cursor);
  cursor = app.count();
  app.provider.release("turn");
  const warnings = () => app.records().filter(ofType("item")).filter(record => record.item.kind === "notify" && record.item.text.text.includes("no agent")).map(record => record.item.kind === "notify" ? record.item.text.text : "");
  await pollUntil(() => warnings().length >= 2, 10000, "both warnings");
  await app.until(ofType("state", record => !record.turn && record.queue.steering.length === 0), cursor);
  assert.deepEqual(warnings(), ["@ghost matches no agent", "@ghost matches no agent"]);
});

test("reply annotations reach events live and on a rebuild", async t => {
  const app = await realFixture(t, {
    replies: [
      { when: 'spawn', tools: [{ name: 'spawn_agent', args: { topic: 'Questions', name: 'kid', task: 'ask a question', model: 'fake/fake-model' } }] },
      { when: 'spawn', text: 'Child started' },
      { when: 'ask a question', gate: 'question', text: 'Should I proceed?' },
      { when: 'notice from kid', text: 'Report received' },
    ],
    setup: async ({ dir }) => {
      const extensions = join(dir, 'agent', 'extensions'); await mkdir(extensions, { recursive: true });
      await writeFile(join(extensions, 'annotations.ts'), `export default function(pi) {
      pi.on('turn_end', event => { if(event.message.content.some(block => block.type === 'text' && block.text === 'Should I proceed?')) pi.appendEntry('reply-annotations', { reply: { at: event.message.timestamp, block: 0, length: 17 }, annotations: [{ type: 'question', kind: 'yes_no', range: [0, 17], options: [] }] }); });
      pi.registerCommand('back', { description: 'rebuild annotated reply', handler: async (_args, ctx) => { const entry = ctx.sessionManager.getBranch().findLast(entry => entry.type === 'custom' && entry.customType === 'reply-annotations'); pi.appendEntry('test-after-annotation', {}); await ctx.navigateTree(entry.id, { summarize: false }); } });
    }`);
    },
  });
  await send(app, 'spawn');
  const listed = await app.until(ofType('state', record => record.agents.some(agent => agent.name === 'kid')));
  const child = listed.agents.find(agent => agent.name === 'kid'); assert.ok(child?.target.type === 'view');
  const view = await app.subscribe(child.target.id);
  await view.until(ofType('state'));
  const cursor = view.records().length; app.provider.release('question');
  const live = await view.until(ofType('item', record => record.item.kind === 'annotations'), cursor);
  await view.until(ofType('state', record => !record.turn), cursor);
  const before = view.records().length;
  assert.equal((await view.call('prompt', { text: '/back', mode: 'prompt', attachments: [] })).status, 200);
  const rebuilt = await view.until(ofType('reset', record => record.items.some(item => item.kind === 'annotations')), before);
  const annotations = rebuilt.items.filter(item => item.kind === 'annotations');
  assert.equal(annotations.length, 1);
  assert.deepEqual(annotations[0], { ...live.item, revision: 0 });
  const replay = await (await app.subscribe(child.target.id)).until(ofType('reset', record => record.items.some(item => item.kind === 'annotations')));
  assert.deepEqual(replay.items.filter(item => item.kind === 'annotations'), annotations);
});

test("an extension command runs while a turn is busy and a template expands before the provider", async t => {
  const app = await realFixture(t, {
    replies: [...posted("aaaaaaaa", "slow", "turn"), { text: "templated" }],
    extensions: { "cmd.ts": `export default function (pi) { pi.registerCommand("zzcmd", { description: "extension command", handler: async (_a, ctx) => { ctx.ui.notify("pong", "info"); } }); }\n` },
    setup: async ({ dir }) => {
      const agent = join(dir, "agent");
      await mkdir(join(agent, "prompts"), { recursive: true }); await mkdir(join(agent, "skills", "zzskill"), { recursive: true });
      await writeFile(join(agent, "prompts", "zztemplate.md"), "---\ndescription: a template\n---\nGreet $1 warmly\n");
      await writeFile(join(agent, "skills", "zzskill", "SKILL.md"), "---\nname: zzskill\ndescription: a skill\n---\nSkill body\n");
    },
  });
  const options: { label: string; source: string }[] = (await (await app.call("complete", { text: "/zz", pos: 3 })).json()).options;
  assert.deepEqual(options.map(option => [option.label, option.source]).sort(), [["/skill:zzskill", "skill"], ["/zzcmd", "extension"], ["/zztemplate", "prompt"]].sort());
  const labels: string[] = (await (await app.call("complete", { text: "/", pos: 1 })).json()).options.map((option: { label: string }) => option.label);
  assert.equal(labels.filter(label => label === "/model").length, 1);
  await app.call("prompt", { topic: "aaaaaaaa", text: "work", mode: "prompt", attachments: [] });
  await app.until(ofType("state", record => !!record.turn));
  assert.equal((await send(app, "/zzcmd")).status, 200);
  await app.until(note("pong"));
  assert.equal(app.provider.requests.length, 1);
  const cursor = app.count();
  app.provider.release("turn");
  await app.until(ofType("state", record => !record.turn), cursor);
  await send(app, "/zztemplate bob");
  await pollUntil(() => app.provider.requests.length === 3, 10000, "the template prompt");
  assert.match(JSON.stringify(app.provider.requests[2]?.body.messages.at(-1)), /Greet bob warmly/);
});

test("project trust: the startup context has no UI; an untrusted project does not load, a granted one does", async t => {
  for (const decision of ["undecided", "yes"]) {
    const app = await realFixture(t, {
      replies: [],
      extensions: { "trust.ts": `import { appendFileSync } from "node:fs"; export default function (pi) {
        pi.on("project_trust", (_e, ctx) => { appendFileSync(process.env.TRUST_LOG, JSON.stringify({ event: "trust", mode: ctx.mode, hasUI: ctx.hasUI }) + "\\n"); return { trusted: ${JSON.stringify(decision)} }; });
        pi.on("session_start", (_e, ctx) => { appendFileSync(process.env.TRUST_LOG, JSON.stringify({ event: "start", hasUI: ctx.hasUI }) + "\\n"); });
      }\n` },
      setup: async ({ dir, cwd }) => {
        await mkdir(join(cwd, ".pi", "extensions"), { recursive: true });
        await writeFile(join(cwd, ".pi", "extensions", "local.ts"), `export default function (pi) { pi.registerCommand("localcmd", { description: "local", handler: async () => {} }); }\n`);
        await writeFile(join(dir, "trust.log"), "");
      },
      env: { TRUST_LOG: `/tmp/koa-trust-${process.pid}-${decision}.log` },
    });
    const lines = (await readFile(`/tmp/koa-trust-${process.pid}-${decision}.log`, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    assert.deepEqual(lines.find(line => line.event === "trust"), { event: "trust", mode: "rpc", hasUI: false });
    assert.equal(lines.find(line => line.event === "start")?.hasUI, true);
    const labels: string[] = (await (await app.call("complete", { text: "/local", pos: 6 })).json()).options.map((option: { label: string }) => option.label);
    assert.equal(labels.includes("/localcmd"), decision === "yes");
  }
});

test("a turn that an extension starts at session_start survives /new", async t => {
  const app = await realFixture(t, {
    replies: [{ gate: "turn", text: "started reply" }],
    extensions: { "start.ts": `export default function (pi) { pi.on("session_start", (event, ctx) => { ctx.ui.notify("hello startup", "info"); ctx.ui.setStatus("probe", "ready"); if (event.reason === "new") pi.sendUserMessage("hello from start"); }); }\n` },
  });
  await app.until(note("hello startup"));
  const previous = state(app).sessionId, cursor = app.count();
  await app.call("sessionsNew");
  await app.until(note("hello startup"), cursor);
  await app.until(ofType("state", record => record.life.type === "ready" && record.sessionId !== previous && record.statuses.probe === "ready"), cursor);
  await app.until(ofType("state", record => !!record.turn && record.life.type === "ready"), cursor);
  await pollUntil(() => app.provider.requests.length === 1, 10000, "the startup turn request");
  app.provider.release("turn");
  const sealed = await app.until(ofType("item", record => record.item.kind === "work" && record.item.role === "terminal"), cursor);
  const current = state(app), reset = app.records().filter(ofType("reset")).at(-1); assert.ok(reset);
  const { seq, revision } = sealed.item;
  const details = await app.call("runs", { type: "details", topic: "all", view: current.view.id, epoch: reset.epoch, refs: [{ seq, revision }] });
  assert.equal(details.status, 200);
  assert.match(JSON.stringify(await details.json()), /started reply/);
  await app.until(ofType("state", record => !record.turn), cursor);
});

test("an extension's ctx.navigateTree() rebuilds the transcript and puts the entry's text in the composer", async t => {
  const app = await realFixture(t, {
    replies: [],
    extensions: { "tree.ts": `export default function (pi) { pi.registerCommand("back", { description: "back", handler: async (_a, ctx) => { const first = ctx.sessionManager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user"); await ctx.navigateTree(first.id); } }); }\n` },
    setup: async ({ cwd, sessions }) => ["--session", await writeSession(cwd, sessions, 2, "tree")],
  });
  await send(app, "/back");
  await pollUntil(() => state(app).editor?.text === "tree 0", 10000, "the editor text of the first entry");
  const replay = await (await fresh(app, t)).until(ofType("reset"));
  assert.equal(replay.items.filter(item => item.kind === "assistant").length, 0);
});

test("a held switch shows the switching phase, then the old session answers ready again", async t => {
  const gate = join(await mkdtemp(join(tmpdir(), "koa-switch-gate-")), "gate");
  t.after(() => rm(dirname(gate), { recursive: true, force: true }));
  const app = await realFixture(t, {
    replies: [], env: { KOA_GATE: gate },
    extensions: { "hold.ts": `import { existsSync } from "node:fs";\nexport default function (pi) { pi.on("session_before_switch", async event => { if (event.reason !== "resume") return; while (!existsSync(process.env.KOA_GATE)) await new Promise(resolve => setTimeout(resolve, 5)); }); }\n`, "cmd.ts": `export default function (pi) { pi.registerCommand("newsess", { description: "new", handler: async (_a, ctx) => { await ctx.newSession(); } }); }\n` },
    setup: async ({ cwd, sessions }) => { await writeSession(cwd, sessions, 1, "other"); },
  });
  const before = state(app).sessionId;
  const rows = (await (await app.call("sessionsList", { scope: "current" })).json()).rows;
  const cursor = app.count();
  const switched = app.call("sessionsSwitch", { path: rows[0].path });
  await app.until(ofType("state", record => record.life.type === "switching"), cursor);
  assert.equal(state(app).sessionId, before);
  await writeFile(gate, "");
  assert.equal((await switched).status, 200);
  await app.until(ofType('state', record => record.sessionId !== before && record.life.type === 'ready'), cursor);
  const records = app.records().slice(cursor), reset = records.findIndex(ofType('reset'));
  assert.ok(reset >= 0);
  const preceding = records.slice(0, reset).filter(ofType('state')).at(-1);
  const sequence = records.filter(record => record.type === 'state' || record.type === 'reset').map(record => record.type === 'state' ? [record.type, record.sessionId === before ? 'old' : 'new', record.life.type] : [record.type]);
  assert.deepEqual([preceding?.sessionId === state(app).sessionId, preceding?.life.type], [true, 'switching'], JSON.stringify(sequence));
  const resumed = state(app);
  assert.ok(resumed.sessionFile);
  await send(app, "/newsess");
  await pollUntil(() => state(app).sessionId !== resumed.sessionId && state(app).life.type === "ready", 10000, "the new session");
  assert.notEqual(state(app).sessionFile, resumed.sessionFile);
  const replay = await (await fresh(app, t)).until(ofType("reset"));
  assert.equal(replay.items.filter(item => item.kind === "user" || item.kind === "assistant").length, 0);
});

test("an extension dialog expires at its timeout, and only a valid answer closes one", async t => {
  const app = await realFixture(t, {
    replies: [],
    extensions: { "ask.ts": `export default function (pi) {
  pi.registerCommand("ask", { description: "ask", handler: async (_args, ctx) => { ctx.ui.notify("answer:" + await ctx.ui.select("Pick", ["a", "b"], { timeout: 300 }), "info"); } });
  pi.registerCommand("pick", { description: "pick", handler: async (_args, ctx) => { ctx.ui.notify("picked:" + await ctx.ui.select("Pick", ["a", "b"]), "info"); ctx.ui.notify("confirmed:" + await ctx.ui.confirm("Sure", "really?"), "info"); } });
}\n` },
  });
  void send(app, "/ask");
  const shown = await app.until(ofType("state", record => record.dialogs.length === 1));
  assert.equal(shown.dialogs[0]?.method === "select" && shown.dialogs[0].timeout, 300);
  assert.equal(typeof shown.dialogs[0]?.expires, "number");
  await app.until(note("answer:undefined"));
  assert.deepEqual(state(app).dialogs, []);
  const cursor = app.count();
  void send(app, "/pick");
  const select = (await app.until(ofType("state", record => record.dialogs.length === 1), cursor)).dialogs[0];
  assert.ok(select);
  const answer = async (body: object) => app.call("dialog", { id: select.id, ...body });
  assert.equal((await app.call("dialog", { id: "missing", value: "a" })).status, 500);
  assert.equal((await answer({ value: "zzz" })).status, 500);
  assert.equal((await answer({ confirmed: true })).status, 500);
  assert.deepEqual(state(app).dialogs.map(dialog => dialog.id), [select.id]);
  assert.equal((await answer({ value: "b" })).status, 200);
  await app.until(note("picked:b"));
  const confirm = (await app.until(ofType("state", record => record.dialogs.some(dialog => dialog.method === "confirm")), cursor)).dialogs[0];
  assert.ok(confirm);
  assert.equal((await app.call("dialog", { id: confirm.id, value: "yes" })).status, 500);
  assert.equal((await app.call("dialog", { id: confirm.id, confirmed: false })).status, 200);
  await app.until(note("confirmed:false"));
});

test("a resumed or forked session runs in the launch directory, not the directory that the file recorded", async t => {
  for (const flag of ["--session", "--fork"]) {
    let launched = "";
    const app = await realFixture(t, {
      replies: [],
      setup: async ({ dir, cwd, sessions }) => {
        launched = cwd;
        const recorded = join(dir, `recorded${flag}`);
        await mkdir(recorded);
        return [flag, await writeSession(recorded, sessions, 1, "moved")];
      },
    });
    assert.equal(state(app).cwd, launched, flag);
  }
});
