import { writeFile, readFile } from "node:fs/promises";
import type { Page } from "playwright";
import { harness } from "./harness.ts";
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
async function pin(name: string, task: (page: Page) => Promise<unknown>): Promise<void> {
  if (only.length && !only.some(filter => name.includes(filter))) return;
  const page = await launched.newPage({ viewport: { width: 1200, height: 800 }, colorScheme: "light" });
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
    await page.route("**/*", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), ...(["/", "/worker.js"].includes(new URL(route.request().url()).pathname) ? { "content-security-policy": csp } : {}) } });
    });
    await page.goto(url);
    await until(page, "document.documentElement.dataset.ready === 'true'");
    await until(page, "window.kodiff.view.getRenderedItems().some(item=>item.item.fileDiff.name==='src/block.ts')", "window.kodiff.view.scrollTo({type:'item',id:window.kodiff.items.find(item=>item.fileDiff.name==='src/block.ts').id,align:'start'})");
    await until(page, "window.kodiff.view.getRenderedItems().some(item=>item.element.shadowRoot?.querySelector('[data-line]'))");
    await changed(page, `const k=window.kodiff;k.renders=[];k.loads=[];k.search={};const loader=k.options.loadDiffFiles,post=k.options.onPostRender;k.options={...k.options,unsafeCSS:k.options.unsafeCSS+' [data-column-number="50"], [data-gutter-buffer="annotation"]{border-left:2px solid var(--ko-color-4)}',onPostRender(node,instance,phase,context){post?.(node,instance,phase,context);for(const row of node.shadowRoot?.querySelectorAll('[data-line]')??[])row.setAttribute('data-kodiff-mark','');k.renders.push({id:context.item.id,phase});window.dispatchEvent(new Event('kodiff-render'))},onSearchStateChange(state){k.search.state=state;window.dispatchEvent(new Event('kodiff-search'))},async loadDiffFiles(diff){k.loads.push(diff.name);return loader(diff)}};k.openSearch=query=>{k.view.openSearch({query,scope:'all'});document.getElementById('diff').focus()};k.view.setOptions(k.options);for(const item of k.items){item.collapsed=false;item.annotations=[{side:item.fileDiff.type==='deleted'?'deletions':'additions',lineNumber:0,metadata:{content:{type:'notice',text:'File notice: '+item.fileDiff.name}}},...(item.fileDiff.name==='src/block.ts'?[{side:'additions',lineNumber:50,metadata:{content:{type:'notice',text:'Line notice'}}}]:[])];item.version++;k.view.updateItem(item)}`);
    await until(page, "window.kodiff.view.getRenderedItems().some(item=>item.item.fileDiff.name==='src/block.ts')", "window.kodiff.view.scrollTo({type:'item',id:window.kodiff.items.find(item=>item.fileDiff.name==='src/block.ts').id,align:'start'})");
    const evidence = await deadline(name, 20, task(page));
    assert.deepEqual(await js(page, "window.kodiffWorkerEvidence.violations"), [], "no CSP violations during the whole run");
    assert.deepEqual(consoleErrors, [], "no console errors or stub failures");
    assert.deepEqual(pageErrors, [], "no page errors");
    results.push({ name, result: "PASS", evidence: { value: evidence, consoleErrors } });
  } catch (error) {
    await writeFile(`../build/kodiff/failure-${name.replaceAll(/[^a-z0-9]+/g, "-")}.json`, JSON.stringify(await js(page, `({tree:[...document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[data-item-path]")??[]].map(n=>({path:n.dataset.itemPath,tabindex:n.getAttribute("tabindex"),focused:n.hasAttribute("data-item-focused")})),lines:window.kodiff.view.getRenderedItems().slice(0,1).map(item=>[...item.element.shadowRoot.querySelectorAll("[data-line]")].map(n=>n.dataset.line))})`), null, 2));
    results.push({ name, result: "FAIL", evidence: `${error instanceof Error ? error.message : String(error)}; page errors: ${pageErrors.join('; ')}` });
  } finally { await page.unrouteAll({ behavior: "ignoreErrors" }); await page.close(); }
  process.stdout.write(`${JSON.stringify(results.at(-1))}\n`);
}
const root = "window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='src/block.ts').element.shadowRoot";
  for (const pressed of [false, true]) await pin(`gutter hover survives late worker tokens${pressed ? " during press" : ""}`, async page => {
    await until(page, "window.kodiffWorkerEvidence.pending.length > 0");
    const gutter = page.locator('[data-column-number="50"][data-line-type="change-addition"]');
    await gutter.hover();
    const button = page.locator('[data-additions] [data-utility-button]');
    const box = await button.boundingBox();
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
  await pin("header comment survives late worker tokens during press", async page => {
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
  await pin("onPostRender after row patches", async page => {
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
  await pin("bars share x and width in split and stacked", async page => {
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
  await pin("3 deletions and 5 additions pair into 5 rows", async page => {
    const value = await js<{ old: number[]; next: number[] }>(page, `(()=>{const root=${root};return {old:[...root.querySelectorAll('[data-line-type="change-deletion"][data-line]')].map(n=>n.getBoundingClientRect().y),next:[...root.querySelectorAll('[data-line-type="change-addition"][data-line]')].map(n=>n.getBoundingClientRect().y)}})()`);
    assert.equal(value.old.length, 3, "deleted code rows");
    assert.equal(value.next.length, 5, "added code rows");
    assert.deepEqual(value.old, value.next.slice(0, 3), "first 3 rows paired");
    return value;
  });
  await pin("loadDiffFiles call timing", async page => {
    const mounted = await js<string[]>(page, "window.kodiff.loads.slice()");
    await changed(page, "window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='src/block.ts').instance.expandHunk(0,'up',5);");
    const after = await js<string[]>(page, "window.kodiff.loads.slice()");
    assert.ok(after.includes("src/block.ts"), `loader calls after Show: ${JSON.stringify(after)}`);
    return { mounted, after };
  });
  await pin("expanded context survives unmount", async page => {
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
  await pin("split file annotation has its column width", async page => {
    const value = await js<{ annotation: number; column: number }>(page, `(()=>{const root=${root},slot=[...root.querySelectorAll('slot')].find(n=>n.assignedElements().some(e=>e.textContent.includes('File notice')));if(!slot)throw Error('file annotation slot missing');return {annotation:slot.closest('[data-line-annotation]').getBoundingClientRect().width,column:slot.closest('[data-content]').getBoundingClientRect().width}})()`);
    assert.ok(Math.abs(value.annotation - value.column) <= 1, `annotation ${value.annotation} equals column ${value.column} ±1 px`);
    return value;
  });
  await pin("file annotations on rename and binary without hunks", async page => {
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
  await pin("add-only and delete-only have one split column", async page => {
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
  await pin("search runs without a panel", async page => {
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
  await pin("tree filter without search and synthetic arrow focus", async page => {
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
  await pin("setComposition re-reads mounted row decorations", async page => {
    await until(page, "[...document.querySelector('file-tree-container').shadowRoot.querySelectorAll('[data-item-section=decoration]')].some(n=>n.textContent.includes('+'))");
    await js(page, "(()=>{for(const file of window.kodiff.files){file.additions=123;file.deletions=456}window.kodiff.tree.setComposition({})})()");
    await until(page, "[...document.querySelector('file-tree-container').shadowRoot.querySelectorAll('[data-item-section=decoration]')].some(n=>n.textContent === '+123 −456')");
    const texts = await js<string[]>(page, "[...document.querySelector('file-tree-container').shadowRoot.querySelectorAll('[data-item-section=decoration]')].map(node=>node.textContent).filter(Boolean)");
    assert.ok(texts.length > 0 && texts.every(text=>text === "+123 −456"), `mounted decorations: ${JSON.stringify(texts)}`);
    return { decoration: "after", mounted: texts.length };
  });
  await pin("Shiki JS tokens under ko CSP without eval", async page => {
    assert.ok(await js<boolean>(page, "window.kodiffWorkerEvidence.urls.some(url=>new URL(url,location.href).pathname==='/worker.js')"), "same-origin highlighting worker starts");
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
