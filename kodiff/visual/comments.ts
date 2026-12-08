import assert from "node:assert/strict";
import { harness, ready } from "./harness.ts";
import type { Page } from "playwright";
import type { Place } from "../review.ts";
import { js } from "../../koa/visual/capture.ts";

const run = await harness();
const errors: string[] = [];
const warnings: string[] = [];
async function until(page: Page, predicate: string) {
  await page.waitForFunction(predicate, undefined, { timeout: 5000 });
}
async function saved(page: Page, count: number) {
  await page.waitForFunction(async count => JSON.parse(await fetch("/state").then(response => response.text())).review.comments.length === count, count);
}
async function seam(page: Page) {
  const borders = await js<{ gutter: number[]; composer: number[] }>(page, "(()=>{const g=window.kodiff.view.getRenderedItems().flatMap(i=>[...i.element.shadowRoot.querySelectorAll('[data-kodiff-composer]')])[0],c=document.querySelector('.composer');const box=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return [r.y,r.bottom,parseFloat(s.borderTopWidth),parseFloat(s.borderBottomWidth)]};return {gutter:box(g),composer:box(c)}})()");
  assert.deepEqual(borders.gutter, borders.composer);
  assert.deepEqual(borders.gutter.slice(2), [0, 0]);
}
async function submitPlace(page: Page, expected: Place) {
  const textarea = page.getByRole("textbox", { name: "Comment for the agent" });
  await textarea.fill("Selection check"); await textarea.press("Meta+Enter"); await saved(page, 2);
  assert.deepEqual(await js<Place>(page, "fetch('/state').then(r=>r.json()).then(s=>s.review.comments.at(-1).place)"), expected);
  await page.locator('.comment-band').filter({hasText:'Selection check'}).waitFor();
  const row=await js<number[]>(page,"(()=>{const band=[...document.querySelectorAll('.comment-band')].find(band=>band.querySelector('.comment-text').textContent==='Selection check');return ['.comment-text','.comment-controls'].map(selector=>band.querySelector(selector).getBoundingClientRect().top)})()");
  assert.equal(row[0],row[1],'comment controls share the first text row at 1100');
  await page.locator(".comment-band").filter({ hasText: "Selection check" }).getByRole("button", { name: "Delete", exact: true }).click();
  await saved(page, 1);
  await page.locator(".comment-band").filter({ hasText: "Selection check" }).waitFor({ state: "detached" });
}
try {
  const page = await run.browser.newPage({ viewport: { width: 1100, height: 820 } });
  page.on("console", message => { if (message.type() === "warning") warnings.push(message.text()); });
  page.on("pageerror", error => { if (!error.message.includes("ResizeObserver loop")) errors.push(error.message); });
  await page.goto(run.url); await ready(page);
  await until(page, "window.kodiff.view.getRenderedItems().some(item=>item.element.shadowRoot?.querySelector('[data-column-number]'))");
  const root = "window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='src/block.ts')?.element.shadowRoot";
  await js(page, "window.kodiff.view.scrollTo({type:'item',id:window.kodiff.items.find(item=>item.fileDiff.name==='src/block.ts').id,align:'start'})");
  await until(page, `${root}?.querySelector('[data-column-number="50"][data-line-type="change-addition"]')!=null`);
  await js(page, `(()=>{const k=window.kodiff;k.scrollTrace=[];const scroll=k.view.scrollTo.bind(k.view);k.view.scrollTo=target=>{k.scrollTrace.push({target,scroll:k.view.getScrollTop(),mounted:k.view.getRenderedItems().map(i=>({id:i.id,name:i.item.fileDiff.name,y:i.element.getBoundingClientRect().y}))});return scroll(target)}})()`);
  const line = page.locator('[data-column-number="50"][data-line-type="change-addition"]');
  await line.hover();
  await line.locator('[data-utility-button]').click();
  const textarea = page.getByRole("textbox", { name: "Comment for the agent" });
  await textarea.fill("A line comment");
  await textarea.press("Meta+Enter"); await saved(page, 1);
  await page.locator(".comment-band").filter({ hasText: "A line comment" }).waitFor();
  process.stdout.write("PASS comments line plus and submit\n");
  for (const style of ["split", "stacked"] as const) {
    if (style === "stacked") { await page.getByRole("button", { name: "Stacked", exact: true }).click(); await until(page, `${root}.querySelector('[data-unified]')!=null`); }
    try { await until(page, `${root}.querySelector('[data-column-number="50"][data-line-type="change-addition"]')!=null`); }
    catch (error) {
      const diagnostics = await js(page, `({style:${JSON.stringify(style)},scroll:window.kodiff.view.getScrollTop(),hostScroll:document.getElementById('diff').scrollTop,cursor:document.getElementById('cursor-description').textContent,mounted:window.kodiff.view.getRenderedItems().map(i=>({id:i.id,name:i.item.fileDiff.name,y:i.element.getBoundingClientRect().y})),rows:[...${root}?.querySelectorAll('[data-column-number],[data-line]')??[]].map(n=>({tag:n.hasAttribute('data-line')?'line':'number',number:n.dataset.columnNumber??n.dataset.line,type:n.dataset.lineType,y:n.getBoundingClientRect().y,height:n.getBoundingClientRect().height})),bands:[...document.querySelectorAll('.comment-band')].map(n=>({text:n.textContent,box:n.getBoundingClientRect().toJSON()}))})`);
      throw Error(`${String(error)}; warnings: ${JSON.stringify(warnings)}; scroll trace: ${JSON.stringify(await js(page, 'window.kodiff.scrollTrace'))}; layout diagnostics: ${JSON.stringify(diagnostics)}`);
    }
    const bars = await js<{ number: number[]; band: number[] }>(page, `(()=>{const number=${root}.querySelector('[data-column-number="50"][data-line-type="change-addition"]'),gap=number.nextElementSibling;return {number:[number.getBoundingClientRect().x,...getComputedStyle(number).boxShadow.match(/-?\\d+px/g).map(parseFloat)],band:[gap.getBoundingClientRect().x,...getComputedStyle(gap).boxShadow.match(/-?\\d+px/g).map(parseFloat)]}})()`);
    assert.equal(bars.number[0], bars.band[0]); assert.ok(bars.number.includes(2)); assert.deepEqual(bars.number, bars.band);
  }
  assert.deepEqual(warnings, [], "no unresolved scroll targets during the layout switch");
  process.stdout.write("PASS comments production bars split and stacked\n");
  for (const style of ["stacked", "split"] as const) {
    await page.getByRole("button", { name: style === "split" ? "Split" : "Stacked", exact: true }).click();
    await until(page, `${root}.querySelector('${style === "split" ? "[data-additions]" : "[data-unified]"}')!=null`);
    const old = page.locator('[data-column-number="50"][data-line-type="change-deletion"]');
    await old.hover();
    assert.equal(await page.locator('[data-utility-button]:visible').count(),1,'only the hovered row shows a utility button');
    await old.locator('[data-utility-button]').click();
    await page.locator(".composer-label").filter({ hasText: "Line 50" }).waitFor();
    if (style === "stacked") {
      assert.deepEqual(await js<boolean[]>(page, `[...${root}.querySelectorAll('[data-line="50"][data-line-type="change-addition"],[data-line="50"][data-line-type="change-deletion"]')].map(row=>row.hasAttribute('data-kodiff-draft'))`), [true, false]);
    }
    await seam(page);
    await submitPlace(page, { type: "lines", side: "old", first: 50, last: 50 });
    if (style === "stacked") {
      await page.locator('[data-column-number="50"][data-line-type="change-addition"]').hover();
      await page.locator('[data-column-number="50"][data-line-type="change-addition"] [data-utility-button]').click();
      await textarea.waitFor();
      assert.deepEqual(await js<boolean[]>(page, `[...${root}.querySelectorAll('[data-line="50"][data-line-type="change-addition"],[data-line="50"][data-line-type="change-deletion"]')].map(row=>row.hasAttribute('data-kodiff-draft'))`), [false, true]);
      await textarea.press("Escape");
    }
  }
  const a = await page.locator('[data-column-number="50"][data-line-type="change-addition"]').boundingBox();
  const b = await page.locator('[data-column-number="52"][data-line-type="change-addition"]').boundingBox();
  if (!a || !b) throw Error("Missing range numbers");
  await page.mouse.move(a.x + 8, a.y + 8); await page.mouse.down(); await page.mouse.move(b.x + 8, b.y + 8, { steps: 4 }); await page.mouse.up();
  await page.locator(".composer-label").filter({ hasText: "Lines 50–52" }).waitFor(); await textarea.press("Escape");
  await page.locator('[data-column-number="50"][data-line-type="change-addition"]').click();
  await page.locator('[data-column-number="52"][data-line-type="change-addition"]').click({ modifiers: ["Shift"] });
  await page.locator(".composer-label").filter({ hasText: "Lines 50–52" }).waitFor(); await textarea.press("Escape");
  const crossOld = await page.locator('[data-column-number="50"][data-line-type="change-deletion"]').boundingBox();
  const crossNew = await page.locator('[data-column-number="52"][data-line-type="change-addition"]').boundingBox();
  if (!crossOld || !crossNew) throw Error("Missing cross-side numbers");
  await page.mouse.move(crossOld.x + 8, crossOld.y + 8); await page.mouse.down(); await page.mouse.move(crossNew.x + 8, crossNew.y + 8, { steps: 4 }); await page.mouse.up();
  await submitPlace(page, { type: "lines", side: "old", first: 50, last: 52 });
  await js(page, "window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='src/block.ts').instance.expandHunk(1,'up',5)");
  await until(page, `${root}.querySelector('[data-additions] [data-column-number="60"][data-line-type="context-expanded"]')!=null && ${root}.querySelector('[data-column-number="50"][data-line-type="change-addition"]')!=null`);
  const start = await page.locator('[data-column-number="50"][data-line-type="change-addition"]').boundingBox();
  const outside = await page.locator('[data-additions] [data-column-number="60"][data-line-type="context-expanded"]').boundingBox();
  if (!start || !outside) throw Error("Missing hunk boundary numbers");
  await page.mouse.move(start.x + 8, start.y + 8); await page.mouse.down(); await page.mouse.move(outside.x + 8, outside.y + 8, { steps: 4 }); await page.mouse.up();
  await submitPlace(page, { type: "lines", side: "new", first: 50, last: 57 });
  process.stdout.write("PASS comments old-side places cross-side drag hunk cut and shift-click\n");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await textarea.fill("A long edit\nwith three lines\nand a fourth line");
  assert.equal(await textarea.evaluate(node => node.scrollHeight <= node.clientHeight), true);
  await textarea.fill("Edited comment");
  await textarea.press("Escape"); await page.getByText("Escape again discards").waitFor();
  await textarea.press("x"); await textarea.press("Meta+Enter");
  await page.getByText("Edited commentx", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Delete", exact: true }).click(); await saved(page, 0);
  await page.getByRole("button", { name: "Undo", exact: true }).click(); await saved(page, 1);
  await page.clock.install();
  await page.getByRole("button", { name: "Delete", exact: true }).click(); await saved(page, 0);
  await page.clock.fastForward(5000);
  await until(page, "!document.getElementById('toast').textContent");
  process.stdout.write("PASS comments edit discard delete undo expiry\n");
  await page.getByRole("button", { name: "Comment on file", exact: true }).first().click();
  await textarea.fill("File comment");
  await seam(page);
  const second = await run.browser.newPage({ viewport: { width: 1100, height: 820 } });
  await second.goto(run.url); await ready(second);
  await second.getByRole("button", { name: "Stacked", exact: true }).click();
  await until(page, "document.querySelector('[data-layout=stacked]').getAttribute('aria-pressed')==='true' && document.querySelector('textarea')?.value==='File comment'");
  await textarea.press("Meta+Enter"); await saved(page, 1);
  const fileIndex = await js<number>(page, "fetch('/state').then(r=>r.json()).then(s=>s.review.comments[0].file)");
  await until(second, "window.kodiff.items.some(item=>item.annotations?.some(a=>a.metadata.content.type==='comment'&&a.metadata.content.comment.text==='File comment'))");
  await js(second, `window.kodiff.view.scrollTo({type:'item',id:'${fileIndex}',align:'start'})`);
  await second.getByText("File comment", { exact: true }).waitFor();
  await page.reload(); await ready(page);
  await js(page, `window.kodiff.view.scrollTo({type:'item',id:'${fileIndex}',align:'start'})`);
  await page.getByText("File comment", { exact: true }).waitFor();
  process.stdout.write("PASS comments file two pages reload draft\n");
  const header = page.locator(`.fh[data-file="${fileIndex}"]`);
  await header.getByRole("checkbox").check();
  await until(page, `window.kodiff.items[${fileIndex}].collapsed===true`);
  await js(page, `window.kodiff.view.scrollTo({type:'item',id:'${fileIndex}',align:'start'})`);
  await header.locator('.fold').click();
  assert.equal(await header.getByRole("checkbox").isChecked(), true);
  await page.getByText(/· 1 viewed/).waitFor();
  const viewedFile = await js<number>(page, "fetch('/state').then(r=>r.json()).then(s=>s.review.viewed[0])");
  await js(page, `window.kodiff.tree.scrollToPath(window.kodiff.files[${viewedFile}].path)`);
  await until(page, `document.querySelector('file-tree-container').shadowRoot.querySelector('[data-item-path='+JSON.stringify(window.kodiff.files[${viewedFile}].path)+'] [data-item-section=content]')!=null`);
  const opacity = await js<string>(page, `(()=>{const path=window.kodiff.files[${viewedFile}].path;return getComputedStyle(document.querySelector('file-tree-container').shadowRoot.querySelector('[data-item-path='+JSON.stringify(path)+'] [data-item-section=content]')).opacity})()`);
  assert.equal(opacity, "0.5");
  const check = await js<string>(page, `(()=>{const path=window.kodiff.files[${viewedFile}].path;return getComputedStyle(document.querySelector('file-tree-container').shadowRoot.querySelector('[data-item-path='+JSON.stringify(path)+'] [data-item-section=decoration]'),'::before').content})()`);
  assert.equal(check, '"✓ "');
  process.stdout.write("PASS comments viewed folds manual reopen totals tree\n");
  await page.getByRole("button", { name: "Stacked", exact: true }).click();
  await js(page, "window.kodiff.view.scrollTo({type:'item',id:window.kodiff.items.find(item=>item.fileDiff.name==='src/block.ts').id,align:'start'})");
  await until(page, `${root}?.querySelector('[data-unified]')!=null`);
  await js(page, `fetch('/state').then(r=>r.json()).then(s=>fetch('/review',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision:s.revision,review:{...s.review,comments:[...s.review.comments,{id:'old-context',file:window.kodiff.files.find(f=>f.path==='src/block.ts').index,place:{type:'lines',side:'old',first:53,last:53},text:'Old context'}]}})}))`);
  await until(page, `${root}.querySelector('[data-column-number="55"][data-kodiff-comment]')!=null`);
  await js(page, "window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='src/block.ts').instance.expandHunk(0,'up',5)");
  await until(page, `${root}.querySelector('[data-column-number="1"]')!=null`);
  await page.locator('[data-column-number="1"][data-line-type="context-expanded"]').hover();
  await page.locator('[data-unified] [data-utility-button]').first().click();
  await textarea.fill("Expanded context"); await textarea.press("Meta+Enter"); await saved(page, 3);
  process.stdout.write("PASS comments old context bars and shown gap comments\n");
  await second.route("**/events", route => route.fulfill({ contentType: "text/event-stream", body: "" }));
  await second.reload(); await ready(second);
  const oldRevision = await js<number>(page, "fetch('/state').then(r=>r.json()).then(s=>s.revision)");
  await page.getByRole("button", { name: "Split", exact: true }).click();
  await until(page, "document.querySelector('[data-layout=split]').getAttribute('aria-pressed')==='true'");
  const conflict = second.waitForResponse(response => response.url().endsWith("/review"));
  await second.getByRole("button", { name: "Stacked", exact: true }).click();
  assert.equal((await conflict).status(), 409);
  await until(second, "document.querySelector('[data-layout=split]').getAttribute('aria-pressed')==='true'");
  assert.equal(await js<number>(page, "fetch('/state').then(r=>r.json()).then(s=>s.revision)"), oldRevision + 1);
  process.stdout.write("PASS comments stale page takes 409 without replay\n");
  await second.unroute("**/events"); await second.reload(); await ready(second);
  await js(second, `window.kodiff.view.scrollTo({type:'item',id:'${fileIndex}',align:'start'})`);
  await until(second, `${root}!=null`);
  await js(second, "window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='src/block.ts').instance.expandHunk(0,'up',5)");
  await second.locator(".comment-band").filter({ hasText: "Expanded context" }).waitFor();
  await page.locator(".comment-band").filter({ hasText: "Expanded context" }).getByRole("button", { name: "Edit", exact: true }).click();
  await textarea.fill("Keep this local draft");
  await js(page, "document.querySelector('.composer textarea').setSelectionRange(3,8)");
  await second.getByRole("button", { name: "Stacked", exact: true }).click();
  await until(page, "document.querySelector('[data-layout=stacked]').getAttribute('aria-pressed')==='true'");
  assert.deepEqual(await js<(string | number | boolean)[]>(page, "(()=>{const t=document.querySelector('.composer textarea');return [document.activeElement===t,t.value,t.selectionStart,t.selectionEnd]})()"), [true, "Keep this local draft", 3, 8]);
  await page.getByRole("textbox", { name: "Filter files" }).focus();
  await second.locator(".comment-band").filter({ hasText: "Expanded context" }).getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByText("This comment was deleted in another page", { exact: true }).waitFor();
  assert.equal(await textarea.inputValue(), "Keep this local draft");
  assert.equal(await page.locator(".composer .primary").isDisabled(), true);
  assert.equal(await js<boolean>(page, "document.activeElement===document.getElementById('filter')"), true);
  process.stdout.write("PASS comments focus caret filter and remotely deleted edit\n");
  assert.deepEqual(errors, []);
} finally { await run.close(); }
