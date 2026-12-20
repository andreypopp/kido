import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { webkit, type Browser } from 'playwright';
import { ofType, pollUntil, selfPane } from '../koa-agent-fixture.ts';
import { buildId, share } from '../koa-build-fixture.ts';
import { postTool, realFixture, writeSession, type Real } from '../koa-program-fixture.ts';
import type { LoopSample } from '../koa-loop.ts';
import type { MetricsSample, Observation } from '../koa-records.ts';
import { sharedFixture } from '../koa-shared-fixture.ts';
import { newTopicId } from '../records.ts';

const cases = ['A', 'B', 'C', 'D'] as const;
const modes = ['applied', 'frame'] as const;
type Case = typeof cases[number];
type Mode = typeof modes[number];
type Counters = Record<'bytes' | 'highWater' | 'resets' | 'cursors' | 'caps', number>;
type Line = { type: 'metrics'; samples: MetricsSample[]; observations: Observation[]; view?: string; flushes: number; subscribers: number } & Counters;
type Run = Line[];
const streaming: Real['replies'] = [{ chunks: Array.from({ length: 400 }, (_, i) => ` Part${String(i).padStart(3, '0')}`), delayMs: 10 }];
const child: Real['replies'] = [
  { when: 'spawn', tools: [postTool('Work', 'Started @kid.'), { name: 'spawn_agent', args: { topic: 'Work', name: 'kid', task: 'wait here' } }] },
  { when: 'spawn', text: 'Spawned @kid.' }, { when: 'wait here', gate: 'child', text: 'Child finished.' }, { when: 'notice from kid', text: 'Noted.' },
];
const repeats = 20, trials = 6;
const ready = "!document.querySelector('#field').inert && !document.querySelector('#scroll').inert";
const readSamples = async (path: string): Promise<(Line | LoopSample)[]> => (await readFile(path, 'utf8')).split('\n').slice(0, -1).map(line => JSON.parse(line));
const read = async (path: string): Promise<Run> => (await readSamples(path)).filter(sample => sample.type === 'metrics');

