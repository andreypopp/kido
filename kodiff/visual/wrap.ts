import assert from "node:assert/strict";
import { harness, routeInput, ready } from "./harness.ts";
import { initial } from "../review.ts";
import { js } from "../../koa/visual/capture.ts";

const run = await harness();
try {
  const page = await run.browser.newPage({ viewport: { width: 1100, height: 820 } });
  const text = `${"column ".repeat(45)}far_right_match`;
  const patch = `diff --git a/wrap.js b/wrap.js\n--- a/wrap.js\n+++ b/wrap.js\n@@ -1,80 +1,80 @@\n${Array.from({ length: 80 }, (_, row) => `-${row === 39 ? text : "old"}`).join("\n")}\n${Array.from({ length: 80 }, (_, row) => `+${row === 39 ? text : "new"}`).join("\n")}\n`;
  await routeInput(page, { type: "diff", source: { type: "stdin" } }, patch, { ...initial, wrap: false, comments: [{ id: "fixed", file: 0, place: { type: "lines", side: "new", first: 40, last: 40 }, text: "A fixed comment" }] });
  await page.addInitScript("window.ko={}");
  await page.goto(run.url); await ready(page);
  for (const layout of ["Split", "Stacked"]) {
    await page.getByRole("button", { name: layout, exact: true }).click();
    for (const wrap of [true, false]) {
      const toggle = page.getByRole("button", { name: "Wrap", exact: true });
      if ((await toggle.getAttribute("aria-pressed") === "true") !== wrap) await toggle.click();
      const geometry = await js<{ gutter: string; code: number; host: number; contents: boolean; right: number; edge: number }>(page, `(()=>{const root=window.kodiff.view.getRenderedItems()[0].element.shadowRoot,code=root.querySelector('[data-code]'),host=root.querySelector('[data-diff]'),diff=document.getElementById('diff'),row=root.querySelector('[data-line-type="change-addition"][data-line]'),style=getComputedStyle(code);return {gutter:style.scrollbarGutter,code:code.clientWidth,host:host.clientWidth,contents:style.display==='contents',right:row.getBoundingClientRect().right,edge:diff.getBoundingClientRect().left+diff.clientWidth}})()`);
      assert.equal(geometry.gutter, "auto", `${layout}, Wrap ${wrap}: code reserves no scrollbar gutter`);
      if (!geometry.contents) assert.equal(geometry.code, geometry.host, `${layout}, Wrap ${wrap}: code fills the diff`);
      assert.equal(geometry.right, geometry.edge, `${layout}, Wrap ${wrap}: added row reaches content edge`);
    }
  }
  await page.getByRole("button", { name: "Split", exact: true }).click();
  await page.locator("#diff").focus();
  for (let row = 1; row < 30; row++) await page.keyboard.press("j");
  const before = await js<number>(page, "document.getElementById('diff').scrollTop");
  const line = page.locator('[data-additions] [data-line="30"]');
  await line.hover();
  await page.mouse.wheel(4, 150);
  await page.waitForFunction(`document.getElementById('diff').scrollTop>${before}`);
  assert.equal(await js(page, "document.getElementById('horizontal-scroll').scrollLeft"), 0, "mainly vertical wheel keeps its vertical motion");
  for (const selector of ['[data-additions] [data-column-number="40"]', '.comment-band']) {
    await page.locator(selector).hover();
    await page.keyboard.down("Shift"); await page.mouse.wheel(0, 100); await page.keyboard.up("Shift");
    assert.equal(await js(page, "document.getElementById('horizontal-scroll').scrollLeft"), 0, `${selector} does not drive horizontal scrolling`);
  }
  await page.locator('[data-additions] [data-line="40"]').hover();
  await page.mouse.wheel(-100, 0);
  assert.equal(await js(page, "document.getElementById('horizontal-scroll').scrollLeft"), 0, "horizontal wheel clamps at first column");
  await page.mouse.wheel(100000, 0);
  await page.waitForFunction("document.getElementById('horizontal-scroll').scrollLeft>0");
  const maximum = await js<number>(page, "document.getElementById('horizontal-scroll').scrollLeft");
  await page.mouse.wheel(100, 0);
  assert.equal(await js(page, "document.getElementById('horizontal-scroll').scrollLeft"), maximum, "horizontal wheel clamps at last column");
  const bottom = await js<{ x: number; y: number; line: number }>(page, `(()=>{const viewport=document.getElementById('diff').getBoundingClientRect();for(const item of window.kodiff.view.getRenderedItems())for(const line of item.element.shadowRoot.querySelectorAll('[data-additions] [data-line]')){const rect=line.getBoundingClientRect(),x=rect.left+rect.width/2,y=Math.min(rect.bottom-1,viewport.bottom-1);if(y<viewport.bottom-12||y<rect.top)continue;let hit=document.elementFromPoint(x,y);while(hit?.shadowRoot){const child=hit.shadowRoot.elementFromPoint(x,y);if(!child||child===hit)break;hit=child}if(hit?.closest('[data-line]')!==line)throw Error('Bottom strip intercepts code');return {x,y,line:Number(line.dataset.line)}}throw Error('No bottom code row')})()`);
  await page.mouse.click(bottom.x, bottom.y);
  assert.ok((await page.locator('#cursor-description').textContent())?.startsWith(`new, ${bottom.line},`));
  await js(page, "document.getElementById('horizontal-scroll').addEventListener('scroll',event=>event.stopImmediatePropagation(),{capture:true})");
  const find = (query: string) => js(page, `(async()=>{const deadline=performance.now()+5000;do {const result=await window.__koFind(${JSON.stringify(query)},false);if(result.loading===false)return result;await new Promise(requestAnimationFrame)}while(performance.now()<deadline);throw Error('Find deadline')})()`);
  for (const layout of ["Split", "Stacked"]) {
    await page.getByRole("button", { name: layout, exact: true }).click();
    await page.locator("#diff").focus(); await page.keyboard.press("0");
    await js(page, "window.__koFindCancel()");
    assert.deepEqual(await find('far_right_match'), { index: 1, count: 2, loading: false }, 'both sides have the far-right find match');
    assert.ok(await js(page, "document.getElementById('horizontal-scroll').scrollLeft>0"), 'find reveals before native scroll-event delivery');
    const match = await js<{ left: number; right: number; start: number; end: number }>(page, `(()=>{const roots=window.kodiff.view.getRenderedItems().map(item=>item.element.shadowRoot),node=document.getSelection().getComposedRanges({shadowRoots:roots})[0].startContainer,line=node.parentElement.closest('[data-line]'),walker=document.createTreeWalker(line,NodeFilter.SHOW_TEXT),range=document.createRange();let current;while(current=walker.nextNode()){const start=current.textContent.indexOf('far_right_match');if(start>=0){range.setStart(current,start);range.setEnd(current,start+15);break}}const rect=range.getBoundingClientRect(),box=line.getBoundingClientRect(),style=getComputedStyle(line);return {left:rect.left,right:rect.right,start:box.left+parseFloat(style.paddingLeft),end:box.right-parseFloat(style.paddingRight)}})()`);
    assert.ok(match.left >= match.start - 1 && match.right <= match.end + 1, `${layout}: far-right find match is visible: ${JSON.stringify(match)}`);
    assert.ok(Math.abs(match.right - match.end) <= 1, `${layout}: find makes the least horizontal move`);
    await js(page, "window.__koFindCancel()");
    await find('column');
    await page.waitForFunction("document.getElementById('horizontal-scroll').scrollLeft===0");
  }
  await page.close();
  process.stdout.write("PASS wrap wheel routing, bounds, bottom-row input and horizontal find reveal\n");
} finally { await run.close(); }
