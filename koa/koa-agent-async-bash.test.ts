import { test } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, statSync, existsSync, realpathSync, symlinkSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { makeFixture, selfPane, startSession, customMessages, notices, pollUntil, text, gatedCommand, jobRegistry, logHas, processGone, withEnv, at, jobId, jobLog, jsonRows, get, getStr, rowWhere, liveRegistry, backgroundJob, timerFire, timerDelay } from "./koa-agent-fixture.ts";
import { truncateTail } from "@earendil-works/pi-coding-agent";
import { splitLines, newSplit, streamBatch } from "./koa-agent.ts";

const list = async (s: Awaited<ReturnType<typeof startSession>>) => jsonRows(await s.tool("list_async_bash").execute("l", {}));

test("a local job uses the call cwd and environment, logs both streams, and announces its exact exit", async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const gate = join(fx.dir, "gate");
    const shellUsed = join(fx.dir, "shell-used");
    const shell = join(fx.binDir, "job-shell");
    writeFileSync(shell, `#!/bin/sh\nprintf configured > '${shellUsed}'\nexec /bin/sh "$@"\n`, { mode: 0o700 });
    s.pi.settings.shellPath = shell;
    const command = `printf '%s\\n' "$PWD" "$KO_PANE"; ${gatedCommand(gate, "stdout\n", "stderr\n", 3)}`;
    const abort = new AbortController();
    const result = await s.tool("async_bash").execute("c", { topic: '00000000', command, name: "build" }, abort.signal, undefined, { cwd: fx.dir });
    const job = jobId(result);
    const log = jobLog(result);
    assert.equal(get(result.details, "job", "service"), false);
    assert.match(job, /^j[a-z0-9]{7}$/);
    await pollUntil(() => logHas(log, "stdout\n"));
    assert.equal(readFileSync(log, "utf8"), `${realpathSync(fx.dir)}\npane_1\nstdout\n`);
    assert.equal(statSync(log).mode & 0o777, 0o600);
    assert.equal(readFileSync(shellUsed, "utf8"), "configured");
    abort.abort();
    assert.equal(at(await list(s), 0).state, "running");
    writeFileSync(gate, "");
    await pollUntil(() => notices(s).length === 1);
    assert.match(at(notices(s), 0), new RegExp(`job "build" \\(${job}\\) exit 3`));
    assert.ok(at(notices(s), 0).includes("stdout\nstderr"));
    assert.ok(at(notices(s), 0).endsWith(`log: ${log}`));
    const details = at(customMessages(s, 'ko-notice'), 0).message.details;
    assert.equal(get(details, "kind"), 'job');
    assert.deepEqual(get(details, "job"), { id: job, name: 'build', service: false, log, command, startedAt: get(details, "job", "startedAt"), place: { type: 'machine' }, end: { type: 'exit', code: 3 } });
    assert.ok(getStr(details, "tail").endsWith('stdout\nstderr\n'));
    assert.equal(readFileSync(log, "utf8"), `${realpathSync(fx.dir)}\npane_1\nstdout\nstderr\n`);
    const [{ startedAt, ...row }] = await list(s);
    assert.ok(typeof startedAt === "string" && Number.isFinite(Date.parse(startedAt)));
    assert.deepEqual(row, { job, name: "build", command, state: "ended", end: "exit 3", log });
  } finally { await fx.restore(); }
});

