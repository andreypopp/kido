import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { webkit } from '../../../koa/node_modules/playwright/index.mjs';
import { expect } from '../../../koa/node_modules/playwright/test.mjs';
import { renderDashboard } from './document.ts';

const asset = new URL('../../../build/koapp/share/koapp-dashboard/index.html', import.meta.url);
const template = await readFile(asset, 'utf8');
const build = 'current-dashboard';
const html = renderDashboard(template, build);
const output = await mkdtemp('/tmp/koapp-dashboard-live-');
const browser = await webkit.launch({ timeout: 5000 });
try {
  const page = await browser.newPage({ viewport: { width: 520, height: 600 }, locale: 'en-US', timezoneId: 'UTC' });
  page.setDefaultTimeout(4500);
  const verify = expect.configure({ timeout: 4500 });
  const requests = [], reads = [], launches = [], errors = [];
  let place = {};
  let starts = 0;
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.focused = [];
    window.ko = { focus: pane => { window.focused.push(pane); } };
    const until = String(Date.now() + 10000);
    sessionStorage.setItem('ko.control-d', until);
    sessionStorage.setItem('ko.control-d.previous-dashboard', until);
    window.abortedReads = 0;
    const fetch = window.fetch;
    window.fetch = (input, options) => {
      if (input === '/@rpc/dashboard/services') options.signal.addEventListener('abort', () => { window.abortedReads++; }, { once: true });
      return fetch(input, options);
    };
  });
  await page.route('http://dashboard.test/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/') { starts++; return route.fulfill({ contentType: 'text/html', body: html }); }
    requests.push({ path, build: request.headers()['x-app-build'], method: request.method(), body: request.postData() });
    if (path === '/@rpc/dashboard/snapshot') return route.fulfill({ json: {
      project: '/Users/user/Workspace/tasks',
      apps: [
        { id: 'notes', kind: 'directory', name: 'Notes', description: 'Read the team log.' },
        { id: 'todo.ts', kind: 'file', name: 'Todo', description: '' },
        { id: 'todo', kind: 'directory', name: 'Todo', description: 'Track shared tasks.' },
      ],
      issues: [], services: { kind: 'connecting' },
    } });
    if (path === '/@rpc/dashboard/services') { reads.push(route); return; }
    if (path === '/@rpc/dashboard/open') { launches.push(route); return; }
    if (path === '/@rpc/dashboard/tables') return route.fulfill({ json: [{ service: 'todo', name: 'tasks' }, { service: 'notes', name: 'entries' }] });
    if (path === '/@rpc/dashboard/logs') return route.fulfill({ json: [] });
    if (path === '/@rpc/dashboard/place') return route.fulfill({ json: place });
    if (path === '/@rpc/@stop-build') return route.fulfill({ status: 204 });
    return route.fulfill({ status: 404 });
  });
  const request = async (pending, index, path, body) => {
    await verify.poll(() => pending.length).toBe(index + 1);
    assert.deepEqual(requests.findLast(value => value.path === path), { path, build, method: 'POST', body });
    return pending[index];
  };
  const read = async index => {
    if (index > 0 && reads.length === index) await page.clock.runFor(1000);
    return request(reads, index, '/@rpc/dashboard/services', '[]');
  };
  const reply = async (index, rows) => (await read(index)).fulfill({ json: { kind: 'live', rows } });
  const todo = { kind: 'ready', key: 'todo-a', name: 'todo', title: 'Todo', id: '1', connectedAt: 1742380500000, tools: ['todo.list'] };
  const next = { ...todo, key: 'notes-a', name: 'notes', id: '2', tools: ['notes.read'] };
  const failure = { kind: 'failed', path: '.koapp/services/tasks.ts', error: 'Service file cannot load.' };
  const shot = name => page.screenshot({ path: `${output}/${name}.png`, fullPage: true });
  const row = id => page.locator(`[data-entry="${id}"]`);
  const fold = row('fold');
  const file = row('app:todo.ts');
  const filter = page.getByRole('textbox', { name: 'Filter' });
  const foot = page.locator('.foot');
  const dark = value => page.evaluate(value => document.documentElement.toggleAttribute('data-browser-dark', value), value);

  await page.clock.install();
  await page.goto('http://dashboard.test/');
  await verify(page.getByRole('heading')).toHaveText('tasks');
  assert.deepEqual(requests[0], { path: '/@rpc/dashboard/snapshot', build, method: 'POST', body: '[]' });
  await verify(foot).toHaveText('Services start…');
  await shot('apps-light');
  await page.keyboard.press('t');
  await filter.press('ArrowDown');
  await filter.fill('todo.ts');
  await filter.press('ArrowDown');
  await verify(file).toBeFocused();
  await file.press('Space');
  const launched = await request(launches, 0, '/@rpc/dashboard/open', '["todo.ts","beside"]');
  await verify(file.locator('.state')).toHaveText('Opening…');
  await filter.focus();
  await filter.press('ArrowLeft');
  const caret = await filter.evaluate(node => node.selectionStart);
  await reply(0, [todo, next, failure]);
  await read(1);
  await verify(filter).toBeFocused();
  assert.equal(await filter.evaluate(node => node.selectionStart), caret);
  await verify(fold).toHaveText('›2 of 3 services run');
  await launched.fulfill({ status: 500, json: { message: 'Cannot open this app.' } });
  await verify(page.getByRole('alert')).toHaveText('Cannot open this app.');
  await fold.click();
  await row('service:0:todo').click();
  await verify(page.locator('.detail dd').nth(1)).toHaveText('tasks');
  assert.deepEqual(requests.findLast(value => value.path === '/@rpc/dashboard/tables'), { path: '/@rpc/dashboard/tables', build, method: 'POST', body: '[]' });
  await reply(1, [todo, next, failure]);
  await dark(true);
  await shot('services-dark');
  await dark(false);
  await row('service:0:todo').focus();
  const delayed = await read(2);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 100));
  await page.clock.fastForward(3100);
  await verify(foot).toHaveText('Services do not run. koapp starts them again…');
  await verify(file).toBeFocused();
  assert.equal(reads.length, 3);
  await page.clock.fastForward(16000);
  await verify.poll(() => page.evaluate(() => window.abortedReads)).toBe(1);
  await delayed.fulfill({ json: { kind: 'live', rows: [failure] } }).catch(() => {});
  await verify(page.locator('.row.service')).toHaveCount(0);
  await page.clock.runFor(999);
  assert.equal(reads.length, 3);
  await page.clock.runFor(1);
  await (await request(reads, 3, '/@rpc/dashboard/services', '[]')).fulfill({ json: { kind: 'live', rows: [todo, next] } });
  await page.clock.resume();
  await verify(fold).toHaveText('›2 services run');
  await verify(row('service:0:todo')).toHaveAttribute('aria-expanded', 'true');
  await (await read(4)).fulfill({ json: { kind: 'unavailable', reason: 'The service snapshot is too large.' } });
  await verify(foot).toHaveText('The service snapshot is too large.');
  await (await read(5)).fulfill({ status: 409, json: { reload: true } });
  await verify(foot).toHaveText('This dashboard no longer has a service feed.');
  assert.equal(starts, 1);

  place = { open: 'todo.ts', kept: { id: 'notes', reason: 'Todo asks before it closes. Close it, then open Notes again.' } };
  await filter.fill('notes');
  await filter.press('Meta+Enter');
  await (await request(launches, 1, '/@rpc/dashboard/open', '["notes","tab"]')).fulfill({ json: { pane: 'pane_9' } });
  await verify.poll(() => page.evaluate(() => window.focused)).toEqual(['pane_9']);
  await verify(page.getByText(place.kept.reason)).toBeVisible();
  await verify(page.locator('.reason')).toHaveCount(0);
  await filter.press('Escape');
  await verify(file).toHaveAttribute('aria-current', 'true');
  await page.setViewportSize({ width: 400, height: 600 });
  await shot('apps-kept-400-light');
  await dark(true);
  await shot('apps-kept-400-dark');
  await dark(false);
  await page.keyboard.press('Control+d');
  await verify.poll(() => requests.at(-1)?.path).toBe('/@rpc/@stop-build');
  assert.deepEqual(requests.at(-1), { path: '/@rpc/@stop-build', build, method: 'POST', body: null });

  await page.reload();
  const pending = await read(6);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await verify(page.getByRole('heading')).toHaveCount(0);
  await pending.fulfill({ json: { kind: 'live', rows: [todo] } }).catch(() => {});
  await verify(page.locator('.row')).toHaveCount(0);

  assert.deepEqual(errors, []);
  console.log(output);
} finally { await browser.close(); }
