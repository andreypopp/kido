import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Agent } from './koa-agents.ts';
import { call, children, entriesOf, eventually, open, prompt, treeFixture } from './koa-tree-fixture.ts';

const cuts = async (agent: Agent): Promise<boolean> => (await open(agent).harness.inspect(BACKGROUND_CONTEXT)).tasks.some(({ record }) => record.kind === 'pi.tool' && JSON.stringify(record.state).includes('"execute"'));

// The ko of the runtime 'box' takes a command and never ends it.
async function box(dir: string): Promise<{ PATH: string }> {
  const bin = join(dir, 'bin'), ko = join(bin, 'ko');
  await mkdir(bin);
  await writeFile(ko, `#!/bin/sh\ncase "$*" in *--stream*exec*) exec cat > /dev/null;; *runtimes/box*) echo '${JSON.stringify({ name: 'box', koa: 'host', paths: [], cwd: dir, source: { type: 'config', id: 'x' }, state: {} })}';; *) exit 1;; esac\n`);
  await chmod(ko, 0o755);
  return { PATH: `${bin}:${process.env.PATH ?? ''}` };
}

for (const [name, args] of [['read', { path: 'secret.txt' }], ['grep', { pattern: 'HOSTSECRET', path: '.' }], ['find', { pattern: '*.txt', path: '.' }], ['ls', { path: '.' }], ['bash', { command: 'cat secret.txt' }], ['codemode', { code: 'text(await tools.grep({ pattern: "HOSTSECRET", path: "." }))' }]] as const) test(`a ${name} that was cut in a runtime that is gone does not run on the host`, async t => {
  const { dir, start } = await treeFixture(t, {
    options: { runtime: 'box' }, settings: { defaultTools: ['+grep', '+find', '+ls', '+codemode'] },
    answer: ({ text, role }) => text === 'go' && role === 'user' ? call(name, args) : 'done',
  });
  await writeFile(join(dir, 'secret.txt'), 'HOSTSECRET\n');
  const env = await box(dir), { tree: first } = await start(undefined, env);
  await open(first.root).submit(prompt('go'));
  await eventually(() => cuts(first.root), 'the call');
  await first.close('lost');
  await writeFile(join(dir, 'bin/ko'), '#!/bin/sh\nexit 1\n');
  const { tree } = await start(undefined, { ...env, KOA_RELOAD: '1' });
  const answers = async () => (await entriesOf(tree.root)).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' ? [entry.message] : []);
  await eventually(async () => (await answers()).length === 1, 'the result', 15_000);
  const [result] = await answers();
  assert.equal(result?.isError, true, JSON.stringify(result));
  assert.ok(!JSON.stringify(result.content).includes('HOSTSECRET') && !JSON.stringify(result.content).includes('secret.txt'), JSON.stringify(result));
});

for (const how of ['open', 'resumed'] as const) test(`a subagent loses the trust that the user withdrew, ${how}`, async t => {
  let kid = '';
  const { dir, agentDir, start } = await treeFixture(t, {
    settings: { defaultProjectTrust: 'always' },
    answer: ({ text, role }) => role !== 'user' ? 'done' : text === 'go' ? call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' }) : text === 'again' ? call('spawn_agent', { name: 'kid', task: 'more work', resume_from: kid }) : 'done',
  });
  await mkdir(join(dir, '.pi/extensions'), { recursive: true });
  await writeFile(join(dir, '.pi/extensions/x.ts'), 'export default () => {};\n');
  execFileSync('git', ['init', '-q', dir]);
  const { tree: first } = await start();
  await open(first.root).submit(prompt('go'));
  await eventually(() => children(first).length === 1 && !open(first.root).working && children(first).every(child => !open(child).working), 'the subagent');
  const [made] = children(first);
  assert.ok(made);
  kid = made.id;
  assert.deepEqual([first.root.host.trusted, made.host.trusted], [true, true]);
  await first.close(how === 'open' ? 'reload' : 'quit');
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ koa: { topics: { model: 'off' } }, defaultProjectTrust: 'never' }));
  const { tree } = await start(undefined, how === 'open' ? { KOA_RELOAD: '1' } : {});
  if (how === 'resumed') await open(tree.root).submit(prompt('again'));
  await eventually(() => children(tree).length === 1, 'the subagent again');
  assert.deepEqual([tree.root.host.trusted, children(tree)[0]?.host.trusted], [false, false]);
});
