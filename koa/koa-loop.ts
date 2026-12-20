import { monitorEventLoopDelay } from 'node:perf_hooks';

export type LoopSample = { type: 'loop'; p50: number; p99: number; max: number };
const delay = monitorEventLoopDelay({ resolution: 10 });
const listeners = new Set<(sample: LoopSample) => void>();
let timer: ReturnType<typeof setInterval> | undefined;

export function watchLoop(publish: (sample: LoopSample) => void): () => void {
  listeners.add(publish);
  if (!timer) {
    delay.enable();
    timer = setInterval(() => {
      const sample: LoopSample = { type: 'loop', p50: delay.percentile(50) / 1e6, p99: delay.percentile(99) / 1e6, max: delay.max / 1e6 };
      delay.reset();
      for (const listener of listeners) listener(sample);
    }, 1000).unref();
  }
  return () => {
    listeners.delete(publish);
    if (!listeners.size) {
      clearInterval(timer);
      timer = undefined;
      delay.disable();
      delay.reset();
    }
  };
}
