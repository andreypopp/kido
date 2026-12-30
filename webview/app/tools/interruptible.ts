import { addAbortListener } from "node:events";

export async function interruptible<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const abort = Promise.withResolvers<never>();
  using listener = addAbortListener(signal, () => abort.reject(signal.reason));
  const pending = Promise.resolve().then(() => {
    signal.throwIfAborted();
    return work();
  });
  return await Promise.race([pending, abort.promise]);
}
