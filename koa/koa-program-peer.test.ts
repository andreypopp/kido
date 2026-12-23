import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { pollUntil } from './koa-agent-fixture.ts';
import { postTool, realFixture } from './koa-program-fixture.ts';
import { sessionWithTopic } from './testdata/row-assertions.ts';
import { koApi, options, startKo, startPane, userEnv } from './testdata/private-ko.ts';
import { finished, A } from './testdata/topic-program.ts';

test('a top-level agent opens in a pane, answers a message, and answers again after it ended', options, async t => {
  const cleanup: (() => unknown)[] = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  const dir = await realpath(await mkdtemp('/tmp/koa-peer-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const env = userEnv(dir), call = (name: string, args: object) => ({ name, args });
  const turn = (when: string, name: string, args: object) => [{ when, tools: [call(name, args), postTool(A, 'Done')] }, { when, text: '' }];
  const app = await realFixture({ after: step => { cleanup.push(step); } }, { env, async setup(paths) {
    const { dir: root, sessions } = paths;
    // The login files of the user of the private server: the peer finds koa, the fake `open` and the test's agent directory.
    await writeFile(join(dir, '.profile'), Object.entries({
      PATH: `${root}:${env.PATH?.split(':')[1]}:${dirname(process.execPath)}:/usr/bin:/bin`, OPEN_LOG: join(root, 'peer-urls'),
      PI_CODING_AGENT_DIR: join(root, 'agent'), PI_CODING_AGENT_SESSION_DIR: sessions, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
    }).map(([name, value]) => `export ${name}='${value}'\n`).join(''));
    const stop = await startKo(dir);
    // Before the cleanup of koa, so it runs after it.
    cleanup.splice(1, 0, stop);
    Object.assign(env, await startPane(dir));
    return sessionWithTopic(paths);
  }, replies: [
    ...turn('make peer', 'spawn_agent', { topic: A, name: 'peer', task: 'first work', toplevel: true }), { when: 'first work', text: 'one' },
    ...turn('write to it', 'message_agent', { to: 'peer', message: 'second work' }), { when: 'second work', text: 'two' },
    ...turn('end it', 'stop_agent', { agent: 'peer' }),
    ...turn('wake it', 'message_agent', { to: 'peer', message: 'third work' }), { when: 'third work', text: 'three' },
  ] });
  const answered = (work: string) => pollUntil(() => app.provider.requests.some(({ body }) => JSON.stringify(body.messages.at(-1)).includes(work)), 20000, `${work} in the peer`);
  const panes = () => koApi(dir, 'GET', '/layout').match(/"koa\.session"/g)?.length ?? 0;
  await finished(app, 'make peer');
  await answered('first work');
  await finished(app, 'write to it');
  await answered('second work');
  await finished(app, 'end it');
  assert.equal(panes(), 1);
  await finished(app, 'wake it');
  await answered('third work');
  assert.equal(panes(), 2);
  const seen = JSON.stringify(app.provider.requests.at(-1)?.body.messages);
  assert.match(seen, /first work.*second work.*third work/);
  assert.deepEqual(app.provider.violations, []);
});
