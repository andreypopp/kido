import { addAbortListener } from "node:events";
import { createConnection, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import { matchesData, type DataOperation, type DataResult, takesTx } from "./data-wire.ts";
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

function rejection({ kind, message }: { kind: ErrorKind; message: string }) {
  return Object.assign(new Error(message), { kind });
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
  | { type: "invoke"; op: Exclude<InvokeOperation["type"], "describe">; tx?: TxHandle };
type DataContext = { type: "define" | "functions" | "changed" | "migrate" | "watch" | "tables" } | { type: "rows"; tx?: TxHandle } | { type: "describe_table"; name: string } | { type: "execute"; tx?: TxHandle }
  | { type: "execute_batch"; count: number } | { type: "next" | "unwatch"; watch: string };
type Context = { type: SimpleOperation } | { type: "data"; op: DataContext } | InvokeContext | TransactionContext;
type Root = { ending: boolean };
type Outcome = Reply | DataResult | InvokeOutcome | TxOutcome;
type Clock = { deadline: number; timer: ReturnType<typeof setTimeout> };
type Ticket = {
  operation: Context;
  caller?: PromiseWithResolvers<Outcome>;
  /** No reply yet. */
  waiting: boolean;
  signal?: AbortSignal;
  id?: number;
  cancel?: Clock;
  bytes: number;
  /** Until it is sent: a queue keeps a released ticket until it reaches the head. */
  request?: Operation;
};
type Frame = { type: "operation"; ticket: Ticket }
  | { type: "cancel"; ticket: Ticket; target: number };
type Outgoing = Frame & { at: number };
// Data requests which are sent and have no reply. Later ones wait here, in the order of their calls.
const WINDOW = 32;
const WINDOW_BYTES = 8 * 1024 * 1024;
const MAX_CALLS = 8;
export const RETURN_SLOTS = 8;
const INVOKE_CREDIT = 2 * 1024 * 1024 + 1024;
// Only a cancel has a time limit: an operation can wait for the write lock.
const CANCEL_WRITE_MS = 10_000;
const CANCEL_ACK_MS = 15_000;

/**
 * What a request waits for before it is sent. A request which the write lock or a caller can hold
 * back is not in the window: `tx` waits only for its own handle, which has one request at a time,
 * because the broker refuses a second one. `discovery` has a window of its
 * own, because a transaction callback can wait for it while the writes in `window` wait for that
 * transaction. An opening `watch` has one too, so that slow opening queries do not hold back the
 * writes.
 */
type Slot = "urgent" | "direct" | "unwatch" | "tx" | "window" | "discovery" | "watch";

function slot(operation: Context): Slot {
  switch (operation.type) {
    case "data": return operation.op.type === "unwatch" ? "unwatch" : operation.op.type === "next" ? "direct"
      : operation.op.type === "watch" ? "watch"
      : operation.op.type === "tables" || operation.op.type === "describe_table" || operation.op.type === "changed" ? "discovery"
      : takesTx(operation.op) && operation.op.tx !== undefined ? "tx" : "window";
    case "invoke": switch (operation.op) {
      case "return": return "urgent";
      case "call": return operation.tx === undefined ? "direct" : "tx";
      case "register": return "window";
      default: return "discovery";
    }
    case "transaction": return operation.op.type === "begin" ? "window"
      : operation.op.type === "commit" ? "tx" : "urgent";
    case "list_services": return "discovery";
    case "ready": return "window";
  }
}

function handle(operation: Context): TxHandle | undefined {
  switch (operation.type) {
    case "data": return takesTx(operation.op) ? operation.op.tx : undefined;
    case "invoke": return operation.op === "describe" ? undefined : operation.tx;
    case "transaction": return operation.op.type === "begin" ? undefined : operation.op.tx;
    default: return undefined;
  }
}

/** The frames of an aborted request stay until they reach the head. */
class Queue {
  #items: (Outgoing | undefined)[] = [];
  #head = 0;

  get empty() {
    return this.#head === this.#items.length;
  }

  push(frame: Outgoing) {
    this.#items.push(frame);
  }

  peek(live: Set<Ticket>): Outgoing | undefined {
    while (!this.empty && !live.has(this.#items[this.#head]!.ticket)) this.shift();
    return this.#items[this.#head];
  }

  shift() {
    this.#items[this.#head++] = undefined;
    if (this.#head * 2 >= this.#items.length) {
      this.#items = this.#items.slice(this.#head);
      this.#head = 0;
    }
  }
}

/** `busy`: a request of the handle is sent and not done. */
type HandleQueue = { queue: Queue; busy: boolean };

function cancellation(operation: Context): "early" | "authoritative" | "drain" {
  switch (operation.type) {
    case "list_services": return "early";
    case "ready":
    case "transaction": return "authoritative";
    case "invoke": return operation.op === "search" || operation.op === "describe" ? "early"
      : operation.op === "return" ? "drain" : "authoritative";
    case "data": return operation.op.type === "next" || operation.op.type === "tables" || operation.op.type === "describe_table" ? "early"
      : operation.op.type === "watch" || operation.op.type === "unwatch" ? "drain" : "authoritative";
  }
}

function cancelled() {
  return Object.assign(new Error("Service operation cancelled."), { kind: "cancelled" as const });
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
  #urgent = new Queue();
  #direct = new Queue();
  #unwatches = new Queue();
  #window = new Queue();
  #discovery = new Queue();
  #openings = new Queue();
  #handles = new Map<TxHandle, HandleQueue>();
  #order = 0;
  #sent = { window: { count: 0, bytes: 0 }, watch: { count: 0, bytes: 0 }, discovery: 0 };
  #calls = 0;
  #returns = 0;
  /** The requests of each signal. A signal gets one listener: Node scans them all to add one. */
  #signals = new Map<AbortSignal, { tickets: Set<Ticket>; listener: ReturnType<typeof addAbortListener> }>();
  #cancelling = new Set<Ticket>();
  #watches = new Set<string>();
  #roots = new Map<TxHandle, Root>();
  #cleanup?: Ticket;
  #blocked = false;
  #phase: Phase = "hello";
  #next = 1;
  readonly signal: AbortSignal = this.#stop.signal;
  readonly closed: Promise<void>;

  constructor(path: SocketPath) {
    try { this.#socket = createConnection({ path }); }
    catch { throw new Error("Cannot open the service broker connection."); }
    const disconnected = (cause?: Error) => this.#fail(new Error("Service broker disconnected.", { cause }));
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
    this.#pending.clear();
    this.#watches.clear();
    this.#roots.clear();
    for (const ticket of this.#tickets) {
      const unknown = ticket.id !== undefined && ticket.waiting && cancellation(ticket.operation) === "authoritative";
      this.#release(ticket);
      ticket.caller?.reject(unknown ? unknownOutcome() : error);
    }
    this.#handles.clear();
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
    ticket.request = undefined;
    if (this.#cleanup === ticket) this.#cleanup = undefined;
    clearTimeout(ticket.cancel?.timer);
    this.#cancelling.delete(ticket);
    this.#detach(ticket);
    const { operation } = ticket;
    if (operation.type === "invoke" && operation.op === "call") this.#calls--;
    if (operation.type === "invoke" && operation.op === "return") this.#returns--;
    ticket.waiting = false;
    if (ticket.id === undefined) return;
    const place = slot(operation);
    if (place === "window" || place === "watch") {
      this.#sent[place].count--;
      this.#sent[place].bytes -= ticket.bytes;
    } else if (place === "discovery") this.#sent.discovery--;
    else if (place === "tx") this.#handles.get(handle(operation)!)!.busy = false;
  }

  #listen(ticket: Ticket, signal: AbortSignal) {
    let entry = this.#signals.get(signal);
    if (!entry) {
      const tickets = new Set<Ticket>();
      entry = { tickets, listener: addAbortListener(signal, () => {
        for (const ticket of [...tickets]) this.#abort(ticket);
        this.#pump();
      }) };
      this.#signals.set(signal, entry);
    }
    entry.tickets.add(ticket);
    ticket.signal = signal;
  }

  #detach(ticket: Ticket) {
    const { signal } = ticket;
    if (!signal) return;
    ticket.signal = undefined;
    const entry = this.#signals.get(signal)!;
    entry.tickets.delete(ticket);
    if (entry.tickets.size) return;
    entry.listener[Symbol.dispose]();
    this.#signals.delete(signal);
  }

  #clock(ms: number): Clock {
    return { deadline: performance.now() + ms, timer: setTimeout(() => this.#expire(), ms) };
  }

  #expired(ticket: Ticket, now: number) {
    return now >= (ticket.cancel?.deadline ?? Infinity);
  }

  #expire() {
    this.#fail(new Error("Service broker operation timed out."));
  }

  #abort(ticket: Ticket) {
    this.#detach(ticket);
    if (ticket.id === undefined) {
      this.#release(ticket);
      ticket.caller?.reject(cancelled());
      return;
    }
    ticket.cancel = this.#clock(CANCEL_WRITE_MS);
    this.#cancelling.add(ticket);
    const { operation } = ticket;
    if (cancellation(operation) === "early") {
      ticket.caller?.reject(cancelled());
      ticket.caller = undefined;
    }
    this.#push(this.#direct, { type: "cancel", ticket, target: ticket.id });
  }

  /** Rejects the requests of the transaction which are not sent. */
  #discard(tx: TxHandle) {
    const queue = this.#handles.get(tx)?.queue;
    for (let frame; (frame = queue?.peek(this.#tickets));) {
      const { ticket } = frame;
      this.#release(ticket);
      ticket.caller?.reject(cancelled());
    }
  }

  #admit(invokes?: InvokeOperation["type"]) {
    if (invokes === "call" && this.#calls >= MAX_CALLS
        || invokes === "return" && this.#returns >= RETURN_SLOTS) {
      throw new Error("Service connection is busy.");
    }
  }

  #submit(operation: DataRequest, signal?: AbortSignal): Promise<DataResult>;
  #submit(operation: InvokeRequest, signal?: AbortSignal): Promise<InvokeOutcome>;
  #submit(operation: TransactionRequest, signal?: AbortSignal): Promise<TxOutcome>;
  #submit(operation: { type: SimpleOperation }, signal?: AbortSignal): Promise<Reply>;
  #submit(operation: Operation, signal?: AbortSignal): Promise<Outcome> {
    const { frame, ...context } = "frame" in operation ? operation : { ...operation, frame: undefined };
    const result = Promise.withResolvers<Outcome>();
    const ticket: Ticket = { operation: context, caller: result, bytes: frame?.bytes ?? 0, waiting: true };
    // The end of the connection already rejects each request.
    if (signal && signal !== this.signal) this.#listen(ticket, signal);
    this.#tickets.add(ticket);
    if (context.type === "invoke" && context.op === "call") this.#calls++;
    if (context.type === "invoke" && context.op === "return") this.#returns++;
    ticket.request = operation;
    this.#push(this.#queueOf(context), { type: "operation", ticket });
    this.#pump();
    return result.promise;
  }

  #queueOf(operation: Context): Queue {
    switch (slot(operation)) {
      case "urgent": return this.#urgent;
      case "direct": return this.#direct;
      case "unwatch": return this.#unwatches;
      case "window": return this.#window;
      case "discovery": return this.#discovery;
      case "watch": return this.#openings;
      case "tx": {
        const tx = handle(operation)!;
        let held = this.#handles.get(tx);
        if (!held) this.#handles.set(tx, held = { queue: new Queue(), busy: false });
        return held.queue;
      }
    }
  }

  /** The queue whose head is next: a rollback or a return, then a commit, then the oldest. */
  #ready(): Queue | undefined {
    const live = this.#tickets;
    if (this.#urgent.peek(live)) return this.#urgent;
    let next: Queue | undefined;
    let first = Infinity;
    const offer = (queue: Queue, at: number) => {
      if (at < first) {
        next = queue;
        first = at;
      }
    };
    const direct = this.#direct.peek(live);
    if (direct) offer(this.#direct, direct.at);
    const unwatch = !this.#cleanup && this.#unwatches.peek(live);
    if (unwatch) offer(this.#unwatches, unwatch.at);
    for (const [tx, { queue, busy }] of this.#handles) {
      if (busy) continue;
      const frame = queue.peek(live);
      if (frame) offer(queue, frame.ticket.operation.type === "transaction" ? 0 : frame.at);
      else this.#handles.delete(tx);
    }
    const { discovery } = this.#sent;
    for (const [queue, sent] of [[this.#window, this.#sent.window], [this.#openings, this.#sent.watch]] as const) {
      const head = queue.peek(live);
      if (head && sent.count < WINDOW && (!sent.count || sent.bytes + head.ticket.bytes <= WINDOW_BYTES)) {
        offer(queue, head.at);
      }
    }
    const found = discovery < WINDOW && this.#discovery.peek(live);
    if (found) offer(this.#discovery, found.at);
    return next;
  }

  #push(queue: Queue, frame: Frame) {
    queue.push({ ...frame, at: ++this.#order });
  }

  #cancelsInTime() {
    const now = performance.now();
    for (const ticket of this.#cancelling) {
      if (this.#expired(ticket, now)) {
        this.#expire();
        return false;
      }
    }
    return true;
  }

  #pump() {
    while (!this.signal.aborted && !this.#blocked) {
      const queue = this.#ready();
      if (!queue) return;
      const outgoing = queue.peek(this.#tickets)!;
      const { ticket, type } = outgoing;
      if (!this.#cancelsInTime()) continue;
      try {
        if (this.#next > MAX_REQUEST_ID) this.#allocateId();
        const id = this.#next;
        const bytes = type === "cancel" ? encodeFrame("request", { type, id, target: outgoing.target }, "established")
          : "frame" in ticket.request! ? ticket.request.frame.encode(id)
            : encodeFrame("request", { type: ticket.request!.type, id }, "established");
        if (!this.#cancelsInTime()) continue;
        this.#allocateId();
        queue.shift();
        const { operation } = ticket;
        if (type === "operation") {
          ticket.id = id;
          ticket.request = undefined;
          const place = slot(operation);
          if (place === "unwatch") this.#cleanup = ticket;
          if (place === "window" || place === "watch") {
            this.#sent[place].count++;
            this.#sent[place].bytes += ticket.bytes;
          } else if (place === "discovery") this.#sent.discovery++;
          else if (place === "tx") this.#handles.get(handle(operation)!)!.busy = true;
          if (operation.type === "ready") this.#acceptsEvents = true;
        }
        this.#pending.set(id, { type, ticket });
        const queued = ticket.cancel;
        this.#blocked = !this.#socket.write(bytes, type !== "cancel" ? undefined : error => {
          if (this.signal.aborted) return;
          if (error) this.#fail(new Error("Cannot write to the service broker."));
          else if (ticket.cancel === queued) {
            if (this.#expired(ticket, performance.now())) this.#expire();
            else {
              clearTimeout(queued?.timer);
              ticket.cancel = this.#clock(CANCEL_ACK_MS);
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
      if (!eventsAllowed || !this.#acceptsEvents || !this.#event
          || line.length > INVOKE_CREDIT && reply.event.type !== "write" && reply.event.type !== "fetch") throw new Error();
      this.#event(reply.event, reply.tx);
      return;
    }
    if (reply.id >= idLimit) throw new Error();
    const outgoing = this.#pending.get(reply.id);
    if (!outgoing) throw new Error();
    const { ticket, type } = outgoing;
    if (this.#expired(ticket, performance.now())) {
      this.#expire();
      return;
    }
    if (type === "cancel") {
      if (reply.type !== "cancel_ack") throw new Error();
      clearTimeout(ticket.cancel?.timer);
      ticket.cancel = undefined;
      this.#cancelling.delete(ticket);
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
        }
      } else if (operation.type === "invoke") {
        if (reply.type === "invoke") {
          if (!matchesInvoke(operation.op, reply.outcome)
              || operation.op === "describe" && reply.outcome.type === "described" && reply.outcome.contract.name !== operation.name
              || reply.outcome.type === "called" && line.length > INVOKE_CREDIT) throw new Error();
        } else if (reply.type !== "error") throw new Error();
      } else if (operation.type === "transaction") {
        if (reply.type === "transaction") {
          if (!matchesTx(operation.op.type, reply.outcome)) throw new Error();
          if (reply.outcome.type === "begun") {
            const tx = reply.outcome.tx;
            if (this.#roots.has(tx)) throw new Error();
            this.#roots.set(tx, { ending: false });
          }
        } else if (reply.type !== "error") throw new Error();
        // Each other reply proves that the broker closed the transaction.
        if (reply.type === "error" && reply.kind === "unknown_outcome") {
          ticket.caller?.reject(rejection(reply));
          ticket.caller = undefined;
          this.#fail(new Error("Service transaction outcome is unconfirmed."));
          return;
        }
        if (operation.op.type !== "begin") this.#roots.delete(operation.op.tx);
      } else if (reply.type !== expected[operation.type] && reply.type !== "error") throw new Error();
      ticket.waiting = false;
      this.#detach(ticket);
      if (reply.type === "error") {
        if (operation.type === "ready") this.#acceptsEvents = false;
        const returns = operation.type === "invoke" && operation.op === "return";
        if (returns && reply.kind === "refused") {
          // The broker can interrupt a call before it sees its Return.
          ticket.caller?.resolve({ type: "returned" });
        } else {
          const error = reply.kind === "cancelled" && operation.type !== "transaction" ? cancelled()
            : reply.kind === "unknown_outcome" ? unknownOutcome() : rejection(reply);
          if (reply.kind === "unknown_outcome" && (operation.type === "ready"
              || operation.type === "invoke" && operation.op === "register")) {
            ticket.caller?.reject(error);
            ticket.caller = undefined;
            this.#fail(new Error("Service registration or readiness is unconfirmed."));
            return;
          }
          if (returns) {
            this.#fail(new Error("Cannot return the tool result."));
            return;
          }
          ticket.caller?.reject(error);
        }
      } else ticket.caller?.resolve(reply.type === "data" || reply.type === "invoke" || reply.type === "transaction" ? reply.outcome : reply);
      ticket.caller = undefined;
    }
    this.#pending.delete(reply.id);
    if (!ticket.waiting && !ticket.cancel) this.#release(ticket);
  }

  #receiveData(op: DataContext, outcome: DataResult) {
    if (!matchesData(op, outcome)) throw new Error();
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
        if (op.type === "rollback") this.#discard(op.tx);
      } else {
        if (!isTxOperation(op)) throw new Error("Invalid service transaction operation.");
        checkSignal(signal);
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
      if (tx !== undefined && !takesTx(op)) throw new Error("Invalid scoped data operation.");
      if (op.type === "unwatch") {
        if (!this.#watches.has(op.watch)) {
          this.#fail(new Error("Invalid data watch token."));
          this.signal.throwIfAborted();
        }
        return this.#submit({ type: "data", op: { type: op.type, watch: op.watch }, frame: prepareOperationFrame({ type: "data", op }) });
      }
      checkSignal(signal);
      this.#admit();
      const context: DataContext = op.type === "execute_batch" ? { type: op.type, count: op.statements.length }
        : op.type === "next" ? { type: op.type, watch: op.watch }
          : takesTx(op) ? { type: op.type, tx }
            : op.type === "describe_table" ? { type: op.type, name: op.name } : { type: op.type };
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
      this.#admit(op.type);
      const frame = prepareOperationFrame({ type: "invoke", op, ...(tx === undefined ? {} : { tx }) });
      if (op.type === "return" && op.outcome.type !== "rows" && frame.bytes > INVOKE_CREDIT) throw new Error("Tool return exceeds byte limit.");
      const context: InvokeContext = op.type === "describe" ? { type: "invoke", op: op.type, name: op.name }
        : { type: "invoke", op: op.type, tx: op.type === "call" ? tx : undefined };
      return this.#submit({ ...context, frame }, op.type === "return" ? undefined : signal);
    } catch (error) { return Promise.reject(error); }
  }

  #check() {
    this.signal.throwIfAborted();
    if (this.#exchange) throw new Error("Service connection is busy.");
  }

  async #send<T>(line: Uint8Array, decode: (line: Buffer) => T, deadline?: number): Promise<T> {
    const late = () => {
      const late = deadline !== undefined && performance.now() >= deadline;
      if (late) this.#fail(new Error("Service broker operation timed out."));
      return late;
    };
    if (late()) this.signal.throwIfAborted();
    const result = Promise.withResolvers<T>();
    let reply: { value: T } | undefined;
    let flushed = false;
    const complete = () => {
      if (!late() && flushed && reply) {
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
    const timer = deadline === undefined ? undefined
      : setTimeout(() => this.#fail(new Error("Service broker operation timed out.")), deadline - performance.now());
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
      const error = rejection(reply);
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
    const id = this.#allocateId();
    const reply = await this.#send(encodeFrame("request", { ...request, id } as Request, "pre_auth"), bytes => {
      const reply = decodeFrame("reply", bytes, "pre_auth");
      if (reply.type === "event" || reply.id !== id || (reply.type !== "error" && reply.type !== expected[type])) throw new Error();
      return reply;
    });
    if (reply.type === "error") {
      const error = rejection(reply);
      this.#fail(error);
      throw error;
    }
    if (reply.type === "enrolled" || reply.type === "authenticated") this.#phase = reply.type;
    return reply as Response<K>;
  }
}
