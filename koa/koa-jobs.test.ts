import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, utimesSync } from 'node:fs';
import fsPromises, { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { defineDoc, ROOT_CONVERSATION_ID, type JsonObject } from '@earendil-works/pi-durable';
import { fileGate, pollUntil } from './koa-agent-fixture.ts';
import type { AttachRun, CloseReason, Input, Run, RunEnd, Session, StartRun, StoredEntry } from './koa-contract.ts';
import { endRuns } from './koa-run-fixture.ts';
import { createJobs, endSessionRuns, newSplit, removeOldRuns, splitLines, streamBatch, type JobSink, type Jobs } from './koa-jobs.ts';
import { loadSdk } from './koa-sdk.ts';
import { openSession } from './koa-session.ts';
import { sessionFixture, type FixtureReply } from './koa-session-fixture.ts';
import { parseTopicId } from './records.ts';
import { contentText, isRecord } from './text.ts';

const library = await loadSdk(), real = await import('./koa-job-run.ts');
const LOST = 'This command was interrupted and may still run. Check before you run it again.';
const topic = (id: string) => { const parsed = parseTopicId(id); assert.ok(parsed); return parsed; };
const TOPIC = topic('00000000');

// Counts the commands that start, and can report another end for every run.
function supervisor(onStart: () => void) {
  let deaf = 0, quiet = false, crash: PromiseWithResolvers<undefined> | undefined;
  const runs: Run[] = [], starts: string[] = [], other = Promise.withResolvers<RunEnd>();
  const known = (run: Run): Run => { runs.push(run); return { ...run, get end() { return run.end; }, ended: Promise.race([run.ended, other.promise]), onLog: listener => quiet ? () => {} : run.onLog(listener) }; };
  const attachRun: AttachRun = async dir => { if (deaf-- > 0) throw new Error('the supervisor does not answer'); const run = await real.attachRun(dir); return run && known(run); };
  const startRun: StartRun = async plan => {
    if (!existsSync(plan.dir)) starts.push(plan.argv.at(-1) ?? '');
    const run = known(await real.startRun(plan));
    onStart();
    await crash?.promise;
    return run;
  };
  return { startRun, attachRun, runs, starts, set deaf(next: number) { deaf = next; }, set quiet(next: boolean) { quiet = next; }, held: () => (crash ??= Promise.withResolvers()).promise, holdStart: () => { crash = Promise.withResolvers(); }, release: () => { crash?.resolve(undefined); crash = undefined; }, crash: () => { crash?.reject(new Error('the process ended')); crash = undefined; }, lose: () => other.resolve({ type: 'lost' }), fail: (message: string) => other.resolve({ type: 'failed', message }), end: () => { for (const run of runs) run.stop(0); } };
}

type Call = [name: string, params: Record<string, string | number | boolean>];
type Options = { env?: NodeJS.ProcessEnv; root?: boolean; prefix?: string; ko?: string; sink?: Partial<JobSink>; refuse?: string; held?: () => Promise<void>; id?: string };

async function fixture(t: TestContext, options: Options = {}) {
  const pulse = new Set<() => void>(), warnings: unknown[] = [], filed: string[] = [];
  const beat = () => { for (const check of [...pulse]) check(); };
  const runs = supervisor(beat);
  const alive = setInterval(() => {}, 1000);
  let jobs: Jobs, submit: (input: Input, next: JobSink['submit']) => ReturnType<JobSink['submit']> = (input, next) => next(input), ends = 0, moved = async (): Promise<undefined> => undefined;
  t.after(async () => { clearInterval(alive); await jobs.close('quit'); runs.end(); await endRuns(base); });
  let base = '';
  const env: NodeJS.ProcessEnv = { KO_STREAM_INTERVAL_MS: '1', KO_JOB_KILL_MS: '500', ...options.env };
  let session: Session;
  let now = await sessionFixture(t, {
    root: options.root ?? true,
    plan: { opened: async opened => { session = opened; await jobs.attach(session); } },
    openSession: async (plan, parts) => {
      const { cwd } = plan.store.facts();
      base = cwd;
      const sink: JobSink = {
        submit: input => submit(input, next => session.submit(next)), workTopic: async () => TOPIC, workStarted: async () => {}, movedTopic: () => moved(),
        fileJob: async (job, topic) => { filed.push(`${job} ${topic}`); }, nameTaken: name => name.toLowerCase() === 'kid', jobEnded: () => { ends++; }, ...options.sink,
      };
      jobs = createJobs({
        library, root: options.root ?? true, bash: true, env, place: { type: 'machine' }, runtime: options.ko ? 'box' : undefined,
        startRun: runs.startRun, attachRun: runs.attachRun, runDir: id => real.runDir(join(cwd, 'runs'), options.id ?? 'session-1', id),
        shellRun: async command => { await options.held?.(); if (options.refuse) throw new Error(options.refuse); return { argv: ['/bin/bash', '-c', command], cwd, env: { PATH: '/usr/bin:/bin' }, ...(options.ko ? { runtime: { ko: options.ko, name: 'box' } } : {}) }; },
        commandPrefix: () => options.prefix, sink: () => sink, path: job => `record/${job.id}`, view: { output: beat, changed: beat }, changed: beat, warning: error => { warnings.push(error); beat(); },
      });
      return openSession({ ...plan, extensions: [...plan.extensions, jobs.extension] }, parts);
    },
  });
  const follow = () => { now.store.follow(beat); };
  follow();
  const when = <T>(what: string, find: () => Promise<T | undefined | false> | T | undefined | false) => new Promise<T>((resolve, reject) => {
    let looking = false, again = false;
    const look = async () => {
      if (looking) { again = true; return; }
      looking = true;
      do {
        again = false;
        const found = await find();
        if (found) { pulse.delete(check); clearTimeout(late); resolve(found); return; }
      } while (again);
      looking = false;
    };
    const check = () => { look().catch(reject); };
    const late = setTimeout(() => { pulse.delete(check); reject(new Error(`no ${what}; warnings: ${warnings.join()}`)); }, 5000);
    pulse.add(check);
    check();
  });
  const entries = () => now.store.since(0);
  const custom = async (type: string) => (await entries()).filter((entry): entry is Extract<StoredEntry, { type: 'custom_message' }> => entry.type === 'custom_message' && entry.customType === type);
  const results = async () => (await entries()).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' ? [entry.message] : []);
  const answers = (rounds: Call[][]): FixtureReply[] => [...rounds.map(calls => fauxAssistantMessage(calls.map(([name, params]) => fauxToolCall(name, params)), { stopReason: 'toolUse' })), ...Array.from({ length: 50 }, () => fauxAssistantMessage('ok'))];
  let prompts = 0;
  // Gives each list of calls to one reply of the model. result() waits for the results of all of them.
  const rounds = async (...all: Call[][]) => {
    const before = (await results()).length, calls = all.flat();
    now.faux.setResponses(answers(all));
    await now.session.submit({ type: 'user', id: `p${++prompts}`, mode: 'prompt', text: 'go', images: [] });
    return { result: async () => (await when('tool result', async () => { const all = await results(); return all.length >= before + calls.length && all.slice(before); })).map(({ content, isError, details }) => ({ text: contentText(content), isError, details })) };
  };
  const call = (...calls: Call[]) => rounds(calls);
  const run = async (name: string, params: Call[1]) => { const [result] = await (await call([name, params])).result(); assert.ok(result); return result; };
  return {
    runs, warnings, filed, env, results, set moved(next: () => Promise<undefined>) { moved = next; }, call, rounds, run, entries, when, custom, dir: base,
    get jobs() { return jobs; }, get session() { return now.session; }, get ends() { return ends; },
    set submit(next: typeof submit) { submit = next; },
    start: (command: string, more: Call[1] = {}) => run('async_bash', { ...(options.root === false ? {} : { topic: 'work' }), command, name: 'build', ...more }),
    job: () => { const [job] = jobs.jobs.values(); assert.ok(job); return job; },
    notices: (count: number) => when(`${count} notices`, async () => { const all = await custom('ko-notice'); return all.length >= count && all.map(({ content }) => contentText(content)); }),
    batches: async () => (await custom('ko-stream')).map(({ content }) => contentText(content).split('\n').slice(1).join('\n')),
    log: () => { const [job] = jobs.jobs.values(); return job ? readFileSync(job.log, 'utf8') : ''; },
    async reopen(reason: CloseReason = 'reload', meanwhile = async () => {}) {
      await jobs.close(reason);
      const closed = now.session.close(reason);
      setImmediate(runs.crash);
      await closed;
      await meanwhile();
      now.faux.setResponses(Array.from({ length: 50 }, () => fauxAssistantMessage('ok')));
      now = await now.reopen(reason);
      follow();
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const gate = (fx: Fixture, name = 'gate') => fileGate(join(fx.dir, name));

test('bash runs in the foreground and gives the output and the exit code', async t => {
  const fx = await fixture(t, { prefix: 'MARK=prefix' });
  assert.deepEqual(await fx.run('bash', { command: 'echo "$MARK"; echo err >&2' }), { text: 'prefix\nerr\n', isError: false, details: undefined });
  const failed = await fx.run('bash', { command: 'echo out; exit 7' });
  assert.equal(failed.isError, true);
  assert.match(failed.text, /^out\n[^]*Command exited with code 7$/);
  assert.equal(fx.jobs.jobs.size, 0);
  assert.deepEqual(await fx.custom('ko-notice'), []);
});

test('bash names a file with the full output when it cuts the output', async t => {
  const fx = await fixture(t);
  const { text } = await fx.run('bash', { command: 'seq 1 3000' });
  const path = /Full output: ([^\]\s]+)/.exec(text)?.[1];
  assert.ok(path, text.slice(-300));
  assert.equal(readFileSync(path, 'utf8').split('\n').length, 3001);
  assert.match(text, /\n3000\n/);
});

test('bash refuses a bad timeout before it starts and stops at a good one', async t => {
  const fx = await fixture(t);
  for (const timeout of [0, -1]) assert.match((await fx.run('bash', { command: 'true', timeout })).text, /Invalid timeout/);
  assert.deepEqual(fx.runs.starts, []);
  const late = await fx.run('bash', { command: 'echo before; exec sleep 30', timeout: 0.3 });
  assert.equal(late.isError, true);
  assert.match(late.text, /^before\n[^]*Command timed out after 0\.3 seconds$/);
  assert.equal(fx.jobs.jobs.size, 0);
});

test('a runtime that is not there refuses bash, a job and a user command', async t => {
  const fx = await fixture(t, { refuse: 'runtime box: is not running' });
  assert.deepEqual(await fx.run('bash', { command: 'true' }), { text: 'runtime box: is not running', isError: true, details: undefined });
  assert.equal((await fx.start('true')).text, 'could not start background command: runtime box: is not running');
  await assert.rejects(fx.jobs.command({ id: 'u', command: 'true', data: null, signal: new AbortController().signal, onData() {} }), /runtime box/);
  assert.deepEqual(fx.runs.starts, []);
});

for (const tool of ['bash', 'async_bash', '!'] as const) test(`an abort ends ${tool} while its runtime starts, and the command never runs`, async t => {
  const held = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>(), fx = await fixture(t, { held: () => { asked.resolve(); return held.promise; } });
  if (tool === '!') {
    const stop = new AbortController(), done = fx.jobs.command({ id: 'c1', command: 'true', data: {}, signal: stop.signal, onData() {} });
    await asked.promise;
    stop.abort();
    assert.equal((await done)?.cancelled, true);
  } else {
    const { result } = await fx.call([tool, { command: 'true', ...(tool === 'bash' ? {} : { name: 'build', topic: 'work' }) }]);
    await asked.promise;
    await fx.session.abort();
    const [ended] = await result();
    assert.equal(ended?.isError, true);
    assert.match(ended.text, new RegExp(`^Tool ${tool} was aborted$`));
  }
  held.resolve();
  await fx.run('list_async_bash', {});
  assert.equal(fx.runs.starts.length, 0);
});

test('an abort stops a foreground command', async t => {
  const fx = await fixture(t);
  const { result } = await fx.call(['bash', { command: 'exec sleep 30' }]);
  await fx.when('start', () => fx.runs.starts.length === 1);
  await fx.session.abort();
  await result();
  assert.deepEqual(await fx.runs.runs[0]?.ended, { type: 'signal', signal: 'SIGTERM' });
  assert.equal(fx.jobs.jobs.size, 0);
});

for (const reloads of [1, 2]) test(`a foreground command runs once over ${reloads} reloads and gives all its output`, async t => {
  const fx = await fixture(t), end = gate(fx);
  const { result } = await fx.call(['bash', { command: `echo before; ${end.wait}` }]);
  await fx.when('start', () => fx.runs.starts.length === 1);
  for (let left = reloads; left > 0; left--) await fx.reopen('reload', async () => { if (left === 1) await end.open('after\n'); });
  assert.deepEqual((await result()).map(({ text }) => text), ['before\nafter\n']);
  assert.equal(fx.runs.starts.length, 1);
  assert.deepEqual(await fx.custom('ko-notice'), []);
});

test('a lost foreground command says that it may still run', async t => {
  const fx = await fixture(t);
  const { result } = await fx.call(['bash', { command: 'exec sleep 30' }]);
  await fx.when('start', () => fx.runs.starts.length === 1);
  fx.runs.lose();
  assert.deepEqual((await result()).map(({ text, isError }) => [text, isError]), [[LOST, true]]);
});

for (const reason of ['reload', 'lost'] as const) test(`an async_bash whose topic fails at a close by ${reason} starts its job once in the next koa`, async t => {
  const asked = Promise.withResolvers<void>(), closes = Promise.withResolvers<void>();
  let first = true;
  const fx = await fixture(t, { sink: { workTopic: async () => {
    if (!first) return TOPIC;
    first = false;
    asked.resolve();
    await closes.promise;
    throw new Error('the session changed');
  } } });
  await fx.call(['async_bash', { topic: 'work', command: 'true', name: 'build' }]);
  await asked.promise;
  // As the tree: a drain first, and other steps between the end of the jobs and the end of the session.
  fx.session.drain();
  const closed = fx.jobs.close(reason);
  closes.resolve();
  await closed;
  for (let turn = 0; turn < 200; turn++) await new Promise(resolve => setImmediate(resolve));
  await fx.reopen(reason);
  const [result] = await fx.when('the result', async () => { const all = await fx.results(); return all.length > 0 && all; });
  assert.match(contentText(result?.content ?? []), /^started job /);
  assert.equal((await fx.notices(1)).length, 1);
  assert.equal(fx.runs.starts.length, 1);
});

for (const tool of ['bash', '!'] as const) test(`${tool} keeps the output of a command that ends as failed, and says why`, async t => {
  const fx = await fixture(t), message = 'output can be missing, because the disk was full (exit code 0)', command = `echo kept; ${gate(fx).wait}`, seen = Promise.withResolvers<void>();
  let streamed = '';
  const user = tool === '!' ? fx.jobs.command({ id: 'u1', command, data: null, signal: new AbortController().signal, onData: text => { streamed += text; seen.resolve(); } }) : undefined;
  user?.catch(() => {});
  const call = user ? undefined : await fx.call(['bash', { command }]);
  await fx.when('start', () => fx.runs.runs.length === 1);
  if (call) fx.runs.runs[0]?.onLog(bytes => { if (bytes) seen.resolve(); });
  await seen.promise;
  fx.runs.fail(message);
  if (call) assert.deepEqual((await call.result()).map(({ text, isError }) => [text, isError]), [[`kept\n\n\n${message}`, true]]);
  else assert.deepEqual([(await user)?.output, (await user)?.exitCode ?? null, streamed], [`kept\n\n${message}\n`, null, `kept\n\n${message}\n`]);
});

test('bash moves to a job at the limit, which counts from its start over a reload, and announces its end once', async t => {
  const fx = await fixture(t), end = gate(fx);
  const { result } = await fx.call(['bash', { command: `echo before; ${end.wait}; exit 3` }]);
  await fx.when('start', () => fx.runs.runs.length === 1);
  await new Promise<void>(seen => { fx.runs.runs[0]?.onLog(bytes => { if (bytes) seen(); }); });
  fx.env.KO_JOB_MOVE_MS = '50';
  await fx.reopen();
  const [{ text } = { text: '' }] = await result(), { id, log, name } = fx.job();
  assert.equal(text, `still running after 0.05 s; it continues as job ${id}; a notice arrives when it ends; output so far:\nbefore\n\nlog: ${log}`);
  assert.equal(name, id);
  await fx.session.drain().safe;
  await fx.reopen();
  assert.equal(fx.job().id, id);
  await end.open('after\n');
  const [notice] = await fx.notices(1);
  assert.match(notice ?? '', /exit 3\n[^]*before\nafter\n/);
  await fx.reopen();
  assert.equal((await fx.custom('ko-notice')).length, 1);
  assert.equal(fx.runs.starts.length, 1);
});

test('the answer of a moved command has the output so far, also when no change of its log is seen', async t => {
  const fx = await fixture(t, { env: { KO_JOB_MOVE_MS: '300' } }), end = gate(fx);
  fx.runs.quiet = true;
  const { text } = await fx.run('bash', { command: `echo before; ${end.wait}` });
  assert.match(text, /output so far:\nbefore\n/);
});

test('a longer timeout becomes the deadline of the moved job and holds over a reload', async t => {
  const fx = await fixture(t, { env: { KO_JOB_MOVE_MS: '50' } });
  await fx.run('bash', { command: 'exec sleep 30', timeout: 0.6 });
  assert.equal(fx.jobs.jobs.size, 1);
  await fx.reopen();
  assert.match((await fx.notices(1))[0] ?? '', /timed out after 0\.6 s/);
});

test('a moved command takes a topic, and a later choice replaces it', async t => {
  const other = topic('11111111');
  let choose = (_topic: typeof other) => {};
  const fx = await fixture(t, { env: { KO_JOB_MOVE_MS: '50' }, sink: { movedTopic: async (_command, chosen) => { choose = chosen; return TOPIC; } } }), end = gate(fx);
  await fx.run('bash', { command: end.wait });
  assert.equal(fx.job().topic, TOPIC);
  choose(other);
  await fx.when('chosen topic', () => fx.job().topic === other);
  assert.deepEqual(fx.filed, [`${fx.job().id} ${TOPIC}`, `${fx.job().id} ${other}`]);
  await end.open();
  await fx.notices(1);
  const [entry] = await fx.custom('ko-notice');
  assert.ok(isRecord(entry?.details));
  assert.equal(entry.details.topic, other);
});

test('async_bash logs both streams and announces the exact exit', async t => {
  const fx = await fixture(t), end = gate(fx);
  const command = `echo out; ${end.wait} >&2; exit 3`;
  const { text } = await fx.start(command);
  const { id, log, startedAt } = fx.job();
  assert.match(id, /^j[a-z0-9]{7}$/);
  assert.ok(text.startsWith(`started job ${id} (build); list_async_bash lists it and stop_async_bash stops it; a notice with its exit status`));
  assert.ok(text.endsWith(`log: ${log}`));
  assert.equal(statSync(log).mode & 0o777, 0o600);
  assert.equal(fx.jobs.liveWork(), true);
  assert.equal(fx.jobs.running('BUILD'), true);
  await end.open('err\n');
  const [notice] = await fx.notices(1);
  assert.ok(notice?.endsWith(`job "build" (${id}) exit 3\n--- last 4000 bytes of its output ---\nout\nerr\n\nlog: ${log}`), notice);
  const [entry] = await fx.custom('ko-notice');
  assert.deepEqual(entry?.details, { from: 'build', kind: 'job', topic: TOPIC, tail: 'out\nerr\n', job: { id, name: 'build', service: false, log, command, startedAt, place: { type: 'machine' }, end: { type: 'exit', code: 3 } } });
  await fx.when('announced', () => !fx.jobs.liveWork());
  const { text: listed } = await fx.run('list_async_bash', {});
  assert.deepEqual(JSON.parse(listed), [{ job: id, name: 'build', command, state: 'ended', end: 'exit 3', startedAt: new Date(startedAt).toISOString(), log }]);
});

for (const end of ['exit', 'user stop'] as const) for (const step of ['before the submit', 'after the submit'] as const) test(`a crash ${step} of the ${end} notice announces the end once`, async t => {
  const fx = await fixture(t);
  fx.submit = async (input, next) => { if (step === 'after the submit') await next(input); throw new Error('exit'); };
  if (end === 'exit') await fx.start('echo done');
  else {
    await fx.start('printf partial; exec sleep 30', { stream: true });
    await fx.when('partial output', () => fx.job().logged > 0);
    await Promise.all([fx.jobs.closeJob(fx.job()), fx.jobs.closeJob(fx.job())]);
  }
  await fx.when('failed submit', () => fx.warnings.length === 1);
  assert.equal(fx.job().announced, false);
  await fx.jobs.closeJob(fx.job());
  assert.equal(fx.job().stop, undefined);
  fx.submit = (input, next) => next(input);
  await fx.reopen('lost');
  await fx.when('announced', () => fx.job().announced);
  const notices = await fx.custom('ko-notice');
  assert.equal(notices.length, 1);
  assert.match(contentText(notices[0]?.content ?? ''), end === 'exit' ? /exit 0/ : /The user stopped this job\./);
  assert.deepEqual(await fx.batches(), []);
  assert.equal(fx.ends, 0);
  assert.equal(fx.runs.starts.length, 1);
});

test('a pending submit does not delay a stop, and the final batch and notices stay in order', async t => {
  const fx = await fixture(t), gateA = gate(fx), release = Promise.withResolvers<void>();
  await fx.start(`printf final; ${gateA.wait}`, { stream: true });
  const a = fx.job();
  await fx.start('exec sleep 30', { name: 'other' });
  const b = [...fx.jobs.jobs.values()].find(job => job.name === 'other');
  assert.ok(b);
  const sent: string[] = [];
  fx.submit = async (input, next) => { sent.push(input.id); await release.promise; return next(input); };
  await gateA.open();
  try {
    await pollUntil(() => sent.length > 0, 5000, 'the final stream batch');
    const requested = fx.jobs.closeJob(b);
    await fx.when('the second job to stop before the first submit', () => b.end);
    await requested;
    assert.deepEqual(b.end, { type: 'stopped' });
  } finally { release.resolve(); }
  await fx.notices(2);
  assert.deepEqual(sent, [`job:${a.id}:5`, `job:${a.id}:end`, `job:${b.id}:end`]);
});

test('a stop during a stream read sends the notice without a separate batch', async t => {
  const fx = await fixture(t), output = gate(fx), release = Promise.withResolvers<void>();
  await fx.start(`${output.wait}; exec sleep 30`, { stream: true });
  const job = fx.job(), open = fsPromises.open;
  let reading = false;
  t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof open>) => {
    if (args[0] === job.log && job.batch !== undefined) { reading = true; await release.promise; }
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    await output.open('line\n');
    await pollUntil(() => reading, 5000, 'the stream read');
    await fx.jobs.closeJob(job);
    await fx.when('the stop', () => job.end);
  } finally { release.resolve(); t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.match((await fx.notices(1))[0] ?? '', /The user stopped this job\./);
  assert.deepEqual(await fx.batches(), []);
});

test('a stop during the final log read cannot replace the observed exit', async t => {
  const fx = await fixture(t), end = gate(fx), release = Promise.withResolvers<void>();
  fx.runs.quiet = true;
  await fx.start(`${end.wait}; exit 9`);
  const job = fx.job(), stat = fsPromises.stat;
  let draining = false;
  t.mock.method(fsPromises, 'stat', async (...args: Parameters<typeof stat>) => {
    if (args[0] === job.log) { draining = true; await release.promise; }
    return stat(...args);
  });
  syncBuiltinESMExports();
  try {
    await end.open();
    await pollUntil(() => draining, 5000, 'the final log read');
    await fx.jobs.closeJob(job);
    assert.equal(job.stop, undefined);
    assert.match((await fx.run('stop_async_bash', { job: job.id })).text, /had already ended: exit 9/);
  } finally { release.resolve(); t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.match((await fx.notices(1))[0] ?? '', /exit 9/);
});

test('an offline user stop does not replace an exit observed on reconnect', async t => {
  const fx = await fixture(t, { env: { KO_JOB_RETRY_MS: '200' } }), end = gate(fx);
  await fx.start(`${end.wait}; exit 7`);
  await fx.reopen('reload', async () => { fx.runs.deaf = Infinity; });
  await fx.jobs.closeJob(fx.job());
  await end.open();
  await pollUntil(() => existsSync(join(fx.job().dir, 'exit')), 5000, 'the offline exit');
  await fx.reopen('reload', async () => { fx.runs.deaf = 0; });
  assert.match((await fx.notices(1))[0] ?? '', /exit 7/);
  assert.deepEqual(fx.job().end, { type: 'exit', code: 7 });
});

test('a job that ends while koa is away is announced at the next start', async t => {
  const fx = await fixture(t), end = gate(fx);
  await fx.start(end.wait);
  await fx.reopen('lost', () => end.open('late\n'));
  assert.match((await fx.notices(1))[0] ?? '', /exit 0\n[^]*late/);
});

test('jobs that end while koa is away are all announced, also more than the list keeps', async t => {
  const fx = await fixture(t), names = Array.from({ length: 22 }, (_, i) => `job-${i}`), gates = names.map(name => gate(fx, name));
  for (const [i, { wait }] of gates.entries()) await fx.start(wait, { name: `job-${i}` });
  await fx.reopen('lost', async () => { await Promise.all(gates.map(({ open }) => open())); });
  const notices = await fx.notices(names.length);
  assert.deepEqual(names.map(name => notices.filter(text => text.includes(`job "${name}"`)).length), names.map(() => 1));
  await fx.when('prune', () => fx.jobs.jobs.size === 20);
});

test('a stream sends whole lines without escapes, and the last partial line before the notice', async t => {
  const fx = await fixture(t), end = gate(fx);
  await fx.start(`printf '\\033[32mgreen\\033[0m\\npart'; ${end.wait}`, { stream: true });
  await fx.when('first batch', async () => (await fx.batches()).length === 1);
  assert.deepEqual(await fx.batches(), ['green']);
  await end.open('ial');
  await fx.notices(1);
  assert.deepEqual(await fx.batches(), ['green', 'partial']);
  const [first] = await fx.custom('ko-stream');
  assert.ok(isRecord(first?.details));
  assert.deepEqual([first.details.from, first.details.batch, first.details.omitted, first.details.cut], ['build', 'green', 0, false]);
});

for (const step of ['between batches', 'after the submit of a batch'] as const) test(`a stream continues from its offset after an exit ${step}`, async t => {
  const fx = await fixture(t), end = gate(fx);
  if (step !== 'between batches') fx.submit = async (input, next) => { await next(input); throw new Error('exit'); };
  await fx.start(`echo first; ${end.wait}`, { stream: true });
  await fx.when('first batch', async () => (await fx.batches()).length === 1 && (step === 'between batches' ? fx.job().read === 6 : fx.warnings.length > 0));
  fx.submit = (input, next) => next(input);
  await fx.reopen('lost', () => end.open('second\n'));
  await fx.notices(1);
  assert.deepEqual(await fx.batches(), ['first', 'second']);
});

test('output during a turn waits for the end of a tool round', async t => {
  const fx = await fixture(t), output = gate(fx, 'output'), end = gate(fx, 'end'), tool = gate(fx, 'tool');
  const { result } = await fx.rounds([['async_bash', { topic: 'work', command: `${output.wait}; ${end.wait}`, name: 'build', stream: true }]], [['bash', { command: tool.wait }]]);
  await fx.when('tool', () => fx.runs.starts.length === 2);
  await output.open('held\n');
  await fx.when('output', () => fx.job().logged === 5);
  assert.deepEqual(await fx.batches(), []);
  await tool.open();
  await result();
  await fx.when('answer', async () => (await fx.entries()).some(entry => entry.type === 'message' && entry.message.role === 'assistant' && contentText(entry.message.content) === 'ok'));
  const kinds = (await fx.entries()).flatMap(entry => entry.type === 'custom_message' ? [entry.customType] : entry.type === 'message' && entry.message.role !== 'system' ? [entry.message.role] : []);
  assert.deepEqual(kinds.slice(-3), ['toolResult', 'ko-stream', 'assistant']);
  await end.open();
  await fx.notices(1);
});

test('a command in a runtime gives its output and the code of its Linux signal', async t => {
  const bin = await mkdtemp('/tmp/koa-jobs-ko-'), ko = join(bin, 'ko');
  t.after(() => rm(bin, { recursive: true, force: true }));
  const message = (value: object) => `echo '${JSON.stringify(value)}'\n`;
  await writeFile(ko, `#!/bin/sh\nread -r plan\n${message({ type: 'stdout', data: Buffer.from('inside\n').toString('base64') })}${message({ type: 'exit', signal: 'USR1' })}`, { mode: 0o700 });
  const fx = await fixture(t, { ko });
  assert.match((await fx.run('bash', { command: 'anything' })).text, /^inside\n[^]*Command exited with code 138$/);
  await fx.start('anything');
  assert.match((await fx.notices(1))[0] ?? '', /signal SIGUSR1\n[^]*inside/);
  assert.equal(JSON.parse((await fx.run('list_async_bash', {})).text)[0].runtime, 'box');
  assert.deepEqual(fx.jobs.reference(fx.job()).place, { type: 'runtime', name: 'box' });
});

test('a second batch waits for the interval', async t => {
  const fx = await fixture(t, { env: { KO_STREAM_INTERVAL_MS: '100000' } }), end = gate(fx);
  await fx.start(`echo first; ${end.wait}`, { stream: true });
  await fx.when('output', () => fx.job().logged === 6);
  assert.deepEqual(await fx.batches(), []);
  await end.open('second\n');
  await fx.notices(1);
  assert.deepEqual(await fx.batches(), ['first\nsecond']);
});

test('a long line is cut in the batch and complete in the log', async t => {
  const fx = await fixture(t, { env: { KO_STREAM_INTERVAL_MS: '100000' } }), size = 1024 * 1024;
  await fx.start(`head -c ${size} /dev/zero | tr '\\000' x; echo; echo end`, { stream: true });
  await fx.notices(1);
  const [batch] = await fx.batches();
  assert.ok(batch?.includes(`... long lines were truncated (log: ${fx.job().log})`));
  assert.ok(batch.endsWith('\nend'));
  assert.ok(batch.length < 70_000);
  assert.ok(fx.job().tail.length <= 65536);
  assert.equal(fx.log().length, size + 5);
});

test('running jobs and children hold their names, and an end releases one', async t => {
  const fx = await fixture(t), end = gate(fx);
  const twins = await (await fx.call(['async_bash', { topic: 'work', command: end.wait, name: 'twin' }], ['async_bash', { topic: 'work', command: end.wait, name: 'TWIN' }])).result();
  assert.equal(twins.filter(({ text }) => text.startsWith('started job')).length, 1);
  assert.equal(twins.filter(({ text }) => text.includes('already taken')).length, 1);
  assert.match((await fx.start('true', { name: 'KID' })).text, /already taken/);
  assert.match((await fx.start('true', { name: '' })).text, /name is required/);
  await end.open();
  await fx.notices(1);
  assert.match((await fx.start('exec sleep 30', { name: 'Twin' })).text, /^started job/);
  const running = [...fx.jobs.jobs.values()].find(({ end }) => end === undefined);
  assert.equal((await fx.run('stop_async_bash', { job: 'twin' })).text, `stopped job ${running?.id} (Twin); log: ${running?.log}`);
});

test('stop ends a job by name or id without a notice', async t => {
  const fx = await fixture(t);
  await fx.start(`trap 'echo trapped; exit 0' TERM; echo up; while :; do :; done`);
  await fx.when('start', () => fx.job().logged === 3);
  assert.match((await fx.run('stop_async_bash', { job: 'BUILD' })).text, /^stopped job/);
  assert.equal(fx.log(), 'up\ntrapped\n');
  assert.equal(fx.ends, 1);
  assert.match((await fx.run('stop_async_bash', { job: fx.job().id })).text, /had already ended: stopped/);
  const missing = await fx.run('stop_async_bash', { job: 'missing' });
  assert.deepEqual([missing.text, missing.isError], ['"missing": error: no async_bash job matches', true]);
  assert.deepEqual(await fx.custom('ko-notice'), []);
});

test('stop kills a job that ignores SIGTERM after the grace', async t => {
  const fx = await fixture(t, { env: { KO_JOB_KILL_MS: '50' } });
  await fx.start(`trap '' TERM; echo up; while :; do sleep 0.01; done`);
  await fx.when('start', () => fx.job().logged === 3);
  assert.match((await fx.run('stop_async_bash', { job: 'build' })).text, /^stopped job/);
});

test('a lost job is announced as lost, and a stop does not claim that it stopped', async t => {
  const fx = await fixture(t);
  await fx.start('exec sleep 30');
  fx.runs.lose();
  assert.match((await fx.notices(1))[0] ?? '', new RegExp(`failed: ${LOST}\n`));
  assert.deepEqual(fx.job().end, { type: 'failed', message: LOST });
  assert.deepEqual(await fx.run('stop_async_bash', { job: 'build' }), { text: LOST, isError: true, details: undefined });
});

test('a service does not hold the report', async t => {
  const fx = await fixture(t, { root: false });
  assert.match((await fx.start('exec sleep 30', { service: true })).text, /it does not hold your report/);
  assert.equal(fx.jobs.liveWork(), false);
  assert.deepEqual(fx.jobs.snapshot(fx.job()).service, true);
});

test('output of a process that an ended job left does not change the job', async t => {
  const fx = await fixture(t), end = gate(fx);
  await fx.start(`echo own; (${end.wait}; echo > '${fx.dir}/done') &`);
  await fx.notices(1);
  await end.open('late\n');
  await pollUntil(() => existsSync(join(fx.dir, 'done')), 5000, 'the end of the process that is left');
  assert.equal(fx.log(), 'own\nlate\n');
  assert.equal(fx.job().logged, 4);
  await fx.reopen();
  assert.deepEqual([fx.job().logged, String(fx.job().tail)], [4, 'own\n']);
});

for (const reason of ['quit', 'switch', 'stop'] as const) test(`${reason} stops the jobs without a notice`, async t => {
  const fx = await fixture(t);
  await fx.start('exec sleep 30');
  await fx.reopen(reason);
  assert.deepEqual(fx.job().end, { type: 'stopped' });
  assert.deepEqual(await fx.custom('ko-notice'), []);
});

test('the list keeps the newest 20 ended jobs, in their order after a reload', async t => {
  const fx = await fixture(t);
  for (let i = 0; i < 22; i++) { await fx.start('true', { name: `job-${i}` }); await fx.notices(i + 1); }
  await fx.when('prune', () => fx.jobs.jobs.size === 20);
  const names = [...fx.jobs.jobs.values()].map(({ name }) => name);
  assert.deepEqual([names[0], names.at(-1)], ['job-2', 'job-21']);
  await fx.reopen();
  assert.deepEqual([...fx.jobs.jobs.values()].map(({ name }) => name), names);
});

test('a user command streams its output, survives a reload and is forgotten when it is recorded', async t => {
  const fx = await fixture(t, { prefix: 'MARK=prefix' }), end = gate(fx);
  const plan = { id: 'u1', command: `echo "$MARK"; ${end.wait}; exit 2`, data: { at: 1 } };
  let seen = '';
  const first = fx.jobs.command({ ...plan, signal: new AbortController().signal, onData: text => { seen += text; if (seen === 'prefix\n') void reopened.resolve(); } });
  const reopened = Promise.withResolvers<void>();
  await reopened.promise;
  await fx.reopen('reload', () => end.open('after\n'));
  assert.equal(await first, undefined);
  assert.deepEqual(fx.jobs.commands(), [{ ...plan, started: true }]);
  const outcome = await fx.jobs.command({ ...plan, signal: new AbortController().signal, onData() {} });
  assert.deepEqual([outcome?.output, outcome?.exitCode, outcome?.cancelled, outcome?.truncated], ['prefix\nafter\n', 2, false, false]);
  await fx.jobs.commandDone('u1');
  assert.equal(existsSync(join(fx.dir, 'runs', 'session-1', 'bang-u1')), false);
  await fx.reopen();
  assert.deepEqual(fx.jobs.commands(), []);
  assert.equal(fx.runs.starts.length, 1);
});

test('an abort cancels a user command', async t => {
  const fx = await fixture(t), abort = new AbortController();
  const outcome = await fx.jobs.command({ id: 'u1', command: 'echo up; exec sleep 30', data: null, signal: abort.signal, onData: () => abort.abort() });
  assert.deepEqual([outcome?.output, outcome?.cancelled], ['up\n', true]);
});

for (const reason of ['quit', 'lost', 'reload'] as const) test(`a user command that waits for its runtime at a ${reason} never starts later`, async t => {
  const held = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>(), fx = await fixture(t, { held: () => { asked.resolve(); return held.promise; } });
  const plan = { id: 'u1', command: 'rm -rf build', data: { at: 1 } };
  const first = fx.jobs.command({ ...plan, signal: new AbortController().signal, onData() {} });
  await asked.promise;
  await fx.reopen(reason);
  held.resolve();
  assert.equal(await first, undefined);
  assert.deepEqual(fx.jobs.commands(), [{ ...plan, started: false }]);
  await fx.jobs.commandDone('u1');
  await fx.reopen();
  assert.deepEqual(fx.jobs.commands(), []);
  assert.equal(fx.runs.starts.length, 0);
});

test('a user command that fails to start is forgotten', async t => {
  const fx = await fixture(t, { refuse: 'runtime box does not answer' });
  await assert.rejects(fx.jobs.command({ id: 'u1', command: 'true', data: null, signal: new AbortController().signal, onData() {} }), /runtime box does not answer/);
  assert.deepEqual(fx.jobs.commands(), []);
  await fx.reopen();
  assert.deepEqual(fx.jobs.commands(), []);
});

for (const tool of ['bash', 'async_bash', '!'] as const) {
  // Leaves the command at work, reopens the session and gives what the next koa says about it.
  const across = async (fx: Fixture, meanwhile: () => Promise<void>) => {
    const end = gate(fx), command = `echo up; ${end.wait}`, plan = { id: 'u1', command, data: null, signal: new AbortController().signal, onData() {} };
    if (tool === 'async_bash') fx.runs.holdStart();
    if (tool === '!') void fx.jobs.command(plan);
    else await fx.call([tool, { command, ...(tool === 'bash' ? {} : { name: 'build', topic: 'work' }) }]);
    await fx.when('start', () => fx.runs.starts.length === 1);
    await fx.reopen('lost', async () => { await end.open(); await meanwhile(); });
    if (tool === '!') return (await fx.jobs.command(plan))?.output;
    await fx.when('tool result', async () => (await fx.results()).length === 1);
    return tool === 'bash' ? (await fx.results()).map(({ content }) => contentText(content))[0] : (await fx.results()).map(({ content }) => contentText(content))[0]?.split(' ')[0];
  };

  test(`${tool} finds its command after a reopen when the runtime does not answer`, async t => {
    const options: Options = {}, fx = await fixture(t, options);
    assert.equal((await across(fx, async () => { options.refuse = 'runtime box does not answer'; }))?.trim(), tool === 'async_bash' ? 'started' : 'up');
    assert.equal(fx.runs.starts.length, 1);
  });

  test(`${tool} does not run again when its old run is removed`, async t => {
    const fx = await fixture(t);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const said = await across(fx, async () => {
      const [run] = fx.runs.runs;
      assert.ok(run);
      while (!existsSync(join(run.dir, 'exit'))) await new Promise(resolve => { setTimeout(resolve, 5); });
      t.mock.timers.setTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
      await removeOldRuns(join(fx.dir, 'runs'), real.attachRun);
      assert.equal(existsSync(run.dir), false);
    });
    assert.equal(said?.trim(), tool === 'async_bash' ? 'This' : LOST);
    assert.equal(fx.runs.starts.length, 1);
  });
}

test('a job whose supervisor answers late goes on, and its real end is announced once', async t => {
  const fx = await fixture(t, { env: { KO_JOB_RETRY_MS: '20' } }), end = gate(fx);
  await fx.start(`echo up; ${end.wait}; exit 3`);
  await fx.reopen('reload', async () => { fx.runs.deaf = 2; await end.open(); });
  assert.match((await fx.notices(1))[0] ?? '', / exit 3\n[^]*up\n/);
  await fx.reopen();
  assert.equal((await fx.notices(1)).length, 1);
  assert.equal(fx.runs.starts.length, 1);
});

for (const between of ['nothing', 'a reload', 'a quit'] as const) test(`a stop of a job with no contact is done at the next contact, with ${between} between`, async t => {
  const fx = await fixture(t, { env: { KO_JOB_RETRY_MS: '200' } });
  await fx.start('exec sleep 30');
  await fx.reopen('reload', async () => { fx.runs.deaf = Infinity; });
  assert.equal(fx.job().end, undefined);
  assert.match((await fx.run('stop_async_bash', { job: 'build' })).text, /^stop requested for job \w+ \(build\); koa has no contact with it now, and stops it when it has contact again; log: /);
  if (between === 'nothing') fx.runs.deaf = 0;
  else await fx.reopen(between === 'a quit' ? 'quit' : 'reload', async () => { fx.runs.deaf = 0; });
  await fx.when('stop', () => fx.job().end);
  assert.deepEqual(fx.job().end, { type: 'stopped' });
  assert.deepEqual(await fx.custom('ko-notice'), []);
});

for (const first of ['user', 'tool'] as const) test(`competing stops while disconnected: the ${first} stop wins across reload`, async t => {
  const fx = await fixture(t, { env: { KO_JOB_RETRY_MS: '200' } });
  await fx.start('exec sleep 30');
  await fx.reopen('reload', async () => { fx.runs.deaf = Infinity; });
  if (first === 'user') await fx.jobs.closeJob(fx.job());
  assert.match((await fx.run('stop_async_bash', { job: 'build' })).text, /^stop requested/);
  await fx.jobs.closeJob(fx.job());
  await fx.reopen('reload', async () => { fx.runs.deaf = 0; });
  await fx.when('stop announced', () => fx.job().announced);
  assert.deepEqual(fx.job().end, { type: 'stopped' });
  assert.equal(fx.ends, first === 'user' ? 0 : 1);
  assert.equal((await fx.custom('ko-notice')).length, first === 'user' ? 1 : 0);
});

for (const stop of [{ type: 'stopped' }, 'silent'] as const) test(`a stored silent stop (${JSON.stringify(stop)}) stops the job on reattach without a notice`, async t => {
  const fx = await fixture(t);
  await fx.start('exec sleep 30');
  const { id } = fx.job(), { harness } = fx.session;
  const State = defineDoc<{ jobs: Record<string, JsonObject> }>({ kind: 'koa.jobs', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ jobs: {} }), checkpointWhen: () => true });
  await harness.commit(async tx => {
    const { jobs } = await tx.doc(State, ROOT_CONVERSATION_ID);
    const record = jobs[id];
    assert.ok(record);
    record.stop = stop;
  }, BACKGROUND_CONTEXT);
  await fx.reopen();
  await fx.when('stop announced', () => fx.job().announced);
  assert.deepEqual(fx.runs.starts, ['exec sleep 30']);
  assert.equal(fx.runs.runs[1]?.end?.type, 'signal');
  assert.deepEqual(fx.job().end, { type: 'stopped' });
  assert.deepEqual(await fx.custom('ko-notice'), []);
  assert.equal(fx.ends, 1);
});

test('a quit stops a job whose start is not finished', async t => {
  const filed = Promise.withResolvers<void>(), fx = await fixture(t, { sink: { fileJob: () => filed.promise } });
  const { result } = await fx.call(['async_bash', { topic: 'work', command: 'while :; do :; done', name: 'build' }]);
  await fx.when('command', () => fx.runs.runs.length);
  await fx.jobs.close('quit');
  filed.resolve();
  await result();
  await fx.when('stop', () => fx.job().end);
  assert.deepEqual(fx.job().end, { type: 'stopped' });
});

test('a quit stops a job with no contact at the next start', async t => {
  const fx = await fixture(t, { env: { KO_JOB_RETRY_MS: '200' } });
  await fx.start('exec sleep 30');
  await fx.reopen('reload', async () => { fx.runs.deaf = Infinity; });
  await fx.reopen('quit', async () => { fx.runs.deaf = 0; });
  await fx.when('stop', () => fx.job().end);
  assert.deepEqual(fx.job().end, { type: 'stopped' });
});

for (const step of ['waits', 'is stopped', 'is left at a quit'] as const) test(`a user command with no contact ${step} until its supervisor answers`, async t => {
  const fx = await fixture(t, { env: { KO_JOB_RETRY_MS: '200' } }), end = gate(fx), stop = new AbortController(), up = Promise.withResolvers<void>();
  const plan = { id: 'u1', command: `echo up; ${end.wait}; exit 2`, data: null, onData: () => up.resolve() };
  void fx.jobs.command({ ...plan, signal: new AbortController().signal });
  await up.promise;
  await fx.reopen('reload', async () => { fx.runs.deaf = Infinity; });
  let next = fx.jobs.command({ ...plan, signal: stop.signal });
  if (step === 'waits') await end.open('after\n');
  if (step === 'is stopped') stop.abort();
  if (step === 'is left at a quit') {
    await fx.reopen('quit');
    assert.equal(await next, undefined);
    next = fx.jobs.command({ ...plan, signal: new AbortController().signal });
  }
  fx.runs.deaf = 0;
  const outcome = await next;
  assert.deepEqual([outcome?.output, outcome?.cancelled], step === 'waits' ? ['up\nafter\n', false] : ['up\n', true]);
  assert.equal(fx.runs.starts.length, 1);
});

test('a job whose supervisor never answers is lost at the limit, and the session opens before', async t => {
  const fx = await fixture(t, { env: { KO_JOB_RETRY_MS: '20' } });
  await fx.start('exec sleep 30');
  await fx.reopen('reload', async () => { fx.runs.deaf = Infinity; });
  assert.equal(fx.job().end, undefined);
  await fx.jobs.closeJob(fx.job());
  assert.match((await fx.notices(1))[0] ?? '', new RegExp(`failed: ${LOST}\n`));
  assert.equal(fx.ends, 0);
});

test('two sessions give their first jobs different ids', async t => {
  const ids = await Promise.all(['one', 'two'].map(async id => { const fx = await fixture(t, { id }); await fx.start('true'); return fx.job().id; }));
  assert.notEqual(ids[0], ids[1]);
});

test('a stored job keeps its id, also for a repeat of its call', async t => {
  const fx = await fixture(t, { env: { KO_JOB_MOVE_MS: '50' } }), end = gate(fx);
  const State = defineDoc<{ jobs: Record<string, JsonObject> }>({ kind: 'koa.jobs', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ jobs: {} }), checkpointWhen: () => true });
  const moving = Promise.withResolvers<void>();
  fx.moved = () => { moving.resolve(); return fx.runs.held(); };
  await fx.call(['bash', { command: `echo up; ${end.wait}` }]);
  await moving.promise;
  const { harness } = fx.session, dir = fx.runs.runs[0]?.dir ?? '';
  await harness.commit(async tx => {
    const { jobs } = await tx.doc(State, ROOT_CONVERSATION_ID);
    jobs.jold0000 = { name: 'jold0000', command: end.wait, dir, startedAt: Date.now(), origin: 'bash', service: false, stream: false, read: 0, announced: false };
  }, BACKGROUND_CONTEXT);
  fx.moved = async () => undefined;
  await fx.reopen('reload', async () => { fx.runs.quiet = true; await pollUntil(() => readFileSync(join(dir, 'log'), 'utf8') === 'up\n', 5000, 'the output'); });
  await fx.when('tool result', async () => (await fx.results()).length === 1);
  assert.match(contentText((await fx.results())[0]?.content ?? []), /it continues as job jold0000;.*\nup\n/);
  assert.deepEqual([...fx.jobs.jobs.keys()], ['jold0000']);
  await end.open();
});