test("async_bash prepends pi's managed bin directory to its default environment", async () => {
  const fx = makeFixture();
  try {
    await withEnv({ PI_CODING_AGENT_DIR: join(fx.dir, "agent") }, async () => {
      const bin = join(fx.dir, "agent", "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "ko-job-env-probe"), "#!/bin/sh\nprintf agent-bin\n", { mode: 0o700 });
      fx.setPanes([selfPane()]);
      const s = await startSession(fx);
      await s.tool("async_bash").execute("a", { topic: '00000000', command: "exec ko-job-env-probe", name: "env" });
      await pollUntil(() => notices(s).length === 1);
      assert.match(at(notices(s), 0), /exit 0/);
      assert.match(at(notices(s), 0), /agent-bin/);
    });
  } finally { await fx.restore(); }
});

test("running jobs and children reserve names, endings release them, and stop prefers the running match", async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const tool = s.tool("async_bash");
    const command = gatedCommand(join(fx.dir, "gate"));
    const twins = await Promise.all([tool.execute("a", { topic: '00000000', command, name: "twin" }), tool.execute("b", { topic: '00000000', command, name: "TWIN" })]);
    assert.equal(twins.filter((r) => text(r).startsWith("started job")).length, 1);
    assert.match(text(at(twins.filter((r) => !text(r).startsWith("started job")), 0)), /already taken/);
    s.entries.push({ type: "custom", customType: "koa.agent", data: { role: "subagent", owner: "self-session", name: "kid", session: "kid-session", model: "m", fork: false, cwd: "/tmp", pane: { instance: "a".repeat(32), pane: "pane_5" } } });
    assert.match(text(await tool.execute("c", { topic: '00000000', command, name: "KID" })), /already taken/);
    assert.match(text(await tool.execute("c", { topic: '00000000', command, name: "" })), /name is required/);
    writeFileSync(join(fx.dir, "gate"), "");
    await pollUntil(() => notices(s).length === 1);
    const again = await tool.execute("again", { topic: '00000000', command: gatedCommand(join(fx.dir, "again")), name: "TWIN" });
    assert.match(text(again), /started job/);
    assert.equal((await list(s)).filter((row) => getStr(row, "name").toLowerCase() === "twin").length, 2);
    const stop = s.tool("stop_async_bash");
    assert.match(text(await stop.execute("s", { job: "twin" })), new RegExp(`stopped job ${jobId(again)}`));
    await pollUntil(async () => rowWhere(await list(s), "job", jobId(again)).state === "ended");
    assert.match(text(await stop.execute("s", { job: "twin" })), new RegExp(`job ${jobId(again)} .*had already ended: stopped`));
  } finally { await fx.restore(); }
});

test("stream batches strip escapes and flush the partial line before the notice", async () => {
  const fx = makeFixture();
  try {
    process.env.KO_STREAM_INTERVAL_MS = "1";
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    await s.emit("agent_start");
    const gate = join(fx.dir, "gate");
    const result = await s.tool("async_bash").execute("c", { topic: '00000000', command: gatedCommand(gate, "\x1b[32mgreen\x1b[0m\n", "partial"), name: "stream", stream: true });
    assert.match(jobLog(result), /\/koa\/[^\/]+\.log$/);
    await pollUntil(() => logHas(jobLog(result), "green"));
    await s.emit("turn_end", { message: { role: 'assistant', stopReason: 'toolUse', content: [] }, toolResults: [{}] });
    assert.ok(at(customMessages(s, "ko-stream"), 0).message.content.endsWith("\ngreen"));
    assert.deepEqual(at(customMessages(s, 'ko-stream'), 0).message.details, { topic: '00000000', from: 'stream', job: { id: jobId(result), name: 'stream', service: false, log: jobLog(result), command: get(result.details, "job", "command"), startedAt: get(result.details, "job", "startedAt"), place: { type: 'machine' } }, batch: 'green', omitted: 0, cut: false });
    writeFileSync(gate, "");
    await pollUntil(() => notices(s).length === 1);
    const messages = s.messages.map((m) => m.message.content);
    assert.match(at(messages, -2), /\npartial$/);
    assert.match(at(messages, -1), /partial/);
    assert.ok(readFileSync(jobLog(result), "utf8").includes("\x1b[32m"));
  } finally { await fx.restore(); }
});

test("busy boundaries hold a second batch until the throttle permits it", async () => {
  const fx = makeFixture();
  try {
    process.env.KO_STREAM_INTERVAL_MS = "10000";
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    await s.emit("agent_start");
    const gate = join(fx.dir, "next");
    const end = join(fx.dir, "end");
    const wait = gatedCommand(gate, "first\n").replace(/^exec /, "");
    const result = await s.tool("async_bash").execute("c", { topic: '00000000', command: `${wait}; ${gatedCommand(end, "second\n")}`, name: "throttle", stream: true });
    const stream = backgroundJob(jobId(result)).mode.stream;
    await pollUntil(() => stream.lines.includes("first"));
    stream.lastBatch -= 10000;
    await s.emit("turn_end", { message: { role: 'assistant', stopReason: 'toolUse', content: [] }, toolResults: [{}] });
    assert.equal(customMessages(s, "ko-stream").length, 1);
    writeFileSync(gate, "");
    await pollUntil(() => stream.lines.includes("second"));
    await s.emit("turn_end", { message: { role: 'assistant', stopReason: 'toolUse', content: [] }, toolResults: [{}] });
    assert.equal(customMessages(s, "ko-stream").length, 1);
    assert.deepEqual(stream.lines, ["second"]);
    stream.lastBatch -= 10000;
    await s.emit("turn_end", { message: { role: 'assistant', stopReason: 'toolUse', content: [] }, toolResults: [{}] });
    assert.equal(customMessages(s, "ko-stream").length, 2);
    assert.match(at(customMessages(s, "ko-stream"), 1).message.content, /\nsecond$/);
    assert.equal(backgroundJob(jobId(result)).state.type, "running");
    writeFileSync(end, "");
    await pollUntil(() => notices(s).length === 1);
  } finally { await fx.restore(); }
});

