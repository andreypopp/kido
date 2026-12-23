import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Agent, TreeOptions } from './koa-agents.ts';
import { Agents } from './koa-agent.ts';
import { conversationOf } from './koa-store.ts';
import { loadPlugins } from './koa-extensions.ts';
import { PlaceDoc } from './koa-place.ts';
import { call, children, entriesOf, eventually, open, prompt, settled, treeFixture, type Answer } from './koa-tree-fixture.ts';

const cuts = async (agent: Agent): Promise<boolean> => (await open(agent).harness.inspect(BACKGROUND_CONTEXT)).tasks.some(({ record }) => record.kind === 'pi.tool' && JSON.stringify(record.state).includes('"execute"'));
const results = async (agent: Agent): Promise<number> => (await entriesOf(agent)).filter(entry => entry.type === 'message' && entry.message.role === 'toolResult' && !entry.message.isError).length;

// The ko of the runtime 'box' takes a command and never ends it.
async function box(dir: string): Promise<{ PATH: string }> {
  const bin = join(dir, 'bin'), ko = join(bin, 'ko');
  await mkdir(bin);
  await writeFile(ko, `#!/bin/sh\ncase "$*" in *--stream*exec*) exec cat > /dev/null;; *runtimes/box*) echo '${JSON.stringify({ name: 'box', koa: 'host', paths: [], cwd: dir, source: { type: 'config', id: 'x' }, state: {} })}';; *) exit 1;; esac\n`);
  await chmod(ko, 0o755);
  return { PATH: `${bin}:${process.env.PATH ?? ''}` };
}

const cases: { from: 'host' | 'box'; to: 'host' | 'box'; by: 'continue' | 'switch' }[] = [
  { from: 'box', to: 'host', by: 'continue' }, { from: 'box', to: 'host', by: 'switch' }, { from: 'host', to: 'box', by: 'continue' },
  { from: 'box', to: 'box', by: 'continue' }, { from: 'host', to: 'host', by: 'continue' },
];
for (const { from, to, by } of cases) test(`a turn that was cut ${from === to ? `goes on in the same place, ${from}` : `on ${from} does not go on on ${to}, by ${by}`}`, async t => {
  const options: Partial<TreeOptions> = from === 'box' ? { runtime: 'box' } : {};
  const asked: string[] = [];
  let command = '';
  const { dir, said, start } = await treeFixture(t, { options, answer: ({ text, role }) => { asked.push(`${role}:${text}`); return text === 'go' && role === 'user' ? call('bash', { command }) : 'done'; } });
  const runs = join(dir, 'runs'), gate = join(dir, 'gate'), env = await box(dir);
  command = `echo run >> '${runs}'; cat '${gate}'`;
  execFileSync('mkfifo', [gate]);
  const { tree: first } = await start(undefined, env);
  const file = first.root.file;
  assert.ok(file);
  await open(first.root).submit(prompt('go'));
  await eventually(async () => await cuts(first.root) && (from === 'box' || existsSync(runs)), 'the command');
  await open(first.root).submit({ type: 'user', id: 'later', sendId: 'later', mode: 'followUp', text: 'later', images: [] });
  if (from !== to) await first.root.extension?.receive({ kind: 'user', text: 'from the shell' }, 'shell');
  await first.close('lost');
  asked.length = 0;
  delete options.runtime;
  if (to === 'box') options.runtime = 'box';
  const { tree } = await start(by === 'switch' ? { type: 'new' } : { type: 'continue' }, env);
  if (by === 'switch') await tree.switchSession(file);
  const queued = (): string[] => open(tree.root).queued.map(({ id }) => id);
  if (from === to) {
    if (from === 'host') { const done = settled(open(tree.root)); await writeFile(gate, 'go'); await done; assert.equal(await readFile(runs, 'utf8'), 'run\n'); assert.deepEqual(queued(), []); }
    else assert.equal(open(tree.root).working, true);
    return;
  }
  const [notice] = said.filter(line => line.startsWith('This session was in '));
  assert.ok(notice?.includes(from === 'box' ? 'with runtime box and is now in' : 'on the host and is now in'), notice);
  assert.ok(notice.includes('Press Option-Up') && notice.includes('from the shell'), notice);
  await eventually(() => queued().length === 1, 'the end of the prompt without a row');
  assert.deepEqual([open(tree.root).working, await cuts(tree.root), queued(), asked], [false, false, ['later'], []]);
  await open(tree.root).submit(prompt('next'));
  await eventually(() => asked.some(line => line === 'user:next') && !open(tree.root).working, 'the answer of the next prompt');
  assert.equal(await results(tree.root), 0);
  assert.equal(existsSync(runs), from === 'host');
  assert.deepEqual([queued(), asked.some(line => line.includes('later'))], [['later'], false]);
  assert.equal(said.filter(line => line.startsWith('This session was in ')).length, 1);
  await tree.close('lost');
  const { tree: again } = await start({ type: 'session', file }, env);
  assert.deepEqual([open(again.root).working, open(again.root).queued.map(({ id }) => id)], [false, ['later']]);
});

