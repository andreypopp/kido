import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, type AssistantMessage, type AssistantMessageEventStream, type Model, type SimpleStreamOptions, type StopReason, type ToolCall, type Usage } from '@earendil-works/pi-ai';
import { createProvider } from '@earendil-works/pi-ai/models';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage, type ConversationView, type EntryDraft, type InputEntry, type RunFailureReason, type TaskId } from '@earendil-works/pi-durable';
import { sessionEntry } from './extension/entries.ts';
import type { SessionEvent, StoredEntry } from './koa-contract.ts';
import { liveEvents, settledEvent } from './koa-live.ts';
import { gate, noPlugins, prompt, sessionFixture } from './koa-session-fixture.ts';
import { contentText } from './text.ts';

const ctx = BACKGROUND_CONTEXT;
type Content = AssistantMessage['content'];
type Step = { content: Content; grows?: { json: string; args: ToolCall['arguments'] }[]; stop?: StopReason; error?: string; hold?: 'answer' | 'text'; usage?: Partial<Usage> };
type Work = { update(text: string, details: { n: number }): Promise<void>; until(gate: string): Promise<void> };
type Tool = { name: string; run(work: Work): Promise<string> };
type Side = {
  events: AgentSessionEvent[] | SessionEvent[]; dropped: Set<string>;
  submit(text: string, mode?: 'steer' | 'followUp'): Promise<void>; note(text: string): Promise<void>; abort(): Promise<void>; compact(): Promise<void>;
  open(gate: string): void; until(what: (event: AgentSessionEvent | SessionEvent) => boolean, count?: number): Promise<void>;
};
type Case = { steps: Step[]; tools?: Tool[]; retries?: number; play(side: Side): Promise<void>; durable?(pi: string[]): string[] };

const text = (value: string): Content[number] => ({ type: 'text', text: value });
const call = (id: string, name: string): Content[number] => ({ type: 'toolCall', id, name, arguments: { path: `/tmp/${id}`, deep: { list: [1, 'two'] } } });
const settled = (event: { type: string }) => event.type === 'agent_settled';

function gates() {
  const open = new Set<string>(), waiting = new Map<string, () => void>();
  return {
    open(gate: string) { open.add(gate); waiting.get(gate)?.(); },
    wait: (gate: string) => open.has(gate) ? Promise.resolve() : new Promise<void>(resolve => waiting.set(gate, resolve)),
  };
}

