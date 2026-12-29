import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { contentText } from './text.ts';
import { ofType, pollUntil } from './koa-agent-fixture.ts';
import { closePane, nativeSource, postTool, savedEntries, savedSession, writeSession } from './koa-program-fixture.ts';
import { newTopicId } from './records.ts';
import { sharedFixture } from './koa-shared-fixture.ts';

const prompt = (text: string) => ({ text, mode: 'prompt', attachments: [] });

type Attached = Awaited<ReturnType<Awaited<ReturnType<typeof sharedFixture>>['attach']>>;
async function answer(tree: Attached) {
  const deadline = Date.now() + 5000;
  for (;;) {
    assert.ok(Date.now() < deadline, `No restart for ${tree.pane}`);
    const record = await tree.read();
    assert.ok(record);
    if (record.type === 'output') continue;
    assert.ok(record.type === 'restart');
    return record;
  }
}

test('one host isolates the feeds, pane facts, and restart answers of two roots', { timeout: 35000 }, async t => {
  const topic = newTopicId();
  const fx = await sharedFixture(t, [{ when: 'first only', tools: [postTool(topic, 'first tree answer')] }, { when: 'first only', text: '' }], 2);
  await writeFile(join(fx.dir, 'one.ts'), nativeSource("{ commands: [{ name: 'zzone', description: 'one', run: async () => {} }] }"));
  const [one, two] = await Promise.all([fx.attach(1, { terminal: true, topic, args: ['--extension=../../one.ts'] }), fx.attach(2)]);
  const hasCommand = async (tree: typeof one) => JSON.parse((await tree.call('complete', { text: '/zzone', pos: 6 })).text).options.some(({ label }: { label: string }) => label === '/zzone');
  assert.deepEqual(await Promise.all([hasCommand(one), hasCommand(two)]), [true, false]);
  for (const tree of [one, two]) {
    assert.equal(fx.child.spawnargs.some(arg => arg.includes(tree.token)), false);
    await pollUntil(async () => {
      const log = await tree.api();
      return log.some(call => call.method === 'POST' && call.path === `/panes/${tree.pane}/status`) &&
        ['koa.session', 'koa.name'].every(variable => log.some(call => call.method === 'PUT' && call.path === `/panes/${tree.pane}/vars/${variable}`));
    }, 5000, `status and variables for ${tree.pane}`);
    assert.equal((await tree.api()).some(call => ['PUT', 'POST', 'PATCH', 'DELETE'].includes(call.method) && call.path.startsWith('/panes/pane_') && !call.path.startsWith(`/panes/${tree.pane}/`)), false);
  }
  assert.deepEqual(await one.read(), { type: 'show', path: '/' });
  const until = Date.now() + 5000;
  let output = '';
  while (!output.includes(']7501;') || !output.includes(']7577;')) {
    assert.ok(Date.now() < until, output);
    const record = await one.read();
    assert.ok(record?.type === 'output');
    output += record.data;
  }
  assert.match(output, /\x1b\]7501;[^\x1b]*:app=koa/);
  assert.match(output, new RegExp(`\\x1b\\]7577;pid=${one.pid}:time=\\d+:argv=`));
  const cursor = one.state.records.length;
  assert.equal((await one.call('prompt', prompt('first only'))).status, 200);
  await one.until(ofType('rows', record => record.changes.some(change => change.rows.some(row => row.kind === 'text' && row.post && row.text.includes('first tree answer')))), cursor);
  assert.equal((await two.call('history', { topic: 'all' })).status, 200);
  assert.equal(JSON.stringify(two.state.records).includes('first tree answer'), false);
  await pollUntil(() => fx.provider.requests.length === 2, 5000, 'the first tree to finish its post');
  assert.deepEqual(fx.provider.violations, []);
  const nextSession = await writeSession(one.cwd, one.sessions, 1, 'switched');
  const switching = one.state.records.length;
  assert.equal((await one.call('sessionsSwitch', { path: nextSession })).status, 200);
  await one.until(ofType('state', record => record.sessionFile === nextSession && record.life.type === 'ready'), switching);
  assert.equal(await hasCommand(one), false);
  assert.equal((await one.call('prompt', prompt('/restart'))).status, 200);
  const answers = await Promise.all([answer(one), answer(two)]);
  assert.ok(answers[0].env.KO_APP_GENERATION);
  assert.equal(answers[0].env.KO_APP_GENERATION, answers[1].env.KO_APP_GENERATION);
  for (const [i, tree] of [one, two].entries()) {
    const record = answers[i];
    assert.deepEqual(record.args, [`--session=${tree === one ? nextSession : tree.sessionFile}`]);
    assert.equal(record.env.KOA_EXTENSION_NAME, undefined);
    assert.equal(record.env.OSC7577_TOKEN, tree === one ? one.resumeToken : undefined);
    assert.ok(record.env.PATH.startsWith('../..:'));
    assert.equal(record.env.KOA_RELOAD, 'restart');
    assert.equal(record.env.KO_PANE_TOKEN, tree.token);
    assert.equal(record.env.KOA_MOVE_NOTICE, undefined);
  }
  await assert.rejects(stat(fx.socket), { code: 'ENOENT' });
  assert.deepEqual(await fx.closed, [0, null], fx.stderr());
});

