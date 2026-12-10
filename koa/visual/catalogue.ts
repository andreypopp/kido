import { readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import { Context, equal, require } from './context.ts';
import { components } from './components.ts';

export async function catalogue(context: Context, browser: Browser): Promise<void> {
  const session = await browser.newContext({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  context.browserContext = session;
  const page = await session.newPage();
  context.browser = page;
  const errors: Error[] = [];
  page.on('pageerror', error => errors.push(error));
  context.cleanup.push(async () => { if (errors.length) throw new AggregateError(errors, 'Catalogue page errors'); });
  await page.addInitScript(() => {
    const active: { target: EventTarget; type: string; listener: EventListenerOrEventListenerObject; capture: boolean }[] = [];
    const add = EventTarget.prototype.addEventListener;
    const remove = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function(type, listener, options) {
      const capture = typeof options === 'boolean' ? options : options?.capture ?? false;
      if (listener && (this === document || this === window) && !active.some(item => item.target === this && item.type === type && item.listener === listener && item.capture === capture)) active.push({ target: this, type, listener, capture });
      return add.call(this, type, listener, options);
    };
    EventTarget.prototype.removeEventListener = function(type, listener, options) {
      const capture = typeof options === 'boolean' ? options : options?.capture ?? false;
      const index = active.findIndex(item => item.target === this && item.type === type && item.listener === listener && item.capture === capture);
      if (index >= 0) active.splice(index, 1);
      return remove.call(this, type, listener, options);
    };
    Object.defineProperty(document, 'catalogueListeners', { get: () => active.map(item => item.type) });
  });
  await page.route('http://catalogue.test/**', async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'catalogue.html';
    require(['catalogue.html', 'catalogue.js', 'catalogue.css'].includes(name), name);
    const asset = readFileSync(join(context.root, 'build/koa-visual/catalogue', name));
    const body = name.endsWith('.html') ? asset.toString().replace(/<script type="module">[\s\S]*?<\/script>/, '') : asset;
    await route.fulfill({ body, contentType: name.endsWith('.html') ? 'text/html' : name.endsWith('.css') ? 'text/css' : 'text/javascript' });
  });
  await page.goto('http://catalogue.test/');
  const listeners = () => page.evaluate(() => Reflect.get(document, 'catalogueListeners'));
  equal(await listeners(), [], 'No owner listeners before import');
  await page.evaluate("import('./catalogue.js')");
  equal(await listeners(), [], 'Import has no owner listeners');
  await page.evaluate("import('./catalogue.js').then(module => module.mountCatalogue(document.querySelector('#catalogue'), true)())");
  await page.waitForFunction(() => true);
  const baseline: string[] = await listeners();
  await page.evaluate("import('./catalogue.js').then(module => { module.mountCatalogue(document.querySelector('#catalogue')); })");
  await page.waitForFunction(() => document.querySelector('.ko-catalogue-second')?.textContent === 'Independent React root');
  equal(await listeners(), baseline, 'Closed components add no owner listeners');
  await page.evaluate(() => { const button = document.querySelector('.ko-catalogue-controls button'); if (button instanceof HTMLElement) button.click(); });
  await page.waitForFunction(() => document.querySelector('.ko-popup') !== null);
  equal((await listeners()).sort(), [...baseline, 'keydown', 'pointerdown'].sort(), 'Only open Popup effects add owner listeners');
  await page.evaluate(() => document.querySelector('.ko-popup .ko-row')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
  equal(await page.evaluate(() => document.querySelector('.ko-popup') !== null), true, 'An inside click keeps the Popup open');
  await page.evaluate(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
  await page.waitForFunction(() => document.querySelector('.ko-popup') === null);
  equal((await listeners()).sort(), [...baseline].sort(), 'Outside click closes and removes owner listeners');
  await page.evaluate(() => { const button = document.querySelector('.ko-catalogue-controls button'); if (button instanceof HTMLElement) button.click(); });
  await page.waitForFunction(() => document.querySelector('.ko-popup') !== null);
  await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  await page.waitForFunction(() => document.querySelector('.ko-popup') === null);
  equal((await listeners()).sort(), [...baseline].sort(), 'Popup removes its owner listeners');
  await page.getByRole('button', { name: 'Toggle popup' }).click();
  await page.getByRole('dialog', { name: 'Actions' }).waitFor();
  const boxes = () => page.locator('.ko-popup, .ko-popup .ko-row, .ko-catalogue-neighbour').evaluateAll(nodes => nodes.map(node => { const r = node.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }));
  const neighbour = await page.locator('.ko-catalogue-neighbour').boundingBox();
  const initial = await boxes();
  await page.getByRole('button', { name: 'Mark next' }).click();
  equal(await boxes(), initial, 'Marking changes no box');
  await page.getByRole('option', { name: 'Open file' }).hover();
  equal(await boxes(), initial, 'Hover changes no box');
  await page.getByRole('option', { name: 'Open file' }).focus();
  equal(await boxes(), initial, 'Focus changes no box');
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  equal(await page.locator('.ko-catalogue-neighbour').boundingBox(), neighbour, 'Closing moves no neighbour');
  await page.getByRole('button', { name: 'Toggle popup' }).click();
  await page.getByRole('dialog').waitFor();
  for (const size of [13, 16]) {
    await page.evaluate(value => document.documentElement.style.setProperty('--ko-font-size', value + 'px'), size);
    await page.getByRole('button', { name: 'Anchor middle' }).click();
    const rowHeight = await page.locator('.ko-popup .ko-row').first().evaluate(node => node.getBoundingClientRect().height);
    equal(rowHeight, Math.round(22 * size / 13), 'Scaled row height');
    const lengths = await page.locator('.ko-popup').evaluate(node => {
      const style = getComputedStyle(node), row = node.querySelector('.ko-row');
      if (!row) throw Error('Missing Popup row');
      const rowStyle = getComputedStyle(row);
      return { gap: parseFloat(style.marginBlockStart), inset: parseFloat(style.scrollMarginInlineStart), padding: parseFloat(rowStyle.paddingInlineStart), line: parseFloat(style.borderLeftWidth), lineHeight: parseFloat(style.lineHeight), height: node.getBoundingClientRect().height };
    });
    equal(lengths.gap, Math.round(4 * size / 13), 'Scaled anchor gap');
    equal(lengths.inset, Math.round(8 * size / 13), 'Scaled pane inset');
    equal(lengths.padding, Math.round(8 * size / 13), 'Scaled row padding');
    equal(lengths.line, 1, 'One-pixel edge');
    equal(lengths.lineHeight, Math.round(18 * size / 13), 'Scaled line height');
    equal(lengths.height, rowHeight * 2 + 2, 'Whole rows and fixed edges determine Popup height');
    const popup = await page.locator('.ko-popup').evaluate(node => { const rect = node.getBoundingClientRect(); return { left: rect.left, top: rect.top }; });
    equal(popup.left, Math.round(popup.left), 'Whole-pixel Popup left');
    equal(popup.top, Math.round(popup.top), 'Whole-pixel Popup top');
    const text = await page.locator('.ko-popup .ko-row').first().evaluate(node => {
      const range = node.ownerDocument.createRange();
      range.selectNodeContents(node);
      const anchor = node.ownerDocument.querySelector('.ko-catalogue-anchor');
      if (!anchor) throw Error('Missing anchor');
      return { left: range.getBoundingClientRect().left, anchorLeft: anchor.getBoundingClientRect().left };
    });
    equal(text.left, text.anchorLeft, 'Measured row text at anchor, font size ' + size);
  }
  for (const [size, narrow, wide] of [[13, 559, 560], [16, 689, 690]]) {
    await page.evaluate(value => document.documentElement.style.setProperty('--ko-font-size', value + 'px'), size);
    for (const [width, designSide] of [[narrow, 20], [wide, 24]]) {
      await page.setViewportSize({ width: width + Math.round(16 * size / 13) * 2, height: 600 });
      const side = await page.locator('#catalogue').evaluate(node => {
        const style = node.ownerDocument.createElement('span');
        style.style.width = 'var(--side)';
        style.style.display = 'block';
        node.append(style);
        const width = style.getBoundingClientRect().width;
        style.remove();
        return width;
      });
      equal(side, Math.round(designSide * size / 13), 'Scaled container threshold ' + size + '/' + width);
    }
  }
  await page.setViewportSize({ width: 800, height: 600 });
  await page.evaluate(() => document.documentElement.style.setProperty('--ko-font-size', '13px'));
  for (const [action, placement] of [['Anchor middle', 'over'], ['Anchor top', 'under'], ['Anchor right', 'right']]) {
    await page.getByRole('button', { name: action }).click();
    await page.waitForFunction(() => { const node = document.querySelector('.ko-popup'); return node instanceof HTMLElement && node.style.visibility !== 'hidden'; });
    const geometry = await page.evaluate(() => {
      const popup = document.querySelector('.ko-popup')?.getBoundingClientRect();
      const anchor = document.querySelector('.ko-catalogue-anchor')?.getBoundingClientRect();
      const pane = document.querySelector('.ko-catalogue-pane')?.getBoundingClientRect();
      if (!popup || !anchor || !pane) throw Error('Missing Popup geometry');
      return { top: popup.top, bottom: popup.bottom, right: popup.right, anchorTop: anchor.top, paneRight: pane.right };
    });
    if (placement === 'over') equal(geometry.bottom, geometry.anchorTop - 4, 'Popup above');
    if (placement === 'under') equal(geometry.top, geometry.anchorTop + 26, 'Popup below');
    if (placement === 'right') require(geometry.right <= geometry.paneRight - 8, 'Popup inside right edge');
  }
  const beforeResize = await page.locator('.ko-catalogue-anchor').getAttribute('style');
  await page.setViewportSize({ width: 400, height: 600 });
  await page.waitForFunction(() => {
    const popup = document.querySelector('.ko-popup')?.getBoundingClientRect();
    const pane = document.querySelector('.ko-catalogue-pane')?.getBoundingClientRect();
    return popup && pane && popup.right <= pane.right - 8;
  });
  equal(await page.locator('.ko-catalogue-anchor').getAttribute('style'), beforeResize, 'Resize leaves the anchor coordinates unchanged');
  const resized = await page.evaluate(() => {
    const popup = document.querySelector('.ko-popup')?.getBoundingClientRect();
    const pane = document.querySelector('.ko-catalogue-pane')?.getBoundingClientRect();
    if (!popup || !pane) throw Error('Missing resized geometry');
    return popup.left >= pane.left + 8 && popup.right <= pane.right - 8 && popup.top >= pane.top + 8 && popup.bottom <= pane.bottom - 8;
  });
  require(resized, 'Open Popup follows pane resize without an anchor change');
  await page.setViewportSize({ width: 800, height: 600 });
  await page.getByRole('button', { name: 'Anchor middle' }).click();
  mkdirSync(join(context.root, 'build/koa-visual/output'), { recursive: true });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => document.documentElement.toggleAttribute('data-browser-dark', value === 'dark'), theme);
    await page.screenshot({ path: join(context.root, 'build/koa-visual/output', 'Catalogue-' + theme + '.png') });
    if (!context.selection || context.selection.has(theme)) await context.pageSnapshot(theme, 'Catalogue');
  }
  await components(context, page);
  context.captured.add('geometry');
}
