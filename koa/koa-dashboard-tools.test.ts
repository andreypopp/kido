import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer, Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { decodeFrame, encodeFrame, type ClientHello, type Credential, type Request } from '../webview/app/tools/wire.ts';
import { agentFixture, text } from './koa-agent-fixture.ts';
import { hostFacts, type TreeOptions } from './koa-agents.ts';
import { dashboardTools } from './koa-dashboard-tools.ts';
import { openSession } from './koa-session.ts';
import { treeFixture } from './koa-tree-fixture.ts';

const instance = 'a'.repeat(32), token = 'b'.repeat(32), session = 'session_1', pane = 'pane_1';
const database = '00000000-0000-4000-8000-000000000001';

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
  t.mock.method(fs, 'lstat', (path: string, ...args: unknown[]) => {
    if (path === directory) path = root;
    else if (path.startsWith(`${directory}/`)) { assert.equal(path, endpoint); path = socket; }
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
      if (frame.type === 'enroll') {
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
        else {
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
  return { root, env, peers, credentials, closed(index: number) {
    const peer = peers[index];
    assert.ok(peer);
    return peer.closed;
  } };
}

test('dashboard tools are lazy, isolate host agents, never publish, and do not replay a lost call', { timeout: 15_000 }, async t => {
  const b = await broker(t);
  const registrations = new Map<string, (string | undefined)[][]>();
  const f = await agentFixture(t, { env: b.env, options: { tools: true },
    runtimes: { dev: { cwd: '/work', paths: [], koa: 'host', source: { type: 'session', id: 'session_3' } } },
    kit: { resolveTrust: async () => ({ trusted: false, projects: [], grants: false }), openSession: async plan => {
    const tools = plan.extensions.flatMap(extension => extension.tools ?? []).filter(({ name }) => name.startsWith('kodb_'));
    registrations.set(plan.store.facts().id, tools.map(({ name, replay }) => [name, replay]));
    return openSession(plan);
  } } });
  const root = f.root;
  const toolModes = [['kodb_search', 'safe'], ['kodb_describe', 'safe'], ['kodb_call', 'unsafe']];
  assert.deepEqual(registrations.get(root.id), toolModes);
  assert.equal(b.peers.length, 0);
  assert.deepEqual(JSON.parse(text(await f.run(root, 'kodb_search', {}))), [{ name: 'calendar.list', description: 'List events' }]);
  const child = await f.spawn('kid', 'Work without tools');
  assert.deepEqual(registrations.get(child.id), toolModes);
  assert.equal(b.peers.length, 1);
  const described = JSON.parse(text(await f.run(child, 'kodb_describe', { name: 'calendar.list' })));
  assert.deepEqual(described.output, { type: 'array' });
  assert.deepEqual([...b.credentials.keys()], [`koa:${root.id}`, `koa:${child.id}`]);
  await f.tree.stop(child, 'stopped');
  await b.closed(1);
  assert.match(text(await f.run(root, 'spawn_agent', { topic: 'work', name: 'routed', task: 'Work in a runtime', runtime: 'dev' })), /^spawned /);
  const routed = f.agent('routed');
  assert.equal(routed.host.runtime?.name, 'dev');
  assert.deepEqual(registrations.get(routed.id), []);
  assert.deepEqual(JSON.parse(text(await f.run(root, 'kodb_call', { name: 'calendar.list', args: { limit: 2 } }))), ['event']);
  const failed = await f.run(root, 'kodb_call', { name: 'calendar.list', args: {} });
  assert.equal(failed.isError, true);
  assert.match(text(failed), /outcome is unknown/);
  await b.closed(0);
  assert.equal(b.peers.length, 2);
  assert.equal(JSON.parse(text(await f.run(root, 'kodb_search', { query: 'calendar' })))[0].name, 'calendar.list');
  assert.deepEqual(b.peers.map(({ frames }) => frames.map(frame => frame.type === 'invoke' ? frame.op.type : frame.type)), [
    ['hello', 'enroll', 'auth', 'search', 'call', 'call'], ['hello', 'enroll', 'auth', 'describe'], ['hello', 'auth', 'search'],
  ]);
  await f.tree.close('quit');
  await b.closed(2);
});

test('dashboard tool registration is absent without opt-in, in a browser, inside a runtime or when routing fails', { timeout: 15_000 }, async t => {
  const b = await broker(t);
  const options: Partial<TreeOptions> = {};
  const registrations: string[] = [];
  const f = await treeFixture(t, { answer: () => 'ok', env: b.env, options, kit: {
    openEnv: async () => { throw new Error('Runtime refused.'); }, openSession: async plan => {
    registrations.push(...plan.extensions.flatMap(extension => (extension.tools ?? []).map(({ name }) => name).filter(name => name.startsWith('kodb_'))));
    return openSession(plan);
  } } });
  for (const [tools, browser, inside, runtime] of [
    [undefined, false, undefined, undefined], [true, true, undefined, undefined], [true, false, 'inside', undefined], [true, false, undefined, 'missing'],
  ] as const) {
    Object.assign(options, { tools, browser, runtime });
    const { tree } = await f.start({ type: 'new' }, { KO_RUNTIME: inside });
    assert.equal(tree.root.host.refusal, runtime ? 'Runtime refused.' : undefined);
    assert.deepEqual(registrations, []);
    await tree.close('quit');
  }
  assert.equal(b.peers.length, 0);
});

test('dashboard tools require the explicit host tree executable, state directory and pane identity', async t => {
  const b = await broker(t);
  for (const override of [
    { PATH: undefined }, { PATH: '.' }, { KO_PANE_TOKEN: undefined }, { KO_RUNTIME: 'runtime' },
    { XDG_STATE_HOME: 'relative' }, { XDG_STATE_HOME: undefined, HOME: undefined },
  ]) assert.equal(dashboardTools(hostFacts({ ...b.env, ...override }, b.root)), undefined);
  assert.ok(dashboardTools(hostFacts(b.env, b.root)));
  assert.equal(b.peers.length, 0);
});
