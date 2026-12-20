import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeFixture, selfPane, startSession, notices, pollUntil, text, gatedCommand, movedId, logHas, captureStatusRecords, at, jsonRows, rowWhere, get, getStr, getRows, jobOf, mountTopicView, type ToolResult } from "./koa-agent-fixture.ts";
import { deriveRecords } from './koa-status.ts';
import { allTopics, MESSAGE, TOPIC, type Small } from './koa-topics.ts';
import { parseTopicId } from './records.ts';
import { isRecord } from './text.ts';

const listed = async (s: Awaited<ReturnType<typeof startSession>>) => jsonRows(await s.tool("list_async_bash").execute("l", {}));
const capture = (updates: string[]) => (result: ToolResult) => updates.push(result.content.map((part) => part.text ?? "").join(""));

for (const mode of ['one', 'empty', 'choose', 'off', 'timeout', 'failure', 'invalid'] as const) test(`a moved root bash takes its turn topic (${mode})`, async t => {
  const fx = makeFixture(); t.after(() => fx.restore());
  process.env.KO_JOB_MOVE_MS = '50';
  fx.setPanes([selfPane()]);
  const s = await startSession(fx), root = s.channel.host.self;
  const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb'); assert.ok(A && B);
  const warnings: unknown[] = [], prompts: string[] = [];
  let choose = (_answer: string) => {};
  const held = new Promise<string>(resolve => { choose = resolve; });
  const small: Small | undefined = mode === 'off' ? undefined : { async complete(context, signal) {
    prompts.push(JSON.stringify(context));
    switch (mode) {
      case 'choose': return held;
      case 'timeout': return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      case 'failure': throw Error('small model failed');
      case 'invalid': return '3';
      default: throw Error('one topic does not need a model');
    }
  } };
  const view = mountTopicView(root, fx.dir, { small, warning: error => warnings.push(error), namingDeadlineMs: mode === 'timeout' ? 5 : 5000 }, manager => {
    for (const topic of [A, B]) {
      manager.appendCustomEntry(TOPIC, { topic, change: { type: 'made' } });
      manager.appendCustomEntry(TOPIC, { topic, change: { type: 'name', name: topic === A ? 'Alpha' : 'Beta', by: 'user' } });
    }
    manager.appendCustomEntry(MESSAGE, { type: 'user', topic: A, at: 1, index: 0 });
    manager.appendMessage({ role: 'user', content: 'Start in Alpha', timestamp: 1 });
    if (mode === 'empty') manager.appendMessage({ role: 'user', content: 'No topic on this turn', timestamp: 2 });
  });
  t.after(() => view.close());
  if (mode !== 'one' && mode !== 'empty') view.post('post', B, 'A post in Beta');
  if (mode === 'choose') view.editTopic({ topic: B, change: { type: 'archive', archived: true } });
  const gate = join(fx.dir, 'release'), id = movedId(await s.tool('bash').execute('move', { command: gatedCommand(gate, '', 'done\n') }));
  const job = jobOf(id);
  assert.equal(job.topic, A);
  const record = () => deriveRecords(root, 99).records.find(row => row.id.endsWith('/j/' + id))?.id;
  assert.equal(record(), `topic/00000000-${A}/j/${id}`);
  if (mode === 'choose') {
    await pollUntil(() => prompts.length === 1, 2000, 'classifier request');
    assert.match(prompts[0], /Start in Alpha.*A post in Beta/);
    assert.match(prompts[0], /shell command runs in the background/);
    choose('2');
    await pollUntil(() => job.topic === B, 2000, 'chosen job topic');
    assert.equal(record(), `topic/00000001-${B}/j/${id}`);
    assert.equal(allTopics(view.topics).find(row => row.id === B)?.archived, false);
  } else if (mode === 'timeout' || mode === 'failure' || mode === 'invalid') {
    await pollUntil(() => warnings.length === 1, 2000, 'classifier warning');
  } else assert.deepEqual(prompts, []);
  assert.equal(warnings.length, ['timeout', 'failure', 'invalid'].some(reason => mode === reason) ? 1 : 0);
  writeFileSync(gate, '');
  await pollUntil(() => s.channel.deliveries.some(({ delivery }) => delivery.type === 'custom' && delivery.message.customType === 'ko-notice'), 2000, 'job notice');
  const notice = s.channel.deliveries.at(-1)?.delivery;
  assert.ok(notice?.type === 'custom' && isRecord(notice.message.details));
  assert.equal(notice.message.details.topic, mode === 'choose' ? B : A);
});

test("bash without a timeout moves at the limit, keeps running, and announces the exit", async () => {
  const fx = makeFixture();
  try {
    process.env.KO_JOB_MOVE_MS = "50";
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const gate = join(fx.dir, "gate");
    const result = await s.tool("bash").execute("b", { command: `printf 'before\\n'; ${gatedCommand(gate, "", "after\n", 3)}` });
    const id = movedId(result);
    assert.match(text(result), /still running after 0\.05 s/);
    assert.match(text(result), /output so far:/);
    const rows = await listed(s);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].job, id);
    assert.equal(rows[0].name, id);
    assert.equal(rows[0].state, "running");
    await pollUntil(() => logHas(getStr(at(rows, 0), "log"), "before\n"));
    writeFileSync(gate, "");
    await pollUntil(() => notices(s).length === 1);
    assert.match(at(notices(s), 0), /exit 3/);
    assert.match(at(notices(s), 0), /before\nafter/);
  } finally { await fx.restore(); }
});

