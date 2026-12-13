import assert from "node:assert/strict";
import { harness, ready, routeInput } from "./harness.ts";
import { js } from "../../koa/visual/capture.ts";

const run = await harness();
const failures: string[] = [];
try {
  for (const colorScheme of ["light", "dark"] as const) {
    const page = await run.browser.newPage({ viewport: { width: 1100, height: 820 }, colorScheme });
    await page.goto(run.url); await ready(page);
    for (const layout of ["Split", "Stacked"]) {
      await page.getByRole("button", { name: layout, exact: true }).click();
      await page.waitForFunction("window.kodiff.view.getRenderedItems()[0]?.element.shadowRoot.querySelector('[data-line-type=change-addition][data-line]')");
      const edges = await js<number[]>(page, `(()=>{const root=window.kodiff.view.getRenderedItems()[0].element.shadowRoot;const line=root.querySelector('[data-line-type=change-addition][data-line]');const code=line.closest('[data-code]');const gutter=code.querySelector('[data-column-number][data-line-type=change-addition]');const column=document.querySelector('#diff').getBoundingClientRect();const tree=document.querySelector('#sidebar').getBoundingClientRect();const split=window.kodiff.options.diffStyle==='split';return [gutter.getBoundingClientRect().left-(split?(column.left+column.right)/2:column.left),line.getBoundingClientRect().right-innerWidth,root.querySelector('[data-column-number]').getBoundingClientRect().left-tree.right,column.right-innerWidth]})()`);
      if (edges.some(edge => Math.abs(edge) > 1)) failures.push(`${colorScheme} ${layout} row edge offsets: ${edges}`);
    }
    for (const kind of ["line", "file", "edit"]) {
    if (kind === "edit") await page.getByRole("button", { name: "Edit", exact: true }).first().click();
    else { await page.locator("#diff").focus(); await page.keyboard.press(kind === "file" ? "C" : "c"); }
    await page.getByRole("textbox", { name: "Comment for the agent" }).fill("Readable comment");
    for (const selector of [".composer .primary", ".composer .primary kbd", "#send-button .ko-filled-main", "#send-button .ko-filled-arrow"])  {
      const button = page.locator(selector);
      await button.hover({ force: true });
      const result = await js<{ color: string; background: string; ratio: number; fill: string }>(page, `(()=>{ const element=document.querySelector('${selector}');
        const style = getComputedStyle(element);
        const canvas = document.createElement("canvas"); const context = canvas.getContext("2d");
        const rgb = (color) => { context.fillStyle = color; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3); };
        let parent = element; let background = style.backgroundColor;
        while (parent && getComputedStyle(parent).backgroundColor === "rgba(0, 0, 0, 0)") parent = parent.parentElement;
        background = parent ? getComputedStyle(parent).backgroundColor : getComputedStyle(document.body).backgroundColor;
        const luminance = (color) => rgb(color).map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
        const a = luminance(style.color), b = luminance(background);
        return { color: style.color, background, ratio: (Math.max(a, b) + .05) / (Math.min(a, b) + .05), fill: style.backgroundColor };
      })()`);
      if (result.color === result.background || result.ratio < 4.5) failures.push(`${colorScheme} ${selector} hover: ${JSON.stringify(result)}`);
      if (selector.includes("primary") && result.fill !== "rgba(0, 0, 0, 0)") failures.push(`${colorScheme} primary filled: ${result.fill}`);
    }
    await page.locator('.composer .primary').click();
    await page.locator('.composer').waitFor({ state: 'detached' });
    }
    await page.close();
  }
  const scrolling = await run.browser.newPage({ viewport: { width: 1100, height: 820 } });
  const patch = Array.from({ length: 60 }, (_, file) => `diff --git a/file${file}.ts b/file${file}.ts\n--- a/file${file}.ts\n+++ b/file${file}.ts\n@@ -1 +1,40 @@\n-old\n${Array.from({ length: 40 }, (_, line) => `+const value${line} = ${line};`).join("\n")}\n`).join("");
  await routeInput(scrolling, { type: "diff", source: { type: "stdin" } }, patch);
  await scrolling.goto(run.url); await ready(scrolling);
  const diff = scrolling.locator("#diff");
  await diff.hover();
  await scrolling.mouse.wheel(0, 2400);
  await scrolling.waitForFunction("window.kodiff.view.getScrollTop()>1000 && window.kodiff.view.getRenderedItems().some(item=>Number(item.id)>0)");
  const wheelTop = await js<number>(scrolling, "window.kodiff.view.getScrollTop()");
  await scrolling.mouse.wheel(0, 37);
  await scrolling.waitForFunction(`window.kodiff.view.getScrollTop()>${wheelTop}`);
  await diff.focus(); await scrolling.keyboard.press("G");
  await scrolling.waitForFunction("window.kodiff.view.getRenderedItems().some(item=>item.id==='59')");
  await scrolling.keyboard.press("g");
  await scrolling.waitForFunction("window.kodiff.view.getScrollTop()===0 && window.kodiff.view.getRenderedItems().some(item=>item.id==='0')");
  await scrolling.close();
  assert.deepEqual(failures, []);
  process.stdout.write("PASS primary hover contrast and full-width diff fills\n");
} finally { await run.close(); }
