import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createRegistry, defineExtension, defineTool, Harness, hook, ToolTask, type Extension, type JsonObject } from '@earendil-works/pi-durable';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory';
import { Type } from 'typebox';
import type { Dialogs, Plugins } from './koa-contract.ts';
import { loadMcp } from './koa-mcp.ts';
import { koaDirs, loadSdk } from './koa-sdk.ts';

const program = fileURLToPath(new URL('./testdata/mcp-server.mjs', import.meta.url));
type Tree = Awaited<ReturnType<typeof loadMcp>>;

async function fixture(t: TestContext) {
  const dir = await mkdtemp('/tmp/koa-mcp-');
  const closers: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await rm(dir, { recursive: true, force: true });
  });
  const dirs = koaDirs({}, dir), cwd = join(dir, 'project'), starts = join(dir, 'starts');
  await mkdir(dirs.config, { recursive: true });
  await writeFile(join(dirs.config, 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'key-of-openai' } }));
  const { pi } = await loadSdk();
  await mkdir(join(cwd, '.pi'), { recursive: true });
  const demo = (env: Record<string, string> = {}) => ({ command: process.execPath, args: [program], env: { STARTS: starts, ...env } });
  const configure = (servers: object, options: object = {}) => writeFile(join(dirs.config, 'mcp.json'), JSON.stringify({ ...options, mcpServers: servers }));
  async function tree(options: Parameters<typeof loadMcp>[1] = {}, mcpServers: Plugins['mcpServers'] = { list: () => [], onChange: () => () => {}, onCall: () => () => {} }, trusted = true) {
    const models = await pi.ModelRuntime.create({ authPath: join(dirs.config, 'auth.json'), modelsPath: join(dirs.config, 'models.json') });
    const plugins: Plugins = { models, mcpServers, problems: [], notices: [], memory: undefined, native: [], bind() { throw Error('unused'); } };
    const mcp = await loadMcp({ dirs, cwd, trusted, plugins }, options);
    closers.push(() => mcp.close());
    return mcp;
  }
  async function agent(mcp: Tree, ...before: Extension[]) {
    const faux = fauxProvider(), models = createModels(), registry = createRegistry(), sandbox = new CodemodeSandbox();
    models.setProvider(faux.provider);
    registry.install(createCodemodeExtension({ sandbox }));
    for (const extension of [...before, ...mcp.extensions]) registry.install(extension);
    mcp.onExtension(extension => registry.install(extension));
    const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
    const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
    closers.push(async () => { await harness.close(BACKGROUND_CONTEXT); await sandbox.close(); });
    async function call(name: string, args: JsonObject) {
      faux.setResponses([fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
      const submission = await root.submit({ type: 'input', content: 'go' }, BACKGROUND_CONTEXT);
      await submission.wait(BACKGROUND_CONTEXT);
      const page = await root.entries({ order: 'descending' }, 10, undefined, BACKGROUND_CONTEXT);
      const message = page.items.flatMap(entry => entry.model ?? []).find(message => message.role === 'toolResult');
      assert.ok(message?.role === 'toolResult');
      return message.content.map(block => block.type === 'text' ? block.text : `[${block.type}]`).join('\n');
    }
    const script = (code: string) => call('codemode', { code });
    return { registry, root, call, script };
  }
  const lines = async () => (await readFile(starts, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const pids = async () => (await lines()).filter(line => !line.startsWith('end'));
  return { dir, dirs, cwd, demo, configure, tree, agent, lines, pids };
}

function dialogs(input: Dialogs['input'] = async () => undefined) {
  const notes: string[] = [];
  const ui: Dialogs = {
    notify: text => { notes.push(text); }, input, select: async (_title, options) => options[0],
    confirm: async () => false, editor: async () => undefined, setStatus() {}, setEditorText() {},
  };
  return { notes, ui };
}

test('a script starts an unknown server and a later tree knows its tools without a process', async t => {
  const { configure, demo, tree, agent, pids, dirs } = await fixture(t);
  await configure({ 'demo-pages': { ...demo({ SECRET: 'hunter2' }), toolExposure: { die: 'hidden' } } });
  const first = await tree(), one = await agent(first);
  assert.deepEqual(await pids(), []);
  const result = await one.script('const page = await tools.mcp__demo_pages__title({ id: 3 }); text(page.content[0].text); text(page.structuredContent.id); text(await api("mcp__demo_pages"));');
  assert.match(result, /title-33/);
  assert.match(result, /mcp__demo_pages__pid/);
  assert.doesNotMatch(result, /mcp__demo_pages__die/);
  assert.equal((await pids()).length, 1);
  const stored = join(dirs.cache, 'mcp'), files = await readdir(stored);
  assert.equal(files.length, 1);
  assert.doesNotMatch(await readFile(join(stored, files[0]), 'utf8'), /hunter2/);

  const second = await tree(), two = await agent(second);
  assert.match(await two.script('text(await api("mcp__demo_pages"))'), /mcp__demo_pages__title/);
  assert.equal((await pids()).length, 1);
  assert.match(await two.script('text((await tools.mcp__demo_pages__title({ id: 4 })).content[0].text)'), /title-44/);
  assert.equal((await pids()).length, 2);
});

test('the agents of a tree share a connection that ends after the idle time and starts again', async t => {
  const { configure, demo, tree, agent, pids } = await fixture(t);
  await configure({ demo: demo() });
  const mcp = await tree({ idleMs: 0 }), one = await agent(mcp), two = await agent(mcp);
  const read = 'text((await Promise.all([1, 2].map(() => tools.mcp__demo__pid({})))).map(result => result.content[0].text).join())';
  await Promise.all([one.script(read), two.script(read)]);
  const before = (await pids()).length;
  await one.script(read);
  assert.ok((await pids()).length > before);
  const shared = await tree(), agents = [await agent(shared), await agent(shared)], started = (await pids()).length;
  await Promise.all(agents.map(agent => agent.script(read)));
  await agents[0].script(read);
  assert.equal((await pids()).length, started + 1);
});

test('a server that ends is started again, and errors and long results reach the script', async t => {
  const { configure, demo, tree, agent, pids } = await fixture(t);
  await configure({ demo: demo() });
  const { script } = await agent(await tree());
  assert.match(await script('try { await tools.mcp__demo__die({}); } catch (error) { text(String(error)); }'), /closed|exited/i);
  assert.match(await script('const result = await tools.mcp__demo__fail({}); text(result.isError + result.content[0].text); text((await tools.mcp__demo__big({})).content[0].text.length)'), /page is gone[\s\S]*100000/);
  assert.equal((await pids()).length, 2);
});

test('an abort ends the wait for a server and a close ends a server that still connects', async t => {
  const { configure, demo, tree, agent, lines } = await fixture(t);
  await configure({ demo: demo({ HANG: '1' }) });
  const mcp = await tree(), { root, script } = await agent(mcp);
  const waiting = script('await tools.mcp__demo__title({ id: 1 })');
  const deadline = Date.now() + 5000;
  while (!(await lines()).length) assert.ok(Date.now() < deadline, 'the server did not start');
  await root.abort(BACKGROUND_CONTEXT);
  assert.match(await waiting, /aborted/);
  await mcp.close();
  const [pid] = await lines();
  assert.deepEqual(await lines(), [pid, `end ${pid}`]);
});

test('a server that does not connect gives its error to the script, and the next script tries again', async t => {
  const { configure, demo, tree, agent, dir } = await fixture(t);
  const command = join(dir, 'server');
  await configure({ demo: { ...demo(), command, args: [] }, slow: demo({ HANG: '1' }) });
  const { script } = await agent(await tree()), hurried = await agent(await tree({ connectMs: 300 }));
  const failed = await script('text("ran"); await tools.mcp__demo__title({ id: 1 });');
  assert.match(failed, /ran/);
  assert.match(failed, /MCP server "demo" failed to connect: .*ENOENT/);
  assert.match(await hurried.script('text(await api("mcp__slow"))'), /MCP server "slow" is still connecting/);
  await writeFile(command, `#!/bin/sh\nexec '${process.execPath}' '${program}'\n`, { mode: 0o755 });
  assert.match(await script('text((await tools["mcp__" + "demo__title"]({ id: 1 })).content[0].text)'), /title-11/);
});

test('a script gets the tools of a server that lists them while the call starts', async t => {
  const { configure, demo, tree, agent } = await fixture(t);
  await configure({ demo: demo() });
  const mcp = await tree(), one = await agent(mcp);
  let listed: Promise<string> | undefined;
  const two = await agent(mcp, defineExtension({ name: 'first', hooks: [hook(ToolTask, {
    async beforeTool() { await (listed ??= one.script('await tools.mcp__demo__pid({})')); return undefined; },
  })] }));
  assert.match(await two.script('text(await api("mcp__demo"))'), /mcp__demo__title/);
});

test('a changed tool list replaces the tools of each agent and the stored list', async t => {
  const { configure, demo, tree, agent, dir, pids } = await fixture(t);
  const names = join(dir, 'names');
  await writeFile(names, 'title pid');
  await configure({ demo: demo({ TOOLS: names }) });
  await (await agent(await tree())).script('await tools.mcp__demo__pid({})');
  await writeFile(names, 'title big');
  const mcp = await tree(), one = await agent(mcp), two = await agent(mcp);
  assert.match(await one.script('text(await api("mcp__demo"))'), /mcp__demo__pid/);
  await one.script('await tools.mcp__demo__title({ id: 1 })');
  for (const { script } of [two, await agent(await tree())]) {
    const api = await script('text(await api("mcp__demo"))');
    assert.match(api, /mcp__demo__big/);
    assert.doesNotMatch(api, /mcp__demo__pid/);
  }
  assert.equal((await pids()).length, 2);
});

test('a tool that calls a tool of an unlisted server starts it, waits for it and gets its error', async t => {
  const { configure, demo, tree, agent, dir, pids, lines } = await fixture(t);
  const command = join(dir, 'server');
  await configure({ demo: demo({ FIRST: '1' }), demo__two: demo({ SECOND: '1' }), broken: { ...demo(), command, args: [] }, slow: demo({ HANG: '1' }) });
  let start = async (_tool: string, _signal?: AbortSignal) => {}, removed = false;
  const mcpServers = { list: () => [], onChange: () => () => {}, onCall(listener: typeof start) { start = listener; return () => { removed = true; }; } };
  const mcp = await tree({}, mcpServers);
  const { call } = await agent(mcp, defineExtension({ name: 'plugin', tools: [defineTool({
    name: 'plugin', description: 'Calls tools.', parameters: Type.Object({ tools: Type.Array(Type.String()) }),
    async execute({ tools }, api, context) {
      const results = await Promise.all(tools.map(async tool => {
        await start(tool, context.abortSignal);
        return api.executeTool(tool, { id: 1 }, context);
      }));
      return { output: [{ type: 'text', text: results.map(({ structuredOutput, diagnostics }) => JSON.stringify({ structuredOutput, diagnostics })).join('\n') }] };
    },
  })] }));
  await start('bash');
  assert.deepEqual(await lines(), []);
  assert.match(await call('plugin', { tools: ['mcp__demo__title', 'mcp__demo__pid'] }), /title-11/);
  assert.equal((await pids()).length, 1);
  assert.match(await call('plugin', { tools: ['mcp__demo__two__title'] }), /title-11/);
  assert.equal((await pids()).length, 2);
  assert.match(await call('plugin', { tools: ['mcp__broken__title'] }), /tool_unavailable.*MCP server \\"broken\\" failed to connect: .*ENOENT/);
  await writeFile(command, `#!/bin/sh\nexec '${process.execPath}' '${program}'\n`, { mode: 0o755 });
  assert.match(await call('plugin', { tools: ['mcp__broken__title'] }), /title-11/);
  const abort = new AbortController(), waiting = start('mcp__slow__title', abort.signal);
  abort.abort(Error('cut'));
  await assert.rejects(waiting, /cut/);
  await mcp.close();
  assert.equal(removed, true);

  const hurried = await tree({ connectMs: 50 }, mcpServers);
  await start('mcp__slow__title');
  await hurried.close();
});

test('two servers whose names start the name of a tool both start', async t => {
  const { configure, demo, tree, pids } = await fixture(t);
  await configure({ a: demo({ FIRST: '1' }), a__b: demo({ SECOND: '1' }) });
  let start = async (_tool: string) => {};
  await tree({}, { list: () => [], onChange: () => () => {}, onCall(listener: typeof start) { start = listener; return () => {}; } });
  await start('mcp__a__b__title');
  assert.equal((await pids()).length, 2);
});

test('a close waits for the process of a server that an extension removed', async t => {
  const { demo, tree, agent, lines, pids } = await fixture(t);
  let registered = [{ name: 'extra', config: demo({ LINGER: '300' }), extensionPath: '/ext.ts' }], changed = () => {};
  const mcp = await tree({}, { list: () => registered, onChange(listener) { changed = listener; return () => {}; }, onCall: () => () => {} });
  await (await agent(mcp)).script('await tools.mcp__extra__pid({})');
  registered = [];
  changed();
  await mcp.close();
  assert.deepEqual(await lines(), [...await pids(), `end ${(await pids())[0]}`]);
});

test('a project without trust adds no server and changes none', async t => {
  const { configure, demo, tree, cwd } = await fixture(t);
  await configure({ demo: demo() });
  await writeFile(join(cwd, '.pi/mcp.json'), JSON.stringify({ mcpServers: { demo: { enabled: false }, project: demo({ PROJECT: '1' }) } }));
  const status = async (trusted: boolean) => {
    const { notes, ui } = dialogs(), mcp = await tree({}, undefined, trusted);
    await mcp.command.run('', ui);
    assert.deepEqual(mcp.problems, []);
    return { status: notes[0], extensions: mcp.extensions.map(({ name }) => name) };
  };
  assert.deepEqual(await status(false), { status: 'demo: starts at the first use (codemode)', extensions: ['mcp', 'mcp__demo'] });
  assert.deepEqual(await status(true), { status: 'demo: disabled (codemode)\nproject: starts at the first use (codemode)', extensions: ['mcp', 'mcp__project'] });
});

test('exposures, project overrides, resources and registered servers', async t => {
  const { configure, demo, tree, agent, cwd, dir } = await fixture(t);
  await configure({
    direct: { ...demo(), exposure: 'direct' }, later: { ...demo({ LATER: '1' }), exposure: 'deferred' }, off: demo({ OFF: '1' }), bad: {},
  });
  await writeFile(join(cwd, '.pi/mcp.json'), JSON.stringify({ mcpServers: { off: { enabled: false } } }));
  let registered = [{ name: 'extra', config: demo({ EXTRA: '1' }), extensionPath: '/ext.ts' }, { name: 'direct', config: demo(), extensionPath: '/ext.ts' }], changed = () => {};
  const mcp = await tree({}, { list: () => registered, onChange(listener) { changed = listener; return () => {}; }, onCall: () => () => {} });
  assert.deepEqual(mcp.problems.map(({ message }) => message), ['server "bad" needs either "command" (stdio) or "url" (streamable HTTP)']);
  const { call, script, registry } = await agent(mcp);
  assert.match(await call('mcp__direct__title', { id: 2 }), /title-22/);
  assert.match(await call('tool_search', { query: 'title', limit: 1 }), /mcp__later__title/);
  assert.match(await call('mcp__later__title', { id: 5 }), /title-55/);
  assert.match(await script('text((await tools.mcp__extra__title({ id: 6 })).content[0].text)'), /title-66/);
  assert.match(await call('list_mcp_resources', { server: 'direct' }), /demo:\/\/one/);
  assert.match(await call('list_mcp_resource_templates', {}), /demo:\/\/\{id\}/);
  assert.match(await call('read_mcp_resource', { server: 'direct', uri: 'demo://one' }), /body of demo:\/\/one/);
  const { notes, ui } = dialogs();
  await mcp.command.run('', ui);
  assert.match(notes[0], /direct: connected, 6 tools \(direct\)\nlater: connected, 6 tools \(deferred\)\noff: disabled/);
  assert.match(notes[0], /overridden: "direct" registered by \/ext\.ts/);
  assert.deepEqual((await mcp.command.complete?.('reconnect d'))?.map(item => item.value), ['reconnect direct']);
  await mcp.command.run('reconnect direct', ui);
  assert.equal(notes[1], 'Reconnected to MCP server "direct" (connected, 6 tools).');
  assert.equal(mcp.codemode, true);
  registered = [];
  changed();
  assert.equal(registry.snapshot().extension('mcp__extra')?.namespace, undefined);
  assert.equal(mcp.codemode, false);

  const seen: (boolean | undefined)[] = [];
  mcp.onExtension(() => { seen.push(mcp.codemode); });
  registered = [{ name: 'extra', config: demo({ EXTRA: '1' }), extensionPath: '/ext.ts' }];
  changed();
  assert.equal(seen.at(-1), true);

  const codemode = async (server: object, options?: object) => {
    await configure({ demo: server }, options);
    return (await tree()).codemode;
  };
  assert.equal(await codemode(demo()), true);
  assert.equal(await codemode(demo(), { autoEnableCodemode: false }), false);
  assert.equal(await codemode({ ...demo(), enabled: false }), false);
  assert.equal(await codemode({ ...demo(), exposure: 'direct' }), false);
  assert.equal(await codemode({ ...demo(), exposure: 'deferred' }), false);
  assert.equal(await codemode({ ...demo(), exposure: 'deferred', toolExposure: { title: 'codemode' } }), true);
  const names = join(dir, 'names');
  await writeFile(names, 'title undeclarable');
  assert.equal(await codemode({ ...demo({ TOOLS: names }), exposure: 'direct' }), true);
});

test('an HTTP server gets the token of a provider or of a sign-in', async t => {
  const { configure, tree, agent } = await fixture(t);
  const tokens = new Set<string | undefined>();
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url ?? '/', base);
    const json = (value: object, status = 200, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(value)); };
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json({ resource: `${base}/mcp`, authorization_servers: [base] });
    if (url.pathname.startsWith('/.well-known/')) return json({
      issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
    });
    if (url.pathname === '/register') return json({ ...JSON.parse(body), client_id: 'koa' }, 201);
    if (url.pathname === '/authorize') return res.writeHead(302, { Location: `${url.searchParams.get('redirect_uri')}?code=c&state=${url.searchParams.get('state')}` }).end();
    if (url.pathname === '/token') return json({ access_token: 'signed-in', token_type: 'Bearer' });
    if (req.method !== 'POST') return res.writeHead(405).end();
    tokens.add(req.headers.authorization);
    if (!req.headers.authorization) return json({}, 401, { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
    const { id, method, params } = JSON.parse(body);
    if (id === undefined) return res.writeHead(202).end();
    json({ jsonrpc: '2.0', id, result: method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'web', version: '1' } }
      : method === 'tools/list' ? { tools: [{ name: 'hello', inputSchema: { type: 'object' } }] } : { content: [{ type: 'text', text: 'hello' }] } });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`, url = `${base}/mcp`;
  await configure({ provided: { url, auth: { provider: 'openai' } }, web: { url } });
  const opened: string[] = [];
  const mcp = await tree({ openUrl: url => { opened.push(url); } }), { script } = await agent(mcp);
  await script('await tools.mcp__provided__hello({})');
  assert.deepEqual([...tokens], ['Bearer key-of-openai']);
  const hello = 'text((await tools.mcp__web__hello({})).content[0].text)';
  assert.match(await script(hello), /MCP server "web" requires sign-in/);
  const { notes, ui } = dialogs(async () => {
    const response = await fetch(opened[0], { redirect: 'manual' });
    return response.headers.get('location') ?? undefined;
  });
  await mcp.command.run('', ui);
  assert.match(notes[0], /web: needs sign-in, run \/mcp login web/);
  await mcp.command.run('login', ui);
  assert.equal(notes.at(-1), 'Signed in to MCP server "web" (1 tools).');
  assert.match(await script(hello), /hello/);
  assert.ok(tokens.has('Bearer signed-in'));
  await mcp.command.run('logout web', ui);
  assert.equal(notes.at(-1), 'Signed out of MCP server "web".');
  assert.match(await script(hello), /requires sign-in/);
});