test('the end of a session ends its commands only, and names the ones that it cannot reach', async t => {
  const fx = await fixture(t), other = gate(fx), root = join(fx.dir, 'runs');
  const start = (session: string, id: string, command: string) => fx.runs.startRun({ dir: join(root, session, id), argv: ['/bin/sh', '-c', command], cwd: '/', env: {} });
  const running = await start('s', '1', 'exec /bin/sleep 30'), deaf = await start('s', '2', 'exec /bin/sleep 30'), ended = await start('s', '3', 'true'), kept = await start('s2', '1', other.wait);
  await ended.ended;
  await mkdir(join(root, 's', '4'));
  const attach: AttachRun = async dir => { if (dir === deaf.dir) throw new Error('the supervisor does not answer'); return fx.runs.attachRun(dir); };
  assert.deepEqual(await endSessionRuns(root, 's', attach, 500), [deaf.dir]);
  assert.equal((await running.ended).type, 'signal');
  assert.deepEqual(await endSessionRuns(root, 'none', attach, 500), []);
  await other.open();
  assert.deepEqual(await kept.ended, { type: 'exit', code: 0 });
});

test('the cleanup of a test ends a command that started below another path of the directory', async t => {
  const fx = await fixture(t), root = join(await realpath(fx.dir), 'runs'), link = join(fx.dir, 'link');
  await symlink(root, link);
  const run = await fx.runs.startRun({ dir: join(root, 's', '1'), argv: ['/bin/sh', '-c', 'exec /bin/sleep 30'], cwd: '/', env: {} });
  await endRuns(link);
  assert.deepEqual(await run.ended, { type: 'signal', signal: 'SIGKILL' });
});

