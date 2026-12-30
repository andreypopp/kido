import { deepStrictEqual, strictEqual } from 'node:assert';
import { enrollAndConnect, tool, obj, str, int, type ClientOf } from 'ko:app/tools';
import type { Caller } from './caller.ts';
import { gate, mark } from '../j-gates.ts';

const generation = 'first';
const result = obj({ provider: str(), caller: str(), rows: int() });

function toolsFor(service: Awaited<ReturnType<typeof enrollAndConnect>>, replica: string) {
  return {
    route: tool({
      description: 'Read progress and verify the caller.',
      input: obj({ caller: str({ minLength: 1 }) }),
      output: result,
      async run({ caller }, ctx) {
        strictEqual(ctx.caller.name, 'caller');
        strictEqual(ctx.caller.id, caller);
        const reverse = await ctx.client<Caller>('caller').identify();
        strictEqual(reverse.id, service.identity.id);
        strictEqual(reverse.name, service.identity.name);
        const { rows } = await service.execute<{ n: number }>('SELECT count(*) AS n FROM "provider.progress"');
        return { provider: `${generation}-${replica}`, caller, rows: rows[0]!.n };
      },
    }),
    bad: tool({
      description: 'Return an invalid result.', input: obj({}), output: int(),
      async run() {
        mark('bad-ran');
        return 'PRIVATE_RESULT' as unknown as number;
      },
    }),
    hold: tool({
      description: 'Record progress and wait for an interrupt.',
      input: obj({ phase: str() }), output: str(),
      async run({ phase }, ctx) {
        const interrupted = new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
        const record = async (label: string) => {
          const { rowCount } = await service.execute(
            'INSERT INTO "provider.progress" (id, phase) VALUES (gen_random_uuid(), ?)', [label],
          );
          strictEqual(rowCount, 1);
        };
        await record(phase);
        mark(`${phase}-entered`);
        await interrupted;
        if (phase === 'cancel') {
          await record('after-interrupt');
          mark('cancel-interrupted');
        }
        return 'LATE_RESULT';
      },
    }),
  };
}

export type Provider = ClientOf<ReturnType<typeof toolsFor>>;

export async function main() {
  if (generation !== 'first') {
    mark('provider-offline');
    await gate('provider-reconnect', AbortSignal.timeout(5000));
  }
  const primary = await enrollAndConnect('provider', { title: generation });
  const replica = await enrollAndConnect('provider');
  deepStrictEqual(primary.identity, replica.identity);
  await primary.define('progress', obj({ id: str({ format: 'uuid' }), phase: str() }));
  await primary.register(toolsFor(primary, 'primary'));
  await replica.register({ route: toolsFor(replica, 'replica').route });
  void gate(`${generation}-ready`, primary.signal).then(() =>
    (generation === 'first' ? primary : replica).ready(),
  ).catch(error => { if (!primary.signal.aborted) mark('provider-error', String(error)); });
}