for (const turn of ['idle', 'cut']) test(`a session that opens in another directory ${turn === 'idle' ? 'takes it without a notice' : 'does not go on with its turn'}`, async t => {
  let command = '', turns = 0;
  const { dir, said, start } = await treeFixture(t, { answer: ({ text, role }) => { turns++; return text === 'go' && role === 'user' && turn === 'cut' ? call('bash', { command }) : 'done'; } });
  const runs = join(dir, 'runs'), gate = join(dir, 'gate'), other = join(dir, 'other');
  command = `echo run >> '${runs}'; cat '${gate}'`;
  execFileSync('mkfifo', [gate]);
  await mkdir(other);
  const { tree: first } = await start();
  const file = first.root.file, done = turn === 'idle' ? settled(open(first.root)) : eventually(() => existsSync(runs), 'the command');
  assert.ok(file);
  await open(first.root).submit(prompt('go'));
  await done;
  await first.close('lost');
  turns = 0;
  const { tree } = await start({ type: 'session', file }, {}, other);
  assert.equal(tree.root.cwd, other);
  assert.deepEqual([open(tree.root).working, turns, said.filter(line => line.startsWith('This session was in ')).length], [false, 0, turn === 'idle' ? 0 : 1]);
});

test('the task of a subagent that opens in another place goes back to its parent, and a message starts it', async t => {
  let asked: string[] = [], runs = '';
  const { dir, start } = await treeFixture(t, { answer: ({ text, role }) => {
    asked.push(`${role}:${text}`);
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
    if (text.includes('do the work') && role === 'user' && !text.includes('subagent @kid')) return call('bash', { command: `echo run >> '${runs}'; cat '${runs}.gate'` });
    return 'done';
  } });
  runs = join(dir, 'runs');
  execFileSync('mkfifo', [`${runs}.gate`]);
  const { tree: first } = await start(), file = first.root.file;
  assert.ok(file);
  await open(first.root).submit(prompt('go'));
  await eventually(() => existsSync(runs), 'the command');
  const [kid] = children(first);
  assert.ok(kid);
  await kid.extension?.receive({ kind: 'user', text: 'the second task' }, 'second-task');
  await first.close('lost');
  asked = [];
  const { tree } = await start({ type: 'session', file }, { KO_RUNTIME: 'box' });
  const [moved] = children(tree);
  assert.ok(moved);
  assert.equal(open(moved).working, false);
  await eventually(() => open(moved).queued.length === 0, 'the end of the old task');
  // The root was idle, so the notice starts a turn of it. Nothing of the subagent starts.
  await eventually(() => asked.length && !open(tree.root).working, 'the answer of the parent');
  assert.equal(asked.length, 1);
  assert.match(asked[0] ?? '', /^user:subagent @kid: This session was in .*did not start.*the second task$/s);
  await moved.extension?.receive({ kind: 'message', text: 'go on', agent: { name: tree.root.name, session: tree.root.id }, relation: 'parent' }, 'message-1');
  await eventually(() => asked.some(line => line.includes('go on')), 'the message');
});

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
  const { dir, dirs, start } = await treeFixture(t, {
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
  await writeFile(join(dirs.config, 'settings.json'), JSON.stringify({ koa: { memory: false, topics: { model: 'off' } }, defaultProjectTrust: 'never' }));
  const { tree } = await start(undefined, how === 'open' ? { KOA_RELOAD: '1' } : {});
  if (how === 'resumed') await open(tree.root).submit(prompt('again'));
  await eventually(() => children(tree).length === 1, 'the subagent again');
  assert.deepEqual([tree.root.host.trusted, children(tree)[0]?.host.trusted], [false, false]);
});

