import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import { Context, equal, require } from './context.ts';
import { components } from './components.ts';
import { collections } from './collections.ts';
import { paths } from './paths.ts';
import { batch4 } from './batch4.ts';
import { popups } from './popups.ts';
import { fields } from './fields.ts';
import { encode } from './pixels.ts';
import { ready } from './capture.ts';

export async function catalogue(context: Context, browser: Browser): Promise<void> {
  const session = await browser.newContext({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1, timezoneId: 'UTC' });
  context.browserContext = session;
  const page = await session.newPage();
  context.browser = page;
  await page.clock.setFixedTime(new Date('2026-12-14T14:01:00Z'));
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
  await page.evaluate(() => document.documentElement.setAttribute('data-browser-dark', ''));
  await page.evaluate("import('./catalogue.js').then(module => { module.mountCatalogue(document.querySelector('#catalogue')); })");
  await page.waitForFunction(() => document.querySelector('.ko-catalogue-second')?.textContent === 'Independent React root');
  equal(await listeners(), baseline, 'Closed components add no owner listeners');
  await page.waitForFunction(() => document.querySelector('.ko-catalogue-theme [aria-pressed="true"]')?.textContent === 'Dark');
  await page.evaluate(() => document.documentElement.removeAttribute('data-browser-dark'));
  await page.waitForFunction(() => document.querySelector('.ko-catalogue-theme [aria-pressed="true"]')?.textContent === 'Light');
  const detail = page.getByRole('button', { name: 'Details', exact: true }), above = page.getByRole('dialog', { name: 'Details' });
  await detail.click();
  const pill = await detail.boundingBox(), panel = await above.boundingBox();
  require(pill && panel);
  equal([panel.x, pill.y - panel.y - panel.height], [pill.x, 4], 'Above aligns to its containing block and uses the popup gap');
  await detail.click();
  await above.waitFor({ state: 'detached' });
  equal(await detail.getAttribute('aria-expanded'), 'false', 'The opener toggles without an outside dismissal');
  equal(await listeners(), baseline, 'Above removes its owner listeners');
  const counts = await page.evaluate(() => {
    const sample = () => [...document.querySelectorAll('.ko-catalogue-message .ko-prose p,.ko-notice-text,.ko-catalogue-columns > span:not(.ko-time)')].map(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return new Set([...range.getClientRects()].filter(rect => rect.width > 0).map(rect => Math.round(rect.top))).size;
    });
    const prose = sample(), legacy = document.createElement('style');
    legacy.textContent = '.ko-time:not(.ko-run .ko-time){font-family:var(--code)}';
    document.head.append(legacy);
    const mono = sample();
    legacy.remove();
    return { prose, mono };
  });
  require(counts.prose.length > 0, 'Catalogue contains text next to dates');
  equal(counts.prose, counts.mono, 'Changing the date face preserves the catalogue text line counts');
  if (context.selection?.has('field-metrics') || context.selection?.has('field-layout') || context.selection?.has('fields')) {
    await fields(context, page);
    context.captured.add(context.selection.has('fields') ? 'fields' : context.selection.has('field-layout') ? 'field-layout' : 'field-metrics');
    return;
  }
  if (context.selection?.has('popup-regression') || context.selection?.has('popup-rule')) {
    await popups(context, page);
    context.captured.add(context.selection.has('popup-rule') ? 'popup-rule' : 'popup-regression');
    return;
  }
  if (context.selection?.has('quiet') || context.selection?.has('group-bottom') || context.selection?.has('topics')) {
    await batch4(context, page);
    context.captured.add(context.selection.has('topics') ? 'topics' : context.selection.has('group-bottom') ? 'group-bottom' : 'quiet');
    return;
  }
  if (context.selection?.has('paths')) {
    await paths(context, page);
    context.captured.add('paths');
    return;
  }
  if (context.selection?.has('collections')) {
    await collections(context, page);
    context.captured.add('collections');
    return;
  }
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
    equal(lengths.height, rowHeight * 2 + 2 + 2 * Math.round(4 * size / 13), 'Whole rows, padding and fixed edges determine Popup height');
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
  await page.evaluate(() => { for (const animation of document.getAnimations()) { animation.pause(); animation.currentTime = 0; } });
  await ready(page);
  const height = await page.evaluate(() => Math.ceil(document.documentElement.scrollHeight));
  await page.setViewportSize({ width: 800, height });
  require(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight), 'Full catalogue fits the capture viewport');
  mkdirSync(join(context.root, 'build/koa-visual/output'), { recursive: true });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => document.documentElement.toggleAttribute('data-browser-dark', value === 'dark'), theme);
    await page.waitForFunction(theme => document.querySelector('.ko-catalogue-theme [aria-pressed="true"]')?.textContent === (theme === 'dark' ? 'Dark' : 'Light'), theme);
    if (!context.selection || context.selection.has(theme)) {
      const captured = await context.readSnapshot(theme, 'Catalogue');
      writeFileSync(join(context.root, 'build/koa-visual/output', 'Catalogue-' + theme + '.png'), encode(captured));
    }
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-browser-dark'));
  await page.waitForFunction(() => document.querySelector('.ko-catalogue-theme [aria-pressed="true"]')?.textContent === 'Light');
  await page.getByRole('button', { name: 'Open files-light.png' }).press('Enter');
  const overlay = page.getByRole('dialog', { name: 'files-light.png' });
  await overlay.waitFor();
  equal(await overlay.locator('.ko-overlay-caption').textContent(), 'files-light.png · 1140 × 1000 · 212 KB');
  equal(await overlay.evaluate(node => node.getBoundingClientRect().height), 160, 'Catalogue Overlay fills its shortened pane');
  require(await overlay.evaluate(node => node === node.ownerDocument.activeElement && node.matches(':focus-visible')), 'The open Overlay holds keyboard focus');
  equal(await overlay.evaluate(node => getComputedStyle(node).outlineWidth), '0px', 'Overlay focus holder has no browser ring');
  if (!context.selection || context.selection.has('overlay-light')) {
    const openOverlay = await context.readSnapshot('overlay-light', 'Catalogue');
    writeFileSync(join(context.root, 'build/koa-visual/output', 'Catalogue-overlay-light.png'), encode(openOverlay));
  }
  await overlay.evaluate(node => node.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await overlay.waitFor({ state: 'detached' });
  await components(context, page);
  await collections(context, page);
  await paths(context, page);
  await batch4(context, page);
  await popups(context, page);
  await fields(context, page);
  context.captured.add('geometry');
}
