import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer, Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import type { Query, TableDescription } from '../webview/app/tools/data-wire.ts';
import { decodeFrame, encodeFrame, type ClientHello, type Credential, type Request } from '../webview/app/tools/wire.ts';
import { agentFixture, text } from './koa-agent-fixture.ts';
import { hostFacts, type Kit, type TreeOptions } from './koa-agents.ts';
import { NO_DASHBOARD } from './extension/host.ts';
import type { Data, Koa } from './extension/index.ts';
import { dashboardTools, MAX_QUERY_ROWS, queryText, SERVICE, tablesText } from './koa-dashboard-tools.ts';
import { openSession } from './koa-session.ts';
import { nativeOf } from './koa-session-fixture.ts';
import { eventually, open, treeFixture } from './koa-tree-fixture.ts';

const instance = 'a'.repeat(32), token = 'b'.repeat(32), session = 'session_1', pane = 'pane_1';
const database = '00000000-0000-4000-8000-000000000001';
const SEARCH = `${SERVICE}_search`, DESCRIBE = `${SERVICE}_describe`, CALL = `${SERVICE}_call`;
const MODES = [[SEARCH, 'safe'], [DESCRIBE, 'safe'], [CALL, 'unsafe'],
  ['data_search', 'safe'], ['data_describe', 'safe'], ['data_query', 'unsafe']];
const NAMES = MODES.map(([name]) => name);
const QUERIES: Record<string, Query> = {
  'select a, b': { columns: ['a', 'b'], rows: [[{ type: 'integer', value: '1' }, { type: 'null' }]], row_count: '1' },
  'update t returning big': { columns: ['big'], rows: [[{ type: 'integer', value: '9007199254740993' }]], row_count: '1' },
  'delete from t': { columns: [], rows: [], row_count: '2' },
  'delete from t returning id': { columns: ['id'], rows: [[{ type: 'integer', value: '7' }]], row_count: '1' },
  'select tags': { columns: ['tags'], rows: [[{ type: 'json', value: '["a",{"b":1}]' }]], row_count: '1' },
  'select mixed': { columns: ['tags'], rows: [[{ type: 'json', value: '1' }]], row_count: '1' },
};

const owner = { id: '00000000-0000-4000-8000-000000000002', name: 'sales' };
const ORDER: TableDescription = { name: 'sales.Order', owner, definition: { name: 'Order', schema: {
  type: 'object', title: 'Orders', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false }, indexes: [{ unique: true, on: [{ field: 'id', desc: true }] }] } };
const summary = { name: ORDER.name, owner, title: 'Orders', fields: [{ name: 'id', type: 'string' }] };
const installKoapp = (root: string) => fs.writeFile(join(root, 'koapp'), '#!/bin/sh\n', { mode: 0o700 });