test('the cleanup of a test ends the commands when a directory goes away while it reads', async t => {
  const fx = await fixture(t), root = join(fx.dir, 'runs'), session = join(root, 's'), gone = join(session, '1');
  await mkdir(gone, { recursive: true });
  const run = await fx.runs.startRun({ dir: join(session, '2'), argv: ['/bin/sh', '-c', 'exec /bin/sleep 30'], cwd: '/', env: {} });
  const read = fsPromises.readdir;
  t.mock.method(fsPromises, 'readdir', async (...args: Parameters<typeof read>) => {
    const entries = await read(...args);
    if (args[0] === session) await rm(gone, { recursive: true, force: true });
    return entries;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await endRuns(root);
  assert.equal(existsSync(gone), false);
  assert.deepEqual(await run.ended, { type: 'signal', signal: 'SIGKILL' });
});

test('old ended runs go, new and running ones stay', async t => {
  const fx = await fixture(t), end = gate(fx), root = join(fx.dir, 'runs'), old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  const start = (id: string, command: string) => fx.runs.startRun({ dir: join(root, 's', id), argv: ['/bin/sh', '-c', command], cwd: '/', env: {} });
  const ended = await start('old', 'true'), fresh = await start('new', 'true'), running = await start('running', end.wait);
  await Promise.all([ended.ended, fresh.ended]);
  for (const { dir } of [ended, running]) utimesSync(dir, old, old);
  await removeOldRuns(root, fx.runs.attachRun);
  assert.deepEqual([ended, fresh, running].map(({ dir }) => existsSync(dir)), [false, true, true]);
  await end.open();
  await running.ended;
});

test('splitLines drops escape sequences and keeps the last state of a progress line', () => {
  const state = newSplit();
  const lines = [
    '\x1b[32mgreen\x1b[0m text\r\n', '10%\r50%\r100%\n', '\x1b]0;a title\x07\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\\n',
    '\x1bP1$rdcs\x1b\\after dcs\n\x1b_Gi=1;OK\x1b\\apc gone\n\x1b(Bcharset\n', 'split \x1b[3', '1mred\x1b[0m\ttab\n', 'a\r', '\nb\n',
  ].flatMap(text => splitLines(state, text));
  assert.deepEqual(lines, ['green text', '100%', 'link', 'after dcs', 'apc gone', 'charset', 'split red\ttab', 'a', 'b']);
  assert.equal(state.line, '');
});

test('streamBatch bounds batches and names the output log', () => {
  const batch = streamBatch(library.pi.truncateTail, Array.from({ length: 2100 }, (_, i) => `line ${i}`), '/tmp/output.log', 5).content.split('\n');
  assert.equal(batch[0], '... 105 lines omitted (log: /tmp/output.log)');
  assert.equal(batch.at(-1), 'line 2099');
});

test('a job that starts while a quit halts has the mark of the quit', async t => {
  const fx = await fixture(t);
  fx.runs.holdStart();
  const started = fx.start('tail -f /dev/null');
  await fx.when('start', () => fx.runs.starts.length === 1);
  await fx.jobs.halt('quit');
  fx.runs.release();
  await started;
  await fx.when('the end of the job', () => fx.job().end);
  assert.equal(fx.job().quit, true);
});