test('a turn goes on when its directory has another name after a restart', async t => {
  let command = '';
  const { dir, said, start } = await treeFixture(t, { answer: ({ text, role }) => text === 'go' && role === 'user' ? call('bash', { command }) : 'done' });
  const runs = join(dir, 'runs'), gate = join(dir, 'gate'), real = join(dir, 'real'), link = join(dir, 'link');
  command = `echo run >> '${runs}'; cat '${gate}'`;
  execFileSync('mkfifo', [gate]);
  await mkdir(real);
  await symlink(real, link);
  const { tree: first } = await start({ type: 'new' }, {}, link), file = first.root.file;
  assert.ok(file);
  await open(first.root).submit(prompt('go'));
  await eventually(() => existsSync(runs), 'the command');
  await first.close('lost');
  const { tree } = await start({ type: 'session', file }, {}, real);
  assert.deepEqual([open(tree.root).working, said.filter(line => line.startsWith('This session was in '))], [true, []]);
  const done = settled(open(tree.root));
  await writeFile(gate, 'go');
  await done;
  assert.equal(await readFile(runs, 'utf8'), 'run\n');
});

for (const reloads of [true, false]) test(`the turn of a session that has no stored place ${reloads ? 'goes on over a reload' : 'does not go on at another start'}`, async t => {
  let command = '';
  const { dir, said, start } = await treeFixture(t, { answer: ({ text, role }) => text === 'go' && role === 'user' ? call('bash', { command }) : 'done' });
  const runs = join(dir, 'runs'), gate = join(dir, 'gate');
  command = `echo run >> '${runs}'; cat '${gate}'`;
  execFileSync('mkfifo', [gate]);
  const { tree: first } = await start(), session = open(first.root), { id } = await conversationOf(session);
  await session.harness.commit(async tx => { delete (await tx.doc(PlaceDoc, id)).place; }, BACKGROUND_CONTEXT);
  await session.submit(prompt('go'));
  await eventually(() => existsSync(runs), 'the command');
  await first.close(reloads ? 'reload' : 'lost');
  const { tree } = await start(undefined, reloads ? { KOA_RELOAD: '1' } : {});
  assert.deepEqual([open(tree.root).working, said.filter(line => line.startsWith('This session was in an unknown place')).length], [reloads, reloads ? 0 : 1]);
  if (!reloads) return;
  const done = settled(open(tree.root));
  await writeFile(gate, 'go');
  await done;
  assert.equal(await readFile(runs, 'utf8'), 'run\n');
});

test('resume_from into a runtime runs only its own task, and an old one goes back to the parent', async t => {
  const asked: string[] = [];
  let kid = '', runs = '';
  const { dir, start } = await treeFixture(t, { answer: ({ text, role }) => {
    asked.push(`${role}:${text}`);
    if (role !== 'user') return 'done';
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
    if (text === 'again') return call('spawn_agent', { name: 'kid', task: 'the new task', resume_from: kid, runtime: 'box' });
    return text.includes('do the work') && !text.includes('@kid') ? call('bash', { command: `echo run >> '${runs}'; cat '${runs}.gate'` }) : 'done';
  } });
  runs = join(dir, 'runs');
  execFileSync('mkfifo', [`${runs}.gate`]);
  const env = { ...await box(dir), KO_SOCKET: join(dir, 'socket') }, { tree: first } = await start(undefined, env);
  await open(first.root).submit(prompt('go'));
  await eventually(() => existsSync(runs), 'the command');
  const [made] = children(first);
  assert.ok(made);
  kid = made.id;
  await made.extension?.receive({ kind: 'user', text: 'the old task' }, 'old-task');
  await first.close('quit');
  const { tree } = await start(undefined, env);
  asked.splice(0);
  await open(tree.root).submit(prompt('again'));
  await eventually(() => asked.some(line => line.includes('subagent @kid: This session was in ') && line.includes('the old task')), 'the notice to the parent');
  await eventually(() => asked.some(line => line.startsWith('user:the new task')), 'the new task');
  assert.ok(!asked.some(line => line.startsWith('user:the old task') || line.includes('did not start') && line.includes('the new task')), asked.join('\n'));
});

