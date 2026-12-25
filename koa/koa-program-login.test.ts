import assert from 'node:assert/strict';
import { noticeText } from './steps.ts';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ofType, pollUntil, selfPane } from './koa-agent-fixture.ts';
import { copiedBuild, postTool, realFixture, nativeSource } from './koa-program-fixture.ts';
import type { Dialog } from './koa-records.ts';
import { newTopicId } from './records.ts';
import { allNotices, sessionWithTopic, waitNotice } from './testdata/row-assertions.ts';

type App = Pick<Awaited<ReturnType<typeof realFixture>>, 'call' | 'until' | 'count' | 'records' | 'readRows'>;
const text = noticeText;
const send = async (app: App, text: string, body: object = {}) => {
  const reply = await app.call('prompt', { text, mode: 'prompt', attachments: [], ...body });
  assert.equal(reply.status, 200, await reply.clone().text());
  return reply.json();
};
const HANDLED = { disposition: 'handled', action: { type: 'none' }, row: false };
const asked = async (app: App, method: Dialog['method'], from = 0) => {
  const state = await app.until(ofType('state', record => record.dialogs[0]?.method === method), from);
  return state.dialogs[0];
};
const openai = async (app: App): Promise<number> => {
  const { models }: { models: { provider: string }[] } = await (await app.call('models')).json();
  return models.filter(({ provider }) => provider === 'openai').length;
};