async function broker(t: TestContext) {
  const root = await fs.mkdtemp(join(await fs.realpath('/tmp'), 'kt-'));
  const socket = join(root, 'broker'), ko = join(root, 'ko'), discovery = join(root, 'discovery.cjs');
  const env = { PATH: `${root}:/usr/bin:/bin`, KO_PANE: pane, KO_PANE_TOKEN: token, KO_SOCKET: join(root, 'socket'), XDG_STATE_HOME: join(root, 'state') };
  await fs.writeFile(ko, `#!/bin/sh
if [ -n "$KO_FAKE_KO" ]; then exec "$KO_FAKE_KO" "$@"; fi
exec '${process.execPath}' '${discovery}' "$@"
`, { mode: 0o700 });
  const layout = { revision: 1, panes: [{ id: pane, dead: null }],
    layout: { sessions: [{ id: session, state: 'open', windows: [{ tree: { pane } }], floats: [] }] } };
  await fs.writeFile(discovery, `
if (process.argv[2] !== 'api' || process.env.KO_SOCKET !== ${JSON.stringify(env.KO_SOCKET)} ||
    process.env.KO_PANE !== '${pane}' || process.env.KO_PANE_TOKEN !== '${token}') process.exit(2);
switch (process.argv[3]) {
  case '/version': process.stdout.write('${JSON.stringify({ instance, status_record_limit: 64 })}'); break;
  case '/layout': process.stdout.write('${JSON.stringify(layout)}'); break;
  default: process.exit(2);
}
`);
  const directory = `/tmp/koapp-${process.getuid!()}`, endpoint = `${directory}/${instance}-${session}.sock`;
  const lstat = fs.lstat.bind(fs);
  const watched = { title: 'a', lookups: 0, cancel: false };
  t.mock.method(fs, 'lstat', (path: string, ...args: unknown[]) => {
    if (path === directory) path = root;
    else if (path.startsWith(`${directory}/`)) { assert.equal(path, endpoint); path = socket; watched.lookups++; }
    return Reflect.apply(lstat, fs, [path, ...args]);
  });
  const connect = Socket.prototype.connect;
  t.mock.method(Socket.prototype, 'connect', function (this: Socket, ...args: unknown[]) {
    const [arg] = args;
    const options: unknown = Array.isArray(arg) ? arg[0] : undefined;
    if (options && typeof options === 'object' && 'path' in options && typeof options.path === 'string' && options.path.startsWith(`${directory}/`)) {
      assert.equal(options.path, endpoint);
      return Reflect.apply(connect, this, [{ path: socket }]);
    }
    return Reflect.apply(connect, this, args);
  });
  const peers: { socket: Socket; closed: Promise<void>; frames: (ClientHello | Request)[] }[] = [];
  const credentials = new Map<string, Credential>();
  const held = Promise.withResolvers<number>();
  const server = createServer(socket => {
    socket.on('error', () => {});
    const closed = new Promise<void>(resolve => socket.once('close', resolve));
    const frames: (ClientHello | Request)[] = [];
    peers.push({ socket, closed, frames });
    let phase: 'pre_auth' | 'established' = 'pre_auth';
    createInterface({ input: socket }).on('error', () => {}).on('line', text => {
      const line = Buffer.from(`${text}\n`);
      if (!frames.length) {
        const frame = decodeFrame('clientHello', line);
        assert.ok(frame.type === 'hello');
        assert.deepEqual(frame, { type: 'hello', version: 1, pane, token, instance, session,
          ...(frame.database === undefined ? {} : { database }) });
        frames.push(frame);
        socket.write(encodeFrame('serverHello', { type: 'welcome', version: 1, instance, session, database, connection: 'c'.repeat(32) }));
        return;
      }
      const frame = decodeFrame('request', line, phase);
      frames.push(frame);
      const { id } = frame;
      if (frame.type === 'data') {
        if (frame.op.type === 'tables') return void socket.write(encodeFrame('reply', { type: 'data', id, outcome: { type: 'tables', tables: [summary] } }, phase));
        if (frame.op.type === 'describe_table') return void socket.write(encodeFrame('reply', { type: 'data', id, outcome: { type: 'table', table: ORDER } }, phase));
        if (frame.op.type === 'unwatch') return void socket.write(encodeFrame('reply', { type: 'data', id, outcome: { type: 'unwatched', watch: frame.op.watch } }, phase));
        if (frame.op.type === 'next') return;
        if (frame.op.type === 'watch' && watched.cancel) {
          watched.cancel = false;
          return void socket.write(encodeFrame('reply', { type: 'error', id, kind: 'cancelled', message: 'cancelled' }, phase));
        }
        if (frame.op.type === 'watch' && frame.op.statement.sql === 'select w') {
          return void socket.write(encodeFrame('reply', { type: 'data', id, outcome: { type: 'reset', watch: '1', version: '1', columns: ['title'], items: [{ key: '1', row: [{ type: 'text', value: watched.title }] }] } }, phase));
        }
        if (frame.op.type === 'watch') return void socket.write(encodeFrame('reply', { type: 'error', id, kind: 'invalid', message: `near "${frame.op.statement.sql}": syntax error` }, phase));
        assert.ok(frame.op.type === 'execute');
        const { sql } = frame.op.statement, query = QUERIES[sql];
        if (query) socket.write(encodeFrame('reply', { type: 'data', id, outcome: { type: 'executed', result: query } }, phase));
        else if (sql === 'lose') socket.end();
        else if (sql === 'hang') held.resolve(id);
        else socket.write(encodeFrame('reply', { type: 'error', id, kind: 'invalid', message: `near "${sql}": syntax error` }, phase));
      } else if (frame.type === 'cancel') {
        socket.write(encodeFrame('reply', { type: 'cancel_ack', id }, phase));
        socket.write(encodeFrame('reply', { type: 'error', id: frame.target, kind: 'cancelled', message: 'cancelled' }, phase));
      } else if (frame.type === 'enroll') {
        assert.ok(!credentials.has(frame.name));
        const service = { id: randomUUID(), name: frame.name };
        credentials.set(frame.name, { service, secret: frame.secret });
        socket.write(encodeFrame('reply', { type: 'enrolled', id, service }, phase));
      } else if (frame.type === 'auth') {
        const { service } = frame.credential;
        assert.deepEqual(frame.credential, credentials.get(service.name));
        socket.write(encodeFrame('reply', { type: 'authenticated', id, service }, phase));
        phase = 'established';
      } else if (frame.type === 'invoke' && frame.op.type === 'search') {
        socket.write(encodeFrame('reply', { type: 'invoke', id, outcome: { type: 'found', tools: [{ name: 'calendar.list', description: 'List events' }] } }, phase));
      } else if (frame.type === 'invoke' && frame.op.type === 'describe') {
        socket.write(encodeFrame('reply', { type: 'invoke', id, outcome: { type: 'described', contract: {
          name: frame.op.name, description: 'List events', input: '{"type":"object"}', output: '{"type":"array"}',
        } } }, phase));
      } else if (frame.type === 'invoke' && frame.op.type === 'call') {
        const args: unknown = JSON.parse(frame.op.args);
        assert.equal(frame.op.name, 'calendar.list');
        if (JSON.stringify(args) === '{}') socket.end();
        else if (args && typeof args === 'object' && 'fail' in args && (args.fail === 'failed' || args.fail === 'invalid_arguments')) {
          socket.write(encodeFrame('reply', { type: 'invoke', id, outcome: { type: 'failed', kind: args.fail, message: `Wrote one row.\nThen ${args.fail}.` } }, phase));
        } else {
          assert.deepEqual(args, { limit: 2 });
          socket.write(encodeFrame('reply', { type: 'invoke', id, outcome: { type: 'called', result: '["event"]' } }, phase));
        }
      } else assert.fail(`Unexpected operation ${frame.type}`);
    });
  });
  server.listen(socket);
  await once(server, 'listening');
  t.after(async () => {
    for (const peer of peers) peer.socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(root, { force: true, recursive: true });
  });
  return { root, env, socket, peers, credentials, watched, held: held.promise, closed(index: number) {
    const peer = peers[index];
    assert.ok(peer);
    return peer.closed;
  } };
}