function script(steps: Step[], wait: (gate: string) => Promise<void>) {
  let next = 0;
  const stream = (model: Model<string>, _context: unknown, options?: SimpleStreamOptions): AssistantMessageEventStream => {
    const out = createAssistantMessageEventStream(), step = steps[next++], signal = options?.signal;
    const usage: Usage = { input: next * 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: next * 10 + 5, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: next }, ...step?.usage };
    const base: AssistantMessage = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, usage, stopReason: 'pending', timestamp: Date.now() };
    const partial = (content: Content): AssistantMessage => structuredClone({ ...base, content });
    const fail = (content: Content, stopReason: 'error' | 'aborted', errorMessage: string) => { out.push({ type: 'error', reason: stopReason, error: { ...partial(content), stopReason, errorMessage } }); out.end(); };
    const cut = async (gate: string) => { await Promise.race([wait(gate), new Promise<void>(resolve => { if (signal?.aborted) resolve(); else signal?.addEventListener('abort', () => resolve(), { once: true }); })]); return !!signal?.aborted; };
    void (async () => {
      if (!step) return fail([], 'error', 'The script has no more steps');
      if (signal?.aborted || step.hold === 'answer' && await cut('answer')) return fail([], 'aborted', 'Request was aborted');
      out.push({ type: 'start', partial: partial([]) });
      const done: Content = [];
      for (const [contentIndex, block] of step.content.entries()) {
        const at = (shown: Content[number]) => ({ contentIndex, partial: partial([...done, shown]) });
        if (block.type === 'toolCall') {
          out.push({ type: 'toolcall_start', ...at({ ...block, arguments: {} }) });
          for (const [n, { json, args }] of (step.grows ?? []).entries()) {
            const shown = { ...block, arguments: args };
            out.push({ type: 'toolcall_delta', delta: json, ...at(shown) });
            if (await cut(`arguments ${n}`)) return fail(at(shown).partial.content, 'aborted', 'Request was aborted');
          }
          out.push({ type: 'toolcall_delta', delta: JSON.stringify(block.arguments), ...at(block) });
          out.push({ type: 'toolcall_end', toolCall: block, ...at(block) });
        } else {
          const full = block.type === 'text' ? block.text : block.thinking, half = full.slice(0, 3);
          const show = (value: string) => at(block.type === 'text' ? { type: 'text', text: value } : { type: 'thinking', thinking: value });
          out.push({ type: `${block.type}_start`, ...show('') });
          out.push({ type: `${block.type}_delta`, delta: half, ...show(half) });
          if (step.hold === 'text' && await cut('text')) return fail(show(half).partial.content, 'aborted', 'Request was aborted');
          out.push({ type: `${block.type}_delta`, delta: full.slice(3), ...show(full) });
          if (step.error !== undefined && contentIndex === step.content.length - 1) return fail(show(full).partial.content, 'error', step.error);
          out.push({ type: `${block.type}_end`, content: full, ...show(full) });
        }
        done.push(block);
      }
      if (step.error !== undefined) return fail(done, 'error', step.error);
      const reason = step.stop ?? (done.some(block => block.type === 'toolCall') ? 'toolUse' : 'stop');
      if (reason === 'stop' || reason === 'toolUse' || reason === 'length') out.push({ type: 'done', reason, message: { ...partial(done), stopReason: reason } });
      out.end();
    })();
    return out;
  };
  return createProvider({
    id: 'script', auth: { apiKey: { name: 'script', resolve: async () => ({ auth: { apiKey: 'none' } }) } }, api: { stream, streamSimple: stream },
    models: [{ id: 'one', name: 'one', api: 'script', provider: 'script', baseUrl: 'http://localhost:0', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 1000 }],
  });
}

async function models(dir: string, item: Case, wait: (gate: string) => Promise<void>) {
  const runtime = await ModelRuntime.create({ authPath: `${dir}/auth.json`, modelsPath: `${dir}/models.json` });
  runtime.registerNativeProvider(script(item.steps, wait));
  return runtime;
}

function recorder<E extends AgentSessionEvent | SessionEvent>() {
  const events: E[] = [], waiting = new Set<() => void>();
  return {
    events, push(event: E) { events.push(structuredClone(event)); for (const check of waiting) check(); },
    until: (what: (event: AgentSessionEvent | SessionEvent) => boolean, count = 1) => new Promise<void>(resolve => {
      const check = () => { if (events.filter(what).length >= count) { waiting.delete(check); resolve(); } };
      waiting.add(check); check();
    }),
  };
}

const shows = (value: string) => (event: AgentSessionEvent | SessionEvent) => event.type === 'tool_execution_update' && JSON.stringify(event.partialResult.content).includes(value);

