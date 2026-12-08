import { mkdir } from "node:fs/promises";
import { harness, routeInput, ready, source } from "./harness.ts";
import type { Failure } from "../records.ts";

const run = await harness();
const directory = "../build/kodiff/states";
await mkdir(directory, { recursive: true });
try {
  const failures: Record<string, Failure> = { empty: { type: "empty" }, badrange: { type: "bad_range", message: "fatal: ambiguous argument 'mian...feature': unknown revision or path not in the working tree." }, norepo: { type: "no_repository", directory: "/tmp/scratch", message: "fatal: not a git repository (or any of the parent directories): .git" }, badpatch: { type: "not_a_patch", message: 'line 1: expected "diff --git" or "---", found "commit 7798d0cda"' } };
  for (const [state, width] of [["main", 1100], ["stdin", 1100], ["stacked", 760], ["narrow", 440], ["narrowt", 440], ["edge", 1100], ["empty", 1100], ["badrange", 1100], ["norepo", 1100], ["badpatch", 1100]] as const) {
    if (process.argv.length > 2 && !process.argv.slice(2).includes(state)) continue;
    for (const colorScheme of ["light", "dark"] as const) {
      const page = await run.browser.newPage({ viewport: { width, height: 820 }, colorScheme });
      await routeInput(page, failures[state] ? { type: "failed", label: source.label, failure: failures[state] } : { type: "diff", source: state === "stdin" ? { type: "stdin" } : source });
      await page.goto(run.url); await ready(page);
      if (!failures[state]) {
        await page.waitForFunction("window.kodiff.view.getRenderedItems().some(i=>i.element.shadowRoot?.querySelector('[data-line]'))");
        if (state === "stacked") {
          await page.getByRole("button", { name: "Stacked", exact: true }).click();
          await page.waitForFunction("window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='ko_server/src/router.rs')?.element.shadowRoot.querySelector('[data-diff-type=single]')!=null");
        }
        if (state === "narrowt") await page.getByRole("button", { name: "Files 8", exact: true }).click();
        if (state === "edge") { await page.evaluate("window.kodiff.view.setItems(window.kodiff.items.slice(4))"); await page.locator('.fh[data-file="4"]').waitFor(); }
      }
      await page.evaluate("document.fonts.ready");
      await page.screenshot({ path: `${directory}/${state}-${width}-${colorScheme}.png` });
      await page.close(); process.stdout.write(`PASS capture ${state}-${width}-${colorScheme}\n`);
    }
  }
} finally { await run.close(); }