test('a peer check blocks the process; a reload then moves the busy and idle roots to one new host', { timeout: 35000 }, async t => {
  const topic = newTopicId();
  const fx = await sharedFixture(t, [{ when: 'working', gate: 'finish', tools: [postTool(topic, 'done')] }, { text: '' }, { when: 'ask after the move', tools: [postTool(topic, 'done again')] }, { text: '' }], 3);
  const extension = join(fx.dir, 'two.ts');
  const source = nativeSource("{ commands: [{ name: 'zzpeer', description: 'two', run: async (_args, ui) => { await ui.select('Pick', ['a', 'b']); } }] }");
  await writeFile(extension, source);
  const one = await fx.attach(1), two = await fx.attach(2, { topic, args: ['--extension=../../two.ts'] });
  await writeFile(extension, "throw Error('peer fault');\n");
  assert.equal((await one.call('prompt', prompt('/reload'))).status, 200);
  await one.until(ofType('notices', record => record.notices.some(({ level, text }) => level === 'error' && /pane_2.*--extension: .*peer fault/s.test(text.text))));
  for (const tree of [one, two]) assert.equal((await tree.call('history', { topic: 'all' })).status, 200);
  await writeFile(extension, source);
  assert.equal((await two.call('prompt', prompt('/zzpeer'))).status, 200);
  const { dialogs: [dialog] } = await two.until(ofType('state', record => record.dialogs.length === 1));
  assert.equal((await one.call('prompt', prompt('/reload'))).status, 200);
  await one.until(ofType('notices', record => record.notices.some(({ text }) => /editor of pane_2/.test(text.text))));
  const picker = await fx.attach(3, { picker: true, start: false });
  await picker.until(ofType('state', record => record.life.type === 'picking'));
  assert.match((await picker.call('sessionsNew')).text, /reload or session change is in progress/);
  picker.close();
  await picker.closed;
  assert.match((await two.call('sessionsNew')).text, /reload or session change is in progress/);
  assert.equal((await two.call('prompt', prompt('/reload'))).status, 200);
  await one.until(ofType('notices', record => record.notices.some(({ text }) => text.text === 'reload cancelled')));
  assert.equal((await two.call('dialog', { id: dialog.id, type: 'cancelled' })).status, 200);
  await writeFile(extension, `import { extension } from 'koa:extension';
    export default extension(async koa => { await koa.ui.confirm('Continue?', 'Ready?'); return {}; });`);
  const nextHost = await fx.candidate();
  assert.equal((await two.call('prompt', prompt('working'))).status, 200);
  await pollUntil(() => fx.provider.requests.length === 1, 5000, 'the second agent to work');
  assert.equal((await one.call('prompt', prompt('/reload'))).status, 200);
  fx.provider.release('finish');
  const [idle, busy] = await Promise.all([answer(one), answer(two)]);
  assert.ok(idle.env.KO_APP_GENERATION);
  assert.equal(idle.env.KO_APP_GENERATION, busy.env.KO_APP_GENERATION);
  assert.deepEqual([idle.env.KOA_RELOAD, busy.env.KOA_RELOAD], ['reload', 'reload']);
  assert.equal(idle.env.KOA_MOVE_NOTICE, undefined);
  assert.equal(busy.env.KOA_MOVE_NOTICE, basename(two.sessionFile, '.sqlite'));
  assert.equal(busy.env.KOA_EXTENSION_NAME, extension);
  assert.deepEqual(busy.args, [`--session=${two.sessionFile}`, `--extension=${await realpath(extension)}`]);
  assert.ok(!idle.env.KOA_EXTENSION_NAME);
  assert.notEqual(idle.env.KOA_UPLOADS, busy.env.KOA_UPLOADS);
  await nextHost();
  const next = await Promise.all([one, two].map((tree, i) => {
    const { env, args } = [idle, busy][i];
    return fx.attach(i + 1, { again: tree, env, args: args.slice(1), ...(i && { topic, start: false }) });
  }));
  const { dialogs: [startup] } = await next[1].until(ofType('state', record => record.dialogs[0]?.method === 'confirm'));
  assert.equal((await next[1].call('dialog', { id: startup.id, type: 'confirmed', confirmed: true })).status, 200);
  await next[1].until(ofType('state', record => record.life.type === 'ready'));
  assert.equal((await next[1].call('prompt', prompt('ask after the move'))).status, 200);
  await pollUntil(() => fx.provider.requests.length === 4, 5000, 'the new turn to finish its post');
  const notices = async (tree: Attached) => (await savedEntries(tree.sessionFile)).flatMap(entry => entry.type === 'custom_message' && entry.customType === 'koa.move' ? [[contentText(entry.content), entry.display]] : []);
  assert.deepEqual(await notices(one), []);
  assert.deepEqual(await notices(two), [['koa reloaded.', false]]);
  assert.equal(JSON.stringify(fx.provider.requests.at(-1)?.body.messages).match(/koa reloaded\./g)?.length, 1);
  assert.deepEqual(fx.provider.violations, []);
});

