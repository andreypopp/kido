import assert from "node:assert/strict";
import { boxes, harness, ready, routeInput } from "./harness.ts";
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
    await page.locator("#diff").evaluate((element, top) => new Promise<void>((resolve, reject) => {
      if (element.scrollTop === top) { resolve(); return; }
      const timer = setTimeout(() => reject(Error("scroll event timed out")), 5000);
      element.addEventListener("scroll", () => { clearTimeout(timer); resolve(); }, { once: true });
      element.scrollTop = top;
    }), top);
    await page.waitForFunction(`window.kodiff.view.getScrollTop()===${top}`);
    await page.waitForFunction(`getComputedStyle(document.querySelector('.fh[data-file="${file}"]')).pointerEvents!=='none'`);
    const before = await js<number>(page, "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(window.kodiff.view.getScrollTop()))))");
    if (action === "click") {
      const [button] = await boxes(page, [`.fh[data-file="${file}"] .comment`]);
      assert.ok(button);
      await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
    }
    else { await page.locator("#diff").focus(); await page.keyboard.press("C"); }
    await page.getByRole("textbox", { name: "Comment for the agent" }).waitFor();
    await js(page, "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
    const result = await js<{ top: number; visible: boolean; focused: boolean }>(page, `(()=>{const composer=document.querySelector('.composer').getBoundingClientRect(),host=document.querySelector('#diff').getBoundingClientRect(),head=document.querySelector('#diff-head').getBoundingClientRect();return {top:window.kodiff.view.getScrollTop(),visible:composer.top>=head.bottom&&composer.bottom<=host.bottom,focused:document.activeElement===document.querySelector('.composer textarea')}})()`);
    if (result.top !== before || !result.visible || !result.focused) failures.push(`file ${file} ${action}: scroll ${before} -> ${result.top}, visible=${result.visible}, focused=${result.focused}`);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
  }
  const longPage = await run.browser.newPage({ viewport: { width: 1100, height: 820 } });
  const longPatch = Array.from({ length: 10 }, (_, file) => `diff --git a/long${file}.ts b/long${file}.ts\n--- a/long${file}.ts\n+++ b/long${file}.ts\n@@ -1 +1,160 @@\n-old\n${Array.from({ length: 160 }, (_, line) => `+const value${line} = ${line};`).join("\n")}\n`).join("");
  await routeInput(longPage, { type: "diff", source: { type: "stdin" } }, longPatch);
  await longPage.goto(run.url); await ready(longPage);
  for (const [top, action] of [[10, "click"], [500, "click"], [1800, "click"], [500, "key"], [0, "folded"], [0, "tree"]] as const) {
    if (action === "key") await longPage.locator('.fh[data-file="0"]').click();
    if (action === "folded") {
      await longPage.locator("#diff").evaluate(element => { element.scrollTop = 0; });
      await longPage.locator('.fh[data-file="0"] .fold').click();
      await longPage.locator('.fh[data-file="0"]').click();
    }
    if (action === "tree") {
      await longPage.getByRole("textbox", { name: "Filter files" }).fill("long9.ts");
      await longPage.getByRole("textbox", { name: "Filter files" }).press("ArrowDown");
      await longPage.keyboard.press("Enter");
      await longPage.waitForFunction("document.getElementById('cursor-description').textContent.includes('long9.ts, file header')");
      await longPage.getByRole("textbox", { name: "Filter files" }).fill("");
    }
    await longPage.locator("#diff").evaluate((element, value) => new Promise<void>((resolve, reject) => {
      if (element.scrollTop === value) { resolve(); return; }
      const timer = setTimeout(() => reject(Error("scroll event timed out")), 5000);
      element.addEventListener("scroll", () => { clearTimeout(timer); resolve(); }, { once: true });
      element.scrollTop = value;
    }), top);
    await longPage.waitForFunction(`window.kodiff.view.getScrollTop()===${top}&&document.querySelector('.fh[data-file="0"]')&&getComputedStyle(document.querySelector('.fh[data-file="0"]')).pointerEvents!=='none'`);
    if (action === "click") {
      const [button] = await boxes(longPage, ['.fh[data-file="0"] .comment']);
      assert.ok(button);
      await longPage.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
    } else {
      await longPage.locator("#diff").focus();
      await longPage.keyboard.press("C");
    }
    await js(longPage, "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))");
    const result = await js<{ visible: boolean; focused: boolean; top: number }>(longPage, `(()=>{const composer=document.querySelector('.composer'),host=document.querySelector('#diff').getBoundingClientRect(),head=document.querySelector('#diff-head').getBoundingClientRect(),box=composer?.getBoundingClientRect();return {top:window.kodiff.view.getScrollTop(),box:box&&{top:box.top,bottom:box.bottom},host:{top:head.bottom,bottom:host.bottom},visible:!!box&&box.top>=head.bottom&&box.bottom<=host.bottom,focused:!!composer&&document.activeElement===composer.querySelector('textarea')}})()`);
    if (!result.visible || !result.focused || top > 0 && result.top !== 0) failures.push(`${action} file composer from ${top}: ${JSON.stringify(result)}`);
    await longPage.keyboard.press("Escape");
  }
  await longPage.locator('#diff').evaluate(node => { node.scrollTop = 1800; });
  await longPage.waitForFunction("window.kodiff.view.getScrollTop()===1800 && document.querySelector('#diff-head .fh').dataset.file==='0'");
  await longPage.locator('#diff-head .fold').click();
  await longPage.waitForFunction("window.kodiff.view.getScrollTop()===0 && document.querySelector('#diff-head .fh').dataset.file==='0'");
  await longPage.locator('#diff-head .fold').click();
  for (const size of [11, 13, 19.5]) {
    await js(longPage, `(()=>{document.documentElement.style.setProperty('--ko-font-size','${size}px');window.dispatchEvent(new Event('ko-theme'));const {view}=window.kodiff;view.scrollTo({type:'position',position:0});view.render(true)})()`);
    const first = await js<number[]>(longPage, `(()=>{
      const head=document.querySelector('#diff-head'),item=window.kodiff.view.getRenderedItems().find(item=>item.id==='0');
      return [head.getBoundingClientRect().bottom,item?.element.querySelector('.file-header-row')?.getBoundingClientRect().bottom,item?.element.shadowRoot.querySelector('[data-line]')?.getBoundingClientRect().top];
    })()`);
    assert.deepEqual(first, [40, 40, 40], `${size}px: the first header ends and the first code row starts at the head's bottom`);
    await js(page, `(()=>{document.documentElement.style.setProperty('--ko-font-size','${size}px');window.dispatchEvent(new Event('ko-theme'))})()`);
    await page.locator('.fh[data-file="0"] .fold').click();
    await page.locator('.fh[data-file="1"] .fold').click();
    await page.locator('#diff-head .fold-info').waitFor();
    const values = await js<number[]>(page, `(()=>{const a=document.querySelector('.fh[data-file="0"]').getBoundingClientRect(),b=document.querySelector('.fh[data-file="1"]').getBoundingClientRect();const line=window.kodiff.view.getRenderedItems().flatMap(item=>[...item.element.shadowRoot.querySelectorAll('[data-line]')])[0].getBoundingClientRect();return [b.height-line.height,b.top-a.bottom]})()`);
    if (values.some(value => Math.abs(value) > .01)) failures.push(`${size}px header/code height and folded gap offsets: ${values}`);
    const controls = await js<boolean>(page, `(()=>{const header=document.querySelector('.fh[data-file="0"]'),bounds=header.getBoundingClientRect(),children=[...header.querySelectorAll('button,.status,.counts,.viewed,input')];const boxes=()=>children.map(element=>{const box=element.getBoundingClientRect();return [box.x,box.width,box.height]});const before=boxes();const fits=children.every(element=>{const box=element.getBoundingClientRect();return box.top>=bounds.top&&box.bottom<=bounds.bottom});header.querySelector('.comment').focus({preventScroll:true});const checkbox=header.querySelector('input');checkbox.checked=true;const after=boxes();checkbox.checked=false;return fits&&JSON.stringify(before)===JSON.stringify(after)})()`);
    assert.equal(controls, true, `${size}px header controls fit without focus/check size changes`);
    await page.locator('.fh[data-file="0"] .fold').click();
    await page.locator('.fh[data-file="1"] .fold').click();
  }
  await longPage.close();
  await page.close();
  assert.deepEqual(failures, []);
  process.stdout.write("PASS compact headers and file composers preserve or minimally adjust scroll\n");
} finally { await run.close(); }
