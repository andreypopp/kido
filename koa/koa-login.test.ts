import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createProvider, envApiKeyAuth, type Model } from '@earendil-works/pi-ai';
import { createLogins, type LoginDialogs } from './koa-login.ts';
import { loadSdk } from './koa-sdk.ts';

type Ask = { method: 'select' | 'search' | 'input' | 'secret' | 'browser' | 'paste' | 'wait'; title: string; options?: string[]; url?: string; message?: string; code?: string };
const HOLD = Symbol('no answer');
type Answer = (ask: Ask) => string | undefined | typeof HOLD | Promise<string | undefined>;

type Waits = (message: string) => Promise<void> | undefined;   // its end cancels
function dialogs(answer: Answer, cancels: Waits) {
  const asks: Ask[] = [], waits: string[] = [], notes: string[] = [], statuses: (string | undefined)[] = [], open = new Set<Ask>();
  const show = async (ask: Ask, signal: AbortSignal | undefined): Promise<string | undefined> => {
    asks.push(ask);
    if (signal?.aborted) return undefined;
    assert.deepEqual([...open], [], 'one dialog at a time');
    open.add(ask);
    const closed = new Promise<undefined>(resolve => { signal?.addEventListener('abort', () => { open.delete(ask); resolve(undefined); }, { once: true }); });
    const given = answer(ask);
    try { return await (given === HOLD ? closed : Promise.race([given, closed])); } finally { open.delete(ask); }
  };
  const ui: LoginDialogs = {
    select: (title, options, opts) => show({ method: 'select', title, options }, opts?.signal),
    search: (title, options, { signal }) => show({ method: 'search', title, options }, signal),
    input: (title, _placeholder, opts) => show({ method: 'input', title }, opts?.signal),
    secret: (title, _placeholder, { signal }) => show({ method: 'secret', title }, signal),
    async browser(title, page, { signal }) { await show({ method: 'browser', title, ...page }, signal); },
    wait: (title, message, { signal }) => {
      if (signal.aborted) return Promise.resolve();
      assert.deepEqual([...open], [], 'one dialog at a time');
      const ask: Ask = { method: 'wait', title, message };
      open.add(ask); waits.push(message);
      return new Promise(resolve => {
        const close = () => { open.delete(ask); resolve(); };
        signal.addEventListener('abort', close, { once: true });
        void cancels(message)?.then(close);
      });
    },
    paste: (title, page, { signal }) => show({ method: 'paste', title, ...page }, signal),
    notify: text => { notes.push(text); }, model: () => undefined, setStatus: (_key, value) => { statuses.push(value); },
  };
  return { ui, asks, waits, notes, statuses, open };
}