async function onPi(t: TestContext, item: Case, compacts = false): Promise<Side> {
  const dir = await mkdtemp('/tmp/koa-live-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { events, push, until } = recorder<AgentSessionEvent>(), { open, wait } = gates();
  const modelRuntime = await models(dir, item, wait), model = modelRuntime.getModel('script', 'one');
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: compacts, keepRecentTokens: 1 }, retry: { enabled: true, maxRetries: item.retries ?? 0, baseDelayMs: 1 } });
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true, extensionFactories: [pi => {
    for (const { name, run } of item.tools ?? []) pi.registerTool({ name, label: name, description: name, parameters: { type: 'object', properties: {} }, execute: async (_id, _args, signal, onUpdate) => ({
      content: [{ type: 'text', text: await run({ update: async (value, details) => { onUpdate?.({ content: [{ type: 'text', text: value }], details }); await until(shows(value)); }, until: gate => Promise.race([wait(gate), aborted(signal)]) }) }], details: { name },
    }) });
  }] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, model, modelRuntime, tools: (item.tools ?? []).map(({ name }) => name), sessionManager: SessionManager.inMemory(dir), settingsManager, resourceLoader });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: 'rpc' });
  session.subscribe(push);
  return {
    events, until, open, dropped: new Set(['turn_start', 'agent_end', 'queue_update', 'entry_appended', 'auto_retry_start', 'auto_retry_end']),
    submit: async (value, mode) => { const run = session.prompt(value, mode && { streamingBehavior: mode }); if (mode) await run; },
    note: async value => { void session.sendCustomMessage({ customType: 'note', content: [{ type: 'text', text: value }], display: false, details: { from: 'test' } }, { triggerTurn: true }); },
    abort: () => session.abort(), compact: async () => { await session.compact(); },
  };
}

const aborted = (signal: AbortSignal | undefined) => new Promise<void>((_, reject) => {
  const stop = () => reject(Error('Operation aborted'));
  if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
});

async function onDurable(t: TestContext, item: Case): Promise<Side & { views: ConversationView[]; write(entry: InputEntry & Pick<EntryDraft, 'model'>): Promise<void> }> {
  const dir = await mkdtemp('/tmp/koa-live-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { events, push, until } = recorder<SessionEvent>(), { open, wait } = gates();
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'work', tools: (item.tools ?? []).map(({ name, run }) => defineTool({
    name, description: name, parameters: { type: 'object', properties: {} },
    execute: async (_args, api, context) => {
      let shown = '';
      return { details: { name }, output: [{ type: 'text', text: await run({
        update: async (value, details) => { const kept = api.details(details, context); api.output(value.slice(shown.length)); shown = value; await kept; await until(shows(value)); },
        until: gate => Promise.race([wait(gate), aborted(context.abortSignal)]),
      }) }] };
    },
  })) }));
  const reports: unknown[] = [];
  const harness = await Harness.open(new MemoryStorage(), {
    models: await models(dir, item, wait), registry, onReport: report => reports.push(report.error),
    settings: { compaction: { enabled: false, keepRecentTokens: 1 }, retry: { maxRetries: item.retries ?? 0, baseDelayMs: 1 }, progress: { partialIntervalMs: 0, outputIntervalMs: 0 } },
  }, ctx);
  t.after(async () => { await harness.close(ctx); assert.deepEqual(reports, []); assert.ok(paired.every(Boolean)); });
  const root = await harness.root(ctx, { agent: { model: { provider: 'script', modelId: 'one' } } });
  const live = liveEvents(sessionEntry), paired: boolean[] = [], views: ConversationView[] = [];
  let ended: object | undefined;
  const { value } = await harness.observeConversation(root.id, { advance: next => { if (next.kind !== 'value') return; views.push(next.value); for (const event of live.advance(next.value)) {
    if (event.type === 'message_end') ended = event.message;
    if (event.type === 'entry') { paired.push(event.live === ended); ended = undefined; }
    push(event);
  } }, end: () => {} }, ctx);
  assert.deepEqual(live.start(value), []);
  const submit = async (content: string, whenBusy?: 'steer' | 'followUp', entry?: InputEntry) => { await root.submit({ type: 'input', content: [{ type: 'text', text: content }], ...(whenBusy ? { whenBusy } : {}), ...(entry ? { entry } : {}) }, ctx); };
  return {
    events, views, until, open, dropped: new Set(), submit, write: async entry => { await (await root.submit({ type: 'write', entry }, ctx)).wait(ctx); }, note: value => submit(value, undefined, { kind: 'koa.custom', data: { at: 1, id: 'note', customType: 'note', display: false, details: { from: 'test' } } }),
    abort: async () => { await root.abort(ctx); }, compact: async () => { await harness.waitForTask(await root.compact(undefined, ctx), ctx); },
  };
}