test('/login with a key offers the models at once, /logout takes them away, and the key is only in auth.json', async t => {
  const key = 'sk-program-secret-key', typed = 'sk-typed-by-mistake', bodies: string[] = [];
  const app = await realFixture(t, { replies: [], setup: sessionWithTopic, panes: [selfPane()] });
  assert.equal(await openai(app), 0);
  const complete = async (text: string) => { const reply = await (await app.call('complete', { text, pos: text.length })).json(); return reply.options.map(({ label, source }: { label: string; source: string }) => [label, source]); };
  assert.deepEqual(await complete('/login openai-'), [['openai-codex', 'builtin']]);
  assert.deepEqual(await complete('/logout '), []);
  assert.deepEqual(await complete(`/login openai @${typed}`), []);

  assert.deepEqual(await send(app, `/login openai ${typed}`), HANDLED);
  await waitNotice(app, row => text(row) === 'Give only the provider: /login openai. koa asks for the key in its own field.');
  await send(app, `/login ${typed}`);
  await waitNotice(app, row => text(row) === 'No such provider. /login shows the list.');

  const keyField = async (from = 0) => {
    const method = await asked(app, 'select', from);
    assert.equal((await app.call('dialog', { id: method.id, type: 'value', value: 'Sign in with an API key' })).status, 200);
    return asked(app, 'secret', from);
  };
  assert.deepEqual(await send(app, '/login'), HANDLED);
  const list = await asked(app, 'search');
  assert.ok(list.method === 'search' && list.options.includes('OpenAI · openai'));
  assert.equal((await app.call('dialog', { id: list.id, type: 'value', value: typed })).status, 500, 'only an option is an answer');
  assert.equal((await app.call('dialog', { id: list.id, type: 'value', value: 'OpenAI · openai' })).status, 200);
  const field = await keyField();
  assert.equal((await app.call('dialog', { id: field.id, type: 'confirmed', confirmed: true })).status, 500);
  const answer = await app.call('dialog', { id: field.id, type: 'value', value: key });
  bodies.push(await answer.text());
  const saved = await waitNotice(app, row => /^Saved API key for OpenAI · \d+ models in \/model\. This session uses fake\/fake-model\.$/.test(text(row)));
  const count = await openai(app);
  assert.ok(count > 0 && text(saved).includes(`· ${count} models`));
  assert.deepEqual(await complete('/logout '), []);
  assert.deepEqual(await complete('/logout o'), [['openai', 'builtin']]);
  await send(app, '/logout openai');
  await waitNotice(app, row => text(row) === 'Removed the stored API key for OpenAI.');
  assert.equal(await openai(app), 0);

  // The same key again, so that auth.json has it while the search runs.
  const from = app.count();
  await send(app, '/login openai');
  const again = await keyField(from);
  await app.call('dialog', { id: again.id, type: 'value', value: key });
  await pollUntil(async () => await openai(app) > 0, 5000, 'the second login');
  bodies.push(await (await app.call('history', { topic: 'all' })).text(), JSON.stringify(app.records()), JSON.stringify(await allNotices(app)));
  assert.equal(app.urls().length, 1);
  const control = 'control-text-of-a-draft', { sessionId, sessionFile } = await app.until(ofType('state', record => record.life.type === 'ready'));
  assert.ok(sessionFile);
  assert.equal((await app.call('draftsSave', { sessionId, page: 'a page', revision: 1, drafts: { new: { draft: { text: control, selection: { anchor: 0, head: 0 }, attachments: [] } } } })).status, 200);
  const holders = async (...wanted: string[]) => {
    const files = (await readdir(app.dir, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
    const found = await Promise.all(files.map(async file => { const bytes = await readFile(file); return wanted.some(text => bytes.includes(text)) ? [file] : []; }));
    return found.flat();
  };
  assert.ok((await holders(control)).some(file => file.startsWith(sessionFile)), 'the search finds a text in the store of the session');
  assert.deepEqual(await holders(key, typed), [join(app.dirs.config, 'auth.json')]);
  await send(app, '/quit');
  await app.close;
  assert.deepEqual(await holders(key, typed), [join(app.dirs.config, 'auth.json')]);
  for (const output of [...bodies, app.stdout(), app.stderr()]) for (const secret of [key, typed]) assert.ok(!output.includes(secret));
});

test('/trust asks the user of the root, and /reload then loads the extensions of the project', async t => {
  const dir = await copiedBuild(t);
  const app = await realFixture(t, { panes: [selfPane()], replies: [{ text: 'only a text' }, { text: 'only a text' }, { text: 'only a text' }], program: join(dir, 'server.js'), env: { PATH: `${join(dir, '../../bin')}:${process.env.PATH}` }, setup: async paths => {
    await mkdir(join(paths.cwd, '.koa/extensions'), { recursive: true });
    await writeFile(join(paths.cwd, '.koa/extensions/local.ts'), "import { extension } from 'koa:extension'; export default extension(() => ({ commands: [{ name: 'local', description: '', run: async (_args, ui) => { ui.notify('it is loaded'); } }] }));");
    return sessionWithTopic(paths);
  } });
  await waitNotice(app, row => text(row).includes(`of ${app.cwd} (.koa/extensions, .pi, .agents/skills), because you did not decide if you trust it. To decide, run /trust`));
  // Another agent and `ko prompt` give a text for the model, not a command.
  await app.feed({ id: 'trust-of-a-peer', kind: 'message', text: '/trust', from: { type: 'pane', pane: 'pane_2', session: 'other', name: 'other' } });
  await app.feed({ id: 'trust-of-ko-prompt', kind: 'user', record: '', text: '/trust' });
  await pollUntil(() => app.provider.requests.some(({ body }) => JSON.stringify(body.messages).split('/trust').length > 2), 5000, 'the requests of the model');
  await app.until(ofType('state', record => !record.turn && record.life.type === 'ready'));
  assert.ok(app.records().every(record => record.type !== 'state' || !record.dialogs.length));
  assert.deepEqual(await send(app, '/trust'), HANDLED);
  const dialog = await asked(app, 'select');
  assert.ok(dialog.title.includes(app.cwd));
  assert.equal((await app.call('dialog', { id: dialog.id, type: 'cancelled' })).status, 200);
  assert.equal(existsSync(join(app.dirs.config, 'trust.json')), false);
  const from = app.count();
  await send(app, '/trust');
  assert.equal((await app.call('dialog', { id: (await asked(app, 'select', from)).id, type: 'value', value: 'Trust' })).status, 200);
  await waitNotice(app, row => text(row) === `koa trusts ${app.cwd}. Run /reload to use this decision.`);
  await send(app, '/reload');
  const next = await app.next();
  await next.until(ofType('state', record => record.life.type === 'ready'));
  await send(next, '/local');
  await waitNotice(next, row => text(row) === 'it is loaded');
});

test('a login in a first start gives the session a model, and a prompt gets its answer with no /reload', async t => {
  const topic = newTopicId(), settings = JSON.stringify({ koa: { topics: { model: 'off' } } });
  const app = await realFixture(t, { panes: [selfPane()], replies: [{ when: 'Work', tools: [postTool(topic, 'the answer')] }, { when: 'Work', text: '' }], setup: async paths => {
    const file = join(paths.config, 'models.json'), models = JSON.parse(await readFile(file, 'utf8'));
    delete models.providers.fake.apiKey;
    await writeFile(file, JSON.stringify(models));
    await writeFile(join(paths.config, 'settings.json'), settings);
    return sessionWithTopic(paths);
  } });
  const work = () => app.call('prompt', { text: 'Work', mode: 'prompt', attachments: [], topic });
  assert.match(await (await work()).text(), /No model selected/);
  await waitNotice(app, row => text(row).startsWith('No model was available when this session opened. Use /login.'));
  await send(app, '/login fake');
  const { id } = await asked(app, 'secret');
  assert.equal((await app.call('dialog', { id, type: 'value', value: 'koa-test-key' })).status, 200);
  const done = await waitNotice(app, row => text(row).startsWith('Saved API key for fake · 1 model in /model'));
  const sent = await work();
  assert.equal(sent.status, 200, await sent.text());
  await app.until(ofType('rows', record => record.changes.some(change => change.rows.some(row => row.kind === 'text' && row.post && row.text.includes('the answer')))));
  assert.equal(text(done), 'Saved API key for fake · 1 model in /model. This session uses fake/fake-model.');
  assert.equal(await readFile(join(app.dirs.config, 'settings.json'), 'utf8'), settings);
  await send(app, '/logout fake');
  await waitNotice(app, row => text(row) === 'Removed the stored API key for fake.');
  assert.match(await (await work()).text(), /No API key found for fake/);
});

const ACME = nativeSource('{}', "import { createServer } from 'node:http'; import { once } from 'node:events';", `{ providers: { acme: { name: 'Acme', baseUrl: 'http://127.0.0.1:9', api: 'openai-completions',
  models: [{ id: 'one', name: 'one', reasoning: false, input: ['text'], contextWindow: 1000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  oauth: { name: 'Acme', refreshToken: async credentials => credentials, getApiKey: ({ access }) => access,
    async login({ onAuth, onManualCodeInput }) {
      const server = createServer((_request, response) => response.end()); server.listen(0, '127.0.0.1'); await once(server, 'listening');
      try { onAuth({ url: 'http://127.0.0.1:' + server.address().port + '/' }); return { access: await onManualCodeInput(), refresh: 'r', expires: Date.now() + 3600000 }; }
      finally { server.closeAllConnections(); server.close(); }
    } } } } }`);

test('a session switch that fails leaves the open login and its dialog', async t => {
  const app = await realFixture(t, { replies: [], setup: sessionWithTopic, panes: [selfPane()] });
  assert.deepEqual(await send(app, '/login openai'), HANDLED);
  const method = await asked(app, 'select'), from = app.count();
  assert.equal((await app.call('sessionsSwitch', { path: join(app.dir, 'gone.sqlite') })).ok, false);
  const after = await app.until(ofType('state', record => record.life.type === 'ready'), from);
  assert.deepEqual(after.dialogs.map(({ id }) => id), [method.id]);
  assert.equal((await app.call('dialog', { id: method.id, type: 'value', value: 'Sign in with an API key' })).status, 200);
  await asked(app, 'secret', from);
});

test('/new, /reload, /restart and Control-D end an open login with its callback server and without a notice', async t => {
  const dir = await copiedBuild(t);
  const app = await realFixture(t, { replies: [], setup: sessionWithTopic, program: join(dir, 'server.js'), env: { PATH: `${join(dir, '../../bin')}:${process.env.PATH}` }, extensions: { 'acme.ts': ACME } });
  const login = async (at: App = app) => {
    const from = at.count();
    await send(at, '/login acme');
    const dialog = await asked(at, 'paste', from);
    assert.ok(dialog.method === 'paste');
    assert.equal((await fetch(dialog.url)).status, 200);
    await pollUntil(async () => existsSync(join(app.dir, 'urls')) && (await readFile(join(app.dir, 'urls'), 'utf8')).includes(dialog.url), 5000, 'the page in the browser');
    return dialog.url;
  };
  const gone = (url: string) => pollUntil(() => fetch(url).then(() => false, () => true), 5000, 'the end of the callback server');
  const first = await login(), from = app.count();
  assert.equal((await app.call('sessionsNew')).status, 200);
  const fresh = await app.until(ofType('state', record => record.life.type === 'ready' && !record.dialogs.length), from);
  assert.deepEqual(fresh.statuses, {});
  await gone(first);
  const second = await login();
  assert.deepEqual(await send(app, '/reload'), HANDLED, 'the reload does not wait for the login');
  const next = await app.next();
  await next.until(ofType('state', record => record.life.type === 'ready'));
  await gone(second);
  const third = await login(next);
  assert.equal((await next.call('prompt', { text: '/restart', mode: 'prompt', attachments: [] })).status, 200);
  const last = await app.next();
  await last.until(ofType('state', record => record.life.type === 'ready' && !record.dialogs.length));
  await gone(third);
  const fourth = await login(last);
  assert.equal((await fetch(`${last.base}@rpc/@stop`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-App-Build': 'any' } })).status, 204);
  await app.close;
  await gone(fourth);
  for (const at of [app, next, last]) assert.ok(!JSON.stringify(at.records()).includes('Login'));
  assert.equal(existsSync(join(app.dirs.config, 'auth.json')) && (await readFile(join(app.dirs.config, 'auth.json'), 'utf8')).includes('acme'), false);
});

// The shape of a search extension of the user: a provider with no models, whose token the tool asks for.
const SEARCH = nativeSource("{ commands: [{ name: 'token', description: 'Shows the token', run: async (_args, ui) => { ui.notify('token ' + await koa.secret('search'), 'info'); } }] }", '', `{ providers: { search: {
  oauth: { name: 'Search', usesCallbackServer: true, refreshToken: async credentials => credentials, getApiKey: ({ access }) => access,
    async login({ onAuth, onManualCodeInput }) { onAuth({ url: 'http://127.0.0.1:9/' }); return { access: await onManualCodeInput(), refresh: 'r', expires: Date.now() + 3600000 }; } } } } }`);

test('an extension finds its login, and a command has the PI_CODING_AGENT_DIR of the user, also after /reload', async t => {
  const app = await realFixture(t, { replies: [], setup: sessionWithTopic, extensions: { 'search.ts': SEARCH }, env: { PI_CODING_AGENT_DIR: '/tmp/not-the-directory-of-koa' } });
  const commandHas = async (at: App, name: string) => {
    await send(at, `!printf %s. "$PI_CODING_AGENT_DIR" > ${name}`);
    await pollUntil(async () => (await readFile(join(app.cwd, name), 'utf8').catch(() => '')).endsWith('.'), 5000, 'the command');
    assert.equal(await readFile(join(app.cwd, name), 'utf8'), '/tmp/not-the-directory-of-koa.');
  };
  await send(app, '/login search');
  const { id } = await asked(app, 'paste');
  assert.equal((await app.call('dialog', { id, type: 'value', value: 'the-token' })).status, 200);
  await pollUntil(async () => (await readFile(join(app.dirs.config, 'auth.json'), 'utf8').catch(() => '')).includes('the-token'), 5000, 'the login');
  await send(app, '/token');
  await waitNotice(app, row => text(row) === 'token the-token');
  await commandHas(app, 'before');
  await send(app, '/reload');
  const next = await app.next();
  await next.until(ofType('state', record => record.life.type === 'ready'));
  await send(next, '/token');
  await waitNotice(next, row => text(row) === 'token the-token');
  await commandHas(next, 'after');
});