test('each root can select a model of an extension that registers once for the host', { timeout: 15000 }, async t => {
  const model = { provider: 'deferred', id: 'late-model' };
  const fx = await sharedFixture(t, [], 6, async (_dir, config) => {
    const modelsPath = join(config, 'models.json');
    const models = JSON.parse(await readFile(modelsPath, 'utf8'));
    models.providers.fake.models[0].reasoning = false;
    models.providers.deferred = { modelOverrides: { 'late-model': { name: 'Overridden name' } } };
    models.providers.late = { baseUrl: 'http://127.0.0.1', apiKey: 'test-key', api: 'openai-completions', models: [{ id: 'of-the-user' }] };
    await writeFile(modelsPath, JSON.stringify(models));
    await writeFile(join(config, 'settings.json'), JSON.stringify({ koa: { topics: { model: 'off' } } }));
    await mkdir(join(config, 'extensions'));
    await writeFile(join(config, 'extensions/deferred.ts'), `import { extension, type ProviderConfig } from 'koa:extension';
      const config = (...ids: string[]): ProviderConfig => ({
        baseUrl: 'http://127.0.0.1', apiKey: 'test-key', api: 'openai-completions',
        models: ids.map(id => ({ id, name: id, reasoning: true, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 })),
      });
      export default extension(() => ({}), { providers: { deferred: config('late-model'), late: config('agent-3', 'agent-4', 'agent-5', 'agent-6') } });\n`);
    return {};
  });
  const listModels = async (tree: Awaited<ReturnType<typeof fx.attach>>) => {
    const listed = await tree.call('models');
    assert.equal(listed.status, 200, listed.text);
    const { models }: { models: (typeof model)[] } = JSON.parse(listed.text);
    return models.filter(entry => entry.provider === model.provider);
  };
  const first = await fx.attach(1);
  assert.deepEqual(await listModels(first), [model]);
  await t.test('second root lists and selects the model', async () => {
    const tree = await fx.attach(2);
    assert.deepEqual(await listModels(tree), [model]);
    first.close();
    await first.closed;
    await pollUntil(async () => (await first.api()).some(call => call.method === 'DELETE' && call.path === `/panes/${first.pane}/vars`), 5000, 'the first root to stop');
    assert.deepEqual(await listModels(tree), [model]);
    const cursor = tree.state.records.length;
    const selected = await tree.call('model', { provider: model.provider, modelId: model.id });
    assert.equal(selected.status, 200, selected.text);
    await tree.until(ofType('state', record => record.model?.provider === model.provider && record.model.id === model.id), cursor);
  });
  const cases = [
    ['explicit model with a suffix', { model: 'late/agent-3:high' }, 'high'],
    ['saved model with a thinking level', { savedModel: { provider: 'late', id: 'agent-4', thinking: 'high' } }, 'high'],
    ['explicit model without a suffix on resume', { model: 'late/agent-5', savedModel: { provider: 'late', id: 'agent-5', thinking: 'low' } }, 'low'],
    ['saved model without a thinking level', { savedModel: { provider: 'late', id: 'agent-6' } }, 'medium'],
  ] as const;
  for (const [index, [name, options, thinking]] of cases.entries()) {
    await t.test(name, async () => {
      const pane = index + 3;
      const tree = await fx.attach(pane, { ...options, start: false });
      const state = await tree.until(ofType('state', record => record.life.type === 'ready' || record.life.type === 'failed'));
      assert.equal(state.life.type, 'ready', state.life.type === 'failed' ? state.life.message : undefined);
      assert.deepEqual([state.model?.provider, state.model?.id, state.thinking], ['late', `agent-${pane}`, thinking]);
    });
  }
});