function inputOf(entry: StoredEntry) {
  if (entry.type === 'custom_message') return { role: 'custom' as const, ...entry };
  return entry.type === 'message' && (entry.message.role === 'user' || entry.message.role === 'system') ? entry.message : undefined;
}

// User and custom messages come only as entries; pi's system messages have no event.
function lines({ events, dropped }: Pick<Side, 'events' | 'dropped'>): string[] {
  const out: string[] = [];
  let delta: { key: string; text: string } | undefined;
  const flush = () => { if (delta) out.push(`${delta.key} ${JSON.stringify(delta.text)}`); delta = undefined; };
  for (const event of events) {
    if (dropped.has(event.type)) continue;
    const input = event.type === 'entry' ? inputOf(event.entry) : (event.type === 'message_start' || event.type === 'message_end') && event.message.role !== 'assistant' && event.message.role !== 'toolResult' ? event.message : undefined;
    if (input) flush();
    if (input && event.type !== 'message_start' && (input.role === 'user' || input.role === 'custom')) out.push(`input ${input.role} ${JSON.stringify(input.content)}${input.role === 'custom' ? ` ${input.customType} ${input.display} ${JSON.stringify(input.details)}` : ''}`);
    if (input || event.type === 'entry') continue;
    if (event.type === 'message_update') {
      const part = event.assistantMessageEvent;
      if (!('contentIndex' in part)) throw Error(`A ${part.type} is not an update`);
      const key = `  ${part.type} ${part.contentIndex}`;
      if ('delta' in part) { if (delta?.key !== key) flush(); delta = { key, text: (delta?.text ?? '') + part.delta }; continue; }
      flush();
      out.push(key + ('content' in part ? ` ${JSON.stringify(part.content)}` : 'toolCall' in part ? ` ${JSON.stringify(part.toolCall)}` : ''));
      continue;
    }
    flush();
    // Output and details are two channels in durable, so adjacent updates of one call are one.
    if (event.type === 'tool_execution_update' && out.at(-1)?.startsWith(`tool_execution_update {"args"`) && out.at(-1)?.includes(`"toolCallId":"${event.toolCallId}"`)) out.pop();
    const { type, ...rest } = event;
    if ('failure' in rest) delete rest.failure;
    out.push(`${type} ${JSON.stringify(rest, (key, value) => key === 'timestamp' || key === 'durationMs' || key === 'details' && !Object.keys(value ?? {}).length ? undefined
      : key === 'result' && type === 'compaction_end' ? !!value
      : key === 'message' && type === 'message_start' && value.role === 'assistant' ? { role: value.role, model: value.model } : value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1)) : value)}`);
  }
  flush();
  return out;
}

const half = (event: AgentSessionEvent | SessionEvent) => event.type === 'message_update' && 'delta' in event.assistantMessageEvent;
const ended = (event: { type: string }) => event.type === 'tool_execution_end';
const works = (name: string, ...values: string[]): Tool => ({ name, async run(work) { let shown = ''; for (const [n, value] of values.entries()) await work.update(shown += value, { n }); await work.until(name); return `${name} is done`; } });
const once = (...steps: Step[]): Case => ({ steps, async play(side) { await side.submit('Hello'); await side.until(settled); } });

