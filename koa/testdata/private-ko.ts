import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pollUntil } from '../koa-agent-fixture.ts';
import { share } from '../koa-build-fixture.ts';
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

// The identity of a new pane, whose program waits. pane: more of the request, such as its parent.
export async function startPane(dir: string, pane: object = {}): Promise<{ KO_PANE: string; KO_PANE_TOKEN: string }> {
  const script = `printf '%s' "$KO_PANE $KO_PANE_TOKEN" > '${dir}/pane.new'; mv '${dir}/pane.new' '${dir}/pane'; exec cat`;
  koApi(dir, 'POST', '/panes', { ...pane, command: { type: 'argv', argv: ['/bin/sh', '-c', script] } });
  await pollUntil(() => existsSync(join(dir, 'pane')), 10000, 'the pane');
  const [KO_PANE = '', KO_PANE_TOKEN = ''] = (await readFile(join(dir, 'pane'), 'utf8')).split(' ');
  return { KO_PANE, KO_PANE_TOKEN };
}

// Makes a pane whose program is koa, and prints each address that koa writes to it: after a /reload, a
// koa in browser mode writes its address again and opens no browser.
export const launcher = (dir: string, pane: object) => `
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const env = Object.entries(process.env).filter(([name]) => !name.startsWith('KO_')).map(([name, value]) => name + '=' + value);
const argv = ['/bin/sh', '-c', 'cd "$0" && exec "$@"', process.cwd(), '/usr/bin/env', ...env, process.execPath, ${JSON.stringify(join(share, 'server.js'))}, ...process.argv.slice(2)];
const api = (args, input) => spawnSync(${JSON.stringify(ko)}, ['api', ...args], { encoding: 'utf8', input });
const { stdout, stderr } = api(['/panes', '--input', '-'], JSON.stringify({ cwd: process.cwd(), ...${JSON.stringify(pane)}, command: { type: 'argv', argv } }));
process.stderr.write(stderr);
writeFileSync(${JSON.stringify(join(dir, 'pane.json'))}, stdout);
const screen = '/panes/' + JSON.parse(stdout).pane + '/screen';
let printed = 0;
setInterval(() => {
  const urls = api([screen]).stdout.match(/^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/$/gm) ?? [];
  for (const url of urls.slice(printed)) { process.stdout.write(url + '\\n'); printed++; }
}, 50);
process.stdin.resume();
`;
