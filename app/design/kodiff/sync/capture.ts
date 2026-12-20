// Captures the alternatives of the kodiff design sync (plans/kodiff-design-sync.md).
// Every tile is the built kodiff page (build/kodiff, webview/ui and kodiff/page as they are),
// in WebKit, with the small override that its alternative names below. No tile is redrawn.
//   make -C kodiff build && (cd kodiff && node ../app/design/kodiff/sync/capture.ts [top|chevron|toast|band|pages ...])
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Page } from "playwright";
import { start, settle, shadowCss, type Scheme } from "./lib.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const only = process.argv.slice(2);
const want = (name: string) => !only.length || only.includes(name);
await mkdir(`${here}shots`, { recursive: true });
const { run, open } = await start();
const schemes: Scheme[] = ["light", "dark"];
async function shot(page: Page, name: string, clip: { x: number; y: number; width: number; height: number }) {
  await page.mouse.move(0, 0);
  await settle(page);
  await writeFile(`${here}shots/${name}.png`, await page.screenshot({ type: "png", scale: "device", clip }));
  console.log(name);
}

// Koa's scroll shadow, copied from webview/ui/topics-list.css (.ko-topic-group::after): a 1 px line and a 16 px gradient.
const shadow = (scheme: Scheme) => `
.sync-shadow{--edge-ink:${scheme === "dark" ? "var(--ko-shadow-ink)" : "var(--ko-fg)"};--edge-strength:${scheme === "dark" ? 4 : 1};--edge-depth:round(calc(var(--px) * 16),1px);
 position:absolute;z-index:12;pointer-events:none;height:calc(1px + var(--edge-depth));
 background:linear-gradient(to bottom,var(--line-color) 1px,
  color-mix(in srgb,var(--edge-ink) calc(9% * var(--edge-strength)),transparent) 1px,
  color-mix(in srgb,var(--edge-ink) calc(4.5% * var(--edge-strength)),transparent) calc(1px + var(--edge-depth) / 4),
  color-mix(in srgb,var(--edge-ink) calc(1.8% * var(--edge-strength)),transparent) calc(1px + var(--edge-depth) * .55),transparent)}`;
// The tree column's head in every alternative of question 1: the source on the centre line of a --ko-header-height strip.
const treeHead = `.source-block{padding-top:0}.source-line{height:var(--ko-header-height)}`;

