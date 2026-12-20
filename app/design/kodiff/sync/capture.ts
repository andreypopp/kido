// Captures the states of the kodiff design sync (plans/kodiff-design-sync.md; NOTES.md, "The sync with Koa's decisions").
// Every tile is the built kodiff page (build/kodiff: kodiff/page and webview/ui as they are) in WebKit,
// with the overrides below, which are the design. No tile is redrawn.
//   make -C kodiff build && (cd kodiff && node ../app/design/kodiff/sync/capture.ts [state ... | page])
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
type Clip = { x: number; y: number; width: number; height: number };
async function shot(page: Page, name: string, clip: Clip, last?: (page: Page) => Promise<void>) {
  await page.mouse.move(0, 0);
  await settle(page);
  await last?.(page);
  await writeFile(`${here}shots/${name}.png`, await page.screenshot({ type: "png", scale: "device", clip }));
  console.log(name);
}

// Koa's glyph (webview/ui/topics-list.css, .ko-topic-chevron): "‹" in the prose font at 15/22, turned about its ink's centre, in the faint text colour.
const glyph = `content:'‹';display:block;width:auto;height:auto;border:0;transform:none;transform-origin:.214em .817em;font:400 round(calc(var(--px) * 15),1px)/round(calc(var(--px) * 22),1px) var(--prose)`;
// Koa's scroll shadow (webview/ui/topics-list.css, .ko-topic-group::after): a 1 px line and a 16 px gradient.
const shadow = (scheme: Scheme) => `
.sync-shadow{--edge-ink:${scheme === "dark" ? "var(--ko-shadow-ink)" : "var(--ko-fg)"};--edge-strength:${scheme === "dark" ? 4 : 1};--edge-depth:round(calc(var(--px) * 16),1px);
 position:absolute;z-index:12;pointer-events:none;height:calc(1px + var(--edge-depth));
 background:linear-gradient(to bottom,var(--line-color) 1px,
  color-mix(in srgb,var(--edge-ink) calc(9% * var(--edge-strength)),transparent) 1px,
  color-mix(in srgb,var(--edge-ink) calc(4.5% * var(--edge-strength)),transparent) calc(1px + var(--edge-depth) / 4),
  color-mix(in srgb,var(--edge-ink) calc(1.8% * var(--edge-strength)),transparent) calc(1px + var(--edge-depth) * .55),transparent)}`;
