import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { Context, equal, require } from './context.ts';

export async function fields(context: Context, page: Page): Promise<void> {
  const web = await page.context().newPage();
  web.setDefaultTimeout(5000);
  const failures: Error[] = [];
  web.on('pageerror', error => failures.push(error));
  await web.addInitScript(() => {
    const Native = ResizeObserver;
    let active = 0;
    Reflect.set(window, 'ResizeObserver', class extends Native {
      connected = true;
      constructor(callback: ResizeObserverCallback) { super(callback); active++; }
      disconnect(): void { super.disconnect(); if (this.connected) { this.connected = false; active--; } }
    });
    Object.defineProperty(document, 'fieldObservers', { get: () => active });
  });
  const sheets = ['tokens', 'line-field', 'chip', 'cursor-row', 'dot'];
  await web.route('http://fields.test/**', async route => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (!path.includes('.')) await route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><meta charset="utf-8">${sheets.map(name => `<link rel="stylesheet" href="/${name}.css">`).join('')}<style>body{margin:0;padding:16px}#outer{height:400px;overflow:auto}#fixture{font:var(--fs-ui)/var(--lh-ui) var(--prose)}.ko-fixture-component{width:500px}.ko-fixture-before,.ko-fixture-after,.ko-fixture-events{display:block}</style><body class="ko-ui"><div id="outer"><div id="fixture"></div><div style="height:600px"></div></div><script type="module">import {mountFixture} from '/catalogue-fixture.js';const host=document.querySelector('#fixture');Reflect.set(host,'cleanup',mountFixture(host,${JSON.stringify(path)}));</script></body></html>` });
    else {
      require(sheets.some(name => path === name + '.css') || path === 'theme.css' || path === 'catalogue-fixture.js', path);
      await route.fulfill({ contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript', body: readFileSync(join(context.root, path === 'theme.css' ? 'webview/theme.css' : path.endsWith('.js') ? 'build/koa-visual/catalogue/' + path : 'webview/ui/' + path)) });
    }
  });
  const frames = () => web.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
  const scenarios = context.selection?.has('field-metrics') ? ['font', 'width'] : context.selection?.has('field-layout') ? ['font', 'width', 'typing', 'ime', 'cleanup'] : ['font', 'width', 'typing', 'ime', 'chip-node', 'row-key', 'dot', 'cleanup'];
  for (const scenario of scenarios) {
    try {
      await web.emulateMedia({ reducedMotion: 'no-preference' });
      await web.goto('http://fields.test/' + (['chip-node', 'row-key', 'dot'].includes(scenario) ? scenario : 'multiline'));
      await web.locator('[data-fixture]').waitFor();
      const field = web.getByRole('textbox', { name: 'Message' });
      const expectLines = async (count: number) => {
        const box = await field.evaluate(node => { const s = getComputedStyle(node); return { height: node.getBoundingClientRect().height, line: parseFloat(s.lineHeight), padding: parseFloat(s.paddingTop) + parseFloat(s.paddingBottom), written: node instanceof HTMLTextAreaElement ? parseFloat(node.style.height) : NaN }; });
        equal(box.height, box.line * count + box.padding, 'Height includes exactly the content lines and padding');
        require(Number.isInteger(box.height) && Number.isInteger(box.written), 'Measured and written heights are whole pixels');
      };
      if (scenario === 'font') {
        await field.fill('one\ntwo'); await expectLines(2);
        const value = await field.inputValue();
        await web.evaluate(() => document.documentElement.style.setProperty('--ko-font-size', '16px'));
        await frames(); await expectLines(2); equal(await field.inputValue(), value, 'Font change does not change value');
        await web.evaluate(() => document.documentElement.style.setProperty('--ko-font-size', '13px'));
        await frames(); await expectLines(2);
      } else if (scenario === 'width') {
        await web.getByRole('button', { name: 'External wrap' }).click(); await expectLines(1);
        const value = await field.inputValue();
        await web.locator('[data-fixture]').evaluate(node => { if (node instanceof HTMLElement) node.style.width = '120px'; });
        await frames(); await expectLines(3); equal(await field.inputValue(), value);
        await web.locator('[data-fixture]').evaluate(node => { if (node instanceof HTMLElement) node.style.width = '500px'; });
        await frames(); await expectLines(1);
      } else if (scenario === 'typing') {
        equal(await field.getAttribute('aria-invalid'), 'false'); equal(await field.getAttribute('aria-label'), 'Message');
        await field.fill('one'); await expectLines(1);
        await field.press('End'); await field.press('Enter'); await field.pressSequentially('two'); await expectLines(2);
        await field.press('Enter'); await field.pressSequentially('three'); await expectLines(3);
        const pageBefore = await web.evaluate(() => ({ page: scrollY, outer: document.querySelector('#outer')?.scrollTop }));
        await field.press('Enter');
        let scroll = await field.evaluate(node => node.scrollTop);
        for (const char of 'four') { await field.pressSequentially(char); const next = await field.evaluate(node => node.scrollTop); require(next >= scroll, 'Typing does not jump the field scroll backwards'); scroll = next; }
        await expectLines(3);
        require(await field.evaluate(node => node.scrollTop > 0 && node.scrollTop + node.clientHeight >= node.scrollHeight - 1), 'Caret at the end stays in the visible viewport');
        equal(await web.evaluate(() => ({ page: scrollY, outer: document.querySelector('#outer')?.scrollTop })), pageBefore, 'Typing moves neither page nor surrounding scroll');
        require(JSON.parse(await web.locator('.ko-fixture-events').innerText()).includes('enter:false'), 'Enter reaches the caller without prevention');
        await field.focus(); await field.press('ControlOrMeta+A'); await field.press('Backspace'); await expectLines(1);
        await web.getByRole('button', { name: 'External long' }).click(); await expectLines(3); equal(await field.inputValue(), 'one\ntwo\nthree\nfour\nfive');
        await web.getByRole('button', { name: 'External short' }).click(); await expectLines(1);
        await web.getByRole('button', { name: 'Change state' }).click(); equal(await field.getAttribute('aria-invalid'), 'true'); equal(await field.getAttribute('aria-label'), 'Message');
      } else if (scenario === 'ime') {
        await field.focus();
        await field.evaluate(node => {
          if (!(node instanceof HTMLTextAreaElement)) throw Error('Missing textarea');
          node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
          if (!setter) throw Error('Missing native setter');
          setter.call(node, 'one\n日本\nthree\nfour');
          node.dispatchEvent(new InputEvent('input', { bubbles: true, data: '日本', inputType: 'insertCompositionText', isComposing: true }));
        });
        await expectLines(3); equal(await field.inputValue(), 'one\n日本\nthree\nfour');
        await field.evaluate(node => node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '日本' })));
        equal(await field.inputValue(), 'one\n日本\nthree\nfour');
        await field.fill('短い'); await expectLines(1);
      } else if (scenario === 'chip-node') {
        equal(await web.locator('.ko-chip-detail .ko-dot').count(), 1);
        await web.getByRole('button', { name: 'image.png', exact: true }).click();
        await web.getByRole('button', { name: 'Remove image.png', exact: true }).click();
        equal(JSON.parse(await web.locator('.ko-fixture-events').innerText()), ['open', 'remove']);
        equal(await web.locator('.ko-chip button').count(), 2);
      } else if (scenario === 'row-key') {
        for (const [size, width] of [[13, 10], [16, 12]]) {
          await web.evaluate(size => document.documentElement.style.setProperty('--ko-font-size', size + 'px'), size);
          const key = web.locator('.ko-row-key'), row = web.locator('.ko-row');
          const before = await row.boundingBox(), weight = await key.evaluate(node => getComputedStyle(node).fontWeight);
          equal(await key.evaluate(node => node.getBoundingClientRect().width), width);
          await web.getByRole('button', { name: 'Change state' }).click();
          equal(await row.boundingBox(), before); equal(await key.evaluate(node => node.getBoundingClientRect().width), width); equal(await key.evaluate(node => getComputedStyle(node).fontWeight), weight);
        }
      } else if (scenario === 'dot') {
        const dot = web.locator('.ko-dot');
        const animated = await dot.evaluate(node => { const animation = node.getAnimations()[0]; if (!animation) return false; animation.pause(); animation.currentTime = 800; return getComputedStyle(node).animationName === 'ko-dot' && parseFloat(getComputedStyle(node).opacity) < 1; });
        require(animated, 'Running dot really animates');
        const before = await dot.boundingBox();
        await web.emulateMedia({ reducedMotion: 'reduce' });
        equal(await dot.evaluate(node => getComputedStyle(node).animationName), 'none'); equal(await dot.evaluate(node => node.getAnimations().length), 0); equal(await dot.boundingBox(), before);
      } else {
        equal(await web.evaluate(() => Reflect.get(document, 'fieldObservers')), 1, 'One owner-view observer');
        const probe = web.locator('.ko-line-field-metrics');
        equal(await probe.getAttribute('aria-hidden'), 'true');
        equal(await probe.evaluate(node => node.getBoundingClientRect().width), 0);
        equal(await probe.evaluate(node => getComputedStyle(node).position), 'absolute');
        equal(await probe.evaluate(node => node.parentElement === node.previousElementSibling?.parentElement && node.parentElement?.classList.contains('ko-line-field-wrap')), true, 'Probe stays inside the component root');
        await web.locator('#fixture').evaluate(node => Reflect.get(node, 'cleanup')());
        equal(await web.evaluate(() => Reflect.get(document, 'fieldObservers')), 0, 'Unmount disconnects the observer');
      }
      console.log('PASS Catalogue/field-' + scenario);
    } catch (error) { failures.push(new Error(scenario + ': ' + (error instanceof Error ? error.message : String(error)))); }
  }
  await web.close();
  if (failures.length) throw new AggregateError(failures, 'Field behaviour failures');
}