try {
  if (want("top")) {
    const alternatives = {
      a: treeHead,
      b: `${treeHead}
#diff{height:auto;align-self:stretch;margin-top:calc(var(--ko-header-height) - var(--h-header))}
#sync-head{position:absolute;z-index:12;top:0;right:0;height:var(--ko-header-height)}
#sync-head .fh{height:100%;box-shadow:none}`,
      c: `${treeHead}
html body.ko-ui{--h-header:var(--ko-header-height)}`,
    };
    for (const [name, css] of Object.entries(alternatives)) for (const width of [1100, 440]) for (const scheme of schemes) for (const state of ["rest", "scrolled"]) {
      const page = await open({ width, height: 600, scheme, css: css + shadow(scheme), review: { tree: width === 440 ? "hidden" : "column" } });
      if (state === "scrolled") {
        await page.locator("#diff").evaluate(node => { node.scrollTop = 520; });
        await page.waitForFunction(`(()=>{const header=document.querySelector('.fh[data-file="3"][data-kodiff-file-line]'),host=document.getElementById("diff");return header&&Math.abs(header.getBoundingClientRect().top-host.getBoundingClientRect().top)<=1})()`);
        await settle(page);
      }
      await page.evaluate(`(()=>{
        const host=document.getElementById('diff'),body=document.getElementById('body'),box=host.getBoundingClientRect(),origin=body.getBoundingClientRect();
        const stuck=[...document.querySelectorAll('.fh')].filter(h=>Math.abs(h.getBoundingClientRect().top-box.top)<=1).at(-1);
        let bottom=stuck.getBoundingClientRect().bottom;
        if(${JSON.stringify(name)}==='b'){
          const head=document.createElement('div');head.id='sync-head';head.style.left=(box.left-origin.left)+'px';
          head.append(stuck.cloneNode(true));body.append(head);bottom=head.getBoundingClientRect().bottom;
        }
        if(host.scrollTop>0){const edge=document.createElement('div');edge.className='sync-shadow';edge.style.cssText='left:'+(box.left-origin.left)+'px;right:0;top:'+(bottom-origin.top-1)+'px';body.append(edge)}
      })()`);
      await shot(page, `top-${name}-${width}-${state}-${scheme}`, { x: 0, y: 0, width, height: width === 440 ? 260 : 200 });
      await page.close();
    }
  }

  if (want("chevron")) {
    // Koa's glyph, from webview/ui/topics-list.css (.ko-topic-chevron): "‹" in the prose font at 15/22, turned about its ink's centre.
    const glyph = `content:'‹';display:block;width:auto;height:auto;border:0;transform:none;transform-origin:.214em .817em;font:400 round(calc(var(--px) * 15),1px)/round(calc(var(--px) * 22),1px) var(--prose)`;
    const koa = `
.fold{color:var(--faint-text)}.fold::before{${glyph};rotate:-90deg}.fold[aria-expanded=false]::before{transform:none;rotate:180deg}
.ko-filled-arrow::after{${glyph};inset:calc(50% - .817em) auto auto calc(50% - .214em);margin:0;color:var(--on-accent);rotate:-90deg}
#column-toggle{height:var(--lh-code);display:grid;place-items:center}#column-toggle button{font-size:0;color:var(--faint-text)}#column-toggle button::before{${glyph}}`;
    const treeIcon = `[data-item-type="folder"] [data-item-section="icon"] svg{display:none}[data-item-type="folder"] [data-item-section="icon"]{display:grid;place-items:center}`;
    const alternatives: Record<string, { css: string; tree: string }> = {
      "a": { css: koa, tree: "" },
      "a-tree": { css: koa, tree: `${treeIcon}[data-item-type="folder"] [data-item-section="icon"]{color:var(--faint-text)}
[data-item-type="folder"] [data-item-section="icon"]::before{${glyph};rotate:-90deg}[data-item-type="folder"][aria-expanded="false"] [data-item-section="icon"]::before{rotate:180deg}` },
      "b": { css: "", tree: "" },
      "b-tree": { css: "", tree: `${treeIcon}[data-item-type="folder"] [data-item-section="icon"]{color:var(--secondary)}
[data-item-type="folder"] [data-item-section="icon"]::before{content:"";width:round(calc(var(--px) * 5),1px);height:round(calc(var(--px) * 5),1px);border:solid currentColor;border-width:0 1px 1px 0;transform:rotate(45deg)}
[data-item-type="folder"][aria-expanded="false"] [data-item-section="icon"]::before{transform:rotate(-45deg)}` },
    };
    for (const [name, alternative] of Object.entries(alternatives)) for (const scheme of schemes) {
      const page = await open({ width: 1100, height: 600, scheme, css: alternative.css });
      await page.locator('.fh[data-file="1"] .fold').click();
      await page.locator('[data-item-type="folder"]').last().click();
      await page.waitForFunction(`document.querySelector('file-tree-container').shadowRoot.querySelector('[data-item-type="folder"][aria-expanded="false"]')&&document.querySelector('.fh[data-file="1"] .fold[aria-expanded=false]')`);
      await settle(page);
      if (alternative.tree) await shadowCss(page, alternative.tree);
      await shot(page, `chevron-${name}-${scheme}`, { x: 0, y: 0, width: 330, height: 600 });
      const spots: Record<string, { x: number; y: number }> = await page.evaluate(`(()=>{const tree=document.querySelector('file-tree-container').shadowRoot,centre=e=>{const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}};return{
        'fold-open':centre(document.querySelector('.fh[data-file="0"] .fold')),'fold-closed':centre(document.querySelector('.fh[data-file="1"] .fold')),
        'send':centre(document.querySelector('.ko-filled-arrow')),'column':centre(document.querySelector('#column-toggle')),
        'folder-open':centre(tree.querySelector('[data-item-type="folder"][aria-expanded="true"] [data-item-section="icon"]')),'folder-closed':centre(tree.querySelector('[data-item-type="folder"][aria-expanded="false"] [data-item-section="icon"]'))}})()`);
      for (const [spot, centre] of Object.entries(spots)) await shot(page, `chevron-${name}-${scheme}-${spot}`, { x: Math.round(centre.x) - 18, y: Math.round(centre.y) - 12, width: 36, height: 24 });
      await page.close();
    }
  }
  if (want("toast")) {
    const message = "@kido-review is not an agent any more: its pane runs zsh, not koa, pi or claude-code. Choose another agent, or copy the review and paste it there.";
    // (b) and (c) use the library's notice (webview/ui/notice-line.css): .ko-notice-clamp is Koa's alert line, .ko-notice alone is its opened form.
    const grow = `#tree-surface{height:auto;min-height:round(calc(var(--px) * 26),1px);align-items:flex-end}#tree-control{height:round(calc(var(--px) * 26),1px)}#tree-surface #toast{padding:var(--s-2) 0}footer #toast{padding-top:var(--s-2)}`;
    const alternatives: Record<string, { className: string; css: string }> = {
      a: { className: "ko-notice ko-notice-line", css: "" },
      b: { className: "ko-notice ko-notice-clamp", css: grow },
      c: { className: "ko-notice", css: grow },
    };
    for (const [name, alternative] of Object.entries(alternatives)) for (const width of [1100, 440]) for (const scheme of schemes) {
      const page = await open({ width, height: 600, scheme, css: alternative.css, review: { tree: width === 440 ? "hidden" : "column" }, send: { type: "refused", message } });
      if (width === 440) await page.getByRole("button", { name: "Open the tree" }).click();
      await page.locator("#send-button .ko-filled-main").click();
      await page.locator("#toast .ko-notice-text").waitFor();
      await page.locator("#toast").evaluate((node, className) => { node.className = className; node.title = node.querySelector(".ko-notice-text")?.textContent ?? ""; }, alternative.className);
      await shot(page, `toast-${name}-${width}-${scheme}`, width === 440 ? { x: 0, y: 420, width: 440, height: 180 } : { x: 0, y: 360, width: 440, height: 240 });
      await page.close();
    }
  }
  if (want("band")) {
    for (const name of ["a", "b"]) for (const width of [1100, 440]) for (const scheme of schemes) {
      const page = await open({ width, height: 640, scheme, review: { tree: width === 440 ? "hidden" : "column" } });
      await page.locator('[data-column-number="5"][data-line-type="change-addition"]').first().hover();
      await page.locator('[data-additions] [data-utility-button], [data-unified] [data-utility-button]').last().click();
      const box = page.getByRole("textbox", { name: "Comment for the agent" });
      await box.fill("Say which protocol version this text is for.");
      // (b): the library's neutral tint (webview/ui/band.css, .ko-band-tint-neutral: 5% of the text colour), as Koa's composer.
      // The tint also covers the composer's gutter cell, so that the bar is the band's left edge, as in Koa.
      if (name === "b") {
        await page.locator(".composer").evaluate(node => node.classList.replace("ko-band-tint-none", "ko-band-tint-neutral"));
        await page.evaluate(`(()=>{const walk=root=>{for(const e of root.querySelectorAll('*')){if(e.matches('[data-gutter-buffer][data-kodiff-composer]'))e.style.setProperty('background-color','color-mix(in srgb,var(--ko-fg) var(--band),var(--ko-bg))','important');if(e.shadowRoot)walk(e.shadowRoot)}};walk(document)})()`);
      }
      await shot(page, `band-${name}-${width}-${scheme}`, width === 440 ? { x: 0, y: 100, width, height: 540 } : { x: 0, y: 90, width, height: 470 });
      await page.close();
    }
  }
  if (want("pages")) for (const name of ["top", "chevron", "toast", "band"]) {
    const page = await run.browser.newPage({ viewport: { width: 1464, height: 900 }, deviceScaleFactor: 2 });
    await page.goto(pathToFileURL(`${here}${name}.html`).href, { waitUntil: "load" });
    await page.evaluate("Promise.all([...document.images].map(image=>image.decode()))");
    await writeFile(`${here}${name}.png`, await page.screenshot({ type: "png", fullPage: true, scale: "device" }));
    console.log(`${name}.png`);
    await page.close();
  }
} finally { await run.close(); }
