import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { harness, ready, routeRpc } from "./harness.ts";
import { rpcPath, rpcRoute } from "../testdata/rpc.ts";

const run = await harness();
const capture = process.argv.includes("--capture");
const output = "../build/kodiff/page-close";
if (capture) await mkdir(output, { recursive: true });
async function composerPage(colorScheme: "light" | "dark") {
  const page = await run.browser.newPage({ viewport: { width: 1100, height: 820 }, colorScheme });
  await page.addInitScript(`{
    const Native = window.EventSource;
    window.EventSource = class extends Native {
      constructor(url, options) {
        super(url, options);
        if (new URL(url, location.href).pathname === ${JSON.stringify(rpcPath("events"))}) {
          window.addEventListener("test-close", () => this.dispatchEvent(new MessageEvent("message", { data: '{"type":"close"}' })));
        }
      }
    };
  }`);
  let quits = 0;
  await routeRpc(page, "quit", route => { quits++; return route.fulfill({ status: 204 }); });
  const events = page.waitForRequest(rpcRoute("events"));
  await page.goto(run.url); await ready(page); await events;
  await page.getByRole("button", { name: "Send to @kido-main", exact: true }).waitFor();
  await page.locator("#diff").focus(); await page.keyboard.press("c");
  const composer = page.getByRole("textbox", { name: "Comment for the agent" });
  await composer.fill("Check the fixture before sending.");
  return { page, composer, close: () => page.evaluate("window.dispatchEvent(new Event('test-close'))"), quits: () => quits };
}
try {
  for (const colorScheme of capture ? ["light", "dark"] as const : ["light"] as const) {
    const { page, composer, close, quits } = await composerPage(colorScheme);
    try {
      await close();
      await page.getByRole("status").filter({ hasText: "The comment is not saved. Close again discards it." }).waitFor();
      assert.equal(await composer.inputValue(), "Check the fixture before sending.");
      assert.equal(quits(), 0);
      if (capture) await page.screenshot({ path: `${output}/${colorScheme}.png` });
      const quit = page.waitForResponse(rpcRoute("quit"));
      await close();
      assert.equal((await quit).status(), 204);
      assert.equal(quits(), 1);
      process.stdout.write(`PASS page close keeps the local draft until the second close (${colorScheme})\n`);
    } finally { await page.close(); }
  }
  const { page, composer, close, quits } = await composerPage("light");
  const save = page.waitForRequest(rpcRoute("review"));
  const saved = page.waitForResponse(rpcRoute("review"));
  const release = Promise.withResolvers<void>();
  await routeRpc(page, "review", async route => { await release.promise; await route.continue(); });
  try {
    await composer.press("Meta+Enter"); await save;
    await close();
    release.resolve(); await saved;
    await page.getByRole("status").filter({ hasText: "1 comment is not sent. q again closes." }).waitFor();
    assert.equal(quits(), 0);
    assert.equal((await run.state()).review.comments[0]?.text, "Check the fixture before sending.");
    process.stdout.write("PASS page close waits for the pending review save\n");
  } finally { release.resolve(); await page.close(); }
} finally { await run.close(); }
