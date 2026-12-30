import { addAbortListener } from "node:events";
import { createConnection, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import {
  decodeFrame, encodeFrame, MAX_FRAME_BYTES, PRE_AUTH_BYTES,
  type ClientHello, type ErrorKind, type Reply, type Request, type ServerHello,
} from "./wire.ts";

declare const checkedPath: unique symbol;
type SocketPath = string & { [checkedPath]: true };

export function socketPath(path: string): SocketPath {
  const limit = process.platform === "linux" ? 107 : 103;
  if (typeof path !== "string" || !isAbsolute(path) || !path.isWellFormed() || path.includes("\0")
      || Buffer.byteLength(path) > limit) throw new Error("Invalid service host paths.");
  return path as SocketPath;
}

const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;

export function checkSignal(signal?: AbortSignal): void {
  if (signal === undefined) return;
  let cancelled: boolean;
  try { cancelled = aborted.call(signal); }
  catch { throw new Error("Invalid service abort signal."); }
  if (cancelled) throw new Error("Service operation cancelled.");
}

function rejection(kind: ErrorKind) {
  return new Error(`Service broker rejected the operation (${kind}).`);
}

const expected = { enroll: "enrolled", auth: "authenticated", ready: "ready", list_services: "services" } as const;
type RequestKey = keyof typeof expected;
type RequestBody = { [K in RequestKey]: Omit<Extract<Request, { type: K }>, "id"> };
type Response<K extends RequestKey> = Extract<Reply, { type: (typeof expected)[K] }>;
type Phase = "hello" | "welcomed" | "enrolled" | "authenticated";
type Exchange = {
  fragment?: { buffer: Buffer; length: number };
  receive(line: Buffer): void;
  reject(error: Error): void;
};

export class ToolsSocket {
  #socket: Socket;
  #helloDeadline = performance.now() + 5000;
  #stop = new AbortController();
  #exchange?: Exchange;
  #phase: Phase = "hello";
  #next = 1;
  readonly signal = this.#stop.signal;
  readonly closed: Promise<void>;

  constructor(path: SocketPath) {
    try { this.#socket = createConnection({ path }); }
    catch { throw new Error("Cannot open the service broker connection."); }
    this.closed = new Promise(resolve => this.#socket.once("close", resolve));
    const disconnected = () => this.#fail(new Error("Service broker disconnected."));
    this.#socket.on("error", disconnected);
    this.#socket.on("end", disconnected);
    this.#socket.on("close", disconnected);
    this.#socket.on("data", (chunk: Buffer) => this.#receive(chunk));
  }

  #fail(error: Error) {
    if (this.signal.aborted) return;
    this.#exchange?.reject(error);
    this.#exchange = undefined;
    this.#socket.destroy();
    this.#stop.abort(error);
  }

  close(): Promise<void> {
    this.#fail(new Error("Service connection closed."));
    return this.closed;
  }

  #receive(chunk: Buffer) {
    if (this.signal.aborted) return;
    try {
      const exchange = this.#exchange;
      if (!exchange) throw new Error();
      const limit = this.#phase === "authenticated" ? MAX_FRAME_BYTES : PRE_AUTH_BYTES;
      const fragment = exchange.fragment;
      const offset = fragment?.length ?? 0;
      const length = offset + chunk.length;
      if (length > limit) throw new Error();
      const complete = chunk.at(-1) === 10;
      if (!complete && (length === limit || chunk.includes(10))) throw new Error();
      if (complete && !fragment) {
        exchange.receive(chunk);
        return;
      }
      let buffer = fragment?.buffer;
      if (!buffer || length > buffer.length) {
        buffer = Buffer.allocUnsafe(Math.min(limit, Math.max(length, (buffer?.length ?? 512) * 2)));
        fragment?.buffer.copy(buffer, 0, 0, offset);
      }
      chunk.copy(buffer, offset);
      if (complete) {
        exchange.fragment = undefined;
        exchange.receive(buffer.subarray(0, length));
      } else exchange.fragment = { buffer, length };
    } catch { this.#fail(new Error("Invalid service broker response.")); }
  }

  #check(signal?: AbortSignal) {
    this.signal.throwIfAborted();
    checkSignal(signal);
    if (this.#exchange) throw new Error("Service connection is busy.");
  }

  #deadline(deadline: number) {
    if (performance.now() >= deadline) {
      this.#fail(new Error("Service broker operation timed out."));
      this.signal.throwIfAborted();
    }
  }

  async #send<T>(line: Uint8Array, decode: (line: Buffer) => T, deadline: number, signal?: AbortSignal): Promise<T> {
    this.#deadline(deadline);
    const result = Promise.withResolvers<T>();
    let reply: { value: T } | undefined;
    let flushed = false;
    const complete = () => {
      if (performance.now() >= deadline) {
        this.#fail(new Error("Service broker operation timed out."));
      } else if (flushed && reply) {
        this.#exchange = undefined;
        result.resolve(reply.value);
      }
    };
    using abort = signal && addAbortListener(signal, () => this.#fail(new Error("Service operation cancelled.")));
    this.#exchange = {
      reject: result.reject,
      receive(bytes) {
        if (reply) throw new Error();
        reply = { value: decode(bytes) };
        complete();
      },
    };
    const timer = setTimeout(() => this.#fail(new Error("Service broker operation timed out.")), deadline - performance.now());
    try {
      try {
        this.#socket.write(line, error => {
          if (this.signal.aborted) return;
          if (error) this.#fail(new Error("Cannot write to the service broker."));
          else { flushed = true; complete(); }
        });
      } catch { this.#fail(new Error("Cannot write to the service broker.")); }
      return await result.promise;
    } finally { clearTimeout(timer); }
  }

  async hello(hello: ClientHello): Promise<Extract<ServerHello, { type: "welcome" }>> {
    this.#check();
    if (this.#phase !== "hello") throw new Error("Invalid service connection phase.");
    const reply = await this.#send(encodeFrame("clientHello", hello), bytes => decodeFrame("serverHello", bytes), this.#helloDeadline);
    if (reply.type === "refused") throw rejection(reply.kind);
    this.#phase = "welcomed";
    return reply;
  }

  async request<K extends RequestKey>(request: RequestBody[K] & { type: K }, signal?: AbortSignal): Promise<Response<K>> {
    this.#check(signal);
    const type = request.type;
    const allowed = type === "enroll" ? this.#phase === "welcomed"
      : type === "auth" ? this.#phase === "welcomed" || this.#phase === "enrolled"
      : this.#phase === "authenticated";
    if (!allowed) throw new Error("Invalid service connection phase.");
    const deadline = performance.now() + 10_000;
    if (this.#next > 0xffff_ffff) {
      this.#fail(new Error("Service request IDs exhausted."));
      this.signal.throwIfAborted();
    }
    const id = this.#next++;
    const limit = this.#phase === "authenticated" ? "established" : "pre_auth";
    const reply = await this.#send(encodeFrame("request", { ...request, id } as Request, limit), bytes => {
      const reply = decodeFrame("reply", bytes, limit);
      if (reply.id !== id || (reply.type !== "error" && reply.type !== expected[type])) throw new Error();
      return reply;
    }, deadline, signal);
    if (reply.type === "error") throw rejection(reply.kind);
    if (reply.type === "enrolled" || reply.type === "authenticated") this.#phase = reply.type;
    return reply as Response<K>;
  }
}