test('a start that ends directly after it stopped the turn of another place leaves nothing to go on', async t => {
  const options: Partial<TreeOptions> = { runtime: 'box' }, asked: string[] = [];
  const { dir, said, kit, start } = await treeFixture(t, { options, answer: ({ text, role }) => { asked.push(`${role}:${text}`); return text === 'go' && role === 'user' ? call('bash', { command: `echo run >> '${join(dir, 'runs')}'` }) : 'done'; } });
  const env = await box(dir), { tree: first } = await start(undefined, env);
  await open(first.root).submit(prompt('go'));
  await eventually(() => cuts(first.root), 'the command');
  await open(first.root).submit({ type: 'user', id: 'later', sendId: 'later', mode: 'followUp', text: 'later', images: [] });
  await first.close('lost');
  asked.length = 0;
  delete options.runtime;
  const { openSession } = kit;
  kit.openSession = plan => openSession({ ...plan, opened: async session => { await plan.opened?.(session); throw Error('koa ends here'); } });
  await assert.rejects(start(undefined, env), /koa ends here/);
  kit.openSession = openSession;
  const { tree } = await start(undefined, env);
  assert.deepEqual([open(tree.root).working, open(tree.root).queued.map(({ id }) => id), asked, existsSync(join(dir, 'runs'))], [false, ['later'], [], false]);
  assert.equal(said.filter(line => line.startsWith('This session was in ') && line.includes('with runtime box and is now in')).length, 1);
});

test('a fork into another place starts with no notice, and its turn goes on there', async t => {
  const options: Partial<TreeOptions> = {};
  const { dir, said, start } = await treeFixture(t, { options, answer: ({ text, role }) => text === 'go' && role === 'user' ? call('bash', { command: 'true' }) : 'done' });
  const env = await box(dir), { tree: first } = await start(undefined, env), { file } = first.root;
  assert.ok(file);
  const done = settled(open(first.root));
  await open(first.root).submit(prompt('hello'));
  await done;
  await first.close('lost');
  options.runtime = 'box';
  const { tree: forked } = await start({ type: 'fork', file }, env), copy = forked.root.file;
  assert.ok(copy && copy !== file);
  await open(forked.root).submit(prompt('go'));
  await eventually(() => cuts(forked.root), 'the command in the runtime');
  await forked.close('lost');
  const { tree } = await start({ type: 'session', file: copy }, env);
  assert.deepEqual([open(tree.root).working, said.filter(line => line.startsWith('This session was in '))], [true, []]);
});

test('a command that runs over a reload gives its result when its runtime is gone, and a new command is refused', async t => {
  let command = '';
  const answer: Answer = ({ text }) => text === 'go' || text === 'more' ? call('bash', { command }) : 'done';
  const { dir, kit, start } = await treeFixture(t, { answer, options: { runtime: 'box' } });
  const gate = join(dir, 'gate'), runs = join(dir, 'runs');
  command = `echo run >> '${runs}'; cat '${gate}'; echo over`;
  execFileSync('mkfifo', [gate]);
  const env = await box(dir);
  kit.shellRun = async (_env, command) => ({ argv: ['/bin/sh', '-c', command], cwd: dir, env });
  const { tree: first } = await start(undefined, env);
  await open(first.root).submit(prompt('go'));
  await eventually(() => readFile(runs, 'utf8').then(text => text !== '', () => false), 'the command');
  await first.close('reload');
  kit.openEnv = async () => { throw Error('runtime box is gone'); };
  const { tree } = await start(undefined, { ...env, KOA_RELOAD: '1' }), { root } = tree;
  const results = async () => (await entriesOf(root)).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' ? [JSON.stringify(entry.message.content)] : []);
  await writeFile(gate, 'go\n');
  await eventually(async () => (await results()).length === 1, 'the result');
  assert.match((await results())[0] ?? '', /over/);
  await open(root).submit(prompt('more'));
  await eventually(async () => (await results()).length === 2, 'the refusal');
  assert.match((await results())[1] ?? '', /runtime box/);
  assert.equal(await readFile(runs, 'utf8'), 'run\n');
});

