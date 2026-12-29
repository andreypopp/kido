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
  const page = await browser.newPage({ viewport: { width: 520, height: 600 }, locale: 'en-US' });
  page.setDefaultTimeout(2500);
  const verify = expect.configure({ timeout: 2500 });
  const requests = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const until = String(Date.now() + 10000);
    sessionStorage.setItem('ko.control-d', until);
    sessionStorage.setItem('ko.control-d.previous-dashboard', until);
    const fetch = window.fetch;
    window.dashboardRequests = [];
    window.fetch = (...args) => {
      window.dashboardRequests.push(String(args[0]));
      return fetch(...args);
    };
  });
  await page.route('http://dashboard.test/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: html });
    requests.push({ path, build: request.headers()['x-app-build'], method: request.method(), body: request.postData() });
    if (path === '/@rpc/dashboard/snapshot') return route.fulfill({ json: {
      project: '/Users/user/Workspace/tasks',
      apps: [
        { id: 'notes', kind: 'directory', name: 'Notes', description: 'Read the team log.' },
        { id: 'todo.ts', kind: 'file', name: 'Todo', description: '' },
        { id: 'todo', kind: 'directory', name: 'Todo', description: 'Track shared tasks.' },
      ],
      issues: [], services: { kind: 'unavailable', reason: 'This build does not run services.' },
    } });
    if (path === '/@rpc/dashboard/open' || path === '/@rpc/@stop-build') return route.fulfill({ status: 204 });
    return route.fulfill({ status: 404 });
  });
  await page.goto('http://dashboard.test/');
  await verify(page.getByRole('heading', { name: 'Apps' })).toBeVisible();
  assert.deepEqual(await page.evaluate(() => window.dashboardRequests), ['/@rpc/dashboard/snapshot']);
  const shot = name => page.screenshot({ path: `${output}/${name}.png`, fullPage: true });
  const filter = page.getByRole('textbox', { name: 'Filter apps' });
  const file = page.getByTitle('Open .koapp/apps/todo.ts in a new tab');
  const services = page.getByRole('button', { name: 'Services', exact: true });
  await shot('apps-light');
  await page.keyboard.press('/');
  await verify(filter).toBeFocused();
  await filter.fill('todo.ts');
  await filter.press('ArrowDown');
  await verify(file).toBeFocused();
  await file.press('Space');
  await verify.poll(() => requests.length).toBe(2);
  assert.deepEqual(requests[1], { path: '/@rpc/dashboard/open', build, method: 'POST', body: '["todo.ts"]' });
  await filter.press('Escape');
  await verify(filter).toHaveValue('');
  await page.evaluate(() => document.documentElement.setAttribute('data-browser-dark', ''));
  await shot('apps-dark');
  await services.press('Enter');
  await verify(page.getByRole('status')).toHaveText('Unavailable');
  await verify(page.getByText('This build does not run services.')).toBeVisible();
  await shot('services-dark');
  await page.evaluate(() => document.documentElement.removeAttribute('data-browser-dark'));
  await shot('services-light');
  const back = page.getByRole('button', { name: 'Back to Apps' });
  await verify(back).toBeFocused();
  await page.keyboard.press('Enter');
  await verify(services).toBeFocused();
  await page.keyboard.press('Control+d');
  await verify.poll(() => requests.length).toBe(3);
  assert.deepEqual(requests[2], { path: '/@rpc/@stop-build', build, method: 'POST', body: null });
  assert.deepEqual(errors, []);
  console.log(output);
} finally { await browser.close(); }
