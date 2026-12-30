export async function interruptible<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  const scope = AbortSignal.any([signal]);
  scope.throwIfAborted();
  const abort = Promise.withResolvers<never>();
  const onAbort = () => abort.reject(scope.reason);
  scope.addEventListener("abort", onAbort, { once: true });
  try {
    const pending = Promise.resolve().then(() => {
      scope.throwIfAborted();
      return work();
    });
    return await Promise.race([pending, abort.promise]);
  } finally { scope.removeEventListener("abort", onAbort); }
}
