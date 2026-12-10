import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { Context, equal, require } from './context.ts';

export async function collections(context: Context, page: Page): Promise<void> {
  const web = await page.context().newPage();
  web.setDefaultTimeout(5000);
  const failures: Error[] = [];
  web.on('pageerror', error => failures.push(error));
  await web.addInitScript(() => {
    const listeners = new Set<EventListenerOrEventListenerObject>();
    const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function(type, listener, options) {
      if (this === document && type === 'keydown' && listener) listeners.add(listener);
      return add.call(this, type, listener, options);
    };
    EventTarget.prototype.removeEventListener = function(type, listener, options) {
      if (this === document && type === 'keydown' && listener) listeners.delete(listener);
      return remove.call(this, type, listener, options);
    };
    Object.defineProperty(document, 'collectionKeys', { get: () => listeners.size });
  });
  const sheets = ['tokens', 'list', 'cursor-row', 'popup', 'overlay', 'image', 'path-row'];
  await web.route('http://collections.test/**', async route => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (!path.includes('.')) {
      const links = sheets.map(name => `<link rel="stylesheet" href="/${name}.css">`).join('');
      await route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><meta charset="utf-8">${links}<style>body{margin:0;padding:16px}#outer{height:260px;overflow:auto}#fixture{width:720px;font:var(--fs-ui)/var(--lh-ui) var(--prose)}.ko-fixture-component{position:relative;width:720px;min-height:180px}.ko-fixture-before,.ko-fixture-after,.ko-fixture-events{display:block}.ko-list{max-height:calc(var(--h-row)*3);overflow:auto}</style><body class="ko-ui"><div id="outer"><div style="height:80px"></div><div id="fixture"></div><div style="height:400px"></div></div><script type="module">import {mountFixture} from '/catalogue-fixture.js';mountFixture(document.querySelector('#fixture'),${JSON.stringify(path)});</script></body></html>` });
    } else {
      require(sheets.some(name => path === name + '.css') || path === 'theme.css' || path === 'catalogue-fixture.js', path);
      const file = path === 'theme.css' ? 'webview/theme.css' : path.endsWith('.js') ? 'build/koa-visual/catalogue/' + path : 'webview/ui/' + path;
      await route.fulfill({ contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript', body: readFileSync(join(context.root, file)) });
    }
  });
  const events = async (): Promise<string[]> => JSON.parse(await web.locator('.ko-fixture-events').innerText());
  const boxes = () => web.locator('[data-fixture], .ko-fixture-before, .ko-fixture-after').evaluateAll(nodes => nodes.map(node => { const r = node.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }));
  for (const scenario of ['list-pointer', 'list-scroll-top', 'list-scroll-bottom', 'list-filtered', 'list-empty', 'overlay-focus', 'overlay-empty', 'overlay-content', 'overlay-backdrop', 'overlay-cleanup', 'cursor-row', 'image', 'path-narrow']) {
    try {
      const fixture = scenario.startsWith('list-') ? scenario === 'list-empty' ? 'list-empty' : scenario === 'list-scroll-bottom' ? 'list-bottom' : 'list-top' : scenario.startsWith('overlay-') ? scenario === 'overlay-empty' ? 'overlay-empty' : 'overlay' : scenario;
      await web.goto('http://collections.test/' + fixture);
      await web.locator('[data-fixture]').waitFor();
      await web.waitForFunction(() => true);
      if (scenario.startsWith('list-')) {
        const list = web.getByRole('listbox', { name: 'Choices' });
        await list.focus();
        if (scenario === 'list-empty') {
          equal(await list.getAttribute('aria-activedescendant'), null);
          await web.keyboard.press('Enter');
          equal(await events(), [], 'Empty Return chooses nothing');
        } else if (scenario === 'list-pointer') {
          await list.getByRole('option').nth(1).hover();
          equal(await list.getByRole('option').nth(1).getAttribute('aria-selected'), 'true', 'Pointer movement marks');
          require(!(await events()).some(value => value.startsWith('choose:')));
          await list.getByRole('option').nth(2).click();
          const recorded = await events();
          equal(recorded.slice(-2), ['mark:2', 'choose:2'], 'Click marks and chooses the clicked row');
          equal(recorded.filter(value => value.startsWith('choose:')), ['choose:2']);
        } else if (scenario === 'list-filtered') {
          await web.keyboard.press('End');
          await web.getByRole('button', { name: 'Change state' }).click();
          equal(await list.getAttribute('aria-activedescendant'), null, 'Filtered mark has no invalid descendant');
          await list.focus();
          await web.keyboard.press('Enter');
          require(!(await events()).some(value => value.startsWith('choose:')), 'Filtered Return chooses nothing');
        } else {
          const initial = await boxes();
          const outer = await web.locator('#outer').evaluate(node => node.scrollTop);
          const pageScroll = await web.evaluate(() => scrollY);
          await web.keyboard.press(scenario === 'list-scroll-bottom' ? 'Home' : 'End');
          const visible = await list.evaluate(node => {
            const id = node.getAttribute('aria-activedescendant'), row = id ? node.ownerDocument.getElementById(id) : null;
            if (!row) return false;
            const r = row.getBoundingClientRect(), box = node.getBoundingClientRect();
            return r.top >= box.top && r.bottom <= box.bottom;
          });
          require(visible, scenario + ': keyboard mark scrolls into the list');
          require(await list.evaluate(node => node.scrollTop !== 0), 'The list itself scrolled');
          equal(await web.locator('#outer').evaluate(node => node.scrollTop), outer, 'Outer scroll is unchanged');
          equal(await web.evaluate(() => scrollY), pageScroll);
          equal(await boxes(), initial, 'List scrolling moves no neighbour');
        }
      } else if (scenario.startsWith('overlay-')) {
        const opener = web.getByRole('button', { name: 'Open overlay' });
        await opener.focus();
        const baseline = await web.evaluate(() => Reflect.get(document, 'collectionKeys'));
        const initial = await boxes();
        await opener.press('Enter');
        const modal = web.getByRole('dialog', { name: 'Preview' });
        await modal.waitFor();
        equal(await boxes(), initial, 'Overlay leaves its neighbours in place');
        for (const size of [13, 16]) {
          await web.evaluate(size => document.documentElement.style.setProperty('--ko-font-size', size + 'px'), size);
          equal(await modal.evaluate(node => parseFloat(getComputedStyle(node).gap)), Math.round(12 * size / 13), 'Overlay gap scales');
        }
        if (scenario === 'overlay-focus') {
          equal(await web.evaluate(() => document.activeElement?.textContent), 'First', 'Initial focus moves inside');
          await web.keyboard.press('Shift+Tab');
          equal(await web.evaluate(() => document.activeElement?.textContent), 'Last', 'Shift Tab wraps');
          await web.keyboard.press('Tab');
          equal(await web.evaluate(() => document.activeElement?.textContent), 'First', 'Tab wraps');
          await web.keyboard.press('Tab');
          equal(await web.evaluate(() => document.activeElement?.textContent), 'Last', 'Tab advances inside');
          await web.keyboard.press('Escape');
          await modal.waitFor({ state: 'detached' });
          equal(await opener.evaluate(node => node === node.ownerDocument.activeElement), true, 'Focus is restored');
        } else if (scenario === 'overlay-empty') {
          equal(await modal.evaluate(node => node === node.ownerDocument.activeElement), true, 'Empty modal receives fallback focus');
          equal(await modal.evaluate(node => getComputedStyle(node).outlineWidth), '0px', 'Fallback focus holder has no browser ring');
          for (const key of ['Tab', 'Shift+Tab']) {
            await web.keyboard.press(key);
            equal(await modal.evaluate(node => node === node.ownerDocument.activeElement), true);
          }
        } else if (scenario === 'overlay-content') {
          await web.getByText('Content', { exact: true }).click();
          equal(await modal.count(), 1, 'Content click does not close');
          equal(await events(), []);
        } else if (scenario === 'overlay-backdrop') {
          await modal.click({ position: { x: 2, y: 2 } });
          await modal.waitFor({ state: 'detached' });
          equal(await events(), ['close'], 'Backdrop closes once');
          equal(await web.evaluate(() => Reflect.get(document, 'collectionKeys')), baseline, 'Backdrop cleanup removes listener');
        } else {
          equal(await web.evaluate(() => Reflect.get(document, 'collectionKeys')), baseline + 1, 'Open modal installs its listener');
          await opener.evaluate(node => node.remove());
          await web.keyboard.press('Escape');
          await modal.waitFor({ state: 'detached' });
          equal(await events(), ['close']);
          equal(await web.evaluate(() => Reflect.get(document, 'collectionKeys')), baseline, 'Escape cleanup removes listener');
          await web.keyboard.press('Escape');
          equal(await events(), ['close'], 'Closed modal handles no further keys');
        }
      } else if (scenario === 'cursor-row' || scenario === 'image') {
        for (const size of [13, 16]) {
          await web.evaluate(size => document.documentElement.style.setProperty('--ko-font-size', size + 'px'), size);
          if (scenario === 'cursor-row' && await web.locator('.ko-row').first().getAttribute('aria-selected') === 'true') await web.getByRole('button', { name: 'Change state' }).click();
          const initial = await boxes();
          const controls = web.locator('[data-fixture] button');
          for (let index = 0; index < await controls.count(); index++) {
            const control = controls.nth(index);
            await control.hover();
            equal(await boxes(), initial, 'Hover is stable');
            await web.keyboard.press('Tab');
            await control.focus();
            const focus = await control.evaluate(node => { const s = getComputedStyle(node); return { visible: node.matches(':focus-visible'), shadow: s.boxShadow, width: s.outlineWidth, style: s.outlineStyle, height: node.getBoundingClientRect().height }; });
            require(focus.visible);
            if (scenario === 'cursor-row') {
              require(focus.shadow !== 'none', 'Unselected row keyboard focus draws cursor lines, including Popup rows');
              equal((focus.shadow.match(/inset/g) ?? []).length, 2);
              equal(focus.width, '0px');
              equal(focus.height, Math.round(22 * size / 13));
              equal(await web.locator('.ko-row-check').first().evaluate(node => node.getBoundingClientRect().width), Math.round(10 * size / 13));
            } else { equal(focus.width, '2px'); equal(focus.style, 'solid'); }
            equal(await boxes(), initial, 'Focus is stable');
          }
          await web.getByRole('button', { name: 'Change state' }).click();
          equal(await boxes(), initial, 'Selected state is stable');
        }
      } else {
        for (const size of [13, 16]) {
          await web.evaluate(size => document.documentElement.style.setProperty('--ko-font-size', size + 'px'), size);
          const widths: number[][] = [];
          for (const width of [720, Math.round(300 * size / 13), Math.round(140 * size / 13)]) {
            await web.locator('[data-fixture]').evaluate((node, width) => { if (node instanceof HTMLElement) node.style.width = width + 'px'; }, width);
            widths.push(await web.locator('.ko-path-crumb').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().width)));
            equal(await web.locator('.ko-path-row').evaluate(node => getComputedStyle(node).overflowX), 'hidden');
            require(await web.locator('.ko-path-row').evaluate(node => node.scrollWidth <= node.clientWidth), 'Narrow PathRow does not overflow');
          }
          const loss = widths[0].map((width, index) => width - widths[1][index]);
          require(loss[1] > loss[0] && loss[0] > loss[2], 'Middle cuts before first, first before last');
          require(widths[2][0] < widths[1][0], 'First cuts further when space decreases');
          require(widths[2][2] >= Math.round(40 * size / 13), 'Last crumb retains its minimum');
          equal(await web.locator('.ko-path-divider, .ko-path-back').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).flexShrink)), ['0', '0', '0'], 'Marks never shrink');
        }
      }
      console.log('PASS Catalogue/' + scenario);
    } catch (error) {
      failures.push(new Error(scenario + ': ' + (error instanceof Error ? error.message : String(error))));
    }
  }
  await web.close();
  if (failures.length) throw new AggregateError(failures, 'Collection behaviour failures');
}
