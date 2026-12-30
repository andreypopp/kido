import { rejects, strictEqual } from 'node:assert';
import { inspect } from 'node:util';
import { obj, service, str, tool, type RunningService } from 'ko:app/tools';
import type provider from './provider.ts';
import { gate, mark } from '../j-gates.ts';

const identify = tool({
  description: 'Report the verified caller.', input: obj({}),
  output: obj({ id: str(), name: str() }),
  async run(_, ctx) { return ctx.caller; },
});

async function exercise(self: RunningService, signal: AbortSignal) {
  const caller = self.identity.id;
  const wait = (name: string) => gate(name, signal);
  const other = self.client<typeof provider>('provider');
  const probe = async () => {
    const found = (await self.search('PROVIDER')).map(tool => tool.name);
    strictEqual(found.join(','), 'provider.bad,provider.hold,provider.route');
    const contract = await self.describe('provider.route');
    strictEqual(contract.name, 'provider.route');
    strictEqual((contract.input as { properties?: { caller?: { type?: string } } }).properties?.caller?.type, 'string');
    strictEqual((contract.output as { properties?: { rows?: { type?: string } } }).properties?.rows?.type, 'integer');
    await rejects(self.call('provider.route', { caller }), { kind: 'unavailable' });
  };
  await wait('probe');
  await probe();
  mark('probe-done');

  await wait('exercise');
  const first = await self.call('provider.route', { caller }) as { provider: string; caller: string; rows: number };
  strictEqual(first.provider, 'first');
  strictEqual(first.caller, caller);
  strictEqual(first.rows, 0);
  await rejects(self.call('provider.route', { caller: 42 }), { kind: 'invalid' });
  await rejects(other.bad(), error => {
    strictEqual((error as { kind?: string }).kind, 'unknown_outcome');
    strictEqual(inspect(error).includes('PRIVATE_RESULT'), false);
    return true;
  });
  await wait('bad-ran');

  const abort = new AbortController();
  const cancelled = rejects(self.call('provider.hold', { phase: 'cancel' }, { signal: abort.signal }),
    { kind: 'unknown_outcome' });
  void cancelled.catch(() => {});
  await wait('cancel');
  abort.abort();
  await cancelled;
  await wait('cancel-interrupted');
  strictEqual((await other.route({ caller })).rows, 2);
  mark('cancel-done');

  await rejects(other.hold({ phase: 'reload' }), { kind: 'unknown_outcome' });
  mark('reload-done');
  await wait('probe-reloaded');
  await probe();
  mark('probe-reloaded-done');
  await wait('exercise-reloaded');
  const after = await other.route({ caller });
  strictEqual(after.provider, 'second');
  strictEqual(after.caller, caller);
  strictEqual(after.rows, 3);
  mark('done');
}

export default service('caller', {
  tools: { identify },
  start(self, signal) {
    void exercise(self, signal).catch(error => { if (!signal.aborted) mark('caller-error', inspect(error)); });
  },
});
