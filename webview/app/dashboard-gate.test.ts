import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync("/tmp/koapp-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stat = statSync(root, { bigint: true });
  const record = JSON.stringify({ type: "approved", root, device: String(stat.dev), inode: String(stat.ino) }) + "\n";
  async function run(answer: string, ack: number[] | "hold", preload = "") {
    const terminal = `
      import tty from 'node:tty';
      import { syncBuiltinESMExports } from 'node:module';
      tty.isatty = () => true;
      ${preload}
      syncBuiltinESMExports();
    `;
    const child = spawn(process.execPath, [
      "--import", `data:text/javascript,${encodeURIComponent(terminal)}`, join(import.meta.dirname, "dashboard-gate.ts"),
    ], {
      cwd: root, env: { XDG_STATE_HOME: root, KOAPP_ROOT_BIRTH_NS: String(stat.birthtimeNs) },
      stdio: ["pipe", "pipe", "pipe", "pipe"], timeout: 5000,
    });
    const closed = once(child, "close");
    const peer = child.stdio[3];
    assert.ok(peer instanceof Socket);
    let received = "";
    peer.on("data", bytes => {
      const firstLine = !received.includes("\n") && bytes.includes(10);
      received += bytes.toString();
      if (firstLine) {
        if (ack === "hold") peer.write(Buffer.of(1));
        else peer.end(Buffer.from(ack));
      }
    });
    let error = "";
    child.stderr.on("data", bytes => { error += bytes.toString(); });
    child.stdin.end(answer);
    const [exit, signal] = await closed;
    assert.equal(signal, null);
    return { exit, received, error };
  }
  return { record, run };
}

test("the gate requires exactly one acknowledgment byte and EOF before success", async t => {
  const { record, run } = fixture(t);
  for (const ack of [[], [0], [1, 1], "hold"] as const) {
    const result = ack === "hold"
      ? await run("o\n", ack, "const timer = setTimeout; globalThis.setTimeout = cb => timer(cb, 50);")
      : await run("o\n", [...ack]);
    assert.deepEqual(result, { exit: 1, received: record, error: "Dashboard authorization failed.\n" });
  }
  assert.deepEqual(await run("o\n", [1]), { exit: 0, received: record + "\x01", error: "" });
});

test("the gate reports safe trust advice but not unexpected error text", async t => {
  const { run } = fixture(t);
  assert.deepEqual(await run("a\n", []), {
    exit: 1, received: "", error: "Cannot save trust safely. Start the dashboard again and select Once.\n",
  });
  const unexpected = await run("o\n", [], 'tty.isatty = () => { throw Error("unsafe\\x1b[2J"); };');
  assert.deepEqual(unexpected, { exit: 1, received: "", error: "Dashboard authorization failed.\n" });
});
