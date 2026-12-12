import assert from "node:assert/strict";
import { resolve } from "node:path";
import { build } from "esbuild";
import { harness, routeInput, source, mockup, ready } from "./harness.ts";
import { initial } from "../review.ts";

const bundle = await build({
  stdin: { contents: `import {createElement} from 'react'; import {renderToStaticMarkup} from 'react-dom/server'; import {Band} from './band.tsx'; import {TextButton} from './text-button.tsx'; export const band=renderToStaticMarkup(createElement(Band,{tint:'none',bar:'none',width:'pane'},'content')); export function button(kind,disabled,label,text,hint,bubble){return renderToStaticMarkup(createElement(TextButton,{kind,disabled,label,onClick(){}},bubble?createElement('span',{className:'bubble'}):text,bubble?createElement('span',{className:'ko-count'},text):hint?createElement('kbd',null,'⌘↵'):null))}`,
    resolveDir: resolve("../webview/ui") },
  bundle: true, write: false, platform: "node", format: "esm", jsx: "automatic",
  banner: { js: `import {createRequire} from 'node:module'; const require=createRequire(process.cwd()+'/package.json');` },
});
const reference = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
const run = await harness("mockup");
try {
  const page = await run.browser.newPage();
  await routeInput(page, { type: "diff", source }, mockup, { ...initial, comments: [
    { id: "markup", file: 4, place: { type: "file" }, text: "A comment" },
  ] });
  await page.goto(run.url); await ready(page);
  async function band(selector: string, classes: string[], attributes: Record<string, string>) {
    const actual = page.locator(selector);
    await actual.waitFor();
    assert.equal(await actual.count(), 1);
    const comparison = await actual.evaluate((element, expected) => {
      const host = element.ownerDocument.createElement("div"); host.innerHTML = expected.markup;
      const shell = host.firstElementChild;
      if (!shell || !shell.firstElementChild || !element.firstElementChild) throw Error("Missing Band shell");
      shell.classList.add(...expected.classes);
      for (const [name, value] of Object.entries(expected.attributes)) shell.setAttribute(name, value);
      shell.firstElementChild.innerHTML = element.firstElementChild.innerHTML;
      return { actual: element.outerHTML, expected: shell.outerHTML };
    }, { markup: reference.band, classes, attributes });
    assert.equal(comparison.actual, comparison.expected);
  }
  async function button(selector: string, kind: "rest" | "main", text: string, disabled: boolean, classes: string[], attributes: Record<string, string>, hint = false, bubble = false) {
    const actual = page.locator(selector);
    await actual.waitFor();
    assert.equal(await actual.count(), 1);
    const comparison = await actual.evaluate((element, expected) => {
      const host = element.ownerDocument.createElement("div"); host.innerHTML = expected.markup;
      const control = host.firstElementChild;
      if (!control) throw Error("Missing TextButton");
      control.classList.add(...expected.classes);
      for (const [name, value] of Object.entries(expected.attributes)) control.setAttribute(name, value);
      return { actual: element.outerHTML, expected: control.outerHTML };
    }, { markup: reference.button(kind, disabled, attributes["aria-label"], text, hint, bubble), classes, attributes });
    assert.equal(comparison.actual, comparison.expected);
  }
  await band('[data-comment-id="markup"]', ["comment-band"], { "data-comment-id": "markup" });
  await button('[data-comment-id="markup"] .comment-controls button:nth-of-type(1)', "rest", "Edit", false, [], { tabindex: "-1" });
  await button('[data-comment-id="markup"] .comment-controls button:nth-of-type(2)', "rest", "Delete", false, [], { tabindex: "-1" });
  assert.equal(await page.locator('.fh[data-file="4"] .viewed input').getAttribute("class"), "ko-checkbox");
  assert.equal(await page.locator('.fh[data-file="4"] .comment span:last-child').getAttribute("class"), "ko-count");
  await button('.fh[data-file="4"] .comment', "rest", "1", false, ["comment"], { "aria-label": "Comment on file", "aria-pressed": "false", tabindex: "-1" }, false, true);
  await page.locator('.fh[data-file="4"]').getByRole("button", { name: "Fold file", exact: true }).click();
  await button('.fh[data-file="4"] .show', "rest", "Show", false, ["show"], { tabindex: "-1" });
  await page.locator('.fh[data-file="4"]').getByRole("button", { name: "Unfold file", exact: true }).click();
  await page.locator('[data-comment-id="markup"]').getByRole("button", { name: "Edit", exact: true }).click();
  await band(".composer", ["composer"], {});
  await button(".composer button:first-of-type", "rest", "Cancel", false, [], {});
  await button(".composer button:last-of-type", "main", "Save", false, ["primary"], {}, true);
  await page.getByRole("textbox", { name: "Comment for the agent" }).fill("");
  await button(".composer button:last-of-type", "main", "Save", true, ["primary"], {}, true);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.locator('.fh[data-file="4"]').getByRole("button", { name: "Comment on file" }).click();
  await band(".composer", ["composer"], {});
  await button(".composer button:last-of-type", "main", "Comment", true, ["primary"], {}, true);
  await page.getByRole("textbox", { name: "Comment for the agent" }).fill("A draft");
  await button(".composer button:last-of-type", "main", "Comment", false, ["primary"], {}, true);
  console.log("PASS slotted DOM matches Band and TextButton markup; checkbox and count classes");
} finally { await run.close(); }
