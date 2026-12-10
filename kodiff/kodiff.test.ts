import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile, rm, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { repository } from "./testdata/repository.ts";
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
    async function start(args: string[], input: string | Buffer, cwd = root, path = env.PATH) {
      const child = spawn(process.execPath, [program, "--browser", ...args], { cwd, env: { ...env, PATH: path }, stdio: "pipe" });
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
    const git = await start(["HEAD"], "ignored", repo);
    const state: State = JSON.parse(await fetch(`${git.url}state`).then(response => response.text()));
    if (state.input.type !== "diff" || state.input.source.type !== "git") throw Error("git source missing");
    const entries = state.input.source.entries;
    const block = entries.findIndex(entry => entry.path === "src/block.ts");
    const file: Contents = JSON.parse(await fetch(`${git.url}file?entry=${block}`).then(response => response.text()));
    assert.match(file.new ?? "", /added1/);
    for (const index of [999, entries.findIndex(entry => entry.binary)]) assert.equal((await fetch(`${git.url}file?entry=${index}`)).status, 404);
    await fetch(`${git.url}quit`, { method: "POST" }); assert.deepEqual(await git.exited, [0, null]);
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
