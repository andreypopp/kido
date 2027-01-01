// Kido.app gives the page six open requests, so the streams of all frames go over one stream of the page.
declare const __APP_BUILD__: string;

type Message = { id: number; status?: number; text?: string; end?: true };
type Op = { open: number; path: string } | { close: number };
type Carried = { receive(message: Message): void; lost(): void };

/** Reads the text of an event stream in any parts, and gives each event. */
export function eventParser(emit: (type: string, data: string) => void) {
  let rest = '', type = '', data: string[] = [];
  return (text: string) => {
    // A CR at the end can be the first half of a CR LF.
    const lines = (rest + text).split(/\r\n|\n|\r(?!$)/);
    rest = lines.pop()!;
    for (const line of lines) {
      if (!line) {
        if (data.length) emit(type || 'message', data.join('\n'));
        type = '';
        data = [];
        continue;
      }
      const colon = line.indexOf(':');
      const name = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (name === 'event') type = value;
      else if (name === 'data') data.push(value);
    }
  };
}

const carried = new Map<number, Carried>();
let shared: EventSource | undefined, page = '', ready = false, posting = false, last = 0;
let waiting: Op[] = [];

/** The opens and closes go in their order, with one request at a time. */
async function post() {
  if (!ready || posting || !waiting.length) return;
  posting = true;
  // The host refuses a body of more than 64 KiB.
  let count = 1, size = JSON.stringify(waiting[0]).length + 2;
  while (count < waiting.length && (size += JSON.stringify(waiting[count]).length + 1) <= 65536) count++;
  const to = page, body = JSON.stringify(waiting.splice(0, count));
  try {
    const response = await fetch(`/@app/@streams?page=${to}`, { method: 'POST', body,
      headers: { 'Content-Type': 'application/json', 'X-App-Build': __APP_BUILD__ } });
    if (!response.ok && to === page) lose();
  } catch {
    if (to === page) lose();
  }
  posting = false;
  void post();
}

function connect() {
  if (shared) return;
  page = Math.random().toString(36).slice(2);
  shared = new EventSource(`/@app/@streams?page=${page}`);
  shared.onopen = () => { ready = true; void post(); };
  shared.onmessage = event => {
    const message = JSON.parse(event.data) as Message;
    carried.get(message.id)?.receive(message);
  };
  shared.onerror = lose;
}

function lose() {
  shared?.close();
  shared = undefined;
  ready = false;
  waiting = [];
  for (const source of [...carried.values()]) source.lost();
}

/** The `EventSource` of one frame, for the URLs under `base`; `close` ends all of its sources. */
export function frameStreams(window_: Window & typeof globalThis, base: string) {
  const own = new Set<EventSource>();
  class Source extends window_.EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSED = 2;
    readonly withCredentials = false;
    readonly url: string;
    readyState = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: Event) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    #id = 0;
    #retry: ReturnType<typeof setTimeout> | undefined;
    #path: string;
    #parse: (text: string) => void = () => {};

    constructor(address: string | URL) {
      super();
      const url = new window_.URL(address, window_.location.href);
      if (url.protocol !== location.protocol || url.host !== location.host || !url.pathname.startsWith(`${base}/`)) {
        throw new window_.DOMException('A frame opens only the streams of its app.', 'SecurityError');
      }
      this.url = url.href;
      this.#path = url.pathname + url.search;
      own.add(this as unknown as EventSource);
      this.#open();
    }

    #open() {
      connect();
      this.#id = ++last;
      carried.set(this.#id, this);
      waiting.push({ open: this.#id, path: this.#path });
      void post();
    }

    #fire(event: Event) {
      this.dispatchEvent(event);
      if (event.type !== 'open' && event.type !== 'message' && event.type !== 'error') return;
      try { this[`on${event.type}`]?.call(this, event); }
      catch (error) { window_.reportError(error); }
    }

    receive({ status, text, end }: Message) {
      if (status === 200) {
        this.readyState = 1;
        this.#parse = eventParser((type, data) => {
          if (this.readyState !== 2) this.#fire(new window_.MessageEvent(type, { data }));
        });
        this.#fire(new window_.Event('open'));
      } else if (status !== undefined) {
        carried.delete(this.#id);
        own.delete(this as unknown as EventSource);
        this.readyState = 2;
        this.#fire(new window_.Event('error'));
      }
      if (text !== undefined) this.#parse(text);
      if (end) this.lost();
    }

    lost() {
      carried.delete(this.#id);
      if (this.readyState === 2) return;
      this.readyState = 0;
      this.#retry = setTimeout(() => this.#open(), 3000);
      this.#fire(new window_.Event('error'));
    }

    close() {
      clearTimeout(this.#retry);
      this.readyState = 2;
      own.delete(this as unknown as EventSource);
      if (!carried.delete(this.#id)) return;
      waiting.push({ close: this.#id });
      void post();
    }
  }
  return {
    EventSource: Source as unknown as typeof EventSource,
    close() { for (const source of [...own]) source.close(); },
  };
}