test('a host agent with koapp on PATH has the dashboard tools, lazily, and no lost write is repeated', { timeout: 20_000 }, async t => {
  const b = await broker(t);
  await installKoapp(b.root);
  const registrations = new Map<string, (string | undefined)[][]>();
  const f = await agentFixture(t, { env: b.env,
    runtimes: { dev: { cwd: '/work', paths: [], koa: 'host', source: { type: 'session', id: 'session_3' } } },
    kit: { resolveTrust: async () => ({ trusted: false, projects: [], grants: false }), openSession: async plan => {
    const tools = plan.extensions.flatMap(extension => extension.tools ?? []).filter(({ name }) => NAMES.includes(name));
    registrations.set(plan.store.facts().id, tools.map(({ name, replay }) => [name, replay]));
    return openSession(plan);
  } } });
  const root = f.root;
  assert.deepEqual(registrations.get(root.id), MODES);
  assert.equal(b.peers.length, 0);
  assert.deepEqual(JSON.parse(text(await f.run(root, SEARCH, {}))), [{ name: 'calendar.list', description: 'List events' }]);
  const child = await f.spawn('kid', 'Work without tools');
  assert.deepEqual(registrations.get(child.id), MODES);
  assert.equal(b.peers.length, 1);
  const described = JSON.parse(text(await f.run(child, DESCRIBE, { name: 'calendar.list' })));
  assert.deepEqual(described.output, { type: 'array' });
  assert.deepEqual([...b.credentials.keys()], [`koa:${root.id}`, `koa:${child.id}`]);
  await f.tree.stop(child, 'stopped');
  await b.closed(1);
  assert.match(text(await f.run(root, 'spawn_agent', { topic: 'work', name: 'routed', task: 'Work in a runtime', runtime: 'dev' })), /^spawned /);
  const routed = f.agent('routed');
  assert.equal(routed.host.runtime?.name, 'dev');
  assert.deepEqual(registrations.get(routed.id), []);
  assert.equal(text(await f.run(root, 'data_query', { sql: 'select a, b', params: [1, 'x', true, null, ['b'], { z: 1, a: [2] }] })), '{"columns":["a","b"],"rows":[[1,null]],"rowCount":1}');
  assert.equal(text(await f.run(root, 'data_query', { sql: 'select tags' })), '{"columns":["tags"],"rows":[[["a",{"b":1}]]],"rowCount":1}');
  const mixed = await f.run(root, 'data_query', { sql: 'select mixed' });
  assert.equal(mixed.isError, true);
  assert.match(text(mixed), /^Column "tags" is not a list or an object/);
  assert.equal(text(await f.run(root, 'data_query', { sql: 'delete from t' })), '{"columns":[],"rows":[],"rowCount":2}');
  assert.equal(text(await f.run(root, 'data_query', { sql: 'delete from t returning id' })), '{"columns":["id"],"rows":[[7]],"rowCount":1}');
  assert.deepEqual(JSON.parse(text(await f.run(root, 'data_search', {}))), [summary]);
  assert.deepEqual(JSON.parse(text(await f.run(root, 'data_describe', { table: 'sales.order' }))),
    { name: 'sales.Order', owner, schema: ORDER.definition.schema, indexes: ORDER.definition.indexes });
  assert.equal(text(await f.run(root, 'data_describe', { table: 'order' })), 'Expected a table name such as "sales.Order".');
  const unsafe = await f.run(root, 'data_query', { sql: 'update t returning big' });
  assert.equal(unsafe.isError, true);
  assert.equal(text(unsafe), 'The statement ran, and a write is saved: do not run it again. The result has an integer outside the safe range; use CAST(... AS TEXT) for that column.');
  const refused = await f.run(root, 'data_query', { sql: 'oops' });
  assert.equal(refused.isError, true);
  assert.equal(text(refused), 'near "oops": syntax error');
  assert.deepEqual(JSON.parse(text(await f.run(root, CALL, { name: 'calendar.list', args: { limit: 2 } }))), ['event']);
  const threw = await f.run(root, CALL, { name: 'calendar.list', args: { fail: 'failed' } });
  assert.equal(threw.isError, true);
  assert.equal(text(threw), 'Wrote one row.\nThen failed.\nThe tool can have run and saved changes. Check before you call it again.');
  const unrun = await f.run(root, CALL, { name: 'calendar.list', args: { fail: 'invalid_arguments' } });
  assert.equal(unrun.isError, true);
  assert.equal(text(unrun), 'Wrote one row.\nThen invalid_arguments.');
  assert.equal(text(await f.run(root, CALL, { name: 'x', args: {} })), 'Invalid tool name "x".');
  const lost = await f.run(root, 'data_query', { sql: 'lose' });
  assert.equal(lost.isError, true);
  assert.match(text(lost), /outcome is unknown/);
  await b.closed(0);
  const failed = await f.run(root, CALL, { name: 'calendar.list', args: {} });
  assert.equal(failed.isError, true);
  assert.match(text(failed), /outcome is unknown/);
  await b.closed(2);
  assert.deepEqual(b.peers.map(({ frames }) => frames.map(frame => frame.type === 'invoke' || frame.type === 'data' ? frame.op.type : frame.type)), [
    ['hello', 'enroll', 'auth', 'search', 'execute', 'execute', 'execute', 'execute', 'execute', 'tables', 'describe_table', 'execute', 'execute', 'call', 'call', 'call', 'execute'], ['hello', 'enroll', 'auth', 'describe'], ['hello', 'auth', 'call'],
  ]);
  const sent = b.peers[0]?.frames[4];
  assert.ok(sent?.type === 'data' && sent.op.type === 'execute');
  assert.deepEqual(sent.op.statement.params.map(({ type }) => type), ['integer', 'text', 'bool', 'null', 'text', 'text']);
  assert.deepEqual(sent.op.statement.params.slice(4), [{ type: 'text', value: '["b"]' }, { type: 'text', value: '{"a":[2],"z":1}' }]);
  await fs.rename(b.socket, `${b.socket}.off`);
  assert.equal(text(await f.run(root, 'data_query', { sql: 'delete from t' })), NO_DASHBOARD);
  await fs.rename(`${b.socket}.off`, b.socket);
  assert.equal(text(await f.run(root, 'data_query', { sql: 'delete from t' })), '{"columns":[],"rows":[],"rowCount":2}');
  const hung = f.run(root, 'data_query', { sql: 'hang' }), target = await b.held;
  await open(root).abort();
  assert.equal((await hung).isError, true);
  await eventually(() => b.peers[3]?.frames.some(frame => frame.type === 'cancel' && frame.target === target), 'the cancel of the query');
  await f.tree.close('quit');
});

