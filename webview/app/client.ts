declare const __APP_BUILD__: string;

const MAX_STREAMS = 4;
let active = 0;

export class RpcError extends Error {
  readonly cause: { type: "server"; data?: unknown } | { type: "transport"; status?: number } | { type: "reload" };

  constructor(message: string, cause: RpcError["cause"]) {
    super(message, { cause });
    this.cause = cause;
  }
}

function splitSignal(args: unknown[]) {
  const last = args.at(-1);
  return last instanceof AbortSignal ? args.pop() as AbortSignal : undefined;
}

function path(module: string, name: string) {
  return `/@rpc/${module.split("/").map(encodeURIComponent).join("/")}/${encodeURIComponent(name)}`;
}

function serverError({ message, data }: { message: string; data?: unknown }) {
  return new RpcError(message, { type: "server", data });
}

function reloadError() {
  return new RpcError("App build changed", { type: "reload" });
}

export function call(module: string, name: string): (...args: unknown[]) => Promise<unknown> {
  return async (...args) => {
    const signal = splitSignal(args);
    const body = JSON.stringify(args);
    if (new TextEncoder().encode(body).length > 1024 * 1024) {
      throw new RpcError("RPC body exceeds 1 MiB", { type: "transport" });
    }
    try {
      const response = await fetch(path(module, name), {
        method: "POST", headers: { "Content-Type": "application/json", "X-App-Build": __APP_BUILD__ }, body, signal,
      });
      switch (response.status) {
        case 200: return await response.json();
        case 204: return undefined;
        case 500: throw serverError(await response.json());
        case 409:
          if ((await response.json()).reload === true) {
            location.reload();
            throw reloadError();
          }
      }
      throw new RpcError("RPC request failed", { type: "transport", status: response.status });
    } catch (error) {
      if (error instanceof RpcError) throw error;
      throw new RpcError("RPC request failed", { type: "transport" });
    }
  };
}

export function stream(module: string, name: string): (...args: unknown[]) => AsyncIterable<unknown> {
  return (...args) => {
    const signal = splitSignal(args);
    return {
      [Symbol.asyncIterator]() {
        let source: EventSource | undefined;
        let done = false;
        let failure: RpcError | undefined;
        const records: unknown[] = [];
        const readers: { resolve(result: IteratorResult<unknown>): void; reject(error: RpcError): void }[] = [];
        function close(error?: RpcError) {
          if (done) return;
          done = true;
          failure = error;
          if (source) {
            source.close();
            active--;
          }
          signal?.removeEventListener("abort", cancel);
          for (const { resolve, reject } of readers.splice(0)) {
            if (error) reject(error);
            else resolve({ done: true, value: undefined });
          }
        }
        function cancel() {
          records.length = 0;
          close();
        }
        return {
          next(): Promise<IteratorResult<unknown>> {
            if (!source && !done) {
              if (signal?.aborted) cancel();
              else {
                const url = `${path(module, name)}?a=${encodeURIComponent(JSON.stringify(args))}&b=${encodeURIComponent(__APP_BUILD__)}`;
                if (url.length > 8192 || active >= MAX_STREAMS) {
                  close(new RpcError(url.length > 8192 ? "RPC target exceeds 8 KiB" : "Too many RPC streams", { type: "transport" }));
                } else {
                  source = new EventSource(url);
                  active++;
                  signal?.addEventListener("abort", cancel, { once: true });
                  source.onmessage = ({ data }) => {
                    if (done) return;
                    let value: unknown;
                    try { value = JSON.parse(data); }
                    catch { close(new RpcError("Invalid RPC event", { type: "transport" })); return; }
                    const reader = readers.shift();
                    if (reader) reader.resolve({ done: false, value });
                    else records.push(value);
                  };
                  source.addEventListener("end", () => close());
                  source.addEventListener("fail", ({ data }: MessageEvent<string>) => {
                    try { close(serverError(JSON.parse(data))); }
                    catch { close(new RpcError("Invalid RPC failure", { type: "transport" })); }
                  });
                  source.addEventListener("reload", () => {
                    if (done) return;
                    close(reloadError());
                    location.reload();
                  });
                  source.onerror = () => close(new RpcError("RPC stream closed", { type: "transport" }));
                }
              }
            }
            if (records.length) return Promise.resolve({ done: false, value: records.shift() });
            if (failure) return Promise.reject(failure);
            if (done) return Promise.resolve({ done: true, value: undefined });
            return new Promise((resolve, reject) => readers.push({ resolve, reject }));
          },
          async return(): Promise<IteratorResult<unknown>> {
            cancel();
            return { done: true, value: undefined };
          },
        };
      },
    };
  };
}