const design = (scheme: Scheme) => `
/* The tree column's head: the source on the centre line of Kido's strip. Not in the floating tree. */
body[data-tree="column"] .source-block{padding-top:0}
body[data-tree="column"] .source-line{height:var(--ko-header-height)}
.source,.failure-source{font:600 round(calc(var(--px) * 15),1px)/round(calc(var(--px) * 22),1px) var(--prose)}
.failure-source{height:var(--ko-header-height);padding-left:var(--s-5)}
/* The diff's head: the current file's header, 40 px. Only the head keeps room for the pane's toolbar. */
#diff{height:auto;align-self:stretch;margin-top:calc(var(--ko-header-height) - var(--h-header))}
#sync-head{position:absolute;z-index:12;top:0;right:0;height:var(--ko-header-height)}
#sync-head .fh{height:100%}
#sync-head .fh:not([data-kodiff-cursor]){box-shadow:none}
#diff .fh{padding-right:var(--s-4)}
/* One chevron. */
.fold{color:var(--faint-text)}.fold::before{${glyph};rotate:-90deg}.fold[aria-expanded=false]::before{transform:none;rotate:180deg}
.ko-filled-arrow::after{${glyph};inset:calc(50% - .817em) auto auto calc(50% - .214em);margin:0;color:var(--on-accent);rotate:-90deg}
#column-toggle{height:var(--lh-code);display:grid;place-items:center}#column-toggle button{font-size:0;color:var(--faint-text)}#column-toggle button::before{${glyph}}
#column-toggle button[aria-label^="Show"]::before{rotate:180deg}
/* webview/ui/dot.css, which kodiff's page does not import yet; the waiting colour is topics-list.css's .ko-dot-waiting. */
.ko-dot{display:inline-block;flex:none;width:var(--s-3);height:var(--s-3);border-radius:50%;background:var(--faint-text)}.ko-dot-running{background:var(--ok)}.ko-dot-waiting{background:var(--warning)}
/* The long toast: the library's .ko-notice-clamp. */
#tree-surface{height:auto;min-height:round(calc(var(--px) * 26),1px);align-items:flex-end}#tree-control{height:round(calc(var(--px) * 26),1px)}#tree-surface #toast{padding:var(--s-2) 0}footer #toast{padding-top:var(--s-2)}
${shadow(scheme)}`;
const treeDesign = `[data-item-type="folder"] [data-item-section="icon"] svg{display:none}
[data-item-type="folder"] [data-item-section="icon"]{display:grid;place-items:center;color:var(--faint-text)}
[data-item-type="folder"] [data-item-section="icon"]::before{${glyph};rotate:-90deg}[data-item-type="folder"][aria-expanded="false"] [data-item-section="icon"]::before{rotate:180deg}`;
// The head and the shadows, from the page's own state. The head is a copy of the header row that the diff library has stuck.
async function dress(page: Page) {
  await page.evaluate(`(()=>{
    document.querySelectorAll('#sync-head,.sync-shadow').forEach(e=>e.remove());
    const host=document.getElementById('diff'),body=document.getElementById('body'),box=host.getBoundingClientRect(),origin=body.getBoundingClientRect();
    const stuck=[...document.querySelectorAll('.fh')].filter(h=>Math.abs(h.getBoundingClientRect().top-box.top)<=1).at(-1);
    const head=document.createElement('div');head.id='sync-head';head.style.left=(box.left-origin.left)+'px';
    head.append(stuck.cloneNode(true));body.append(head);
    const edge=(left,right,top)=>{const e=document.createElement('div');e.className='sync-shadow';e.style.cssText='left:'+left+'px;right:'+right+'px;top:'+(top-1)+'px';body.append(e)};
    if(host.scrollTop>0)edge(box.left-origin.left,0,head.getBoundingClientRect().bottom-origin.top+(stuck.hasAttribute('data-kodiff-cursor')?1:0));
    const tree=document.getElementById('tree'),scroller=tree.querySelector('file-tree-container')?.shadowRoot.querySelector('[data-file-tree-virtualized-scroll]');
    if(scroller&&scroller.scrollTop>0&&document.body.dataset.tree==='column'){const t=tree.getBoundingClientRect();edge(t.left-origin.left,origin.right-t.right+1,t.top-origin.top)}
  })()`);
}
async function scrollDiff(page: Page) {
  await page.locator("#diff").evaluate(node => { node.scrollTop = 520; });
  await page.waitForFunction(`(()=>{const header=document.querySelector('.fh[data-file="3"][data-kodiff-file-line]'),host=document.getElementById("diff");return header&&Math.abs(header.getBoundingClientRect().top-host.getBoundingClientRect().top)<=1})()`);
  await settle(page);
}
const long = "@kido-review is not an agent any more: its pane runs zsh, not koa, pi or claude-code. Choose another agent, or copy the review and paste it there.";
const badrange = { type: "bad_range", message: "fatal: ambiguous argument 'mian...feature': unknown revision or path not in the working tree." };
type State = { width: number; height?: number; clip?: (width: number, height: number) => Clip; tree?: "hidden"; failure?: unknown; send?: unknown; act?: (page: Page) => Promise<void>; after?: (page: Page) => Promise<void> };
const stacked = async (page: Page) => { await page.locator("#diff").focus(); await page.keyboard.press("s"); await page.waitForFunction("window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='ko_server/src/router.rs')?.element.shadowRoot.querySelector('[data-diff-type=single]')!=null"); };
const openTree = async (page: Page) => { await page.getByRole("button", { name: "Open the tree" }).click(); await page.locator("#tree-dialog[open]").waitFor(); };
const states: Record<string, State> = {
  "wide": { width: 1100 },
  "wide-scrolled": { width: 1100, act: scrollDiff },
  "wide-tree-scrolled": { width: 1100, height: 300, act: async page => { await page.evaluate(`document.querySelector('file-tree-container').shadowRoot.querySelector('[data-file-tree-virtualized-scroll]').scrollTop=44`); } },
  "wide-folded": { width: 1100, act: async page => {
    await page.locator('.fh[data-file="0"] .fold').click(); await page.locator('.fh[data-file="1"] .fold').click(); await page.locator('[data-item-type="folder"]').last().click();
    await page.waitForFunction(`document.querySelector('file-tree-container').shadowRoot.querySelector('[data-item-type="folder"][aria-expanded="false"]')&&document.querySelector('.fh[data-file="1"] .fold[aria-expanded=false]')`);
  } },
  "wide-header-cursor": { width: 1100, act: async page => { await scrollDiff(page); await page.evaluate(`document.querySelector('.fh[data-file="3"]').click()`); await page.locator('.fh[data-file="3"][data-kodiff-cursor="header"]').waitFor(); } },
  "stacked-scrolled": { width: 760, act: async page => { await stacked(page); await scrollDiff(page); } },
  "narrow": { width: 440, tree: "hidden" },
  "narrow-scrolled": { width: 440, tree: "hidden", act: scrollDiff },
  "narrow-floating": { width: 440, tree: "hidden", height: 480, act: openTree },
  "hidden-scrolled": { width: 1100, tree: "hidden", act: scrollDiff },
  "hidden-floating": { width: 1100, tree: "hidden", height: 480, act: openTree },
  "failure": { width: 1100, failure: badrange },
  "toast-long": { width: 1100, send: { type: "refused", message: long }, clip: (width, height) => ({ x: 0, y: height - 200, width: 440, height: 200 }),
    act: async page => { await page.locator("#send-button .ko-filled-main").click(); await page.locator("#toast .ko-notice-text").waitFor(); await page.locator("#toast").evaluate((node, text) => { node.className = "ko-notice ko-notice-clamp"; node.title = text; }, long); } },
  "toast-long-narrow": { width: 440, tree: "hidden", send: { type: "refused", message: long }, clip: (width, height) => ({ x: 0, y: height - 200, width: 440, height: 200 }),
    act: async page => { await openTree(page); await page.locator("#send-button .ko-filled-main").click(); await page.locator("#toast .ko-notice-text").waitFor(); await page.locator("#toast").evaluate((node, text) => { node.className = "ko-notice ko-notice-clamp"; node.title = text; }, long); } },
  // Unit 2: an agent's state in the Send menu is the library's dot, not a word.
  "menu-dots": { width: 1100, clip: (width, height) => ({ x: 0, y: height - 260, width: 440, height: 260 }),
    act: async page => { await page.getByRole("button", { name: "Choose an agent" }).click(); await page.getByRole("menu").waitFor(); },
    after: async page => { await page.evaluate(`[...document.querySelectorAll('.ko-popup .ko-row-tag')].map(tag=>{const word=tag.textContent.trim();tag.style.fontSize='0';tag.style.display='flex';tag.style.alignItems='center';tag.style.alignSelf='stretch';
      const kind=word==='working'?'ko-dot-running':word==='waiting'?'ko-dot-waiting':'';
      if(kind){const dot=document.createElement('span');dot.className='ko-dot '+kind;tag.append(dot)}return word}).join(' ')`); } },
  // Unit 4: keys do not go to the diff (the pane has no focus, or the tree, the filter or a menu has the keys).
  "cursor-away": { width: 1100, clip: () => ({ x: 232, y: 0, width: 868, height: 260 }),
    after: async page => { await shadowCss(page, `[data-kodiff-cursor="line"]{background-image:linear-gradient(var(--secondary),var(--secondary)),linear-gradient(var(--secondary),var(--secondary))!important}[data-column-number][data-kodiff-cursor="line"]{box-shadow:inset 2px 0 var(--secondary)!important}`); } },
  "cursor-here": { width: 1100, clip: () => ({ x: 232, y: 0, width: 868, height: 260 }) },
  "composer-away": { width: 1100, clip: () => ({ x: 232, y: 0, width: 868, height: 260 }),
    act: async page => { await page.locator('[data-column-number="5"][data-line-type="change-addition"]').first().hover(); await page.locator('[data-additions] [data-utility-button]').last().click(); await page.getByRole("textbox", { name: "Comment for the agent" }).fill("Say which protocol version this text is for."); },
    after: async page => { await shadowCss(page, `[data-kodiff-cursor="line"]{background-image:linear-gradient(var(--secondary),var(--secondary)),linear-gradient(var(--secondary),var(--secondary))!important}[data-column-number][data-kodiff-cursor="line"],[data-column-number][data-kodiff-draft],[data-gutter-buffer][data-kodiff-composer]{box-shadow:inset 2px 0 var(--secondary)!important}`); } },
  "composer-here": { width: 1100, clip: () => ({ x: 232, y: 0, width: 868, height: 260 }),
    act: async page => { await page.locator('[data-column-number="5"][data-line-type="change-addition"]').first().hover(); await page.locator('[data-additions] [data-utility-button]').last().click(); await page.getByRole("textbox", { name: "Comment for the agent" }).fill("Say which protocol version this text is for."); } },
};
try {
  for (const [name, state] of Object.entries(states)) for (const scheme of schemes) {
    if (!want(name) || only.includes("page")) continue;
    const height = state.height ?? 600;
    const page = await open({ width: state.width, height, scheme, css: design(scheme), review: { tree: state.tree ?? "column" }, send: state.send, failure: state.failure });
    if (!state.failure) {
      await state.act?.(page);
      await settle(page);
      await shadowCss(page, treeDesign);
      await dress(page);
    }
    await shot(page, `${name}-${scheme}`, state.clip?.(state.width, height) ?? { x: 0, y: 0, width: state.width, height: Math.min(height, 300) }, state.after);
    await page.close();
  }
  if (!only.length || only.includes("page")) {
    const page = await run.browser.newPage({ viewport: { width: 1464, height: 900 }, deviceScaleFactor: 2 });
    await page.goto(pathToFileURL(`${here}states.html`).href, { waitUntil: "load" });
    await page.evaluate("Promise.all([...document.images].map(image=>image.decode()))");
    await writeFile(`${here}states.png`, await page.screenshot({ type: "png", fullPage: true, scale: "device" }));
    console.log("states.png");
    await page.close();
  }
} finally { await run.close(); }