// An extension of koa which keeps the koa of each agent.
function keeping(kit: Kit): Map<string, Koa> {
  const made = new Map<string, Koa>(), { loadPlugins } = kit;
  kit.loadPlugins = async plan => ({ ...await loadPlugins(plan), native: [nativeOf(koa => { made.set(koa.id, koa); return {}; })] });
  return made;
}

test('koa.data uses the connection of its agent, and its watch connects again until koa closes', { timeout: 20_000 }, async t => {
  const b = await broker(t);
  await installKoapp(b.root);
  const f = await agentFixture(t, { env: b.env, kit: { resolveTrust: async () => ({ trusted: false, projects: [], grants: false }) } });
  const made = keeping(f.kit);
  await f.open({ type: 'new', id: 'data-session' });
  const dataOf = (id: string): Data => made.get(id)?.data ?? assert.fail(id);
  const data = dataOf(f.root.id);
  assert.equal(b.peers.length, 0);
  assert.deepEqual((await data.execute('select a, b')).rows, [{ a: 1, b: null }]);
  await f.run(f.root, SEARCH, {});
  assert.equal(b.peers.length, 1);
  const child = await f.spawn('kid', 'Work without tools');
  assert.deepEqual(await dataOf(child.id).call('calendar.list', { limit: 2 }), ['event']);
  await f.run(child, SEARCH, {});
  assert.equal(b.peers.length, 2);

  b.watched.cancel = true;
  const rows = data.watch<{ title: string }>('select w')[Symbol.asyncIterator]();
  assert.deepEqual((await rows.next()).value, [{ title: 'a' }]);
  assert.equal(b.watched.cancel, false);
  let next = rows.next();
  b.watched.title = 'b';
  b.peers[0]?.socket.destroy();
  assert.deepEqual((await next).value, [{ title: 'b' }]);
  next = rows.next();
  await fs.rename(b.socket, `${b.socket}.off`);
  const lookups = b.watched.lookups;
  b.watched.title = 'c';
  b.peers.at(-1)?.socket.destroy();
  await eventually(() => b.watched.lookups > lookups, 'a connect without a broker');
  await fs.rename(`${b.socket}.off`, b.socket);
  assert.deepEqual((await next).value, [{ title: 'c' }]);
  await assert.rejects(data.watch('oops')[Symbol.asyncIterator]().next(), { kind: 'invalid', message: 'near "oops": syntax error' });
  await assert.rejects(data.execute('lose'), { kind: 'unknown_outcome' });
  assert.equal(b.peers.flatMap(({ frames }) => frames).filter(frame => frame.type === 'data' && frame.op.type === 'execute' && frame.op.statement.sql === 'lose').length, 1);

  assert.deepEqual((await rows.next()).value, [{ title: 'c' }]);
  next = rows.next();
  await f.tree.close('quit');
  assert.equal((await next).done, true);
  await Promise.all(b.peers.map((_, index) => b.closed(index)));
});