for (const kind of ['a new session', 'a fork into another place', 'an idle session in another place', 'a cut session in another place', 'a reload'] as const) test(`a turn that a plugin starts at session_start goes on in ${kind}`, async t => {
  const options: Partial<TreeOptions> = {}, asked: string[] = [], cut = kind === 'a cut session in another place';
  let command = '';
  const { dir, said, kit, start } = await treeFixture(t, { options, answer: ({ text, role }) => { asked.push(text); return cut && text === 'hello' && role === 'user' ? call('bash', { command }) : 'done'; } });
  const gate = join(dir, 'gate'), runs = join(dir, 'runs');
  command = `echo run >> '${runs}'; cat '${gate}'`;
  execFileSync('mkfifo', [gate]);
  const env = await box(dir), { tree: first } = await start(undefined, env), { file } = first.root;
  assert.ok(file);
  const ready = cut ? eventually(() => existsSync(runs), 'the command') : settled(open(first.root));
  await open(first.root).submit(prompt('hello'));
  await ready;
  if (cut) await open(first.root).submit({ type: 'user', id: 'old', sendId: 'old', mode: 'followUp', text: 'old', images: [] });
  await first.close('lost');
  asked.length = 0;
  await mkdir(join(dir, '.pi/extensions'), { recursive: true });
  await writeFile(join(dir, '.pi/extensions/start.ts'), "export default pi => { pi.on('session_start', () => { pi.sendUserMessage('from the plugin'); }); };\n");
  const faux = kit.loadPlugins;
  kit.loadPlugins = async plan => {
    const { models } = await faux(plan), loaded = await loadPlugins({ ...plan, cwd: dir, trusted: true });
    return { ...loaded, models, bind: own => Object.assign(loaded.bind(own), { models }) };
  };
  if (kind.endsWith('another place')) options.runtime = 'box';
  const { tree } = await start(kind === 'a new session' ? { type: 'new' } : kind === 'a fork into another place' ? { type: 'fork', file } : { type: 'session', file }, { ...env, ...(kind === 'a reload' ? { KOA_RELOAD: '1' } : {}) });
  await eventually(() => asked.length > 0 && !open(tree.root).working, 'the turn of the plugin');
  assert.deepEqual([asked, said.filter(line => line.startsWith('This session was in ')).length, open(tree.root).queued.map(({ id }) => id)], [['from the plugin'], cut ? 1 : 0, cut ? ['old'] : []]);
});

// A subagent whose turn in the host was cut, with an old prompt that has a row, then opened inside a runtime. Its new prompts are commands that wait at a gate.
async function movedKid(t: TestContext) {
  let command = '';
  const asked: string[] = [], fixture = await treeFixture(t, { answer: ({ text, role }) => {
    asked.push(`${role}:${text}`);
    if (role !== 'user') return 'done';
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'the first task' });
    return text === 'the first task' || text.endsWith('wake up') ? call('bash', { command }) : text === 'the new task' ? 'the new answer' : 'done';
  } }), { dir, start } = fixture, gate = join(dir, 'gate'), runs = join(dir, 'runs');
  command = `echo run >> '${runs}'; cat '${gate}'`;
  execFileSync('mkfifo', [gate]);
  const { tree: first } = await start(), { file = '' } = first.root, again = () => start({ type: 'session', file }, { KO_RUNTIME: 'box' });
  await open(first.root).submit(prompt('go'));
  await eventually(() => existsSync(runs), 'the command');
  const kid = children(first)[0];
  assert.ok(kid);
  await open(kid).submit({ type: 'user', id: 'old', sendId: 'old', mode: 'followUp', text: 'old', images: [] });
  return { ...fixture, asked, gate, runs, first, kid, again };
}
const kidOf = ({ root: { children: [kid] } }: { root: Agent }): Agent => { assert.ok(kid); return kid; };
const queuedIds = (agent: Agent): string[] => open(agent).queued.map(({ id }) => id);
const wake = (kid: Agent, parent: Agent) => kid.extension?.receive({ kind: 'message', text: 'wake up', agent: { name: parent.name, session: parent.id }, relation: 'parent' }, 'wake');