const cases: Record<string, Case> = {
  'a text answer': once({ content: [text('First answer')] }),
  'thinking and text': once({ content: [{ type: 'thinking', thinking: 'Let me think' }, text('Second answer')] }),
  'an answer cut at the token limit': once({ content: [text('A long ans')], stop: 'length' }),
  'two parallel tools, the second ends first': {
    steps: [{ content: [text('I run both'), call('a', 'slow'), call('b', 'fast')] }, { content: [text('Both ran')] }], tools: [works('slow', 'one ', 'two'), works('fast')],
    async play(side) { await side.submit('Go'); await side.until(shows('one two')); side.open('fast'); await side.until(ended); side.open('slow'); await side.until(settled); },
    // A result is stored when its tool ends, and its message comes with its entry; pi sends the messages at the end of the round, in call order.
    durable(pi) {
      const at = pi.findIndex(line => line.startsWith('message_start') && line.includes('"toolCallId":"b"')), messages = pi.splice(at, 2);
      pi.splice(pi.findIndex(line => line.startsWith('tool_execution_end') && line.includes('"toolCallId":"b"')) + 1, 0, ...messages);
      return pi;
    },
  },
  'a tool that fails': { ...once({ content: [call('a', 'bad')] }, { content: [text('It failed')] }), tools: [{ name: 'bad', async run() { throw Error('It is broken'); } }] },
  'an unknown tool': { ...once({ content: [call('a', 'nothing')] }, { content: [text('No such tool')] }), durable: pi => pi.map(line => line.replace('Tool nothing not found', 'Tool nothing is not available')) },
  'a steer in a tool round': {
    steps: [{ content: [call('a', 'slow')] }, { content: [text('I turn')] }], tools: [works('slow', 'busy')],
    async play(side) { await side.submit('Go'); await side.until(shows('busy')); await side.submit('Turn', 'steer'); side.open('slow'); await side.until(settled); },
  },
  'a follow-up': {
    steps: [{ content: [text('First answer')], hold: 'text' }, { content: [text('Second answer')] }],
    async play(side) { await side.submit('Go'); await side.until(half); await side.submit('And then', 'followUp'); side.open('text'); await side.until(settled); },
  },
  'a hidden custom input': { steps: [{ content: [text('Noted')] }], async play(side) { await side.note('A note'); await side.until(settled); } },
  'an abort in a stream': {
    steps: [{ content: [text('First answer')], hold: 'text' }], async play(side) { await side.submit('Go'); await side.until(half); await side.abort(); await side.until(settled); },
    // Durable stores the partial that it has, not the provider's last message.
    durable: pi => pi.map(line => line.includes('"stopReason":"aborted"') ? line.replace('"errorMessage":"Request was aborted",', '').replace('"thinkingLevel":"off",', '') : line),
  },
  'an abort in a tool': {
    steps: [{ content: [call('a', 'slow')] }], tools: [works('slow', 'busy')], async play(side) { await side.submit('Go'); await side.until(shows('busy')); await side.abort(); await side.until(settled); },
    // Durable keeps the output so far with its own text, and sends no request after the abort; pi adds an empty aborted answer.
    durable: pi => [...pi.slice(0, -4), ...pi.slice(-1)].map(line => line.replace('{"text":"Operation aborted","type":"text"}', '{"text":"busy","type":"text"},{"text":"Tool slow was aborted","type":"text"}')
      .replace(/(was aborted","type":"text"}\])/, '$1,"details":{"n":0}')),
  },
  'an error and a retry': { ...once({ content: [], error: 'overloaded_error' }, { content: [text('At last')] }), retries: 2 },
  'retries that run out': { ...once({ content: [text('Par')], error: 'overloaded_error' }, { content: [], error: 'overloaded_error' }), retries: 1 },
  'a manual compaction': {
    steps: [{ content: [text('First answer')] }, { content: [text('Second answer')] }, { content: [text('summary')] }, { content: [text('summary of the split turn, only pi asks for it')] }],
    async play(side) { await side.submit('One'); await side.until(settled); await side.submit('Two'); await side.until(settled, 2); await side.compact(); await side.until(event => event.type === 'compaction_end'); },
  },
};

for (const [name, item] of Object.entries(cases)) test(`pi and durable give the same events: ${name}`, { timeout: 10_000 }, async t => {
  const pi = await onPi(t, item), durable = await onDurable(t, item);
  await item.play(pi); await item.play(durable);
  assert.deepEqual(lines(durable), item.durable?.(lines(pi)) ?? lines(pi));
});

test('pi and koa\'s session give the same events: an answer with a tool call cut at the token limit', { timeout: 10_000 }, async t => {
  const steps: Step[] = [{ content: [text('I run it'), call('a', 'work')], stop: 'length' }, { content: [text('I was cut')] }], item: Case = { steps, tools: [works('work')], play: async side => { await side.submit('Go'); await side.until(settled); } };
  const pi = await onPi(t, item), dir = await mkdtemp('/tmp/koa-live-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await item.play(pi);
  const runtime = await models(dir, item, async () => {});
  const work = defineTool({ name: 'work', description: 'work', parameters: { type: 'object', properties: {} }, execute: async () => ({}) });
  const { session, events, until } = await sessionFixture(t, { extensions: [defineExtension({ name: 'work', tools: [work] })], plan: { models: runtime, plugins: noPlugins(runtime), model: 'script/one' } });
  await session.submit(prompt('p', 'Go'));
  await until(settled);
  // The session stores a cut answer as one with tool calls and a mark.
  const cut = lines({ events, dropped: new Set() }).map(line => line.replace(/,?"diagnostics":\[[^\]]*\]/, ''));
  assert.deepEqual(cut, lines(pi).map(line => line.replace('"stopReason":"length"', '"stopReason":"toolUse"')));
});

test('pi and koa\'s session give the same events: a manual compaction with nothing to do', { timeout: 10_000 }, async t => {
  const pi = await onPi(t, { steps: [], play: async () => {} }), { session, events } = await sessionFixture(t);
  const errors = await Promise.all([pi, session].map(side => side.compact().then(() => '', (error: Error) => error.message)));
  assert.equal(errors[1], errors[0]);
  assert.match(errors[0], /^Nothing to compact/);
  assert.deepEqual(lines({ events, dropped: new Set() }), lines(pi));
});

test('pi and koa\'s session give the same events: an automatic compaction that fails between tool rounds', { timeout: 10_000 }, async t => {
  const steps: Step[] = [{ content: [call('a', 'work')], usage: { totalTokens: 190_000 } }, { content: [], error: 'bad request' }, { content: [text('It ran')] }], item: Case = { steps, tools: [{ name: 'work', run: async () => 'done' }], play: async side => { await side.submit('Go'); await side.until(settled); } };
  const pi = await onPi(t, item, true), dir = await mkdtemp('/tmp/koa-live-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await item.play(pi);
  const runtime = await models(dir, item, async () => {}), work = defineTool({ name: 'work', description: 'work', parameters: { type: 'object', properties: {} }, execute: async () => ({ details: { name: 'work' }, output: [{ type: 'text', text: 'done' }] }) });
  const { session, events, until } = await sessionFixture(t, { settings: { compaction: { keepRecentTokens: 1 }, retry: { enabled: false } }, extensions: [defineExtension({ name: 'work', tools: [work] })], plan: { models: runtime, plugins: noPlugins(runtime), model: 'script/one' } });
  await session.submit(prompt('p', 'Go'));
  await until(settled);
  // pi has a summary of its own for a turn that it splits.
  assert.deepEqual(lines({ events, dropped: new Set() }), lines(pi).map(line => line.replace('Turn prefix summarization', 'Summarization')));
});

test('a run that ends without an answer says why, except an abort or a reset', () => {
  const isTask = (id: number): id is TaskId => id > 0, task = 1;
  assert.ok(isTask(task));
  const end = (reason: RunFailureReason, detail?: string) => settledEvent({ runFailure: { taskId: task, inputs: [], reason, ...(detail === undefined ? {} : { detail }) } }, false);
  for (const reason of ['aborted', 'reset', 'nothing_to_answer'] as const) assert.deepEqual(end(reason, 'x'), { type: 'agent_settled', aborted: reason === 'aborted' });
  const text = (reason: RunFailureReason, detail?: string) => end(reason, detail).failure?.text;
  assert.deepEqual([text('model_error', 'overloaded'), text('no_model'), text('faulted', 'broken'), text('orphaned', 'missing_task'), text('restart_limit', 'x'), text('turn_limit', '3 turns'), text('turn_limit')], [
    'overloaded', 'No model is available', 'The run stopped at an internal error: broken', 'This version of koa cannot continue the run (missing_task)', 'koa stopped too often in this step of the run', 'The run reached its limit of 3 turns', 'The run reached its limit',
  ]);
});

test('the entry of an abort without an answer gives only its entry', { timeout: 10_000 }, async t => {
  const item = cases['an abort in a tool'], side = await onDurable(t, item);
  await item.play(side);
  const before = side.events.length;
  await side.write({ kind: 'koa.aborted', data: { at: 1 } });
  assert.deepEqual(side.events.slice(before).map(event => event.type === 'entry' && event.entry.type === 'message' && event.entry.message.role === 'assistant' ? `entry ${event.entry.message.stopReason}` : event.type), ['entry aborted']);
});

test('a custom message that asks for no answer starts no run', { timeout: 10_000 }, async t => {
  const item = cases['an abort in a tool'], side = await onDurable(t, { ...item, steps: [...item.steps, { content: [text('Done')] }] });
  const mark = { kind: 'koa.custom', data: { at: 1, id: 'mark', customType: 'mark', display: true }, model: [{ role: 'user' as const, content: 'A mark', timestamp: 1 }] };
  await side.write(mark);
  assert.deepEqual(side.events.map(({ type }) => type), ['entry']);
  await side.submit('Go'); await side.until(shows('busy'));
  const written = side.write(mark);
  side.open('slow');
  await Promise.all([written, side.until(settled)]);
  assert.deepEqual(side.events.filter(({ type }) => type !== 'message_update' && type !== 'tool_execution_update').map(event => event.type === 'entry' ? `entry ${event.entry.type}` : event.type), [
    'entry custom_message', 'agent_start', 'entry message', 'entry message', 'message_start', 'message_end', 'entry message', 'tool_execution_start', 'tool_execution_end', 'message_start', 'message_end', 'entry message', 'turn_end',
    'entry custom_message', 'message_start', 'message_end', 'entry message', 'turn_end', 'agent_settled',
  ]);
});

test('a session that opens in a tool round continues it', { timeout: 10_000 }, async t => {
  const item = cases['two parallel tools, the second ends first'], side = await onDurable(t, item);
  await item.play(side);
  const at = side.views.findIndex(view => view.entries.at(-1)?.kind === 'pi.tool-result'), live = liveEvents(sessionEntry);
  const events = [...live.start(side.views[at]), ...side.views.slice(at + 1).flatMap(view => live.advance(view))];
  assert.deepEqual(events.filter(event => event.type !== 'message_update').map(event => 'toolCallId' in event ? `${event.type} ${event.toolCallId}` : event.type === 'turn_end' ? `turn_end ${event.toolResults.map(result => result.toolCallId)}` : event.type), [
    'agent_start', 'tool_execution_start a', 'tool_execution_update a', 'tool_execution_end a', 'message_start', 'message_end', 'entry', 'turn_end a,b',
    'message_start', 'message_end', 'entry', 'turn_end ', 'agent_settled',
  ]);
});

test('one view with a whole run in it gives each event of the run', { timeout: 10_000 }, async t => {
  const item = cases['a steer in a tool round'], side = await onDurable(t, item);
  await item.play(side);
  const live = liveEvents(sessionEntry), [first] = side.views, last = side.views[side.views.length - 1];
  live.start({ ...first, entries: [], docs: {} });
  const whole = lines({ ...side, events: live.advance(last) });
  assert.deepEqual(whole, lines(side).filter(line => !line.startsWith('tool_execution_update')));
});

test('the arguments of a tool call grow in the updates, and an abort stores the part that came', { timeout: 10_000 }, async t => {
  const dir = await mkdtemp('/tmp/koa-live-'), { open, wait } = gates();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const post: Content[number] = { type: 'toolCall', id: 'a', name: 'post_message', arguments: { topic: 'Work', message: 'A message that streams' } }, grows: NonNullable<Step['grows']> = [{ json: '{"topic":"Work",', args: { topic: 'Work' } }, { json: '"message":"A mess', args: { topic: 'Work', message: 'A mess' } }];
  const runtime = await models(dir, { steps: [{ content: [post], grows }], play: async () => {} }, wait);
  const { session, store, events, until } = await sessionFixture(t, { plan: { models: runtime, plugins: noPlugins(runtime), model: 'script/one' } });
  const shown = (event: SessionEvent) => event.type === 'message_update' && event.message.role === 'assistant' ? event.message.content.flatMap(block => block.type === 'toolCall' ? [block.arguments] : []) : [];
  await session.submit(prompt('p'));
  await until(event => shown(event).some(({ topic }) => topic === 'Work'));
  open('arguments 0');
  await until(event => shown(event).some(({ message }) => message === 'A mess'));
  await session.abort();
  await until(settled);
  const seen = events.flatMap(shown).filter(args => 'topic' in args).map(args => JSON.stringify(args));
  assert.deepEqual([...new Set(seen)], grows.map(({ args }) => JSON.stringify(args)));
  const answers = (await store.since(0)).flatMap(entry => entry.type === 'message' && entry.message.role === 'assistant' ? [entry.message] : []);
  assert.deepEqual(answers.map(({ stopReason, content }) => [stopReason, content.map(block => block.type === 'toolCall' && block.arguments)]), [['aborted', [grows[1].args]]]);
});

test('a hidden custom message during a manual compaction is stored at once and starts no run', { timeout: 10_000 }, async t => {
  const summary = gate(fauxAssistantMessage('the summary'));
  const { session, store, events, until, faux } = await sessionFixture(t, { settings: { compaction: { keepRecentTokens: 1 } }, replies: [fauxAssistantMessage('one'), fauxAssistantMessage('two')] });
  for (const id of ['p', 'q']) { const from = events.length; await session.submit(prompt(id)); await until(settled, from); }
  faux.setResponses([summary.reply]);
  const from = events.length, compacted = session.compact();
  await summary.entered;
  await session.append('koa.topic-notice', null, 'moved', false);
  const notices = async () => (await store.since(0)).flatMap(entry => entry.type === 'custom_message' ? [[entry.customType, contentText(entry.content), entry.display]] : []);
  assert.deepEqual(await notices(), [['koa.topic-notice', 'moved', false]]);
  assert.ok(!events.slice(from).some(({ type }) => type === 'compaction_end'));
  summary.open();
  await compacted;
  const end = await until(({ type }) => type === 'compaction_end', from);
  assert.ok(end.type === 'compaction_end' && end.result && !end.aborted && !end.errorMessage);
  assert.ok(!events.slice(from).some(({ type }) => type === 'agent_start'));
  assert.equal(faux.state.callCount, 3);
  assert.equal((await notices()).length, 1);
});

test('queued prompts keep their send order, and their time is the same after a reopen', { timeout: 10_000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const first = gate(fauxAssistantMessage('one'));
  const { session, store, events, until, reopen } = await sessionFixture(t, { replies: [first.reply, fauxAssistantMessage('two'), fauxAssistantMessage('three')] });
  const users = (entries: readonly StoredEntry[]) => entries.flatMap(entry => entry.type === 'message' && entry.message.role === 'user' ? [[contentText(entry.message.content), entry.message.timestamp - 1_000_000]] : []);
  await session.submit(prompt('p'));
  await first.entered;
  for (const [n, id] of ['q', 'r'].entries()) { t.mock.timers.setTime(1_000_100 + n * 100); await session.submit(prompt(id, id, { mode: 'steer' })); }
  assert.deepEqual(session.queued.map(({ id }) => id), ['q', 'r']);
  t.mock.timers.setTime(1_000_900);
  first.open();
  await until(event => settled(event) && !session.queued.length);
  const times = [['p', 0], ['q', 100], ['r', 200]];
  assert.deepEqual(users(events.flatMap(event => event.type === 'entry' ? [event.entry] : [])), times);
  assert.deepEqual(users(await store.since(0)), times);
  assert.deepEqual(users(await (await reopen()).store.since(0)), times);
});
