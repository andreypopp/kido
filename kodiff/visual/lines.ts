import assert from "node:assert/strict";
import { harness, routeInput, ready } from "./harness.ts";
import { initial } from "../review.ts";
import { js } from "../../koa/visual/capture.ts";

const run = await harness();
try {
  const page = await run.browser.newPage({ viewport: { width: 1600, height: 820 } });
  const patch = [0, 1, 2].map(file => `diff --git a/file${file}.js b/file${file}.js\n--- a/file${file}.js\n+++ b/file${file}.js\n@@ -1,4 +1,5 @@\n same\n-old\n+new\n+extra\n end\n tail\n`).join("");
  await routeInput(page, { type: "diff", source: { type: "stdin" } }, patch, { ...initial, comments: [
    { id: "old", file: 0, place: { type: "lines", side: "old", first: 2, last: 2 }, text: "Old note" },
    { id: "new", file: 0, place: { type: "lines", side: "new", first: 3, last: 3 }, text: "New note" },
    { id: "file", file: 1, place: { type: "file" }, text: "File note" },
  ] });
  await page.goto(run.url); await ready(page);
  for (const font of [11, 13, 19.5]) {
    await js(page, `(()=>{document.documentElement.style.setProperty('--ko-font-size','${font}px');window.dispatchEvent(new Event('ko-theme'))})()`);
    await page.waitForFunction(`window.kodiff.tree.getItemHeight()===${Math.round(font / 13 * 22)}`);
    const result = await js<{ headers: boolean[]; file: string; tree: string; code: string; band: string; accents: string[]; geometry: number[] }>(page, `(()=>{const root=window.kodiff.view.getRenderedItems().find(item=>item.id==='0').element.shadowRoot,shadow=node=>getComputedStyle(node).boxShadow;return {headers:[...document.querySelectorAll('.fh')].map(node=>node.hasAttribute('data-kodiff-file-line')),file:shadow(document.querySelector('.fh[data-file="1"]')),tree:getComputedStyle(document.getElementById('sidebar'),'::after').boxShadow,code:shadow(root.querySelector('[data-additions] [data-column-number="1"]')),band:shadow(root.querySelector('[data-kodiff-split-line]')),accents:[...root.querySelectorAll('[data-kodiff-comment]')].map(shadow),geometry:[...document.querySelectorAll('.fh')].map(node=>node.getBoundingClientRect().height)}})()`);
    assert.deepEqual(result.headers.slice(0, 3), [false, true, true]);
    const expected = await js<{ file: string; upright: string }>(page, `(()=>{const probe=document.createElement('div');document.body.append(probe);const shadow=(value)=>{probe.style.boxShadow=value;return getComputedStyle(probe).boxShadow};const value={file:shadow('inset 0 ${Math.max(1, Math.round(font / 13 * 2))}px color-mix(in srgb,var(--ko-fg) 30%,var(--ko-bg))'),upright:shadow('inset ${Math.max(1, Math.round(font / 13))}px 0 color-mix(in srgb,var(--ko-fg) 18%,var(--ko-bg))')};probe.remove();return value})()`);
    assert.equal(result.file, expected.file, `${font}px exact file thickness and colour`);
    assert.equal(result.code, expected.upright, `${font}px exact split thickness and colour`);
    assert.equal(result.band, expected.upright, `${font}px old-side annotation's opposite gutter`);
    const tree = await js<string>(page, `(()=>{const probe=document.createElement('div');probe.style.boxShadow='inset -${Math.max(1, Math.round(font / 13))}px 0 color-mix(in srgb,var(--ko-fg) 18%,var(--ko-bg))';document.body.append(probe);const shadow=getComputedStyle(probe).boxShadow;probe.remove();return shadow})()`);
    assert.equal(result.tree, tree, `${font}px exact tree thickness and colour`);
    assert.equal(await js(page, "window.kodiff.view.getRenderedItems()[0].element.shadowRoot.querySelector('[data-kodiff-split-line]').closest('[data-additions]')!==null"), true);
    assert.ok(result.accents.every(shadow => shadow !== result.code), "comment bars replace the neutral line");
    assert.equal(result.geometry[0], 40, "the fixed head stays 40 px");
    assert.ok(result.geometry.slice(1).every(height => height === Math.ceil(font / 13 * 19)), "file lines take no row geometry");
  }
  await page.locator("#diff").focus(); await page.keyboard.press("s");
  await page.waitForFunction("window.kodiff.options.diffStyle==='unified'");
  assert.equal(await js(page, "getComputedStyle(window.kodiff.view.getRenderedItems()[0].element.shadowRoot.querySelector('[data-column-number]')).boxShadow"), "none", "stacked has no split line");
  await page.locator('.comment-band[data-comment-id="old"]').getByRole("button", { name: "Delete", exact: true }).click();
  await page.locator('.comment-band[data-comment-id="new"]').getByRole("button", { name: "Delete", exact: true }).click();
  await page.locator("#diff").focus(); await page.keyboard.press("r");
  await page.waitForFunction("window.kodiff.view.getRenderedItems().length===1&&document.querySelector('.fh[data-file=\"1\"]')!==null");
  assert.equal(await page.locator('.fh[data-file="1"]').getAttribute("data-kodiff-file-line"), null, "first displayed file has no line in comments-only mode");
  await page.close();
  process.stdout.write("PASS inset file, tree and split lines, old-side bands, accents and scaled geometry\n");
} finally { await run.close(); }
