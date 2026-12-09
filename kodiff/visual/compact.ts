import assert from "node:assert/strict";
import { harness, ready, routeInput } from "./harness.ts";
import { js } from "../../koa/visual/capture.ts";
import { initial } from "../review.ts";

const run = await harness();
const failures: string[] = [];
try {
  const patch = Array.from({ length: 10 }, (_, file) => `diff --git a/file${file}.ts b/file${file}.ts\n--- a/file${file}.ts\n+++ b/file${file}.ts\n@@ -1 +1,8 @@\n-old\n${Array.from({ length: 8 }, (_, line) => `+const value${line} = ${line};`).join("\n")}\n`).join("");
  const page = await run.browser.newPage({ viewport: { width: 1100, height: 820 } });
  await routeInput(page, { type: "diff", source: { type: "stdin" } }, patch, { ...initial, comments: [{ id: "file-note", file: 0, place: { type: "file" }, text: "An existing file note." }] });
  await page.goto(run.url); await ready(page);
  for (const [file, top, action] of [[1, 50, "click"], [0, 10, "click"], [1, 50, "key"]] as const) {
    const header = page.locator(`.fh[data-file="${file}"]`);
    await header.waitFor();
    if (action === "key") await header.click();
    await page.locator("#diff").evaluate((element, top) => { element.scrollTop = top; }, top);
    await page.waitForFunction(`window.kodiff.view.getScrollTop()===${top}`);
    await page.waitForFunction(`getComputedStyle(document.querySelector('.fh[data-file="${file}"]')).pointerEvents!=='none'`);
    const before = await js<number>(page, "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(window.kodiff.view.getScrollTop()))))");
    if (action === "click") {
      const button = await header.getByRole("button", { name: "Comment on file" }).boundingBox();
      assert.ok(button);
      await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
    }
    else { await page.locator("#diff").focus(); await page.keyboard.press("C"); }
    await page.getByRole("textbox", { name: "Comment for the agent" }).waitFor();
    await js(page, "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
    const result = await js<{ top: number; visible: boolean; focused: boolean }>(page, `(()=>{const composer=document.querySelector('.composer').getBoundingClientRect(),host=document.querySelector('#diff').getBoundingClientRect(),header=document.querySelector('.fh').getBoundingClientRect();return {top:window.kodiff.view.getScrollTop(),visible:composer.top>=host.top+header.height&&composer.bottom<=host.bottom,focused:document.activeElement===document.querySelector('.composer textarea')}})()`);
    if (result.top !== before || !result.visible || !result.focused) failures.push(`file ${file} ${action}: scroll ${before} -> ${result.top}, visible=${result.visible}, focused=${result.focused}`);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
  }
  for (const size of [11, 13, 19.5]) {
    await js(page, `(()=>{document.documentElement.style.setProperty('--ko-font-size','${size}px');window.dispatchEvent(new Event('ko-theme'))})()`);
    await page.locator('.fh[data-file="0"] .fold').click();
    await page.locator('.fh[data-file="1"] .fold').click();
    const values = await js<number[]>(page, `(()=>{const a=document.querySelector('.fh[data-file="0"]').getBoundingClientRect(),b=document.querySelector('.fh[data-file="1"]').getBoundingClientRect();const line=window.kodiff.view.getRenderedItems().flatMap(item=>[...item.element.shadowRoot.querySelectorAll('[data-line]')])[0].getBoundingClientRect();return [a.height-line.height,b.top-a.bottom]})()`);
    if (values.some(value => Math.abs(value) > .01)) failures.push(`${size}px header/code height and folded gap offsets: ${values}`);
    const controls = await js<boolean>(page, `(()=>{const header=document.querySelector('.fh[data-file="0"]'),bounds=header.getBoundingClientRect(),children=[...header.querySelectorAll('button,.status,.counts,.viewed,input')];const boxes=()=>children.map(element=>{const box=element.getBoundingClientRect();return [box.x,box.width,box.height]});const before=boxes();const fits=children.every(element=>{const box=element.getBoundingClientRect();return box.top>=bounds.top&&box.bottom<=bounds.bottom});header.querySelector('.comment').focus({preventScroll:true});const checkbox=header.querySelector('input');checkbox.checked=true;const after=boxes();checkbox.checked=false;return fits&&JSON.stringify(before)===JSON.stringify(after)})()`);
    assert.equal(controls, true, `${size}px header controls fit without focus/check size changes`);
    await page.locator('.fh[data-file="0"] .fold').click();
    await page.locator('.fh[data-file="1"] .fold').click();
  }
  await page.close();
  assert.deepEqual(failures, []);
  process.stdout.write("PASS compact headers and visible file composers keep their scroll\n");
} finally { await run.close(); }
