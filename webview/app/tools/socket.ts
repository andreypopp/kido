import { addAbortListener } from "node:events";
import { createConnection, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import {
  decodeFrame, encodeFrame, MAX_FRAME_BYTES, MAX_REQUEST_ID, PRE_AUTH_BYTES,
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
  let isAborted: boolean;
  try { isAborted = aborted.call(signal); }
  catch { throw new Error("Invalid service abort signal."); }
  if (isAborted) throw cancelled();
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
  received: boolean;
  receive(line: Buffer): void;
  reject(error: Error): void;
};

type Operation = "ready" | "list_services";
type Clock = { deadline: number; timer: ReturnType<typeof setTimeout> };
type Ticket = {
  type: Operation;
  caller?: PromiseWithResolvers<Reply>;
  original?: Clock;
  listener?: ReturnType<typeof addAbortListener>;
  id?: number;
  cancel?: Clock;
};
type Outgoing = { type: "operation"; ticket: Ticket }
  | { type: "cancel"; ticket: Ticket; target: number; clock: Clock };
const MAX_OPERATIONS = 32;
const REQUEST_MS = 10_000;

function cancelled() {
  return new Error("Service operation cancelled.");
}

function unknownOutcome() {
  return Object.assign(new Error("Service operation outcome is unknown."), { kind: "unknown_outcome" as const });
}

export class ToolsSocket {
  #socket: Socket;
  #helloDeadline = performance.now() + 5000;
  #stop = new AbortController();
  #exchange?: Exchange;
  #fragment?: { buffer: Buffer; length: number; idLimit: number };
  #tickets = new Set<Ticket>();
  #pending = new Map<number, Outgoing>();
  #queue: Outgoing[] = [];
  #blocked = false;
  #phase: Phase = "hello";
  #next = 1;
  readonly signal = this.#stop.signal;
  readonly closed: Promise<void>;

  constructor(path: SocketPath) {
    try { this.#socket = createConnection({ path }); }
    catch { throw new Error("Cannot open the service broker connection."); }
    const disconnected = () => this.#fail(new Error("Service broker disconnected."));
    const receive = (chunk: Buffer) => this.#receive(chunk);
    const drain = () => {
      this.#blocked = false;
      this.#pump();
    };
    this.#socket.on("error", disconnected);
    this.#socket.on("end", disconnected);
    this.#socket.on("data", receive);
    this.#socket.on("drain", drain);
    this.closed = new Promise(resolve => this.#socket.once("close", () => {
      this.#socket.off("error", disconnected).off("end", disconnected).off("data", receive).off("drain", drain);
      disconnected();
      resolve();
    }));
  }

  #fail(error: Error) {
    if (this.signal.aborted) return;
    this.#exchange?.reject(error);
    this.#exchange = undefined;
    this.#fragment = undefined;
    this.#queue.length = 0;
    this.#pending.clear();
    for (const ticket of this.#tickets) {
      this.#release(ticket);
      ticket.caller?.reject(ticket.type === "ready" && ticket.id !== undefined && ticket.original ? unknownOutcome() : error);
    }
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
      const established = this.#phase === "authenticated";
      if (established ? !this.#pending.size : !this.#exchange || this.#exchange.received) throw new Error();
      const limit = established ? MAX_FRAME_BYTES : PRE_AUTH_BYTES;
      for (let start = 0; start < chunk.length && !this.signal.aborted;) {
        const lf = chunk.indexOf(10, start);
        const end = lf === -1 ? chunk.length : lf + 1;
        if (!established && lf !== -1 && end !== chunk.length) throw new Error();
        if (established && !this.#pending.size) throw new Error();
        const part = chunk.subarray(start, end);
        const fragment = this.#fragment;
        const offset = fragment?.length ?? 0;
        const length = offset + part.length;
        if (length > limit || (lf === -1 && length === limit)) throw new Error();
        const idLimit = fragment?.idLimit ?? this.#next;
        if (!fragment && lf !== -1) this.#receiveLine(part, idLimit);
        else {
          let buffer = fragment?.buffer;
          if (!buffer || length > buffer.length) {
            buffer = Buffer.allocUnsafe(Math.min(limit, Math.max(length, (buffer?.length ?? 512) * 2)));
            fragment?.buffer.copy(buffer, 0, 0, offset);
          }
          part.copy(buffer, offset);
          if (lf === -1) this.#fragment = { buffer, length, idLimit };
          else {
            this.#fragment = undefined;
            this.#receiveLine(buffer.subarray(0, length), idLimit);
          }
        }
        start = end;
      }
    } catch { this.#fail(new Error("Invalid service broker response.")); }
  }

  #release(ticket: Ticket) {
    this.#tickets.delete(ticket);
    clearTimeout(ticket.original?.timer);
    clearTimeout(ticket.cancel?.timer);
    this.#detach(ticket);
  }

  #detach(ticket: Ticket) {
    ticket.listener?.[Symbol.dispose]();
    ticket.listener = undefined;
  }

  #clock(ticket: Ticket): Clock {
    return { deadline: performance.now() + REQUEST_MS, timer: setTimeout(() => this.#expire(ticket), REQUEST_MS) };
  }

  #expired(ticket: Ticket, now: number) {
    return now >= Math.min(ticket.original?.deadline ?? Infinity, ticket.cancel?.deadline ?? Infinity);
  }

  #expire(ticket: Ticket) {
    const error = new Error("Service broker operation timed out.");
    if (ticket.id !== undefined) this.#fail(error);
    else this.#drop(ticket, error);
  }

  #drop(ticket: Ticket, error: Error) {
    this.#queue = this.#queue.filter(frame => frame.ticket !== ticket);
    this.#release(ticket);
    ticket.caller?.reject(error);
  }

  #abort(ticket: Ticket) {
    this.#detach(ticket);
    if (ticket.id === undefined) {
      this.#drop(ticket, cancelled());
      return;
    }
    if (this.#expired(ticket, performance.now())) {
      this.#expire(ticket);
      return;
    }
    const clock = this.#clock(ticket);
    ticket.cancel = clock;
    if (ticket.type === "list_services") {
      ticket.caller?.reject(cancelled());
      ticket.caller = undefined;
    }
    this.#queue.push({ type: "cancel", ticket, target: ticket.id, clock });
    this.#pump();
  }

  #submit(type: Operation, signal?: AbortSignal): Promise<Reply> {
    if (this.#tickets.size >= MAX_OPERATIONS) throw new Error("Service connection is busy.");
    const result = Promise.withResolvers<Reply>();
    const ticket: Ticket = { type, caller: result };
    ticket.original = this.#clock(ticket);
    if (signal) ticket.listener = addAbortListener(signal, () => this.#abort(ticket));
    this.#tickets.add(ticket);
    this.#queue.push({ type: "operation", ticket });
    this.#pump();
    return result.promise;
  }

  #pump() {
    while (!this.signal.aborted && !this.#blocked && this.#queue.length) {
      const now = performance.now();
      for (const ticket of this.#tickets) {
        if (ticket.id !== undefined && this.#expired(ticket, now)) {
          this.#expire(ticket);
          return;
        }
      }
      const outgoing = this.#queue.shift()!;
      const { ticket, type } = outgoing;
      if (type === "operation" && this.#expired(ticket, now)) {
        this.#expire(ticket);
        continue;
      }
      try {
        const id = this.#allocateId();
        const frame: Request = type === "cancel" ? { type, id, target: outgoing.target } : { type: ticket.type, id };
        const bytes = encodeFrame("request", frame, "established");
        if (type === "operation") ticket.id = id;
        this.#pending.set(id, outgoing);
        this.#blocked = !this.#socket.write(bytes);
      } catch {
        this.#fail(new Error("Cannot write to the service broker."));
      }
    }
  }

  #receiveLine(line: Buffer, idLimit: number) {
    if (this.#phase !== "authenticated") {
      this.#exchange!.receive(line);
      return;
    }
    const reply = decodeFrame("reply", line, "established");
    if (reply.id >= idLimit) throw new Error();
    const outgoing = this.#pending.get(reply.id);
    if (!outgoing) throw new Error();
    const { ticket, type } = outgoing;
    if (this.#expired(ticket, performance.now())) {
      this.#expire(ticket);
      return;
    }
    if (type === "cancel") {
      if (reply.type !== "cancel_ack") throw new Error();
      clearTimeout(outgoing.clock.timer);
      ticket.cancel = undefined;
    } else {
      if (reply.type !== expected[ticket.type] && reply.type !== "error") throw new Error();
      clearTimeout(ticket.original?.timer);
      ticket.original = undefined;
      this.#detach(ticket);
      if (reply.type === "error") {
        ticket.caller?.reject(reply.kind === "cancelled" ? cancelled()
          : reply.kind === "unknown_outcome" ? unknownOutcome() : rejection(reply.kind));
      } else ticket.caller?.resolve(reply);
      ticket.caller = undefined;
    }
    this.#pending.delete(reply.id);
    if (!ticket.original && !ticket.cancel) this.#release(ticket);
  }

  #check() {
    this.signal.throwIfAborted();
    if (this.#exchange) throw new Error("Service connection is busy.");
  }

  #deadline(deadline: number) {
    if (performance.now() >= deadline) {
      this.#fail(new Error("Service broker operation timed out."));
      this.signal.throwIfAborted();
    }
  }

  async #send<T>(line: Uint8Array, decode: (line: Buffer) => T, deadline: number): Promise<T> {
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
    this.#exchange = {
      get received() { return reply !== undefined; },
      reject: result.reject,
      receive(bytes) {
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
    if (reply.type === "refused") {
      const error = rejection(reply.kind);
      this.#fail(error);
      throw error;
    }
    this.#phase = "welcomed";
    return reply;
  }

  request<K extends Operation>(request: RequestBody[K] & { type: K }, signal?: AbortSignal): Promise<Response<K>>;
  request<K extends Exclude<RequestKey, Operation>>(request: RequestBody[K] & { type: K }): Promise<Response<K>>;
  request<K extends RequestKey>(request: RequestBody[K] & { type: K }, signal?: AbortSignal): Promise<Response<K>> {
    try {
      this.#check();
      const type = request.type;
      if (type === "ready" || type === "list_services") {
        if (this.#phase !== "authenticated") throw new Error("Invalid service connection phase.");
        checkSignal(signal);
        return this.#submit(type, signal) as Promise<Response<K>>;
      }
      return this.#serial<K>(request);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  #allocateId() {
    if (this.#next > MAX_REQUEST_ID) {
      this.#fail(new Error("Service request IDs exhausted."));
      this.signal.throwIfAborted();
    }
    return this.#next++;
  }

  async #serial<K extends RequestKey>(request: RequestBody[K] & { type: K }): Promise<Response<K>> {
    const type = request.type;
    const allowed = type === "enroll" ? this.#phase === "welcomed"
      : type === "auth" && (this.#phase === "welcomed" || this.#phase === "enrolled");
    if (!allowed) throw new Error("Invalid service connection phase.");
    const deadline = performance.now() + REQUEST_MS;
    const id = this.#allocateId();
    const reply = await this.#send(encodeFrame("request", { ...request, id } as Request, "pre_auth"), bytes => {
      const reply = decodeFrame("reply", bytes, "pre_auth");
      if (reply.id !== id || (reply.type !== "error" && reply.type !== expected[type])) throw new Error();
      return reply;
    }, deadline);
    if (reply.type === "error") {
      const error = rejection(reply.kind);
      this.#fail(error);
      throw error;
    }
    if (reply.type === "enrolled" || reply.type === "authenticated") this.#phase = reply.type;
    return reply as Response<K>;
  }
}
