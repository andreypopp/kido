import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { agents } from "./agents.ts";
import { fileEditor } from "./editor.ts";

test("a preview expires after 60 seconds", async () => {
  const dir = await mkdtemp("/tmp/kodiff-preview-");
  try {
    await writeFile(join(dir, "image.bin"), Buffer.from([0, 1, 2]));
    let now = 100;
    const editor = fileEditor(agents(undefined), () => now);
    const reply = await editor.open(dir, "image.bin");
    if (reply.type !== "preview") assert.fail(JSON.stringify(reply));
    const token = new URL(reply.url, "http://kodiff").searchParams.get("token");
    assert.ok(token);
    now += 59_999;
    assert.deepEqual(await editor.preview(token), { name: "image.bin", bytes: Buffer.from([0, 1, 2]) });
    now++;
    assert.equal(await editor.preview(token), undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