test('dashboard tools are absent without koapp, in a browser, inside a runtime or when routing fails', { timeout: 15_000 }, async t => {
  const b = await broker(t);
  const options: Partial<TreeOptions> = {};
  const registrations: string[] = [];
  const f = await treeFixture(t, { answer: () => 'ok', env: b.env, options, kit: {
    openEnv: async () => { throw new Error('Runtime refused.'); }, openSession: async plan => {
    registrations.push(...plan.extensions.flatMap(extension => (extension.tools ?? []).map(({ name }) => name).filter(name => NAMES.includes(name))));
    return openSession(plan);
  } } });
  const made = keeping(f.kit);
  const refuses = async (id: string, message: RegExp) => {
    const { data } = made.get(id) ?? assert.fail(id);
    await assert.rejects(data.execute('select a, b'), { message });
    await assert.rejects(data.call('calendar.list', {}), { message });
    await assert.rejects(data.watch('select w')[Symbol.asyncIterator]().next(), { message });
  };
  const without = await f.start({ type: 'new' });
  await refuses(without.tree.root.id, /koapp is not on PATH/);
  await installKoapp(b.root);
  assert.deepEqual(registrations, []);
  await without.tree.close('quit');
  for (const [browser, more, runtime, message] of [
    [true, {}, undefined, /browser session/], [false, { KO_RUNTIME: 'inside' }, undefined, /runtime/], [false, {}, 'missing', /runtime/], [false, { KO_PANE_TOKEN: undefined }, undefined, /not run in a pane of ko/],
  ] as const) {
    Object.assign(options, { browser, runtime });
    const { tree } = await f.start({ type: 'new' }, more);
    assert.equal(tree.root.host.refusal, runtime ? 'Runtime refused.' : undefined);
    await refuses(tree.root.id, message);
    assert.deepEqual(registrations, []);
    await tree.close('quit');
  }
  assert.equal(b.peers.length, 0);
});