test("a short timeout stops bash without moving it, while a longer timeout becomes the job deadline", async () => {
  const fx = makeFixture();
  try {
    process.env.KO_JOB_MOVE_MS = "50";
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    await assert.rejects(s.tool("bash").execute("short", { command: gatedCommand(join(fx.dir, "short")), timeout: 0.02 }), /Command timed out after 0\.02 seconds/);
    assert.deepEqual(await listed(s), []);
    assert.deepEqual(notices(s), []);
    const result = await s.tool("bash").execute("long", { command: gatedCommand(join(fx.dir, "long")), timeout: 0.5 });
    const id = movedId(result);
    await pollUntil(() => notices(s).length === 1);
    assert.match(at(notices(s), 0), /timed out after 0\.5 s/);
    assert.equal(rowWhere(await listed(s), "job", id).end, "timed out after 0.5 s");
    const equal = await s.tool("bash").execute("equal", { command: gatedCommand(join(fx.dir, "equal")), timeout: 0.05 });
    movedId(equal);
    await pollUntil(() => notices(s).length === 2);
    assert.match(at(notices(s), 1), /timed out after 0\.05 s/);
  } finally { await fx.restore(); }
});

test("foreground bash keeps pi's settings, cwd, environment and exit result and leaves no registry row", async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const used = join(fx.dir, "shell-used");
    const shell = join(fx.binDir, "custom-shell");
    writeFileSync(shell, `#!/bin/sh\nprintf used > '${used}'\nexec /bin/sh "$@"\n`, { mode: 0o700 });
    s.pi.settings.shellPath = shell;
    s.pi.settings.shellCommandPrefix = "export KO_PREFIX=prefix";
    const result = await s.tool("bash").execute("b", { command: "printf '%s|%s|%s' \"$KO_PREFIX\" \"$PI_SESSION_ID\" \"$PWD\"; exit 7" }, undefined, undefined, { cwd: fx.dir, sessionManager: { getSessionId: () => "call-session", getSessionFile: () => undefined } });
    assert.equal(result.isError, true);
    assert.equal(get(result.structuredContent, "exit_code"), 7);
    assert.ok(text(result).startsWith(`prefix|call-session|${realpathSync(fx.dir)}`));
    assert.equal(readFileSync(used, "utf8"), "used");
    assert.deepEqual(await listed(s), []);
    assert.deepEqual(notices(s), []);
  } finally { await fx.restore(); }
});

test("another extension's bash is not replaced and async_bash still works", async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx, { bashSource: "/extensions/other.ts" });
    assert.equal(s.tools.has("bash"), false);
    assert.equal(s.pi.getAllTools().find((tool) => tool.name === "bash")?.sourceInfo.path, "/extensions/other.ts");
    await s.tool("async_bash").execute("a", { topic: '00000000', command: "printf async", name: "still-available" });
    await pollUntil(() => notices(s).length === 1);
    assert.match(at(notices(s), 0), /async/);
  } finally { await fx.restore(); }
});

test("a reload moves a running bash call and preserves its output without an old-instance notice", async (t) => {
  const output = captureStatusRecords(t);
  const fx = makeFixture();
  try {
    process.env.KO_JOB_MOVE_MS = "10000";
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const gate = join(fx.dir, "gate");
    const updates: string[] = [];
    const work = s.tool("bash").execute("b", { command: `printf 'before\\n'; ${gatedCommand(gate, "", "after\n")}` }, undefined, capture(updates));
    await pollUntil(() => updates.some((u) => u?.includes("before")));
    const records = () => fx.posts(`/panes/${process.env.KO_PANE}/status`).flatMap(report => getRows(report, "records")).filter(record => record.state === "working");
    assert.equal(records().length, 0);
    await s.emit("session_shutdown", { reason: "reload" });
    assert.equal(records().length, 1);
    assert.deepEqual(output, []);
    const id = movedId(await work);
    const log = getStr(rowWhere(await listed(s), "job", id), "log");
    writeFileSync(gate, "");
    await pollUntil(async () => rowWhere(await listed(s), "job", id).state === "ended");
    assert.equal(readFileSync(log, "utf8"), "before\nafter\n");
    assert.deepEqual(notices(s), []);
  } finally { await fx.restore(); }
});

test("a moved log starts with only the held 64 KiB and marks the earlier cut", async () => {
  const fx = makeFixture();
  try {
    process.env.KO_JOB_MOVE_MS = "10000";
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const gate = join(fx.dir, "gate");
    const before = "x".repeat(70000) + "\nTAIL\n";
    const updates: string[] = [];
    const work = s.tool("bash").execute("b", { command: gatedCommand(gate, before, "done\n") }, undefined, capture(updates));
    await pollUntil(() => updates.some((u) => u?.includes("TAIL")));
    await s.emit("session_shutdown", { reason: "reload" });
    const result = await work;
    const log = getStr(rowWhere(await listed(s), "job", movedId(result)), "log");
    const marker = "--- earlier output is cut; this log starts with the last 64 KiB before the move ---\n";
    await pollUntil(() => existsSync(log) && readFileSync(log).length >= marker.length + 65536);
    assert.equal(readFileSync(log, "utf8"), marker + before.slice(-65536));
    assert.match(text(result), /TAIL/);
    writeFileSync(gate, "");
    await pollUntil(() => logHas(log, "TAIL\ndone\n"));
  } finally { await fx.restore(); }
});

test("invalid timeouts do not spawn a foreground command", async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    for (const timeout of [0, -1, NaN, Infinity]) await assert.rejects(s.tool("bash").execute("b", { command: "true", timeout }), /Invalid timeout/);
    assert.deepEqual(notices(s), []);
  } finally { await fx.restore(); }
});
