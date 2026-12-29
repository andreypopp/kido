import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request, type IncomingMessage } from 'node:http';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';
import { stub } from '../webview/app/app-fixture.ts';
import type { Surface } from '../webview/index.ts';
import { ofType, pollUntil, selfPane, sse } from './koa-agent-fixture.ts';
import { buildId, share } from './koa-build-fixture.ts';
import { startProvider, writeAgentDir, xdgEnv, type Reply } from './koa-fake-provider.ts';
import { apiCalls, feedUrl, stopChild, writeSession, type After } from './koa-program-fixture.ts';
import { endRuns } from './koa-run-fixture.ts';
import { newTopicId, type TopicId } from './records.ts';
import { koaDirs } from './koa-sdk.ts';

export async function sharedFixture(t: After, replies: Reply[], count: number, setup?: (dir: string, config: string) => Promise<Record<string, string>>) {
  const hooks: (() => unknown)[] = [];
  t.after(async () => { for (const close of hooks.reverse()) await close(); });
  const scope: After = { after: hook => { hooks.push(hook); } };
  const dir = await mkdtemp('/tmp/koa-shared-');
  scope.after(async () => { try { await endRuns(dir); } finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); } });
  const provider = await startProvider(replies);
  scope.after(() => provider.close());
  const dirs = koaDirs({}, dir), home = join(dir, 'home'), socket = join(dir, 'host.sock');
  await mkdir(home);
  // The fake ko has no `webview attach`, which a move uses to check the new host.
  const { KO_FAKE_KO: fake } = process.env;
  if (!fake) throw Error('KO_FAKE_KO is not set; run make -C koa test');
  const forward = join(dir, 'check.cjs');
  await writeFile(join(dir, 'ko'), `#!/bin/sh\ncase " $* " in *' --ko-check '*) for arg do if [ "$arg" = --ko-check ]; then if [ -f '${forward}' ]; then exec node '${forward}' "$@"; fi; exec node '${join(share, 'server.js')}' "$@"; fi; shift; done; exit 1 ;; esac\nexec '${fake}' "$@"\n`, { mode: 0o755 });
  await writeAgentDir(dirs.config, provider.baseUrl, { koa: { topics: { model: 'off' } } });
  const panes = join(dir, 'panes.json');
  await writeFile(panes, JSON.stringify(Array.from({ length: count }, (_, i) => selfPane({ id: `pane_${i + 1}` }))));
  const tools = `${resolve(share, '../../bin')}:${process.env.PATH ?? ''}`;
  let next = 0;
  const env = { HOME: home, TMPDIR: dir, PATH: `${dir}:${tools}`, ...xdgEnv(dir), PI_OFFLINE: '1', ...await setup?.(dir, dirs.config) };
  async function boot(path = socket) {
    const child = spawn(process.execPath, ['--enable-source-maps', join(share, 'server.js'), `--ko-host=${path}`], { env, cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
    const closed = once(child, 'close');
    scope.after(() => stopChild(child, closed));
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
    const deadline = AbortSignal.timeout(5000);
    await pollUntil(async () => {
      if (child.exitCode !== null) throw Error(`Shared host exited: ${stderr}`);
      const probe = createConnection(path);
      try {
        await once(probe, 'connect', { signal: deadline });
        return true;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED'))) throw error;
        return false;
      } finally {
        probe.destroy();
      }
    }, 5000, 'shared host to listen');
    return { child, closed, stderr: () => stderr, socket: path };
  }
  let running = await boot();
  async function crash() {
    running.child.kill('SIGKILL');
    await running.closed;
    await rm(socket, { force: true });
    running = await boot();
  }
  async function attach(index: number, options: { terminal?: boolean; picker?: boolean; args?: string[]; metrics?: string; topic?: TopicId; env?: Record<string, string>; start?: boolean; model?: string; savedModel?: { provider: string; id: string; thinking?: string }; again?: { cwd: string; sessions: string; sessionFile: string } } = {}) {
    const own = ++next, slot = join(dir, `tree-${own}`), { cwd, sessions } = options.again ?? { cwd: join(slot, 'cwd'), sessions: join(slot, 'sessions') };
    for (const path of [slot, cwd, sessions]) await mkdir(path, { recursive: true });
    const name = `agent-${index}`, saved = options.savedModel;
    const sessionFile = options.again?.sessionFile ?? await writeSession(cwd, sessions, 1, name, manager => {
      if (saved) manager.appendModelChange(saved.provider, saved.id);
      if (saved?.thinking !== undefined) manager.appendThinkingLevelChange(saved.thinking);
    });
    const pane = `pane_${index}`, token = `token-for-${slot}`, pid = 10000 + own;
    const api = join(slot, 'api');
    const resumeToken = options.terminal ? 'shared-test-resume-token' : '';
    const link = stub(scope, running.socket, { args: [options.picker ? '--resume' : `--session=${sessionFile}`, ...options.args ?? [], ...(options.model ? [`--model=${options.model}`] : []), ...(options.metrics ? ['--metrics', options.metrics] : [])], cwd, pid,
      env: { ...env, PATH: `../..:${tools}`, KO_PANE: pane, KO_PANE_TOKEN: token, KO_SOCKET: join(dir, 'ko.sock'), KO_FAKE_PANES: panes, KO_FAKE_API_LOG: api,
        ...options.env, ...(resumeToken ? { OSC7577_TOKEN: resumeToken } : {}) } });
    const record = await link.read();
    if (record?.type !== 'socket') throw Error(`Shared host did not send a socket: ${JSON.stringify(record)}\n${running.stderr()}`);
    const socketPath = record.path;
    const surface: Surface = options.terminal ? { type: 'terminal' } : { type: 'page', serving: true, page: { path: '/' } };
    link.send({ type: 'surface', surface });
    link.send({ type: 'supported', supported: true });
    const send = (target: string, args?: object[]) => new Promise<IncomingMessage>((resolve, reject) => {
      const body = args && Buffer.from(JSON.stringify(args));
      const req = request({ socketPath, path: target, method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(15000), headers: {
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length, 'X-App-Build': buildId() } : {}),
      } }, resolve);
      req.on('error', reject).end(body);
    });
    const feed = await send(feedUrl('/', null));
    scope.after(() => { feed.destroy(); });
    assert.equal(feed.statusCode, 200);
    const stream = sse(feed);
    if (options.start !== false) await stream.until(ofType('state', record => record.life.type === 'ready'));
    const topic = options.topic ?? newTopicId();
    const call = async (endpoint: string, body: object = {}) => {
      const res = await send(`/@rpc/koa-api/${endpoint}`, [{ sessionId: stream.state.records.findLast(record => record.type === 'state')?.sessionId, ...(endpoint === 'prompt' ? { topic } : {}), ...body }]);
      let text = '';
      for await (const chunk of res) text += chunk;
      return { status: res.statusCode, text };
    };
    return { ...link, pane, token, pid, cwd, sessions, sessionFile, resumeToken, ...stream, call,
      api: () => apiCalls(api) };
  }
  async function candidate() {
    const next = await boot(join(dir, 'next.sock'));
    await writeFile(forward, `
      const env = process.env;
      if (env.KOA_MOVE_NOTICE || env.KOA_TREE) throw Error('The check received a handover payload');
      const socket = require('node:net').connect(${JSON.stringify(next.socket)});
      socket.write(JSON.stringify({ type: 'attach', args: process.argv.slice(2), cwd: process.cwd(), env, pid: process.pid }) + '\\n');
      require('node:readline').createInterface({ input: socket }).on('line', line => {
        const record = JSON.parse(line);
        if (record.type === 'output') process.stdout.write(record.data);
        if (record.type === 'exit') process.exit(record.code);
      });
    `);
    return async () => {
      assert.deepEqual(await running.closed, [0, null], running.stderr());
      running = next;
    };
  }
  return { dir, provider, attach, crash, candidate, get socket() { return running.socket; }, get child() { return running.child; },
    get closed() { return running.closed; }, stderr: () => running.stderr() };
}
