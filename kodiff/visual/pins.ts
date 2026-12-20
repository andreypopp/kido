import { writeFile, readFile } from "node:fs/promises";
import type { Page } from "playwright";

import { routeRpc, boxes, harness, routeInput, source } from "./harness.ts";
import { rpcRoute, rpcPath } from "../testdata/rpc.ts";
import assert from "node:assert/strict";
import { deadline } from "../../koa/visual/deadline.ts";
import { js } from "../../koa/visual/capture.ts";

// @pierre/diffs' ResizeManager, Virtualizer and CodeView observers can defer a resize loop in WebKit.
const deferredResize = "ResizeObserver loop completed with undelivered notifications.";

const run = await harness();
const { browser: launched, url } = run;
try {
const csp = (await readFile("../ko_wire/src/http.rs", "utf8")).match(/const CSP: &str = "([^"]+)";/)?.[1] ?? "";
assert.ok(csp, "ko CSP must be read from its owner");
const results: { name: string; result: string; evidence: unknown }[] = [];
const only = process.argv.slice(2);
async function until(page: Page, predicate: string, action = ""): Promise<void> {
  await js(page, `new Promise((resolve,reject)=>{let observer;const cleanup=()=>{clearTimeout(timer);observer?.disconnect();window.removeEventListener("kodiff-render",check);window.removeEventListener("kodiff-search",check)};const check=()=>{try{if(${predicate}){cleanup();resolve(true)}}catch(error){cleanup();reject(error)}};const timer=setTimeout(()=>{cleanup();reject(Error("condition deadline: "+${JSON.stringify(predicate)}))},5000);observer=new MutationObserver(check);observer.observe(document,{subtree:true,childList:true,attributes:true,characterData:true});for(const element of document.querySelectorAll("*"))if(element.shadowRoot)observer.observe(element.shadowRoot,{subtree:true,childList:true,attributes:true,characterData:true});window.addEventListener("kodiff-render",check);window.addEventListener("kodiff-search",check);${action};check()})`);
}
async function changed(page: Page, action: string): Promise<void> {
  await js(page, `new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('render event deadline')),5000);window.addEventListener('kodiff-render',()=>{clearTimeout(timer);requestAnimationFrame(()=>resolve(true))},{once:true});${action}})`);
}
async function pin(name: string, fixture: "production" | "instrumented", task: (page: Page) => Promise<unknown>, setup?: (page: Page) => Promise<void>): Promise<void> {
  if (only.length && !only.some(filter => name.includes(filter))) return;
  const production = fixture === "production";
  const page = await launched.newPage({ viewport: { width: 1200, height: 800 }, colorScheme: "light" });
  const snapshot = await run.state();
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("pageerror", error => { if (error.message !== deferredResize) pageErrors.push(error.message); });
  try {
    await page.addInitScript(`(() => {
      Object.assign(window, { kodiffWorkerEvidence: { urls: [], replies: [], violations: [] } });
      const evidence = Reflect.get(window, "kodiffWorkerEvidence");
      evidence.hold = ${JSON.stringify(name.includes("survives late worker tokens"))};
      evidence.pending = [];
      evidence.release = () => { evidence.hold = false; for (const [worker, data] of evidence.pending.splice(0)) worker.dispatchEvent(new MessageEvent('message', { data })); }; 
      window.addEventListener("securitypolicyviolation", event => evidence.violations.push(event.violatedDirective));
      const Original = window.Worker;
      window.Worker = class extends Original {
        constructor(url, options) {
          super(url, options);
          evidence.urls.push(String(url));
          this.addEventListener("message", event => {
            if (evidence.hold && event.data.requestType === 'diff') {
              event.stopImmediatePropagation(); evidence.pending.push([this, event.data]); return;
            }
            evidence.replies.push(event.data);
          });
        }
      };
    })()`);
    await page.route(url, async route => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": csp } });
    });
    await setup?.(page);
    await page.goto(url);
    await until(page, "document.documentElement.dataset.ready === 'true'");
    await until(page, "window.kodiff.view.getRenderedItems().some(item=>item.item.fileDiff.name==='src/block.ts')", "window.kodiff.view.scrollTo({type:'item',id:window.kodiff.items.find(item=>item.fileDiff.name==='src/block.ts').id,align:'start'})");
    await until(page, "window.kodiff.view.getRenderedItems().some(item=>item.element.shadowRoot?.querySelector('[data-line]'))");
    await changed(page, `const k=window.kodiff;k.renders=[];k.loads=[];k.search={};const loader=k.options.loadDiffFiles,post=k.options.onPostRender;k.options={...k.options,unsafeCSS:k.options.unsafeCSS+${JSON.stringify(production ? "" : ' [data-column-number="50"], [data-gutter-buffer="annotation"]{border-left:2px solid var(--ko-color-4)}')},onPostRender(node,instance,phase,context){post?.(node,instance,phase,context);for(const row of node.shadowRoot?.querySelectorAll('[data-line]')??[])row.setAttribute('data-kodiff-mark','');k.renders.push({id:context.item.id,phase});window.dispatchEvent(new Event('kodiff-render'))},onSearchStateChange(state){k.search.state=state;window.dispatchEvent(new Event('kodiff-search'))},async loadDiffFiles(diff){k.loads.push(diff.name);return loader(diff)}};k.openSearch=query=>{k.view.openSearch({query,scope:'all'});document.getElementById('diff').focus()};k.view.setOptions(k.options);for(const item of k.items){item.collapsed=false;if(!${JSON.stringify(production)})item.annotations=[{side:item.fileDiff.type==='deleted'?'deletions':'additions',lineNumber:0,metadata:{content:{type:'notice',text:'File notice: '+item.fileDiff.name}}},...(item.fileDiff.name==='src/block.ts'?[{side:'additions',lineNumber:50,metadata:{content:{type:'notice',text:'Line notice'}}}]:[])];item.version++;k.view.updateItem(item)}`);
    await until(page, "window.kodiff.view.getRenderedItems().some(item=>item.item.fileDiff.name==='src/block.ts')", "window.kodiff.view.scrollTo({type:'item',id:window.kodiff.items.find(item=>item.fileDiff.name==='src/block.ts').id,align:'start'})");
    const evidence = await deadline(name, 20, task(page));
    assert.deepEqual(await js(page, "window.kodiffWorkerEvidence.violations"), [], "no CSP violations during the whole run");
    assert.deepEqual(consoleErrors, [], "no console errors or stub failures");
    assert.deepEqual(pageErrors, [], "no page errors");
    results.push({ name, result: "PASS", evidence: { value: evidence, consoleErrors } });
  } catch (error) {
    await writeFile(`../build/kodiff/failure-${name.replaceAll(/[^a-z0-9]+/g, "-")}.json`, JSON.stringify(await js(page, `({tree:[...document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[data-item-path]")??[]].map(n=>({path:n.dataset.itemPath,tabindex:n.getAttribute("tabindex"),focused:n.hasAttribute("data-item-focused")})),lines:window.kodiff.view.getRenderedItems().slice(0,1).map(item=>[...item.element.shadowRoot.querySelectorAll("[data-line]")].map(n=>n.dataset.line))})`), null, 2));
    results.push({ name, result: "FAIL", evidence: `${error instanceof Error ? error.message : String(error)}; stage: ${await js(page, "window.kodiff?.pinStage ?? 'unmarked'")}; page errors: ${pageErrors.join('; ')}` });
  } finally {
    const current = await run.state();
    if (JSON.stringify(current.review) !== JSON.stringify(snapshot.review)) await run.call("review", [current.revision, snapshot.review]);
    await page.unrouteAll({ behavior: "ignoreErrors" }); await page.close();
  }
  process.stdout.write(`${JSON.stringify(results.at(-1))}\n`);
}
const root = "window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='src/block.ts').element.shadowRoot";
  await pin('native horizontal owner keeps library columns fixed', 'production', async page => {
    await page.locator('#diff').focus();
    await page.keyboard.press('w');
    await until(page, "document.querySelector('#wrap button').getAttribute('aria-pressed')==='false'");
    assert.equal(await js(page, 'window.kodiff.options.overflow'), 'wrap');
    const columns = await js<{ overflow: string; offset: number; width: number; scroll: number }[]>(page, `(()=>[...${root}.querySelectorAll('[data-code]')].map(node=>({overflow:getComputedStyle(node).overflowX,offset:node.scrollLeft,width:node.clientWidth,scroll:node.scrollWidth})))()`);
    assert.ok(columns.every(column => column.offset === 0));
    assert.ok(await js(page, `(()=>[...${root}.querySelectorAll('[data-line]')].every(node=>getComputedStyle(node).whiteSpace==='pre'))()`));
    const geometry = await js<number[]>(page, "(()=>{const s=document.getElementById('horizontal-scroll');return [s.offsetHeight-s.clientHeight,s.offsetWidth-s.clientWidth,s.getBoundingClientRect().bottom-document.getElementById('diff').getBoundingClientRect().bottom]})()");
    assert.deepEqual(geometry, [0, 0, 0]);
    return { columns, geometry, thumb: 'not observable in headless WebKit' };
  });
  for (const theme of ['light', 'dark'] as const) await pin(`tree current fill ${theme}`, 'production', async page => {
    await page.emulateMedia({ colorScheme: theme });
    const path = 'src/block.ts';
    const read = () => js<{ background: string; fill: string; page: string; shadow: string; lines: string; height: number }>(page, `(()=>{const row=window.kodiff.tree.getFileTreeContainer().shadowRoot.querySelector('[data-item-path="${path}"]'),probe=document.createElement('div');row.append(probe);probe.style.background='color-mix(in srgb,var(--accent) 12%,var(--ko-bg))';const fill=getComputedStyle(probe).backgroundColor;probe.style.background='var(--ko-bg)';const background=getComputedStyle(probe).backgroundColor;probe.style.boxShadow='inset 0 1px var(--accent),inset 0 -1px var(--accent)';const lines=getComputedStyle(probe).boxShadow;probe.remove();return {background:getComputedStyle(row).backgroundColor,fill,page:background,shadow:getComputedStyle(row).boxShadow,lines,height:row.getBoundingClientRect().height}})()`);
    await until(page, `!!window.kodiff.tree.getFileTreeContainer().shadowRoot.querySelector('[data-item-path="${path}"]')`, `window.kodiff.tree.scrollToPath('${path}',{focus:false})`);
    await js(page, `window.kodiff.tree.getItem('${path}').deselect()`);
    const plain = await read();
    await js(page, `window.kodiff.tree.getItem('${path}').select()`);
    const selected = await read();
    assert.equal(selected.background, selected.fill, 'current file has the 12% accent fill');
    await page.locator('#diff').focus();
    await page.keyboard.press('t');
    await js(page, `window.kodiff.tree.focusPath('${path}')`);
    const both = await read();
    assert.equal(both.background, both.fill, 'focus keeps the current fill');
    assert.equal(both.shadow, both.lines, 'focus keeps both accent lines');
    await js(page, `window.kodiff.tree.getItem('${path}').deselect()`);
    const focused = await read();
    assert.equal(focused.background, focused.page, 'focus without selection has the page colour');
    assert.equal(focused.shadow, focused.lines);
    assert.deepEqual([selected.height, both.height, focused.height], [plain.height, plain.height, plain.height], 'selection and focus do not change row height');
    return { plain, selected, both, focused };
  });
  await pin("fixed head and scroll shadow", "production", async page => {
    const head = page.locator('#diff-head .fh');
    const scroll = async (top: number) => {
      await js(page, `(()=>{const view=window.kodiff.view;view.scrollTo({type:'position',position:${top}});view.render(true)})()`);
      await page.waitForFunction(`window.kodiff.view.getScrollTop()===${top}`);
      await js(page, 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    };
    await scroll(0);
    assert.equal(await head.count(), 1, 'the diff has one fixed file head');
    assert.equal(await head.getAttribute('data-file'), '0');
    assert.equal(await page.locator('#diff .fh[data-file="0"]').count(), 0);
    assert.equal(await page.locator('#diff-head').getAttribute('data-scrolled'), null);
    const edge = await js<number>(page, 'window.kodiff.view.getScrollTargetRect({type:"item",id:"1"}).top');
    await scroll(edge - 1);
    assert.equal(await head.getAttribute('data-file'), '0', 'the old title stays until the next row passes');
    const remaining = await js<number>(page, "document.querySelector('#diff .fh[data-file=\"1\"]').getBoundingClientRect().bottom-document.querySelector('#diff-head').getBoundingClientRect().bottom");
    assert.equal(remaining, 1, 'one pixel of the next row remains below the head');
    assert.equal(await page.locator('#diff-head').getAttribute('data-scrolled'), '');
    assert.match(await js<string>(page, "getComputedStyle(document.querySelector('#diff-head'),'::after').backgroundImage"), /^linear-gradient/);
    await scroll(edge);
    assert.equal(await head.getAttribute('data-file'), '1', 'the new title takes over at the boundary');
    assert.equal(await page.locator('#diff .fh[data-file="1"]').count(), 0, 'the current header appears only in the head');
    await scroll(0);
    assert.equal(await page.locator('#diff-head').getAttribute('data-scrolled'), null);
    const scroller = page.locator('[data-file-tree-virtualized-scroll]');
    await scroller.evaluate(node => { node.scrollTop = 0; });
    await until(page, "!document.querySelector('#tree').hasAttribute('data-scrolled')");
    await scroller.evaluate(node => { node.scrollTop = 24; });
    await until(page, "document.querySelector('#tree').hasAttribute('data-scrolled')");
    await scroller.evaluate(node => { node.scrollTop = 0; });
    await until(page, "!document.querySelector('#tree').hasAttribute('data-scrolled')");
    return { edge };
  });
  await pin("one chevron glyph", "production", async page => {
    const glyphs = await js<string[]>(page, `(()=>[...document.querySelectorAll('.fh .fold,.ko-filled-arrow,#column-toggle button'),document.querySelector('file-tree-container').shadowRoot.querySelector('[data-item-type="folder"] [data-item-section="icon"]')].map(node=>getComputedStyle(node,node.matches('.ko-filled-arrow')?'::after':'::before').content))()`);
    assert.ok(glyphs.length >= 4 && glyphs.every(glyph => glyph === '"‹"'), 'all arrows use the ‹ glyph');
    return glyphs;
  });
  for (const size of [11, 13, 19.5]) await pin(`scaled layout stability ${size}`, "production", async page => {
    if (size === 19.5) await page.setViewportSize({ width: 1600, height: 800 });
    await js(page, `(()=>{document.documentElement.style.setProperty('--ko-font-size','${size}px');window.dispatchEvent(new Event('ko-theme'))})()`);
    await js(page, "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
    const measure = () => js<{gutters:{side:string;width:number}[];rows:{y:number;height:number;font:number;line:number}[]}>(page, `(()=>{const root=${root};return {gutters:[...root.querySelectorAll('[data-column-number],[data-gutter-buffer]')].map(n=>({side:n.closest('[data-code]')?.getAttribute('data-code'),width:n.getBoundingClientRect().width})),rows:[...root.querySelectorAll('[data-line]')].map(n=>({y:n.getBoundingClientRect().y,height:n.getBoundingClientRect().height,font:parseFloat(getComputedStyle(n).fontSize),line:parseFloat(getComputedStyle(n).lineHeight)}))}})()`);
    const heads = await js<number[]>(page, `(()=>{const probe=document.createElement('div');probe.style.height='var(--ko-header-height)';document.body.append(probe);const height=probe.getBoundingClientRect().height;probe.remove();return [height,...['#diff-head','.source-line'].map(selector=>document.querySelector(selector)?.getBoundingClientRect().height ?? 0)]})()`);
    assert.deepEqual(heads, [40, 40, 40], 'both heads use the 40 px header token');
    const controlHeights = await js<number[]>(page, `(()=>{const probe=document.createElement('div');probe.style.width='var(--h-control)';document.body.append(probe);const height=probe.getBoundingClientRect().width;probe.remove();return [height,...[...document.querySelectorAll('#review-controls .ko-toggle-word,#send-button button')].map(n=>n.getBoundingClientRect().height)]})()`);
    assert.ok(controlHeights.every(height=>height===controlHeights[0]), 'all controls use the control token');
    await until(page, `!!window.kodiff.tree.getFileTreeContainer().shadowRoot.querySelector('[data-item-path="src/block.ts"]')`, "window.kodiff.tree.getItem('src/block.ts').select();window.kodiff.tree.scrollToPath('src/block.ts',{focus:false})");
    const treeText = () => js<number[]>(page, `(()=>{const row=window.kodiff.tree.getFileTreeContainer().shadowRoot.querySelector('[data-item-path="src/block.ts"]'),name=row.querySelector('[data-item-section="content"] > :first-child'),r=name.getBoundingClientRect(),p=row.getBoundingClientRect();return [r.x-p.x,r.y-p.y,r.width,r.height]})()`);
    const currentText = await treeText();
    await js(page, "window.kodiff.tree.getItem('src/block.ts').deselect()");
    assert.deepEqual(await treeText(), currentText, 'current and non-current file names have the same text box');
    await js(page, "window.kodiff.tree.getItem('src/block.ts').select()");
    const before = await measure();
    for (const row of before.rows) {
      assert.equal(row.height % 1, 0, 'whole-pixel code row height');
      assert.equal(row.y % 1, 0, 'whole-pixel code row position');
      assert.ok(row.line >= row.font, 'line height covers the font');
    }
    await page.locator('.fh').filter({ hasText: 'src/block.ts' }).getByRole('button', { name: 'Comment on file' }).click();
    await page.getByRole('textbox', { name: 'Comment for the agent' }).waitFor();
    const during = await measure();
    const widths = (value: typeof before) => [...new Set(value.gutters.map((g: {width:number})=>g.width))].sort();
    assert.deepEqual(widths(during), widths(before), 'composer does not change gutter widths');
    const composer = page.locator('.composer');
    assert.equal(await js(page, "getComputedStyle(document.querySelector('.composer .primary')).fontWeight"), '600');
    const initial = await composer.boundingBox();
    await page.getByRole('textbox', { name: 'Comment for the agent' }).fill('Keep this row stable');
    await page.keyboard.press('Escape');
    assert.equal((await composer.boundingBox())?.height, initial?.height, 'discard question does not change composer height');
    await page.keyboard.press('Meta+Enter');
    await page.getByRole('textbox', { name: 'Comment for the agent' }).waitFor({ state: 'hidden' });
    await page.locator('.comment-band').filter({ hasText: 'Keep this row stable' }).first().waitFor();
    assert.deepEqual(widths(await measure()), widths(before), 'band does not change gutter widths');
    return {size, widths:widths(during)};
  });
  await pin("header paths retain filenames and narrow toolbar room", "production", async page => {
    for (const width of [760,440]) {
      await page.setViewportSize({width,height:800});
      await until(page, `document.body.classList.contains('compact')===${width===440}`);
      const geometry=await js<{path:number[];name:number[];reserve:number}>(page,"(()=>{const header=document.querySelector('.fh'),path=header.querySelector('.path'),name=path.querySelector('b'),p=path.getBoundingClientRect(),n=name.getBoundingClientRect();return {path:[p.left,p.right],name:[n.left,n.right],reserve:parseFloat(getComputedStyle(header).paddingRight)}})()");
      assert.ok(geometry.name[0]>=geometry.path[0]&&geometry.name[1]<=geometry.path[1],`filename remains inside the path at ${width}`);
      assert.equal(geometry.reserve,width===440?8:207);
    }
    return {widths:[760,440]};
  });
  await pin("gap text starts at the code column in the faint tone", "production", async page => {
    const geometry = await js<{ gap: number; code: number; padding: number; color: string; faint: string }>(page, `(()=>{const root=${root},gap=root.querySelector('[data-deletions] [data-separator="line-info"] [data-separator-content]'),line=root.querySelector('[data-deletions] [data-line]'),probe=document.createElement('span');probe.style.color='var(--faint-text)';document.body.append(probe);const value={gap:gap.getBoundingClientRect().left,code:line.getBoundingClientRect().left+parseFloat(getComputedStyle(line).paddingLeft),padding:parseFloat(getComputedStyle(gap).paddingLeft),color:getComputedStyle(gap).color,faint:getComputedStyle(probe).color};probe.remove();return value})()`);
    assert.equal(geometry.padding, 0);
    assert.equal(geometry.gap, geometry.code);
    assert.equal(geometry.color, geometry.faint);
    return geometry;
  });
  await pin("toast keeps its action visible without moving the page", "production", async page => {
    const message = 'Delivery refused: '.repeat(60).trimEnd();
    await routeRpc(page, 'send', route => route.fulfill({ json: { type: 'refused', message } }));
    await page.locator('.fh').filter({ hasText: 'src/block.ts' }).getByRole('button', { name: 'Comment on file' }).click();
    await page.getByRole('textbox', { name: 'Comment for the agent' }).fill('Toast layout');
    await page.keyboard.press('Meta+Enter');
    await page.locator('.comment-band').filter({ hasText: 'Toast layout' }).waitFor();
    const boxes = (selectors: string[]) => js(page, `${JSON.stringify(selectors)}.map(selector=>document.querySelector(selector).getBoundingClientRect().toJSON())`);
    const column = ['#diff', '#tree', 'footer'];
    await page.setViewportSize({ width: 1200, height: 800 });
    await until(page, "!document.body.classList.contains('compact')");
    const wide = await boxes(column);
    await page.setViewportSize({ width: 440, height: 800 });
    await until(page, "document.body.classList.contains('compact')");
    const surface = ['#diff', '#tree-button'];
    const narrow = await boxes(surface);
    await page.getByRole("button", { name: "Open the tree" }).click();
    await page.getByRole('button', { name: 'Send to @kido-main' }).click();
    await page.locator('#toast button').waitFor();
    assert.equal(await page.locator('#toast').getAttribute('title'), message, 'toast title exposes the full text');
    await page.keyboard.press('Escape');
    await page.locator('#tree-surface #toast').waitFor();
    assert.deepEqual(await boxes(surface), narrow, 'toast does not move the tree button or diff');
    for (const width of [440, 1200]) {
      await page.setViewportSize({ width, height: 800 });
      await until(page, `document.body.classList.contains('compact')===${width===440}`);
      assert.equal(await page.locator('#toast>span').isVisible(), true);
      assert.equal(await page.locator('#toast button').isVisible(), true);
      const geometry = await js<{ message: number[]; action: number[]; lineHeight: number }>(page, "(()=>{const m=document.querySelector('#toast>span'),b=document.querySelector('#toast button'),rect=n=>{const r=n.getBoundingClientRect();return [r.left,r.right,r.top,r.bottom]};return {message:rect(m),action:rect(b),lineHeight:parseFloat(getComputedStyle(m).lineHeight)}})()");
      for (const rect of [geometry.message, geometry.action]) {
        assert.ok(rect[0] >= 0 && rect[1] <= width && rect[2] >= 0 && rect[3] <= 800, JSON.stringify(geometry));
      }
      assert.ok(geometry.message[1] <= geometry.action[0], 'only the message is truncated');
      assert.equal(geometry.message[3] - geometry.message[2], 3 * geometry.lineHeight, 'long toast shows three lines');
      assert.ok(Math.abs(geometry.action[2] - geometry.message[2]) < geometry.lineHeight, 'action stays on the first line');
      if (width === 1200) assert.deepEqual(await boxes(column), wide, 'toast does not move the tree, foot or diff');
    }
    return { widths: [440, 1200] };
  });
  await pin("gap hydration keeps the hunk anchor", "production", async page => {
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    let requested = () => {};
    const request = new Promise<void>(resolve => { requested = resolve; });
    await routeRpc(page, 'file', async route => { requested(); await gate; await route.continue(); });
    await js(page, `new Promise((resolve,reject)=>{
      const { view, pool }=window.kodiff;
      const deadline=performance.now()+5000;
      let previous;
      const check=()=>{const stats=pool.getStats(),scroll=view.getScrollTop();
        if(stats.readyWorkers&&!stats.queuedTasks&&!stats.activeTasks&&!stats.busyWorkers&&scroll===previous)resolve(true);
        else if(performance.now()>=deadline)reject(Error('Hunk anchor did not settle'));
        else{previous=scroll;requestAnimationFrame(check);}};
      requestAnimationFrame(check);
    })`);
    const lineNumber = await js<number>(page, `Number(${root}.querySelector('[data-additions] [data-line]')?.dataset.line)`);
    const row = () => js<{y:number}>(page, `(()=>{const root=${root},line=root.querySelector('[data-additions] [data-line="${lineNumber}"]');return {y:line.getBoundingClientRect().y,scroll:window.kodiff.view.getScrollTop(),rows:[...root.querySelectorAll('[data-additions] [data-content] > *')].map(node=>({line:node.dataset.line,separator:node.dataset.separator,y:node.getBoundingClientRect().y,height:node.getBoundingClientRect().height}))}})()`);
    const before = await row();
    assert.ok(before, 'first hunk row is mounted');
    try {
      await js(page, `(()=>{const show=${root}.querySelector('[data-unmodified-lines]');if(!show)throw Error('Show target missing');show.click()})()`);
      await deadline("gap file request", 5, request);
      await js(page, 'new Promise(resolve=>requestAnimationFrame(resolve))');
      const pending = await row();
      assert.equal(pending.y, before.y, `hunk stays anchored before hydration: ${JSON.stringify({ lineNumber, before, pending })}`);
      release();
      await until(page, "window.kodiff.view.getRenderedItems().find(i=>i.item.fileDiff.name==='src/block.ts').instance.getDiffForSearch()?.isPartial === false");
      await js(page, 'new Promise(resolve=>requestAnimationFrame(resolve))');
      const hydrated = await row();
      assert.equal(hydrated.y, before.y, `hunk stays anchored after hydration: ${JSON.stringify({ lineNumber, before, hydrated })}`);
    } finally { release(); await page.unroute(rpcRoute('file')); }
    return {lineNumber, y:before.y};
  });
  await pin("middle gap grows below its anchor", "production", async page => {
    const y = () => js<number>(page, `${root}.querySelector('[data-additions] [data-line="49"]').getBoundingClientRect().y`);
    const before = await y();
    await js(page, `(()=>{const gap=${root}.querySelector('[data-separator][data-expand-index="1"]');if(!gap)throw Error('middle gap missing');gap.click()})()`);
    await until(page, `${root}.querySelector('[data-additions] [data-line="50"]')!==null`);
    await js(page,'new Promise(resolve=>requestAnimationFrame(resolve))');
    assert.equal(await y(),before,'middle gap leaves the row above in place');
    const cursor = await js<{y:number;bottom:number}>(page, `${root}.querySelector('[data-line][data-kodiff-cursor="line"]').getBoundingClientRect().toJSON()`);
    assert.ok(cursor.y>=await js<number>(page, "document.querySelector('.fh').getBoundingClientRect().height") && cursor.bottom<=800,'revealed cursor stays inside the viewport');
    return {before,after:await y(),cursor};
  }, page => routeInput(page, {type:"diff",source:{...source,entries:[{path:"src/block.ts"}]}}, 'diff --git a/src/block.ts b/src/block.ts\n--- a/src/block.ts\n+++ b/src/block.ts\n@@ -47,3 +47,3 @@\n before\n-old\n+new\n after\n@@ -150,3 +150,3 @@\n near\n-old2\n+new2\n tail\n'));
  await pin("interaction layout anchors", "production", async page => {
    await js(page, "window.kodiff.pinStage='fold/unfold'");
    await js(page, `(()=>{const k=window.kodiff;k.frames=[];k.recording=true;k.snapshot=()=>({headers:[...document.querySelectorAll('.fh')].map(n=>({file:n.dataset.file,y:n.getBoundingClientRect().y,controls:[...n.querySelectorAll('.viewed,.comment')].map(c=>c.getBoundingClientRect().x)})),lines:k.view.getRenderedItems().flatMap(i=>[...i.element.shadowRoot.querySelectorAll('[data-line]')].map(n=>({file:i.id,side:n.closest('[data-code]').getAttribute('data-code'),number:n.dataset.line,y:n.getBoundingClientRect().y}))),gutters:k.view.getRenderedItems().flatMap(i=>[...i.element.shadowRoot.querySelectorAll('[data-gutter]')].map(n=>({file:i.id,width:n.getBoundingClientRect().width}))),scroll:k.view.getScrollTop(),cursor:[...document.querySelectorAll('.fh[data-kodiff-cursor]'),...k.view.getRenderedItems().flatMap(i=>[...i.element.shadowRoot.querySelectorAll('[data-kodiff-cursor]')])].map(n=>({y:n.getBoundingClientRect().y,height:n.getBoundingClientRect().height}))});const frame=()=>{if(k.recording){k.frames.push(k.snapshot());requestAnimationFrame(frame)}};requestAnimationFrame(frame)})()`);
    const header = page.locator('.fh').filter({ hasText: 'src/block.ts' });
    const controls = () => js<number[]>(page, `[...document.querySelector('.fh[data-file="'+window.kodiff.items.find(i=>i.fileDiff.name==='src/block.ts').id+'"]').querySelectorAll('.viewed,.comment')].map(n=>n.getBoundingClientRect().x)`);
    const before = await controls();
    await header.getByRole('button', { name: 'Fold file', exact: true }).click();
    await header.getByRole('button', { name: 'Unfold file', exact: true }).waitFor();
    assert.deepEqual(await controls(), before, 'fold leaves header controls in place');
    await header.getByRole('button', { name: 'Unfold file', exact: true }).click();
    assert.deepEqual(await controls(), before, 'unfold leaves header controls in place');
    await js(page, "window.kodiff.pinStage='file composer save'");
    await header.getByRole('button', { name: 'Comment on file' }).click();
    const input = page.getByRole('textbox', { name: 'Comment for the agent' });
    await input.fill('Stable save');
    await js(page, '(()=>{window.kodiff.frames=[]})()');
    await page.keyboard.press('Meta+Enter');
    await page.locator('.comment-band').filter({ hasText: 'Stable save' }).waitFor();
    await js(page, 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    const frames = await js<{headers:{file:string;y:number}[]}[]>(page, 'window.kodiff.frames');
    for (const frame of frames) assert.ok(frame.headers.length, 'headers remain mounted throughout a save');
    const file = await js<string>(page, "window.kodiff.items.find(i=>i.fileDiff.name==='src/block.ts').id");
    assert.ok(frames.length>0,'save records animation-frame evidence');
    const next = frames[0].headers.find(header=>header.file===String(Number(file)+1));
    assert.ok(next,'reference header is mounted before save');
    const final = frames.at(-1)?.headers.find(header=>header.file===next.file);
    assert.ok(final,'reference header remains mounted after save');
    for (const frame of frames) {
      const row = frame.headers.find(header=>header.file===next.file);
      assert.ok(row && row.y >= Math.min(next.y,final.y) && row.y <= Math.max(next.y,final.y),'no frame drops both composer and band');
    }
    await js(page, "window.kodiff.pinStage='line composer open'");
    await header.dispatchEvent('click');
    await page.locator('#diff').focus();
    await page.keyboard.press('n');
    await page.keyboard.press('c');
    await input.waitFor();
    await js(page, "window.kodiff.pinStage='line composer cancel'");
    await page.keyboard.press('Escape');
    await input.waitFor({state:'hidden'});
    await js(page, "window.kodiff.pinStage='line composer save'");
    await page.keyboard.press('c');
    await input.fill('Stable line anchor');
    const height = (await page.locator('.composer').boundingBox())?.height;
    await page.keyboard.press('Escape');
    assert.equal((await page.locator('.composer').boundingBox())?.height,height,'line discard question keeps height');
    await page.keyboard.press('Meta+Enter');
    await input.waitFor({state:'hidden'});
    const band = page.locator('.comment-band').filter({hasText:'Stable line anchor'});
    await band.waitFor();
    const y = (await band.boundingBox())?.y;
    for (const key of ['r','r','s','s']) {
      await js(page, `window.kodiff.pinStage=${JSON.stringify('toggle ')}+${JSON.stringify(key)}`);
      await page.locator('#diff').focus();
      await page.keyboard.press(key);
      await js(page,'new Promise(resolve=>requestAnimationFrame(resolve))');
      await band.waitFor();
      assert.equal((await band.boundingBox())?.y,y,key+' keeps the comment row anchored');
    }
    await page.locator('#diff').focus();
    await js(page, "window.kodiff.pinStage='J then j'");
    await header.dispatchEvent('click');
    await page.keyboard.press('K');
    await page.keyboard.press('J');
    await js(page,'new Promise(resolve=>requestAnimationFrame(resolve))');
    const scroll = await js<number>(page, 'window.kodiff.view.getScrollTop()');
    await page.keyboard.press('j');
    assert.equal(await js(page, 'window.kodiff.view.getScrollTop()'), scroll, 'first row inside the keyboard margin band does not scroll');
    await js(page, '(()=>{window.kodiff.recording=false})()');
    return {frames:frames.length};
  }, async () => {
    const state = await run.state();
    if(state.input.type!=='diff' || state.input.source.type!=='git')throw Error('git fixture required');
    const response = await run.call("review", [state.revision, { ...state.review, comments: [
      ...state.review.comments,
      {id:'anchor-prefix',file:0,place:{type:'file'},text:Array(35).fill('Before the anchor').join('\n')},
      {id:'anchor-suffix',file:state.input.source.entries.length-1,place:{type:'file'},text:Array(50).fill('After the anchor').join('\n')},
    ] }]);
    assert.equal(JSON.parse(await response.text()).type, "saved", "seed a review with scroll range on both sides of the anchor");
  });
  for (const pressed of [false, true]) await pin(`gutter hover survives late worker tokens${pressed ? " during press" : ""}`, "instrumented", async page => {
    await until(page, "window.kodiffWorkerEvidence.pending.length > 0");
    const gutter = page.locator('[data-column-number="50"][data-line-type="change-addition"]');
    await gutter.hover();
    const button = page.locator('[data-additions] [data-utility-button]');
    const [box] = await boxes(page, ['[data-additions] [data-utility-button]'], root);
    assert.ok(box, "gutter utility before tokens");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    if (pressed) await page.mouse.down();
    await js(page, "window.kodiffWorkerEvidence.release()");
    await until(page, "window.kodiff.pool.getStats().activeTasks === 0 && window.kodiff.pool.getStats().queuedTasks === 0");
    assert.equal(await button.count(), 1, "gutter utility survives token replacement without pointer movement");
    if (!pressed) await page.mouse.down();
    await page.mouse.up();
    await page.getByRole('textbox', { name: 'Comment for the agent' }).waitFor();
    return { preserved: true };
  });
  await pin("header comment survives late worker tokens during press", "instrumented", async page => {
    await until(page, "window.kodiffWorkerEvidence.pending.length > 0");
    const button = page.locator('.fh').filter({ hasText: 'src/block.ts' }).getByRole('button', { name: 'Comment on file' });
    await button.hover();
    await page.mouse.down();
    await js(page, "window.kodiffWorkerEvidence.release()");
    await until(page, "window.kodiff.pool.getStats().activeTasks === 0 && window.kodiff.pool.getStats().queuedTasks === 0");
    await page.mouse.up();
    await page.getByRole('textbox', { name: 'Comment for the agent' }).waitFor();
    return { preserved: true };
  });
  await pin("onPostRender after row patches", "instrumented", async page => {
    const before = await js<number>(page, "window.kodiff.renders.length");
    await changed(page, "window.kodiff.view.setOptions({...window.kodiff.options,diffStyle:'unified'});");
    const value = await js<{ count: number; unmarked: number }>(page, `({count:window.kodiff.renders.length,unmarked:[...${root}.querySelectorAll('[data-line]')].filter(row=>!row.hasAttribute('data-kodiff-mark')).length})`);
    assert.ok(value.count > before, `callback count ${value.count} > ${before}`);
    assert.equal(value.unmarked, 0, "all patched rows marked");
    await changed(page, "const item=window.kodiff.items.find(item=>item.fileDiff.name==='src/block.ts'),lines=[...item.fileDiff.additionLines];lines[3]='export const patched = 7;\\n';window.kodiff.view.updateItem({...item,fileDiff:{...item.fileDiff,additionLines:lines},version:2});");
    const patch = await js<{ count: number; unmarked: number; text: string }>(page, `({count:window.kodiff.renders.length,unmarked:[...${root}.querySelectorAll('[data-line]')].filter(row=>!row.hasAttribute('data-kodiff-mark')).length,text:${root}.querySelector('[data-line="50"][data-line-type="change-addition"]').textContent})`);
    assert.ok(patch.count > value.count, `item patch callback count ${patch.count} > ${value.count}`);
    assert.equal(patch.unmarked, 0, "keyed item patch marks every row");
    assert.ok(patch.text.includes("patched"), `patched row text: ${patch.text}`);
    return { layout: value, patch };
  });
  await pin("bars share x and width in split and stacked", "instrumented", async page => {
    const values = [];
    for (const style of ["split", "unified"]) {
      if (style === "unified") await changed(page, "window.kodiff.view.setOptions({...window.kodiff.options,diffStyle:'unified'});");
      const value = await js<{ line: number[]; band: number[] }>(page, `(()=>{const root=${root},line=root.querySelector('[data-column-number="50"][data-line-type="change-addition"]'),band=line?.nextElementSibling;if(!line||!band?.matches('[data-gutter-buffer="annotation"]'))throw Error('missing commented line or its adjacent annotation gutter');return {line:[line.getBoundingClientRect().x,parseFloat(getComputedStyle(line).borderLeftWidth)],band:[band.getBoundingClientRect().x,parseFloat(getComputedStyle(band).borderLeftWidth)]}})()`);
      assert.equal(value.line[0], value.band[0], `${style}: gutter x`);
      assert.equal(value.line[1], 2, `${style}: line bar width`);
      assert.equal(value.band[1], 2, `${style}: band bar width`);
      values.push({ style, ...value });
    }
    return values;
  });
  await pin("3 deletions and 5 additions pair into 5 rows", "instrumented", async page => {
    const value = await js<{ old: number[]; next: number[] }>(page, `(()=>{const root=${root};return {old:[...root.querySelectorAll('[data-line-type="change-deletion"][data-line]')].map(n=>n.getBoundingClientRect().y),next:[...root.querySelectorAll('[data-line-type="change-addition"][data-line]')].map(n=>n.getBoundingClientRect().y)}})()`);
    assert.equal(value.old.length, 3, "deleted code rows");
    assert.equal(value.next.length, 5, "added code rows");
    assert.deepEqual(value.old, value.next.slice(0, 3), "first 3 rows paired");
    return value;
  });
  await pin("loadDiffFiles call timing", "instrumented", async page => {
    const mounted = await js<string[]>(page, "window.kodiff.loads.slice()");
    await changed(page, "window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='src/block.ts').instance.expandHunk(0,'up',5);");
    const after = await js<string[]>(page, "window.kodiff.loads.slice()");
    assert.ok(after.includes("src/block.ts"), `loader calls after Show: ${JSON.stringify(after)}`);
    return { mounted, after };
  });
  await pin("expanded context survives unmount", "instrumented", async page => {
    await changed(page, "window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='src/block.ts').instance.expandHunk(0,'up',5);");
    await until(page, `${root}.querySelector('[data-line="1"]') !== null`);
    const before = await js<boolean>(page, "window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='src/block.ts').element.shadowRoot.querySelector('[data-line=\\\"1\\\"]') !== null");
    assert.equal(before, true, "line 1 expanded");
    await changed(page, "window.kodiff.view.scrollTo({type:'item',id:window.kodiff.items.find(item=>item.fileDiff.name==='app/main.swift').id,align:'start'});");
    await until(page, "!window.kodiff.view.getRenderedItems().some(item=>item.item.fileDiff.name==='src/block.ts')");
    await changed(page, "window.kodiff.view.scrollTo({type:'item',id:window.kodiff.items.find(item=>item.fileDiff.name==='src/block.ts').id,align:'start'});");
    const after = await js<boolean>(page, "window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='src/block.ts').element.shadowRoot.querySelector('[data-line=\\\"1\\\"]') !== null");
    assert.equal(after, true, "line 1 retained after remount");
    return { before, after };
  });
  await pin("split file annotation has its column width", "instrumented", async page => {
    const value = await js<{ annotation: number; column: number }>(page, `(()=>{const root=${root},slot=[...root.querySelectorAll('slot')].find(n=>n.assignedElements().some(e=>e.textContent.includes('File notice')));if(!slot)throw Error('file annotation slot missing');return {annotation:slot.closest('[data-line-annotation]').getBoundingClientRect().width,column:slot.closest('[data-content]').getBoundingClientRect().width}})()`);
    assert.ok(Math.abs(value.annotation - value.column) <= 1, `annotation ${value.annotation} equals column ${value.column} ±1 px`);
    return value;
  });
  await pin("file annotations on rename and binary without hunks", "instrumented", async page => {
    const values = [];
    for (const name of ["docs/new.md","image.bin"]) {
      const id = await js<string>(page, `window.kodiff.items.find(item=>item.fileDiff.name===${JSON.stringify(name)}).id`);
      await until(page, `window.kodiff.view.getRenderedItems().some(item=>item.id==='${id}')`, `window.kodiff.view.scrollTo({type:'item',id:'${id}',align:'start'});`);
      const notice = await js<{ text: string; width: number; height: number }>(page, `(()=>{const node=window.kodiff.view.getRenderedItems().find(item=>item.id==='${id}').element.querySelector(".notice");if(!node)throw Error("notice missing");const rect=node.getBoundingClientRect();return {text:node.textContent,width:rect.width,height:rect.height}})()`);
      assert.ok(notice.text.includes("File notice:") && notice.width > 0 && notice.height > 0, `${id}: visible annotation: ${JSON.stringify(notice)}`);
      values.push({ id, ...notice });
    }
    return values;
  });
  await pin("add-only and delete-only have one split column", "instrumented", async page => {
    const values = [];
    for (const name of ["src/add.py","src/delete.rs"]) {
      const id = await js<string>(page, `window.kodiff.items.find(item=>item.fileDiff.name===${JSON.stringify(name)}).id`);
      await until(page, `window.kodiff.view.getRenderedItems().some(item=>item.id==='${id}')`, `window.kodiff.view.scrollTo({type:'item',id:'${id}',align:'start'});`);
      const count = await js<number>(page, `window.kodiff.view.getRenderedItems().find(item=>item.id==='${id}').element.shadowRoot.querySelectorAll('[data-code]:not([data-diffs-scrollbar-measure])').length`);
      assert.equal(count, 1, `${id}: code columns`);
      values.push({ id, count });
    }
    return values;
  });
  await pin("search runs without a panel", "instrumented", async page => {
    await js(page, "(()=>{window.kodiffFindEvents=0;window.addEventListener('kodiff-search',()=>window.kodiffFindEvents++);window.kodiff.openSearch('needle')})()");
    await until(page, "window.kodiff.search.state?.searching === false");
    const initial = await js<{ matches: number; index: number; events: number; focused: boolean }>(page, "({matches:window.kodiff.search.state.matchCount,index:window.kodiff.search.state.currentMatchIndex,events:window.kodiffFindEvents,focused:document.activeElement===document.getElementById('diff')})");
    assert.equal(initial.matches, 5, "search matches");
    assert.equal(initial.index, 0, "initial match index");
    assert.ok(initial.events > 0, "onSearchStateChange fires");
    assert.equal(initial.focused, true, "openSearch restores focus to diff root");
    await until(page, "window.kodiff.search.state.currentMatchIndex === 1", "window.kodiff.view.navigateSearch('next')");
    await until(page, "window.kodiff.search.state.currentMatchIndex === 0", "window.kodiff.view.navigateSearch('previous')");
    const final = await js<{ matches: number; index: number; events: number; panels: { display: string; width: number; height: number }[]; focused: boolean }>(page, "({matches:window.kodiff.search.state.matchCount,index:window.kodiff.search.state.currentMatchIndex,events:window.kodiffFindEvents,panels:[...document.querySelectorAll('[data-search-panel-overlay]')].map(node=>({display:getComputedStyle(node).display,width:node.getBoundingClientRect().width,height:node.getBoundingClientRect().height})),focused:document.activeElement===document.getElementById('diff')})");
    assert.equal(final.matches, 5, "navigation keeps matches");
    assert.equal(final.index, 0, "navigation returns to first match");
    assert.ok(final.events >= initial.events + 2, "navigation emits both search-state changes");
    assert.ok(final.panels.every(panel=>panel.display === "none" && panel.width === 0 && panel.height === 0), `no visible panel: ${JSON.stringify(final.panels)}`);
    assert.equal(final.focused, true, "focus stays on diff root");
    return { initial, final };
  });
  await pin("tree filter without search and synthetic arrow focus", "instrumented", async page => {
    await js(page, "window.kodiff.tree.setSearch('block')");
    await until(page, "document.querySelector('file-tree-container').shadowRoot.querySelectorAll('[data-item-path]').length === 2");
    const paths = await js<string[]>(page, "[...document.querySelector('file-tree-container').shadowRoot.querySelectorAll('[data-item-path]')].map(n=>n.dataset.itemPath)");
    assert.ok(paths.includes("src/block.ts"), `filtered paths ${paths}`);
    await js(page, "(()=>{window.kodiff.tree.setSearch(null);window.kodiff.tree.focusPath('app/main.swift')})()");
    await until(page, "([...document.querySelector('file-tree-container').shadowRoot.querySelectorAll('[data-item-path]')].find(n=>n.tabIndex===0))?.dataset.itemPath === 'app/main.swift'");
    const before = await js<string>(page, "([...document.querySelector('file-tree-container').shadowRoot.querySelectorAll('[data-item-path]')].find(n=>n.tabIndex===0)).dataset.itemPath");
    await js(page, "([...document.querySelector('file-tree-container').shadowRoot.querySelectorAll('[data-item-path]')].find(n=>n.tabIndex===0)).dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,composed:true}))");
    const after = await js<string>(page, "([...document.querySelector('file-tree-container').shadowRoot.querySelectorAll('[data-item-path]')].find(n=>n.tabIndex===0)).dataset.itemPath");
    assert.notEqual(after, before, `arrow moves focus: ${before} -> ${after}`);
    return { paths, before, after };
  });
  await pin("setComposition re-reads mounted row decorations", "instrumented", async page => {
    await until(page, "[...document.querySelector('file-tree-container').shadowRoot.querySelectorAll('[data-item-section=decoration]')].some(n=>n.textContent.includes('+'))");
    await js(page, "(()=>{for(const file of window.kodiff.files){file.additions=123;file.deletions=456}window.kodiff.tree.setComposition({})})()");
    await until(page, "[...document.querySelector('file-tree-container').shadowRoot.querySelectorAll('[data-item-section=decoration]')].some(n=>n.textContent === '+123 −456')");
    const texts = await js<string[]>(page, "[...document.querySelector('file-tree-container').shadowRoot.querySelectorAll('[data-item-section=decoration]')].map(node=>node.textContent).filter(Boolean)");
    assert.ok(texts.length > 0 && texts.every(text=>text === "+123 −456"), `mounted decorations: ${JSON.stringify(texts)}`);
    return { decoration: "after", mounted: texts.length };
  });
  await pin("React keys island under ko CSP", "production", async page => {
    await page.locator("#diff").focus();
    await page.keyboard.press("?");
    const card = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await card.waitFor();
    assert.equal(await card.locator(".ko-keys-title").textContent(), "Keys✕");
    assert.deepEqual(await card.locator("[data-key-group='In the composer'] kbd").allTextContents(), ["⌘", "Return", "Escape"]);
    await card.getByRole("button", { name: "Close", exact: true }).click();
    assert.equal(await card.isVisible(), false);
    assert.equal(await js(page, "document.activeElement.id"), "diff");
    return { mounted: true, closed: true };
  });
  if (!only.length || only.some(filter => "React failure island under ko CSP".includes(filter))) {
    const page = await launched.newPage();
    page.setDefaultTimeout(5000);
    const violations: string[] = [], errors: string[] = [];
    await page.exposeFunction("cspViolation", (directive: string) => violations.push(directive));
    await page.addInitScript("document.addEventListener('securitypolicyviolation', event => window.cspViolation(event.violatedDirective))");
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.route(url, async route => {
        const response = await route.fetch();
        await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": csp } });
      });
      await routeInput(page, { type: "failed", label: "<range>", failure: { type: "no_repository", directory: "<directory>", message: "<git error>" } });
      await page.goto(url);
      await page.getByRole("heading", { name: "Not a git repository" }).waitFor();
      assert.deepEqual(await page.locator(".full code").allTextContents(), ["<directory>", "git diff | kodiff"]);
      assert.equal(await page.locator(".full pre").textContent(), "<git error>");
      let quits = 0;
      await routeRpc(page, "quit", route => { quits++; return route.fulfill({ status: 204 }); });
      const request = page.waitForRequest(rpcRoute("quit"));
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await request;
      assert.equal(quits, 1);
      assert.deepEqual(violations, []);
      assert.deepEqual(errors, []);
      results.push({ name: "React failure island under ko CSP", result: "PASS", evidence: { quits, violations, errors } });
      process.stdout.write(`${JSON.stringify(results.at(-1))}\n`);
    } finally { await page.close(); }
  }
  await pin("Shiki JS tokens under ko CSP without eval", "instrumented", async page => {
    assert.ok(await js<boolean>(page, `window.kodiffWorkerEvidence.urls.some(url=>new URL(url,location.href).pathname===${JSON.stringify(rpcPath("worker"))})`), "same-origin highlighting worker starts");
    await until(page, "window.kodiffWorkerEvidence.replies.some(reply=>reply.type==='success'&&reply.requestType==='diff'&&reply.result.code)");
    const values = [];
    for (const appearance of ["light", "dark"]) {
      if (appearance === "dark") await changed(page, "document.documentElement.setAttribute('data-browser-dark','');window.kodiff.view.setOptions({...window.kodiff.options,themeType:'dark'});");
      const colour = appearance === "light" ? "rgb(0, 133, 80)" : "rgb(5, 171, 105)";
      await until(page, `Array.from(${root}.querySelectorAll('[data-line] span')).some(node=>getComputedStyle(node).color===${JSON.stringify(colour)})`);
      const value = await js<{ colours: string[]; violations: string[]; styles: string[] }>(page, `({colours:[...new Set([...${root}.querySelectorAll('[data-line] span')].map(node=>getComputedStyle(node).color))],styles:[...${root}.querySelectorAll('[data-line] span')].map(node=>node.getAttribute('style')),violations:window.kodiffWorkerEvidence.violations})`);
      assert.ok(value.styles.some(style => style?.includes("--diffs-token-")), `CSS variable prefix: ${JSON.stringify(value.styles)}`);
      for (const name of ["src/source.ex","docs/new.md","image.bin"]) {
      const id = await js<string>(page, `window.kodiff.items.find(item=>item.fileDiff.name===${JSON.stringify(name)}).id`);
        await until(page, `window.kodiff.view.getRenderedItems().some(item=>item.id==='${id}')`, `window.kodiff.view.scrollTo({type:'item',id:'${id}',align:'start'});`);
        const rendered = await js<{ text: string; language?: string; noticeHeight: number }>(page, `(()=>{const item=window.kodiff.view.getRenderedItems().find(item=>item.id==='${id}');return {text:item.element.shadowRoot.textContent,language:item.item.fileDiff.lang,noticeHeight:item.element.querySelector('.notice')?.getBoundingClientRect().height??0}})()`);
        if (name === "src/source.ex") { assert.equal(rendered.language, "text", "unlisted Elixir renders as text"); assert.ok(rendered.text.includes("def next"), "unlisted source rendered"); }
        else assert.ok(rendered.noticeHeight > 0, `${id}: visible no-hunk notice`);
      }
      await until(page, "window.kodiff.view.getRenderedItems().some(item=>item.item.fileDiff.name==='src/block.ts')", "window.kodiff.view.scrollTo({type:'item',id:window.kodiff.items.find(item=>item.fileDiff.name==='src/block.ts').id,align:'start'});");
      values.push({ appearance, colours: value.colours, prefix: "--diffs-token-", violations: value.violations });
    }
    return values;
  });
if (!only.length) await import("./layout.ts");
await writeFile("../build/kodiff/pins.json", JSON.stringify(results, null, 2) + "\n");
if (results.some(result => result.result === "FAIL")) process.exitCode = 1;
} finally {
  await run.close();
}