test("an idle send failure schedules its retry one interval after the attempt", async (t) => {
  const fx = makeFixture();
  try {
    process.env.KO_STREAM_INTERVAL_MS = "10000";
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const result = await s.tool("async_bash").execute("c", { topic: '00000000', command: gatedCommand(join(fx.dir, "gate"), "held\n"), name: "retry", stream: true });
    const stream = backgroundJob(jobId(result)).mode.stream;
    await pollUntil(() => stream.timer !== null);
    const send = t.mock.method(s.pi, "sendMessage", () => { throw new Error("send failed"); });
    try {
      stream.lastBatch -= 10000;
      const fire = timerFire(stream.timer);
      if (stream.timer) clearTimeout(stream.timer);
      const before = performance.now();
      fire();
      assert.equal(send.mock.callCount(), 1);
      assert.ok(stream.lastBatch >= before);
      assert.ok(timerDelay(stream.timer) >= 9900);
      assert.deepEqual(stream.lines, ["held"]);
    } finally { send.mock.restore(); }
  } finally { await fx.restore(); }
});

test("a timer that fires while busy waits for agent_end to send held lines", async () => {
  const fx = makeFixture();
  try {
    process.env.KO_STREAM_INTERVAL_MS = "10000";
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const gate = join(fx.dir, "gate");
    const result = await s.tool("async_bash").execute("c", { topic: '00000000', command: gatedCommand(gate, "held\n"), name: "busy-timer", stream: true });
    const job = backgroundJob(jobId(result));
    const stream = job.mode.stream;
    await pollUntil(() => stream.timer !== null);
    await s.emit("agent_start");
    stream.lastBatch -= 10000;
    const fire = timerFire(stream.timer);
    if (stream.timer) clearTimeout(stream.timer);
    fire();
    assert.deepEqual(customMessages(s, "ko-stream"), []);
    assert.equal(stream.timer, null);
    await s.emit("agent_end");
    await pollUntil(() => customMessages(s, "ko-stream").length === 1);
    assert.match(at(customMessages(s, "ko-stream"), 0).message.content, /\nheld$/);
    assert.equal(job.state.type, "running");
    writeFileSync(gate, "");
    await pollUntil(() => notices(s).length === 1);
  } finally { await fx.restore(); }
});

test("idle stream batches arrive and a final partial line precedes the ending notice", async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    process.env.KO_STREAM_INTERVAL_MS = "5";
    const gate = join(fx.dir, "gate");
    await s.tool("async_bash").execute("c", { topic: '00000000', command: gatedCommand(gate, "first\n", "final"), name: "partial", stream: true });
    await pollUntil(() => customMessages(s, "ko-stream").length === 1);
    assert.match(at(customMessages(s, "ko-stream"), 0).message.content, /\nfirst$/);
    assert.deepEqual(at(customMessages(s, "ko-stream"), 0).opts, { deliverAs: "steer", triggerTurn: true });
    writeFileSync(gate, "");
    await pollUntil(() => notices(s).length === 1);
    assert.match(at(s.messages, -2).message.content, /\nfinal$/);
    assert.equal(at(s.messages, -1).message.customType, "ko-notice");
  } finally { await fx.restore(); }
});

test("stop by name and id stops owned groups, sends no notice, and handles ended and unknown jobs", async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    for (const address of ["name", "id"]) {
      const marker = `koa-job-${fx.dir.split("/").at(-1)}-${address}`;
      const dir = join(fx.dir, marker);
      mkdirSync(dir);
      const sleeper = join(dir, "sleep");
      symlinkSync("/bin/sleep", sleeper);
      const command = `exec '${sleeper}' 30`;
      const result = await s.tool("async_bash").execute("c", { topic: '00000000', command, name: address });
      await pollUntil(async () => !(await processGone(`${marker}/sleep 30`)));
      const before = rowWhere(await list(s), "job", jobId(result));
      assert.equal(before.state, "running", JSON.stringify(before));
      const stopped = await s.tool("stop_async_bash").execute("s", { job: address === "name" ? "NAME" : jobId(result) });
      assert.match(text(stopped), /stopped job/, text(stopped));
      assert.equal(rowWhere(await list(s), "job", jobId(result)).end, "stopped");
      await pollUntil(() => processGone(marker));
    }
    assert.deepEqual(notices(s), []);
    assert.match(text(await s.tool("stop_async_bash").execute("s", { job: "name" })), /had already ended: stopped/);
    assert.equal((await s.tool("stop_async_bash").execute("s", { job: "missing" })).isError, true);
  } finally { await fx.restore(); }
});

