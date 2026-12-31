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
  const todo = { kind: 'connected', key: 'todo-a', name: 'todo', title: 'Todo', id: '1', connectedAt: 1742380500000, tools: ['todo.list'] };
  const copy = { ...todo, key: 'todo-b', connectedAt: todo.connectedAt + 1000 };
  const next = { ...todo, kind: 'ready', key: 'notes-a', name: 'notes', title: 'Notes', id: '2', tools: ['notes.read'] };
  const failure = { kind: 'failed', path: '.koapp/services/tasks.ts', error: 'Service file cannot load.' };
  const shot = name => page.screenshot({ path: `${output}/${name}.png`, fullPage: true });
  const filter = page.getByRole('textbox', { name: 'Filter apps' });
  const serviceFilter = page.getByRole('textbox', { name: 'Filter services and tools' });
  const file = page.getByTitle('Open .koapp/apps/todo.ts beside the dashboard. ⌘-click opens a new tab.');
  const services = page.getByRole('button', { name: 'Services', exact: true });
  const back = page.getByRole('button', { name: 'Back to Apps' });
  const status = page.getByRole('status');
  const details = page.getByRole('region', { name: 'Service details' });
  const selected = page.getByRole('button', { pressed: true });
  const row = key => page.locator(`[data-entry="connection:${key}"]`);
  const dark = value => page.evaluate(value => document.documentElement.toggleAttribute('data-browser-dark', value), value);

  await page.clock.install();
  await page.goto('http://dashboard.test/');
  await verify(page.getByRole('heading', { name: 'Apps' })).toBeVisible();
  assert.deepEqual(requests[0], { path: '/@rpc/dashboard/snapshot', build, method: 'POST', body: '[]' });
  await shot('apps-light');
  await page.keyboard.press('/');
  await filter.fill('todo.ts');
  await filter.press('ArrowDown');
  await verify(file).toBeFocused();
  await file.press('Space');
  const launched = await request(launches, 0, '/@rpc/dashboard/open', '["todo.ts","beside"]');
  await verify(file).toHaveAttribute('aria-disabled', 'true');
  await filter.focus();
  await filter.press('ArrowLeft');
  const caret = await filter.evaluate(node => node.selectionStart);
  await reply(0, [todo, copy, next, failure, { ...failure, error: 'Service module is missing.' }]);
  await read(1);
  await verify(filter).toBeFocused();
  assert.equal(await filter.evaluate(node => node.selectionStart), caret);
  await verify(file).toHaveAttribute('aria-disabled', 'true');
  await dark(true);
  await shot('apps-dark');
  await services.press('Enter');
  await verify(status).toHaveText('Live');
  await verify(page.locator('.totals')).toHaveText('3 connections · 1 ready · 2 tools · 2 failed');
  await verify(page.locator('.short-time')).toHaveCount(2);
  await verify(serviceFilter).toBeFocused();
  await serviceFilter.press('ArrowDown');
  await verify(row('todo-a')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await verify(row('todo-b')).toBeFocused();
  await verify(selected).toHaveAttribute('data-entry', 'connection:todo-a');
  await launched.fulfill({ status: 500, json: { message: 'Cannot open this app.' } });
  await verify(page.getByRole('heading', { name: 'Services' })).toBeVisible();
  await reply(1, [{ ...todo, kind: 'ready' }, copy, next, failure, { ...failure, error: 'Service module is missing.' }]);
  await verify(row('todo-a')).toContainText('Ready');
  await verify(row('todo-b')).toBeFocused();
  await shot('services-dark');
  await dark(false);
  await shot('services-light');
  const failed = page.getByRole('button', { name: 'tasks.ts Failed', exact: true });
  await failed.nth(1).click();
  await verify(details).toContainText('Service module is missing.');
  await verify(page.getByText('Service file cannot load.')).toHaveCount(0);
  await failed.first().click();
  await verify(details).toContainText('Service file cannot load.');
  await verify(page.getByText('Service module is missing.')).toHaveCount(0);
  await row('todo-a').click();
  await row('todo-b').focus();
  const delayed = await read(2);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 100));
  await page.clock.fastForward(3100);
  await verify(status).toHaveText('Disconnected');
  await verify(page.locator('.reason')).toContainText('Reconnecting…');
  await verify(page.locator('.totals, .service, .inspector')).toHaveCount(0);
  await verify(back).toBeFocused();
  assert.equal(reads.length, 3);
  await page.clock.fastForward(16000);
  await verify.poll(() => page.evaluate(() => window.abortedReads)).toBe(1);
  await verify(page.locator('.reason')).not.toContainText('Reconnecting…');
  await delayed.fulfill({ json: { kind: 'live', rows: [failure] } }).catch(() => {});
  await verify(page.locator('.totals, .service, .inspector')).toHaveCount(0);
  await page.clock.runFor(999);
  assert.equal(reads.length, 3);
  await page.clock.runFor(1);
  await (await request(reads, 3, '/@rpc/dashboard/services', '[]')).fulfill({ json: { kind: 'live', rows: [copy, todo, next] } });
  await page.clock.resume();
  await verify(selected).toHaveAttribute('data-entry', 'connection:todo-a');
  await verify(back).toBeFocused();
  await serviceFilter.fill('todo');
  await verify(page.locator('.service')).toHaveCount(2);
  await serviceFilter.press('Escape');
  await row('notes-a').focus();
  await (await read(4)).fulfill({ json: { kind: 'unavailable', reason: 'The service snapshot is too large.' } });
  await verify(status).toHaveText('Unavailable');
  await verify(page.locator('.totals, .service, .inspector')).toHaveCount(0);
  await reply(5, [copy, next]);
  await verify(selected).toHaveAttribute('data-entry', 'connection:notes-a');
  await verify(back).toBeFocused();

  await back.press('Enter');
  await verify(services).toBeFocused();
  await verify(filter).toHaveValue('todo.ts');
  await verify(file).toHaveAttribute('aria-disabled', 'false');
  await verify(page.getByRole('alert')).toContainText('Cannot open todo.ts.');
  await services.press('Enter');
  await (await read(6)).fulfill({ status: 409, json: { reload: true } });
  await verify(page.getByText('This dashboard no longer has a service feed.')).toBeVisible();
  await verify(page.locator('.totals, .service, .inspector')).toHaveCount(0);
  assert.equal(starts, 1);
  await back.press('Enter');
  place = { open: 'todo.ts', kept: { id: 'notes', reason: 'Todo asks before it closes. Close it, then open Notes again.' } };
  await filter.fill('notes');
  await filter.press('Meta+Enter');
  await (await request(launches, 1, '/@rpc/dashboard/open', '["notes","tab"]')).fulfill({ json: { pane: 'pane_9' } });
  await verify.poll(() => page.evaluate(() => window.focused)).toEqual(['pane_9']);
  await verify(page.getByText(place.kept.reason)).toBeVisible();
  await verify(page.getByText('Cannot open notes.')).toHaveCount(0);
  await page.setViewportSize({ width: 400, height: 600 });
  await shot('apps-kept-400-light');
  await dark(true);
  await shot('apps-kept-400-dark');
  await dark(false);
  await page.keyboard.press('Control+d');
  await verify.poll(() => requests.at(-1)?.path).toBe('/@rpc/@stop-build');
  assert.deepEqual(requests.at(-1), { path: '/@rpc/@stop-build', build, method: 'POST', body: null });

  await page.reload();
  const pending = await read(7);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await verify(page.getByRole('heading')).toHaveCount(0);
  await pending.fulfill({ json: { kind: 'live', rows: [todo] } }).catch(() => {});
  await verify(page.locator('.service')).toHaveCount(0);

  assert.deepEqual(errors, []);
  console.log(output);
} finally { await browser.close(); }
