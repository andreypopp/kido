import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { Context, equal, require } from './context.ts';

export async function paths(context: Context, page: Page): Promise<void> {
  const web = await page.context().newPage();
  web.setDefaultTimeout(5000);
  const failures: Error[] = [];
  web.on('pageerror', error => failures.push(error));
  const sheets = ['tokens', 'path-row', 'band', 'notice-line'];
  await web.route('http://paths.test/**', async route => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (!path.includes('.')) {
      await route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><meta charset="utf-8">${sheets.map(name => `<link rel="stylesheet" href="/${name}.css">`).join('')}<style>body{margin:0;padding:16px}#fixture{font:var(--fs-ui)/var(--lh-ui) var(--prose)}.ko-fixture-component{width:180px}.ko-fixture-before,.ko-fixture-after,.ko-fixture-events{display:block}</style><body class="ko-ui"><div id="fixture"></div><script type="module">import {mountFixture} from '/catalogue-fixture.js';mountFixture(document.querySelector('#fixture'),${JSON.stringify(path)});</script></body></html>` });
    } else {
      require(sheets.some(name => path === name + '.css') || path === 'theme.css' || path === 'catalogue-fixture.js', path);
      const file = path === 'theme.css' ? 'webview/theme.css' : path.endsWith('.js') ? 'build/koa-visual/catalogue/' + path : 'webview/ui/' + path;
      await route.fulfill({ contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript', body: readFileSync(join(context.root, file)) });
    }
  });
  const frames = () => web.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  for (const scenario of ['bound', 'callback', 'focus-resize', 'document', 'band', 'notice', 'popup']) {
    try {
      if (scenario === 'popup') {
        const example = page.locator('.ko-catalogue-narrow');
        const more = example.getByRole('button', { name: /more/ });
        await more.focus();
        await more.press('Enter');
        const popup = page.getByRole('dialog', { name: 'Ancestors' });
        equal(await popup.count(), 1, 'Overflow uses the actual Popup');
        await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'listbox' && document.activeElement.getAttribute('aria-label') === 'Ancestors');
        await page.keyboard.press('End');
        equal(await popup.getByRole('option').last().getAttribute('aria-selected'), 'true');
        await page.keyboard.press('Escape');
        await popup.waitFor({ state: 'detached' });
        equal(await more.evaluate(node => node === node.ownerDocument.activeElement), true, 'Escape restores trigger focus');
        await more.press('Space');
        await popup.waitFor();
        await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'listbox' && document.activeElement.getAttribute('aria-label') === 'Ancestors');
        await page.keyboard.press('Home');
        const label = await popup.getByRole('option').first().textContent();
        await page.keyboard.press('Enter');
        await popup.waitFor({ state: 'detached' });
        equal(await page.getByLabel('Chosen ancestor').textContent(), label, 'The real ancestor action runs');
        equal(await more.evaluate(node => node === node.ownerDocument.activeElement), true, 'Choosing restores trigger focus');
        continue;
      }
      await web.goto('http://paths.test/' + (scenario === 'band' ? 'band-direct' : scenario === 'notice' ? 'notice-clamp' : 'path-adaptive'));
      await web.locator('[data-fixture]').waitFor();
      await frames();
      const nav = web.locator('nav.ko-path-row');
      const more = nav.getByRole('button', { name: /more/ });
      if (scenario === 'bound') {
        await more.waitFor();
        await web.getByRole('button', { name: 'Two crumbs' }).click();
        await frames();
        equal(await nav.getByRole('button', { name: 'First', exact: true }).count(), 1);
        equal(await nav.getByRole('button', { name: 'Current', exact: true }).count(), 1, 'Current is never collapsed');
        equal(await more.count(), 0, 'No middle ancestors means no overflow');
        await web.getByRole('button', { name: 'Three crumbs' }).click();
        await frames();
        await more.press('Enter');
        require((await web.locator('.ko-fixture-events').innerText()).includes('more:Ancestor1'), 'Only middle ancestors reach the callback');
        const prior = await more.elementHandle();
        require(prior);
        await web.getByRole('button', { name: 'Toggle more' }).click();
        await frames();
        equal(await more.count(), 0, 'Removing onMore removes the button');
        equal(await prior.evaluate(node => node.isConnected), false, 'The removed trigger is disconnected');
        equal(await nav.getByRole('button', { name: 'Current', exact: true }).count(), 1);
        await web.getByRole('button', { name: 'Toggle more' }).click();
        await frames();
        await more.press('Space');
        equal(await more.evaluate(node => node.isConnected), true, 'Restoring onMore supplies a live new trigger');
        equal(await prior.evaluate(node => node.isConnected), false);
        require((await web.locator('.ko-fixture-events').innerText()).includes('more:Ancestor1'));
      } else if (scenario === 'callback') {
        await more.waitFor();
        const trigger = await more.elementHandle();
        require(trigger);
        await more.focus();
        await more.press('Enter');
        await frames();
        equal(await trigger.evaluate(node => node.isConnected && node === node.ownerDocument.activeElement), true, 'New input arrays preserve the focused button');
        equal(JSON.parse(await web.locator('.ko-fixture-events').innerText()), ['more:Ancestor1,Ancestor2,Ancestor3'], 'Middle ancestors stay in source order');
        await web.getByRole('button', { name: 'Rename' }).click();
        await frames();
        equal(await trigger.evaluate(node => node.isConnected), true, 'Label changes preserve trigger identity');
        await more.press('Space');
        require((await web.locator('.ko-fixture-events').innerText()).includes('more:Renamed1,Renamed2,Renamed3'), 'Callback sees current labels');
      } else if (scenario === 'focus-resize') {
        await more.waitFor();
        const trigger = await more.elementHandle();
        require(trigger);
        await more.focus();
        const before = await more.getAttribute('aria-label');
        for (const width of [184, 180, 184, 180]) {
          const seen = await web.locator('[data-fixture]').evaluate(async (node, width) => {
            if (!(node instanceof HTMLElement)) throw Error('Missing fixture');
            node.style.width = width + 'px';
            const labels: (string | null)[] = [];
            for (let frame = 0; frame < 3; frame++) { await new Promise(resolve => requestAnimationFrame(resolve)); labels.push(node.querySelector('nav > .ko-path-more button')?.getAttribute('aria-label') ?? null); }
            return labels;
          }, width);
          equal(seen, [before, before, before], 'No expanded intermediate frame');
          equal(await trigger.evaluate(node => node.isConnected && node === node.ownerDocument.activeElement), true, 'Resize preserves the focused control');
        }
        await web.locator('[data-fixture]').evaluate(node => { if (node instanceof HTMLElement) node.style.width = '720px'; });
        await frames();
        equal(await more.count(), 0, 'Full width restores the middle ancestors');
        equal(await nav.getByRole('button', { name: 'Ancestor1', exact: true }).evaluate(node => node === node.ownerDocument.activeElement), true, 'Expansion restores focus to the first returned ancestor');
      } else if (scenario === 'document') {
        await web.evaluate(async () => {
          const frame = document.createElement('iframe');
          frame.srcdoc = '<link rel="stylesheet" href="http://paths.test/tokens.css"><link rel="stylesheet" href="http://paths.test/path-row.css"><body class="ko-ui"><div id="host" style="width:180px"></div></body>';
          const loaded = new Promise(resolve => { frame.onload = resolve; });
          document.body.append(frame);
          await loaded;
          const owner = frame.contentDocument, view = owner?.defaultView;
          if (!owner || !view) throw Error('Missing frame');
          const Native = view.ResizeObserver;
          let active = 0;
          view.ResizeObserver = class extends Native {
            connected = true;
            constructor(callback: ResizeObserverCallback) { super(callback); active++; }
            disconnect(): void { super.disconnect(); if (this.connected) { this.connected = false; active--; } }
          };
          Object.defineProperty(frame, 'observers', { get: () => active });
          const host = owner.querySelector('#host');
          if (!(host instanceof view.HTMLElement)) throw Error('Missing frame host');
          const source = 'http://paths.test/catalogue-fixture.js';
          const module = await import(source);
          Reflect.set(frame, 'cleanup', module.mountFixture(host, 'path-adaptive'));
        });
        await web.waitForFunction(() => document.querySelector('iframe')?.contentDocument?.querySelector('nav > .ko-path-more button') != null);
        equal(await web.locator('iframe').evaluate(node => Reflect.get(node, 'observers')), 1, 'Observer belongs to the owner document');
        await web.locator('iframe').evaluate(node => Reflect.get(node, 'cleanup')());
        equal(await web.locator('iframe').evaluate(node => Reflect.get(node, 'observers')), 0, 'Unmount disconnects the observer');
      } else if (scenario === 'band') {
        for (const size of [13, 16]) {
          await web.evaluate(size => document.documentElement.style.setProperty('--ko-font-size', size + 'px'), size);
          const boxes = () => web.locator('.ko-band, .ko-band-row-remove, .ko-fixture-after').evaluateAll(nodes => nodes.map(node => { const r = node.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }));
          const initial = await boxes();
          const remove = web.getByRole('button', { name: 'Remove', exact: true });
          await remove.hover();
          equal(await boxes(), initial);
          await web.keyboard.press('Tab');
          await remove.focus();
          equal(await boxes(), initial);
          await web.getByRole('button', { name: 'Change state' }).click();
          equal(await boxes(), initial, 'Off changes no Band or remove-mark box');
          const opacity = await web.locator('.ko-band').evaluate(node => { const text = [...node.childNodes].find(child => child.nodeType === Node.TEXT_NODE && child.textContent?.includes('Direct text')); const parent = text?.parentElement ?? node.querySelector('.ko-band-content'); return parent ? getComputedStyle(parent).opacity : undefined; });
          equal(opacity, size === 13 ? '0.45' : '1', 'Direct text dims with the content');
        }
      } else {
        for (const size of [13, 16]) {
          await web.evaluate(size => document.documentElement.style.setProperty('--ko-font-size', size + 'px'), size);
          const line = await web.locator('.ko-notice-text').evaluate(node => { const style = getComputedStyle(node); return { height: node.getBoundingClientRect().height, line: parseFloat(style.lineHeight), scroll: node.scrollHeight }; });
          equal(line.height, line.line * 3, 'Notice displays exactly three lines');
          require(line.scroll > line.height, 'The fixture really has more than three lines');
        }
      }
      console.log('PASS Catalogue/path-' + scenario);
    } catch (error) { failures.push(new Error(scenario + ': ' + (error instanceof Error ? error.message : String(error)))); }
  }
  await web.close();
  if (failures.length) throw new AggregateError(failures, 'Path and Band failures');
}