for (const exited of [false, true]) test(`stop closes escaped descendant pipes when the shell ${exited ? "already exited" : "exits on stop"}`, async () => {
  const fx = makeFixture();
  const release = join(fx.dir, "escaped-release");
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const ready = join(fx.dir, "escaped-ready");
    const command = `/usr/bin/perl -MPOSIX -e 'POSIX::setsid(); open(my $f, ">", "${ready}") or die $!; close($f); my $until = time() + 10; while (!-e "${release}" && time() < $until) { select(undef, undef, undef, 0.01); } open(my $done, ">", "${release}-done") or die $!; close($done);' & ${exited ? "exit 0" : "wait"}`;
    const result = await s.tool("async_bash").execute("c", { topic: '00000000', command, name: "escaped" });
    const job = backgroundJob(jobId(result));
    await pollUntil(() => existsSync(ready) && (!exited || job.where.child.exitCode !== null));
    const stopped = await s.tool("stop_async_bash").execute("s", { job: job.id });
    assert.match(text(stopped), /stopped job/);
    assert.equal(job.state.type, "ended");
    assert.match(text(stopped), /processes that left the job's process group may still run/);
    assert.equal(rowWhere(await list(s), "job", job.id).end, "stopped");
  } finally { writeFileSync(release, ""); await pollUntil(() => existsSync(`${release}-done`)); await fx.restore(); }
});

test("stop preserves a SIGTERM trap's output without an escape warning", async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const ready = join(fx.dir, "trap-ready");
    const result = await s.tool("async_bash").execute("c", { topic: '00000000', command: `trap 'printf "trap finished\\n"; exit 0' TERM; printf ready > '${ready}'; while :; do :; done`, name: "trap" });
    await pollUntil(() => existsSync(ready));
    const stopped = await s.tool("stop_async_bash").execute("s", { job: jobId(result) });
    assert.match(text(stopped), /stopped job/);
    assert.doesNotMatch(text(stopped), /may still run/);
    assert.match(readFileSync(jobLog(result), "utf8"), /trap finished\n/);
  } finally { await fx.restore(); }
});

test("stop_async_bash refuses to signal an exited leader", async (t) => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const result = await s.tool("async_bash").execute("c", { topic: '00000000', command: "true", name: "ended" });
    await pollUntil(() => notices(s).length === 1);
    const job = backgroundJob(jobId(result));
    const ended = job.state;
    const kill = t.mock.method(process, "kill", () => true);
    try {
      job.state = { type: "running" };
      assert.equal(job.where.child.exitCode, 0);
      const stopped = await s.tool("stop_async_bash").execute("s", { job: jobId(result) });
      assert.match(text(stopped), /stop requested for job .*; it still runs; log:/);
      assert.equal(kill.mock.callCount(), 0);
    } finally {
      if (job.stopping) clearTimeout(job.stopping.timer);
      job.stopping = null;
      job.state = ended;
      kill.mock.restore();
    }
  } finally { await fx.restore(); }
});

test("stop_async_bash accepts an unreaped local job", async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    const gate = join(fx.dir, "exit-gate");
    const result = await s.tool("async_bash").execute("c", { topic: '00000000', command: gatedCommand(gate, "", "", 0), name: "zombie" });
    const job = backgroundJob(jobId(result));
    writeFileSync(gate, "");
    const deadline = Date.now() + 2000;
    let state = "";
    while (Date.now() < deadline) {
      state = spawnSync("/bin/ps", ["-o", "stat=", "-p", String(job.where.child.pid)], { encoding: "utf8", timeout: 1000 }).stdout.trim();
      if (state.startsWith("Z")) break;
    }
    assert.match(state, /^Z/);
    assert.equal(job.where.child.exitCode, null);
    try {
      const stopped = await s.tool("stop_async_bash").execute("s", { job: jobId(result) });
      assert.match(text(stopped), /stopped job/);
    } finally { await pollUntil(() => job.state.type === "ended"); }
  } finally { await fx.restore(); }
});

