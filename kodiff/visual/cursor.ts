import assert from "node:assert/strict";
import { boxes, harness, ready, routeInput, source } from "./harness.ts";
import { js } from "../../koa/visual/capture.ts";
import { decode } from "../../koa/visual/pixels.ts";
import type { Page } from "playwright";
import { initial } from "../review.ts";

async function painted(page: Page, selector: string) {
  const row = page.locator(selector).first();
  await row.waitFor();
  await js(page, 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  const [box] = await boxes(page, [selector]); assert.ok(box);
  const accent = await js<number[]>(page, `(()=>{const probe=document.createElement('span');probe.style.color='var(--ko-color-4)';document.body.append(probe);const value=getComputedStyle(probe).color.match(/\\d+/g).map(Number);probe.remove();return value.slice(0,3)})()`);
  const pixels = decode(await page.screenshot());
  for (const y of [Math.round(box.y), Math.round(box.y + box.height) - 1]) for (const fraction of [.25, .75]) {
    const offset: number = (y * pixels.width + Math.floor(box.x + box.width * fraction)) * 4;
    assert.deepEqual([...pixels.rgba.subarray(offset, offset + 3)], accent, `${selector} painted edge ${y}`);
  }
}

const run = await harness();
try {
  for (const theme of ["light", "dark"] as const) for (const layout of ["split", "stacked"] as const) for (const wrap of [true, false]) {
    const page = await run.browser.newPage({ viewport: { width: 1100, height: 820 }, colorScheme: theme });
    await page.addInitScript("window.ko={}");
    const patch = `diff --git a/cursor.ts b/cursor.ts
--- a/cursor.ts
+++ b/cursor.ts
@@ -2 +2 @@
-old
+${"long code ".repeat(150)}
@@ -12 +12 @@
-old
+new
`;
    await routeInput(page, { type: "diff", source }, patch, { ...initial, layout, wrap, comments: [
      { id: 'file', file: 0, place: { type: 'file' }, text: 'File comment' },
      { id: 'line', file: 0, place: { type: 'lines', side: 'new', first: 12, last: 12 }, text: 'Line comment' },
    ] });
    await page.goto(run.url); await ready(page);
    await page.locator('#diff').focus();
    await page.keyboard.press('T');
    await page.waitForFunction("document.getElementById('sidebar').hidden");
    if (!wrap) {
      await page.keyboard.press('L');
      await page.waitForFunction("parseFloat(document.getElementById('diff').style.getPropertyValue('--kodiff-offset'))>0");
    }
    for (const before of [1, 2]) {
      const selector = `[data-gutter] [data-separator][data-expand-index="${before}"]`;
      const height = await js<number>(page, `window.kodiff.view.getRenderedItems()[0].element.shadowRoot.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().height`);
      if (before === 1) {
        await page.keyboard.press('g');
        for (let step = 0; step < (layout === 'split' ? 4 : 5); step++) await page.keyboard.press('j');
      } else await page.keyboard.press('G');
      assert.match(await page.locator('#cursor-description').textContent() ?? '', /unchanged lines/);
      await js(page, 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      const box = await js<{ x: number; y: number; width: number; height: number; accent: number[] }>(page, `(()=>{
        const root=window.kodiff.view.getRenderedItems()[0].element.shadowRoot,row=root.querySelector(${JSON.stringify(selector)}),r=row.getBoundingClientRect(),host=document.querySelector('#diff').getBoundingClientRect();
        const probe=document.createElement('span');probe.style.color='var(--ko-color-4)';document.body.append(probe);const accent=getComputedStyle(probe).color.match(/\\d+/g).map(Number);probe.remove();
        return {x:host.left,y:r.top,width:host.width,height:r.height,accent};})()`);
      assert.equal(box.height, height, 'cursor does not change gap height');
      const pixels = decode(await page.screenshot());
      for (const y of [Math.round(box.y), Math.round(box.y + box.height) - 1]) for (const fraction of [.02, .25, .5, .75, .98]) {
        const x = Math.floor(box.x + box.width * fraction), offset = (y * pixels.width + x) * 4;
        assert.deepEqual([...pixels.rgba.subarray(offset, offset + 3)], box.accent.slice(0, 3), `${theme} ${layout} wrap=${wrap} gap=${before} edge=${y} x=${x}`);
      }
    }
    await page.keyboard.press('g');
    await painted(page, '.fh[data-kodiff-cursor="header"]');
    await page.keyboard.press('Enter');
    await painted(page, '.fh[data-kodiff-cursor="header"]');
    await page.keyboard.press('Enter');
    await page.keyboard.press(']');
    await painted(page, '[data-line-annotation][data-kodiff-cursor="comment"]');
    await page.keyboard.press(']');
    await painted(page, '[data-line-annotation][data-kodiff-cursor="comment"]');
    await page.keyboard.press('g');
    await page.keyboard.press('n');
    await painted(page, '[data-line][data-kodiff-cursor="line"]');
    await page.close();
  }
  for (const theme of ['light', 'dark'] as const) {
    const page = await run.browser.newPage({ viewport: { width: 1100, height: 820 }, colorScheme: theme });
    await page.addInitScript('window.ko={}');
    await routeInput(page, { type: 'diff', source });
    await page.goto(run.url); await ready(page);
    for (const path of ['app/App/PaletteMode.swift', 'app/design/kodiff/main.png']) {
      await page.locator('file-tree-container').locator(`[data-item-path="${path}"]`).click();
      await page.locator('#diff').focus();
      await painted(page, '.fh[data-kodiff-cursor="header"]');
    }
    await page.close();
  }
  process.stdout.write('PASS gap and other cursor targets painted edges and stable height\n');
} finally { await run.close(); }
