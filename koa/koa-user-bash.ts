import type { Bound } from './koa-contract.ts';
import type { BashOutcome } from './koa-jobs.ts';
import type { Sdk } from './koa-sdk.ts';

export type UserBashRun = { type: 'job'; run(): Promise<BashOutcome | undefined> } | { type: 'attached'; run(): Promise<BashOutcome> };

export async function chooseUserBash(plan: {
  userBash: Bound['userBash'] | undefined; execute: Sdk['executeBashWithOperations']; job(): Promise<BashOutcome | undefined>;
  command: string; excludeFromContext: boolean; cwd: string; signal: AbortSignal; onData(text: string): void;
}): Promise<UserBashRun> {
  const { command, excludeFromContext, cwd, signal, onData } = plan;
  const cancelled = Promise.withResolvers<undefined>(), cancel = () => cancelled.resolve(undefined);
  signal.addEventListener('abort', cancel, { once: true });
  const answer = await Promise.race([plan.userBash?.({ command, excludeFromContext, cwd }), cancelled.promise]).finally(() => signal.removeEventListener('abort', cancel));
  if (answer?.result) { const { result } = answer; return { type: 'attached', run: async () => result }; }
  if (signal.aborted) return { type: 'attached', run: async () => ({ output: '', exitCode: undefined, cancelled: true, truncated: false }) };
  if (answer?.operations) { const { operations } = answer; return { type: 'attached', run: () => plan.execute(command, cwd, operations, { signal, onChunk: onData }) }; }
  return { type: 'job', run: plan.job };
}