test('a query result keeps whole rows within the row and byte limits', () => {
  const lines = (rows: Record<string, string | number>[]) => queryText({ columns: Object.keys(rows[0] ?? {}), rows, rowCount: rows.length }).split('\n');
  const many = lines(Array.from({ length: MAX_QUERY_ROWS + 3 }, (_, n) => ({ n })));
  assert.equal(JSON.parse(many[0] ?? '').rows.length, MAX_QUERY_ROWS);
  assert.equal(JSON.parse(many[0] ?? '').rowCount, MAX_QUERY_ROWS + 3);
  assert.match(many[1] ?? '', new RegExp(`^${MAX_QUERY_ROWS} of ${MAX_QUERY_ROWS + 3} rows shown, 3 left out`));
  const wide = lines(Array.from({ length: 3 }, () => ({ text: 'é'.repeat(10_000) })));
  assert.equal(JSON.parse(wide[0] ?? '').rows.length, 2);
  assert.match(wide[1] ?? '', /^2 of 3 rows shown, 1 left out/);
  const one = lines([{ text: 'x'.repeat(60_000) }]);
  assert.deepEqual(JSON.parse(one[0] ?? '').rows, []);
  assert.match(one[1] ?? '', /^0 of 1 rows shown, 1 left out/);
  assert.match(queryText({ columns: ['x'.repeat(60_000)], rows: [{}], rowCount: 1 }).split('\n')[1] ?? '', /^0 of 1 rows shown/);
  const [tables, note] = tablesText(Array.from({ length: 3 }, () => ({ ...summary, description: 'x'.repeat(20_000) }))).split('\n');
  assert.equal(JSON.parse(tables ?? '').length, 2);
  assert.equal(note, '2 of 3 tables shown, 1 left out. Use a narrower query.');
});

test('dashboard tools require the explicit host tree executable, state directory and pane identity', async t => {
  const b = await broker(t);
  for (const override of [
    { PATH: undefined }, { PATH: '.' }, { KO_PANE_TOKEN: undefined }, { KO_RUNTIME: 'runtime' },
    { XDG_STATE_HOME: 'relative' }, { XDG_STATE_HOME: undefined, HOME: undefined },
  ]) {
    const refused = dashboardTools(hostFacts({ ...b.env, ...override }, b.root), false)('root');
    assert.deepEqual(refused.tools, []);
    await assert.rejects(refused.data.execute('select a, b'), /runtime|pane of ko/);
  }
  await installKoapp(b.root);
  const made = dashboardTools(hostFacts(b.env, b.root), false)('root');
  assert.equal(made.tools.length, NAMES.length);
  await made.close();
  assert.equal(b.peers.length, 0);
});
