import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ofType, pollUntil } from './koa-agent-fixture.ts';
import { postTool, writeSession } from './koa-program-fixture.ts';
import { newTopicId } from './records.ts';
import { sharedFixture } from './koa-shared-fixture.ts';

const prompt = (text: string) => ({ text, mode: 'prompt', attachments: [] });

test('one host isolates the feeds, pane facts, and restart answers of two roots', { timeout: 35000 }, async t => {
  const topic = newTopicId();
  const fx = await sharedFixture(t, [{ when: 'first only', tools: [postTool(topic, 'first tree answer')] }, { when: 'first only', text: '' }], 2);
  const [one, two] = await Promise.all([fx.attach(1, { terminal: true, topic }), fx.attach(2)]);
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
  await one.until(ofType('item', ({ item }) => item.kind === 'assistant' && !!item.post && JSON.stringify(item).includes('first tree answer')), cursor);
  assert.equal((await two.call('history')).status, 200);
  assert.equal(JSON.stringify(two.state.records).includes('first tree answer'), false);
  await pollUntil(() => fx.provider.requests.length === 2, 5000, 'the first tree to finish its post');
  assert.deepEqual(fx.provider.violations, []);
  const nextSession = await writeSession(one.cwd, one.sessions, 1, 'switched');
  const switching = one.state.records.length;
  assert.equal((await one.call('sessionsSwitch', { path: nextSession })).status, 200);
  await one.until(ofType('state', record => record.sessionFile === nextSession && record.life.type === 'ready'), switching);
  const restart = await one.call('prompt', prompt('/restart'));
  assert.equal(restart.status, 200, restart.text);
  const { token } = JSON.parse(restart.text);
  if (token) await one.call('leave', { token }).catch(() => undefined);
  for (const tree of [one, two]) {
    const deadline = Date.now() + 5000;
    for (;;) {
      assert.ok(Date.now() < deadline, `No restart for ${tree.pane}`);
      const record = await tree.read();
      assert.ok(record);
      if (record.type === 'output') continue;
      assert.ok(record.type === 'restart');
      assert.ok(record.args.includes(`--session=${tree === one ? nextSession : tree.sessionFile}`), JSON.stringify(record.args));
      assert.equal(record.env.OSC7577_TOKEN, tree === one ? one.resumeToken : undefined);
      assert.ok(record.env.PATH.startsWith('../..:'));
      assert.equal(record.env.KOA_RELOAD, '0');
      assert.equal(record.env.KO_PANE_TOKEN, tree.token);
      break;
    }
  }
  await assert.rejects(stat(fx.socket), { code: 'ENOENT' });
  assert.deepEqual(await fx.closed, [0, null], fx.stderr());
});

test('detach clears one root and SIGTERM clears every remaining root', { timeout: 35000 }, async t => {
  const fx = await sharedFixture(t, [], 2);
  const [one, two] = await Promise.all([fx.attach(1), fx.attach(2)]);
  const cleared = async (tree: typeof one) => {
    const log = await tree.api();
    const removed = log.some(call => call.method === 'DELETE' && call.path === `/panes/${tree.pane}/vars` &&
      ['koa.session', 'koa.name'].every(name => JSON.parse(call.body).names.includes(name)));
    const statuses = log.filter(call => call.method === 'POST' && call.path === `/panes/${tree.pane}/status`);
    const last = statuses.at(-1);
    return removed && !!last && JSON.parse(last.body).type === 'replace_subtrees' && JSON.parse(last.body).records.length === 0;
  };
  await pollUntil(async () => (await one.api()).some(call => call.method === 'PUT' && call.path === '/panes/pane_1/vars/koa.session'), 5000, 'pane_1 active');
  one.close();
  await one.closed;
  await pollUntil(() => cleared(one), 5000, 'pane_1 clearance').catch(async cause => {
    throw new Error(JSON.stringify(await one.api()), { cause });
  });
  assert.equal((await two.call('history')).status, 200);
  const again = await fx.attach(1);
  for (const tree of [again, two]) await pollUntil(async () => (await tree.api()).some(call => call.method === 'PUT' && call.path === `/panes/${tree.pane}/vars/koa.session`), 5000, 'active pane');
  fx.child.kill('SIGTERM');
  assert.deepEqual(await fx.closed, [0, null], fx.stderr());
  assert.equal(await cleared(again), true);
  assert.equal(await cleared(two), true);
});

test('both local shell paths use the attached tree environment', { timeout: 15000 }, async t => {
  const topic = newTopicId();
  const fx = await sharedFixture(t, [{ when: 'check shell', tools: [
    { name: 'bash', args: { command: 'printf "%s\\n" "$KO_TEST_SHARED_ENV" "$PI_SESSION_FILE" > tool-env' } },
    postTool(topic, 'done'),
  ] }, { when: 'check shell', text: '' }], 1, async () => ({ KO_TEST_SHARED_ENV: 'host' }));
  const tree = await fx.attach(1, { topic, env: { KO_TEST_SHARED_ENV: 'tree' } });
  assert.equal((await tree.call('prompt', prompt('check shell'))).status, 200);
  await tree.until(ofType('item', ({ item }) => item.kind === 'assistant' && !!item.post));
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
  assert.equal((await keep.call('history')).status, 200);
  await assert.rejects(stat(join(fx.dir, 'peer')), { code: 'ENOENT' });
});
