import assert from "node:assert/strict";
import { readKoCalls } from "../testdata/ko.ts";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { harness, ready, mockup, source } from "./harness.ts";
import type { State } from "../records.ts";

const run = await harness();
const errors: string[] = [];
try {
  for (const colorScheme of process.argv.includes("--context") || process.argv.includes("--file-band") ? [] : ["light", "dark"] as const) {
    const page = await run.browser.newPage({ viewport: { width: 1100, height: 820 }, colorScheme });
    page.on("pageerror", error => errors.push(error.message));
    const planPath = join(run.scratch, "ko-plan.json");
    const plan = JSON.parse(await readFile(planPath, "utf8")); plan.sends = [{ type: "sent" }, { type: "refused", message: "Try later" }, { type: "sent" }, { type: "io" }];
    await writeFile(planPath, JSON.stringify(plan)); await writeFile(join(run.scratch, "ko-count"), "0");
    await page.goto(run.url); await ready(page);
    async function comment(text: string) {
      await page.evaluate(async text => {
        const state = await fetch('/state').then(async response => JSON.parse(await response.text()));
        await fetch('/review', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision: state.revision, review: { ...state.review, comments: [...state.review.comments, { id: crypto.randomUUID(), file: 0, place: { type: 'file' }, text }] } }) });
      }, text);
      await page.getByText(text, { exact: true }).waitFor();
    }
    await comment("<b>literal</b> <script>literal</script>");
    assert.equal(await page.locator(".comment-text b,.comment-text script").count(), 0);
    await page.locator('#diff').focus(); await page.keyboard.press('r');
    await page.waitForFunction("document.querySelector('#comments-button button').getAttribute('aria-pressed')==='true'", undefined, { timeout: 5000 });
    assert.equal(await page.locator('.fh').count(), 1);
    let copied = '';
    await page.evaluate("window.addEventListener('copy', event => { document.documentElement.dataset.copied = event.clipboardData?.getData('text/plain') ?? ''; })");
    await page.keyboard.press('y');
    await page.getByRole('status').filter({ hasText: 'Copied' }).waitFor();
    copied = await page.locator('html').getAttribute('data-copied') ?? '';
    assert.match(copied, /On the file:\n\n<b>literal<\/b> <script>literal<\/script>/);
    await page.keyboard.press('S'); await page.getByRole('menu').waitFor();
    const menuItems = page.getByRole('menu').getByRole('menuitem');
    assert.equal(await menuItems.count(), 5);
    for (const [agent, label, kind] of [['@kido-main', 'working', 'running'], ['@ios', 'waiting', 'waiting']]) {
      const dot = menuItems.filter({ hasText: agent }).locator(`.ko-dot.ko-dot-${kind}`);
      assert.equal(await dot.count(), 1, `${agent} has a state dot`);
      assert.equal(await dot.getAttribute('aria-label'), label);
      assert.equal(await dot.getAttribute('title'), label);
    }
    assert.equal(await menuItems.filter({ hasText: '@reviewer' }).locator('.ko-dot').count(), 0);
    await page.keyboard.press('Tab'); await page.getByRole('menu').waitFor({ state: 'hidden' });
    await page.locator('#diff').focus(); await page.keyboard.press('S'); await page.getByRole('menu').waitFor();
    const secondItem = page.getByRole('menuitem').nth(1);
    const selectedFill = await page.evaluate<string>("getComputedStyle(document.querySelector('.ko-popup button.chosen')).backgroundColor");
    await page.keyboard.press('ArrowDown');
    await page.waitForFunction("document.querySelectorAll('.ko-popup button')[1].getAttribute('aria-selected')==='true'", undefined, { timeout: 5000 });
    assert.equal(await page.evaluate("getComputedStyle(document.querySelectorAll('.ko-popup button')[1]).backgroundColor"), selectedFill);
    assert.notEqual(await page.evaluate("getComputedStyle(document.querySelectorAll('.ko-popup button')[0]).backgroundColor"), selectedFill);
    assert.equal(await secondItem.getAttribute('aria-selected'), 'true');
    await page.clock.setFixedTime(new Date(2000, 0, 1, 12));
    await page.keyboard.press('Enter');
    await page.getByRole('status').filter({ hasText: 'Sent 1 comment to @reviewer' }).waitFor();
    await page.locator('.comment-band.sent').waitFor();
    assert.equal(await page.evaluate("getComputedStyle(document.querySelector('.comment-band.sent')).opacity"), '0.7');
    const commentTime = page.locator('.comment-band.sent .comment-controls time');
    const summaryTime = page.locator('#sent-summary time');
    assert.equal(await commentTime.count(), 1, 'sent comment has a time element');
    assert.match(await commentTime.textContent() ?? '', /^\d{4} [A-Z][a-z]{2} \d{1,2} \d\d:\d\d$/);
    assert.match(await commentTime.getAttribute('datetime') ?? '', /^\d{4}-\d\d-\d\dT/);
    assert.ok(await commentTime.getAttribute('title'));
    assert.equal(await summaryTime.getAttribute('datetime'), await commentTime.getAttribute('datetime'));
    assert.equal(await summaryTime.getAttribute('title'), await commentTime.getAttribute('title'));
    assert.equal(await page.locator('#sent-summary').textContent(), `1 sent to @reviewer ${await commentTime.textContent()}`);
    await page.clock.setFixedTime(new Date());
    await page.setViewportSize({ width: 440, height: 820 });
    await page.getByRole("button", { name: "Open the tree" }).click();
    await page.locator('#sent-summary').waitFor({ state: 'visible', timeout: 5000 });
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1100, height: 820 });
    await comment('Second round');
    await page.getByRole('button', { name: 'Choose an agent' }).click();
    await page.getByRole('menuitem', { name: '@kido-main working' }).click();
    await page.getByRole('status').filter({ hasText: 'Try later' }).waitFor();
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await page.getByRole('status').filter({ hasText: 'Sent 1 comment to @kido-main' }).waitFor();
    await comment('Uncertain round');
    await page.getByRole('button', { name: 'Send to @kido-main' }).click();
    await page.getByRole('status').filter({ hasText: 'may have arrived; not resent' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Copy', exact: true }).click();
    const calls = (await readKoCalls(run.scratch)).filter(call => call.args.at(-1) === '/prompt');
    const last = calls.slice(-4).map(call => JSON.parse(call.input)); assert.equal(new Set(last.map(body => body.id)).size, 4);
    assert.equal(await readFile(join(run.scratch, 'ko-count'), 'utf8'), '4');
    await page.route('**/send', route => route.fulfill({ json: { type: 'too_large' } }));
    await page.getByRole('button', { name: 'Send to @kido-main' }).click();
    await page.getByRole('status').filter({ hasText: 'The review exceeds 1 MiB; it was not sent.' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Copy', exact: true }).click();
    await page.getByRole('status').filter({ hasText: 'Copied' }).waitFor();
    assert.equal(await readFile(join(run.scratch, 'ko-count'), 'utf8'), '4');
    await page.clock.install();
    let quits = 0;
    await page.route('**/quit', route => { quits++; return route.fulfill({ status: 204 }); });
    await page.locator('#diff').focus(); await page.keyboard.press('q');
    await page.getByRole('status').filter({ hasText: '1 comment is not sent' }).waitFor();
    await page.clock.fastForward(3001); await page.keyboard.press('q');
    assert.equal(quits, 0);
    const quit = page.waitForResponse(response => response.url().endsWith('/quit'));
    await page.keyboard.press('q'); await quit; assert.equal(quits, 1);
    process.stdout.write(`PASS review menu copy sent refused uncertain close ${colorScheme}\n`);
    await page.close();
    const state: State = await fetch(run.url + 'state').then(async response => JSON.parse(await response.text()));
    await fetch(run.url + 'review', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision: state.revision, review: { ...state.review, comments: [], agent: undefined } }) });
  }
  if (!process.argv.includes("--flows") && !process.argv.includes("--context")) {
    const state: State = JSON.parse(await fetch(run.url + 'state').then(response => response.text()));
    const comments = [
      { id: 'router-lines', file: 4, place: { type: 'lines', side: 'new', first: 115, last: 117 }, text: '`waiting` is read before the clients get their last frame. Count after the flush, or pass the list and let `stop::begin` decide.' },
      { id: 'router-file', file: 4, place: { type: 'file' }, text: 'Keep the router free of stop logic: this arm should only call `stop::begin`.' },
      { id: 'stop', file: 5, place: { type: 'lines', side: 'new', first: 6, last: 6 }, text: 'The refusal text goes to the CLI. Say what to do: "detach the clients or pass --force".' },
      { id: 'main', file: 3, place: { type: 'lines', side: 'new', first: 391, last: 392 }, text: 'Do not swallow other errors here. Print them and return 1.' },
    ];
    await fetch(run.url + 'review', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision: state.revision, review: { ...state.review, comments } }) });
    const planPath = join(run.scratch, 'ko-plan.json');
    const plan = JSON.parse(await readFile(planPath, 'utf8')); plan.sends = [{ type: 'sent' }];
    await writeFile(planPath, JSON.stringify(plan)); await writeFile(join(run.scratch, 'ko-count'), '0');
    const page = await run.browser.newPage({ viewport: { width: 1100, height: 820 } });
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/state', async route => {
      const response = await route.fetch(); const state = await response.json();
      await route.fulfill({ json: { ...state, input: { type: 'diff', source } } });
    });
    await page.route('**/patch', route => route.fulfill({ contentType: 'text/plain', body: mockup }));
    await page.goto(run.url); await ready(page);
    await page.waitForFunction("!document.querySelector('#send-button button').disabled");
    await page.getByRole('button', { name: 'Send to @kido-main' }).click();
    await page.getByRole('status').filter({ hasText: 'Sent 4 comments to @kido-main' }).waitFor();
    const band = "window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='ko_server/src/router.rs')?.element.querySelector('.comment-band[data-comment-id=\"router-file\"]')";
    const visibleBand = `(()=>{const band=${band};const header=document.querySelector('.fh[data-file=\"4\"]');return band&&header&&band.getBoundingClientRect().top>=header.getBoundingClientRect().bottom-1&&band.getBoundingClientRect().height>0&&band.textContent.includes('sent ')})()`;
    await page.waitForFunction(visibleBand);
    await page.locator('#diff').focus(); await page.keyboard.press('r'); await page.keyboard.press('r');
    await page.waitForFunction(visibleBand);
    await page.reload(); await ready(page);
    await page.waitForFunction(visibleBand);
    process.stdout.write('PASS router file comment stays visible after Send, comments-only round trip and reload\n');
    await page.close();
    const current: State = JSON.parse(await fetch(run.url + 'state').then(response => response.text()));
    await fetch(run.url + 'review', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision: current.revision, review: { ...current.review, comments: [] } }) });
  }
  if (!process.argv.includes("--flows") && !process.argv.includes("--file-band")) {
  const context = await run.browser.newPage({ viewport: { width: 1100, height: 820 } });
  context.on("pageerror", error => errors.push(error.message));
  await context.goto(run.url); await ready(context);
  await context.evaluate("(()=>{const item=window.kodiff.items.find(item=>item.fileDiff.name==='src/block.ts');window.kodiff.view.scrollTo({type:'item',id:item.id,align:'start'})})()");
  await context.waitForFunction("window.kodiff.view.getRenderedItems().some(item=>item.item.fileDiff.name==='src/block.ts')");
  await context.evaluate("window.kodiff.view.getRenderedItems().find(item=>item.item.fileDiff.name==='src/block.ts').instance.expandHunk(0,'up',5)");
  const number = context.locator('[data-additions] [data-column-number][data-line-type="context-expanded"]').first();
  await number.waitFor().catch(async error => {
    process.stderr.write(JSON.stringify(await context.evaluate("window.kodiff.view.getRenderedItems().filter(item=>item.item.fileDiff.name==='src/block.ts').map(item=>({numbers:[...item.element.shadowRoot.querySelectorAll('[data-column-number]')].map(node=>[node.dataset.columnNumber,node.dataset.lineType])}))")) + "\n");
    throw error;
  });
  const contextLine = Number(await number.getAttribute('data-column-number'));
  await number.hover();
  await context.locator('[data-additions] [data-utility-button]').first().click();
  await context.getByRole('textbox', { name: 'Comment for the agent' }).fill('Context after reload');
  await context.keyboard.press('Meta+Enter'); await context.getByText('Context after reload', { exact: true }).waitFor();
  await context.reload(); await ready(context);
  await context.waitForFunction("!document.querySelector('#send-button button').disabled");
  await context.locator('#diff').focus(); await context.keyboard.press('r');
  await context.getByText('Context after reload', { exact: true }).waitFor();
  await context.locator(`[data-additions] [data-column-number="${contextLine}"]`).first().waitFor();
  await context.evaluate("window.addEventListener('copy', event => { document.documentElement.dataset.copied = event.clipboardData?.getData('text/plain') ?? ''; })");
  await context.keyboard.press('y'); await context.getByRole('status').filter({ hasText: 'Copied' }).waitFor();
  assert.equal((await context.locator('html').getAttribute('data-copied') ?? '').includes(` const context${contextLine} = ${contextLine};`), true);
  process.stdout.write('PASS shown context survives reload in excerpt and Markdown\n');
  await context.close();
  const page = await run.browser.newPage({ viewport: { width: 440, height: 820 } });
  await page.route('**/agents', route => route.fulfill({ json: { type: 'agents', rows: [] } }));
  await page.goto(run.url); await ready(page);
  await page.getByRole("button", { name: "Open the tree" }).click();
  await page.getByRole('button', { name: 'Choose an agent' }).click();
  await page.waitForFunction("document.querySelectorAll('[role=menuitem]').length===1", undefined, { timeout: 5000 });
  assert.equal(await page.getByRole('button', { name: 'No agent', exact: true }).isDisabled(), true);
  await page.close();
  }
  assert.deepEqual(errors, []);
} finally { await run.close(); }
