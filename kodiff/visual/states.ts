import { mkdir } from "node:fs/promises";
import { harness, routeInput, ready, source } from "./harness.ts";
import type { Failure } from "../records.ts";
import { initial, type Review } from "../review.ts";

const run = await harness();
const directory = "../build/kodiff/states";
await mkdir(directory, { recursive: true });
try {
  const failures: Record<string, Failure> = { empty: { type: "empty" }, badrange: { type: "bad_range", message: "fatal: ambiguous argument 'mian...feature': unknown revision or path not in the working tree." }, norepo: { type: "no_repository", directory: "/tmp/scratch", message: "fatal: not a git repository (or any of the parent directories): .git" }, badpatch: { type: "not_a_patch", message: 'line 1: expected "diff --git" or "---", found "commit 7798d0cda"' } };
  for (const [state, width] of [["main", 1100], ["stdin", 1100], ["stacked", 760], ["narrow", 440], ["narrowt", 440], ["edge", 1100], ["empty", 1100], ["badrange", 1100], ["norepo", 1100], ["badpatch", 1100], ["hover", 1100], ["line", 1100], ["range", 1100], ["filec", 1100], ["thread", 1100], ["edit", 1100], ["viewed", 1100]] as const) {
    if (process.argv.length > 2 && !process.argv.slice(2).includes(state)) continue;
    for (const colorScheme of ["light", "dark"] as const) {
      const page = await run.browser.newPage({ viewport: { width, height: 820 }, colorScheme });
      const review: Review = { ...initial, viewed: state === "viewed" ? [0, 1] : [], comments: ["stacked", "viewed", "stdin", "thread", "edit", "narrow", "narrowt"].includes(state) ? [
        { id: "first", file: 0, place: { type: "lines", side: "new", first: 115, last: 117 }, text: "waiting is read before the clients get their last frame. Count after the flush, or pass the list and let stop::begin decide." },
        { id: "router", file: 0, place: { type: "file" }, text: "Keep the router free of stop logic: this arm should only call stop::begin." },
        { id: "stop", file: 1, place: { type: "lines", side: "new", first: 6, last: 6 }, text: 'The refusal text goes to the CLI. Say what to do: "detach the clients or pass --force".' },
        { id: "main", file: 2, place: { type: "lines", side: "new", first: 391, last: 392 }, text: "Do not swallow other errors here. Print them and return 1." },
      ] : [] };
      await routeInput(page, failures[state] ? { type: "failed", label: source.label, failure: failures[state] } : { type: "diff", source: state === "stdin" ? { type: "stdin" } : source }, undefined, review);
      await page.goto(run.url); await ready(page);
      if (!failures[state]) {
        await page.waitForFunction("window.kodiff.view.getRenderedItems().some(i=>i.element.shadowRoot?.querySelector('[data-line]'))");
        if (state === "stacked") {
          await page.getByRole("button", { name: "Stacked", exact: true }).click();
          await page.waitForFunction("window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='ko_server/src/router.rs')?.element.shadowRoot.querySelector('[data-diff-type=single]')!=null");
        }
        if (state === "filec") await page.locator('.fh[data-file="2"]').getByRole("button", { name: "Comment on file" }).click();
        if (state === "edit") await page.getByRole("button", { name: "Edit", exact: true }).first().click();
        if (state === "hover" || state === "line") {
          const number = page.locator('[data-column-number="5"][data-line-type="change-addition"]').first();
          await number.hover();
          if (state === "line") await page.locator('[data-additions] [data-utility-button]').last().click();
        }
        if (state === "range") {
          const first = await page.locator('[data-column-number="115"][data-line-type="change-addition"]').boundingBox();
          const last = await page.locator('[data-column-number="117"][data-line-type="change-addition"]').boundingBox();
          if (!first || !last) throw Error("Missing range numbers");
          await page.mouse.move(first.x + 8, first.y + 8); await page.mouse.down();
          await page.mouse.move(last.x + 8, last.y + 8, { steps: 4 }); await page.mouse.up();
          await page.getByRole("textbox", { name: "Comment for the agent" }).fill("waiting is read before the clients get their last frame.");
        }
        if (state === "narrowt") await page.getByRole("button", { name: "Files 8", exact: true }).click();
        if (state === "edge") { await page.evaluate("window.kodiff.view.setItems(window.kodiff.items.slice(4))"); await page.locator('.fh[data-file="4"]').waitFor(); }
      }
      if (["line", "range", "filec", "edit"].includes(state)) await page.getByRole("textbox", { name: "Comment for the agent" }).waitFor();
      await page.evaluate("document.fonts.ready");
      await page.screenshot({ path: `${directory}/${state}-${width}-${colorScheme}.png` });
      await page.close(); process.stdout.write(`PASS capture ${state}-${width}-${colorScheme}\n`);
    }
  }
} finally { await run.close(); }
