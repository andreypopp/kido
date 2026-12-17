import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import playwright from "../../koa/node_modules/playwright/index.js";
import { devOverlay } from "./dev-page.ts";

const output = resolve(import.meta.dirname, "../../build/koapp-overlay");
const theme = await readFile(new URL("../theme.css", import.meta.url), "utf8");
await mkdir(output, { recursive: true });

const one = { source: "type check", items: [{ location: "shelf/page.ts(18,19)", message: "TS2304: Cannot find name 'selectedImage'." }] };
const three = { source: "type check", items: [one.items[0], {
  location: `${"packages/with-a-long-directory-name/".repeat(4)}components/gallery/image-actions.ts(157,27)`,
  message: "TS2345: Argument of type '{ name: string; selected: boolean; details: { author: string; image: Blob; }; }' is not assignable to parameter of type 'GalleryEntry'. Property 'size' is missing but required in type 'GalleryEntry'.",
}, { location: "shelf/state.ts(46,8)", message: "TS2322: Type 'undefined' is not assignable to type 'string'." }] };
const syntax = { source: "build", items: [{ location: "shelf/page.ts:31", message: 'Unexpected ")"',
  excerpt: '    list.append(imageRow({ id, name, size, source: imageUrl(id) }));\n                                           ^' }] };
const many = { source: "type check", items: Array.from({ length: 25 }, (_, i) => ({
  location: `shelf/entries.ts(${i + 1},12)`, message: `TS2304: Cannot find name 'entry${i + 1}'.`,
})) };
const selected = new Set(process.argv.slice(2));
const cases = [
  { name: "type", report: one }, { name: "three", report: three }, { name: "syntax", report: syntax },
  { name: "many", report: many, end: true }, { name: "hidden", report: one, hide: true },
  { name: "narrow", report: three, width: 300 }, { name: "short", report: three, height: 180 },
  { name: "fallback", report: one, fallback: true },
].filter(({ name }) => selected.size === 0 || selected.has(name));

const browser = await playwright.webkit.launch({ headless: true });
try {
  for (const mode of ["light", "dark"] as const) {
    const page = await browser.newPage({ viewport: { width: 820, height: 520 }, colorScheme: mode });
    try {
      for (const fixture of cases) {
        await page.setViewportSize({ width: fixture.width ?? 820, height: fixture.height ?? 520 });
        await page.setContent(`<!doctype html><html ${mode === "dark" && !fixture.fallback ? "data-browser-dark" : ""}><head><meta charset="utf-8">
          <style>${fixture.fallback ? "" : theme}
            :root { color-scheme: light dark; background: var(--ko-bg, Canvas); color: var(--ko-fg, CanvasText); }
            body { margin: 20px; font: 14px/1.5 system-ui, sans-serif; } h1 { margin: 0; font-size: 21px; }
            p { margin: 8px 0; } .files { border: 1px solid currentColor; padding: 8px 12px; max-width: 360px; }
          </style></head><body><main><h1>Image shelf</h1><p>Choose an image to add to the shelf.</p>
          <div class="files">harbor.png<br>night-market.jpg<br>postcard.webp</div></main>
          <script>
            window.EventSource = class extends EventTarget {
              constructor() { super(); document.addEventListener('overlay-fixture', event => {
                this.dispatchEvent(new MessageEvent('errors', { data: event.data }));
              }); }
            };
            (${devOverlay.toString()})("fixture");
          </script></body></html>`);
        await page.evaluate(report => document.dispatchEvent(new MessageEvent("overlay-fixture", { data: JSON.stringify(report) })), fixture.report);
        if (fixture.hide) await page.getByRole("button", { name: "hide", exact: true }).click();
        if (fixture.end) await page.locator("[data-koapp-errors] .list").evaluate(list => { list.scrollTop = list.scrollHeight; });
        const path = join(output, `${mode}-${fixture.name}.png`);
        await page.screenshot({ path, caret: "hide" });
        process.stdout.write(`${path}\n`);
      }
    } finally { await page.close(); }
  }
} finally { await browser.close(); }
