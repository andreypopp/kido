import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ofType, pollUntil } from './koa-agent-fixture.ts';
import { manifest } from './koa-build-fixture.ts';
import { copiedBuild, postTool, realFixture, nativeSource } from './koa-program-fixture.ts';
import { sessionWithTopic } from './testdata/row-assertions.ts';
import type { App } from './testdata/topic-program.ts';

const plugin = (version: string) => nativeSource(`{ tools: [defineTool({ name: 'version', description: 'Gives the version.', parameters: obj({}), replay: 'safe', execute: async () => ({ output: [{ type: 'text', text: 'plugin ${version}' }] }) })] }`);
const versionTool = { name: 'version', args: {} };
const asks = (when: string) => [{ when, tools: [versionTool, postTool('Work', when)] }, { when, text: '' }];
const onPath = (dir: string) => ({ PATH: `${join(dir, '../../bin')}:${process.env.PATH}` });
const prompt = async (app: Pick<App, 'call'>, text: string) => { assert.equal((await app.call('prompt', { text, mode: 'prompt', attachments: [] })).status, 200); };

const lastUser = (request: App['provider']['requests'][number]) => JSON.stringify(request.body.messages.findLast(message => message.role === 'user')?.content);
const requestsOf = (app: App, text: string) => app.provider.requests.filter(request => lastUser(request).includes(text));
const toolResults = (app: App, text: string) => JSON.stringify(requestsOf(app, text).at(-1)?.body.messages.filter(message => message.role === 'tool').slice(-2));

async function version(app: App, reader: Pick<App, 'call'>, text: string): Promise<string | undefined> {
  await prompt(reader, text);
  await pollUntil(() => requestsOf(app, text).length === 2, 10000, `the answer to ${text}`);
  return /plugin \w+/.exec(toolResults(app, text))?.[0];
}

for (const changed of ['an extension', 'koa'] as const) test(`/reload runs the new code of ${changed} while a subagent's command and a job go on`, async t => {
  const dir = await copiedBuild(t), work = await mkdtemp('/tmp/koa-hot-');
  const file = (name: string) => join(work, name), lines = async (name: string) => (await readFile(file(name), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const held = (name: string) => {
    execFileSync('mkfifo', [file(`${name}.gate`)]);
    return `echo start >> '${file(name)}'; cat '${file(`${name}.gate`)}'; echo end >> '${file(name)}'; echo '${name} output'`;
  };
  const app = await realFixture(t, {
    replies: [
      { when: 'start both', tools: [{ name: 'spawn_agent', args: { topic: 'Work', name: 'kid', task: 'do the work' } }, { name: 'async_bash', args: { topic: 'Work', name: 'build', command: held('job') } }, postTool('Work', 'Started')] },
      { when: 'start both', text: '' },
      { when: 'do the work', tools: [{ name: 'bash', args: { command: held('command') } }] },
      { when: 'do the work', tools: [versionTool] },
      { when: 'do the work', text: 'the work is done' },
      ...asks('version before'), ...asks('version after'),
      { when: 'notice from build', text: '' }, { when: 'notice from kid', text: '' },
    ],
    program: join(dir, 'server.js'), setup: sessionWithTopic, env: onPath(dir), extensions: { 'version.ts': plugin('one') },
  });
  t.after(() => rm(work, { recursive: true, force: true }));
  assert.equal(await version(app, app, 'version before'), 'plugin one');
  await prompt(app, 'start both');
  await pollUntil(async () => (await lines('command')).length > 0 && (await lines('job')).length > 0 && requestsOf(app, 'start both').length === 2, 10000, 'the command and the job');
  const { sessionId } = await app.until(ofType('state', record => !record.turn && record.jobs.length === 1));

  const now = changed === 'koa' ? 'one' : 'two';
  if (changed === 'koa') {
    const server = join(dir, 'server.js'), page = join(dir, 'index.html'), prior = manifest(dir), build = randomUUID();
    await writeFile(server, `${await readFile(server, 'utf8')}\nprocess.stderr.write('new server code\\n');\n`);
    await writeFile(page, (await readFile(page, 'utf8')).replace(prior.build, build).replace('<title>koa</title>', '<title>NEW-PAGE</title>'));
    await writeFile(join(dir, 'build.json'), JSON.stringify({ ...prior, build }));
  } else await writeFile(join(app.cwd, '.koa/extensions', 'version.ts'), plugin('two'));

  await prompt(app, '/reload');
  const next = await app.next(manifest(dir).build), state = await next.until(ofType('state', record => record.life.type === 'ready'));
  assert.equal(state.sessionId, sessionId);
  if (changed === 'koa') {
    assert.match(app.stderr(), /new server code/);
    assert.match(await (await fetch(next.base)).text(), /NEW-PAGE/);
  }
  assert.equal(await version(app, next, 'version after'), `plugin ${now}`);
  assert.deepEqual([await lines('command'), await lines('job')], [['start'], ['start']]);
  assert.equal(JSON.stringify(requestsOf(app, 'version after')[0].body.messages).match(/koa reloaded\./g)?.length, 1);

  const cursor = next.records().length;
  await writeFile(file('job.gate'), 'go\n');
  await pollUntil(() => requestsOf(app, 'notice from build').length > 0, 10000, 'the notice of the job');
  await writeFile(file('command.gate'), 'go\n');
  await pollUntil(() => requestsOf(app, 'notice from kid').length > 0, 10000, 'the report of the subagent');
  assert.doesNotMatch(JSON.stringify(requestsOf(app, 'do the work').at(-1)?.body.messages), /koa reloaded\./);
  assert.match(toolResults(app, 'do the work'), new RegExp(`command output.*plugin ${now}`));
  await next.until(ofType('state', record => !record.turn && !record.jobs.length), cursor);
  assert.deepEqual([await lines('command'), await lines('job')], [['start', 'end'], ['start', 'end']]);
  assert.deepEqual([requestsOf(app, 'notice from build').length, requestsOf(app, 'notice from kid').length], [1, 1]);
  assert.deepEqual(app.provider.violations, []);
});

test('the new code of an extension waits for /reload, also at /new', async t => {
  const dir = await copiedBuild(t);
  const app = await realFixture(t, {
    replies: [...asks('version at new'), ...asks('version after')],
    program: join(dir, 'server.js'), setup: sessionWithTopic, env: onPath(dir), extensions: { 'version.ts': plugin('one') },
  });
  const { sessionId } = await app.until(ofType('state', record => record.life.type === 'ready'));
  await writeFile(join(app.cwd, '.koa/extensions', 'version.ts'), plugin('two'));
  assert.equal((await app.call('sessionsNew')).status, 200);
  await app.until(ofType('state', record => record.sessionId !== sessionId && record.life.type === 'ready'));
  assert.equal(await version(app, app, 'version at new'), 'plugin one');
  await prompt(app, '/reload');
  const next = await app.next();
  await next.until(ofType('state', record => record.life.type === 'ready'));
  assert.equal(await version(app, next, 'version after'), 'plugin two');
});
