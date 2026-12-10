import assert from 'node:assert/strict';
import { harness, routeInput, ready } from './harness.ts';
import { js } from '../../koa/visual/capture.ts';

const run = await harness();
try {
  for (const font of [11, 13, 19.5]) for (const count of [80, 3]) {
    const page = await run.browser.newPage({ viewport: { width: 1100, height: 820 } });
    const patch = Array.from({ length: count }, (_, i) => {
      const path = `file${String(i).padStart(3, '0')}.ts`;
      return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`;
    }).join('');
    await routeInput(page, { type: 'diff', source: { type: 'stdin' } }, patch);
    await page.goto(run.url); await ready(page);
    await js(page, `(()=>{document.documentElement.style.setProperty('--ko-font-size','${font}px');window.dispatchEvent(new Event('ko-theme'))})()`);
    await page.waitForFunction(`window.kodiff.tree.getItemHeight()===${Math.round(font / 13 * 22)}`);
    await page.locator('file-tree-container[data-file-tree-virtualized="true"]').evaluate(node => { const scroll = node.shadowRoot?.querySelector('[data-file-tree-virtualized-scroll]'); if (scroll) scroll.scrollTop = scroll.scrollHeight; });
    await page.waitForFunction(`document.querySelector('file-tree-container[data-file-tree-virtualized="true"]').shadowRoot.querySelector('[data-item-path="file${String(count - 1).padStart(3, '0')}.ts"]') !== null`);
    const geometry = `(()=>{const tree=document.querySelector('#tree'),footer=document.querySelector('footer'),toast=document.querySelector('#toast'),root=document.querySelector('file-tree-container[data-file-tree-virtualized="true"]').shadowRoot,scroll=root.querySelector('[data-file-tree-virtualized-scroll]'),last=[...root.querySelectorAll('[data-item-type="file"]')].at(-1),controls=document.querySelector('#review-controls'),rect=node=>{const r=node.getBoundingClientRect();return [r.x,r.y,r.width,r.height]},padding=parseFloat(getComputedStyle(tree).paddingBottom),unused=scroll.scrollHeight===scroll.clientHeight?scroll.getBoundingClientRect().bottom-last.getBoundingClientRect().bottom:0;return {gap:controls.getBoundingClientRect().top-last.getBoundingClientRect().bottom-unused,padding:padding+parseFloat(getComputedStyle(footer).paddingTop),unused,scrollHeight:scroll.scrollHeight,clientHeight:scroll.clientHeight,row:rect(last),controls:rect(controls),footer:rect(footer),toast:rect(toast)}})()`;
    const before = await js<{ gap: number; padding: number; row: number[]; controls: number[] }>(page, geometry);
    assert.ok(Math.abs(before.gap - before.padding) <= 1, JSON.stringify({ font, count, ...before }));
    await js(page, `document.getElementById('toast').innerHTML='<span>Comment deleted</span><button>Undo</button>'`);
    const during = await js<typeof before>(page, geometry);
    assert.deepEqual(during.row, before.row, 'toast does not move the last tree row');
    assert.deepEqual(during.controls, before.controls, 'toast does not move controls');
    assert.equal(await page.locator('#toast button').isVisible(), true);
    await js(page, `document.getElementById('toast').replaceChildren()`);
    const after = await js<typeof before>(page, geometry);
    assert.deepEqual(after.row, before.row);
    assert.deepEqual(after.controls, before.controls);
    process.stdout.write(`PASS tree gap ${font}px ${count} files: ${JSON.stringify(before)}\n`);
    await page.close();
  }
} finally { await run.close(); }
