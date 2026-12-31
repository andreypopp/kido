// The koa of ko_e2e/tests/e2e/dashboard.rs: its agent tree runs in a pane of the dashboard's session with a scripted model.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { delimiter } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { call, open, prompt, settled, treeFixture } from '../koa-tree-fixture.ts';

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
  const results: string[] = [];
  const f = await treeFixture(t, {
    env: { KO_PANE, KO_PANE_TOKEN, KO_SOCKET, PATH: [koapp, PATH].join(delimiter) },
    answer({ role, text }) {
      if (role === 'toolResult') results.push(text);
      return steps.shift() ?? 'done';
    },
  });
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
});
