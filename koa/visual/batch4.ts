import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { Context, equal, require } from './context.ts';

export async function batch4(context: Context, page: Page): Promise<void> {
  const web = await page.context().newPage();
  web.setDefaultTimeout(5000);
  const failures: Error[] = [];
  web.on('pageerror', error => failures.push(error));
  const sheets = ['tokens', 'prose', 'list', 'cursor-row', 'band', 'unread', 'diff-lines', 'popup'];
  await web.route('http://batch4.test/**', async route => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (!path.includes('.')) await route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><meta charset="utf-8">${sheets.map(name => `<link rel="stylesheet" href="/${name}.css">`).join('')}<style>body{margin:0;padding:16px;background:var(--ko-bg)}#outer{height:400px;overflow:auto}#fixture{width:500px;font:var(--fs-ui)/var(--lh-ui) var(--prose)}.ko-fixture-component{position:relative}.ko-fixture-before,.ko-fixture-after,.ko-fixture-events{display:block}.ko-fixture-clip .ko-list{max-height:calc(var(--h-row)*3);overflow:auto}.ko-fixture-scroll{height:72px;overflow:auto}.ko-fixture-entry{margin-bottom:14px}.ko-fixture-step{width:var(--s-4)}.ko-fixture-completions{max-height:calc(var(--h-row)*8);overflow:auto}.ko-fixture-completions>div{height:var(--h-row)}#accent{color:var(--accent)}</style><body class="ko-ui"><span hidden id="accent"></span><div class="ko-fixture-step"></div><div id="outer"><div id="fixture"></div><div style="height:400px"></div></div><script type="module">import {mountFixture} from '/catalogue-fixture.js';mountFixture(document.querySelector('#fixture'),${JSON.stringify(path)});</script></body></html>` });
    else {
      require(sheets.some(name => path === name + '.css') || path === 'theme.css' || path === 'catalogue-fixture.js', path);
      await route.fulfill({ contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript', body: readFileSync(join(context.root, path === 'theme.css' ? 'webview/theme.css' : path.endsWith('.js') ? 'build/koa-visual/catalogue/' + path : 'webview/ui/' + path)) });
    }
  });
  const events = async (): Promise<string[]> => JSON.parse(await web.locator('.ko-fixture-events').innerText());
  const scenarios = context.selection?.has('group-bottom') ? ['group-bottom', 'group-scroll-bottom'] : context.selection?.has('quiet') ? ['quiet', 'tooltip'] : ['quiet', 'tooltip', 'group-top', 'group-bottom', 'group-scroll-top', 'group-scroll-bottom', 'unread', 'unread-band', 'code-more', 'diff'];
  for (const scenario of scenarios) {
    try {
      await web.emulateMedia({ reducedMotion: 'no-preference' });
      await web.goto('http://batch4.test/' + scenario);
      await web.locator('[data-fixture]').waitFor({ state: scenario === 'tooltip' ? 'attached' : 'visible' });
      if (scenario === 'quiet') {
        const link = web.getByRole('link', { name: 'Quiet link' });
        for (const dark of [false, true]) for (const size of [13, 16]) {
          await web.evaluate(({ dark, size }) => { document.documentElement.toggleAttribute('data-browser-dark', dark); document.documentElement.style.setProperty('--ko-font-size', size + 'px'); }, { dark, size });
          await web.getByRole('button', { name: 'Change state' }).focus();
          const box = await link.boundingBox();
          const rest = await link.evaluate(node => ({ color: getComputedStyle(node).color, parent: node.parentElement ? getComputedStyle(node.parentElement).color : '', thickness: getComputedStyle(node).textDecorationThickness }));
          equal(rest.color, rest.parent, 'Resting quiet links keep their inherited colour'); equal(rest.thickness, '1px');
          await web.keyboard.press('Tab');
          await link.focus();
          const focus = await link.evaluate(node => { const s = getComputedStyle(node); return { visible: node.matches(':focus-visible'), width: s.textDecorationThickness, color: s.textDecorationColor, outline: s.outlineWidth }; });
          require(focus.visible);
          equal(focus.width, '2px', 'Quiet keyboard focus keeps the 2px underline');
          equal(focus.color, await web.locator('#accent').evaluate(node => getComputedStyle(node).color));
          equal(focus.outline, '0px');
          equal(await link.boundingBox(), box, 'Quiet link focus changes no box');
        }
      } else if (scenario === 'tooltip') {
        await web.locator('.ko-fixture-tooltip').evaluate(node => node.classList.add('cm-tooltip'));
        for (const dark of [false, true]) for (const size of [13, 16]) {
          await web.evaluate(({ dark, size }) => { document.documentElement.toggleAttribute('data-browser-dark', dark); document.documentElement.style.setProperty('--ko-font-size', size + 'px'); }, { dark, size });
          const box = await web.locator('.cm-tooltip').evaluate(node => { const s = getComputedStyle(node), list = node.firstElementChild; if (!list) throw Error('Missing completions'); return { height: node.getBoundingClientRect().height, content: list.getBoundingClientRect().height, borders: parseFloat(s.borderTopWidth) + parseFloat(s.borderBottomWidth), maxWidth: s.maxWidth, maxHeight: s.maxHeight }; });
          equal(box.height, box.content + box.borders, 'Zero-height wrapper does not clip the tooltip');
          equal(box.maxWidth, 'none'); equal(box.maxHeight, 'none');
          require(await web.locator('.ko-fixture-completions').evaluate(node => node.scrollHeight > node.clientHeight), 'The completion list retains its own row limit');
          equal(await web.locator('.ko-fixture-completions').evaluate(node => node.getBoundingClientRect().height / (node.firstElementChild?.getBoundingClientRect().height ?? 1)), 8);
          const shared = await web.locator('.cm-tooltip, .ko-popup').evaluateAll(nodes => nodes.map(node => { const s = getComputedStyle(node); return [s.borderTop, s.borderRadius, s.backgroundColor, s.color, s.font, s.boxShadow]; }));
          equal(shared[0], shared[1], 'Tooltip and Popup keep the same theme surface');
        }
      } else if (scenario.startsWith('group-')) {
        const list = web.getByRole('listbox', { name: 'Grouped' });
        const bottom = scenario.endsWith('bottom');
        const count = scenario.includes('scroll') ? 60 : 6;
        equal(await list.getByRole('option').count(), count, 'Labels add no options');
        await list.focus();
        const outer = await web.locator('#outer').evaluate(node => node.scrollTop);
        if (count === 6) {
          const screen = await list.locator(':scope > *').evaluateAll(nodes => nodes.map(node => ({ text: node.textContent, y: node.getBoundingClientRect().top })).sort((a, b) => a.y - b.y).map(row => row.text));
          equal(screen, bottom ? ['C', 'C1', 'C0', 'B', 'B1', 'B0', 'A', 'A1', 'A0'] : ['A', 'A0', 'A1', 'B', 'B0', 'B1', 'C', 'C0', 'C1'], 'Group labels precede their options on screen');
          const before = await events(), id = await list.getAttribute('aria-activedescendant');
          for (const label of await list.locator('.ko-row-group').all()) { await label.hover(); await label.click(); }
          equal(await events(), before, 'Label pointer movement and clicks do nothing');
          equal(await list.getAttribute('aria-activedescendant'), id);
          await list.focus();
        }
        const keys: [string, number][] = bottom ? [['ArrowUp', 1], ['ArrowDown', 0], ['Home', count - 1], ['End', 0], ['Home', count - 1]] : [['ArrowDown', 1], ['ArrowUp', 0], ['End', count - 1], ['Home', 0], ['End', count - 1]];
        for (const [key, index] of keys) {
          await list.press(key);
          const selected = await list.evaluate(node => { const id = node.getAttribute('aria-activedescendant'), row = id ? node.ownerDocument.getElementById(id) : null; if (!row) return null; const r = row.getBoundingClientRect(), box = node.getBoundingClientRect(); return { option: row.getAttribute('role'), text: row.textContent, selected: row.getAttribute('aria-selected'), inside: r.top >= box.top && r.bottom <= box.bottom }; });
          require(selected);
          equal(selected.option, 'option'); equal(selected.selected, 'true');
          equal(selected.text, count === 60 ? 'Row ' + index : String.fromCharCode(65 + Math.floor(index / 2)) + index % 2, 'The descendant id identifies the marked option, not a label');
          require(selected.inside, 'Keyboard scroll keeps the marked option visible');
          equal(await web.locator('#outer').evaluate(node => node.scrollTop), outer, 'Only the list scrolls');
        }
        if (count === 60) require(await list.evaluate(node => node.scrollTop !== 0), 'The constrained grouped list actually scrolled');
        await list.press('Enter');
        equal((await events()).filter(event => event.startsWith('choose:')), ['choose:' + (count - 1)]);
      } else if (scenario.startsWith('unread')) {
        const target = web.locator('[data-unread-target]');
        await web.locator('.ko-fixture-scroll').evaluate(node => { node.scrollTop = 64; });
        const geometry = () => web.locator('.ko-fixture-entry, [data-unread-target]').evaluateAll(nodes => nodes.map(node => { const r = node.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }));
        const before = await geometry(), scroll = await web.locator('.ko-fixture-scroll').evaluate(node => node.scrollTop);
        const stable = async () => { equal(await geometry(), before, 'Unread changes no row bounds'); equal(await web.locator('.ko-fixture-scroll').evaluate(node => node.scrollTop), scroll, 'Unread changes no scroll position'); };
        await web.getByRole('button', { name: 'Add unread' }).click();
        await stable();
        const normal = await target.evaluate(node => { const s = getComputedStyle(node, '::after'); return { opacity: s.opacity, height: s.height, duration: s.transitionDuration, left: parseFloat(s.left), top: parseFloat(s.top), band: getComputedStyle(node).paddingLeft }; });
        equal(normal.opacity, '1'); equal(normal.height, '1px'); equal(normal.duration, '0.12s'); equal(normal.top, -7, 'Unread sits at the middle of the default gap');
        const mark = await target.evaluate(node => { const probe = node.ownerDocument.createElement('span'); probe.style.width = 'var(--mark)'; probe.style.display = 'block'; node.append(probe); const width = probe.getBoundingClientRect().width; probe.remove(); return width; });
        equal(normal.left, scenario === 'unread-band' ? parseFloat(normal.band) - mark : -mark, 'Unread marker uses the band text inset');
        await target.evaluate(node => { if (node instanceof HTMLElement) node.style.setProperty('--unread-gap', '40px'); });
        equal(await target.evaluate(node => getComputedStyle(node, '::after').top), '-20px', 'Custom unread gap sets half-gap placement');
        await stable();
        await target.evaluate(node => {
          const observer = new MutationObserver(() => {
            if (!node.classList.contains('ko-unread-clearing')) return;
            getComputedStyle(node, '::after').opacity;
            const fade = node.getAnimations({ subtree: true })[0];
            if (fade) { fade.pause(); Reflect.set(node, 'fade', fade); }
            observer.disconnect();
          });
          observer.observe(node, { attributes: true, attributeFilter: ['class'] });
        });
        await web.getByRole('button', { name: 'Clear unread' }).click();
        await target.evaluate(node => { const fade: Animation | undefined = Reflect.get(node, 'fade'); if (!fade) throw Error('Missing opacity transition'); fade.currentTime = 60; });
        const halfway = await target.evaluate(node => parseFloat(getComputedStyle(node, '::after').opacity));
        require(halfway > 0 && halfway < 1, 'Clearing really fades');
        await stable();
        await target.evaluate(node => { const fade: Animation = Reflect.get(node, 'fade'); fade.finish(); });
        equal(await target.evaluate(node => getComputedStyle(node, '::after').opacity), '0');
        await web.getByRole('button', { name: 'Remove unread' }).click();
        await stable();
        equal(await target.evaluate(node => getComputedStyle(node, '::after').content), 'none');
        await web.emulateMedia({ reducedMotion: 'reduce' });
        await web.getByRole('button', { name: 'Add unread' }).click();
        await target.evaluate(node => getComputedStyle(node, '::after').opacity);
        await web.getByRole('button', { name: 'Clear unread' }).click();
        equal(await target.evaluate(node => getComputedStyle(node, '::after').transitionDuration), '0s');
        equal(await target.evaluate(node => getComputedStyle(node, '::after').opacity), '0');
        await stable();
        await web.emulateMedia({ reducedMotion: 'no-preference' });
      } else if (scenario === 'code-more') {
        for (const size of [13, 16]) {
          await web.evaluate(size => document.documentElement.style.setProperty('--ko-font-size', size + 'px'), size);
          const lines = () => web.locator('pre code').evaluate(node => { const range = node.ownerDocument.createRange(); range.selectNodeContents(node); return [...range.getClientRects()].map(r => [r.x, r.y, r.width, r.height]); });
          const before = await lines();
          require(before.length >= 2);
          const height = await web.locator('.ko-prose').evaluate(node => node.getBoundingClientRect().height);
          await web.getByRole('button', { name: 'Change state' }).click();
          equal(await lines(), before, 'More moves no existing code line');
          const placement = await web.locator('.ko-prose').evaluate(node => { const pre = node.querySelector('pre'), more = node.querySelector('.ko-more'); if (!pre || !more) throw Error('Missing code controls'); return { end: pre.getBoundingClientRect().bottom, top: more.getBoundingClientRect().top, more: more.getBoundingClientRect().height, line: parseFloat(getComputedStyle(pre).lineHeight), height: node.getBoundingClientRect().height }; });
          equal(placement.top, placement.end); equal(placement.more, placement.line); equal(placement.height - height, placement.line);
          await web.getByRole('button', { name: 'Change state' }).click();
        }
      } else {
        for (const dark of [false, true]) for (const size of [13, 16]) {
          await web.evaluate(({ dark, size }) => { document.documentElement.toggleAttribute('data-browser-dark', dark); document.documentElement.style.setProperty('--ko-font-size', size + 'px'); }, { dark, size });
          const step = await web.locator('.ko-fixture-step').evaluate(node => node.getBoundingClientRect().width);
          for (const line of await web.locator('.ko-diff-line').all()) {
            const tint = await line.evaluate(node => { const range = node.ownerDocument.createRange(); range.selectNodeContents(node); return { start: node.getBoundingClientRect().left, text: range.getBoundingClientRect().left, parent: node.parentElement?.parentElement?.getBoundingClientRect().left, background: getComputedStyle(node).backgroundColor, page: getComputedStyle(node.ownerDocument.body).backgroundColor }; });
            equal(tint.text - tint.start, step, 'Diff tint starts exactly s-4 before text'); equal(tint.text, tint.parent, 'Diff text stays on its parent text edge'); require(tint.background !== tint.page && tint.background !== 'rgba(0, 0, 0, 0)');
          }
        }
      }
      console.log('PASS Catalogue/b4-' + scenario);
    } catch (error) { failures.push(new Error(scenario + ': ' + (error instanceof Error ? error.message : String(error)))); }
  }
  await web.close();
  if (failures.length) throw new AggregateError(failures, 'Batch4 behaviour failures');
}
