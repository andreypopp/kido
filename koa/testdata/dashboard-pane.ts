// The koa of ko_e2e/tests/e2e/dashboard.rs: its agent tree runs in a pane of the dashboard's session with a scripted model.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { hostFacts } from '../koa-agents.ts';
import type { Koa } from '../extension/index.ts';
import { dashboardTools } from '../koa-dashboard-tools.ts';
import { loadNative } from '../koa-native.ts';
import { call, eventually, open, prompt, settled, treeFixture } from '../koa-tree-fixture.ts';

const sql = (text: string, params?: (string | string[])[]) => call('data_query', { sql: text, ...(params ? { params } : {}) });

// Longer than the three waits of 60 s of the Rust test together, so that Rust reports a failure first.
test('koa uses the dashboard of its ko session', { timeout: 240_000 }, async t => {
  const { KO_PANE, KO_PANE_TOKEN, KO_SOCKET, PATH = '' } = process.env;
  const koapp = fileURLToPath(new URL('../../webview/app/bin', import.meta.url));
  const steps = [
    call('data_search', {}), 'done',
    call('data_search', { query: 'who pays' }), call('data_describe', { table: 'sales.order' }),
    sql('INSERT INTO "sales.Order" (customer, tags) VALUES ($1, $2)', ['Grace', ['new']]),
    sql('SELECT customer, tags, address FROM "sales.Order" ORDER BY customer'), 'done',
  ];
  const results: string[] = [], wakes: string[] = [];
  // The fixture puts HOME under /tmp, a link, which the credential store refuses.
  const state = await realpath(await mkdtemp('/tmp/ds-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const env = { KO_PANE, KO_PANE_TOKEN, KO_SOCKET, XDG_STATE_HOME: state, PATH: [koapp, PATH].join(delimiter) };
  const f = await treeFixture(t, {
    env,
    answer({ role, text }) {
      if (role === 'toolResult') results.push(text);
      if (role === 'user' && text.includes('"added"')) wakes.push(text);
      return steps.shift() ?? 'done';
    },
  });
  // An extension file, as a user has it, which shows the test its koa.
  const file = join(f.dir, 'probe.ts'), loaded: Koa[] = [];
  await writeFile(file, `import { extension } from 'koa:extension';
export default extension(koa => { globalThis.dashboardProbe(koa); return {}; });
`);
  Object.assign(globalThis, { dashboardProbe: (koa: Koa) => { loaded.push(koa); } });
  const { loadPlugins } = f.kit;
  f.kit.loadPlugins = async plan => {
    const plugins = await loadPlugins(plan), { sources, problems } = await loadNative(f.kit.library, plugins.models, [{ name: 'probe', path: file, from: 'user', root: f.dir }]);
    assert.deepEqual(problems, []);
    return { ...plugins, native: sources };
  };
  const { tree } = await f.start({ type: 'new' });
  const say = async (text: string) => {
    const done = settled(open(tree.root));
    await open(tree.root).submit(prompt(text));
    await done;
  };
  await say('too early');
  assert.match(results.splice(0).join(), /No dashboard runs in this ko session\. Start "koapp dashboard" in this session/);
  const input = createInterface({ input: process.stdin });
  t.after(() => input.close());
  const started = once(input, 'line', { signal: t.signal });
  console.log('KOA-WAITS');
  await started;
  await say('use it');
  const [search, described, inserted, selected] = results;
  assert.match(search ?? '', /"name":"sales\.Order".*Orders of the shop\./);
  assert.match(described ?? '', /Who pays\./);
  assert.match(described ?? '', /"indexes":\[\{"unique":false,"on":\[\{"field":"customer","desc":false\}\]\}\]/);
  assert.equal(inserted, '{"columns":[],"rows":[],"rowCount":1}');
  assert.equal(selected,
    '{"columns":["customer","tags","address"],"rows":[["Ada",["vip"],{"city":"Bern"}],["Grace",["new"],null]],"rowCount":2}');

  // The command of the text of data_query, so that its path is tested.
  const built = dashboardTools(hostFacts({ ...env, HOME: process.env.HOME }, f.dir), false)(randomUUID());
  const description = built.tools.find(tool => tool.name === 'data_query')?.description ?? '';
  await built.close();
  const command = /run `(.+?) watch --no-removed 'SQL'`/.exec(description)?.[1];
  assert.ok(command, description);
  const run = promisify(execFile);
  const shell = async (script: string) => (await run('/bin/sh', ['-c', script], { env: { ...process.env, ...env }, timeout: 30_000 })).stdout;
  const failure = async (script: string) => shell(script).then(() => assert.fail(script), (error: { code: number; stderr: string }) => [error.code, error.stderr]);
  const orders = `'SELECT customer FROM "sales.Order" ORDER BY customer'`;
  // Both enroll the name of the commands at the same time.
  const both = await Promise.all([1, 2].map(n => shell(`${command} query 'SELECT $1 AS n' ${n}`)));
  assert.deepEqual(both, ['{"n":1}\n', '{"n":2}\n']);
  assert.equal(await shell(`${command} query ${orders} | head -n 1`), '{"customer":"Ada"}\n');
  assert.equal(await shell(`${command} query 'UPDATE "sales.Order" SET customer = $1 WHERE customer = $1' '"Ada"' 2>&1`), '1 row changed\n');
  assert.match(await shell(`${command} search order`), /\{"kind":"table","name":"sales\.Order","title":"Orders".*\}\n/);
  assert.match(await shell(`${command} search add`), /\{"kind":"tool","name":"sales\.add","description":"Add an order\.","ready":true\}\n/);
  assert.match(await shell(`${command} describe sales.Order`), /"kind": "table"[^]*"Who pays\."/);
  assert.match(await shell(`${command} describe sales.add`), /"kind": "tool"[^]*"input": \{/);
  assert.deepEqual(await failure(`${command} describe sales.nothing`), [1, 'No tool or table has the name "sales.nothing".\n']);
  assert.equal(await shell(`${command} call sales.add '{"customer":"Edsger"}'`), '"koapp:cli"\n');
  assert.deepEqual(await failure(`${command} call sales.refund`), [1, 'The till is closed.\nThe tool can have run and saved changes. Check before you call it again.\n']);
  const [infinite, reason] = await failure(`${command} query 'SELECT 9e999 AS n'`);
  assert.deepEqual([infinite, reason], [1, 'invalid SQL result value\n']);
  const [status, refused] = await failure(`${command} watch 'DELETE FROM "sales.Order"'`);
  assert.equal(status, 1);
  assert.match(String(refused), /readOnly|only read/);

  await shell(`${command} query 'INSERT INTO "sales.Order" (customer, tags, address) VALUES ($1, $2, $3)' '"Zed"' '["a","b"]' '{"city":"Olten"}'`);
  const pair = `FROM \\"sales.Order\\" WHERE customer IN ('Ada', 'Zed')`;
  assert.equal(await shell(`${command} query "SELECT tags, address ${pair} ORDER BY customer"`),
    '{"tags":["vip"],"address":{"city":"Bern"}}\n{"tags":["a","b"],"address":{"city":"Olten"}}\n');
  const watching = spawn('/bin/sh', ['-c', `exec ${command} watch --initial "SELECT id, tags, address ${pair} ORDER BY customer"`],
    { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => watching.kill('SIGKILL'));
  const lines = createInterface({ input: watching.stdout })[Symbol.asyncIterator]();
  const line = async () => JSON.parse((await lines.next()).value as string) as { added?: object; changed?: { tags: unknown }; was?: object };
  await line();
  await line();
  const set = (values: string, where: string) => shell(`${command} query "UPDATE \\"sales.Order\\" SET ${values} WHERE ${where}"`);
  // One statement changes only the text of the row of Ada, and a value of the row of Zed.
  await set(`tags = iif(customer = 'Ada', '[ \\"vip\\" ]', tags), address = iif(customer = 'Zed', '{\\"city\\":\\"Chur\\"}', address)`, `customer IN ('Ada', 'Zed')`);
  const zed = await line();
  assert.deepEqual([zed.changed?.tags, zed.was], [['a', 'b'], { address: { city: 'Olten' } }]);
  await set(`address = '{\\"city\\":\\"Biel\\"}'`, `customer = 'Ada'`);
  const ada = await line();
  assert.deepEqual([ada.changed?.tags, ada.was], [['vip'], { address: { city: 'Bern' } }]);
  watching.kill('SIGTERM');

  steps.push(call('async_bash', { topic: 'Orders', name: 'orders', stream: true, service: true,
    command: `${command} watch --no-removed --initial 'SELECT id, customer FROM "sales.Order"'` }), 'done');
  await say('watch the orders');
  await eventually(() => wakes.some(wake => wake.includes('"Grace"')), 'the rows of the watch', 30_000);
  await eventually(() => !open(tree.root).working, 'the end of the turn', 30_000);
  steps.push(call('service_call', { name: 'sales.add', args: { customer: 'Linus' } }), 'done');
  await say('add an order');
  await eventually(() => wakes.some(wake => wake.includes('"Linus"')), 'the wake for the new row', 30_000);
  await eventually(() => !open(tree.root).working, 'the end of the turn', 30_000);

  const names = 'SELECT customer FROM "sales.Order" ORDER BY customer';
  type Order = { customer: string };
  const watch = (koa: Koa) => {
    const rows = koa.data.watch<Order>(names)[Symbol.asyncIterator]();
    return { rows, async until(customer: string) {
      for (;;) {
        const { value, done } = await rows.next();
        assert.ok(!done, `the watch ended before ${customer}`);
        if (value.some(row => row.customer === customer)) return;
      }
    } };
  };
  const [first] = loaded;
  assert.ok(first);
  assert.ok((await first.data.execute<Order>(names)).rows.some(row => row.customer === 'Linus'));
  const old = watch(first);
  await old.until('Linus');
  assert.equal(await first.data.call('sales.add', { customer: 'Barbara' }), 'koa:' + tree.root.id);
  await old.until('Barbara');
  // The dashboard stops and starts again while the watch waits.
  const restarted = once(input, 'line', { signal: t.signal }), pending = old.rows.next();
  console.log('KOA-RESTARTS');
  await restarted;
  assert.equal((await pending).done, false);
  await first.data.call('sales.add', { customer: 'Tony' });
  await old.until('Tony');

  const ending = old.rows.next();
  await tree.close('reload');
  assert.equal((await ending).done, true);
  await f.start({ type: 'continue' }, { KOA_RELOAD: '1' });
  const second = loaded.at(-1);
  assert.ok(second && second !== first);
  const next = watch(second);
  await next.until('Tony');
  await second.data.call('sales.add', { customer: 'Niklaus' });
  await next.until('Niklaus');
  assert.equal((await old.rows.next()).done, true);
});
