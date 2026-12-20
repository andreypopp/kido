import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { Context, equal, require } from './context.ts';

export async function components(context: Context, page: Page): Promise<void> {
  const names = ['text-button', 'toggle-words', 'chip', 'pill', 'path-row', 'line-field', 'foot-cells', 'meter', 'band', 'page', 'prose', 'run-line'];
  const web = await page.context().newPage();
  const errors: Error[] = [];
  web.on('pageerror', error => errors.push(error));
  context.cleanup.push(async () => { if (errors.length) throw new AggregateError(errors, 'Component page errors'); });
  await web.route('http://components.test/**', async route => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (names.includes(path)) {
      await route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><meta charset="utf-8"><link rel="stylesheet" href="/tokens.css"><link rel="stylesheet" href="/${path}.css"><style>body{margin:0;padding:16px}#fixture{width:360px;font:var(--fs-ui)/var(--lh-ui) var(--prose)}.ko-fixture-component{width:320px;min-height:40px}.ko-fixture-before,.ko-fixture-after,.ko-fixture-events{display:block}</style><body class="ko-ui"><div id="fixture"></div><script type="module">import {mountFixture} from '/catalogue-fixture.js';mountFixture(document.querySelector('#fixture'),${JSON.stringify(path)});</script></body></html>` });
    } else {
      require(path === 'tokens.css' || path === 'theme.css' || names.some(name => path === name + '.css') || path === 'catalogue-fixture.js', path);
      const file = path === 'theme.css' ? 'webview/theme.css' : path.endsWith('.js') ? 'build/koa-visual/catalogue/' + path : 'webview/ui/' + path;
      await route.fulfill({ contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript', body: readFileSync(join(context.root, file)) });
    }
  });
  for (const name of names) {
    await web.goto('http://components.test/' + name);
    await web.locator('[data-fixture]').waitFor();
    equal(await web.evaluate(() => [...document.querySelectorAll('link[rel=stylesheet]')].map(node => node.getAttribute('href'))), ['/tokens.css', '/' + name + '.css'], name + ' owns its stylesheet');
    const boxes = () => web.locator('[data-fixture], [data-fixture] > *, [data-fixture] button, .ko-fixture-before, .ko-fixture-after').evaluateAll(nodes => nodes.map(node => { const r = node.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }));
    const initial = await boxes();
    const buttons = web.locator('[data-fixture] button:not([disabled])');
    const expected: Record<string, string[]> = { 'text-button': ['rest', 'main', 'danger'], 'toggle-words': ['folder', 'all'], chip: ['open', 'remove'], pill: ['Details'], 'path-row': ['parent', 'current'], prose: ['option', 'more'] };
    const events: string[] = [];
    for (let index = 0; index < await buttons.count(); index++) {
      const button = buttons.nth(index);
      await button.hover();
      equal(await boxes(), initial, name + ' hover does not move boxes');
      await button.click();
      events.push(expected[name][index]);
      equal(JSON.parse(await web.locator('.ko-fixture-events').innerText()), events, name + ' pointer activates once');
      for (const key of ['Enter', 'Space']) {
        await button.focus();
        await web.keyboard.press(key);
        events.push(expected[name][index]);
        equal(JSON.parse(await web.locator('.ko-fixture-events').innerText()), events, name + ' ' + key + ' activates once');
      }
      equal(await boxes(), initial, name + ' focus does not move boxes');
    }
    if (name === 'prose') {
      for (const [label, event] of [['Link', 'link'], ['Mention', 'mention'], ['Path', 'path']]) {
        const link = web.getByRole('link', { name: label, exact: true });
        await link.click();
        events.push(event);
        equal(JSON.parse(await web.locator('.ko-fixture-events').innerText()), events, label + ' pointer activates once');
        await link.focus();
        await web.keyboard.press('Enter');
        events.push(event);
        equal(JSON.parse(await web.locator('.ko-fixture-events').innerText()), events, label + ' Enter activates once');
      }
    }
    if (name === 'text-button') {
      const off = web.getByRole('button', { name: 'Off', exact: true });
      const rect = await off.boundingBox();
      require(rect);
      await web.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
      equal(JSON.parse(await web.locator('.ko-fixture-events').innerText()), events, 'Disabled action does not activate');
      // macOS keyboard-navigation policy can omit implicit button Tab stops; explicit tabindex keeps this fixture independent of the host setting.
      await web.locator('button').evaluateAll(nodes => nodes.forEach(node => node.setAttribute('tabindex', '0')));
      await web.getByRole('button', { name: 'Change state' }).focus();
      for (const label of ['Rest', 'Main', 'Danger']) {
        await web.keyboard.press('Tab');
        equal(await web.evaluate(() => document.activeElement?.textContent), label, 'Tab reaches enabled action');
      }
      await web.keyboard.press('Tab');
      require(await web.evaluate(() => document.activeElement?.textContent !== 'Off'), 'Disabled action takes no Tab focus');
    }
    if (name === 'toggle-words') {
      equal(await web.getByRole('button', { name: 'Folder', exact: true }).getAttribute('aria-pressed'), 'true', 'Callback does not change the controlled value');
      equal(await web.getByRole('button', { name: 'All', exact: true }).getAttribute('aria-pressed'), 'false');
    }
    if (name === 'chip') equal(await web.getByRole('button', { name: 'Remove image.png', exact: true }).count(), 1, 'Remove has its own accessible name');
    if (name === 'pill') equal(await buttons.first().getAttribute('aria-expanded'), 'false');
    if (name === 'path-row') equal(await web.getByRole('button', { name: 'Current', exact: true }).getAttribute('aria-current'), 'page');
    if (name === 'line-field') {
      const field = web.getByRole('textbox', { name: 'Answer', exact: true });
      equal(await field.getAttribute('aria-invalid'), 'false');
      const rest = await field.evaluate(node => getComputedStyle(node).boxShadow);
      await field.focus();
      const focused = await field.evaluate(node => getComputedStyle(node).boxShadow);
      require(rest !== focused && focused !== 'none', 'LineField has a visible focus mark');
      await field.fill('edited');
      equal(JSON.parse(await web.locator('.ko-fixture-events').innerText()), ['edit:edited'], 'LineField reports its edit once');
      equal(await field.inputValue(), 'edited');
      equal(await boxes(), initial, 'Editing changes no box');
    }
    await web.getByRole('button', { name: 'Change state' }).click();
    equal(await boxes(), initial, name + ' selected, disabled, warning or error state does not move boxes');
    if (name === 'toggle-words') equal(await web.getByRole('button', { name: 'All', exact: true }).getAttribute('aria-pressed'), 'true', 'Prop update changes controlled selection');
    if (name === 'line-field') equal(await web.getByRole('textbox', { name: 'Answer' }).getAttribute('aria-invalid'), 'true');
    if (name === 'pill') equal(await buttons.first().getAttribute('aria-expanded'), 'true');
    for (const size of name === 'meter' ? [13, 16, 20] : [13, 16]) {
      await web.evaluate(size => document.documentElement.style.setProperty('--ko-font-size', size + 'px'), size);
      const scaleCases: Record<string, [string, string, number][]> = {
        band: [['.ko-band', 'padding-top', 6], ['.ko-band', 'padding-left', 24]],
        chip: [['.ko-chip', 'gap', 6], ['.ko-chip', 'font-size', 11]],
        pill: [['.ko-pill', 'height', 22], ['.ko-pill', 'gap', 6], ['.ko-pill', 'padding-left', 8], ['.ko-pill', 'font-size', 11]],
        'text-button': [['.ko-text-button', 'font-size', 12]],
        'toggle-words': [['.ko-toggle-words', 'gap', 12]],
        'foot-cells': [['.ko-foot-cells', 'gap', 16], ['.ko-foot-cells', 'min-height', 18]],
        'line-field': [['.ko-line-field', 'padding-bottom', 2]],
      };
      for (const [selector, property, design] of scaleCases[name] ?? []) {
        const actual = await web.locator(selector).first().evaluate((node, property) => parseFloat(getComputedStyle(node).getPropertyValue(property)), property);
        equal(actual, Math.round(design * size / 13), name + ' scales ' + property);
      }
      if (name === 'foot-cells') {
        equal(await web.locator('.ko-foot-cell').evaluateAll(nodes => nodes.slice(0, 2).map(node => node.getBoundingClientRect().width)), [Math.round(80 * size / 13), Math.round(40 * size / 13)], 'Fixed cells use design widths');
      }
      if (name === 'meter') {
        const meter = await web.getByRole('meter').evaluate(node => { const r = node.getBoundingClientRect(); return [r.width, r.height, parseFloat(getComputedStyle(node).borderRadius)]; });
        equal(meter, [Math.round(44 * size / 13), Math.round(4 * size / 13), Math.round(2 * size / 13)], 'Meter dimensions and radius scale');
      }
      if (name === 'path-row') equal(await web.locator('.ko-path-row').evaluate(node => node.getBoundingClientRect().height), Math.round(26 * size / 13));
      if (name === 'run-line') {
        await web.locator('[data-fixture]').evaluate(node => { if (node instanceof HTMLElement) node.style.width = '48px'; });
        equal(await web.locator('.ko-run-mark').evaluate(node => node.getBoundingClientRect().width), Math.round(9 * size / 13), 'Narrow run mark does not shrink');
      }
      const words = web.locator('[data-fixture] button:not([disabled]), [data-fixture] a');
      if (['text-button', 'toggle-words', 'chip', 'path-row', 'prose'].includes(name)) for (let index = 0; index < await words.count(); index++) {
        await web.keyboard.press('Tab');
        await words.nth(index).focus();
        const focus = await words.nth(index).evaluate(node => {
          const style = getComputedStyle(node), probe = node.ownerDocument.createElement('span');
          probe.style.color = 'var(--accent)';
          node.append(probe);
          const accent = getComputedStyle(probe).color;
          probe.remove();
          return { visible: node.matches(':focus-visible'), line: style.textDecorationLine, thickness: style.textDecorationThickness, offset: parseFloat(style.textUnderlineOffset), color: style.textDecorationColor, accent, outline: style.outlineWidth };
        });
        require(focus.visible, name + ' keyboard focus is visible');
        equal(focus.line, 'underline', name + ' owns its keyboard underline');
        equal(focus.thickness, '2px');
        equal(focus.offset, Math.round(3 * size / 13));
        equal(focus.color, focus.accent);
        equal(focus.outline, '0px', 'No browser ring');
      }
    }
  }
  await web.close();
  await page.evaluate(() => {
    const tooltip = document.createElement('div');
    tooltip.className = 'cm-tooltip';
    tooltip.textContent = 'Completion';
    document.querySelector('.ko-catalogue-pane')?.append(tooltip);
  });
  const surfaces = () => page.locator('.ko-popup, .cm-tooltip').evaluateAll(nodes => nodes.map(node => {
    const style = getComputedStyle(node), probe = node.ownerDocument.createElement('span');
    probe.style.color = 'color-mix(in srgb, var(--ko-fg) 30%, var(--ko-bg))';
    node.append(probe);
    const strong = getComputedStyle(probe).color;
    probe.remove();
    return { border: style.borderTopColor, width: style.borderTopWidth, shadow: style.boxShadow, radius: style.borderRadius, strong };
  }));
  await page.evaluate(() => document.documentElement.removeAttribute('data-browser-dark'));
  const light = await surfaces();
  equal(light.length, 2, 'Popup and CodeMirror tooltip are both checked');
  for (const surface of light) require(surface.shadow !== 'none', 'Light floating surfaces have a shadow');
  await page.evaluate(() => document.documentElement.setAttribute('data-browser-dark', ''));
  const dark = await surfaces();
  for (const [index, surface] of dark.entries()) {
    equal(surface.shadow, 'none', 'Dark floating surfaces have no shadow');
    equal(surface.border, surface.strong, 'Dark floating surfaces use the strong line');
    require(surface.border !== light[index].border, 'Dark edge differs from the light edge');
    equal(surface.width, '1px');
    equal(surface.radius, '8px');
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-browser-dark'));
  equal(await surfaces(), light, 'Returning to light restores both floating surfaces');
  await page.locator('.cm-tooltip').evaluate(node => node.remove());
}