const model = (provider: string, id: string): Model<'openai-completions'> => ({ provider, id, name: id, api: 'openai-completions', baseUrl: 'http://127.0.0.1:9', reasoning: false, input: ['text'], contextWindow: 1000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
const never = () => { throw Error('no model runs here'); }, api = { stream: never, streamSimple: never };

async function fixture(t: TestContext) {
  const dir = await mkdtemp('/tmp/koa-login-'), authPath = join(dir, 'auth.json'), servers = new Set<Server>(), opened: string[] = [];
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['FAKE_CLOUD_KEY', 'OPENAI_API_KEY']) { const value = process.env[name]; delete process.env[name]; t.after(() => { if (value === undefined) delete process.env[name]; else process.env[name] = value; }); }
  const { pi } = await loadSdk(), runtime = await pi.ModelRuntime.create({ authPath, modelsPath: null, modelsStorePath: join(dir, 'models-store.json') });
  t.after(() => runtime.dispose());
  const state: { fail: ((answer: string) => Error) | undefined; device: PromiseWithResolvers<void>; address: string | undefined; devices: string[]; refresh: Error | undefined; offline: boolean; hang: Promise<void> | undefined } = { hang: undefined, fail: undefined, device: Promise.withResolvers(), address: undefined, devices: [], refresh: undefined, offline: true };
  const { signal: ended } = new AbortController();
  runtime.registerNativeProvider(createProvider({
    id: 'fake', name: 'Fake Cloud', models: [model('fake', 'one'), model('fake', 'two')], api,
    fetchModels: async () => { if (state.refresh) throw state.refresh; return [model('fake', 'three')]; },
    auth: {
      apiKey: { ...envApiKeyAuth('Fake API key', ['FAKE_CLOUD_KEY']), login: async interaction => {
        const key = await interaction.prompt({ type: 'secret', message: 'Enter Fake API key' });
        if (state.fail) throw state.fail(key);
        return { type: 'api_key', key };
      } },
      oauth: {
        name: 'Fake account', refresh: async credential => credential, toAuth: async ({ access }) => ({ apiKey: access }),
        async login({ signal = ended, prompt, notify }, options) {
          const way = await prompt({ type: 'select', message: 'How?', options: [{ id: 'browser', label: 'Browser' }, { id: 'device', label: 'Device code' }, { id: 'text', label: 'Text' }] });
          if (way === 'text') { const code = await prompt({ type: 'text', message: 'Your code' }); throw state.fail?.(code) ?? Error('no failure'); }
          if (way === 'device') {
            state.devices.push(options?.getDeviceId?.() ?? '');
            notify({ type: 'device_code', userCode: 'ABCD-1234', verificationUri: 'https://fake.test/device' });
            await Promise.race([state.device.promise, once(signal, 'abort').then(() => { throw Error('Login cancelled'); })]);
            return { type: 'oauth', access: 'from-device', refresh: 'r', expires: Date.now() + 3_600_000 };
          }
          const callback = Promise.withResolvers<string>(), manual = new AbortController();
          const server = createServer((request, response) => { response.end('ok'); callback.resolve(new URL(request.url ?? '', 'http://x').searchParams.get('code') ?? ''); });
          server.listen(0, '127.0.0.1');
          await once(server, 'listening');
          servers.add(server);
          try {
            const address = server.address();
            assert.ok(address && typeof address === 'object');
            notify({ type: 'auth_url', url: state.address ?? `http://127.0.0.1:${address.port}/?code=from-callback`, instructions: 'Finish in the browser.' });
            const code = await Promise.race([callback.promise, prompt({ type: 'manual_code', message: 'Paste the code', signal: manual.signal })]);
            manual.abort(); server.closeAllConnections(); server.close();
            notify({ type: 'progress', message: 'Exchanging…' });
            await state.hang;
            if (state.fail) throw state.fail(code);
            return { type: 'oauth', access: code, refresh: 'r', expires: Date.now() + 3_600_000 };
          } finally { manual.abort(); server.closeAllConnections(); server.close(); }
        },
      },
    },
  }));
  runtime.registerNativeProvider(createProvider({ id: 'ambient', name: 'Ambient', models: [model('ambient', 'one')], api, auth: { apiKey: { name: 'cloud profile', resolve: async () => undefined } } }));
  runtime.registerProvider('bridge', { name: 'Bridge', baseUrl: 'http://127.0.0.1:9', api: 'openai-completions', apiKey: 'not-used', models: [model('bridge', 'one')] });
  const logins = createLogins({ runtime: async () => runtime, openUrl: async url => { opened.push(url); }, deviceId: () => 'the-device', offline: () => state.offline, loggedIn: async () => {} });
  const never = new AbortController().signal;
  return {
    state, opened, runtime, logins, listening: () => [...servers].filter(server => server.listening).length,
    auth: async () => existsSync(authPath) ? readFile(authPath, 'utf8') : '', setAuth: (text: string) => writeFile(authPath, text),
    models: () => runtime.getAvailableSnapshot().filter(({ provider }) => provider === 'fake').map(({ id }) => id),
    async run(command: 'login' | 'logout', args: string, answer: Answer = () => { throw Error('no dialog was expected'); }, signal = never, cancels: Waits = () => undefined, by = logins) {
      const shown = dialogs(answer, cancels);
      await by.run(command, args, shown.ui, signal);
      assert.equal(shown.open.size, 0, 'each dialog is closed');
      assert.equal(shown.statuses.at(-1), undefined);
      return shown;
    },
  };
}
const KEY = 'sk-very-secret-key/with+signs';
const byKey = (key: string): Answer => ({ method, options }) => method === 'secret' ? key : options?.find(option => option.includes('API key'));
const byAccount = (way: string, rest: Answer = () => HOLD): Answer => ask => ask.method !== 'select' ? rest(ask) : ask.title === 'How?' ? way : ask.options?.find(option => option.includes('account'));

test('an API key login offers its models at once and /logout takes them away', async t => {
  const { run, models, auth, logins, runtime } = await fixture(t);
  assert.deepEqual(models(), []);
  const { asks, notes } = await run('login', '', ask => ask.method === 'search' ? ask.options?.find(option => option.startsWith('Fake Cloud')) : byKey(` ${KEY}\n`)(ask));
  assert.deepEqual(asks.map(({ method }) => method), ['search', 'select', 'secret']);
  const [{ options = [] }] = asks;
  assert.ok(options.includes('Fake Cloud · fake') && options.some(option => option.endsWith('· openai')), options.join());
  assert.ok(!options.some(option => /Ambient|Bridge/.test(option)));
  assert.match(notes.join('\n'), /^Saved API key for Fake Cloud · \d models in \/model\. This session has no model\.$/);
  assert.deepEqual(models().slice(0, 2), ['one', 'two']);
  assert.deepEqual(JSON.parse(await auth()), { fake: { type: 'api_key', key: KEY } });
  assert.deepEqual(await logins.complete('login', 'FA'), [{ value: 'fake', label: 'fake', description: 'Fake Cloud ✓' }]);
  assert.deepEqual(await logins.complete('login', 'bri'), []);
  assert.deepEqual(await logins.complete('logout', ''), [], 'Enter after /logout takes no row');
  assert.deepEqual(await logins.complete('logout', 'f'), [{ value: 'fake', label: 'fake', description: 'Fake Cloud' }]);
  assert.ok((await run('login', '', () => undefined)).asks[0].options?.includes('Fake Cloud · fake ✓'));

  process.env.FAKE_CLOUD_KEY = 'from-env';
  const out = await run('logout', '', ({ options }) => options?.[0]);
  assert.deepEqual([out.asks[0].method, out.asks[0].options], ['search', ['Fake Cloud · fake']]);
  assert.deepEqual(out.notes, ['Removed the stored API key for Fake Cloud. The environment variable FAKE_CLOUD_KEY still counts.']);
  assert.equal(models().length > 0, true);
  delete process.env.FAKE_CLOUD_KEY;
  await run('login', 'fake cloud', byKey(KEY));
  assert.deepEqual((await run('logout', 'FAKE')).notes, ['Removed the stored API key for Fake Cloud.']);
  assert.deepEqual([models(), JSON.parse(await auth())], [[], {}]);
  assert.match((await run('logout', '')).notes[0], /^No stored credentials to remove\./);
  assert.deepEqual((await run('logout', 'openai')).notes, ['No stored credential for OpenAI.']);
  assert.deepEqual(runtime.getProviderAuthStatus('fake').configured, false);
});

test('an account login ends with the callback, with a pasted code and with a device code', async t => {
  const { run, opened, state, auth, listening } = await fixture(t);
  const callback = await run('login', 'fake', byAccount('Browser', ({ method }) => { if (method === 'paste') void fetch(opened[0]); return HOLD; }));
  assert.deepEqual(callback.asks.slice(2).map(({ method, url, message }) => [method, url, message]), [['browser', opened[0], 'Finish in the browser.'], ['paste', opened[0], 'Paste the code']]);
  assert.match(callback.notes.join(), /^Logged in to Fake Cloud · \d models in \/model\. This session has no model\.$/);
  assert.deepEqual([callback.waits.at(0), callback.waits.at(-1)], ['Waiting for Fake Cloud…', 'Exchanging…']);
  assert.equal(JSON.parse(await auth()).fake.access, 'from-callback');
  await run('login', 'fake', byAccount('Browser', ({ method }) => method === 'paste' ? 'pasted-code' : HOLD));
  assert.equal(JSON.parse(await auth()).fake.access, 'pasted-code');
  assert.equal(opened.length, 2);
  const device = await run('login', 'fake', byAccount('Device code', () => { setTimeout(state.device.resolve, 10); return HOLD; }));
  assert.deepEqual(device.asks.at(-1), { method: 'browser', title: 'Log in to Fake Cloud', url: 'https://fake.test/device', message: 'Open the page and enter this code.', code: 'ABCD-1234' });
  assert.deepEqual([opened.length, state.devices, listening()], [2, ['the-device'], 0]);
  assert.equal(JSON.parse(await auth()).fake.access, 'from-device');
  assert.deepEqual((await run('logout', 'fake')).notes, ['Logged out of Fake Cloud.']);
});

test('a login that is cancelled at any step or fails keeps auth.json and leaves nothing open', async t => {
  const { run, auth, setAuth, listening, state, opened, logins } = await fixture(t), before = '{ "other": { "type": "api_key", "key": "kept" } }';
  await setAuth(before);
  const steps: Answer[] = [() => undefined, byAccount('nothing', () => undefined), byAccount('Browser', ({ method }) => method === 'paste' ? undefined : HOLD), byAccount('Device code', () => undefined), ask => ask.method === 'secret' ? undefined : byKey('')(ask)];
  steps[1] = ask => ask.title === 'How?' ? undefined : byAccount('')(ask);
  for (const [index, step] of steps.entries()) assert.deepEqual((await run('login', 'fake', step)).notes, ['Login cancelled.'], `step ${index}`);
  for (const end of ['session', 'reload'] as const) for (const way of ['Browser', 'Device code']) {
    const session = new AbortController();
    const { notes } = await run('login', 'fake', byAccount(way, ({ method }) => { if (method === 'paste' || way !== 'Browser') setTimeout(() => { if (end === 'session') session.abort(); else logins.end(); }, 5); return HOLD; }), session.signal);
    assert.deepEqual(notes, [], 'the end of the session is no news');
  }
  assert.deepEqual((await run('login', 'fake', byKey('  '))).notes, ['Login to Fake Cloud failed: No key was given']);
  state.fail = answer => Error(`rejected ${answer} and ${encodeURIComponent(answer)}`);
  assert.deepEqual((await run('login', 'fake', byKey(KEY))).notes, ['Login to Fake Cloud failed: rejected … and …']);
  assert.deepEqual((await run('login', 'fake', byAccount('Browser', ({ method }) => method === 'paste' ? 'http://127.0.0.1/cb?code=pasted-secret&state=other-secret' : HOLD))).notes, ['Login to Fake Cloud failed: rejected … and …']);
  state.fail = () => Error('bad code pasted-secret');
  assert.deepEqual((await run('login', 'fake', byAccount('Browser', ({ method }) => method === 'paste' ? 'http://127.0.0.1/cb?code=pasted-secret&state=other-secret' : HOLD))).notes, ['Login to Fake Cloud failed: bad code …']);
  state.fail = answer => Error(`bad ${answer}`);
  for (const [typed, said] of [['typed-secret', 'bad …'], ['acme', 'bad acme']]) assert.deepEqual((await run('login', 'fake', byAccount('Text', () => typed))).notes, [`Login to Fake Cloud failed: ${said}`]);
  const count = opened.length;
  state.address = 'file:///etc/passwd';
  const refused = await run('login', 'fake', byAccount('Browser'));
  assert.deepEqual(refused.notes, ['Login to Fake Cloud failed: The provider gave an address that is not a web page']);
  assert.deepEqual([opened.length, refused.asks.length, listening(), await auth()], [count, 2, 0, before]);
});

test('no text repeats the argument, and a provider without a login says why', async t => {
  const { run, auth } = await fixture(t);
  assert.deepEqual((await run('login', `fake ${KEY}`)).notes, ['Give only the provider: /login fake. koa asks for the key in its own field.']);
  assert.deepEqual((await run('logout', `Fake ${KEY}`)).notes, ['Give only the provider: /logout fake.']);
  for (const command of ['login', 'logout'] as const) assert.deepEqual((await run(command, KEY)).notes, [`No such provider. /${command} shows the list.`]);
  assert.deepEqual((await run('login', 'bridge')).notes, ['Bridge brings its own login. See the documentation of its extension.']);
  assert.deepEqual((await run('login', 'ambient')).notes, ['Ambient is configured outside koa (cloud profile).']);
  assert.equal(await auth(), '{}');
});

test('a provider has one login at a time, and a failed refresh of the models is only a warning', async t => {
  const { run, state, models } = await fixture(t);
  state.refresh = Error('no catalog'); state.offline = false;
  let second: Awaited<ReturnType<typeof run>> | undefined;
  const first = await run('login', 'fake', ask => ask.method === 'secret' ? run('login', 'fake').then(result => { second = result; return KEY; }) : byKey(KEY)(ask));
  assert.deepEqual(second?.notes, ['A login to Fake Cloud is already open.']);
  assert.match(first.notes[0], /^Saved API key for Fake Cloud · 2 models/);
  assert.match(first.notes[1], /^The model list of Fake Cloud could not be refreshed: .*no catalog/);
  assert.deepEqual(models(), ['one', 'two']);
  state.refresh = undefined;
  assert.match((await run('login', 'fake', byKey(KEY))).notes.join(), /^Saved API key for Fake Cloud · 3 models/);
});

test('a cancel during an exchange that hangs frees the provider and stores nothing', async t => {
  const { run, state, auth, setAuth, listening, opened, runtime } = await fixture(t), before = '{ "other": { "type": "api_key", "key": "kept" } }';
  await setAuth(before);
  const gate = Promise.withResolvers<void>();
  for (const way of ['paste', 'redirect']) {
    state.hang = gate.promise;
    const { notes, waits } = await run('login', 'fake', byAccount('Browser', ({ method }) => { if (method !== 'paste') return HOLD; if (way === 'paste') return 'late-code'; void fetch(opened.at(-1) ?? ''); return HOLD; }), undefined, message => message === 'Exchanging…' ? Promise.resolve() : undefined);
    assert.deepEqual([notes, waits.at(-1), listening(), await auth()], [['Login cancelled.'], 'Exchanging…', 0, before], way);
  }
  state.hang = undefined;
  await run('login', 'fake', byAccount('Browser', ({ method }) => method === 'paste' ? 'second-code' : HOLD));
  gate.resolve();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(JSON.parse(await auth()).fake.access, 'second-code', 'pi drops the answer of a cancelled exchange');
  await run('logout', 'fake');

  // pi writes auth.json, and the cancel comes before it has released the lock.
  const saved = Promise.withResolvers<void>();
  const late = new Proxy(runtime, { get(target, name) {
    const value: unknown = Reflect.get(target, name, target);
    if (typeof value !== 'function') return value;
    return name !== 'login' ? value.bind(target) : async (...args: Parameters<typeof target.login>) => { const [,, { signal }] = args; await target.login(...args); const aborted = once(signal ?? new AbortController().signal, 'abort'); saved.resolve(); await aborted; throw Error('aborted'); };
  } });
  const by = createLogins({ runtime: async () => late, openUrl: async () => {}, deviceId: () => '', offline: () => true, loggedIn: async () => {} });
  const { notes } = await run('login', 'fake', byAccount('Browser', ({ method }) => method === 'paste' ? 'saved-code' : HOLD), undefined, message => message === 'Exchanging…' ? saved.promise : undefined, by);
  assert.deepEqual(notes, ['Logged in to Fake Cloud, but its models could not be updated: the cancel came after the save\n/reload reads them again.']);
  assert.equal(JSON.parse(await auth()).fake.access, 'saved-code');
});
