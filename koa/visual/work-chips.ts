import { join } from 'node:path';
import type { Browser } from 'playwright';
import { build } from 'esbuild';
import { Context, equal, require } from './context.ts';
import { builtPage } from '../koa-build-fixture.ts';

export async function workChips(context: Context, browser: Browser): Promise<void> {
  const bundle = await build({
    stdin: { resolveDir: context.root, loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { WorkChip, LatestChip } from './koa/page/work-chip.tsx';
      const topics = ['Flaky e2e client disconnect', 'Docs for page panes', 'Release', 'Review']
        .map((name, id) => ({ id: String(id), name, colour: String(id) }));
      createRoot(document.querySelector('main')).render(<div className="koa-dock"><div className="koa-chips">
        <div id="work"><WorkChip work={{ type: 'turn', topics, since: 0, steps: () => [] }} time="12m 40s" expanded={false} onToggle={() => {}} /></div>
        <LatestChip unread={12} onClick={() => {}} />
      </div></div>);
    ` },
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    alias: { react: join(context.root, 'webview/ui/node_modules/react'), 'react-dom': join(context.root, 'webview/ui/node_modules/react-dom') },
  });
  const session = await browser.newContext({ viewport: { width: 760, height: 84 }, deviceScaleFactor: 2 });
  context.browserContext = session;
  const web = await session.newPage();
  context.browser = web;
  await web.setContent('<html class="ko-ui"><body><main></main></body></html>');
  await web.addStyleTag({ content: builtPage().style });
  await web.addStyleTag({ content: 'body{margin:0;min-height:100vh;background:var(--ko-bg);--side:24px;--measure:100%}main{padding-top:59px}' });
  await web.addScriptTag({ content: bundle.outputFiles[0].text });
  const topics = web.locator('.koa-chip-topic');
  await topics.first().waitFor();
  equal(await topics.allTextContents(), ['Flaky e2e client disconnect', 'Docs for page panes']);
  equal(await web.locator('.koa-chip-more').textContent(), '+2');
  for (const [width, name] of [[760, 'wide'], [400, 'narrow']] as const) {
    await web.setViewportSize({ width, height: 84 });
    for (const theme of ['light', 'dark'] as const) {
      await context.setTheme(theme);
      await web.evaluate(() => document.fonts.ready.then(() => undefined));
      const cut = await topics.evaluateAll(nodes => nodes.map(node => node.scrollWidth > node.clientWidth));
      equal(cut.some(Boolean), name === 'narrow', `${name}: topic names fit or cut before the time and unread count`);
      const ink = await web.evaluate(() => {
        const count = document.querySelector('.ko-count'), comma = document.querySelector('.koa-chip-sep'), name = comma?.previousElementSibling;
        if (!count || !comma || !name) throw Error('Missing chip parts');
        const probe = document.createElement('span');
        count.append(probe);
        probe.style.color = 'var(--accent)';
        const accent = getComputedStyle(probe).color;
        probe.style.color = 'var(--faint-text)';
        const faint = getComputedStyle(probe).color;
        probe.remove();
        return { accent, faint, count: getComputedStyle(count).color, latest: getComputedStyle(count.parentElement ?? count).color,
          comma: getComputedStyle(comma).color, topic: getComputedStyle(name).color, gap: comma.getBoundingClientRect().left - name.getBoundingClientRect().right };
      });
      equal(ink.count, ink.accent, 'The unread count uses the accent ink');
      require(ink.count !== ink.latest, 'The unread count does not use the Latest label ink');
      equal(ink.comma, ink.faint, 'The comma uses the faint ink');
      require(ink.comma !== ink.topic, 'The comma does not use topic ink');
      equal(ink.gap, 0, 'No box gap separates the name and comma');
      if (name === 'narrow') equal(cut[0], true, 'The topic before the comma is truncated');
      await context.pageSnapshot(`${name}-${theme}`, 'testKoaWebviewWorkChips()');
    }
  }
}
