import { addAbortListener } from "node:events";
import { createConnection, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import { matchesData, MAX_WATCHES, type DataOperation, type DataResult } from "./data-wire.ts";
import { matchesInvoke, type InvokeEvent, type InvokeOperation, type InvokeOutcome } from "./invoke-wire.ts";
import { isTxOperation, matchesTx, type TxHandle, type TxOperation, type TxOutcome } from "./transaction-wire.ts";
import {
  decodeFrame, encodeFrame, MAX_FRAME_BYTES, MAX_REQUEST_ID, PRE_AUTH_BYTES, prepareOperationFrame,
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
  return Object.assign(new Error(`Service broker rejected the operation (${kind}).`), { kind });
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

type SimpleOperation = "ready" | "list_services";
type Framed<C> = C & { frame: ReturnType<typeof prepareOperationFrame> };
type DataRequest = Framed<Extract<Context, { type: "data" }>>;
type InvokeRequest = Framed<InvokeContext>;
type TransactionContext = { type: "transaction"; op: TxOperation };
type TransactionRequest = Framed<TransactionContext>;
type Operation = { type: SimpleOperation } | DataRequest | InvokeRequest | TransactionRequest;
type InvokeContext = { type: "invoke"; op: "describe"; name: string }
  | { type: "invoke"; op: Exclude<InvokeOperation["type"], "describe"> };
type DataContext = { type: "define" | "watch" } | { type: "execute"; tx?: TxHandle }
  | { type: "execute_batch"; count: number } | { type: "next" | "unwatch"; watch: string };
type Context = { type: SimpleOperation } | { type: "data"; op: DataContext } | InvokeContext | TransactionContext;
type Root = { ending: boolean; executeRejected?: "invalid" | "conflict" };
type Outcome = Reply | DataResult | InvokeOutcome | TxOutcome;
type Clock = { deadline: number; timer: ReturnType<typeof setTimeout> };
type Ticket = {
  operation: Context;
  caller?: PromiseWithResolvers<Outcome>;
  original?: Clock;
  listener?: ReturnType<typeof addAbortListener>;
  id?: number;
  cancel?: Clock;
  bytes: number;
  writing?: boolean;
  executeRoot?: Root;
};
type Outgoing = { type: "operation"; ticket: Ticket; request: Operation }
  | { type: "cancel"; ticket: Ticket; target: number };
const MAX_OPERATIONS = 32;
const MAX_ROOTS = 8;
const MAX_CALLS = 8;
export const RETURN_SLOTS = 8;
const INVOKE_CREDIT = 2 * 1024 * 1024 + 1024;
const CALL_MS = 55_000;
const REQUEST_MS = 10_000;
const DATA_MS = 50_000;
const NEXT_MS = 65_000;
const CANCEL_ACK_MS = 15_000;
const OUTGOING_BYTES = 32 * 1024 * 1024;
const CONTROL_BYTES = 64 * 1024;

function lane(operation: Context): "ordinary" | "unwatch" | "return" | "commit" | "rollback" {
  switch (operation.type) {
    case "data": return operation.op.type === "unwatch" ? "unwatch" : "ordinary";
    case "invoke": return operation.op === "return" ? "return" : "ordinary";
    case "transaction": return operation.op.type === "begin" ? "ordinary" : operation.op.type;
    default: return "ordinary";
  }
}

function cancellation(operation: Context): "early" | "authoritative" | "drain" {
  switch (operation.type) {
    case "list_services": return "early";
    case "ready":
    case "transaction": return "authoritative";
    case "invoke": return operation.op === "search" || operation.op === "describe" ? "early"
      : operation.op === "return" ? "drain" : "authoritative";
    case "data": return operation.op.type === "next" ? "early"
      : operation.op.type === "watch" || operation.op.type === "unwatch" ? "drain" : "authoritative";
  }
}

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
  #event?: (event: InvokeEvent, tx?: TxHandle) => void;
  #acceptsEvents = false;
  #fragment?: { buffer: Buffer; length: number; idLimit: number; eventsAllowed: boolean };
  #tickets = new Set<Ticket>();
  #pending = new Map<number, { type: Outgoing["type"]; ticket: Ticket }>();
  #queue: Outgoing[] = [];
  #watches = new Set<string>();
  #roots = new Map<TxHandle, Root>();
  #cleanup?: Ticket;
  #txEnd?: Ticket;
  #blocked = false;
  #phase: Phase = "hello";
  #next = 1;
  readonly signal: AbortSignal = this.#stop.signal;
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
    this.#event = undefined;
    this.#queue.length = 0;
    this.#pending.clear();
    this.#watches.clear();
    this.#roots.clear();
    for (const ticket of this.#tickets) {
      this.#release(ticket);
      ticket.caller?.reject(ticket.id !== undefined && ticket.original && cancellation(ticket.operation) === "authoritative"
        ? unknownOutcome() : error);
    }
    this.#socket.destroy();
    this.#stop.abort(error);
  }

  close(): Promise<void> {
    this.#fail(new Error("Service connection closed."));
    return this.closed;
  }

  bindEvents(receive: (event: InvokeEvent, tx?: TxHandle) => void) {
    this.#check();
    if (this.#phase !== "authenticated" || this.#event) throw new Error("Invalid service connection phase.");
    this.#event = receive;
  }

  #receive(chunk: Buffer) {
    if (this.signal.aborted) return;
    try {
      const established = this.#phase === "authenticated";
      if (!established && (!this.#exchange || this.#exchange.received)) throw new Error();
      const limit = established ? MAX_FRAME_BYTES : PRE_AUTH_BYTES;
      const readIdLimit = this.#next;
      const readEventsAllowed = this.#acceptsEvents;
      for (let start = 0; start < chunk.length && !this.signal.aborted;) {
        const lf = chunk.indexOf(10, start);
        const end = lf === -1 ? chunk.length : lf + 1;
        if (!established && lf !== -1 && end !== chunk.length) throw new Error();
        const part = chunk.subarray(start, end);
        const fragment = this.#fragment;
        const offset = fragment?.length ?? 0;
        const length = offset + part.length;
        if (length > limit || (lf === -1 && length === limit)) throw new Error();
        const idLimit = fragment?.idLimit ?? readIdLimit;
        const eventsAllowed = fragment?.eventsAllowed ?? readEventsAllowed;
        if (!fragment && lf !== -1) this.#receiveLine(part, idLimit, eventsAllowed);
        else {
          let buffer = fragment?.buffer;
          if (!buffer || length > buffer.length) {
            buffer = Buffer.allocUnsafe(Math.min(limit, Math.max(length, (buffer?.length ?? 512) * 2)));
            fragment?.buffer.copy(buffer, 0, 0, offset);
          }
          part.copy(buffer, offset);
          if (lf === -1) this.#fragment = { buffer, length, idLimit, eventsAllowed };
          else {
            this.#fragment = undefined;
            this.#receiveLine(buffer.subarray(0, length), idLimit, eventsAllowed);
          }
        }
        start = end;
      }
      if (established) this.#pump();
    } catch { this.#fail(new Error("Invalid service broker response.")); }
  }

  #release(ticket: Ticket) {
    this.#tickets.delete(ticket);
    if (this.#cleanup === ticket) this.#cleanup = undefined;
    if (this.#txEnd === ticket) this.#txEnd = undefined;
    clearTimeout(ticket.original?.timer);
    clearTimeout(ticket.cancel?.timer);
    this.#detach(ticket);
  }

  #detach(ticket: Ticket) {
    ticket.listener?.[Symbol.dispose]();
    ticket.listener = undefined;
  }

  #clock(ticket: Ticket, ms: number): Clock {
    return { deadline: performance.now() + ms, timer: setTimeout(() => this.#expire(ticket), ms) };
  }

  #expired(ticket: Ticket, now: number) {
    return now >= Math.min(ticket.original?.deadline ?? Infinity, ticket.cancel?.deadline ?? Infinity);
  }

  #expire(ticket: Ticket) {
    const error = new Error("Service broker operation timed out.");
    if (ticket.id !== undefined || lane(ticket.operation) !== "ordinary") this.#fail(error);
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
    ticket.cancel = this.#clock(ticket, REQUEST_MS);
    const { operation } = ticket;
    if (cancellation(operation) === "early") {
      ticket.caller?.reject(cancelled());
      ticket.caller = undefined;
    }
    this.#queue.push({ type: "cancel", ticket, target: ticket.id });
    this.#pump();
  }

  #admit(opening = false, invokes?: InvokeOperation["type"], beginning = false) {
    let watches = this.#watches.size;
    let ordinary = 0;
    let calls = 0;
    let returns = 0;
    let roots = this.#roots.size;
    for (const { operation, original } of this.#tickets) {
      const slot = lane(operation);
      if (slot === "return") returns++;
      if (slot === "ordinary") ordinary++;
      if (operation.type === "invoke" && operation.op === "call") calls++;
      if (operation.type === "data" && operation.op.type === "watch" && original) watches++;
      if (operation.type === "transaction" && operation.op.type === "begin" && original) roots++;
    }
    if (invokes === "return" ? returns >= RETURN_SLOTS
      : ordinary >= MAX_OPERATIONS - Number(opening || watches > 0) - Number(beginning || roots > 0)
        || beginning && roots >= MAX_ROOTS || opening && watches >= MAX_WATCHES
        || invokes === "call" && calls >= MAX_CALLS) {
      throw new Error("Service connection is busy.");
    }
  }

  #submit(operation: DataRequest, signal?: AbortSignal): Promise<DataResult>;
  #submit(operation: InvokeRequest, signal?: AbortSignal): Promise<InvokeOutcome>;
  #submit(operation: TransactionRequest, signal?: AbortSignal): Promise<TxOutcome>;
  #submit(operation: { type: SimpleOperation }, signal?: AbortSignal): Promise<Reply>;
  #submit(operation: Operation, signal?: AbortSignal): Promise<Outcome> {
    const { frame, ...context } = "frame" in operation ? operation : { ...operation, frame: undefined };
    const { type } = context;
    const bytes = lane(context) === "ordinary" ? frame?.bytes ?? 0 : 0;
    if (bytes) {
      let charged = bytes;
      for (const ticket of this.#tickets) if (ticket.original || ticket.writing) charged += ticket.bytes;
      if (charged > OUTGOING_BYTES - CONTROL_BYTES) throw new Error("Service connection is busy.");
    }
    const result = Promise.withResolvers<Outcome>();
    const ticket: Ticket = { operation: context, caller: result, bytes };
    const ms = type === "data" ? context.op.type === "next" ? NEXT_MS : DATA_MS
      : type === "invoke" && context.op === "call" ? CALL_MS : type === "transaction" ? DATA_MS : REQUEST_MS;
    ticket.original = this.#clock(ticket, ms);
    if (signal) ticket.listener = addAbortListener(signal, () => this.#abort(ticket));
    this.#tickets.add(ticket);
    this.#queue.push({ type: "operation", ticket, request: operation });
    this.#pump();
    return result.promise;
  }

  #canWrite(current: Ticket) {
    const now = performance.now();
    for (const ticket of this.#tickets) {
      if (ticket.id !== undefined && this.#expired(ticket, now)) {
        this.#expire(ticket);
        return false;
      }
    }
    if (!this.#expired(current, now)) return true;
    this.#expire(current);
    return false;
  }

  #pump() {
    while (!this.signal.aborted && !this.#blocked && this.#queue.length) {
      let index = this.#txEnd ? -1 : this.#queue.findIndex(frame => lane(frame.ticket.operation) === "rollback");
      if (index < 0) index = this.#queue.findIndex(frame => {
        const slot = lane(frame.ticket.operation);
        return slot === "return" || slot === "commit" && !this.#txEnd;
      });
      if (index < 0) index = this.#queue.findIndex(frame => {
        const slot = lane(frame.ticket.operation);
        return slot === "ordinary" || slot === "unwatch" && !this.#cleanup;
      });
      if (index < 0) return;
      const outgoing = this.#queue[index]!;
      const { ticket, type } = outgoing;
      if (!this.#canWrite(ticket)) continue;
      try {
        if (this.#next > MAX_REQUEST_ID) this.#allocateId();
        const id = this.#next;
        const bytes = type === "cancel" ? encodeFrame("request", { type, id, target: outgoing.target }, "established")
          : "frame" in outgoing.request ? outgoing.request.frame.encode(id)
            : encodeFrame("request", { type: outgoing.request.type, id }, "established");
        if (!this.#canWrite(ticket)) continue;
        this.#allocateId();
        this.#queue.splice(index, 1);
        const { operation } = ticket;
        const slot = lane(operation);
        if (slot === "unwatch") this.#cleanup = ticket;
        if (slot === "commit" || slot === "rollback") this.#txEnd = ticket;
        if (type === "operation") {
          ticket.id = id;
          if (operation.type === "ready") this.#acceptsEvents = true;
          if (operation.type === "data" && operation.op.type === "execute" && operation.op.tx !== undefined) {
            ticket.executeRoot = this.#roots.get(operation.op.tx);
          }
        }
        this.#pending.set(id, { type, ticket });
        const queued = ticket.cancel;
        const trackWrite = type === "operation" && ticket.bytes > 0;
        if (trackWrite) ticket.writing = true;
        this.#blocked = !this.#socket.write(bytes, !trackWrite && type !== "cancel" ? undefined : error => {
          if (this.signal.aborted) return;
          if (error) this.#fail(new Error("Cannot write to the service broker."));
          else if (trackWrite) {
            ticket.writing = undefined;
            if (!ticket.original && !ticket.cancel) this.#release(ticket);
          } else if (ticket.cancel === queued) {
            if (this.#expired(ticket, performance.now())) this.#expire(ticket);
            else {
              clearTimeout(queued?.timer);
              ticket.cancel = this.#clock(ticket, CANCEL_ACK_MS);
            }
          }
        });
      } catch {
        this.#fail(new Error("Cannot write to the service broker."));
      }
    }
  }

  #receiveLine(line: Buffer, idLimit: number, eventsAllowed: boolean) {
    if (this.#phase !== "authenticated") {
      this.#exchange!.receive(line);
      return;
    }
    let reply = decodeFrame("reply", line, "established");
    if (reply.type === "event") {
      if (!eventsAllowed || !this.#acceptsEvents || !this.#event || line.length > INVOKE_CREDIT) throw new Error();
      this.#event(reply.event, reply.tx);
      return;
    }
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
      clearTimeout(ticket.cancel?.timer);
      ticket.cancel = undefined;
    } else {
      const { operation } = ticket;
      if (operation.type === "data") {
        if (reply.type === "data") this.#receiveData(operation.op, reply.outcome);
        else if (reply.type !== "error" || operation.op.type === "unwatch") throw new Error();
        else if (operation.op.type === "watch" && reply.kind === "unknown_outcome") {
          ticket.caller?.reject(unknownOutcome());
          ticket.caller = undefined;
          this.#fail(new Error("Service watch allocation is unconfirmed."));
          return;
        } else if ((reply.kind === "invalid" || reply.kind === "conflict") && operation.op.type === "execute" && operation.op.tx !== undefined && ticket.executeRoot) {
          const { tx } = operation.op;
          const root = ticket.executeRoot;
          root.executeRejected = reply.kind;
          if (root.ending && this.#roots.get(tx) === root) this.#settleUnsentEnd(tx);
        }
      } else if (operation.type === "invoke") {
        if (reply.type === "invoke") {
          if (!matchesInvoke(operation.op, reply.outcome)
              || operation.op === "describe" && reply.outcome.type === "described" && reply.outcome.contract.name !== operation.name
              || reply.outcome.type === "called" && line.length > INVOKE_CREDIT) throw new Error();
        } else if (reply.type !== "error") throw new Error();
      } else if (operation.type === "transaction") {
        const root = operation.op.type === "begin" ? undefined : this.#roots.get(operation.op.tx);
        if (reply.type === "transaction") {
          if (!matchesTx(operation.op.type, reply.outcome)) throw new Error();
          if (reply.outcome.type === "begun") {
            const tx = reply.outcome.tx;
            if (this.#roots.has(tx)) throw new Error();
            this.#roots.set(tx, { ending: false });
          } else if (reply.outcome.type === "committed" && root?.executeRejected) throw new Error();
        } else if (reply.type !== "error") throw new Error();
        if (reply.type === "error" && operation.op.type === "rollback" && reply.kind === "refused" && root?.executeRejected) {
          reply = { type: "transaction", id: reply.id, outcome: { type: "rolled_back" } };
        }
        if (reply.type === "error" && (reply.kind === "unknown_outcome" || operation.op.type === "rollback"
            || operation.op.type === "commit" && reply.kind === "refused" && !root?.executeRejected)) {
          ticket.caller?.reject(rejection(reply.kind));
          ticket.caller = undefined;
          this.#fail(new Error("Service transaction outcome is unconfirmed."));
          return;
        }
        if (operation.op.type !== "begin") this.#roots.delete(operation.op.tx);
      } else if (reply.type !== expected[operation.type] && reply.type !== "error") throw new Error();
      clearTimeout(ticket.original?.timer);
      ticket.original = undefined;
      this.#detach(ticket);
      if (reply.type === "error") {
        if (operation.type === "ready") this.#acceptsEvents = false;
        const slot = lane(operation);
        if (slot === "return" && reply.kind === "refused") {
          // The broker can expire or interrupt a call before it sees its Return.
          ticket.caller?.resolve({ type: "returned" });
        } else {
          const error = reply.kind === "cancelled" && operation.type !== "transaction" ? cancelled()
            : reply.kind === "unknown_outcome" ? unknownOutcome() : rejection(reply.kind);
          if (reply.kind === "unknown_outcome" && (operation.type === "ready"
              || operation.type === "invoke" && operation.op === "register")) {
            ticket.caller?.reject(error);
            ticket.caller = undefined;
            this.#fail(new Error("Service registration or readiness is unconfirmed."));
            return;
          }
          if (slot === "return") {
            this.#fail(new Error("Cannot return the tool result."));
            return;
          }
          ticket.caller?.reject(error);
        }
      } else ticket.caller?.resolve(reply.type === "data" || reply.type === "invoke" || reply.type === "transaction" ? reply.outcome : reply);
      ticket.caller = undefined;
    }
    this.#pending.delete(reply.id);
    if (!ticket.original && !ticket.cancel && !ticket.writing) this.#release(ticket);
  }

  #receiveData(op: DataContext, outcome: DataResult) {
    if (!matchesData(op.type, outcome)) throw new Error();
    if (op.type === "execute_batch" && outcome.type === "batch" && outcome.results.length !== op.count) {
      throw new Error();
    }
    if ((op.type === "next" || op.type === "unwatch") && (!("watch" in outcome) || outcome.watch !== op.watch)) {
      throw new Error();
    }
    if (op.type === "watch" && outcome.type === "reset") {
      if (this.#watches.has(outcome.watch)) throw new Error();
      this.#watches.add(outcome.watch);
    } else if (op.type === "unwatch") this.#watches.delete(op.watch);
  }

  #settleUnsentEnd(tx: TxHandle) {
    const index = this.#queue.findIndex(({ ticket: { operation } }) =>
      operation.type === "transaction" && operation.op.type !== "begin" && operation.op.tx === tx);
    const root = this.#roots.get(tx);
    if (index < 0 || !root?.executeRejected) return;
    const ticket = this.#queue[index]!.ticket;
    this.#queue.splice(index, 1);
    this.#roots.delete(tx);
    this.#release(ticket);
    if (lane(ticket.operation) === "rollback") ticket.caller?.resolve({ type: "rolled_back" });
    else ticket.caller?.reject(rejection(root.executeRejected));
  }

  transaction(op: TxOperation, signal?: AbortSignal): Promise<TxOutcome> {
    let ownsEnd = false;
    try {
      this.#check();
      if (this.#phase !== "authenticated") throw new Error("Invalid service connection phase.");
      if (op.type !== "begin") {
        const root = this.#roots.get(op.tx);
        if (!root || root.ending) throw new Error("Invalid service transaction handle.");
        root.ending = true;
        ownsEnd = true;
        if (!isTxOperation(op)) throw new Error("Invalid service transaction operation.");
        if (root.executeRejected) {
          this.#roots.delete(op.tx);
          return op.type === "rollback" ? Promise.resolve({ type: "rolled_back" }) : Promise.reject(rejection(root.executeRejected));
        }
      } else {
        if (!isTxOperation(op)) throw new Error("Invalid service transaction operation.");
        checkSignal(signal);
        this.#admit(false, undefined, true);
      }
      return this.#submit({ type: "transaction", op: { ...op }, frame: prepareOperationFrame({ type: "transaction", op }) },
        op.type === "begin" ? signal : undefined);
    } catch (error) {
      if (ownsEnd) this.#fail(new Error("Cannot end the service transaction."));
      return Promise.reject(error);
    }
  }

  data(op: DataOperation, signal?: AbortSignal, tx?: TxHandle): Promise<DataResult> {
    try {
      this.#check();
      if (this.#phase !== "authenticated") throw new Error("Invalid service connection phase.");
      if (tx !== undefined && op.type !== "execute") throw new Error("Invalid scoped data operation.");
      if (op.type === "unwatch") {
        if (!this.#watches.has(op.watch)) {
          this.#fail(new Error("Invalid data watch token."));
          this.signal.throwIfAborted();
        }
        return this.#submit({ type: "data", op: { type: op.type, watch: op.watch }, frame: prepareOperationFrame({ type: "data", op }) });
      }
      checkSignal(signal);
      this.#admit(op.type === "watch");
      const context: DataContext = op.type === "execute_batch" ? { type: op.type, count: op.statements.length }
        : op.type === "next" ? { type: op.type, watch: op.watch }
          : op.type === "execute" ? { type: op.type, tx } : { type: op.type };
      const scope = tx === undefined ? {} : { tx };
      const frame = prepareOperationFrame({ type: "data", op, ...scope });
      return this.#submit({ type: "data", op: context, frame }, signal);
    } catch (error) { return Promise.reject(error); }
  }

  invoke(op: InvokeOperation, signal?: AbortSignal, tx?: TxHandle): Promise<InvokeOutcome> {
    try {
      this.#check();
      if (this.#phase !== "authenticated") throw new Error("Invalid service connection phase.");
      checkSignal(signal);
      this.#admit(false, op.type);
      const frame = prepareOperationFrame({ type: "invoke", op, ...(tx === undefined ? {} : { tx }) });
      if (op.type === "return" && frame.bytes > INVOKE_CREDIT) throw new Error("Tool return exceeds byte limit.");
      const context: InvokeContext = op.type === "describe" ? { type: "invoke", op: op.type, name: op.name }
        : { type: "invoke", op: op.type };
      return this.#submit({ ...context, frame }, op.type === "return" ? undefined : signal);
    } catch (error) { return Promise.reject(error); }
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

  request<K extends SimpleOperation>(request: RequestBody[K] & { type: K }, signal?: AbortSignal): Promise<Response<K>>;
  request<K extends Exclude<RequestKey, SimpleOperation>>(request: RequestBody[K] & { type: K }): Promise<Response<K>>;
  request<K extends RequestKey>(request: RequestBody[K] & { type: K }, signal?: AbortSignal): Promise<Response<K>> {
    try {
      this.#check();
      const type = request.type;
      if (type === "ready" || type === "list_services") {
        if (this.#phase !== "authenticated") throw new Error("Invalid service connection phase.");
        checkSignal(signal);
        this.#admit();
        return this.#submit({ type }, signal) as Promise<Response<K>>;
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
      if (reply.type === "event" || reply.id !== id || (reply.type !== "error" && reply.type !== expected[type])) throw new Error();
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
