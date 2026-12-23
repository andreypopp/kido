import timers from 'node:timers/promises';
import type { Init } from '../webview/app/app.ts';
import type { Generations } from './koa-contract.ts';

const DIALOG_POLL_MS = 200;
const CLOSE_MS = 10_000;

export function createGenerations({ generation }: Pick<Init, 'generation'>): Generations {
  let moving = false;
  return {
    start: id => generation.check(id),
    move(tree, id, { waitMs, signal }) {
      if (moving) throw new Error('A reload of this agent is in progress');
      moving = true;
      const cut = new AbortController();
      const hurry = AbortSignal.any([signal, cut.signal]);
      const pause = (ms: number) => timers.setTimeout(ms, undefined, { signal: hurry }).catch(() => {});
      const run = async (): Promise<'moved' | 'cancelled'> => {
        while (waitMs > 0 && !hurry.aborted && tree.dialogs().length) await pause(DIALOG_POLL_MS);
        if (signal.aborted) return 'cancelled';
        const drain = tree.drain();
        let go: () => void;
        try {
          await Promise.race([drain.safe, pause(waitMs)]);
          if (signal.aborted) { drain.release(); return 'cancelled'; }
          go = generation.prepare(id);
        } catch (error) { drain.release(); throw error; }
        const report = (reason: unknown) => { process.stderr.write(`koa reload: ${reason instanceof Error ? reason.message : reason}\n`); };
        const closed = new AbortController();
        await Promise.race([
          tree.close('reload').catch(report),
          timers.setTimeout(CLOSE_MS, undefined, { signal: closed.signal }).then(() => report('the agents did not close in 10 s'), () => {}),
        ]);
        closed.abort();
        go();
        return 'moved';
      };
      return { done: run().finally(() => { moving = false; cut.abort(); }), cut: () => cut.abort() };
    },
  };
}