test('two panes of one host share the module of a native extension, and each has its own koa', { timeout: 15000 }, async t => {
  const topic = newTopicId();
  const use = (when: string) => [{ when, tools: [{ name: 'who', args: {} }] }, { when, tools: [postTool(topic, 'done')] }, { when, text: '' }];
  const fx = await sharedFixture(t, [...use('ask one'), ...use('ask two'), ...use('again two')], 2, async (dir, config) => {
    await mkdir(join(config, 'extensions'), { recursive: true });
    await writeFile(join(config, 'extensions/who.ts'), `import { appendFileSync } from 'node:fs';
      import { basename, dirname } from 'node:path';
      import { defineTool, extension, hook, obj, ToolTask } from 'koa:extension';
      const log = (text: string) => appendFileSync(${JSON.stringify(join(dir, 'who.log'))}, text + '\\n');
      let calls = 0;
      log('module');
      export default extension(koa => {
        const name = basename(dirname(koa.cwd));
        log('create ' + name);
        return {
          tools: [defineTool({ name: 'who', description: '', parameters: obj({}), replay: 'safe', execute: async () => ({ output: [{ type: 'text', text: 'I am ' + name + ', call ' + ++calls }] }) })],
          hooks: [hook(ToolTask, { beforeTool: () => { log('hook ' + name); } })],
          close: async () => { log('close ' + name); },
        };
      });`);
    return {};
  });
  const log = async () => (await readFile(join(fx.dir, 'who.log'), 'utf8')).trim().split('\n');
  const one = await fx.attach(1, { topic }), two = await fx.attach(2, { topic });
  assert.deepEqual(await log(), ['module', 'create tree-1', 'create tree-2']);
  const ask = async (tree: typeof one, text: string) => {
    const before = fx.provider.requests.length;
    assert.equal((await tree.call('prompt', prompt(text))).status, 200);
    await pollUntil(() => fx.provider.requests.length === before + 3 && !tree.state.records.findLast(ofType('state', () => true))?.turn, 5000, text);
    return fx.provider.requests[before + 1]?.body.messages.at(-1)?.content;
  };
  assert.equal(await ask(one, 'ask one'), 'I am tree-1, call 1');
  assert.equal(await ask(two, 'ask two'), 'I am tree-2, call 2');
  one.close();
  await one.closed;
  await pollUntil(async () => (await log()).includes('close tree-1'), 5000, 'the close of the first pane');
  assert.equal(await ask(two, 'again two'), 'I am tree-2, call 3');
  assert.deepEqual((await log()).slice(3), ['hook tree-1', 'hook tree-1', 'hook tree-2', 'hook tree-2', 'close tree-1', 'hook tree-2', 'hook tree-2']);
  assert.deepEqual(fx.provider.violations, []);
});

