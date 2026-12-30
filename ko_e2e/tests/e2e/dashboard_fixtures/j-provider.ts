import { strictEqual } from 'node:assert';
import { id, int, obj, service, str, tool, type RunningService } from 'ko:app/tools';
import type caller from './caller.ts';
import { gate, mark } from '../j-gates.ts';

const generation = 'first';
let self: RunningService;

const route = tool({
  description: 'Read progress and verify the caller.',
  input: obj({ caller: str({ minLength: 1 }) }),
  output: obj({ provider: str(), caller: str(), rows: int() }),
  async run({ caller: expected }, ctx) {
    strictEqual(ctx.caller.name, 'caller');
    strictEqual(ctx.caller.id, expected);
    const reverse = await ctx.client<typeof caller>('caller').identify();
    strictEqual(reverse.id, self.identity.id);
    strictEqual(reverse.name, self.identity.name);
    const { rows } = await self.execute<{ n: number }>('SELECT count(*) AS n FROM "provider.progress"');
    return { provider: generation, caller: expected, rows: rows[0]!.n };
  },
});
const bad = tool({
  description: 'Return an invalid result.', input: obj({}), output: int(),
  async run() {
    mark('bad-ran');
    return 'PRIVATE_RESULT' as unknown as number;
  },
});
const hold = tool({
  description: 'Record progress and wait for an interrupt.',
  input: obj({ phase: str() }), output: str(),
  async run({ phase }, ctx) {
    const interrupted = new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
    const record = async (label: string) => {
      const { rowCount } = await self.execute('INSERT INTO "provider.progress" (phase) VALUES (?)', [label]);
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
});

export default service('provider', {
  title: generation,
  tables: { progress: obj({ id: id('progress'), phase: str() }) },
  tools: { route, bad, hold },
  async start(service, signal) {
    self = service;
    await gate(`${generation}-ready`, signal);
  },
});
