import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { Context, equal, require } from './context.ts';

export async function popups(context: Context, page: Page): Promise<void> {
  const web = await page.context().newPage();
  web.setDefaultTimeout(5000);
  const failures: Error[] = [];
  web.on('pageerror', error => failures.push(error));
  const sheets = ['tokens', 'popup', 'list', 'cursor-row'];
  await web.route('http://popups.test/**', async route => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (!path.includes('.')) await route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><meta charset="utf-8">${sheets.map(name => `<link rel="stylesheet" href="/${name}.css">`).join('')}<style>body{margin:0;padding:16px}#outer{height:400px;overflow:auto}#fixture{font:var(--fs-ui)/var(--lh-ui) var(--prose)}.ko-fixture-component{position:relative;width:500px;height:200px}.ko-fixture-natural{width:100px;height:44px}.ko-fixture-before,.ko-fixture-after,.ko-fixture-events{display:block}</style><body class="ko-ui"><div id="outer"><div id="fixture"></div><div style="height:600px"></div></div><script type="module">import {mountFixture} from '/catalogue-fixture.js';mountFixture(document.querySelector('#fixture'),${JSON.stringify(path)});</script></body></html>` });
    else {
      require(sheets.some(name => path === name + '.css') || path === 'theme.css' || path === 'catalogue-fixture.js', path);
      await route.fulfill({ contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript', body: readFileSync(join(context.root, path === 'theme.css' ? 'webview/theme.css' : path.endsWith('.js') ? 'build/koa-visual/catalogue/' + path : 'webview/ui/' + path)) });
    }
  });
  const frames = () => web.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
  for (const scenario of context.selection?.has('popup-regression') ? ['list', 'growth'] : context.selection?.has('popup-rule') ? ['rule'] : ['list', 'growth', 'rule', 'menu']) {
    try {
      await web.goto('http://popups.test/popup-' + scenario);
      const popup = web.getByRole(scenario === 'menu' ? 'menu' : 'dialog');
      await popup.waitFor();
      await frames();
      if (scenario === 'menu') {
        const events = async (): Promise<string[]> => JSON.parse(await web.locator('.ko-fixture-events').innerText());
        const right = await popup.evaluate(node => { const r = node.getBoundingClientRect(), opener = node.parentElement?.querySelector('button')?.getBoundingClientRect(); if (!opener) throw Error('No opener'); return { right: r.right, width: r.width, opener: opener.right, under: r.top >= opener.bottom || r.bottom <= opener.top }; });
        require(right.width > 40, 'The menu is wider than its opener');
        require(Math.abs(right.right - right.opener) <= 1, 'An end-aligned Popup ends at the anchor right edge: ' + right.right + ' against ' + right.opener);
        require(right.under, 'The menu does not cover its opener');
        equal(await popup.getByRole('menuitem').count(), 1);
        await web.keyboard.press('Escape');
        equal(await events(), [], 'Escape is the caller\'s when closeOnEscape is false');
        equal(await popup.count(), 1);
        await web.getByRole('button', { name: 'Open menu' }).click();
        equal(await events(), ['toggle'], 'A press on the opener is not a press outside');
        equal(await popup.count(), 0);
        await web.getByRole('button', { name: 'Open menu' }).click();
        await popup.waitFor();
        await web.locator('.ko-fixture-before').click();
        equal(await events(), ['toggle', 'toggle', 'close'], 'A press outside closes it');
      } else if (scenario === 'list') {
        const wrapper = await popup.locator(':scope > .ko-popup-content').evaluate(node => { const s = getComputedStyle(node); return { display: s.display, edges: [s.marginTop, s.marginBottom, s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft, s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth] }; });
        equal(wrapper.display, 'flow-root'); equal(wrapper.edges, ['0px', '0px', '4px', '4px', '4px', '4px', '0px', '0px', '0px', '0px'], 'Natural wrapper adds only scrollable padding');
        const list = web.getByRole('listbox', { name: 'Tall choices' });
        await list.focus();
        const before = await web.evaluate(() => ({ page: scrollY, outer: document.querySelector('#outer')?.scrollTop }));
        await list.press('End');
        const selected = await popup.evaluate(node => { const list = node.querySelector('[role="listbox"]'), id = list?.getAttribute('aria-activedescendant'), row = id ? node.ownerDocument.getElementById(id) : null; if (!row) return null; const r = row.getBoundingClientRect(), box = node.getBoundingClientRect(); return { text: row.textContent, inside: r.top >= box.top + node.clientTop && r.bottom <= box.top + node.clientTop + node.clientHeight, scroll: node.scrollTop }; });
        require(selected); equal(selected.text, 'Row 39'); require(selected.inside, 'The last marked row is inside the visible Popup'); require(selected.scroll > 0, 'Popup is the actual scrolling container');
        equal(await web.evaluate(() => ({ page: scrollY, outer: document.querySelector('#outer')?.scrollTop })), before, 'Neither outer pane nor page scrolls');
        await list.press('Home');
        equal(await popup.evaluate(node => node.scrollTop), 4, 'Home scrolls to the first row after the padding');
        equal(await web.evaluate(() => ({ page: scrollY, outer: document.querySelector('#outer')?.scrollTop })), before);
      } else if (scenario === 'growth') {
        equal(await popup.evaluate(node => node.getBoundingClientRect().height), 54);
        await web.getByRole('button', { name: 'Grow child' }).click();
        await frames();
        equal(await popup.evaluate(node => node.getBoundingClientRect().height), 88, 'Child-only growth updates the Popup limit without new Popup props');
      } else {
        const pane = web.locator('[data-fixture]');
        const cases = [
          { name: 'over', pane: 200, top: 100, bottom: 120, natural: 44, y: 42, height: 54 },
          { name: 'under', pane: 200, top: 20, bottom: 40, natural: 44, y: 44, height: 54 },
          { name: 'larger-over', pane: 200, top: 110, bottom: 130, natural: 400, y: 8, height: 98 },
          { name: 'larger-under', pane: 200, top: 60, bottom: 80, natural: 400, y: 84, height: 108 },
          { name: 'exact-over', pane: 200, top: 66, bottom: 86, natural: 44, y: 8, height: 54 },
          { name: 'exact-under', pane: 200, top: 10, bottom: 134, natural: 44, y: 138, height: 54 },
          { name: 'fractional', pane: 200, top: 70.5, bottom: 90.75, natural: 44, y: 12, height: 54 },
          { name: 'top-edge', pane: 200, top: 0, bottom: 0, natural: 44, y: 4, height: 54 },
          { name: 'bottom-edge', pane: 200, top: 200, bottom: 200, natural: 44, y: 142, height: 54 },
          { name: 'zero-pane', pane: 0, top: 0, bottom: 0, natural: 44, y: -4, height: 2 },
        ];
        for (const sample of cases) {
          await pane.evaluate((node, height) => { if (node instanceof HTMLElement) node.style.height = height + 'px'; }, sample.pane);
          await web.locator('.ko-fixture-natural').evaluate((node, height) => { if (node instanceof HTMLElement) node.style.height = height + 'px'; }, sample.natural);
          await web.getByRole('textbox', { name: 'Anchor' }).fill('100,' + sample.top + ',' + sample.bottom);
          await frames();
          const box = await popup.evaluate(node => { const r = node.getBoundingClientRect(), parent = node.parentElement?.getBoundingClientRect(); if (!(node instanceof HTMLElement) || !parent) throw Error('Missing Popup'); return { y: r.top - parent.top, height: r.height, bottom: r.bottom - parent.top, written: [node.style.left, node.style.top, node.style.maxHeight].map(parseFloat) }; });
          equal(box.y, sample.y, sample.name); equal(box.height, sample.height, sample.name);
          require(box.bottom <= sample.top || box.y >= sample.bottom, sample.name + ': Popup never covers anchor');
          require(box.written.every(Number.isInteger), sample.name + ': written sizes are whole pixels');
          if (sample.name === 'zero-pane') equal(box.written[2], 0, 'A zero pane writes a zero content limit; its fixed borders remain');
        }
        await pane.evaluate(node => { if (node instanceof HTMLElement) node.style.height = '200px'; });
        await web.locator('.ko-fixture-natural').evaluate(node => { if (node instanceof HTMLElement) node.style.height = '100px'; });
        await web.getByRole('textbox', { name: 'Anchor' }).fill('100,60,80');
        await frames();
        equal(await popup.evaluate(node => node.getBoundingClientRect().height), 108);
        await pane.evaluate(node => { if (node instanceof HTMLElement) node.style.height = '140px'; });
        await frames();
        equal(await popup.evaluate(node => node.getBoundingClientRect().height), 48, 'Open Popup follows pane resize');
        await pane.evaluate(node => { if (node instanceof HTMLElement) { node.style.height = '200px'; node.style.width = '200px'; } });
        await web.locator('.ko-fixture-natural').evaluate(node => { if (node instanceof HTMLElement) node.style.height = '44px'; });
        for (const left of [0, 200]) {
          await web.getByRole('textbox', { name: 'Anchor' }).fill(left + ',58.125,78.125');
          await frames();
          require(await popup.evaluate(node => { const r = node.getBoundingClientRect(), parent = node.parentElement?.getBoundingClientRect(); return !!parent && r.left >= parent.left + 8 && r.right <= parent.right - 8; }), 'Both pane edges retain the horizontal inset');
          const geometry = () => popup.evaluate(node => node.getAttribute('style'));
          const stable = await geometry();
          for (let render = 0; render < 4; render++) { await web.getByRole('button', { name: 'Change state' }).click(); await frames(); equal(await geometry(), stable, 'No oscillation near exact equality'); }
        }
      }
      context.log('PASS Catalogue/popup-' + scenario);
    } catch (error) { failures.push(new Error(scenario + ': ' + (error instanceof Error ? error.message : String(error)))); }
  }
  await web.close();
  if (failures.length) throw new AggregateError(failures, 'Popup behaviour failures');
}