test('a login in one pane gives a model to each session of the host that has none', { timeout: 15000 }, async t => {
  const topics = [newTopicId(), newTopicId()];
  const fx = await sharedFixture(t, ['first', 'second'].flatMap((when, i) => [{ when, tools: [postTool(topics[i], `answer to ${when}`)] }, { when, text: '' }]), 2, async (_dir, config) => {
    const file = join(config, 'models.json'), models = JSON.parse(await readFile(file, 'utf8'));
    delete models.providers.fake.apiKey;
    await writeFile(file, JSON.stringify(models));
    await writeFile(join(config, 'settings.json'), JSON.stringify({ koa: { topics: { model: 'off' } } }));
    return {};
  });
  const attach = async (index: number) => {
    const cwd = join(fx.dir, `cwd-${index}`), sessions = join(fx.dir, `sessions-${index}`);
    for (const path of [cwd, sessions]) await mkdir(path);
    const sessionFile = await savedSession(cwd, sessions, manager => { manager.appendMessage({ role: 'user', content: 'Start', timestamp: 1 }); });
    return fx.attach(index, { topic: topics[index - 1], again: { cwd, sessions, sessionFile } });
  };
  const panes = [await attach(1), await attach(2)], [one] = panes;
  for (const pane of panes) assert.equal(pane.state.records.findLast(record => record.type === 'state')?.model, undefined);
  assert.equal((await one.call('prompt', prompt('/login fake'))).status, 200);
  const { dialogs: [field] } = await one.until(ofType('state', record => record.dialogs[0]?.method === 'secret'));
  assert.equal((await one.call('dialog', { id: field.id, type: 'value', value: 'koa-test-key' })).status, 200);
  for (const [i, text] of ['first', 'second'].entries()) {
    await panes[i].until(ofType('state', record => record.model?.id === 'fake-model' && record.thinking === 'medium'));
    const sent = await panes[i].call('prompt', prompt(text));
    assert.equal(sent.status, 200, sent.text);
    await panes[i].until(ofType('rows', record => record.changes.some(change => change.rows.some(row => row.kind === 'text' && row.post && row.text.includes(`answer to ${text}`)))));
  }
});

test('both local shell paths use the attached tree environment', { timeout: 15000 }, async t => {
  const topic = newTopicId();
  const fx = await sharedFixture(t, [{ when: 'check shell', tools: [
    { name: 'bash', args: { command: 'printf "%s\\n" "$KO_TEST_SHARED_ENV" "$PI_SESSION_FILE" > tool-env' } },
    postTool(topic, 'done'),
  ] }, { when: 'check shell', text: '' }], 1, async () => ({ KO_TEST_SHARED_ENV: 'host' }));
  const tree = await fx.attach(1, { topic, env: { KO_TEST_SHARED_ENV: 'tree' } });
  assert.equal((await tree.call('prompt', prompt('check shell'))).status, 200);
  await tree.until(ofType('rows', record => record.changes.some(change => change.rows.some(row => row.kind === 'text' && row.post))));
  assert.equal((await tree.call('prompt', prompt('!printf "%s\\n" "$KO_TEST_SHARED_ENV" > user-env'))).status, 200);
  const tool = join(tree.cwd, 'tool-env'), user = join(tree.cwd, 'user-env');
  await pollUntil(async () => (await readFile(user, 'utf8').catch(() => '')).endsWith('\n'), 5000, 'user shell output');
  assert.deepEqual([await readFile(tool, 'utf8'), await readFile(user, 'utf8')], [`tree\n${tree.sessionFile}\n`, 'tree\n']);
});

test('detaching during a variable write does not start the peer client', { timeout: 15000 }, async t => {
  const fx = await sharedFixture(t, [], 2, async dir => {
    const hook = join(dir, 'spawn.mjs');
    await writeFile(hook, `
      import cp from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const original = cp.spawn, dir = ${JSON.stringify(dir)};
      cp.spawn = (command, args, options) => {
        if (options?.env?.KO_PANE === 'pane_1') {
          if (args.includes('/client')) writeFileSync(dir + '/peer', '');
          if (args.includes('PUT') && args.includes('/panes/pane_1/vars/koa.session')) {
            writeFileSync(dir + '/put', '');
            const script = "const fs=require('node:fs');const cp=require('node:child_process');const end=Date.now()+5000;const timer=setInterval(()=>{if(fs.existsSync(process.argv[1])){clearInterval(timer);const child=cp.spawnSync(process.argv[2],process.argv.slice(3),{stdio:'inherit'});process.exit(child.status??1)}else if(Date.now()>end)process.exit(1)},10)";
            return original(process.execPath, ['-e', script, dir + '/release', command, ...args], options);
          }
        }
        return original(command, args, options);
      };
      syncBuiltinESMExports();
    `);
    return { NODE_OPTIONS: `--import=${hook}` };
  });
  const keep = await fx.attach(2);
  const opening = await fx.attach(1, { start: false });
  await pollUntil(() => stat(join(fx.dir, 'put')).then(() => true, () => false), 5000, 'the startup PUT');
  opening.close();
  await opening.closed;
  await writeFile(join(fx.dir, 'release'), '');
  await pollUntil(async () => (await opening.api()).some(call => call.method === 'DELETE' && call.path === '/panes/pane_1/vars'), 5000, 'the stopped root to clear its vars');
  assert.equal((await keep.call('history', { topic: 'all' })).status, 200);
  await assert.rejects(stat(join(fx.dir, 'peer')), { code: 'ENOENT' });
});

