import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile, rm, readFile, realpath, stat, symlink, mkdir, appendFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { join, resolve } from "node:path";
import { repository } from "./testdata/repository.ts";
import { fakeKo, readKoCalls } from "./testdata/ko.ts";
import type { Contents } from "./records.ts";
import { readState, rpc } from "./testdata/rpc.ts";
import { sse } from "../webview/app/app-fixture.ts";

const program = resolve("../build/kodiff/bin/kodiff");
async function browserFixture(t: TestContext) {
  const root = await mkdtemp("/tmp/kodiff-program-");
  const env = { PATH: `${root}:${process.env.PATH}`, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const repo = join(root, "repo");
  const children = new Set<ReturnType<typeof spawn>>();
  t.after(async () => {
    await Promise.all([...children].map(child => new Promise<void>(resolve => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 1000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
      child.kill("SIGTERM");
    })));
    await rm(root, { recursive: true, force: true });
  });
  for (const name of ["open", "xdg-open"]) await writeFile(join(root, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return { root, repo, env, async start(args: string[], input: string | Buffer, cwd = root, path = env.PATH, pane?: string) {
    const child = spawn(program, ["--ko-browser", ...args], { cwd, env: { ...env, PATH: path, ...(pane ? { KO_PANE: pane, EDITOR: "nvim" } : {}) }, stdio: "pipe" });
    children.add(child);
    child.once("exit", () => children.delete(child));
    const exited = once(child, "exit", { signal: t.signal });
    void exited.catch(() => {});
    let output = "", errors = "";
    child.stderr.on("data", bytes => { errors += bytes; });
    const url = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(Error(`URL deadline: ${errors}`)); }, 5000);
      child.stdout.on("data", bytes => { output += bytes; const found = output.match(/http:\/\/127\.0\.0\.1:\d+\//); if (found) { clearTimeout(timer); resolve(found[0]); } });
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", code => { clearTimeout(timer); reject(Error(`exit ${code}: ${errors}`)); });
    });
    child.stdin.end(input);
    const base = await url;
    return { child, exited, url: base, call: (name: string, args?: unknown[], signal = AbortSignal.timeout(5000)) => rpc(base, name, args, AbortSignal.any([signal, t.signal])) };
  } };
}

test("built browser program reports input failures", async t => {
  const { root, repo, env, start } = await browserFixture(t);
  await repository(repo, env);
  const noGit = join(root, "no-git");
  await mkdir(noGit);
  for (const name of ["node", "open", "xdg-open"]) await symlink(name === "node" ? process.execPath : join(root, name), join(noGit, name));
  for (const [args, input, failure, cwd, path] of [
    [[], "", "empty", root, env.PATH],
    [[], "not a patch", "not_a_patch", root, env.PATH],
    [[], Buffer.alloc(64 * 1024 * 1024 + 1, 120), "too_large", root, env.PATH],
    [["HEAD"], "", "no_repository", root, env.PATH],
    [["missing"], "", "bad_range", repo, env.PATH],
    [["HEAD..HEAD"], "", "empty", repo, env.PATH],
    [["HEAD"], "", "git", root, noGit],
  ] as const) {
    const running = await start([...args], input, cwd, path);
    const state = await readState(running.call("state"));
    assert.equal(state.input.type === "failed" && state.input.failure.type, failure);
    if (state.input.type === "failed" && state.input.failure.type === "no_repository") assert.equal(state.input.failure.directory, await realpath(cwd));
    assert.deepEqual(await running.call("patch").then(response => response.json()), { message: "No patch" });
    assert.equal((await running.call("quit")).status, 204);
    assert.deepEqual(await running.exited, [0, null]);
  }
});

test("built browser program serves a worker and stdin review calls", async t => {
  const { start } = await browserFixture(t);
  const patch = await readFile(new URL("testdata/fixture.patch", import.meta.url), "utf8");
  const stdin = await start([], patch);
  assert.equal(await stdin.call("patch").then(response => response.text()), patch);
  assert.deepEqual(await stdin.call("agents").then(response => response.json()), { type: "unavailable", message: "Run kodiff in a ko pane to send to an agent." });
  assert.equal(await stdin.call("file", [0]).then(response => response.json()), null);
  assert.match(await fetch(stdin.url).then(response => response.text()), /<!doctype html>/i);
  const worker = await stdin.call("worker");
  assert.equal(worker.status, 200);
  assert.match(worker.headers.get("content-type") ?? "", /^text\/javascript/);
  assert.equal(await worker.text(), await readFile(resolve("../build/kodiff-worker/worker.txt"), "utf8"));
  const reader = sse(await stdin.call("events"));
  assert.equal(await reader.frame(), 'data: {"type":"review","revision":0}');
  assert.equal(await reader.frame(), 'data: {"type":"editor"}');
  const review = { comments: [{ id: "one", file: 0, place: { type: "file" }, text: "Review" }], viewed: [0], layout: "stacked", wrap: false, tree: "hidden" };
  const save = (at: number, next: unknown) => stdin.call("review", [at, next]).then(response => response.json());
  assert.deepEqual(await save(0, review), { type: "saved", revision: 1 });
  assert.equal(await reader.frame(), 'data: {"type":"review","revision":1}');
  assert.deepEqual(await save(0, { ...review, comments: [] }), { type: "stale", revision: 1, review });
  assert.deepEqual(await stdin.call("send", [0, "target", "text", ["one"]]).then(response => response.json()), { type: "stale", revision: 1, review });
  const reloaded = await readState(stdin.call("state"));
  assert.deepEqual(reloaded.review, review);
  for (const next of [{ ...review, viewed: [-1] }, { ...review, comments: [review.comments[0], review.comments[0]] }]) assert.deepEqual(await save(1, next), { message: "Invalid review" });
  const unchanged = await readState(stdin.call("state"));
  assert.equal(unchanged.revision, 1);
  await reader.close();
  stdin.child.kill("SIGTERM"); assert.deepEqual(await stdin.exited, [0, null]);
});

test("built browser program opens previews and follows draft editor events", async t => {
  let phase = "prepare editor fixture";
  t.signal.addEventListener("abort", () => { if (t.signal.reason) t.diagnostic(`Last phase: ${phase}`); }, { once: true });
  const { root, repo, env, start } = await browserFixture(t);
  await repository(repo, env);
  await fakeKo(root);
  const git = await start(["HEAD"], "ignored", repo, env.PATH, "pane_9");
  const state = await readState(git.call("state"));
  if (state.input.type !== "diff" || state.input.source.type !== "git") throw Error("git source missing");
  const entries = state.input.source.entries;
  const block = entries.findIndex(entry => entry.path === "src/block.ts");
  const file: Contents = await git.call("file", [block]).then(async response => JSON.parse(await response.text()));
  assert.match(file.new ?? "", /added1/);
  for (const index of [999, entries.findIndex(entry => entry.binary)]) assert.equal(await git.call("file", [index]).then(response => response.json()), null);
  const openFile = (entry: number, line?: number) => git.call("fileOpen", line === undefined ? [entry] : [entry, line]);
  const text = await openFile(block, 50);
  assert.equal(text.status, 200, "a review entry can open a file");
  assert.deepEqual(await text.json(), { type: "opened", pane: "pane_12" });
  const calls = (await readKoCalls(root));
  const placement = calls.find(call => call.args.at(-1) === "/layout" && call.args.includes("PUT"));
  assert.ok(placement);
  const float = JSON.parse(placement.input).layout.sessions[0].floats.at(-1);
  assert.deepEqual([float.x, float.y, float.cols, float.rows, float.cell_px], [20, 8, 96, 36, { width: 8, height: 16 }]);
  const created = float.pane.new;
  assert.equal(created.parent, "pane_9");
  assert.deepEqual(created.command.argv.slice(-3), ["nvim", "+50", join(await realpath(repo), "src/block.ts")]);
  const binary = entries.findIndex(entry => entry.binary);
  const preview = await openFile(binary).then(async response => JSON.parse(await response.text()));
  if (preview.type !== "preview") assert.fail(JSON.stringify(preview));
  const bytes = await git.call("filePreview", [preview.token]);
  assert.equal(bytes.status, 200);
  assert.match(bytes.headers.get("content-disposition") ?? "", /^inline; filename="[^"]+"; filename\*=UTF-8''/);
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), Buffer.from([0, 3, 4, 5]));
  assert.deepEqual(await git.call("filePreview", ["made-up"]).then(response => response.json()), { message: "Preview is not available" });
  assert.deepEqual(await openFile(999).then(response => response.json()), { message: "File is not available" });
  assert.deepEqual(await openFile(block, 0).then(response => response.json()), { message: "Invalid file or line" });
  const edit = (opener: string, text: string) => git.call("editorOpen", [opener, text]);
  const result = () => git.call("editorStatus", ["review-draft"]).then(response => response.json());
  const ack = () => git.call("editorAck", ["review-draft"]).then(response => response.json());
  phase = "open editor";
  const opened = await edit("review-draft", "Before");
  assert.equal(opened.status, 200, "Control-G opens a child float");
  assert.deepEqual(await opened.json(), { type: "opened", pane: "pane_12" });
  assert.deepEqual(await edit("review-draft", "Ignored").then(response => response.json()), { type: "opened", pane: "pane_12" });
  assert.deepEqual(await edit("other-draft", "Other").then(response => response.json()), { type: "busy" });
  assert.deepEqual(await git.call("editorStatus", ["other-draft"]).then(response => response.json()), { type: "busy" });
  assert.deepEqual(await result(), { type: "editing", pane: "pane_12" });
  const draftCalls = (await readKoCalls(root));
  const draftPlacement = draftCalls.filter(call => call.args.at(-1) === "/layout" && call.args.includes("PUT"));
  assert.equal(draftPlacement.length, 2, "repeat did not place another float");
  const draft = JSON.parse(draftPlacement[1].input).layout.sessions[0].floats.at(-1).pane.new;
  assert.equal(draft.close, "on_exit");
  const draftPath = draft.command.argv.at(-1);
  assert.match(draftPath, /\/kodiff-draft-pane_9\.md$/);
  assert.equal((await stat(draftPath)).mode & 0o777, 0o600);
  assert.equal(await readFile(draftPath, "utf8"), "Before");
  phase = "read initial stream frames";
  const updates = sse(await git.call("events"));
  assert.equal(await updates.frame(), 'data: {"type":"review","revision":0}');
  assert.equal(await updates.frame(), 'data: {"type":"editor"}');
  phase = "dock editor";
  await writeFile(draftPath, "After\n");
  await writeFile(join(root, "editor-exit"), "dock");
  const docked = Date.now() + 2000;
  for (;;) {
    if (await stat(join(root, "editor-docked")).catch(() => undefined)) break;
    if (Date.now() >= docked) assert.fail("fake did not dock the editor");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  phase = "read editor completion frame";
  await writeFile(join(root, "editor-exit"), "0");
  assert.equal(await updates.frame(), 'data: {"type":"editor"}');
  assert.deepEqual(await result(), { type: "finished", result: { type: "changed", text: "After" } });
  await assert.rejects(() => stat(draftPath), { code: "ENOENT" });
  assert.deepEqual(await ack(), { type: "acknowledged" });
  assert.deepEqual(await result(), { type: "idle" });
  await updates.close();
  for (const outcome of ["7", "remove", "quit"]) {
    phase = `editor outcome ${outcome}`;
    assert.deepEqual(await edit("review-draft", "Keep").then(response => response.json()), { type: "opened", pane: "pane_12" });
    const calls = await readKoCalls(root);
    const placed = calls.findLast(call => call.args.at(-1) === "/layout" && call.args.includes("PUT"));
    assert.ok(placed);
    const path = JSON.parse(placed.input).layout.sessions[0].floats.at(-1).pane.new.command.argv.at(-1);
    assert.equal(await readFile(path, "utf8"), "Keep");
    if (outcome === "quit") {
      assert.equal((await git.call("quit")).status, 204); assert.deepEqual(await git.exited, [0, null]);
    } else {
      await writeFile(path, "Do not replace");
      await writeFile(join(root, "editor-exit"), outcome);
      const deadline = Date.now() + 3000;
      for (;;) {
        const state = await result();
        if (JSON.stringify(state) === JSON.stringify({ type: "finished", result: { type: "unchanged" } })) break;
        if (Date.now() >= deadline) assert.fail(JSON.stringify(state));
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.deepEqual(await ack(), { type: "acknowledged" });
    }
    await assert.rejects(() => stat(path), { code: "ENOENT" });
    assert.equal((await readKoCalls(root)).filter(call => call.args.includes("DELETE") && call.args.at(-1) === "/panes/pane_12").length, 2 + ["7", "remove", "quit"].indexOf(outcome));
  }
});

test("built browser program reports usage errors", async t => {
  const { root, env } = await browserFixture(t);
  for (const [args, code] of [[["--help"], 0], [["-bad"], 124], [["one", "two"], 124], [["--", "file"], 124]] as const) {
    const child = spawn(program, ["--ko-browser", ...args], { cwd: root, env, stdio: "pipe" });
    let out = "", err = "";
    child.stdout.on("data", bytes => { out += bytes; }); child.stderr.on("data", bytes => { err += bytes; });
    child.stdin.end();
    assert.equal((await once(child, "exit"))[0], code);
    assert.match(code ? err : out, code ? /Unknown option|Expected at most one range|Paths cannot be used/ : /^Usage: \[options\][\s\S]*\[RANGE\] \[-- PATH\.\.\.\]/);
  }
});

test("page pane reads the working tree, handles close and follows stdin lifetime", async () => {
  const root = await mkdtemp("/tmp/kodiff-page-");
  const env = { PATH: `${root}:${process.env.PATH}`, HOME: root, KO_PANE: "pane_9", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const repo = join(root, "repo");
  let socketPath: string | undefined;
  const relay = createServer((incoming, outgoing) => {
    const upstream = request({ socketPath, path: incoming.url, method: incoming.method, headers: incoming.headers }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    upstream.on("error", () => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(); });
    outgoing.on("close", () => upstream.destroy());
    incoming.pipe(upstream);
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const address = relay.address();
  if (!address || typeof address === "string") assert.fail("Missing relay address");
  const url = `http://127.0.0.1:${address.port}/`;
  const signal = AbortSignal.timeout(9000);
  let child: ReturnType<typeof spawn> | undefined;
  async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
    const end = performance.now() + 2000;
    for (;;) {
      const value = await read();
      if (value !== undefined) return value;
      if (performance.now() >= end) throw Error(`Page pane test deadline: ${errors}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  let errors = "";
  try {
    await repository(repo, env);
    await writeFile(join(repo, "untracked.ts"), "export const value = 42;\n");
    await fakeKo(root, "page");
    for (const scenario of ["stream", "no page with comments", "no comments", "pipe end"] as const) {
      for (const file of ["ko-calls.jsonl", "webview-socket", "messages", "message-answers"]) await writeFile(join(root, file), "");
      const range = scenario === "no comments" ? `a\u0001\u0085${"é".repeat(100)}` : undefined;
      const running = spawn(program, range === undefined ? [] : [range], { cwd: repo, env, stdio: "pipe" });
      child = running;
      errors = "";
      running.stderr.on("data", bytes => { errors += bytes; });
      running.stdin.on("error", () => {});
      const exit = once(running, "exit", { signal });
      void exit.catch(() => {});
      running.stdin.write("not a patch\n");
      socketPath = await until(async () => await readFile(join(root, "webview-socket"), "utf8") || undefined);
      const call = (name: string, args?: unknown[]) => rpc(url, name, args, signal);
      const state = await readState(call("state"));
      if (range !== undefined) {
        assert.equal(state.input.type, "failed");
        if (state.input.type === "failed") assert.equal(state.input.label, range);
      } else {
        if (state.input.type !== "diff" || state.input.source.type !== "git") assert.fail(JSON.stringify(state.input));
        assert.equal(state.input.source.label, "working tree");
        assert.deepEqual(state.input.source.entries, [{ path: "untracked.ts" }]);
      }
      const status = (await readKoCalls(root)).find(call => call.args.at(-1) === "/panes/pane_9/status");
      assert.ok(status);
      assert.deepEqual(JSON.parse(status.input), { type: "set", id: "", app: "kodiff", state: "idle", closeable: true,
        title: range === undefined ? "kodiff: working tree" : `kodiff: a${"é".repeat(91)}` });
      if (scenario === "stream" || scenario === "no page with comments") {
        const review = { ...state.review, comments: [{ id: "one", file: 0, place: { type: "file" }, text: "Unsent" }] };
        assert.deepEqual(await call("review", [state.revision, review]).then(response => response.json()), { type: "saved", revision: 1 });
      }
      const close = (id: string) => appendFile(join(root, "messages"), JSON.stringify({ kind: "close", id, from: { type: "user" }, text: "" }) + "\n");
      if (scenario === "stream") {
        const reader = sse(await call("events"));
        assert.equal(await reader.frame(), 'data: {"type":"review","revision":1}');
        assert.equal(await reader.frame(), 'data: {"type":"editor"}');
        await close("first-close");
        assert.equal(await reader.frame(), 'data: {"type":"close"}');
        assert.equal((await call("state")).status, 200);
        await close("second-close");
        assert.equal(await reader.frame(), 'data: {"type":"close"}');
        assert.equal((await call("quit")).status, 204);
        await reader.close();
      } else if (scenario === "pipe end") running.stdin.end();
      else {
        await close("first-close");
        if (scenario === "no page with comments") {
          await until(async () => {
            const answers = await readFile(join(root, "message-answers"), "utf8");
            return answers.includes('"type":"ack","id":"first-close"') || undefined;
          });
          assert.equal((await call("state")).status, 200);
          await close("second-close");
        }
      }
      assert.deepEqual(await exit, [0, null], errors);
    }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit", { signal: AbortSignal.timeout(2000) });
      child.kill();
      await exit;
    }
    relay.closeAllConnections(); relay.close();
    await rm(root, { recursive: true, force: true });
  }
});