async function run(browser: Browser, file: string, scenario: Case, mode: Mode) {
  const hooks: (() => unknown)[] = [];
  try {
    const app = await realFixture({ after: hook => { hooks.push(hook); } }, {
      replies: scenario === 'D' ? child : scenario === 'B' ? [] : streaming,
      args: ['--metrics', file], env: { KOA_METRICS_MODE: mode },
      ...(scenario === 'D' && { panes: [selfPane()] }),
      ...(scenario === 'B' && { setup: async ({ cwd, sessions }) => ['--session', await writeSession(cwd, sessions, 2000, 'saved')] }),
    });
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    hooks.push(() => page.close());
    const deadline = setTimeout(() => { void page.close().catch(error => console.error(error)); }, scenario === 'B' || scenario === 'D' ? 120000 : 25000);
    hooks.push(() => clearTimeout(deadline));
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => console.error(error));
    await page.goto(app.base, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(`window.koaMetrics && ${ready}`);
    async function waitFeed(view: string | undefined, flush: number, message: string, counters: (line: Line) => boolean = () => true, after = 0) {
      let latest: Line | undefined;
      await pollUntil(async () => {
        const lines = (await read(file)).slice(after).filter(line => line.view === view);
        latest = lines.at(-1);
        const sample = lines.findLast(line => line.samples.length)?.samples.at(-1);
        return !!latest && latest.flushes >= flush && sample?.stages?.id === latest.flushes && counters(latest);
      }, 5000, message);
      assert.ok(latest);
      return latest;
    }
    function latestFlush() {
      const last = app.records().findLast(ofType('flush'));
      assert.ok(last);
      return last.id;
    }
    if (scenario === 'B') {
      for (let i = 0; i < repeats; i++) {
        const after = i ? (await read(file)).length : 0;
        if (i) await page.goto(app.base, { waitUntil: 'domcontentloaded' });
        await waitFeed(undefined, latestFlush(), `the page applied cold reset ${i + 1}`, line => line.resets === i + 2, after);
      }
    } else {
      const from = app.count();
      const text = scenario === 'D' ? 'spawn' : 'Measure streaming';
      assert.equal((await app.call('prompt', { text, mode: 'prompt', attachments: [] })).status, 200);
      if (scenario === 'D') {
        const report = await app.until(ofType('state', record => 'children' in record && record.children?.some(child => child.name === 'kid')), from);
        assert.ok('topics' in report);
        const kid = report.children?.find(child => child.name === 'kid');
        assert.ok(kid);
        const topics = page.locator('#topics');
        const childRow = topics.getByText('@kid', { exact: true });
        for (let i = 0; i < repeats; i++) {
          const after = (await read(file)).length;
          if (!await childRow.isVisible()) await topics.getByText('Work', { exact: true }).click();
          await childRow.click();
          await page.waitForFunction(`document.body.dataset.boundView === ${JSON.stringify(kid.view)} && ${ready}`);
          if (!i) app.provider.release('child');
          await waitFeed(kid.view, 1, `the page applied child switch ${i + 1}`, line => line.resets >= i + 1, after);
          await page.locator('#path .ko-path-back').click();
          await page.waitForFunction(`document.body.dataset.boundView === '' && ${ready}`);
        }
      } else {
        const active = await app.until(ofType('state', record => record.turn !== undefined), from);
        let before: number | undefined;
        if (scenario === 'C') {
          await app.until(ofType('patch', row => row.blocks.some(block => 'suffix' in block && block.suffix.includes('Part200'))), from);
          before = (await waitFeed(undefined, latestFlush(), 'the page applied the first half of the reply')).cursors;
          await page.evaluate(() => {
            window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
            window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
          });
        }
        await app.until(ofType('state', record => record.turn === undefined), app.records().indexOf(active) + 1);
        await waitFeed(undefined, latestFlush(), 'the page applied the settled turn', line => before === undefined || line.cursors === before + 1);
      }
    }
    const calls = scenario === 'A' ? await page.evaluate<number[]>(`window.koaMetrics.timeHistory()`) : [];
    if (scenario === 'A') assert.equal(calls.length, 200);
    await page.evaluate(`(async () => {
      await window.koaMetrics.flush();
      const done = new Promise((resolve, reject) => window.addEventListener('pagehide', () => window.koaMetrics.flush().then(resolve, reject), { once: true }));
      window.dispatchEvent(new PageTransitionEvent('pagehide'));
      await done;
    })()`);
    const lines = await read(file);
    assert.ok(lines.some(line => line.samples.length > 0), 'the page sent no timing samples');
    if (mode === 'frame') assert.ok(lines.some(line => line.observations.some(row => row.type === 'frame')), 'the page sent no frame observations');
    return { lines, calls };
  } finally {
    let failed: unknown;
    for (const hook of hooks.reverse()) try { await hook(); } catch (error) { failed ??= error; }
    if (failed) throw failed;
  }
}

type Measurement = Awaited<ReturnType<typeof run>>;
const counters = ['bytes', 'highWater', 'resets', 'cursors', 'caps'] as const;
function observations({ lines, calls }: Measurement) {
  const received = [], applied = [], frame = [], duration = [], gap = [];
  for (const line of lines) {
    for (const row of line.samples) {
      if (row.applied !== undefined) applied.push(row.applied - row.t);
      if (row.frame !== undefined) frame.push(row.frame - row.t);
      if (row.frame !== undefined && row.stages) received.push(row.stages.received - row.t);
    }
    for (const row of line.observations) if (row.type === 'frame') {
      duration.push(row.duration);
      if (row.gap !== undefined) gap.push(row.gap);
    }
  }
  const last = lines.at(-1);
  return { received, applied, frame, duration, gap, call: calls, bytes: last ? [last.bytes] : [], highWater: last ? [last.highWater] : [], resets: last ? [last.resets] : [], cursors: last ? [last.cursors] : [], caps: last ? [Math.max(...lines.map(line => line.caps))] : [] };
}

