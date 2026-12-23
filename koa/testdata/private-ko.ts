import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pollUntil } from '../koa-agent-fixture.ts';
import { stopChild } from '../koa-program-fixture.ts';

export const ko = join(import.meta.dirname, '../../build/ko/bin/ko');
if (!existsSync(ko) && process.env.KO_TS_TEST_REQUIRED === '1') throw Error('build/ko/bin/ko is missing: run make build');
export const options = { skip: existsSync(ko) ? false : 'build/ko/bin/ko is missing' };

// The environment of a user of the private server in dir, with the installed koa on PATH.
export const userEnv = (dir: string): NodeJS.ProcessEnv => ({
  PATH: `${join(ko, '..')}:${join(ko, '../../../koa/bin')}:${process.env.PATH}`, KO_STATE_DIR: dir, KO_SOCKET: join(dir, 'socket'),
});

export function koApi(dir: string, method: string, path: string, body?: object): string {
  const { status, stdout, stderr } = spawnSync(ko, ['api', '-X', method, ...(body ? ['--input', '-'] : []), path], { env: userEnv(dir), encoding: 'utf8', input: body && JSON.stringify(body) });
  if (status !== 0) throw Error(`${method} ${path}: ${stdout}${stderr}`);
  return stdout;
}

export async function startKo(dir: string, runtimes: object = {}): Promise<() => Promise<void>> {
  const config = join(dir, 'config.yaml');
  await writeFile(config, JSON.stringify({ runtimes }));
  const server = spawn(ko, ['server', '--server', dir, '--config', config], { env: { PATH: '/usr/bin:/bin', HOME: dir, SHELL: '/bin/sh', KO_RUNTIME_COMMAND_KIND: '1' }, stdio: 'ignore' });
  const closed = once(server, 'close'), stop = () => stopChild(server, closed);
  await pollUntil(() => spawnSync(ko, ['api', '/version'], { env: userEnv(dir) }).status === 0, 10000, 'the server').catch(async error => { await stop(); throw error; });
  return stop;
}

// The identity of a new pane, whose program waits.
export async function startPane(dir: string): Promise<{ KO_PANE: string; KO_PANE_TOKEN: string }> {
  const script = `printf '%s' "$KO_PANE $KO_PANE_TOKEN" > '${dir}/pane.new'; mv '${dir}/pane.new' '${dir}/pane'; exec cat`;
  koApi(dir, 'POST', '/panes', { command: { type: 'argv', argv: ['/bin/sh', '-c', script] } });
  await pollUntil(() => existsSync(join(dir, 'pane')), 10000, 'the pane');
  const [KO_PANE = '', KO_PANE_TOKEN = ''] = (await readFile(join(dir, 'pane'), 'utf8')).split(' ');
  return { KO_PANE, KO_PANE_TOKEN };
}
