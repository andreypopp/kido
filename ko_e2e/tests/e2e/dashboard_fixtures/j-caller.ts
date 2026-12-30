import { rejects, strictEqual } from 'node:assert';
import { inspect } from 'node:util';
import { enrollAndConnect, tool, obj, str, type ClientOf } from 'ko:app/tools';
import type { Provider } from './provider.ts';
import { gate, mark } from '../j-gates.ts';

const tools = {
  identify: tool({
    description: 'Report the verified caller.', input: obj({}),
    output: obj({ id: str(), name: str() }),
    async run(_, ctx) { return ctx.caller; },
  }),
};
export type Caller = ClientOf<typeof tools>;

export async function main() {
  const service = await enrollAndConnect('caller');
  await service.register(tools);
  await service.ready();
  const caller = service.identity.id;
  const wait = (name: string) => gate(name, service.signal);
  const provider = service.client<Provider>('provider');
  void (async () => {
    await wait('probe');
    strictEqual((await service.search('provider')).length, 0);
    await rejects(service.describe('provider.route'), { kind: 'unavailable' });
    await rejects(service.call('provider.route', { caller }), { kind: 'unavailable' });
    mark('probe-done');

    await wait('exercise');
    const found = (await service.search('provider')).map(tool => tool.name).sort();
    strictEqual(found.join(','), 'provider.bad,provider.hold,provider.route');
    const contract = await service.describe('provider.route');
    strictEqual(contract.name, 'provider.route');
    strictEqual(contract.input.properties?.caller?.type, 'string');
    strictEqual(contract.output.properties?.rows?.type, 'integer');
    const first = await service.call('provider.route', { caller }) as { provider: string; caller: string; rows: number };
    strictEqual(first.provider, 'first-primary');
    strictEqual(first.caller, caller);
    strictEqual(first.rows, 0);
    await rejects(service.call('provider.route', { caller: 42 }), { kind: 'invalid' });
    await rejects(provider.bad(), error => {
      strictEqual((error as { kind?: string }).kind, 'unknown_outcome');
      strictEqual(inspect(error).includes('PRIVATE_RESULT'), false);
      return true;
    });
    await wait('bad-ran');

    const abort = new AbortController();
    const cancelled = rejects(service.call('provider.hold', { phase: 'cancel' }, { signal: abort.signal }),
      { kind: 'unknown_outcome' });
    void cancelled.catch(() => {});
    await wait('cancel');
    abort.abort();
    await cancelled;
    await wait('cancel-interrupted');
    strictEqual((await provider.route({ caller })).rows, 2);
    mark('cancel-done');

    await rejects(provider.hold({ phase: 'reload' }), { kind: 'unknown_outcome' });
    mark('reload-done');
    await wait('exercise-reloaded');
    const after = await provider.route({ caller });
    strictEqual(after.provider, 'second-replica');
    strictEqual(after.caller, caller);
    strictEqual(after.rows, 3);
    mark('done');
  })().catch(error => { if (!service.signal.aborted) mark('caller-error', inspect(error)); });
}
