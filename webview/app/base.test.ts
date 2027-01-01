import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import playwright, { type Page } from "../../koa/node_modules/playwright/index.js";
import { defaultDocument } from "./build.ts";
import { inlineDocument } from "../document.ts";

const body = '<main><h1>Title</h1><p><a href="#x">link</a></p><form><input aria-label="field"><input type="checkbox" aria-label="box"><button>Send</button></form><ul><li>one</li></ul></main>';
const styles = (page: Page, selector: string, ...names: string[]) => page.locator(selector).first()
  .evaluate((node, names) => names.map(name => getComputedStyle(node).getPropertyValue(name)), names);
const open = (page: Page, css: string, script: string) => page.setContent(inlineDocument(defaultDocument(), css, script));

test("the base look in WebKit: the app's CSS wins, focus is visible and only plain elements have margins", { timeout: 30_000 }, async t => {
  const browser = await playwright.webkit.launch({ timeout: 10_000 });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  page.setDefaultTimeout(5000);

  await open(page, `body { margin: 7px; color: rgb(1, 2, 3); } h1 { font-size: 30px; }
    @layer app { button { color: rgb(4, 5, 6); } ul { padding-inline-start: 3px; } }`, `document.body.innerHTML = ${JSON.stringify(body)};`);
  assert.deepEqual(await styles(page, "body", "margin-top", "color"), ["7px", "rgb(1, 2, 3)"]);
  assert.deepEqual(await styles(page, "h1", "font-size"), ["30px"]);
  assert.deepEqual(await styles(page, "button", "color"), ["rgb(4, 5, 6)"]);
  assert.deepEqual(await styles(page, "ul", "padding-left"), ["3px"]);

  await open(page, ":root { font-size: 20px; color: rgb(7, 8, 9); }", `document.body.innerHTML = "<p>text</p>";`);
  assert.deepEqual(await styles(page, "p", "font-size", "color"), ["20px", "rgb(7, 8, 9)"]);

  await open(page, "", `document.body.innerHTML = '<ul data-empty="None"></ul><ul role="list"><li id=box><input type=checkbox><span>a</span></li><li id=button><button>Go</button><span>a</span></li><li id=text><span>a</span><button>Go</button></li></ul>';`);
  assert.deepEqual(await styles(page, "ul[data-empty]", "padding-left"), ["0px"]);
  const width = (selector: string) => page.locator(selector).evaluate(node => node.getBoundingClientRect().width);
  assert.equal(await width("#box input"), 12);
  assert.ok(await width("#button button") < 50);
  assert.ok(await width("#text span") > 500);

  const look = async () => {
    assert.deepEqual(await styles(page, "body", "margin-top", "padding-left"), ["0px", "0px"]);
    assert.deepEqual(await styles(page, "main", "padding-left", "max-width"), ["24px", "720px"]);
    assert.deepEqual(await styles(page, "h1", "font-size", "line-height"), ["15px", "40px"]);
  };
  await open(page, "", `document.body.innerHTML = ${JSON.stringify(body)};`);
  await look();
  for (const [selector, property] of [["a", "outline-style"], ['[aria-label="field"]', "box-shadow"], ['[type="checkbox"]', "outline-style"], ["button", "outline-style"]]) {
    const before = await styles(page, selector, property);
    // WebKit on macOS moves to links and buttons only with Option+Tab.
    await page.keyboard.press("Alt+Tab");
    assert.equal(await page.locator(selector).evaluate(node => node === document.activeElement), true, selector);
    assert.notDeepEqual(await styles(page, selector, property), before, selector);
  }

  const react = await build({
    stdin: { contents: `import { createElement as h } from "react"; import { createRoot } from "react-dom/client";
      createRoot(document.getElementById("root")).render(h("main", null, h("h1", null, "Title")));`, resolveDir: import.meta.dirname },
    nodePaths: [join(import.meta.dirname, "../ui/node_modules")], bundle: true, write: false, format: "esm",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  await open(page, "", react.outputFiles[0]!.text);
  await page.locator("h1").waitFor();
  await look();

  await open(page, "", `document.body.innerHTML = "<div id=pane>x</div><canvas></canvas>";`);
  for (const selector of ["#pane", "canvas"]) {
    assert.deepEqual(await styles(page, selector, "margin-left", "margin-top"), ["0px", "0px"], selector);
    assert.equal(await page.locator(selector).evaluate(node => node.getBoundingClientRect().x), 0, selector);
  }
});
