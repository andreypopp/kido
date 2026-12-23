import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { agentFixture, text } from './koa-agent-fixture.ts';
import { which } from './koa-child.ts';

const noTrust = (dir: string, reason: string) => `subagent @kid does not get the trust of its parent for ${dir}, so the extensions of the project do not load for it: ${reason}`;

// A trusted root in a repository with a worktree, and a git of the test on PATH. Another directory is trusted only by a grant.
async function trustFixture(t: TestContext) {
  let root: string | undefined;
  const trusts: string[] = [];
  const s = await agentFixture(t, { kit: { resolveTrust: async ({ cwd, granted }) => { root ??= cwd; const trusted = granted !== undefined || cwd === root || trusts.includes(cwd); return { trusted, projects: [], grants: trusted }; } } });
  const PATH = process.env.PATH ?? '', real = which('git', PATH, s.dir), ko = which('ko', PATH, s.dir), bin = join(s.dir, 'git-bin'), log = join(s.dir, 'git-log'), tree = join(s.dir, 'tree'), notes: string[] = [];
  assert.ok(real && ko);
  const run = (...args: string[]) => execFileSync(real, ['-C', s.dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { env: { PATH, HOME: s.dir } });
  run('init', '-q');
  run('commit', '-q', '--allow-empty', '-m', 'first');
  run('worktree', 'add', '-q', '--detach', tree);
  await mkdir(bin);
  const env: NodeJS.ProcessEnv = {};
  const use = (more: NodeJS.ProcessEnv) => { Object.assign(env, more); Object.assign(s.root.host.facts.env, more); };
  const listen = () => { const { hooks } = s.root.view, { notify } = hooks; hooks.notify = (message, level) => { if (message.startsWith('subagent @')) notes.push(message); notify(message, level); }; };
  use({ PATH: `${bin}${delimiter}${PATH}` });
  listen();
  return {
    s, tree, trusts, notes, use, exec: `exec '${real}' "$@"`,
    async git(script: string) { await writeFile(join(bin, 'git'), `#!/bin/sh\necho "$LC_ALL $2" >> '${log}'\n${script}\n`); await chmod(join(bin, 'git'), 0o755); },
    asked: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').sort() : [],
    spawn: async (name: string, cwd = tree) => text(await s.run(s.root, 'spawn_agent', { topic: 'work', name, task: `task of ${name}`, cwd })),
    trusted: (name: string) => s.agent(name).host.trusted,
    async noGit() { const only = join(s.dir, 'only-ko'); await mkdir(only); await symlink(ko, join(only, 'ko')); use({ PATH: only }); },
    async reopen() { await s.reopen('reload', env); listen(); },
    clear: () => rm(log, { force: true }),
  };
}

test('a slow git still gives a worktree the trust of its parent', async t => {
  const f = await trustFixture(t);
  await f.git(`sleep 1.5\n${f.exec}`);
  assert.match(await f.spawn('kid'), /^spawned kid/);
  assert.deepEqual([f.trusted('kid'), f.asked()], [true, [`C ${f.s.dir}`, `C ${f.tree}`]]);
});

for (const [how, script, reason] of [
  ['ends by a signal', 'kill -TERM $$', 'git exited with code null'],
  ['gives no answer', 'exec sleep 5', 'git timed out after 300ms'],
] as const) test(`a git that ${how} fails a spawn, and a subagent that opens again waits for "Start again"`, async t => {
  const f = await trustFixture(t), { s } = f;
  const broken = async () => { if (how === 'gives no answer') f.use({ KO_GIT_TIMEOUT_MS: '300' }); await f.git(script); }, works = async () => { f.use({ KO_GIT_TIMEOUT_MS: '10000' }); await f.git(f.exec); };
  await broken();
  const refused = await f.spawn('kid');
  assert.ok(refused.startsWith('could not spawn agent: git cannot tell the repository of ') && refused.endsWith(reason), refused);
  assert.deepEqual(s.root.children, []);
  await works();
  assert.match(await f.spawn('kid'), /^spawned kid/);
  await s.idle(s.agent('kid'));
  await broken();
  await f.reopen();
  const { life } = s.agent('kid').view;
  assert.ok(life.type === 'failed' && JSON.stringify(life).includes(reason), JSON.stringify(life));
  await works();
  await s.tree.retry(s.agent('kid'));
  assert.deepEqual([s.agent('kid').view.life.type, f.trusted('kid')], ['ready', true]);
});

test('a directory in no repository gets no trust, with no warning', async t => {
  const f = await trustFixture(t);
  await f.git(`[ "$2" = '${f.tree}' ] || ${f.exec}\necho 'fatal: not a git repository (or any of the parent directories): .git' >&2; exit 128`);
  assert.match(await f.spawn('kid'), /^spawned kid/);
  assert.deepEqual([f.trusted('kid'), f.notes], [false, []]);
});

test('a git that answers with another error gives no trust, and one warning with its reason, also when the subagent opens again', async t => {
  const f = await trustFixture(t), warning = noTrust(f.tree, 'fatal: detected dubious ownership in repository');
  await f.git("echo 'fatal: detected dubious ownership in repository' >&2; exit 128");
  assert.match(await f.spawn('kid'), /^spawned kid/);
  assert.deepEqual([f.trusted('kid'), f.notes], [false, [warning]]);
  await f.s.idle(f.s.agent('kid'));
  await f.reopen();
  assert.deepEqual([f.trusted('kid'), f.s.notices.filter(note => note.startsWith('subagent @'))], [false, [warning]]);
});

test('a directory that the user trusts gives no warning, also when git answers with an error', async t => {
  const f = await trustFixture(t);
  f.trusts.push(f.tree);
  await f.git("echo 'fatal: detected dubious ownership in repository' >&2; exit 128");
  assert.match(await f.spawn('kid'), /^spawned kid/);
  assert.deepEqual([f.trusted('kid'), f.notes], [true, []]);
});

test('without git a subagent gets no trust, and a warning names it, also when it opens again', async t => {
  const f = await trustFixture(t), warning = noTrust(f.tree, 'git is not on PATH');
  await f.noGit();
  assert.match(await f.spawn('kid'), /^spawned kid/);
  assert.deepEqual([f.trusted('kid'), f.notes], [false, [warning]]);
  await f.s.idle(f.s.agent('kid'));
  await f.reopen();
  assert.deepEqual([f.trusted('kid'), f.s.notices.filter(note => note.startsWith('subagent @'))], [false, [warning]]);
});

test('a subagent in the directory of its parent needs no git', async t => {
  const f = await trustFixture(t);
  await f.noGit();
  assert.match(await f.spawn('kid', f.s.dir), /^spawned kid/);
  assert.deepEqual([f.trusted('kid'), f.notes], [true, []]);
});

test('subagents that open together start one git for each directory, and a later open asks again', async t => {
  const f = await trustFixture(t), { s } = f, names = ['a', 'b', 'c', 'd', 'e', 'f'].map(name => `kid-${name}`);
  await f.git(f.exec);
  for (const name of names) { assert.match(await f.spawn(name), /^spawned/); await s.idle(s.agent(name)); }
  await f.git(`sleep 0.5\n${f.exec}`);
  for (let round = 0; round < 2; round++) {
    await f.clear();
    await f.reopen();
    assert.deepEqual([names.map(f.trusted), f.asked()], [names.map(() => true), [`C ${s.dir}`, `C ${f.tree}`]]);
  }
});
