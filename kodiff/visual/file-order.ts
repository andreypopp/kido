import assert from 'node:assert/strict';
import { js } from '../../koa/visual/capture.ts';
import { harness, routeInput, ready } from './harness.ts';
const run = await harness();
try {
  const page = await run.browser.newPage({ viewport: { width: 1100, height: 820 } });
  const paths = ['Cargo.lock', 'README.md', 'app/x', 'docs/y', 'ko/src/z', 'alpha.ts', 'Beta.ts'];
  const patch = paths.map(path => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`).join('');
  await routeInput(page, { type: 'diff', source: { type: 'stdin' } }, patch);
  await page.goto(run.url); await ready(page);
  const tree = await js<string[]>(page, `Array.from(document.querySelector('file-tree-container').shadowRoot.querySelectorAll('[data-item-type="file"]'), row => row.dataset.itemPath)`);
  const expected = ['app/x', 'docs/y', 'ko/src/z', 'alpha.ts', 'Beta.ts', 'Cargo.lock', 'README.md'];
  assert.deepEqual(tree, expected);
  const headers = await page.locator('.fh .path').allTextContents();
  assert.deepEqual(headers, tree, 'diff headers follow tree display order');
  await page.locator('#diff').focus();
  await page.keyboard.press('g');
  for (let index = 0; index < expected.length; index++) {
    assert.ok((await page.locator('#cursor-description').textContent())?.startsWith(`${expected[index]},`), `${index}: ${await page.locator('#cursor-description').textContent()}`);
    if (index + 1 < expected.length) await page.keyboard.press('J');
  }
  await page.close();
  process.stdout.write('PASS tree and diff share file order; J walks that order\n');
} finally { await run.close(); }
