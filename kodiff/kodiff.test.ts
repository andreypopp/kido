import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile, rm, readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { repository } from "./testdata/repository.ts";
import { fakeKo, readKoCalls } from "./testdata/ko.ts";
import type { Contents, State } from "./records.ts";

const program = resolve("../build/kodiff/share/kodiff/kodiff.js");
test("built program routes, input failures, usage and exits", async () => {
  const root = await mkdtemp("/tmp/kodiff-program-");
  const env = { PATH: `${root}:${process.env.PATH}`, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  for (const name of ["open", "xdg-open"]) await writeFile(join(root, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const repo = join(root, "repo");
  const children = new Set<ReturnType<typeof spawn>>();
  try {
    await repository(repo, env);
    async function start(args: string[], input: string | Buffer, cwd = root, path = env.PATH, pane?: string) {
      const child = spawn(process.execPath, [program, "--browser", ...args], { cwd, env: { ...env, PATH: path, ...(pane ? { KO_PANE: pane, EDITOR: "nvim" } : {}) }, stdio: "pipe" });
      children.add(child);
      child.once("exit", () => children.delete(child));
      const exited = once(child, "exit");
      let output = "", errors = "";
      child.stderr.on("data", bytes => { errors += bytes; });
      const url = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => { child.kill(); reject(Error(`URL deadline: ${errors}`)); }, 5000);
        child.stdout.on("data", bytes => { output += bytes; const found = output.match(/http:\/\/127\.0\.0\.1:\d+\//); if (found) { clearTimeout(timer); resolve(found[0]); } });
        child.once("error", error => { clearTimeout(timer); reject(error); });
        child.once("exit", code => { clearTimeout(timer); reject(Error(`exit ${code}: ${errors}`)); });
      });
      child.stdin.end(input);
      return { child, exited, url: await url };
    }
    for (const [args, input, failure, cwd, path] of [
      [[], "", "empty", root, env.PATH],
      [[], "not a patch", "not_a_patch", root, env.PATH],
      [[], Buffer.alloc(64 * 1024 * 1024 + 1, 120), "too_large", root, env.PATH],
      [["HEAD"], "", "no_repository", root, env.PATH],
      [["missing"], "", "bad_range", repo, env.PATH],
      [["HEAD..HEAD"], "", "empty", repo, env.PATH],
      [["HEAD"], "", "git", root, root],
    ] as const) {
      const running = await start([...args], input, cwd, path);
      const state: State = JSON.parse(await fetch(`${running.url}state`).then(response => response.text()));
      assert.equal(state.input.type === "failed" && state.input.failure.type, failure);
      if (state.input.type === "failed" && state.input.failure.type === "no_repository") assert.equal(state.input.failure.directory, await realpath(cwd));
      assert.equal((await fetch(`${running.url}patch`)).status, 404);
      await fetch(`${running.url}quit`, { method: "POST" });
      assert.deepEqual(await running.exited, [0, null]);
    }
    const patch = await readFile(new URL("testdata/fixture.patch", import.meta.url), "utf8");
    const stdin = await start([], patch);
    assert.equal(await fetch(`${stdin.url}patch`).then(response => response.text()), patch);
    assert.deepEqual(JSON.parse(await fetch(`${stdin.url}agents`).then(response => response.text())), { type: "unavailable", message: "Run kodiff in a ko pane to send to an agent." });
    assert.equal((await fetch(`${stdin.url}file?entry=0`)).status, 404);
    assert.match(await fetch(stdin.url).then(response => response.text()), /<!doctype html>/i);
    const worker = await fetch(`${stdin.url}worker.js`);
    assert.equal(worker.status, 200);
    assert.match(worker.headers.get("content-type") ?? "", /^text\/javascript/);
    assert.equal(await worker.text(), await readFile(resolve("../build/kodiff/share/kodiff/worker.js"), "utf8"));
    const events = await fetch(`${stdin.url}events`, { signal: AbortSignal.timeout(5000) });
    if (!events.body) throw Error("Missing event stream");
    const reader = events.body.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: review\ndata: 0/);
    const review = { comments: [{ id: "one", file: 0, place: { type: "file" }, text: "Review" }], viewed: [0], layout: "stacked", wrap: false, tree: "hidden" };
    const put = (body: unknown) => fetch(`${stdin.url}review`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const saved = await put({ revision: 0, review });
    assert.equal(saved.status, 200); assert.deepEqual(await saved.json(), { revision: 1 });
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: review\ndata: 1/);
    const stale = await put({ revision: 0, review: { ...review, comments: [] } });
    assert.equal(stale.status, 409); assert.deepEqual(await stale.json(), { revision: 1, review });
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: review\ndata: 1/);
    const reloaded: State = JSON.parse(await fetch(`${stdin.url}state`).then(response => response.text()));
    assert.deepEqual(reloaded.review, review);
    for (const body of [[], { revision: 1, review: { ...review, viewed: [-1] } }, { revision: 1, review: { ...review, comments: [review.comments[0], review.comments[0]] } }]) assert.equal((await put(body)).status, 400);
    assert.equal((await fetch(`${stdin.url}review`, { method: "PUT", body: "{" })).status, 400);
    const unchanged: State = JSON.parse(await fetch(`${stdin.url}state`).then(response => response.text()));
    assert.equal(unchanged.revision, 1);
    await reader.cancel();
    stdin.child.kill("SIGTERM"); assert.deepEqual(await stdin.exited, [0, null]);
    await fakeKo(root);
    const git = await start(["HEAD"], "ignored", repo, env.PATH, "pane_9");
    const state: State = JSON.parse(await fetch(`${git.url}state`).then(response => response.text()));
    if (state.input.type !== "diff" || state.input.source.type !== "git") throw Error("git source missing");
    const entries = state.input.source.entries;
    const block = entries.findIndex(entry => entry.path === "src/block.ts");
    const file: Contents = JSON.parse(await fetch(`${git.url}file?entry=${block}`).then(response => response.text()));
    assert.match(file.new ?? "", /added1/);
    for (const index of [999, entries.findIndex(entry => entry.binary)]) assert.equal((await fetch(`${git.url}file?entry=${index}`)).status, 404);
    const openFile = (entry: number, line?: number) => fetch(`${git.url}file/open`, { method: "POST", body: JSON.stringify({ entry, line }) });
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
    const preview = await openFile(binary).then(response => response.json());
    if (!preview || typeof preview !== "object" || !("type" in preview) || preview.type !== "preview" || !("url" in preview) || typeof preview.url !== "string") assert.fail(JSON.stringify(preview));
    const bytes = await fetch(new URL(preview.url, git.url));
    assert.equal(bytes.status, 200);
    assert.match(bytes.headers.get("content-disposition") ?? "", /^inline; filename\*=UTF-8''/);
    assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), Buffer.from([0, 3, 4, 5]));
    assert.equal((await fetch(`${git.url}file/preview?token=made-up`)).status, 404);
    assert.equal((await openFile(999)).status, 404);
    assert.equal((await openFile(block, 0)).status, 400);
    const edit = (opener: string, text: string) => fetch(`${git.url}editor`, { method: "POST", body: JSON.stringify({ opener, text }) });
    const result = () => fetch(`${git.url}editor?opener=review-draft`).then(response => response.json());
    const opened = await edit("review-draft", "Before");
    assert.equal(opened.status, 200, "Control-G opens a child float");
    assert.deepEqual(await opened.json(), { type: "opened", pane: "pane_12" });
    assert.deepEqual(await edit("review-draft", "Ignored").then(response => response.json()), { type: "opened", pane: "pane_12" });
    assert.equal((await edit("other-draft", "Other")).status, 409);
    assert.equal((await fetch(`${git.url}editor?opener=other-draft`)).status, 409);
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
    const notices = await fetch(`${git.url}events`, { signal: AbortSignal.timeout(5000) });
    const updates = notices.body?.getReader();
    if (!updates) assert.fail("missing editor event stream");
    await updates.read();
    await writeFile(draftPath, "After\n");
    await writeFile(join(root, "editor-exit"), "dock");
    const docked = Date.now() + 2000;
    for (;;) {
      if (await stat(join(root, "editor-docked")).catch(() => undefined)) break;
      if (Date.now() >= docked) assert.fail("fake did not dock the editor");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await writeFile(join(root, "editor-exit"), "0");
    assert.match(new TextDecoder().decode((await updates.read()).value), /event: editor/);
    assert.deepEqual(await result(), { type: "finished", result: { type: "changed", text: "After" } });
    await assert.rejects(() => stat(draftPath), { code: "ENOENT" });
    assert.equal((await fetch(`${git.url}editor?opener=review-draft`, { method: "DELETE" })).status, 204);
    assert.deepEqual(await result(), { type: "idle" });
    await updates.cancel();
    for (const outcome of ["7", "remove", "quit"]) {
      assert.deepEqual(await edit("review-draft", "Keep").then(response => response.json()), { type: "opened", pane: "pane_12" });
      const calls = await readKoCalls(root);
      const placed = calls.findLast(call => call.args.at(-1) === "/layout" && call.args.includes("PUT"));
      assert.ok(placed);
      const path = JSON.parse(placed.input).layout.sessions[0].floats.at(-1).pane.new.command.argv.at(-1);
      assert.equal(await readFile(path, "utf8"), "Keep");
      if (outcome === "quit") {
        await fetch(`${git.url}quit`, { method: "POST" }); assert.deepEqual(await git.exited, [0, null]);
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
        assert.equal((await fetch(`${git.url}editor?opener=review-draft`, { method: "DELETE" })).status, 204);
      }
      await assert.rejects(() => stat(path), { code: "ENOENT" });
      assert.equal((await readKoCalls(root)).filter(call => call.args.includes("DELETE") && call.args.at(-1) === "/panes/pane_12").length, 2 + ["7", "remove", "quit"].indexOf(outcome));
    }
    for (const [args, code] of [[["--help"], 0], [["-bad"], 124], [["one", "two"], 124], [["--", "file"], 124]] as const) {
      const child = spawn(process.execPath, [program, ...args], { cwd: root, env, stdio: "pipe" });
      let out = "", err = "";
      child.stdout.on("data", bytes => { out += bytes; }); child.stderr.on("data", bytes => { err += bytes; });
      child.stdin.end();
      assert.equal((await once(child, "exit"))[0], code);
      assert.match(code ? err : out, /^Usage: kodiff/);
    }
  } finally {
    await Promise.all([...children].map(child => new Promise<void>(resolve => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 1000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
      child.kill("SIGTERM");
    })));
    await rm(root, { recursive: true, force: true });
  }
});
