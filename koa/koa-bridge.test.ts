import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, type AssistantMessageEventStream, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { createRuns } from './koa-bridge.ts';

function setup() {
  const runs = createRuns(), calls: { options: SimpleStreamOptions | undefined; stream: AssistantMessageEventStream }[] = [];
  const wrapped = runs.wrap((_model, _context, options) => {
    const stream = createAssistantMessageEventStream();
    calls.push({ options, stream });
    return stream;
  });
  const request = (sessionId: string | undefined, options: SimpleStreamOptions = {}) => {
    const phase = new AbortController();
    wrapped(fauxProvider().getModel(), JSON.parse('{"messages":[]}'), { ...options, ...(sessionId ? { sessionId } : {}), signal: phase.signal });
    const { options: seen, stream } = calls.at(-1) ?? assert.fail();
    return {
      phase, signal: seen?.signal,
      async finish() { stream.end(fauxAssistantMessage('done')); await stream.result(); await Promise.resolve(); },
    };
  };
  return { runs, request };
}

test('one signal lives over the rounds of a run and ends with the run', async () => {
  const { runs, request } = setup();
  const first = request('a');
  await first.finish();
  first.phase.abort();
  const second = request('a');
  assert.equal(second.signal, first.signal);
  assert.equal(second.signal?.aborted, false);
  runs.end('a');
  assert.equal(second.signal?.aborted, true);
  assert.equal(request('a').signal?.aborted, false);
});

test('an abort of a live stream passes, and the next request has a new signal', () => {
  const { request } = setup();
  const first = request('a'), other = request('b');
  first.phase.abort('stop');
  assert.equal(first.signal?.reason, 'stop');
  assert.equal(other.signal?.aborted, false);
  assert.equal(request('a').signal?.aborted, false);
});

test('a request with no session or no cache keeps its own signal', () => {
  const { request } = setup();
  for (const single of [request(undefined), request('a', { cacheRetention: 'none' })]) assert.equal(single.signal, single.phase.signal);
});
