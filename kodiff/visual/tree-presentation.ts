import assert from "node:assert/strict";
import { harness, routeInput, ready } from "./harness.ts";
import { js } from "../../koa/visual/capture.ts";
import { initial } from "../review.ts";

const run = await harness();
try {
  const navigation = await run.browser.newPage({ viewport: { width: 1100, height: 820 } });
  const navigationPatch = Array.from({ length: 10 }, (_, index) => {
    const name = `file-${index}.txt`;
    const count = index === 9 ? 2 : 18;
    return `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1,${count} +1,${count} @@\n${"-old\n".repeat(count)}${"+new\n".repeat(count)}`;
  }).join("");
  await routeInput(navigation, { type: "diff", source: { type: "stdin" } }, navigationPatch);
  await navigation.goto(run.url); await ready(navigation);
  const settleNavigation = () => navigation.evaluate(`new Promise((resolve, reject) => {
    const deadline = performance.now() + 5000;
    const host = document.getElementById("diff");
    let previous = "", stable = 0;
    function frame() {
      if (performance.now() > deadline) { reject(new Error("tree navigation did not settle")); return; }
      const current = [host.scrollTop, host.scrollHeight, document.getElementById("cursor-description").textContent].join(":");
      stable = current === previous ? stable + 1 : 0;
      previous = current;
      if (stable === 3) resolve(); else requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  })`);
  const treeRow = (index: number) => navigation.locator(`file-tree-container [data-item-path="file-${index}.txt"]`);
  await settleNavigation();
  assert.equal(await treeRow(0).getAttribute('data-item-selected'), 'true', 'the first file is current on load');
  const alignment = () => js<{ offset: number; top: number; maximum: number }>(navigation, `(()=>{
    const host=document.getElementById('diff'), name=document.getElementById('cursor-description').textContent.split(',')[0],
      index=Number(name.match(/file-(\\d+)/)?.[1]);
    const row=window.kodiff.view.getRenderedItems().find(item=>item.id===String(index)).element.querySelector('.file-header-row'),
      edge=document.getElementById('diff-head').getBoundingClientRect().bottom;
    return {offset:row.getBoundingClientRect().bottom-edge,top:host.scrollTop,maximum:host.scrollHeight-host.clientHeight};
  })()`);
  for (const [index, action] of [[1, "click"], [6, "return"], [3, "space"], [0, "filter"], [9, "floating"]] as const) {
    if (action === "click") {
      assert.ok((await js<number>(navigation, "window.kodiff.view.getScrollTargetRect({type:'item',id:'1'}).top")) < 700, "the next header is already visible below the top");
      await treeRow(index).click();
    } else if (action === "return" || action === "space") {
      await treeRow(index).focus(); await navigation.keyboard.press(action === "return" ? "Enter" : "Space");
    } else if (action === "filter") {
      await navigation.getByRole("textbox", { name: "Filter files" }).fill(`file-${index}.txt`);
      await navigation.keyboard.press("Enter");
    } else {
      await navigation.getByRole("textbox", { name: "Filter files" }).fill("");
      await navigation.locator("#diff").focus(); await navigation.keyboard.press("T");
      await navigation.keyboard.press("t");
      await navigation.locator("#tree-dialog").waitFor({ state: "visible" });
      await treeRow(index).click();
      await navigation.locator("#tree-dialog").waitFor({ state: "hidden" });
    }
    await settleNavigation();
    assert.equal(await navigation.locator("#cursor-description").textContent(), `file-${index}.txt, file header`);
    const result = await alignment();
    if (index === 9) {
      assert.equal(result.top, result.maximum, "last file clamps at the maximum scroll");
      assert.ok(result.offset > 0, "the short last file cannot reach the top");
    } else {
      assert.equal(result.offset, 0, `${action}: the file's row ends at the head's bottom`);
      assert.equal(await navigation.locator('#diff-head .fh').getAttribute('data-file'), String(index));
    }
    if (action === 'click') {
      await navigation.locator('#diff').evaluate(node => { node.scrollTop = 0; });
      await settleNavigation();
      assert.equal(await treeRow(0).getAttribute('data-item-selected'), 'true', 'the first file is current after scrolling to the top');
    }
  }
  await navigation.locator("#diff").focus(); await navigation.keyboard.press("T");
  await navigation.waitForFunction("document.body.dataset.tree==='column'");
  await treeRow(0).click(); await settleNavigation();
  await navigation.locator("#diff").focus();
  await navigation.keyboard.press("J"); await settleNavigation();
  assert.equal(await navigation.locator("#cursor-description").textContent(), "file-1.txt, file header");
  const fileMotion = await alignment();
  assert.ok(fileMotion.offset > 0, "J retains its keyboard margin instead of top alignment");
  const beforeLine = fileMotion.top;
  await navigation.keyboard.press("j"); await settleNavigation();
  assert.match(await navigation.locator("#cursor-description").textContent() ?? "", /^new, 1,/);
  const lineMotion = await js<{ offset: number; top: number; height: number }>(navigation, `(()=>{
    const host=document.getElementById('diff'), row=window.kodiff.view.getRenderedItems().flatMap(item=>[...item.element.shadowRoot.querySelectorAll('[data-line][data-kodiff-cursor]')])[0],box=row.getBoundingClientRect();
    return {offset:box.top-document.getElementById('diff-head').getBoundingClientRect().bottom,top:host.scrollTop,height:box.height};
  })()`);
  assert.ok(lineMotion.offset > 4 * lineMotion.height, "j does not top-align a visible row");
  assert.ok(lineMotion.top >= beforeLine && lineMotion.top - beforeLine <= 2 * lineMotion.height, "j scrolls only far enough to restore its margin");
  process.stdout.write("PASS tree choices align headers and preserve J/j margins\n");
  await navigation.close();
  const page = await run.browser.newPage({ viewport: { width: 1100, height: 820 } });
  const patch = `diff --git a/wrap.js b/wrap.js\n--- a/wrap.js\n+++ b/wrap.js\n@@ -1,100 +1,100 @@\n${Array.from({ length: 100 }, (_, row) => `-${row < 50 ? "wide word ".repeat(12) : "old"}`).join("\n")}\n${Array.from({ length: 100 }, (_, row) => `+${row < 50 ? "wide word ".repeat(12) : "new"}`).join("\n")}\n`;
  await routeInput(page, { type: "diff", source: { type: "stdin" } }, patch);
  await page.addInitScript("window.ko={}");
  await page.goto(run.url); await ready(page);
  const filter = page.getByRole("textbox", { name: "Filter files" });
  await filter.focus();
  assert.equal(await js(page, "getComputedStyle(document.activeElement).outlineStyle"), "none", "filter uses the library focus mark");
  for (const key of ["t", "T", "q", "?"]) await page.keyboard.press(key);
  assert.equal(await filter.inputValue(), "tTq?", "filter letters stay text through island renders");
  assert.equal(await js(page, "document.body.dataset.tree"), "column");
  const filteredPaths = () => js<string[]>(page, "[...document.querySelector('file-tree-container').shadowRoot.querySelectorAll('[data-item-type=file]')].map(node=>node.dataset.itemPath)");
  assert.equal(await filter.evaluate(node => node === node.ownerDocument.activeElement), true);
  await page.keyboard.press("Meta+A");
  await page.keyboard.type("wap.js");
  await filter.evaluate(node => node.setSelectionRange(1, 1));
  await page.evaluate("window.dispatchEvent(new Event('ko-theme'))");
  assert.deepEqual(await filter.evaluate(node => [node.value, node.selectionStart, node.selectionEnd, node === node.ownerDocument.activeElement]), ["wap.js", 1, 1, true]);
  await page.keyboard.press("r");
  await page.evaluate("window.dispatchEvent(new Event('ko-theme'))");
  assert.deepEqual(await filter.evaluate(node => [node.value, node.selectionStart, node.selectionEnd, node === node.ownerDocument.activeElement]), ["wrap.js", 2, 2, true]);
  await page.waitForFunction("document.querySelector('file-tree-container').shadowRoot.querySelector('[data-item-path=\"wrap.js\"]')");
  assert.equal(await js(page, "window.kodiff.tree.getSearchValue()"), "wrap.js");
  assert.deepEqual(await filteredPaths(), ["wrap.js"]);
  await page.keyboard.press("Escape");
  assert.equal(await filter.inputValue(), "");
  await page.locator("#diff").focus();
  await page.keyboard.press("C");
  await page.getByRole("textbox", { name: "Comment for the agent" }).waitFor();
  await page.evaluate("document.getElementById('diff').scrollTop=600");
  await page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
  const cancelRow = await js<{ line: string; y: number }>(page, "(()=>{const n=window.kodiff.view.getRenderedItems()[0].element.shadowRoot.querySelector('[data-line]');return {line:n.dataset.line,y:n.getBoundingClientRect().top}})()");
  await page.locator("#diff").focus();
  await page.keyboard.press("Escape");
  await page.locator(".composer").waitFor({ state: "detached" });
  await page.evaluate("new Promise(requestAnimationFrame)");
  const cancelY = await js<number>(page, `window.kodiff.view.getRenderedItems()[0].element.shadowRoot.querySelector('[data-line="${cancelRow.line}"]').getBoundingClientRect().top`);
  assert.ok(Math.abs(cancelY - cancelRow.y) <= 1, `Escape keeps row y ${cancelRow.y} -> ${cancelY}`);
  for (const down of [2, 60]) for (const kind of ["file", "line", "range"]) for (const cancel of ["mouse", "keyboard"]) {
    await page.keyboard.press("g");
    for (let row = 0; row < down; row++) await page.keyboard.press("j");
    if (kind === "range") { await page.keyboard.press("V"); await page.keyboard.press("j"); }
    await page.keyboard.press(kind === "file" ? "C" : "c");
    await page.getByRole("textbox", { name: "Comment for the agent" }).waitFor();
    await page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
    if (cancel === "mouse") await page.getByRole("button", { name: "Cancel", exact: true }).scrollIntoViewIfNeeded();
    const sample = "(()=>{const viewport=document.getElementById('diff').getBoundingClientRect();const n=[...window.kodiff.view.getRenderedItems()[0].element.shadowRoot.querySelectorAll('[data-line]')].find(n=>n.getBoundingClientRect().top>=viewport.top+30);return n?{line:n.dataset.line,y:n.getBoundingClientRect().top,scroll:document.getElementById('diff').scrollTop,preserve:document.querySelector('.composer').getBoundingClientRect().top<viewport.top}:null})()";
    await page.evaluate(`window.cancelRow=${sample}`);
    if (cancel === "mouse") {
      await page.evaluate(`document.addEventListener('pointerdown',()=>{window.cancelRow=${sample}},{once:true,capture:true})`);
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
    }
    else await page.keyboard.press("Escape");
    await page.locator(".composer").waitFor({ state: "detached" });
    await page.evaluate("new Promise(requestAnimationFrame)");
    const position = await js<{ before: number; after: number } | null>(page, "(()=>{const r=window.cancelRow;if(!r)return null;const n=window.kodiff.view.getRenderedItems()[0].element.shadowRoot.querySelector('[data-line=\"'+r.line+'\"]');return {before:r.preserve?r.y:r.scroll,after:r.preserve?n.getBoundingClientRect().top:document.getElementById('diff').scrollTop}})()");
    assert.ok(position && Math.abs(position.after - position.before) <= 1, `${kind} ${cancel} at ${down} keeps row: ${JSON.stringify(position)}`);
  }
  await page.keyboard.press("g");
  for (let row = 0; row < 60; row++) await page.keyboard.press("j");
  const y = () => js<number>(page, "window.kodiff.view.getRenderedItems()[0].element.shadowRoot.querySelector('[data-line][data-kodiff-cursor]').getBoundingClientRect().top");
  const before = await y();
  await page.setViewportSize({ width: 540, height: 820 });
  await page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))");
  await page.waitForFunction("window.kodiff.view.getRenderedItems().some(item=>item.element.shadowRoot.querySelector('[data-line][data-kodiff-cursor]'))").catch(async error => { console.log(JSON.stringify(await js(page, "({scroll:document.getElementById('diff').scrollTop,cursor:document.getElementById('cursor-description').textContent,items:window.kodiff.view.getRenderedItems().map(item=>({id:item.id,top:item.element.getBoundingClientRect().top,lines:[...item.element.shadowRoot.querySelectorAll('[data-line]')].map(line=>line.dataset.line)}))})"))); throw error; });
  assert.ok(Math.abs(await y() - before) <= 1, `wrapped cursor y after forced hiding: ${before} -> ${await y()}`);
  await page.setViewportSize({ width: 1100, height: 820 });
  await page.waitForFunction("document.getElementById('sidebar').getBoundingClientRect().width>0");
  await page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))");
  const wide = await y();
  await page.keyboard.press("T");
  await page.waitForFunction("document.body.dataset.tree==='hidden-closed'");
  await page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))");
  assert.ok(Math.abs(await y() - wide) <= 1, `T keeps the wrapped cursor y: ${wide} -> ${await y()}`);
  await page.keyboard.press("t");
  await page.locator("#tree-dialog").waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await page.waitForFunction("document.activeElement.id==='diff'", undefined, { timeout: 5000 });
  await page.getByRole("button", { name: "Open the tree" }).click();
  await page.getByRole("button", { name: /the tree column/ }).click();
  await page.waitForFunction("document.body.dataset.tree==='column'");
  await page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))");
  assert.ok(Math.abs(await y() - wide) <= 1, `arrow restores the column without moving the cursor: ${wide} -> ${await y()}`);
  await page.setViewportSize({ width: 900, height: 820 });
  await page.waitForFunction("document.body.dataset.tree==='hidden-closed'");
  await page.keyboard.press("T");
  await page.keyboard.press("t");
  assert.equal(await page.getByRole("button", { name: /the tree column/ }).isVisible(), false, "forced split hiding has no arrow");
  await page.keyboard.press("s");
  await page.waitForFunction("document.body.dataset.tree==='column'");
  assert.equal(await page.locator("#tree-dialog").isVisible(), false, "a returning column closes the floating tree");
  await page.setViewportSize({ width: 760, height: 820 });
  await page.waitForFunction("document.body.dataset.tree==='column'");
  await page.keyboard.press("s");
  await page.waitForFunction("document.body.dataset.tree==='hidden-closed'");
  await page.keyboard.press("/");
  assert.equal(await filter.evaluate(node => node === node.ownerDocument.activeElement), true);
  await page.keyboard.press("Escape");
  await page.keyboard.press("t");
  await page.mouse.click(700, 400);
  assert.equal(await page.locator("#tree-dialog").isVisible(), false);
  assert.equal(await js(page, "document.activeElement.id"), "diff");
  await page.keyboard.press("C");
  const editor = page.getByRole("textbox", { name: "Comment for the agent" });
  await editor.fill("Expiry check");
  assert.equal(await page.getByRole("button", { name: "Open the tree" }).isDisabled(), true);
  await page.keyboard.press("t");
  assert.equal(await editor.inputValue(), "Expiry checkt", "t stays text while the hidden tree button is disabled");
  assert.equal(await js(page, "document.activeElement===document.querySelector('.composer textarea')"), true);
  await page.keyboard.press("Meta+Enter");
  await page.locator(".comment-band").filter({ hasText: "Expiry checkt" }).waitFor();
  await page.locator('.comment-band').filter({ hasText: "Expiry checkt" }).getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Undo", exact: true }).waitFor();
  assert.equal(await js(page, "document.getElementById('toast').closest('button')"), null, "surface toast stays outside the tree button");
  assert.equal(await js(page, "[document.getElementById('tree-surface'),document.getElementById('tree-dialog')].every(node=>getComputedStyle(node).borderRadius==='8px')"), true, "tree surfaces have rounded corners");
  await page.getByRole("button", { name: "Open the tree" }).click();
  await page.waitForFunction("document.getElementById('toast').closest('footer')!==null", undefined, { timeout: 5000 });
  await page.getByRole("button", { name: "Choose an agent" }).focus();
  await page.keyboard.press("Tab");
  await page.waitForFunction("document.activeElement.textContent==='Undo'", undefined, { timeout: 5000 });
  await page.keyboard.press("Enter");
  await page.locator(".comment-band").filter({ hasText: "Expiry checkt" }).waitFor();
  await page.keyboard.press("S");
  await page.getByRole("menu").waitFor();
  await page.setViewportSize({ width: 1100, height: 820 });
  await page.waitForFunction("document.body.dataset.tree==='column'");
  assert.equal(await page.getByRole("menu").isVisible(), false, "showing the column closes Send");
  await page.locator("#diff").focus(); await page.keyboard.press("S");
  await page.getByRole("menu").waitFor();
  await page.setViewportSize({ width: 900, height: 820 });
  await page.waitForFunction("document.body.dataset.tree==='hidden-closed'");
  assert.equal(await page.getByRole("menu").isVisible(), false, "hiding the column closes Send");
  await page.locator("#diff").focus();
  await page.clock.install();
  await page.keyboard.press("q");
  await page.locator("#toast").filter({ hasText: "not sent" }).waitFor();
  await page.clock.fastForward(3000);
  assert.equal(await page.locator("#toast").textContent(), "", "the real close warning expires with its confirmation window");
  await page.close();
  for (const size of [11, 13, 19.5]) {
    const treePage = await run.browser.newPage({ viewport: { width: 1800, height: 900 } });
    const name = "A_very_long_filename_that_must_not_cover_the_change_statistics.swift";
    const treePatch = `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1,567 +1,1234 @@\n${"-old\n".repeat(567)}${"+new\n".repeat(1234)}`;
    await routeInput(treePage, { type: "diff", source: { type: "stdin" } }, treePatch, { ...initial,
      comments: Array.from({ length: 12 }, (_, index) => ({ id: String(index), file: 0, place: { type: "file" as const }, text: "Note" })),
    });
    await treePage.goto(run.url); await ready(treePage);
    await treePage.evaluate(`document.documentElement.style.setProperty('--ko-font-size', '${size}px'); window.dispatchEvent(new Event('ko-theme'))`);
    for (const floating of [false, true]) {
      if (floating) {
        await treePage.locator("#diff").focus(); await treePage.keyboard.press("T");
        await treePage.waitForFunction("document.body.dataset.tree==='hidden-closed'");
        await treePage.keyboard.press("t");
        await treePage.locator("#tree-dialog").waitFor({ state: "visible" });
        assert.equal(await js(treePage, "document.getElementById('tree-dialog').open"), true);
      }
      const boxes = await js<{ name: number; decoration: number; width: number; content: number; right: number; row: number; gitLeft: number; gitRight: number; gitWidth: number; gitContent: number; overflow: string; nameWidth: number; nameContent: number }>(treePage, `(()=>{const row=document.querySelector('#tree').querySelector('file-tree-container').shadowRoot.querySelector('[data-item-type="file"]'),d=row.querySelector('[data-item-section="decoration"]'),n=row.querySelector('[data-item-section="content"]').firstElementChild,g=row.querySelector('[data-item-section="git"]'),truncated=[n,...n.querySelectorAll('[data-truncate-container]')].find(e=>e.scrollWidth>e.clientWidth)??n;return {name:n.getBoundingClientRect().right,decoration:d.getBoundingClientRect().left,width:d.firstElementChild.clientWidth,content:d.firstElementChild.scrollWidth,right:d.getBoundingClientRect().right,row:row.getBoundingClientRect().right,gitLeft:g.getBoundingClientRect().left,gitRight:g.getBoundingClientRect().right,gitWidth:g.clientWidth,gitContent:g.scrollWidth,overflow:getComputedStyle(truncated).textOverflow,nameWidth:truncated.clientWidth,nameContent:truncated.scrollWidth}})()`);
      assert.ok(boxes.name <= boxes.decoration + 1, `tree name overlaps decoration at ${size}: ${JSON.stringify(boxes)}`);
      assert.ok(boxes.content <= boxes.width + 1 && boxes.right <= boxes.gitLeft && boxes.gitRight <= boxes.row && boxes.gitContent <= boxes.gitWidth, `tree decoration or status clipped at ${size}: ${JSON.stringify(boxes)}`);
      assert.equal(boxes.overflow, "ellipsis");
      assert.ok(boxes.nameContent > boxes.nameWidth, `tree name must truncate at ${size}: ${JSON.stringify(boxes)}`);
    }
    await treePage.close();
  }
  process.stdout.write("PASS tree presentation and wrapped cursor anchor\n");
} finally { await run.close(); }