test('a subagent that woke in the new place runs a new task once over a crash, with one report', async t => {
  const { first, asked, gate, runs, again } = await movedKid(t), lines = async () => (await readFile(runs, 'utf8')).split('\n').length - 1;
  await first.close('lost');
  const { tree: second } = await again(), kid = kidOf(second);
  await wake(kid, second.root);
  await eventually(async () => await lines() === 2, 'the command after the wake');
  await open(kid).submit({ type: 'user', id: 'new', mode: 'followUp', text: 'the new task', images: [] });
  await second.close('lost');
  const { tree } = await again();
  await writeFile(gate, 'go');
  const got = async () => (await entriesOf(tree.root)).filter(entry => entry.type === 'custom_message').map(entry => JSON.stringify(entry.content));
  await eventually(async () => (await got()).some(text => text.includes('the new answer')), 'the report');
  await eventually(() => !open(tree.root).working && !open(tree.root).queued.length, 'the answer of the parent');
  assert.deepEqual([asked.filter(line => line.includes('the new task') && line.startsWith('user:')), queuedIds(kidOf(tree)), await lines()], [['user:the new task'], ['old'], 2]);
  const notices = await got();
  assert.deepEqual([notices.filter(text => text.includes('This session was in')).length, notices.filter(text => text.includes('the new answer')).length], [1, 1], notices.join('\n'));
  const row = (await open(tree.root).harness.snapshot(Agents, (await conversationOf(open(tree.root))).id, BACKGROUND_CONTEXT))?.children[kidOf(tree).id];
  assert.equal(row?.owes, false);
});

test('a prompt without a row goes back to its sender once, also when koa ends after a wake and before the withdrawal', async t => {
  const { first, kid, kit, said, again } = await movedKid(t);
  await kid.extension?.receive({ kind: 'user', text: 'for the kid' }, 'kid-1');
  await open(first.root).submit(prompt('more'));
  await eventually(() => !open(first.root).working, 'the end of the turn');
  await first.close('lost');
  const { openSession } = kit;
  kit.openSession = async plan => Object.assign(await openSession(plan), { withdraw: () => new Promise<never>(() => {}) });
  const { tree: second } = await again();
  await wake(kidOf(second), second.root);
  await eventually(() => open(kidOf(second)).running, 'the wake');
  await second.close('lost');
  kit.openSession = openSession;
  const { tree } = await again();
  await eventually(() => queuedIds(kidOf(tree)).join() === 'old', 'the withdrawal');
  assert.equal((await entriesOf(tree.root)).filter(entry => JSON.stringify(entry).includes('need it:\\nfor the kid')).length, 1);
  await tree.close('lost');
  said.length = 0;
  await again();
  assert.deepEqual(said.filter(line => line.startsWith('This session was in ')), []);
});

test('a ko prompt of a root without a topic is told again when koa ends after a wake and before the withdrawal', async t => {
  const options: Partial<TreeOptions> = { runtime: 'box' }, { dir, kit, said, start } = await treeFixture(t, { options, answer: ({ text, role }) => text === 'go' && role === 'user' ? call('bash', { command: 'true' }) : 'done' });
  const env = await box(dir), { tree: first } = await start(undefined, env), { file = '' } = first.root;
  await open(first.root).submit(prompt('go'));
  await eventually(() => cuts(first.root), 'the command');
  await first.root.extension?.receive({ kind: 'user', text: 'from the shell' }, 'shell');
  await first.close('lost');
  delete options.runtime;
  const { openSession } = kit, told = () => said.splice(0).filter(line => line.includes('need it:\nfrom the shell')).length;
  kit.openSession = async plan => Object.assign(await openSession(plan), { withdraw: () => new Promise<never>(() => {}) });
  const { tree: second } = await start({ type: 'session', file }, env), done = settled(open(second.root));
  await open(second.root).submit(prompt('next'));
  await done;
  assert.deepEqual([told(), queuedIds(second.root).length], [1, 1]);
  await second.close('lost');
  kit.openSession = openSession;
  const { tree: third } = await start({ type: 'session', file }, env);
  assert.equal(told(), 1);
  await eventually(() => !queuedIds(third.root).length, 'the withdrawal');
  await third.close('lost');
  await start({ type: 'session', file }, env);
  assert.equal(told(), 0);
});

