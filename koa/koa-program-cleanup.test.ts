import { test } from "node:test";
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { realFixture } from "./koa-program-fixture.ts";
import { pollUntil } from "./koa-agent-fixture.ts";

test("fixture cleanup stays complete when a status helper logs after koa closes", async t => {
  let cleanup: (() => unknown) | undefined;
  const scope = { after(hook: () => unknown) { cleanup = hook; } };
  const sockets: Socket[] = [];
  let released = false;
  const gate = createServer(socket => { sockets.push(socket); if (released) socket.write("g"); });
  const release = () => { released = true; for (const socket of sockets) if (!socket.destroyed) socket.write("g"); };
  t.after(async () => { try { release(); await cleanup?.(); } finally { gate.close(); for (const socket of sockets) socket.destroy(); } });
  gate.listen(0, "127.0.0.1");
  await once(gate, "listening");
  const address = gate.address();
  assert.ok(address && typeof address !== "string");
  const app = await realFixture(scope, {
    page: true, replies: [], env: { KO_FAKE_STATUS_GATE: `127.0.0.1:${address.port}` },
    extensions: { "boom.ts": "export default function (pi) { pi.registerCommand('boom', { description: 'boom', handler: async () => { setTimeout(() => { throw new Error('boom-uncaught'); }, 0); } }); }\n" },
  });
  await pollUntil(() => sockets.length > 0, 8000, "status helper gate");
  await app.post("prompt", { text: "/boom", mode: "prompt", attachments: [] }).catch(() => {});
  const code = await Promise.race([app.close.then(([c]) => c), new Promise(resolve => setTimeout(resolve, 8000, "alive").unref())]);
  assert.equal(code, 1, app.stderr());
  assert.match(app.stderr(), /boom-uncaught/);
  assert.equal((await app.apiCalls()).find(call => call.method === "PATCH" && call.path === "/panes/pane_1"), undefined);
  await cleanup?.();
  cleanup = undefined;
  await assert.rejects(access(app.dir), { code: "ENOENT" });
  assert.ok(sockets.some(socket => !socket.destroyed), "a status helper is still gated after cleanup");
  release();
  await pollUntil(() => sockets.every(socket => socket.destroyed), 8000, "status helpers to exit and close their gates");
  await assert.rejects(access(app.dir), { code: "ENOENT" });
});