const waits = `trap 'echo stopped > end; exit 1' TERM; mkfifo gate; : > ready; cat gate; echo done > end`;
const jobReplies = (topic: string, when: string) => [{ when, tools: [{ name: 'async_bash', args: { topic, name: 'build', command: waits } }] }, { when, tools: [postTool(topic, 'started')] }, { when, text: '' }];
async function startJob(fx: Awaited<ReturnType<typeof sharedFixture>>, tree: Awaited<ReturnType<Awaited<ReturnType<typeof sharedFixture>>['attach']>>, text: string) {
  const before = fx.provider.requests.length;
  assert.equal((await tree.call('prompt', prompt(text))).status, 200);
  await pollUntil(() => stat(join(tree.cwd, 'ready')).then(() => true, () => false), 5000, 'the job');
  await pollUntil(() => !tree.state.records.findLast(record => record.type === 'state')?.turn && fx.provider.requests.length === before + 3, 5000, 'the end of the turn');
}
const jobEnd = (cwd: string) => readFile(join(cwd, 'end'), 'utf8').catch(() => '');

for (const pane of ['closes', 'stays in ko and whose link ends'] as const) test(`a pane that ${pane} stops its job, and the job of another pane of the host goes on`, { timeout: 25000 }, async t => {
  const topics = [newTopicId(), newTopicId()];
  const fx = await sharedFixture(t, [...jobReplies(topics[0], 'build one'), ...jobReplies(topics[1], 'build two'), { when: 'job "build"', text: 'read' }], 2);
  const other = await fx.attach(2, { topic: topics[1] }), tree = await fx.attach(1, { topic: topics[0] });
  await startJob(fx, tree, 'build one');
  await startJob(fx, other, 'build two');
  if (pane === 'closes') await closePane(fx.dir);
  tree.close();
  await tree.closed;
  await pollUntil(async () => await jobEnd(tree.cwd) === 'stopped\n', 5000, 'the stop of the job');
  assert.equal(await jobEnd(other.cwd), '');
  await writeFile(join(other.cwd, 'gate'), 'go\n');
  await pollUntil(async () => await jobEnd(other.cwd) === 'done\n', 5000, 'the end of the other job');
});

test('a koa that ends before it has its tree does not stop the job of the koa that holds that session', { timeout: 25000 }, async t => {
  const topic = newTopicId();
  const fx = await sharedFixture(t, [...jobReplies(topic, 'build'), { when: 'job "build"', text: 'read' }], 2);
  const owner = await fx.attach(2, { topic });
  await startJob(fx, owner, 'build');
  const moved = [{ id: basename(owner.sessionFile, '.sqlite'), file: owner.sessionFile }];
  const late = await fx.attach(1, { start: false, again: owner, env: { KOA_TREE: JSON.stringify(moved) } });
  late.close();
  await late.closed;
  // The host closes the socket of a tree after its teardown.
  await pollUntil(() => late.call('history').then(() => false, () => true), 5000, 'the teardown of the koa with no tree');
  // A job that was stopped has no reader on its gate, so the write would not end.
  assert.equal(await jobEnd(owner.cwd), '');
  await writeFile(join(owner.cwd, 'gate'), 'go\n');
  await pollUntil(async () => await jobEnd(owner.cwd) === 'done\n', 5000, 'the end of the job');
});

test('a crash of the shared host leaves the job running, and the next koa announces its end once', { timeout: 25000 }, async t => {
  const topic = newTopicId();
  const fx = await sharedFixture(t, [...jobReplies(topic, 'build'), { when: 'job "build"', text: 'read' }], 1);
  const tree = await fx.attach(1, { topic });
  await startJob(fx, tree, 'build');
  await fx.crash();
  const next = await fx.attach(1, { topic, again: tree });
  await next.until(ofType('state', record => record.life.type === 'ready' && record.jobs.length === 1));
  assert.deepEqual([await jobEnd(tree.cwd), fx.provider.requests.length], ['', 3]);
  await writeFile(join(tree.cwd, 'gate'), 'go\n');
  await next.until(ofType('state', record => !record.turn && fx.provider.requests.length === 4));
  assert.equal(await jobEnd(tree.cwd), 'done\n');
  const notices = fx.provider.requests[3]?.body.messages.filter(message => message.role === 'user' && JSON.stringify(message.content).includes('job \\"build\\"'));
  assert.equal(notices?.length, 1);
  assert.deepEqual(fx.provider.violations, []);
});