test("list keeps only the newest 20 ended jobs", async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    for (let i = 0; i < 22; i++) {
      await s.tool("async_bash").execute("c", { topic: '00000000', command: "true", name: `job-${i}` });
      await pollUntil(() => notices(s).length === i + 1);
    }
    const rows = await list(s);
    assert.equal(rows.length, 20);
    assert.equal(at(rows, 0).name, "job-21");
    assert.equal(at(rows, -1).name, "job-2");
  } finally { await fx.restore(); }
});

for (const reason of ["quit", "new", "resume", "fork", "reload"]) {
  test(`${reason} ${reason === "reload" ? "keeps" : "stops"} jobs`, async () => {
    const fx = makeFixture();
    try {
      fx.setPanes([selfPane()]);
      const s = await startSession(fx);
      const gate = join(fx.dir, "gate");
      const result = await s.tool("async_bash").execute("c", { topic: '00000000', command: gatedCommand(gate), name: "live" });
      const owner = liveRegistry();
      await pollUntil(async () => !(await processGone(gate)));
      await s.emit("session_shutdown", { reason });
      if (reason === "reload") {
        assert.equal(jobRegistry(), owner);
        assert.equal(rowWhere(await list(s), "job", jobId(result)).state, "running");
      } else {
        assert.equal(jobRegistry(), owner);
        await pollUntil(async () => (await list(s)).map((row) => row.state).join() === "ended");
        await pollUntil(() => processGone(gate));
      }
      assert.deepEqual(notices(s), []);
    } finally { await fx.restore(); }
  });
}

test("splitLines drops escape sequences and keeps the last state of a progress line", () => {
  const state = newSplit();
  const lines = [
    ...splitLines(state, "\x1b[32mgreen\x1b[0m text\r\n"),
    ...splitLines(state, "10%\r50%\r100%\n"),
    ...splitLines(state, "\x1b]0;a title\x07\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\\n"),
    ...splitLines(state, "\x1bP1$rdcs\x1b\\after dcs\n\x1b_Gi=1;OK\x1b\\apc gone\n\x1b(Bcharset\n"),
    ...splitLines(state, "split \x1b[3"),
    ...splitLines(state, "1mred\x1b[0m\ttab\n"),
    ...splitLines(state, "a\r"),
    ...splitLines(state, "\nb\n"),
  ];
  assert.deepEqual(lines, ["green text", "100%", "link", "after dcs", "apc gone", "charset", "split red\ttab", "a", "b"]);
  assert.equal(state.line, "");
});

test("streamBatch bounds batches and names the output log", () => {
  const batch = streamBatch(truncateTail, Array.from({ length: 2100 }, (_, i) => `line ${i}`), "/tmp/output.log", 5).content.split("\n");
  assert.equal(batch[0], "... 105 lines omitted (log: /tmp/output.log)");
  assert.equal(batch.at(-1), "line 2099");
});

test("held streams bound long complete and partial lines while the log stays complete", async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const s = await startSession(fx);
    await s.emit("agent_start");
    const gate = join(fx.dir, "gate");
    const size = 1024 * 1024;
    const fill = `head -c ${size} /dev/zero | tr '\\000' x`;
    const command = `${fill}; printf '\\n'; ${fill}; ${gatedCommand(gate)}`;
    const result = await s.tool("async_bash").execute("c", { topic: '00000000', command, name: "large", stream: true });
    const job = jobId(result);
    const log = jobLog(result);
    await pollUntil(() => existsSync(log) && statSync(log).size === size * 2 + 1);
    const held = backgroundJob(job);
    const stream = held.mode.stream;
    const bytes = stream.lines.reduce((total: number, line: string) => total + Buffer.byteLength(line) + 1, 0) + Buffer.byteLength(stream.split.line) + stream.carry.length;
    assert.ok(bytes <= 65536, `held ${bytes} stream bytes`);
    assert.equal(stream.held, bytes);
    assert.ok(held.tail.length <= 65536);
    writeFileSync(gate, "");
    await pollUntil(() => notices(s).length === 1);
    const batch = at(customMessages(s, "ko-stream"), 0).message.content;
    assert.equal(batch.split("long lines were truncated").length - 1, 1);
    assert.ok(batch.includes(`... long lines were truncated (log: ${log})`));
    assert.equal(readFileSync(log, "utf8"), "x".repeat(size) + "\n" + "x".repeat(size));
  } finally { await fx.restore(); }
});
