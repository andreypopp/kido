import { mkdir, rm } from "node:fs/promises";
import { harness, source } from "./harness.ts";
import { References } from "../../koa/visual/pixels.ts";
import { snapshot, ready } from "../../koa/visual/capture.ts";
import { deadline } from "../../koa/visual/deadline.ts";
import type { State, Failure } from "../records.ts";
import { initial, type Review } from "../review.ts";

const directory = "../build/kodiff-visual/output";
await rm(directory, { recursive: true, force: true });
await mkdir("visual/__Snapshots__", { recursive: true });
const pixels = new References("visual/__Snapshots__", directory, process.env.RECORD === "1");
const selected = (process.env.ONLY ?? "").split(/\s+/).filter(Boolean);
const captured = new Set<string>();
let errors = 0;
const run = await harness("mockup");
try {
  const actualState: State = await deadline("fixture state", 5, fetch(`${run.url}state`).then(async response => JSON.parse(await response.text())));
  if (actualState.input.type !== "diff") throw Error("Fixture repository has no diff");
  const realSource = actualState.input.source;
  const failures: Record<string, Failure> = { empty: { type: "empty" }, badrange: { type: "bad_range", message: "fatal: ambiguous argument 'mian...feature': unknown revision or path not in the working tree." }, norepo: { type: "no_repository", directory: "/tmp/scratch", message: "fatal: not a git repository (or any of the parent directories): .git" }, badpatch: { type: "not_a_patch", message: 'line 1: expected "diff --git" or "---", found "commit 7798d0cda"' } };
  for (const [state, width] of [["gap", 1100], ["gap-stacked", 760], ["unwrapped-split", 1100], ["unwrapped-stacked", 760], ["kcur", 1100], ["ksel", 1100], ["kcm", 1100], ["keys", 1100], ["deleted", 1100], ["main", 1100], ["stdin", 1100], ["stacked", 760], ["hidden", 440], ["hidden-open", 440], ["hidden", 900], ["hidden-open", 900], ["hidden", 760], ["hidden-open", 760], ["stacked-column", 760], ["hidden", 1100], ["hidden-open", 1100], ["lines", 1100], ["stuck", 1100], ["lines-stacked", 760], ["edge", 1100], ["empty", 1100], ["badrange", 1100], ["norepo", 1100], ["badpatch", 1100], ["hover", 1100], ["line", 1100], ["range", 1100], ["filec", 1100], ["thread", 1100], ["edit", 1100], ["viewed", 1100], ["review", 1100], ["review", 440], ["pick", 1100], ["pick", 440], ["noagent", 1100], ["noagent", 440], ["sent", 1100], ["sent", 440]] as const) {

    for (const colorScheme of ["light", "dark"] as const) {
      const name = `${state}-${width}-${colorScheme}`;
      if (selected.length && !selected.some(item => item === state || item === name || item === `${state}/${name}`)) continue;
      captured.add(state); captured.add(name); captured.add(`${state}/${name}`);
      const page = await run.browser.newPage({ viewport: { width, height: 820 }, colorScheme, timezoneId: "UTC" });
      try {
      await page.clock.setFixedTime(new Date("2026-12-08T14:02:00Z"));
      if (state === "deleted") await page.addInitScript("const timeout=window.setTimeout;window.setTimeout=(fn,ms,...args)=>timeout(fn,ms===5000?60000:ms,...args)");
      const review: Review = { ...initial, tree: state.startsWith("hidden") ? "hidden" : "column", wrap: !state.startsWith("unwrapped"), viewed: state === "viewed" ? [4, 5] : [], comments: ["main", "unwrapped-split", "kcm", "keys", "deleted", "stacked", "viewed", "stdin", "thread", "edit", "hidden", "hidden-open", "lines", "stuck", "lines-stacked", "review", "pick", "noagent", "sent"].includes(state) ? [
        { id: "first", file: 4, place: { type: "lines", side: "new", first: 115, last: 117 }, text: "`waiting` is read before the clients get their last frame. Count after the flush, or pass the list and let `stop::begin` decide." },
        { id: "router", file: 4, place: { type: "file" }, text: "Keep the router free of stop logic: this arm should only call `stop::begin`." },
        { id: "stop", file: 5, place: { type: "lines", side: "new", first: 6, last: 6 }, text: 'The refusal text goes to the CLI. Say what to do: "detach the clients or pass --force".' },
        { id: "main", file: 3, place: { type: "lines", side: "new", first: 391, last: 392 }, text: "Do not swallow other errors here. Print them and return 1." },
      ] : [] };
      if (state === "sent") review.comments = review.comments.map(comment => ({ ...comment, sent: { at: Date.UTC(2026, 11, 8, 14, 2), target: "pane_1", title: "kido-main" } }));
      if (state === "noagent") await page.route("**/agents", route => route.fulfill({ json: { type: "agents", rows: [] } }));
      let revision = 0;
      await page.route("**/state", route => route.fulfill({ json: { input: failures[state] ? { type: "failed", label: source.label, failure: failures[state] } : { type: "diff", source: state === "stdin" ? { type: "stdin" } : { ...realSource, label: source.label, directory: source.directory, home: source.home } }, review, revision } }));
      await page.route("**/review", route => { revision++; return route.fulfill({ json: { revision } }); });
      page.setDefaultTimeout(5000);
      await page.goto(run.url); await page.waitForFunction("document.documentElement.dataset.ready === 'true'");
      await page.addStyleTag({ content: "* { caret-color: transparent !important; }" });
      if (!failures[state]) {
        await page.waitForFunction("window.kodiff.view.getRenderedItems().some(i=>i.element.shadowRoot?.querySelector('[data-line]'))");
        await page.waitForFunction("(()=>{const pool=window.kodiff.pool,stats=pool.getStats();return pool.isWorkingPool()&&!pool.shouldUseLocalFallback()&&stats.readyWorkers>0&&!stats.workersFailed&&stats.queuedTasks===0&&stats.activeTasks===0&&stats.busyWorkers===0})()");
        await page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
        await ready(page);
        if (state === "gap-stacked" || state === "stacked" || state === "unwrapped-stacked" || state === "stacked-column" || state === "lines-stacked") {
          await page.locator("#diff").focus(); await page.keyboard.press("s");
          await page.waitForFunction("window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='ko_server/src/router.rs')?.element.shadowRoot.querySelector('[data-diff-type=single]')!=null");
        }
        if (state === "gap" || state === "gap-stacked") {
          await page.locator('file-tree-container').locator('[data-item-path="ko_server/src/router.rs"]').click();
          await page.locator('#diff').focus(); await page.keyboard.press('j');
          await page.waitForFunction("document.getElementById('cursor-description').textContent.includes('unchanged lines')");
        }
        if (state.startsWith("unwrapped")) { await page.locator("#diff").focus(); await page.keyboard.press("L"); }
        if (state === "filec") {
          await page.locator('.fh[data-file="3"]').getByRole("button", { name: "Comment on file" }).click();
          await page.getByRole("textbox", { name: "Comment for the agent" }).waitFor();
        }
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
        if (state === "hidden-open") await page.locator("#tree-button").click();
        if (state === "stuck") {
          await page.locator("#diff").evaluate(node => { node.scrollTop = 520; });
          await page.waitForFunction(`(()=>{const header=document.querySelector('.fh[data-file="3"][data-kodiff-file-line]'),host=document.getElementById("diff");return header&&Math.abs(header.getBoundingClientRect().top-host.getBoundingClientRect().top)<=1})()`);
        }
        if (state === "edge") {
          await page.locator("#diff").focus(); await page.keyboard.press("G");
          await page.waitForFunction("(()=>{const header=document.querySelector('.fh[data-file=\\\"7\\\"]');if(!header)return false;const file=header.getBoundingClientRect(),viewport=document.getElementById('diff').getBoundingClientRect();return file.top>=viewport.top&&file.bottom<=viewport.bottom})()");
        }
      }
      if (["line", "range", "edit"].includes(state)) await page.getByRole("textbox", { name: "Comment for the agent" }).waitFor();
      if (!failures[state] && state !== "noagent") await page.waitForFunction("document.getElementById('send-button').getAttribute('aria-label')==='Send review to @kido-main'");
      if (["review", "pick", "noagent"].includes(state)) {
        await page.locator("#diff").focus(); await page.keyboard.press("r");
        await page.waitForFunction("document.getElementById('comments-button').getAttribute('aria-pressed')==='true'");
        await page.getByText('@@ line 6', { exact: true }).filter({ visible: true }).first().waitFor();
      }
      if (["pick", "noagent"].includes(state)) { if (width === 440) await page.locator("#tree-button").click(); await page.getByRole("button", { name: "Choose an agent" }).click(); await page.getByRole("menu").waitFor(); }
      if (state === "sent") await page.locator("#toast").evaluate(node => { node.textContent = "Sent 4 comments to @kido-main"; });
      if (["kcur", "ksel", "kcm", "keys"].includes(state)) {
        await page.locator("#diff").focus();
        if (state === "keys") { await page.keyboard.press("?"); await page.getByRole("dialog").waitFor(); }
        if (state === "kcm") await page.keyboard.press("]");
        if (state === "ksel") { await page.keyboard.press("j"); await page.keyboard.press("V"); await page.keyboard.press("j"); }
        if (state === "kcur") {
          await page.keyboard.press("J"); for (let i = 0; i < 5; i++) await page.keyboard.press("j");
          await page.locator("#diff").evaluate(node => { node.scrollTop = 0; });
        }
      }
      if (state === "deleted") { await page.getByRole("button", { name: "Delete", exact: true }).first().focus(); await page.keyboard.press("Enter"); await page.getByRole("button", { name: "Undo", exact: true }).waitFor(); }
      if (state === "thread") await page.locator('.comment-band[data-comment-id="first"]').getByRole("button", { name: "Delete", exact: true }).hover();
      if (!["hover", "thread"].includes(state)) await page.mouse.move(0, 0);
      await ready(page);
      pixels.verify(await deadline(name, 15, snapshot(page)), name, "kodiff", state);
      } catch (error) { errors++; console.log(`FAIL ${name}: ${error instanceof Error ? error.stack : error}`); }
      finally { await page.close(); }
    }
  }
} finally { await deadline("harness shutdown", 10, run.close()); }
for (const item of selected) if (!captured.has(item)) { errors++; console.log(`FAIL unknown selection: ${item}`); }
console.log(`VISUAL pass=${pixels.equal} diff=${pixels.different} missing=${pixels.missing} errors=${errors}`);
if (pixels.different || pixels.missing || errors) process.exitCode = 1;