test('after a new prompt in the new place, only the old prompts wait: a crash there loses no new one', async t => {
  const options: Partial<TreeOptions> = { runtime: 'box' };
  let gate = '';
  const { dir, said, start } = await treeFixture(t, { options, answer: ({ text, role }) => role === 'user' && (text === 'go' || text === 'next') ? call('bash', { command: `cat '${gate}'` }) : 'done' });
  gate = join(dir, 'gate');
  execFileSync('mkfifo', [gate]);
  const env = await box(dir), { tree: first } = await start(undefined, env), { file } = first.root;
  assert.ok(file);
  await open(first.root).submit(prompt('go'));
  await eventually(() => cuts(first.root), 'the command');
  await open(first.root).submit({ type: 'user', id: 'old', sendId: 'old', mode: 'followUp', text: 'old', images: [] });
  await first.close('lost');
  delete options.runtime;
  const { tree: moved } = await start({ type: 'session', file }, env);
  await open(moved.root).submit(prompt('next'));
  await eventually(() => cuts(moved.root), 'the command of the new prompt');
  await moved.root.extension?.receive({ kind: 'user', text: 'new from the shell' }, 'shell');
  const queued = (agent: Agent) => open(agent).queued.map(({ id }) => id);
  assert.equal(queued(moved.root).length, 2);
  await moved.close('lost');
  said.length = 0;
  const { tree } = await start({ type: 'session', file }, env), left = queued(tree.root);
  assert.deepEqual([open(tree.root).running, left.length], [true, 2]);
  const done = settled(open(tree.root));
  await writeFile(gate, 'go');
  await done;
  assert.deepEqual([queued(tree.root), said.filter(line => line.includes('does not go on') || line.includes('did not start'))], [['old'], []]);
  assert.ok((await entriesOf(tree.root)).some(entry => entry.type === 'message' && entry.message.role === 'user' && JSON.stringify(entry.message.content).includes('new from the shell')));
});

for (const where of ['host', 'box'] as const) test(`Start again after a failed switch opens the session in its own directory, and its turn goes on, ${where}`, async t => {
  const options: Partial<TreeOptions> = where === 'box' ? { runtime: 'box' } : {}, outputs: string[] = [];
  let command = '';
  const { dir, said, start, kit } = await treeFixture(t, { options, answer: ({ text, role }) => { if (role === 'toolResult') outputs.push(text); return text === 'go' && role === 'user' ? call('bash', { command }) : 'done'; } });
  const gate = join(dir, 'gate'), runs = join(dir, 'runs'), other = join(dir, 'other'), env = await box(dir), { openSession } = kit;
  command = `echo run >> '${runs}'; cat '${gate}'; pwd -P`;
  execFileSync('mkfifo', [gate]);
  await mkdir(other);
  const { tree: first } = await start({ type: 'new' }, env, other), { file } = first.root;
  assert.ok(file);
  await open(first.root).submit(prompt('go'));
  await eventually(async () => await cuts(first.root) && (where === 'box' || existsSync(runs)), 'the command');
  await first.close('lost');
  const { tree } = await start({ type: 'new' }, env);
  kit.openSession = () => Promise.reject(Error('the disk is away'));
  await assert.rejects(tree.switchSession(file), /the disk is away/);
  kit.openSession = openSession;
  const { sessionFile, cwd } = tree.root.view.state;
  assert.deepEqual([sessionFile, cwd], [file, other]);
  await tree.start({ type: 'session', file }, cwd);
  assert.deepEqual([tree.root.cwd, open(tree.root).working, said.filter(line => line.startsWith('This session was in '))], [other, true, []]);
  if (where === 'box') return;
  const done = settled(open(tree.root));
  await writeFile(gate, '');
  await done;
  assert.deepEqual([await readFile(runs, 'utf8'), outputs.map(text => text.trim())], ['run\n', [other]]);
});
