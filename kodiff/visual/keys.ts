import assert from "node:assert/strict";
import { readKoCalls } from "../testdata/ko.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { routeRpc, boxes, harness, ready, routeInput, source } from "./harness.ts";
import { rpcRoute, rpcPath } from "../testdata/rpc.ts";
import { js } from "../../koa/visual/capture.ts";
import type { Page } from "playwright";
import { initial, type Review } from "../review.ts";

async function find(page: Page, query: string, backwards = false) {
  return js<{ index: number; count: number; loading: boolean }>(page, `(async()=>{const deadline=performance.now()+1500;do {
    const answer=await window.__koFind(${JSON.stringify(query)},${backwards});
    if(!answer.loading)return answer;
    await new Promise(requestAnimationFrame);
  }while(performance.now()<deadline);throw Error('Find did not finish')})()`);
}

async function routerLine(page: Page) {
  await page.locator('file-tree-container').locator('[data-item-path="ko_server/src/router.rs"]').click();
  await page.locator('#diff').focus();
  await page.keyboard.press('n');
  await page.keyboard.press('j');
  await page.keyboard.press('j');
}

async function selection(page: Page) {
  return js<{ line: number; type: string; text: string; offset: number } | null>(page, `(()=>{
    const roots=window.kodiff.view.getRenderedItems().map(item=>item.element.shadowRoot);
    const range=document.getSelection().getComposedRanges({shadowRoots:roots})[0];
    const line=range?.startContainer.parentElement?.closest('[data-line]');
    if(!line)return null;
    const prefix=document.createRange();prefix.selectNodeContents(line);prefix.setEnd(range.startContainer,range.startOffset);
    return {line:Number(line.dataset.line),type:line.dataset.lineType,text:line.textContent,offset:prefix.toString().length};
  })()`);
}
async function controlC(page: Page, mode: string, extra = {}) {
  assert.equal(await js(page, `(()=>{
    const event=new KeyboardEvent('keydown',{key:'c',code:'KeyC',ctrlKey:true,bubbles:true,composed:true,cancelable:true,...${JSON.stringify(extra)}});
    document.activeElement.dispatchEvent(event);return event.defaultPrevented;
  })()`), true, `${mode}: Control-C keydown is prevented`);
}
const distantDraftPatch = 'diff --git a/distant.ts b/distant.ts\nnew file mode 100644\n--- /dev/null\n+++ b/distant.ts\n@@ -0,0 +1,300 @@\n'+Array.from({length:300},(_,i)=>'+line '+(i+1)+'\n').join('');
const run = await harness();
const errors: string[] = [];
try {
  await mkdir("/tmp/kodiff-keys", { recursive: true });
  const regressions: { name: string; review?: Review; patch?: string; bridge?: string; run(page: Page): Promise<void> }[] = [
    { name: "file paths open the native editor and preview", bridge: "window.ko={focus:pane=>window.openedPane=pane,preview:(url,rect)=>window.openedPreview={url,width:rect.width}}", async run(page) {
      const requests: { entry: number; line?: number }[] = [];
      const binary = source.entries.findIndex((entry: { binary?: unknown }) => entry.binary);
      await routeRpc(page, 'fileOpen', (route, [entry, line]) => {
        requests.push({ entry: Number(entry), ...(line === undefined ? {} : { line: Number(line) }) });
        return route.fulfill({ json: entry === binary ? { type: 'preview', token: 'test' } : { type: 'opened', pane: 'pane_12' } });
      });
      await routerLine(page);
      const current = page.locator('.fh[data-file="4"] .path');
      assert.match(await current.textContent() ?? '', /router\.rs/);
      const style = () => js<string[]>(page, `(()=>{const style=getComputedStyle(document.querySelector('.fh[data-file="4"] .path'));return [style.cursor,style.textDecorationLine]})()`);
      assert.equal((await style())[1], 'none');
      await current.hover();
      assert.deepEqual(await style(), ['pointer', 'underline']);
      const description = await page.locator('#cursor-description').textContent() ?? '';
      const line = Number(description.match(/^(?:new|old), (\d+)/)?.[1]);
      assert.ok(line > 0);
      await current.click();
      await page.waitForFunction("window.openedPane==='pane_12'");
      assert.deepEqual(requests[0], { entry: source.entries.findIndex((entry: { path: string }) => entry.path === 'ko_server/src/router.rs'), line });
      await page.locator('file-tree-container').locator('[data-item-path="app/design/kodiff/main.png"]').click();
      await page.locator('.fh .path').filter({ hasText: 'main.png' }).click();
      await page.waitForFunction(`window.openedPreview?.width>0 && (()=>{const url=new URL(window.openedPreview.url);return url.pathname===${JSON.stringify(rpcPath('filePreview'))}&&url.searchParams.get('a')==='[\"test\"]'})()`);
      assert.deepEqual(requests[1], { entry: binary });
    } },
    { name: "marks follow diff and composer key ownership", async run(page) {
      await page.locator('#diff').focus();
      const colors = await js<{ accent: string; secondary: string }>(page, `(()=>{const probe=document.createElement('span');document.body.append(probe);const color=name=>{probe.style.color='var(--'+name+')';return getComputedStyle(probe).color};const result={accent:color('accent'),secondary:color('secondary')};probe.remove();return result})()`);
      const mark = () => js<string>(page, `(()=>{const row=window.kodiff.view.getRenderedItems().flatMap(item=>[...item.element.shadowRoot.querySelectorAll('[data-line][data-kodiff-cursor]')])[0];return getComputedStyle(row).backgroundImage})()`);
      assert.ok((await mark()).includes(colors.accent), 'focused diff uses the accent');
      await js(page, "(document.hasFocus=()=>false,window.dispatchEvent(new Event('blur')))");
      assert.ok((await mark()).includes(colors.secondary), 'blurred window dims the diff cursor');
      await js(page, "(delete document.hasFocus,window.dispatchEvent(new Event('focus')))");
      assert.ok((await mark()).includes(colors.accent), 'window focus restores the accent');
      await page.keyboard.press('t');
      assert.ok((await mark()).includes(colors.secondary), 'tree keys dim the diff cursor');
      await page.keyboard.press('/');
      assert.ok((await mark()).includes(colors.secondary), 'filter keys dim the diff cursor');
      await page.keyboard.press('Escape');
      assert.ok((await mark()).includes(colors.accent), 'returning to the diff restores the accent');
      await page.keyboard.press('c');
      await page.getByRole('textbox', { name: 'Comment for the agent' }).waitFor();
      assert.ok((await mark()).includes(colors.accent), 'the active composer keeps its line cursor accented');
      await page.getByRole('textbox', { name: 'Filter files' }).focus();
      assert.ok((await mark()).includes(colors.secondary), 'focus outside the composer dims its line cursor');
    } },
    { name: "native Cmd-O opens a draft and appends the diff selection", async run(page) {
      assert.equal(await js(page, 'typeof window.__koQuoteSelection'), 'function', 'the native composer hook is available');
      await js(page, "(window.__koComposer=state=>window.composerState=state.type,window.__koQuoteSelection())");
      const editor = page.getByRole('textbox', { name: 'Comment for the agent' });
      await editor.waitFor();
      await editor.fill('Please check');
      await page.locator('#diff').focus();
      await page.waitForFunction("(()=>{const stats=window.kodiff.pool.getStats();return stats.readyWorkers>0&&stats.queuedTasks===0&&stats.activeTasks===0&&stats.busyWorkers===0})()");
      const quote = await js<string>(page, `new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('No quote selection reported')),5000);
        const row=window.kodiff.view.getRenderedItems().flatMap(item=>[...item.element.shadowRoot.querySelectorAll('[data-additions] [data-line]')])[0];
        const walker=document.createTreeWalker(row,NodeFilter.SHOW_TEXT),first=walker.nextNode();let last=first;
        for(let next=walker.nextNode();next;next=walker.nextNode())last=next;
        window.__koComposer=state=>{window.composerState=state.type;if(state.type==='quote'){clearTimeout(timer);const text=row.textContent;window.__koQuoteSelection();resolve(text)}};
        getSelection().setBaseAndExtent(first,0,last,last.length);
      })`);
      assert.ok(quote.length > 0);
      assert.equal(await editor.inputValue(), `Please check\n\n> ${quote}\n\n`);
      assert.equal(await js(page, "document.activeElement===document.querySelector('.composer textarea')"), true);
      await page.waitForFunction("window.composerState==='focus'");
    } },
    { name: "Control-G restores a finished distant draft in a new web view", patch: distantDraftPatch, bridge: "window.ko={focus:pane=>(window.editorFocus??=[]).push(pane)}", async run(page) {
      await page.locator('#diff').focus();
      await page.keyboard.press('G');
      await page.keyboard.press('c');
      const draft = page.getByRole('textbox', { name: 'Comment for the agent' });
      await draft.fill('Draft before');
      let sends = 0;
      page.on('request', request => { if (new URL(request.url()).pathname === rpcPath('send')) sends++; });
      await draft.press('Control+g');
      await page.waitForFunction("window.editorFocus?.length===1 && document.querySelector('.composer textarea').readOnly");
      await draft.press('Control+g');
      assert.deepEqual(await js(page, 'window.editorFocus'), ['pane_12', 'pane_12']);
      await draft.press('Meta+Enter');
      await draft.press('Escape');
      assert.equal(await draft.inputValue(), 'Draft before');
      const calls = (await readKoCalls(run.scratch));
      const layout = calls.find(call => call.args.at(-1) === '/layout' && call.args.includes('PUT'));
      assert.ok(layout);
      const command = JSON.parse(layout.input).layout.sessions[0].floats.at(-1).pane.new.command;
      const opener = await js<string>(page, "JSON.parse(localStorage.getItem('kodiff-editor:pane_9')).draft.editor.opener");
      const restored = await page.context().newPage();
      await page.close();
      try {
        await writeFile(command.argv.at(-1), 'Draft after\n');
        await writeFile(join(run.scratch, 'editor-exit'), '0');
        const deadline = Date.now() + 3000;
        for (;;) {
          const result = await run.call("editorStatus", [opener]).then(async response => JSON.parse(await response.text()));
          if (result.type === 'finished') break;
          if (Date.now() >= deadline) assert.fail(JSON.stringify(result));
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        await restored.addInitScript("window.ko={focus(){}}");
        await routeInput(restored, { type: 'diff', source }, distantDraftPatch);
        await restored.goto(run.url); await ready(restored);
        await restored.waitForFunction("document.querySelector('.composer textarea')?.value==='Draft after'&&!document.querySelector('.composer textarea').readOnly");
        assert.ok(await js<number>(restored, "document.querySelector('#diff').scrollTop") > 3000);
        assert.equal(await js(restored, "document.activeElement===document.querySelector('.composer textarea')"), true);
        assert.equal(await restored.locator('.comment-band').count(), 0);
        assert.equal(await js(restored, "localStorage.getItem('kodiff-editor:pane_9')"), null);
      } finally { await restored.close(); }
      assert.equal(await sends, 0);
    } },
    { name: "unit 1 Control-C stays on the page in every mode", review: { ...initial, comments: [
      { id: 'note', file: 0, place: { type: 'file' }, text: 'Unsent comment' },
    ] }, async run(page) {
      let quits = 0;
      await routeRpc(page, 'quit', route => { quits++; return route.fulfill({ status: 204 }); });
      const diff = page.locator('#diff');
      const editor = page.getByRole('textbox', { name: 'Comment for the agent' });
      const keys = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
      const menu = page.getByRole('menu');
      const filter = page.getByRole('textbox', { name: 'Filter files' });
      await diff.focus();
      await controlC(page, 'diff');
      await controlC(page, 'diff again with an unsent comment');
      await page.keyboard.press('c');
      await editor.fill('Keep until discard is confirmed');
      const warning = page.locator('.discard-warning');
      await controlC(page, 'composer, no IME action', { isComposing: true });
      assert.equal(await editor.inputValue(), 'Keep until discard is confirmed');
      assert.equal(await warning.textContent(), '');
      await page.keyboard.press('Control+c');
      assert.equal(await warning.textContent(), 'Escape again discards');
      await controlC(page, 'composer repeat', { repeat: true });
      assert.equal(await editor.inputValue(), 'Keep until discard is confirmed');
      await page.keyboard.press('Control+c');
      await editor.waitFor({ state: 'detached' });
      await page.keyboard.press('/');
      await filter.fill('router.rs');
      await controlC(page, 'filter');
      await page.waitForFunction("document.activeElement.id==='diff'");
      await page.keyboard.press('/');
      await page.keyboard.press('ArrowDown');
      await page.waitForFunction("document.getElementById('tree').contains(document.activeElement)");
      await controlC(page, 'tree');
      await page.waitForFunction("document.activeElement.id==='diff'");
      await page.keyboard.press('S');
      await menu.waitFor();
      await controlC(page, 'send_menu');
      await menu.waitFor({ state: 'hidden' });
      await page.keyboard.press('?');
      await keys.waitFor();
      await controlC(page, 'keys');
      await keys.waitFor({ state: 'hidden' });
      assert.equal(await page.getByText('Unsent comment', { exact: true }).count(), 1);
      assert.equal(quits, 0);
    } },
    { name: "unit 1 Control-C before state and on a scrollable failure", async run(page) {
      let quits = 0;
      await routeRpc(page, 'quit', route => { quits++; return route.fulfill({ status: 204 }); });
      await page.setViewportSize({ width: 440, height: 240 });
      const state = Promise.withResolvers<void>();
      await routeRpc(page, 'state', async route => {
        await state.promise;
        await route.fulfill({ json: { input: { type: 'failed', label: 'HEAD', failure: {
          type: 'git', message: Array.from({ length: 60 }, (_, i) => `Git error line ${i + 1}`).join('\n'),
        } }, review: initial, revision: 0 } });
      });
      const requested = page.waitForRequest(rpcRoute("state"));
      try {
        await page.reload({ waitUntil: 'commit' });
        await requested;
        await controlC(page, 'before state');
      } finally { state.resolve(); }
      await ready(page);
      await controlC(page, 'input failure');
      await controlC(page, 'input failure again');
      await js(page, "document.documentElement.style.setProperty('--ko-inset-top','30px')");
      const failure = page.locator('#failure');
      const close = page.getByRole('button', { name: 'Close' });
      assert.equal((await failure.boundingBox())?.y, 30);
      const box = await close.boundingBox();
      assert.ok(box && box.y >= 240, 'Close starts below the viewport');
      await page.mouse.move(220, 150);
      await page.mouse.wheel(0, 2000);
      await page.waitForFunction("document.querySelector('#failure button').getBoundingClientRect().bottom <= innerHeight");
      assert.ok(await failure.evaluate(element => element.scrollTop) > 0);
      assert.equal(quits, 0);
      const closed = page.waitForResponse(rpcRoute("quit"));
      await close.click();
      assert.equal((await closed).status(), 204);
      assert.equal(quits, 1);
    } },
    { name: "unit 1 inset and scroll containment", patch: 'diff --git a/long.ts b/long.ts\nnew file mode 100644\n--- /dev/null\n+++ b/long.ts\n@@ -0,0 +1,200 @@\n'+Array.from({length:200},(_,i)=>'+line '+(i+1)+'\n').join(''), async run(page) {
      const diff = page.locator('#diff');
      const header = page.locator('.fh').first();
      await js(page, "document.documentElement.style.setProperty('--ko-inset-top','30px')");
      assert.equal((await page.locator('#head').boundingBox())?.y, 30, 'tree head starts below the inset');
      assert.equal((await header.boundingBox())?.y, 30, 'first file header starts below the inset');
      await diff.evaluate(element => { element.scrollTop = 300; });
      await page.waitForFunction('window.kodiff.view.getScrollTop() === 300');
      assert.equal((await header.boundingBox())?.y, 30, 'fixed head stays below the inset');
      await diff.evaluate(element => { element.scrollTop = element.scrollHeight; });
      await page.waitForFunction("(()=>{const d=document.getElementById('diff');return Math.abs(d.scrollTop+d.clientHeight-d.scrollHeight)<1 && d.scrollTop>300})()");
      await diff.hover();
      const before = await js(page, 'document.scrollingElement.scrollTop');
      await page.mouse.wheel(0, 1000);
      await js(page, 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      assert.equal(await js(page, 'document.scrollingElement.scrollTop'), before, 'wheel at diff end does not scroll the page');
      assert.deepEqual(await js(page, "[document.documentElement,document.body,document.getElementById('diff'),document.getElementById('tree')].map(element=>getComputedStyle(element).overscrollBehavior)"), ['none', 'none', 'contain', 'contain']);
    } },
    { name: "Space activates without scrolling", async run(page) {
      await routerLine(page);
      const top = await js<number>(page, 'window.kodiff.view.getScrollTop()');
      await page.keyboard.press('Space');
      await page.getByRole('textbox', { name: 'Comment for the agent' }).waitFor();
      assert.equal(await js(page, 'window.kodiff.view.getScrollTop()'), top);
    } },
    { name: "Shift-Space cannot scroll the diff", async run(page) {
      await routerLine(page);
      await page.keyboard.press('Control+d');
      const top = await js<number>(page, 'window.kodiff.view.getScrollTop()');
      await js(page, "window.addEventListener('keydown',event=>{if(event.key===' ')window.spacePrevented=event.defaultPrevented})");
      await page.keyboard.press('Shift+Space');
      await page.waitForFunction("window.spacePrevented", undefined, { timeout: 5000 });
      assert.equal(await js(page, 'window.kodiff.view.getScrollTop()'), top);
    } },
    { name: "Space keeps native diff controls", async run(page) {
      const check = page.locator('.fh input[type=checkbox]').first();
      await check.focus();
      const checked = await check.isChecked();
      await js(page, "window.addEventListener('kodiff-review',()=>window.addEventListener('kodiff-render',()=>requestAnimationFrame(()=>{window.viewedReviewRendered=true}),{once:true}),{once:true})");
      await page.keyboard.press('Space');
      await page.waitForFunction(`document.querySelector('.fh input[type=checkbox]').checked===${!checked}`, undefined, { timeout: 5000 });
      await page.waitForFunction("window.viewedReviewRendered && document.getElementById('totals').textContent.includes('1 viewed')");
      const fold = page.locator('.fh .fold').first();
      await js(page, "(()=>{window.kodiffFold=document.querySelector('.fh .fold');window.kodiffFoldRenders=0;window.addEventListener('kodiff-render',()=>window.kodiffFoldRenders++)})()");
      await fold.focus();
      const expanded = await fold.getAttribute('aria-expanded');
      await page.keyboard.press('Space');
      try {
        await page.waitForFunction(`document.querySelector('.fh .fold')?.getAttribute('aria-expanded') !== ${JSON.stringify(expanded)}`);
      } catch (error) {
        throw new Error(await js<string>(page, `JSON.stringify({
          active:(()=>{const el=document.activeElement;return {tag:el?.tagName,class:el?.className,label:el?.getAttribute('aria-label'),isConnected:el?.isConnected,inDiff:!!el?.closest('#diff'),inHeader:!!el?.closest('.fh')}})(),
          fold:{isConnected:window.kodiffFold.isConnected,expanded:window.kodiffFold.getAttribute('aria-expanded')},
          currentExpanded:document.querySelector('.fh .fold')?.getAttribute('aria-expanded'),renders:window.kodiffFoldRenders
        })`), { cause: error });
      }
      await fold.focus();
      await js(page, "window.addEventListener('keydown',event=>{if(event.key===' ')window.spacePrevented=event.defaultPrevented})");
      await page.keyboard.press('Shift+Space');
      await page.waitForFunction("window.spacePrevented===false", undefined, { timeout: 5000 });
      assert.equal(await page.locator('.composer').count(), 0);
    } },
    ...(['.fold', 'input[type=checkbox]', '.comment'] as const).map(selector => ({
      name: `replaced header keeps focus on ${selector}`, async run(page: Page) {
        const header = page.locator('#diff .fh').first();
        const control = header.locator(selector);
        for (const key of selector.startsWith('input') ? ['Space'] : ['Space', 'Enter']) {
          await control.focus();
          const top = await js<number>(page, 'window.kodiff.view.getScrollTop()');
          const before = await control.getAttribute('aria-expanded');
          const checked = selector.startsWith('input') ? await control.isChecked() : false;
          await js(page, `(()=>{
            window.headerControl=document.activeElement;
            window.headerFile=window.headerControl.closest('.fh').dataset.file;
            const k=window.kodiff;
            k.view.setOptions({...k.options,disableLineNumbers:window.headerNumbersHidden=!window.headerNumbersHidden});
            k.view.render(true);
          })()`);
          await page.waitForFunction('!window.headerControl.isConnected', undefined, {timeout:5000});
          assert.equal(await js(page, `document.activeElement===document.querySelector('.fh[data-file="'+window.headerFile+'"] ${selector}')`), true, `${selector} replacement retains focus`);
          assert.equal(await js(page, 'window.kodiff.view.getScrollTop()'), top, 'focus restoration does not scroll');
          await page.keyboard.press(key);
          if (selector === '.fold') await page.waitForFunction(`document.querySelector('#diff .fh .fold').getAttribute('aria-expanded')!==${JSON.stringify(before)}`);
          else if (selector.startsWith('input')) await page.waitForFunction(`document.querySelector('#diff .fh input').checked===${!checked}`);
          else {
            await page.getByRole('textbox', {name:'Comment for the agent'}).waitFor();
            await page.keyboard.press('Escape');
            await page.locator('.composer').waitFor({state:'detached'});
          }
        }
      },
    })),
    { name: "replaced header respects deliberate blur", async run(page) {
      await page.locator('#diff .fh .fold').first().focus();
      await js(page, 'document.activeElement.blur()');
      assert.equal(await js(page, 'document.activeElement===document.body'), true);
      await js(page, `(()=>{
        window.oldHeader=document.querySelector('#diff .fh');
        const k=window.kodiff;k.view.setOptions({...k.options,disableLineNumbers:true});k.view.render(true);
      })()`);
      await page.waitForFunction('!window.oldHeader.isConnected');
      assert.equal(await js(page, 'document.activeElement===document.body'), true);
    } },
    ...[false, true].map(binary => ({ name: `unmounted ${binary ? 'binary' : 'text'} header does not reclaim focus`, patch: Array.from({length:100},(_,i)=>binary ? `diff --git a/f${i}.png b/f${i}.png\nBinary files a/f${i}.png and b/f${i}.png differ\n` : `diff --git a/f${i}.ts b/f${i}.ts\n--- a/f${i}.ts\n+++ b/f${i}.ts\n@@ -1 +1 @@\n-old\n+new\n`).join(''), async run(page: Page) {
      await page.locator('.fh .fold').first().focus();
      await js(page, `(()=>{
        window.oldHeader=document.activeElement.closest('.fh');
        window.oldHeaderFile=window.oldHeader.dataset.file;
        window.headerUnmounted=false;
        window.addEventListener('kodiff-render',()=>{
          if(!window.kodiff.view.getRenderedItems().some(item=>item.id===window.oldHeaderFile))window.headerUnmounted=true;
        });
        window.kodiff.view.scrollTo({type:'position',position:100000});window.kodiff.view.render(true);
      })()`);
      await page.waitForFunction('window.headerUnmounted && !window.oldHeader.isConnected');
      await js(page, "window.kodiff.view.scrollTo({type:'position',position:0})");
      await page.waitForFunction('!!document.querySelector(\'.fh[data-file="\'+window.oldHeaderFile+\'"]\')');
      assert.equal(await js(page, '!!document.activeElement?.closest(".fh")'), false, await js<string>(page, 'JSON.stringify({tag:document.activeElement?.tagName,id:document.activeElement?.id,classes:document.activeElement?.className,file:document.activeElement?.closest(".fh")?.dataset.file})'));
    } })), 
    { name: "tree Enter and Space activate the focused file", async run(page) {
      for (const key of ['Enter', 'Space']) {
        await page.keyboard.press('/');
        await page.getByRole("textbox", { name: "Filter files" }).fill('router.rs');
        await page.keyboard.press('ArrowDown');
        await page.waitForFunction("document.getElementById('tree').contains(document.activeElement)", undefined, { timeout: 5000 });
        await page.keyboard.press(key);
        await page.waitForFunction("document.activeElement.id==='diff'");
        assert.match(await page.locator('#cursor-description').textContent() ?? '', /router.rs, file header/);
      }
    } },
    { name: "Control paging moves half a viewport", patch: 'diff --git a/long.ts b/long.ts\nnew file mode 100644\n--- /dev/null\n+++ b/long.ts\n@@ -0,0 +1,200 @@\n'+Array.from({length:200},(_,i)=>'+line '+(i+1)+'\n').join(''), async run(page) {
      await page.locator('#diff').focus();
      const before = await page.locator('#cursor-description').textContent();
      const top = await js<number>(page, 'window.kodiff.view.getScrollTop()');
      const height = await page.locator('#diff').evaluate(element => element.clientHeight);
      await page.keyboard.press('Control+d');
      const down = await js<number>(page, 'window.kodiff.view.getScrollTop()');
      assert.ok(down - top > height * 0.35 && down - top < height * 0.6, 'Ctrl-d scrolls about half a page');
      assert.notEqual(await page.locator('#cursor-description').textContent(), before);
      const cursor = await page.locator('#cursor-description').textContent();
      await page.keyboard.press('Control+u');
      assert.ok(Math.abs(await js<number>(page, 'window.kodiff.view.getScrollTop()') - top) < 2);
      assert.notEqual(await page.locator('#cursor-description').textContent(), cursor);
    } },
    { name: "regression range owns every background", review: { ...initial, layout: 'stacked' },
      patch: 'diff --git a/a.css b/a.css\n--- a/a.css\n+++ b/a.css\n@@ -58,6 +58,4 @@\n-deleted\n context one\n context two\n-deleted too\n tail\n end\n',
      async run(page) {
        const backgrounds = () => js<string[][]>(page, `['[data-line]','[data-column-number]'].map(selector=>window.kodiff.view.getRenderedItems().flatMap(item=>[...item.element.shadowRoot.querySelectorAll(selector)].map(row=>getComputedStyle(row).backgroundColor)))`);
        await page.locator('#diff').focus();
        await page.keyboard.press('g'); await page.keyboard.press('j'); await page.keyboard.press('j');
        assert.match(await page.locator('#cursor-description').textContent() ?? '', /^old, 58,/);
        const baseline = await backgrounds();
        assert.deepEqual(baseline.map(column => column.length), [6, 6]);
        const assertRange = async (message: string) => {
          const columns = await backgrounds();
          for (const [index, column] of columns.entries()) {
            assert.equal(column.length, 6, message);
            for (let row=0;row<4;row++) assert.notEqual(column[row], baseline[index][row], message);
            assert.deepEqual(column.slice(4), baseline[index].slice(4), message);
          }
          assert.equal(new Set(columns.flatMap(column => column.slice(0,4))).size, 1, message);
        };
        await page.keyboard.press('V');
        for (let i=0;i<3;i++) await page.keyboard.press('j');
        await assertRange('keyboard range covers only deletions and context');
        await page.keyboard.press('Escape');
        assert.deepEqual(await backgrounds(), baseline, 'Escape removes every range fill');
        await page.locator('[data-column-number="58"]').first().click();
        await page.getByRole('textbox', {name:'Comment for the agent'}).waitFor();
        await page.keyboard.press('Escape');
        await page.locator('.composer').waitFor({state:'detached'});
        assert.deepEqual(await backgrounds(), baseline, 'a number click without a range has no selection fill');
        await page.keyboard.press('V');
        await page.locator('[data-column-number="61"][data-line-type="change-deletion"]').first().click({ modifiers: ['Shift'] });
        await page.waitForFunction("document.getElementById('cursor-description').textContent.startsWith('old, 61,')");
        await assertRange('Shift-click includes only old-side range');
        await page.getByRole('textbox', {name:'Comment for the agent'}).waitFor();
        assert.equal(await page.locator('.composer-label').textContent(), 'Lines 58–61');
        await assertRange('draft includes only old-side range');
        await page.keyboard.press('Escape');
        await page.locator('.composer').waitFor({state:'detached'});
        assert.deepEqual(await backgrounds(), baseline, 'cancel removes draft and selection fills');
        const [start, end] = await boxes(page, ['[data-column-number="58"][data-line-type="change-deletion"]', '[data-column-number="61"][data-line-type="change-deletion"]']);
        assert.ok(start && end);
        await page.mouse.move(start.x+start.width/2, start.y+start.height/2);
        await page.mouse.down();
        await page.mouse.move(end.x+end.width/2, end.y+end.height/2, {steps: 4});
        await page.waitForFunction("document.getElementById('cursor-description').textContent.startsWith('old, 61,')");
        await assertRange('mouse drag includes only old-side range before release');
        await page.mouse.up();
        await page.getByRole('textbox', {name:'Comment for the agent'}).waitFor();
        await assertRange('mouse drag draft includes only old-side range');
        await page.keyboard.press('Escape');
        await page.locator('.composer').waitFor({state:'detached'});
        assert.deepEqual(await backgrounds(), baseline, 'cancel removes mouse drag fills');
      },
    },
    ...(["split", "stacked"] as const).flatMap(layout => ([-1, 1] as const).map(direction => ({
      name: `regression deletion range ${layout} ${direction}`, review: { ...initial, layout },
      patch: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -3,4 +3,5 @@\n context\n-old\n+new\n+extra\n tail\n end\n',
      async run(page: Page) {
        await page.locator('#diff').focus();
        if (layout === 'split') await page.keyboard.press('h');
        else {
          await page.keyboard.press('g');
          for (let i=0;i<3;i++) await page.keyboard.press('j');
        }
        assert.match(await page.locator('#cursor-description').textContent() ?? '', /^old, 4,/);
        await page.keyboard.press(direction === 1 ? 'Shift+ArrowDown' : 'Shift+ArrowUp');
        assert.deepEqual(await js(page, 'window.kodiff.view.getSelectedLines()'),
          { id: '0', range: { start: 4, end: 4 + direction, side: 'deletions' } });
        assert.equal(await js(page, `window.kodiff.view.getRenderedItems().flatMap(item=>[...item.element.shadowRoot.querySelectorAll('[data-line][data-kodiff-range]')]).length`), 2);
        if (layout === 'split') {
          await page.keyboard.press('s');
          assert.deepEqual(await js(page, 'window.kodiff.view.getSelectedLines()'),
            { id: '0', range: { start: 4, end: 4 + direction, side: 'deletions' } });
          await page.keyboard.press('s');
        }
        await page.keyboard.press('c');
        await page.locator('.composer-label').waitFor();
        assert.equal(await page.locator('.composer-label').textContent(), `Lines ${Math.min(4,4+direction)}–${Math.max(4,4+direction)}`);
        await page.getByRole('textbox', {name:'Comment for the agent'}).fill('range');
        const saved = page.waitForRequest(request => new URL(request.url()).pathname === rpcPath('review') && request.postDataJSON()[1].comments.length > 0);
        await page.keyboard.press('Meta+Enter');
        assert.deepEqual((await saved).postDataJSON()[1].comments[0].place,
          {type:'lines', side:'old', first:Math.min(4,4+direction), last:Math.max(4,4+direction)});
      },
    }))),
    { name: "regression comments drops hidden anchor", review: { ...initial, comments: [
      { id: 'visible', file: 0, place: { type: 'lines', side: 'new', first: 20, last: 20 }, text: 'visible' },
    ] }, patch: 'diff --git a/a.ts b/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1,40 @@\n'+Array.from({length:40},(_,i)=>'+line '+(i+1)+'\n').join(''), async run(page) {
      await page.locator('#diff').focus(); await page.keyboard.press('V');
      for(let i=1;i<20;i++) await page.keyboard.press('Shift+ArrowDown');
      await page.keyboard.press('r');
      await page.waitForFunction("window.kodiff.view.getSelectedLines()===null", undefined, { timeout: 5000 });
      await page.keyboard.press('c'); await page.locator('.composer-label').waitFor();
      assert.equal(await page.locator('.composer-label').textContent(), 'Line 20');
    } },
    { name: "regression Find leaves the composer untouched", async run(page) {
      for (const close of ['Escape', 'Meta+Enter']) {
        await page.locator('#diff').focus(); await page.keyboard.press('c');
        const editor = page.getByRole('textbox', {name:'Comment for the agent'});
        await editor.fill('text');
        await js(page, "document.querySelector('.composer textarea').setSelectionRange(2,2)");
        assert.deepEqual(await js(page, 'window.__koFind("x",false)'), {cancelled:true});
        await js(page, 'window.__koFindCancel()');
        assert.equal(await js(page, "document.activeElement===document.querySelector('.composer textarea')"), true);
        assert.equal(await editor.inputValue(), 'text');
        assert.deepEqual(await js(page, "(()=>{const editor=document.querySelector('.composer textarea');return [editor.selectionStart,editor.selectionEnd]})()"), [2,2]);
        await page.keyboard.type('j'); assert.equal(await editor.inputValue(), 'tejxt');
        await page.keyboard.press(close);
        if (close === 'Escape') await page.keyboard.press('Escape');
        await editor.waitFor({state:'detached'});
        assert.equal((await find(page, 'protocol')).count > 0, true);
      }
    } },
    { name: "regression paging drops a range", async run(page) {
      await page.locator('#diff').focus(); await page.keyboard.press('V');
      await page.keyboard.press('Shift+ArrowDown');
      await page.waitForFunction("window.kodiff.view.getSelectedLines()!==null", undefined, { timeout: 5000 });
      await page.keyboard.press('Control+d');
      await page.waitForFunction("window.kodiff.view.getSelectedLines()===null", undefined, { timeout: 5000 });
    } },
    { name: "regression paging inside a tall file comment", review: { ...initial, comments: [
      { id:'tall', file:0, place:{type:'file'}, text:Array.from({length:200},(_,i)=>`Comment row ${i}`).join('\n') },
    ] }, async run(page) {
      await page.locator('#diff').focus(); await page.keyboard.press('g');
      await page.keyboard.press('Control+d');
      assert.equal(await page.locator('#cursor-description').textContent(), 'comment on file, '+Array.from({length:200},(_,i)=>`Comment row ${i}`).join('\n'));
      const down = await js<number>(page, 'window.kodiff.view.getScrollTop()');
      assert.ok(down > 0);
      await page.keyboard.press('Control+d');
      assert.ok(await js<number>(page, 'window.kodiff.view.getScrollTop()') > down);
      await page.keyboard.press('Control+u');
      await page.waitForFunction(`window.kodiff.view.getScrollTop()===${down}`, undefined, { timeout: 5000 });
    } },
    { name: "regression paging folded headers", patch: Array.from({length:100},(_,i)=>`diff --git a/f${i}.png b/f${i}.png\nBinary files a/f${i}.png and b/f${i}.png differ\n`).join(''), async run(page) {
      await page.locator('#diff').focus(); await page.keyboard.press('g');
      const before = await page.locator('#cursor-description').textContent();
      await page.keyboard.press('Control+d');
      assert.notEqual(await page.locator('#cursor-description').textContent(), before);
      assert.equal(await js(page, `(()=>{const row=document.querySelector('[data-kodiff-cursor="header"]'),box=row.getBoundingClientRect(),host=document.querySelector('#diff').getBoundingClientRect();return box.top>=host.top&&box.bottom<=host.bottom})()`), true);
      const down = await page.locator('#cursor-description').textContent();
      await page.keyboard.press('Control+u');
      assert.notEqual(await page.locator('#cursor-description').textContent(), down);
    } },
    { name: "regression floating tree controls keep tree mode", async run(page) {
      await page.setViewportSize({width:500,height:600});
      await page.waitForFunction("document.body.classList.contains('compact')");
      await page.keyboard.press('t');
      await page.waitForFunction("document.getElementById('tree-dialog').open", undefined, { timeout: 5000 });
      await page.keyboard.press('Tab');
      const before = await page.locator('#cursor-description').textContent();
      await page.keyboard.press('c');
      assert.equal(await page.locator('.composer').count(), 0);
      assert.equal(await page.locator('#cursor-description').textContent(), before);
      assert.equal(await js(page, "document.activeElement===document.querySelector('#wrap button')"), true);
      const wrap = await page.locator('#wrap').getByRole('button').getAttribute('aria-pressed');
      await page.keyboard.press('Enter');
      await page.waitForFunction(`document.querySelector('#wrap button').getAttribute('aria-pressed')!==${JSON.stringify(wrap)}`, undefined, { timeout: 5000 });
      assert.equal(await js(page, "document.getElementById('tree-dialog').open"), true);
    } },
    { name: "regression Send restores tree mode", review: { ...initial, comments: [
      { id:'note', file:0, place:{type:'file'}, text:'note' },
    ] }, async run(page) {
      await page.keyboard.press('t');
      await page.keyboard.press('S'); await page.locator('[role=menuitem]').first().waitFor();
      await page.keyboard.press('Escape');
      const before = await page.locator('#cursor-description').textContent();
      const focused = await js(page, 'window.kodiff.tree.getFocusedItem()?.getPath()');
      await page.keyboard.press('j');
      assert.equal(await page.locator('#cursor-description').textContent(), before);
      assert.notEqual(await js(page, 'window.kodiff.tree.getFocusedItem()?.getPath()'), focused);
    } },
    { name: "Send popup closes outside and returns to its arrow", async run(page) {
      const arrow = page.getByRole('button', { name: 'Choose an agent' });
      await arrow.click();
      await page.getByRole('menu').waitFor();
      await arrow.click();
      await page.getByRole('menu').waitFor({ state: 'hidden' });
      assert.equal(await js(page, "document.activeElement===document.querySelector('#send-button button[aria-haspopup]')"), true);
      await arrow.click();
      await page.getByRole('menu').waitFor();
      await page.locator('#sidebar').dispatchEvent('pointerdown');
      await page.getByRole('menu').waitFor({ state: 'hidden' });
      assert.equal(await js(page, "document.activeElement===document.querySelector('#send-button button[aria-haspopup]')"), true);
      await arrow.click();
      await page.getByRole('menu').waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('menu').waitFor({ state: 'hidden' });
      assert.equal(await js(page, "document.activeElement===document.querySelector('#send-button button[aria-haspopup]')"), true);
    } },
    { name: "regression IME does not change mode", async run(page) {
      await page.locator('#diff').focus();
      const before = await page.locator('#cursor-description').textContent();
      await page.locator('#diff').dispatchEvent('keydown', {key:'c',keyCode:229,bubbles:true,composed:true});
      await page.keyboard.press('j');
      assert.equal(await page.locator('.composer').count(), 0);
      assert.notEqual(await page.locator('#cursor-description').textContent(), before);
    } },
    { name: "keyboard cursor keeps four scaled rows of scroll margin", patch: 'diff --git a/long.ts b/long.ts\nnew file mode 100644\n--- /dev/null\n+++ b/long.ts\n@@ -0,0 +1,200 @@\n'+Array.from({length:200},(_,i)=>'+line '+(i+1)+'\n').join(''), async run(page) {
      const failures: string[] = [];
      for (const size of [11, 13, 19.5]) {
        await js(page, `(()=>{document.documentElement.style.setProperty('--ko-font-size','${size}px');window.dispatchEvent(new Event('ko-theme'))})()`);
        await page.locator('#diff').focus();
        await page.keyboard.press('g');
        for (let index=0;index<70;index++) await page.keyboard.press('j');
        const geometry = () => js<{top:number;bottom:number;margin:number;scroll:number;maximum:number}>(page, `(()=>{const host=document.querySelector('#diff'),viewport=host.getBoundingClientRect(),root=window.kodiff.view.getRenderedItems()[0].element.shadowRoot,row=root.querySelector('[data-line][data-kodiff-cursor]'),box=row.getBoundingClientRect(),head=document.querySelector('#diff-head').getBoundingClientRect();return {top:box.top-head.bottom,bottom:viewport.bottom-box.bottom,margin:4*box.height,scroll:host.scrollTop,maximum:host.scrollHeight-host.clientHeight}})()`);
        await js(page,'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const down=await geometry();
        if (down.bottom+1<down.margin) failures.push(`${size}px j bottom gap ${down.bottom}, required ${down.margin}`);
        const before=down.scroll;
        await page.keyboard.press('k');
        await js(page,'new Promise(resolve=>requestAnimationFrame(resolve))');
        assert.equal((await geometry()).scroll,before,'movement inside the margin band does not scroll');
        await page.keyboard.press('G');
        await js(page,'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const end=await geometry();
        assert.ok(Math.abs(end.scroll-end.maximum)<=1,'the final row clamps at the diff end');
        for (let index=0;index<70;index++) await page.keyboard.press('k');
        await js(page,'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const up=await geometry();
        if (up.top+1<up.margin) failures.push(`${size}px k top gap ${up.top}, required ${up.margin}`);
        await page.keyboard.press('g');
        await js(page,'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        assert.equal(await js(page,'window.kodiff.view.getScrollTop()'),0,'the first row clamps at the diff start');
      }
      assert.deepEqual(failures,[]);
    } },
    { name: "theme metrics keep tree state", review:{...initial,viewed:[4],comments:[{id:'tree-review',file:4,place:{type:'file'},text:'Keep the tree review'}]}, async run(page) {
      await page.setViewportSize({ width: 1700, height: 820 });
      await page.locator('[data-item-path="ko_wire/src/"]').click();
      assert.deepEqual(await js(page, 'window.kodiff.tree.getSelectedPaths()'), ['app/App/PaletteMode.swift'], 'folding a tree folder does not change the current file');
      await js(page,"(()=>{const tree=window.kodiff.tree;tree.getItem('app/')?.collapse();window.treeBeforeMetrics=tree})()");
      await page.getByRole('textbox',{name:'Filter files'}).fill('router');
      const before=await js(page,"({selected:window.kodiff.tree.getSelectedPaths(),query:window.kodiff.tree.getSearchValue(),expanded:window.kodiff.tree.getItem('app/').isExpanded()})");
      assert.equal(await js(page,"window.kodiff.view.getScrollTop()"),0);
      await js(page,"(()=>{document.documentElement.style.setProperty('--ko-font-size','19.5px');window.dispatchEvent(new Event('ko-theme'))})()");
      await page.waitForFunction("window.kodiff.tree!==window.treeBeforeMetrics&&window.kodiff.tree.getItemHeight()===33");
      await js(page,"new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
      assert.equal(await js(page,"window.kodiff.view.getScrollTop()"),0,"a metrics rebuild keeps the first file at the top");
      assert.deepEqual(await js(page,"({selected:window.kodiff.tree.getSelectedPaths(),query:window.kodiff.tree.getSearchValue(),expanded:window.kodiff.tree.getItem('app/').isExpanded()})"),before);
      assert.equal(await page.locator('.fh[data-file="4"] .viewed input').isChecked(),true);
      assert.equal(await page.locator('#comments-button').getByRole('button').textContent(),'Comments 1');
    } },
    { name: "saving an older draft keeps a newer composer", async run(page) {
      let release = () => {};
      const gate = new Promise<void>(resolve=>{release=resolve});
      await routeRpc(page, "review", async route=>{await gate;await route.fallback()});
      const header = page.locator('.fh[data-file="4"]');
      await header.getByRole('button',{name:'Comment on file'}).click();
      const input = page.getByRole('textbox',{name:'Comment for the agent'});
      await input.fill('Draft A');
      const request = page.waitForRequest(request=>new URL(request.url()).pathname === rpcPath('review')&&request.method()==='POST');
      await input.press('Meta+Enter');
      await request;
      try {
        await header.getByRole('button',{name:'Comment on file'}).click();
        await input.fill('Draft B remains');
        const response = page.waitForResponse(rpcRoute("review"));
        release();await response;
        await page.locator('.comment-band').filter({hasText:'Draft A'}).waitFor();
        await js(page,'new Promise(resolve=>requestAnimationFrame(resolve))');
        assert.equal(await input.inputValue(),'Draft B remains');
        assert.equal(await input.isVisible(),true);
      } finally {release()}
    } },
    { name: "comment navigation shows the last tall band", review: { ...initial, comments: Array.from({length:5},(_,index)=>({
      id:'tall-'+index,file:4,place:{type:'lines' as const,side:'new' as const,first:115,last:115},
      text:Array(8).fill('Tall comment '+index).join('\n'),
    })) }, async run(page) {
      const [head]=await boxes(page, ['#diff-head']);assert.ok(head);
      await page.locator('#diff').focus();
      for(let index=0;index<5;index++)await page.keyboard.press(']');
      const band=page.locator('.comment-band').filter({hasText:'Tall comment 4'});
      await band.waitFor();
      await js(page,'new Promise(resolve=>requestAnimationFrame(resolve))');
      const bounds=await band.boundingBox();const viewport=await page.locator('#diff').boundingBox();
      assert.ok(bounds&&viewport);
      assert.ok(bounds.y>=head.y+head.height && bounds.y+bounds.height<=viewport.y+viewport.height,'selected band is fully visible below its header');
    } },
    { name: "Ctrl-d reaches the last line near the scroll boundary", patch: 'diff --git a/long.ts b/long.ts\nnew file mode 100644\n--- /dev/null\n+++ b/long.ts\n@@ -0,0 +1,200 @@\n'+Array.from({length:200},(_,i)=>'+line '+(i+1)+'\n').join(''), async run(page) {
      await js(page, "(()=>{const host=document.getElementById('diff');host.scrollTop=host.scrollHeight-host.clientHeight-300})()");
      await js(page,'new Promise(resolve=>requestAnimationFrame(resolve))');
      await page.locator('#diff').focus();await page.keyboard.press('Control+d');
      await js(page,'new Promise(resolve=>requestAnimationFrame(resolve))');
      const bottom=await js<{remaining:number;line:number}>(page,"(()=>{const host=document.getElementById('diff'),line=window.kodiff.view.getRenderedItems()[0].element.shadowRoot.querySelector('[data-line]');return {remaining:host.scrollHeight-host.clientHeight-host.scrollTop,line:line.getBoundingClientRect().height}})()");
      assert.ok(bottom.remaining<bottom.line,'a near-bottom page reaches the scroll boundary');
    } },

    { name: "last file header stays inside the viewport after G", async run(page) {
      await page.locator("#diff").focus(); await page.keyboard.press("G");
      await page.waitForFunction("document.getElementById('cursor-description').textContent.includes('Cargo.lock, file header')");
      await page.waitForFunction(`(()=>{const header=document.querySelector('.fh[data-file="7"]');if(!header)return false;const file=header.getBoundingClientRect(),viewport=document.getElementById('diff').getBoundingClientRect();return file.top>=viewport.top&&file.bottom<=viewport.bottom})()`);
    } },
    { name: "keys card groups, columns and closing restore focus", async run(page) {
      await page.keyboard.press("?");
      const card = page.getByRole("dialog", { name: "Keyboard shortcuts" });
      await card.waitFor();
      assert.deepEqual(await card.locator("h3").allTextContents(),
        ["Move", "Comment", "In the composer", "Review", "View", "In the filter", "In the tree", "Everywhere"]);
      const rows = await card.locator("dt").evaluateAll(keys => keys.map(key => ({
        chips: [...key.querySelectorAll("kbd")].map(chip => chip.textContent), text: key.nextElementSibling?.textContent,
      })));
      assert.deepEqual(rows[0], { chips: ["j", "↓"], text: "Next row" });
      assert.deepEqual(rows[14], { chips: ["Ctrl", "u"], text: "Half a page up" });
      assert.deepEqual(rows[25], { chips: ["⌫", "Delete"], text: "Delete the comment" });
      assert.deepEqual(rows[27], { chips: ["⌘", "Return"], text: "Add or save the comment" });
      assert.deepEqual(rows.slice(4, 7), [{ chips: ['H'], text: 'Scroll left' }, { chips: ['L'], text: 'Scroll right' }, { chips: ['0'], text: 'First column' }]);
      assert.deepEqual(rows.find(row => row.chips.includes('w')), { chips: ['w'], text: 'Wrap long lines' });
      const filterLabels = ['First match in the tree', 'Go to the first match'];
      assert.deepEqual(rows.filter(row => filterLabels.includes(row.text ?? '')), [
        { chips: ['↓'], text: filterLabels[0] },
        { chips: ['Return'], text: filterLabels[1] },
      ]);
      const reference = await run.browser.newPage();
      try {
        for (const [width, height, dark, columns] of [
          [1100, 820, false, 3], [760, 820, true, 2], [440, 820, false, 1], [1100, 400, false, 3],
        ] as const) {
          await page.setViewportSize({ width, height });
          await js(page, `(()=>{document.documentElement.toggleAttribute('data-browser-dark',${dark});window.dispatchEvent(new Event('ko-theme'))})()`);
          await page.waitForFunction(`getComputedStyle(document.querySelector('.ko-keys-groups')).columnCount === '${columns}'`);
          for (const label of filterLabels) {
            assert.equal(await card.locator('dd').filter({ hasText: label }).evaluate(element => element.scrollWidth <= element.clientWidth), true,
              `${label} fits at ${width}×${height} (${columns} columns)`);
          }
          const suffix = `${width}-${height}-${dark ? "dark" : "light"}`;
          await page.screenshot({ path: `/tmp/kodiff-keys/ours-${suffix}.png` });
          if (height === 400) assert.equal(await card.evaluate(node => node.scrollHeight > node.clientHeight), true);
          await reference.setViewportSize({ width: width + 80, height: height + 200 });
          await reference.goto("about:blank");
          await reference.goto(new URL(`../../app/design/kodiff/mockup.html#s=keys&w=${width}${dark ? "&dark" : ""}`, import.meta.url).href);
          if (height === 400) await js(reference, "document.getElementById('pane').style.height='400px'");
          await reference.locator("#pane").screenshot({ path: `/tmp/kodiff-keys/mockup-${suffix}.png` });
          assert.deepEqual(rows.filter(row => !row.chips.some(chip => ['H', 'L', '0', 'w'].includes(chip ?? ''))), await js(reference, `[...document.querySelectorAll('.kr')].map(row=>({
            chips:[...row.querySelectorAll('kbd')].map(chip=>chip.textContent),text:row.lastElementChild.textContent}))`));
        }
      } finally { await reference.close(); }
      for (const [width, columns] of [[591, 1], [592, 2], [891, 2], [892, 3]] as const) {
        await page.setViewportSize({ width, height: 820 });
        await page.waitForFunction(`getComputedStyle(document.querySelector('.ko-keys-groups')).columnCount === '${columns}'`);
      }
      await page.setViewportSize({ width: 1100, height: 820 });
      await page.mouse.click(105, 25);
      assert.equal(await card.isVisible(), true);
      await page.mouse.move(105, 25);
      await page.mouse.down();
      await page.mouse.move(10, 10);
      await page.mouse.up();
      assert.equal(await card.isVisible(), true);
      await page.keyboard.press("Tab");
      await page.waitForFunction("document.activeElement.getAttribute('aria-label')==='Close'", undefined, { timeout: 5000 });
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await page.waitForFunction("document.activeElement.id==='diff'", undefined, { timeout: 5000 });
      await page.keyboard.press("?");
      await card.waitFor();
      await page.mouse.click(10, 10);
      await card.waitFor({ state: "hidden" });
      assert.equal(await js(page, "document.activeElement.id"), "diff");
      await page.keyboard.press("?"); await page.keyboard.press("?");
      await card.waitFor({ state: "hidden" });
      assert.equal(await js(page, "document.activeElement.id"), "diff");
    } },
    { name: "row clicks leave filter mode before keyboard movement", async run(page) {
      await page.keyboard.press("/");
      await page.keyboard.type("router");
      await page.locator('.fh[data-file="4"]').dispatchEvent("click");
      assert.equal(await js(page, "document.activeElement.id"), "diff");
      await page.keyboard.press("j");
      await page.waitForFunction("document.getElementById('cursor-description').textContent.endsWith('unchanged lines')");
    } },
    { name: "rejected comment save restores its origin line", async run(page) {
      await routerLine(page);
      await routeRpc(page, "review", route => route.fulfill({ status: 503 }));
      await page.keyboard.press("J");
      await page.keyboard.press("j");
      await page.waitForFunction("document.getElementById('cursor-description').textContent.startsWith('new, 1,')");
      const origin = await page.locator("#cursor-description").textContent();
      await page.keyboard.press("c");
      const editor = page.getByRole("textbox", { name: "Comment for the agent" });
      await editor.fill("Rejected comment");
      await page.keyboard.press("Meta+Enter");
      await page.waitForFunction("document.getElementById('toast').textContent.includes('RPC request failed')");
      await page.waitForFunction("window.kodiff.view.getRenderedItems().length>0");
      assert.equal(await page.locator("#cursor-description").textContent(), origin);
      assert.equal(await page.locator(".comment-band").count(), 0);
    } },
    { name: "rapid movement and compose never run typed letters as commands", async run(page) {
      await routerLine(page);
      let quits = 0;
      page.on("request", request => { if (new URL(request.url()).pathname === rpcPath("quit")) quits++; });
      const intents = await js<{ missing: boolean; prevented: boolean[] }>(page, `(()=>{
        const host=document.getElementById('diff');host.focus();
        const press=key=>{const event=new KeyboardEvent('keydown',{key,bubbles:true,composed:true,cancelable:true});
          host.dispatchEvent(event);return event.defaultPrevented};
        press('j');press('c');const missing=!document.querySelector('.composer textarea');
        return {missing,prevented:['q','s','v','j'].map(press)};
      })()`);
      assert.equal(intents.missing, true);
      assert.deepEqual(intents.prevented, [true, true, true, true]);
      await page.getByRole("textbox", { name: "Comment for the agent" }).waitFor();
      assert.equal(await page.locator(".composer-label").textContent(), "Line 115");
      assert.equal(await js(page, "document.querySelector('#layout button:nth-child(1)').getAttribute('aria-pressed')"), "true");
      assert.equal(await js(page, "document.getElementById('totals').textContent.includes('viewed')"), false);
      assert.equal(quits, 0);
      await page.keyboard.press("Escape");
      await page.keyboard.press("j");
      await page.keyboard.press("c");
      await page.keyboard.type("qsvj");
      const editor = page.getByRole("textbox", { name: "Comment for the agent" });
      await editor.waitFor();
      assert.equal(await editor.count(), 1);
      assert.match(await editor.inputValue(), /^q?s?v?j?$/);
      assert.equal(await page.locator(".composer-label").textContent(), "Line 116");
      assert.equal(await js(page, "document.getElementById('cursor-description').textContent.startsWith('new, 116,')"), true);
      assert.equal(await js(page, "document.querySelector('#layout button:nth-child(1)').getAttribute('aria-pressed')"), "true");
      assert.equal(await js(page, "document.getElementById('totals').textContent.includes('viewed')"), false);
      assert.equal(quits, 0);
    } },
    { name: "retained expansion answers visibility for an unmounted loaded file", patch: Array.from({ length: 40 }, (_, index) =>
      `diff --git a/file${index}.ts b/file${index}.ts
--- a/file${index}.ts
+++ b/file${index}.ts
@@ -100,2 +100,2 @@
 before
-old
+new
`).join(""), async run(page) {
      await page.keyboard.press("G");
      await page.waitForFunction("document.getElementById('cursor-description').textContent.includes('unchanged lines')");
      await page.keyboard.press("Enter");
      await page.waitForFunction(`window.kodiff.view.getRenderedItems().some(item=>item.id==='39'
        &&item.instance.getDiffForSearch()?.isPartial===false
        &&item.element.shadowRoot.querySelector('[data-column-number="101"]'))`);
      await js(page, "window.retainedDiff=window.kodiff.view.getRenderedItems().find(item=>item.id==='39').instance");
      await page.keyboard.press("g");
      await page.waitForFunction("window.kodiff.view.getRenderedItems().every(item=>item.id!=='39')");
      assert.deepEqual(await js(page, `[
        window.retainedDiff.isLineInCollapsedContext(1,'additions'),
        window.retainedDiff.isLineInCollapsedContext(100,'additions')
      ]`), [true, false]);
      await page.keyboard.press("G");
      await page.waitForFunction("document.getElementById('cursor-description').textContent.startsWith('new, 101, added')");
      assert.equal(await js(page, "document.getElementById('toast').textContent"), "");
    } },
    { name: "layout normalization synchronizes the controlled range", async run(page) {
      await routerLine(page);
      for (let index = 0; index < 5; index++) await page.keyboard.press("j");
      await page.keyboard.press("h"); await page.keyboard.press("V"); await page.keyboard.press("j");
      assert.deepEqual(await js(page, "window.kodiff.view.getSelectedLines()"),
        { id: "4", range: { start: 115, end: 116, side: "deletions" } });
      await page.keyboard.press("s");
      await page.waitForFunction("document.querySelector('#layout button:nth-child(2)').getAttribute('aria-pressed')==='true'");
      assert.deepEqual(await js(page, "window.kodiff.view.getSelectedLines()"),
        { id: "4", range: { start: 115, end: 116, side: "deletions" } });
    } },
    { name: "Find keeps matches within each comment together", review: { ...initial, comments: [
      { id: "a", file: 4, place: { type: "file" }, text: "needle and needle" },
      { id: "b", file: 4, place: { type: "file" }, text: "needle needle" },
    ] }, async run(page) {
      const ids: string[] = [];
      for (let index = 0; index < 4; index++) {
        await find(page, "needle");
        ids.push(await js<string>(page, "document.getSelection().anchorNode.parentElement.closest('.comment-band').dataset.commentId"));
      }
      assert.deepEqual(ids, ["a", "a", "b", "b"]);
    } },
    { name: "Find reaches added-only and deleted-only columns", async run(page) {
      await find(page, "for pane in state.panes");
      const forward = await selection(page);
      assert.equal(forward?.line, 8);
      assert.equal(forward?.offset, forward?.text.indexOf("for pane in state.panes"));
      await find(page, "for pane in state.panes", true);
      const backward = await selection(page);
      assert.equal(backward?.offset, (backward?.text.indexOf("for pane in state.panes") ?? 0) + "for pane in state.panes".length);
      await js(page, `(async()=>{
        const deadline=performance.now()+1500;
        do {
          const answer=await window.__koFind('legacy 1',false);
          if(!answer.loading){
            const roots=window.kodiff.view.getRenderedItems().map(item=>item.element.shadowRoot);
            const range=document.getSelection().getComposedRanges({shadowRoots:roots})[0];
            window.findAnchor=range.startContainer;
            window.findRow=range.startContainer.parentElement.closest('[data-line]');
            if(!window.findRow)throw Error('Find settled without its selection');
            window.findRangeText=document.getSelection().toString();
            window.findCollapsed=document.getSelection().isCollapsed;
            return;
          }
          await new Promise(requestAnimationFrame);
        }while(performance.now()<deadline);
        throw Error('Find did not finish');
      })()`);
      await js(page, `(()=>{
        const k=window.kodiff;
        k.view.setOptions({...k.options,disableLineNumbers:true});
        k.view.render(true);
      })()`);
      await page.waitForFunction("!window.findRow.isConnected && !window.findAnchor.isConnected", undefined, { timeout: 5000 });
      const identities = await js(page, `(()=>{
        const roots=window.kodiff.view.getRenderedItems().map(item=>item.element.shadowRoot);
        const range=document.getSelection().getComposedRanges({shadowRoots:roots})[0];
        return { rowConnected:window.findRow.isConnected, anchorConnected:window.findAnchor.isConnected,
          sameRow:window.findRow===range?.startContainer.parentElement?.closest('[data-line]'), sameAnchor:window.findAnchor===range?.startContainer };
      })()`);
      process.stdout.write(`Find render identities: ${JSON.stringify(identities)}\n`);
      assert.deepEqual(identities, { rowConnected: false, anchorConnected: false, sameRow: false, sameAnchor: false });
      const deletion = await selection(page);
      assert.equal(deletion?.type, "change-deletion");
      assert.equal(deletion?.text.trim(), "legacy 1");
      assert.deepEqual(await js(page, "({text:document.getSelection().toString(),collapsed:document.getSelection().isCollapsed})"),
        await js(page, "({text:window.findRangeText,collapsed:window.findCollapsed})"));
      assert.equal(deletion?.offset, deletion?.text.indexOf('legacy 1'));
    } },
    { name: "Find replay leaves a later user selection untouched", async run(page) {
      await find(page, 'legacy 1');
      await js(page, `(()=>{
        const k=window.kodiff;
        window.findOldRow=k.view.getRenderedItems().flatMap(item=>[...item.element.shadowRoot.querySelectorAll('[data-line]')]).find(row=>row.textContent.trim()==='legacy 1');
        const text=document.createTextNode('user selection');
        document.getElementById('sidebar').append(text);
        window.userSelectionNode=text;
        const range=document.createRange();range.setStart(text,0);range.setEnd(text,text.length);
        document.getSelection().removeAllRanges();document.getSelection().addRange(range);
        k.view.setOptions({...k.options,disableLineNumbers:true});k.view.render(true);
      })()`);
      await page.waitForFunction("!window.findOldRow.isConnected", undefined, { timeout: 5000 });
      assert.deepEqual(await js(page, `({text:document.getSelection().toString(),node:document.getSelection().anchorNode===window.userSelectionNode,collapsed:document.getSelection().isCollapsed})`),
        { text: 'user selection', node: true, collapsed: false });
    } },
    { name: "Find uses the library line cuts", patch: `diff --git a/long.ts b/long.ts
--- a/long.ts
+++ b/long.ts
@@ -1 +1,2 @@
-old
+${"needle ".repeat(300)}
+tail
`, async run(page) {
      const answer = await find(page, "needle");
      assert.equal(answer.count > 1 && answer.count < 300, true);
      assert.equal((await selection(page))?.line, 1);
      await js(page, "window.__koFindCancel()");
      await page.setViewportSize({ width: 500, height: 300 });
      await page.waitForFunction("document.body.classList.contains('compact')");
      const top = await js<number>(page, "window.kodiff.view.getScrollTop()");
      await page.keyboard.press("Control+d");
      await page.waitForFunction(top => Reflect.get(globalThis, "kodiff").view.getScrollTop() > top, top);
      assert.equal(await js(page, "document.getElementById('cursor-description').textContent.startsWith('new, 1,')"), true);
      await page.keyboard.press("Control+u");
      await page.waitForFunction(top => Reflect.get(globalThis, "kodiff").view.getScrollTop() <= top, top);
    } },
    { name: "Find keeps same-query progress across layout changes", async run(page) {
      const first = await find(page, "match req");
      await page.keyboard.press("s");
      await page.waitForFunction("document.querySelector('#layout button:nth-child(2)').getAttribute('aria-pressed')==='true'");
      const next = await find(page, "match req");
      const previous = await find(page, "match req", true);
      assert.ok(first);
      assert.deepEqual(next, { index: 1, count: 1, loading: false });
      assert.deepEqual(previous, next);
      assert.equal((await selection(page))?.line, 112);
    } },
    { name: "tree pointer navigation keeps the composer in text mode", async run(page) {
      await page.keyboard.press("c");
      const editor = page.getByRole("textbox", { name: "Comment for the agent" });
      await editor.waitFor(); await page.keyboard.insertText("keep");
      await page.locator('[data-item-path="ko/src/main.rs"]').click();
      await page.locator('[data-item-path="ko_server/src/router.rs"]').click();
      await editor.press("q"); assert.equal(await editor.inputValue(), "keepq");
    } },
    { name: "held Escape does not confirm discard", async run(page) {
      await page.keyboard.press("c");
      const editor = page.getByRole("textbox", { name: "Comment for the agent" });
      await editor.waitFor(); await page.keyboard.insertText("keep"); await page.keyboard.press("Escape");
      await editor.dispatchEvent("keydown", { key: "Escape", repeat: true, bubbles: true, composed: true });
      assert.equal(await editor.count(), 1);
      assert.equal(await editor.inputValue(), "keep");
      await page.keyboard.press("Escape"); await editor.waitFor({ state: "detached" });
    } },
    { name: "filter Tab and Shift-Tab retain the first matching file", async run(page) {
      await page.keyboard.press("/"); await page.keyboard.insertText("main"); await page.keyboard.press("ArrowDown");
      await page.waitForFunction("window.kodiff.tree.getFocusedItem()?.getPath()==='app/design/kodiff/main.png'", undefined, { timeout: 5000 });
      await page.keyboard.press("j"); await page.keyboard.press("j");
      await page.waitForFunction("window.kodiff.tree.getFocusedItem()?.getPath()==='ko/src/main.rs'", undefined, { timeout: 5000 });
      await page.keyboard.press("Shift+Tab"); assert.equal(await page.getByRole("textbox", { name: "Filter files" }).evaluate(node => node === node.ownerDocument.activeElement), true);
      await page.keyboard.press("Tab");
      await page.waitForFunction("window.kodiff.tree.getFocusedItem()?.getPath()==='app/design/kodiff/main.png'", undefined, { timeout: 5000 });
    } },
  ];
  const failures: string[] = [];
  for (const regression of process.argv.includes("--captures") ? [] : regressions) {
    const only = process.argv.filter(argument => argument.startsWith("--case=")).map(argument => argument.slice(7));
    if (only.length && !only.some(name => regression.name.includes(name))) continue;
    const context = await run.browser.newContext({ viewport: { width: 1100, height: 820 }, colorScheme: "light" });
    const page = await context.newPage();
    await page.addInitScript(regression.bridge ?? "window.ko={}"); await routeInput(page, { type: "diff", source }, regression.patch, regression.review);
    await routeRpc(page, "quit", route => route.fulfill({ status: 204 }));
    await page.goto(run.url); await ready(page);
    try { await regression.run(page); process.stdout.write(`PASS ${regression.name}\n`); }
    catch (error) {
      failures.push(`${regression.name}: ${error instanceof Error ? error.stack : String(error)}; ${await js(page, `JSON.stringify({
        cursor:document.getElementById('cursor-description').textContent,toast:document.getElementById('toast').textContent,
        items:window.kodiff?.view.getRenderedItems().map(item=>item.id)})`)}`);
    }
    finally { await context.close(); }
  }
  if (failures.length) process.stderr.write(failures.join('\n')+'\n');
  assert.deepEqual(failures, []);
  for (const theme of process.argv.includes("--regressions") ? [] : ["light", "dark"] as const) {
    const page = await run.browser.newPage({ viewport: { width: 1100, height: 820 }, colorScheme: theme });
    page.on("pageerror", error => { if (!error.message.includes("ResizeObserver loop")) errors.push(error.message); });
    await page.addInitScript("window.ko={}");
    await routeInput(page, { type: "diff", source });
    await page.goto(run.url); await ready(page);
    await routerLine(page);
    if (theme === "dark") await js(page, "(()=>{document.documentElement.setAttribute('data-browser-dark','');window.dispatchEvent(new Event('ko-theme'))})()");
    await page.waitForFunction("document.getElementById('cursor-description').textContent.includes('added')");
    assert.equal(await js(page, "document.activeElement.id"), "diff");
    await page.screenshot({ path: `/tmp/kodiff-keys/line-${theme}.png` });
    await page.keyboard.press("h"); await page.waitForFunction("document.getElementById('cursor-description').textContent.includes('old, 114, deleted')");
    await page.keyboard.press("l"); await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Escape"); await page.waitForFunction("window.kodiff.view.getSelectedLines()===null", undefined, { timeout: 5000 });
    await page.keyboard.press("k"); await page.keyboard.press("V"); await page.keyboard.press("j");
    await page.waitForFunction("window.kodiff.view.getSelectedLines()?.range.start!==window.kodiff.view.getSelectedLines()?.range.end");
    await page.waitForFunction(`window.kodiff.view.getRenderedItems().some(item=>
      item.element.shadowRoot.querySelectorAll('[data-additions] [data-kodiff-range]').length===4)
      &&window.kodiff.view.getRenderedItems().every(item=>!item.element.shadowRoot.querySelector(
        '[data-deletions] [data-selected-line],[data-deletions] [data-kodiff-range]'))`);
    assert.equal(await js(page, `window.kodiff.view.getRenderedItems().flatMap(item=>
      [...item.element.shadowRoot.querySelectorAll('[data-kodiff-cursor="line"]')])
      .every(row=>getComputedStyle(row).backgroundImage!=='none')`), true);
    assert.equal(await js(page, `window.kodiff.view.getRenderedItems().every(item=>
      [...item.element.shadowRoot.querySelectorAll('[data-utility-button]')].every(button=>getComputedStyle(button).display==='none'))`), true);
    await page.screenshot({ path: `/tmp/kodiff-keys/range-${theme}.png` });
    await page.keyboard.press("c");
    const editor = page.getByRole("textbox", { name: "Comment for the agent" });
    await editor.waitFor(); await page.keyboard.insertText("Keyboard needle comment");
    await page.keyboard.press("Tab"); await page.waitForFunction("document.activeElement.textContent==='Cancel'", undefined, { timeout: 5000 });
    await page.keyboard.press("Tab"); await page.waitForFunction("document.activeElement.textContent.startsWith('Comment')", undefined, { timeout: 5000 });
    await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Shift+Tab");
    await page.waitForFunction("document.activeElement.tagName==='TEXTAREA'", undefined, { timeout: 5000 });
    await page.keyboard.press("Meta+Enter");
    await page.waitForFunction("document.getElementById('cursor-description').textContent.includes('Keyboard needle comment')");
    assert.equal(await js(page, `window.kodiff.view.getRenderedItems().some(item=>{
      const outer=item.element.shadowRoot.querySelector('[data-line-annotation][data-kodiff-cursor="comment"]');
      if(!outer)return false;
      const cursor=getComputedStyle(outer,'::after');
      const content=getComputedStyle(outer.querySelector('[data-annotation-content]'));
      const offsets=cursor.boxShadow.match(/-?\\d+px/g)?.map(parseFloat);
      return offsets?.join(',')==='0,1,0,0,0,-1,0,0'&&cursor.boxShadow.match(/inset/g)?.length===2
        &&Number(cursor.zIndex)>Number(content.zIndex);
    })`), true);
    await page.screenshot({ path: `/tmp/kodiff-keys/comment-${theme}.png` });
    await page.keyboard.press("e"); await editor.waitFor();
    await page.keyboard.press("Escape"); await page.getByText("Escape again discards").waitFor();
    await page.keyboard.press("x"); await page.waitForFunction("document.querySelector('.discard-warning').textContent===''");
    await page.keyboard.press("Escape"); await page.keyboard.press("Escape");
    await editor.waitFor({ state: "detached" });
    await page.keyboard.press("Delete"); await page.getByRole("status").filter({ hasText: "Comment deleted" }).waitFor();
    await page.keyboard.press("u"); await page.locator(".comment-band").waitFor();
    await page.keyboard.press("]"); await page.keyboard.press("?");
    await page.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor();
    assert.equal(await js(page, `(()=>{const card=document.querySelector('.keys-card');
      return card.scrollHeight<=card.clientHeight&&getComputedStyle(card).outlineStyle==='none'})()`), true);
    await page.screenshot({ path: `/tmp/kodiff-keys/keys-${theme}.png` });
    await page.keyboard.press("Tab"); await page.waitForFunction("document.activeElement.getAttribute('aria-label')==='Close'", undefined, { timeout: 5000 });
    await page.keyboard.press("Escape"); await page.waitForFunction("document.activeElement.id==='diff'", undefined, { timeout: 5000 });
    await page.keyboard.press("Tab"); assert.equal(await page.getByRole("textbox", { name: "Filter files" }).evaluate(node => node === node.ownerDocument.activeElement), true);
    await page.keyboard.insertText("main.rs"); await page.keyboard.press("ArrowDown");
    await page.waitForFunction("document.getElementById('tree').contains(document.activeElement)", undefined, { timeout: 5000 });
    await page.keyboard.press("Enter");
    await page.waitForFunction("document.getElementById('cursor-description').textContent.includes('main.rs, file header')");
    await page.keyboard.press("C"); await editor.waitFor(); await page.keyboard.insertText("File needle comment"); await page.keyboard.press("Meta+Enter");
    await page.waitForFunction("document.getElementById('cursor-description').textContent.includes('comment on file, File needle comment')");
    assert.deepEqual(await find(page, "needle"), { index: 1, count: 2, loading: false });
    assert.deepEqual(await js(page, "window.__koFind('needle',false)"), { index: 2, count: 2, loading: false });
    assert.deepEqual(await js(page, "window.__koFind('needle',false)"), { index: 1, count: 2, loading: false });
    assert.deepEqual(await js(page, "window.__koFind('needle',true)"), { index: 2, count: 2, loading: false });
    assert.deepEqual(await js(page, "(()=>{const pending=window.__koFind('needle',false);window.__koFindCancel();return pending})()"), { cancelled: true });
    await page.keyboard.press("/"); await page.keyboard.press("Escape"); assert.equal(await page.getByRole("textbox", { name: "Filter files" }).inputValue(), "");
    await page.keyboard.press("t"); await page.keyboard.press("Escape"); await page.waitForFunction("document.activeElement.id==='diff'", undefined, { timeout: 5000 });
    await page.setViewportSize({ width: 500, height: 600 }); await page.waitForFunction("document.body.classList.contains('compact')");
    await page.keyboard.press("/"); await page.waitForFunction("document.getElementById('tree-dialog').open", undefined, { timeout: 5000 });
    await page.keyboard.press("Escape"); await page.keyboard.press("t"); await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1100, height: 820 }); await page.waitForFunction("!document.body.classList.contains('compact')");
    await page.keyboard.press("s");
    await page.waitForFunction(`window.kodiff.view.getRenderedItems().some(item=>item.element.shadowRoot.querySelector('[data-unified]'))`);
    const code = await find(page, "Request");
    assert.equal(code.count > 0, true); assert.equal(code.index, 1);
    await js(page, "window.__koFindCancel()");
    await page.locator('file-tree-container').locator('[data-item-path="ko_server/src/router.rs"]').click();
    await page.locator('#diff').focus(); await page.keyboard.press("Enter");
    await page.waitForFunction("document.querySelector('.fh[data-file=\"4\"] .fold').getAttribute('aria-expanded')==='false'");
    await page.keyboard.press("Enter");
    await page.waitForFunction("document.querySelector('.fh[data-file=\"4\"] .fold').getAttribute('aria-expanded')==='true'");
    await page.keyboard.press("j"); await page.waitForFunction("document.getElementById('cursor-description').textContent.includes('unchanged lines')");
    await page.keyboard.press("Enter");
    await page.waitForFunction(`window.kodiff.view.getRenderedItems().some(item=>item.id==='4'
      &&item.element.shadowRoot.querySelector('[data-column-number][data-line-type="context-expanded"]'))`);
    await page.keyboard.press("j");
    await page.waitForFunction(`(()=>{const text=document.getElementById('cursor-description').textContent;
      return text.includes('unchanged')&&!text.includes('unchanged lines')})()`);
    await page.keyboard.press("G");
    await page.locator('file-tree-container').locator('[data-item-path="ko_server/src/router.rs"]').click();
    await page.locator('#diff').focus(); await page.keyboard.press("j");
    await page.waitForFunction("document.getElementById('cursor-description').textContent.includes('unchanged lines')");
    assert.equal(await js(page, "document.getElementById('toast').textContent"), "");
    let quit = false;
    await routeRpc(page, "quit", route => { quit = true; return route.fulfill({ status: 204 }); });
    const response = page.waitForResponse(rpcRoute("quit"));
    await page.keyboard.press("q");
    await page.getByRole("status").filter({ hasText: "comments are not sent" }).waitFor();
    await page.keyboard.press("q"); await response; assert.equal(quit, true);
    process.stdout.write(`PASS keyboard cursor range composer tree filter focus card ${theme}\n`);
    await page.close();
  }
  assert.deepEqual(errors, []);
} finally { await run.close(); }