type Metric = keyof ReturnType<typeof observations>;
const stats = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b), n = sorted.length;
  return n ? { median: (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2, p95: sorted[Math.ceil(n * .95) - 1] } : undefined;
};
const fields = ['median', 'p95'] as const;
const fmt = (n: number) => Number(n.toFixed(2)).toString();
function split(values: number[][]) {
  const odd = stats(values.filter((_, i) => i % 2 === 0).flat());
  const even = stats(values.filter((_, i) => i % 2 === 1).flat());
  return odd && even ? fields.map(field => fmt(even[field] - odd[field])).join('/') : '—';
}
function summary(values: number[][]) {
  const pooled = stats(values.flat());
  if (!pooled) return '—';
  const perRun = values.flatMap(values => stats(values) ?? []);
  const spread = (field: 'median' | 'p95') => {
    const answers = perRun.map(row => row[field]);
    return `${fmt(Math.min(...answers))}–${fmt(Math.max(...answers))}`;
  };
  return `${fmt(pooled.median)}/${fmt(pooled.p95)} [${spread('median')}/${spread('p95')}]`;
}

const burstRecords = 20000;

async function burstProgram(dir: string) {
  await cp(share, dir, { recursive: true });
  const rewrite = async (name: string, marker: RegExp, insert: (line: string) => string) => {
    const path = join(dir, name), source = await readFile(path, 'utf8');
    const matches = [...source.matchAll(marker)];
    assert.equal(matches.length, 1, `burst marker in ${name}`);
    const match = matches[0]; assert.ok(match);
    const indent = match[1];
    const replacement = insert(match[0].slice(indent.length)).replace(/^(?=.)/gm, indent);
    await writeFile(path, source.replace(match[0], () => replacement));
  };
  await rewrite('server.js', /^([ \t]*)async metrics\(_req, value\) \{$/gm, line => `${line}
  if (value.burst === true) return root().view.feed.measureBurst();`);
  const server = await readFile(join(dir, 'server.js'), 'utf8'), items = [...server.matchAll(/^[ \t]*let (items\d*) = \[\];$/gm)];
  assert.equal(items.length, 1);
  await rewrite('server.js', /^([ \t]*)historyEntries,$/gm, line => `async measureBurst() {
  if (!counters || subscribers.size !== 1 || ${items[0][1]}.length !== 0) throw new Error('burst needs one reader and an empty transcript');
  const bytes = counters.bytes, started = performance.now();
  let busy = 0;
  broadcast({ type: 'item', item: { kind: 'assistant', seq: 0, at: Date.now(), revision: 0, final: false, stop: '', error: '', blocks: [{ type: 'text', text: '' }] } });
  for (let first = 1; first <= ${burstRecords}; first += 256) {
    const enqueue = performance.now();
    for (let revision = first; revision < Math.min(first + 256, ${burstRecords + 1}); revision++) {
      broadcast({ type: 'patch', seq: 0, baseRevision: revision - 1, revision, blocks: [{ index: 0, block: { type: 'text', text: 'sample '.repeat(11) + revision } }], final: false, stop: '', error: '' });
    }
    busy += performance.now() - enqueue;
    const last = first + 256 > ${burstRecords};
    do {
      if (performance.now() - started > 10000) throw new Error('burst writer did not drain');
      await new Promise(resolve => setImmediate(resolve));
    } while ([...subscribers].some(subscriber => subscriber.bytes > (last ? 0 : 65536)));
  }
  return { busy, total: performance.now() - started, bytes: counters.bytes - bytes, caps: counters.caps };
},
${line}`);
  await rewrite('index.html', /^([ \t]*)function receive\(\w+, record\) \{$/gm, line => `let burstStart, burstCount = 0;
function receive(stream, record) {
  const measured = record.type === 'patch' && record.seq === 0;
  if (measured && record.revision === 1) burstStart = performance.now();
  receiveRecord(stream, record);
  if (measured && ++burstCount === ${burstRecords}) {
    window.koaBurst = { total: performance.now() - burstStart, count: burstCount, revision: transcript.store.items.get(0)?.revision };
  }
}
` + line.replace('receive(', 'receiveRecord('));
  return join(dir, 'server.js');
}

type Burst = { page: number; server: number; wall: number; bytes: number; caps: number };

async function burstRun(browser: Browser, program: string, file: string): Promise<Burst> {
  const hooks: (() => unknown)[] = [];
  try {
    const app = await realFixture({ after: hook => { hooks.push(hook); } }, {
      program, replies: [], args: ['--metrics', file], env: { KOA_METRICS_MODE: 'applied' },
    });
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    hooks.push(() => page.close());
    const deadline = setTimeout(() => { void page.close().catch(error => console.error(error)); }, 20000);
    hooks.push(() => clearTimeout(deadline));
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => console.error(error));
    await page.goto(app.base, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(`window.koaMetrics && ${ready}`);
    app.disconnect();
    await pollUntil(async () => {
      assert.equal((await app.call('metrics', { samples: [], observations: [] })).status, 200);
      const line = (await read(file)).at(-1);
      return line?.resets === 2 && line.subscribers === 1;
    }, 5000, 'only the measured page is subscribed');
    const result = await page.evaluate<{ busy: number; total: number; bytes: number; caps: number }>(`fetch('/@rpc/koa-api/metrics', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-App-Build': ${JSON.stringify(buildId())} }, body: '[{"burst":true}]'
    }).then(async response => {
      if (!response.ok) throw new Error(await response.text());
      return response.json();
    })`);
    await page.waitForFunction('window.koaBurst', undefined, { timeout: 10000 });
    const applied = await page.evaluate<{ total: number; count: number; revision: number }>('window.koaBurst');
    assert.equal(applied.count, burstRecords);
    assert.equal(applied.revision, burstRecords);
    return { page: applied.total, server: result.busy, wall: result.total, bytes: result.bytes, caps: result.caps };
  } finally {
    let failed: unknown;
    for (const hook of hooks.reverse()) try { await hook(); } catch (error) { failed ??= error; }
    if (failed) throw failed;
  }
}

async function burst(out: string) {
  const dir = await mkdtemp('/tmp/koa-burst-');
  try {
    const program = await burstProgram(dir);
    const browser = await webkit.launch({ headless: true });
    const runs: Burst[] = [];
    try {
      for (let i = 1; i <= trials; i++) {
        console.log(`RUN E-applied-${i}`);
        runs.push(await burstRun(browser, program, join(out, `E-applied-${i}.jsonl`)));
      }
    } finally { await browser.close(); }
    const table = ['E: 20,000 patches; median [min–max]; A/A = even median − odd median', 'metric | RPC | RPC A/A'];
    const row = (metric: keyof Burst, label: string, scale = 1) => {
      const values = runs.map(run => run[metric] * scale);
      const median = stats(values)!.median;
      const delta = stats(values.filter((_, i) => i % 2 !== 0))!.median - stats(values.filter((_, i) => i % 2 === 0))!.median;
      table.push(`${label} | ${fmt(median)} [${fmt(Math.min(...values))}–${fmt(Math.max(...values))}] | ${fmt(delta)}`);
    };
    for (const [metric, label] of [['page', 'page applied'], ['server', 'server enqueue/write'], ['wall', 'server wall including drain']] as const) {
      row(metric, `${label} ms`);
      row(metric, `${label} µs/record`, 1000 / burstRecords);
    }
    row('bytes', 'feed bytes incl. seed');
    row('caps', 'caps');
    await writeFile(join(out, 'burst-runs.json'), JSON.stringify(runs));
    const report = table.join('\n') + '\n';
    await writeFile(join(out, 'report-burst.txt'), report);
    process.stdout.write(report);
    if (runs.some(run => run.caps !== 0)) process.exitCode = 1;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

const [, , option, path] = process.argv;
assert.equal(option, '--out');
assert.ok(path);
const out = resolve(path);
await mkdir(out, { recursive: true });
if (process.env.KOA_MEASURE_CASE === 'E') await burst(out);
else if (process.env.KOA_MEASURE_CASE === 'S') {
  const one = await sharedLoop(out, 1), seven = await sharedLoop(out, 7);
  const ceiling = Math.max(16, 2 * one.p99);
  const pass = seven.p99 <= ceiling && seven.max <= 100;
  const report = [
    `1 tree: p50=${one.p50.toFixed(2)} ms p99=${one.p99.toFixed(2)} ms max=${one.max.toFixed(2)} ms`,
    `7 trees: p50=${seven.p50.toFixed(2)} ms p99=${seven.p99.toFixed(2)} ms max=${seven.max.toFixed(2)} ms`,
    `Budget: p99 <= ${ceiling.toFixed(2)} ms, max <= 100 ms: ${pass ? 'PASS' : 'FAIL'}`,
  ].join('\n') + '\n';
  await writeFile(join(out, 'shared-loop.txt'), report);
  process.stdout.write(report);
  if (!pass) process.exitCode = 1;
} else await measure(out);

async function sharedLoop(out: string, count: number) {
  console.log(`RUN S-${count}`);
  const hooks: (() => unknown)[] = [];
  try {
    const topic = newTopicId();
    const work = Array.from({ length: count }, () => ({ ...streaming[0], gate: 'work', tools: [postTool(topic, 'Measured')] }));
    const done = Array.from({ length: count }, () => ({ text: '' }));
    const fx = await sharedFixture({ after: hook => { hooks.push(hook); } }, [...work, ...done], count);
    const files = Array.from({ length: count }, (_, i) => join(out, `S-${count}-${i + 1}.jsonl`));
    const roots = await Promise.all(files.map((metrics, i) => fx.attach(i + 1, { metrics, topic })));
    const cursors = roots.map(root => root.state.records.length);
    const sent = await Promise.all(roots.map(root => root.call('prompt', { text: 'Stream the reply', mode: 'prompt', attachments: [] })));
    for (const result of sent) assert.equal(result.status, 200, result.text);
    await pollUntil(() => fx.provider.requests.length === count, 5000, 'all shared turns to reach the provider');
    const started = await Promise.all(roots.map((root, i) => root.until(ofType('state', record => record.turn !== undefined), cursors[i])));
    const readLoop = async () => (await readSamples(files[0])).filter(sample => sample.type === 'loop');
    const before = (await readLoop()).length;
    await pollUntil(async () => (await readLoop()).length > before, 3000, 'the start of the measurement interval');
    const start = (await readLoop()).length;
    fx.provider.release('work');
    await Promise.all(roots.map((root, i) => root.until(ofType('state', record => record.turn === undefined), root.state.records.indexOf(started[i]) + 1)));
    const samples = (await readLoop()).slice(start);
    assert.ok(samples.length > 0, 'the shared host sent no loop samples');
    await pollUntil(() => fx.provider.requests.length === 2 * count, 5000, 'all shared turns to finish their posts');
    assert.deepEqual(fx.provider.violations, []);
    return {
      p50: stats(samples.map(sample => sample.p50))!.median,
      p99: Math.max(...samples.map(sample => sample.p99)),
      max: Math.max(...samples.map(sample => sample.max)),
    };
  } finally { for (const close of hooks.reverse()) await close(); }
}

async function measure(out: string) {
const started = performance.now();
const browser = await webkit.launch({ headless: true });
const table = ['case mode metric | RPC median/p95 [run median range/p95 range] | RPC A/A Δmedian/Δp95 (even − odd) | check'];
let failed = false;
try {
  for (const scenario of cases) for (const mode of modes) {
    const results: Measurement[] = [];
    for (let trial = 1; trial <= trials; trial++) {
      const label = `${scenario}-${mode}-${trial}`;
      console.log(`RUN ${label}`);
      try {
        results.push(await run(browser, join(out, `${label}.jsonl`), scenario, mode));
      } catch (error) {
        table.push(`${label} | ERROR | ${String(error).split('\n')[0]} | FAIL`);
        console.error(error);
        failed = true;
        results.push({ lines: [], calls: [] });
      }
    }
    await writeFile(join(out, `${scenario}-${mode}-calls.json`), JSON.stringify(results.map(run => run.calls)));
    const timings: Metric[] = mode === 'frame' ? ['received', 'frame'] : ['applied'];
    const metrics: Metric[] = [...timings, 'duration', 'gap', ...counters, ...scenario === 'A' ? ['call' as const] : []];
    const rows = results.map(observations);
    for (const metric of metrics) {
      const values = rows.map(row => row[metric]);
      const verdict = timings.includes(metric) ? (values.every(row => row.length) ? 'PASS' : 'FAIL')
        : metric === 'caps' ? (values.every(row => row[0] === 0) ? 'PASS' : 'FAIL') : '—';
      failed ||= verdict === 'FAIL';
      table.push(`${scenario} ${mode} ${metric} | ${summary(values)} | ${split(values)} | ${verdict}`);
    }
  }
} finally {
  await browser.close();
}
const verdict = failed ? 'FAIL' : 'PASS';
table.push(`Duration: ${fmt((performance.now() - started) / 1000)} s`, verdict);
const report = table.join('\n') + '\n';
await writeFile(join(out, 'report.txt'), report);
process.stdout.write(report);
process.exitCode = verdict === 'PASS' ? 0 : 1;
}
