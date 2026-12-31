import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from '../node_modules/esbuild/lib/main.js';
import { webkit } from '../../../koa/node_modules/playwright/index.mjs';
import { expect } from '../../../koa/node_modules/playwright/test.mjs';

const directory = await mkdtemp('/tmp/koapp-dashboard-');
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('fixture.tsx', import.meta.url))],
  outdir: directory,
  write: false,
  bundle: true,
  target: 'safari18',
  tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
  nodePaths: [fileURLToPath(new URL('../../ui/node_modules', import.meta.url))],
});
const bundle = outputFiles.find(file => file.path.endsWith('.js')).text;
const css = outputFiles.find(file => file.path.endsWith('.css')).text;
const browser = await webkit.launch({ timeout: 5000 });
try {
  const page = await browser.newPage({ viewport: { width: 400, height: 600 }, deviceScaleFactor: 2, locale: 'en-US', timezoneId: 'UTC' });
  page.setDefaultTimeout(2500);
  const verify = expect.configure({ timeout: 2500 });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<!doctype html><html lang="en"><head></head><body><div id="root"></div></body></html>');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: bundle });

  const call = (name, value) => page.evaluate(([name, value]) => window.fixture[name](value), [name, value]);
  const update = name => call('update', name);
  const mount = name => call('mount', name);
  const log = name => call('log', name);
  const opened = () => page.evaluate(() => window.fixture.opened.splice(0));
  const dark = value => page.evaluate(value => document.documentElement.toggleAttribute('data-browser-dark', value), value);
  const row = id => page.locator(`[data-entry="${id}"]`);
  const app = id => row(`app:${id}`);
  const calendar = row('service:0:calendar');
  const todo = row('service:0:todo');
  const tasks = row('file:0:.koapp/services/tasks.ts');
  const fold = row('fold');
  const filter = page.getByRole('textbox', { name: 'Filter' });
  const output = page.locator('.output-scroll');
  const lines = page.locator('.log li');
  const focused = () => page.evaluate(() => document.activeElement === document.body ? null
    : document.activeElement.dataset.entry ?? document.activeElement.getAttribute('aria-label') ?? document.activeElement.tagName);
  const overflow = async width => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.deepEqual(await page.locator('.dashboard, header, .row, .ko-band, .under, .output-scroll').evaluateAll(nodes => nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className)), [], `width ${width}`);
  };
  const atEnd = () => output.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight <= 1);
  const style = (locator, property) => locator.evaluate((node, property) => getComputedStyle(node)[property], property);
  const capture = async name => {
    await page.mouse.move(0, 0);
    for (const width of [400, 900]) {
      await page.setViewportSize({ width, height: 600 });
      for (const theme of [false, true]) {
        await dark(theme);
        await overflow(width);
        await page.screenshot({ path: `${directory}/${name}-${width}-${theme ? 'dark' : 'light'}.png` });
      }
    }
    await dark(false);
    await page.setViewportSize({ width: 400, height: 600 });
  };

  // One screen: the directory's name, the apps, the services at the foot.
  await verify(page.getByRole('heading', { level: 1 })).toHaveText('agenda');
  await verify(page.getByRole('heading')).toHaveCount(1);
  await verify(page.getByRole('heading', { level: 1 })).toHaveAttribute('title', '/Users/user/Workspace/agenda');
  await verify(filter).toHaveCount(0);
  assert.equal(await focused(), null);
  await verify(page.locator('.row.app')).toHaveCount(7);
  await verify(app('todo').locator('.ko-row-info')).toHaveText('Assign tasks and track work in progress');
  await verify(app('todo').locator('code')).toHaveText('todo/');
  await verify(app('todo.ts').locator('code')).toHaveText('todo.ts');
  await verify(app('calendar').locator('code')).toHaveCount(0);
  await verify(app('calendar')).toHaveAttribute('title', 'Open at the right. Command-click opens a tab.');
  await verify(page.locator('[aria-current]')).toHaveCount(0);
  assert.equal(await style(app('daily-notes').locator('.ko-row-info'), 'textOverflow'), 'ellipsis');
  await update('usual');
  await verify(app('todo')).toHaveAttribute('aria-current', 'true');
  await verify(app('todo')).toHaveAttribute('title', 'Shown at the right');
  assert.notEqual(await style(app('todo'), 'boxShadow'), 'none');
  const band = await style(app('todo'), 'backgroundColor');
  await app('todo').hover();
  assert.equal(await style(app('todo'), 'backgroundColor'), band);

  // The services: clients do not count, a failed one shows above the fold row.
  await verify(fold).toHaveText('›2 of 3 services run');
  await verify(fold).toHaveAttribute('aria-expanded', 'false');
  await verify(page.locator('.row.service')).toHaveCount(1);
  await verify(tasks.locator('.row-name')).toHaveText('tasks');
  await verify(tasks.locator('.ko-row-info')).toContainText('Cannot find name');
  await verify(tasks.locator('.state')).toHaveText('Failed');
  await verify(page.getByText('koa', { exact: true })).toHaveCount(0);
  assert.ok((await tasks.boundingBox()).y < (await fold.boundingBox()).y);
  await log('sample');
  await capture('usual');

  // A failed service: the place of the first frame, the error, the output.
  await tasks.click();
  await verify(tasks).toHaveAttribute('aria-expanded', 'true');
  await verify(tasks.locator('.ko-row-info')).toHaveText('');
  await verify(page.locator('.ko-band-bar-error .where')).toHaveText('.koapp/services/tasks.ts:14:9');
  await verify(page.locator('.detail .reason')).toContainText('<script>not markup</script>');
  await verify(lines).toHaveCount(3);
  await verify(page.locator('.stack, .log .level')).toHaveCount(0);
  assert.equal(await style(lines.nth(2).locator('.text'), 'color'), await style(page.locator('.detail .reason'), 'color'));
  assert.equal(await style(lines.nth(1).locator('.text'), 'color'), await style(lines.nth(0).locator('.text'), 'color'));
  await verify(output).not.toHaveAttribute('tabindex');
  await verify(page.locator('.detail dl')).toHaveCount(0);
  await capture('failed-open');
  await tasks.click();
  await verify(page.locator('.ko-band')).toHaveCount(0);

  // The fold: failed first, then in source order; a running one shows only its name.
  await update('good');
  await verify(fold).toHaveText('›3 services run');
  await fold.click();
  await verify(fold).toHaveAttribute('aria-expanded', 'true');
  await verify(page.locator('.row.service')).toHaveText(['calendar', 'todo', 'notes']);
  await verify(page.locator('.row.service .ko-dot')).toHaveCount(0);
  await todo.click();
  await verify(page.locator('.detail dt')).toHaveText(['Tools', 'Tables']);
  await verify(page.locator('.detail dd').nth(0).locator('code')).toHaveText(['todo.list', 'todo.add', 'todo.done']);
  await verify(page.locator('.detail dd').nth(1).locator('code')).toHaveText(['tasks', 'people']);
  await verify(lines).toHaveCount(3);
  await capture('fold-open');
  assert.equal(await call('tableReads'), 1);
  await calendar.click();
  await verify(page.locator('.detail')).toHaveCount(1);
  await verify(page.locator('.detail dd').nth(1).locator('code')).toHaveText(['events']);
  assert.equal(await call('tableReads'), 2);
  // A new connection keeps the details of the service, and reads its tables again.
  await update('calendarAgain');
  await verify.poll(() => call('tableReads')).toBe(3);
  await verify(calendar).toHaveAttribute('aria-expanded', 'true');
  await update('one');
  await verify(fold).toHaveText('›1 service runs');
  await update('starting');
  await verify(fold).toHaveText('›2 of 3 services run');
  const mail = row('file:0:.koapp/services/mail.ts');
  await verify(mail).toHaveText('mailStarting…');
  await mail.click();
  await verify(page.locator('.detail')).toContainText('Define table "Message"');
  await update('startingFailed');
  await verify(page.locator('.row.service').first()).toContainText('tasks');
  await verify(mail).toHaveAttribute('aria-expanded', 'true');
  await update('connecting');
  await verify(page.locator('.foot')).toHaveText('Services start…');
  await verify(page.locator('.foot button')).toHaveCount(0);
  for (const [name, text] of [['brokerFailed', 'Services do not run. Cannot open the database. Permission denied.'],
    ['disconnected', 'Services do not run. koapp starts them again…'], ['reconnecting', 'Services do not run. koapp starts them again…']]) {
    await update(name);
    await verify(page.locator('.foot')).toHaveText(text);
  }
  await capture('services-do-not-run');
  await update('unavailable');
  await verify(page.locator('.foot')).toHaveText('The service snapshot is too large.');
  assert.equal(await style(page.locator('.foot > div'), 'color'), await style(app('todo').locator('.ko-row-info'), 'color'));
  for (const name of ['noServices', 'onlyClients']) {
    await update(name);
    await verify(page.locator('.foot')).toHaveCount(0);
  }

  // Opening and Problem: one failure, which the next launch of any app clears.
  await mount('initial');
  await call('hold', true);
  await app('calendar').click();
  await verify(app('calendar').locator('.state')).toHaveText('Opening…');
  await app('calendar').click();
  assert.deepEqual(await opened(), [['calendar', 'beside']]);
  await call('reject', 'Cannot open this app: <example>');
  await verify(app('calendar').locator('.state')).toHaveText('Problem');
  await verify(app('calendar').locator('.ko-dot-error')).toHaveCount(1);
  await verify(page.locator('.under.reason')).toHaveText('Cannot open this app: <example>');
  await app('inbox').click();
  await verify(page.locator('.under.reason')).toHaveCount(0);
  await verify(app('calendar').locator('.state')).toHaveCount(0);
  await call('resolve');
  await update('starting');
  await verify(app('calendar').locator('.state')).toHaveText('Opening…');
  await app('timer').click();
  await call('reject', '.koapp/apps/timer has no page.ts.');
  await capture('opening-problem');
  await call('hold', false);
  await opened();

  // The app which stays keeps its band; the reason is under the picked row.
  await update('kept');
  await verify(page.locator('.under.secondary')).toHaveText('Todo asks before it closes. Close it, then open Daily notes again.');
  await verify(app('daily-notes').locator('.state')).toHaveCount(0);
  await verify(app('todo')).toHaveAttribute('aria-current', 'true');

  // An issue of a listed app is on its row; another one is a row which is no button.
  await mount('issues');
  await verify(app('inbox').locator('.state')).toHaveText('Problem');
  await verify(page.locator('.row.issue')).toContainText('broken.ts');
  assert.equal(await page.locator('.row.issue').evaluate(node => node.tagName), 'DIV');
  await verify(page.locator('.under.reason')).toHaveText(['Cannot read entry: <example>', 'Expected a regular file.']);
  await app('timer').focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(), 'file:0:.koapp/services/tasks.ts');

  // Keys: Up and Down move through all rows.
  await mount('usual');
  await opened();
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(), 'app:calendar');
  assert.equal(await style(app('calendar'), 'outlineStyle'), 'solid');
  await page.keyboard.press('ArrowUp');
  assert.equal(await focused(), 'app:calendar');
  for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowDown');
  assert.equal(await focused(), 'file:0:.koapp/services/tasks.ts');
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(), 'fold');
  await page.keyboard.press('Enter');
  await verify(fold).toHaveAttribute('aria-expanded', 'true');
  assert.equal(await focused(), 'fold');
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(), 'file:0:.koapp/services/tasks.ts');
  await page.keyboard.press('Space');
  await verify(tasks).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(), 'service:0:calendar');
  await app('todo').focus();
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focused(), 'app:release');
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'app:todo');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await page.keyboard.press('Meta+Enter');
  await app('todo').click({ modifiers: ['Meta'] });
  assert.deepEqual(await opened(), [['todo', 'beside'], ['todo', 'beside'], ['todo', 'tab'], ['todo', 'tab']]);
  await app('todo').focus();
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.deepEqual(await opened(), [['todo', 'beside']]);
  await update('kept');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowDown');
  await verify(app('todo')).toBeFocused();
  await capture('kept-focus');
  await page.evaluate(() => window.addEventListener('keydown', event => {
    if (event.ctrlKey && event.key === 'd') document.body.dataset.controlD = String(event.defaultPrevented);
  }));
  await page.keyboard.press('Control+d');
  await verify(page.locator('body')).toHaveAttribute('data-control-d', 'false');

  // After a click the clicked row has the focus, without a ring.
  await mount('good');
  await app('inbox').click();
  await verify(app('inbox')).toBeFocused();
  assert.equal(await style(app('inbox'), 'outlineStyle'), 'none');
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(), 'app:release');
  await fold.click();
  await calendar.click();
  assert.equal(await focused(), 'service:0:calendar');
  assert.equal(await style(calendar, 'outlineStyle'), 'none');
  await mount('usual');
  await opened();

  // The filter: letters show it, Space and chords do not, Escape hides it again.
  await page.keyboard.press('Space');
  await verify(filter).toHaveCount(0);
  await page.keyboard.press('Control+b');
  await verify(filter).toHaveCount(0);
  await page.keyboard.press('t');
  await verify(filter).toBeFocused();
  await page.keyboard.type('odo');
  await verify(filter).toHaveValue('todo');
  await verify(page.locator('.row.app')).toHaveCount(2);
  await verify(page.locator('.row.app code')).toHaveCount(2);
  await verify(tasks).toHaveCount(1);
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(), 'app:todo');
  await page.keyboard.press('ArrowUp');
  await verify(filter).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Meta+Enter');
  assert.deepEqual(await opened().then(found => found.slice(-2)), [['todo', 'beside'], ['todo', 'tab']]);
  await page.keyboard.press('Escape');
  await verify(filter).toHaveCount(0);
  await verify(app('calendar')).toBeFocused();
  await page.keyboard.press('/');
  await verify(filter).toBeFocused();
  await verify(filter).toHaveValue('');
  await verify(filter).toHaveAttribute('placeholder', 'Filter');
  await verify(page.locator('.ko-line-field-hint')).toHaveText('/');
  await filter.fill('yesterday');
  await verify(page.locator('.row.app')).toHaveText(/Daily notes/);
  await filter.fill('todo/');
  await verify(page.locator('.row.app')).toHaveCount(1);
  await filter.fill('zebra');
  await verify(page.locator('.nomatch')).toHaveText('No app matches “zebra”. Clear');
  await page.getByRole('button', { name: 'Clear' }).click();
  await verify(filter).toHaveCount(0);

  // From 9 apps the filter shows and has the focus at the start.
  await mount('eight');
  await verify(filter).toHaveCount(0);
  await mount('nine');
  await verify(filter).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await page.keyboard.press('a');
  await verify(filter).toBeFocused();
  await page.keyboard.press('Escape');
  await verify(filter).toBeFocused();
  await verify(filter).toHaveValue('');

  // A field which shows stays when the text or the list gets shorter.
  await mount('usual');
  await page.keyboard.press('t');
  await page.keyboard.press('Backspace');
  await verify(filter).toBeFocused();
  await verify(filter).toHaveValue('');
  await mount('nine');
  await update('eight');
  await verify(filter).toBeFocused();
  await page.keyboard.press('Escape');
  await verify(filter).toHaveCount(0);
  await verify(app('app-0')).toBeFocused();
  // Clear by mouse: the focus goes to the filter if it stays, else to the first app.
  await mount('usual');
  await page.keyboard.press('z');
  await page.getByRole('button', { name: 'Clear' }).click();
  await verify(filter).toHaveCount(0);
  await verify(app('calendar')).toBeFocused();
  await mount('nine');
  await page.keyboard.type('zebra');
  await page.getByRole('button', { name: 'Clear' }).click();
  await verify(filter).toBeFocused();
  // From the body: Shift keeps the arrows native, and Tab reaches the first control.
  await mount('usual');
  for (const key of ['Shift+ArrowDown', 'Shift+ArrowUp', 'Shift+Tab']) {
    await page.keyboard.press(key);
    assert.equal(await focused(), null, key);
    await page.evaluate(() => document.activeElement.blur());
  }
  await mount('usual');
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'app:calendar');

  // The output: 8 lines, at the end unless the reader scrolled up, one Tab stop while it overflows.
  await mount('good');
  await fold.click();
  await log('full');
  await todo.click();
  await verify(lines).toHaveCount(200);
  await verify.poll(atEnd).toBe(true);
  assert.equal(await output.evaluate(node => node.clientHeight), await page.locator('.log li').first().evaluate(node => node.offsetHeight * 8));
  await verify(output).toHaveAttribute('aria-label', 'Output of todo');
  await verify(output).toHaveAttribute('tabindex', '0');
  await todo.focus();
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'Output of todo');
  assert.equal(await page.locator('.output').evaluate(node => getComputedStyle(node, '::after').borderTopWidth), '1px');
  await page.keyboard.press('Home');
  await verify.poll(() => output.evaluate(node => node.scrollTop)).toBe(0);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focused(), 'service:0:todo');
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(), 'service:0:notes');
  await output.evaluate(node => { node.scrollTop = node.scrollHeight / 2; });
  const first = await output.evaluate(node => {
    const top = node.getBoundingClientRect().top;
    const item = [...node.querySelectorAll('li')].find(item => item.getBoundingClientRect().bottom > top);
    return { text: item.querySelector('.text').textContent, top: item.getBoundingClientRect().top };
  });
  await log('moved');
  await verify(page.getByText('line 204', { exact: true })).toBeAttached();
  const kept = page.locator('.log li', { has: page.getByText(first.text, { exact: true }) });
  assert.ok(Math.abs(await kept.evaluate(item => item.getBoundingClientRect().top) - first.top) <= 1);
  await output.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await log('full');
  await verify(page.getByText('line 0', { exact: true })).toBeAttached();
  await verify.poll(atEnd).toBe(true);
  await log('long');
  await verify(lines).toHaveCount(4);
  await verify.poll(atEnd).toBe(true);
  // A new connection keeps the output and the reader's place.
  await output.evaluate(node => { node.scrollTop = 10; node.dataset.same = 'yes'; });
  const reads = await call('tableReads');
  await update('todoAgain');
  await verify.poll(() => call('tableReads')).toBe(reads + 1);
  await verify(todo).toHaveAttribute('aria-expanded', 'true');
  await verify(output).toHaveAttribute('data-same', 'yes');
  assert.equal(await output.evaluate(node => node.scrollTop), 10);
  await log('none');
  await verify(page.locator('.output')).toHaveCount(0);
  // Tables which cannot be read leave out their line only.
  await call('noTables');
  await calendar.click();
  await verify(page.locator('.detail dt')).toHaveText(['Tools']);

  // Recovery by ID: the next survivor, then the previous; outside focus and fields stay.
  await mount('initial');
  await fold.click();
  await calendar.click();
  await calendar.focus();
  await update('noCalendar');
  await verify(todo).toBeFocused();
  await verify(page.locator('.ko-band')).toHaveCount(0);
  await tasks.click();
  await tasks.focus();
  await update('recovered');
  await verify(page.locator('.ko-band')).toHaveCount(0);
  await app('inbox').focus();
  await update('appsGone');
  await verify(app('release')).toBeFocused();
  await page.evaluate(() => {
    const outside = document.createElement('input');
    outside.setAttribute('aria-label', 'Outside');
    document.body.append(outside);
    outside.focus();
  });
  await update('initial');
  await update('disconnected');
  await verify(page.getByRole('textbox', { name: 'Outside' })).toBeFocused();
  await page.evaluate(() => document.querySelector('[aria-label=Outside]').remove());
  // The reader's scroll stays over an update which does not move the focused row.
  await mount('many');
  const resized = page.evaluate(() => new Promise(resolve =>
    window.addEventListener('resize', () => requestAnimationFrame(resolve), { once: true })));
  await page.setViewportSize({ width: 400, height: 300 });
  await resized;
  await app('app-30').focus();
  await page.evaluate(() => window.scrollTo(0, 0));
  await update('many');
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  await page.setViewportSize({ width: 400, height: 600 });

  // 40 apps, scrolled to an open service at the end.
  await mount('many');
  await fold.click();
  await log('sample');
  await todo.click();
  await verify(lines).toHaveCount(3);
  await page.mouse.move(0, 0);
  for (const width of [400, 900]) {
    await page.setViewportSize({ width, height: 600 });
    for (const theme of [false, true]) {
      await dark(theme);
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await overflow(width);
      await page.screenshot({ path: `${directory}/forty-apps-${width}-${theme ? 'dark' : 'light'}.png` });
    }
  }
  await dark(false);

  await mount('emptyApps');
  await verify(page.locator('.empty')).toHaveText('No apps yetAsk your agent to make an app for this project. Or add a file to .koapp/apps, for example todo.ts.');
  await verify(page.locator('.empty code')).toHaveText(['.koapp/apps', 'todo.ts']);
  await verify(filter).toHaveCount(0);
  await capture('no-apps');

  // From 280px.
  for (const name of ['usual', 'issues', 'kept', 'many', 'emptyApps', 'brokerFailed']) {
    await mount(name);
    await page.mouse.move(0, 0);
    await page.setViewportSize({ width: 280, height: 600 });
    await overflow(280);
    await page.screenshot({ path: `${directory}/narrow-${name}.png` });
  }
  await mount('good');
  await fold.click();
  await log('long');
  await todo.click();
  await verify(lines).toHaveCount(4);
  await overflow(280);
  await page.mouse.move(0, 0);
  await dark(true);
  await page.screenshot({ path: `${directory}/narrow-service-dark.png` });

  assert.deepEqual(errors, []);
  console.log(directory);
} finally {
  await browser.close();
}
