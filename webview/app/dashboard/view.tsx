import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Band } from '../../ui/band.tsx';
import { LineField } from '../../ui/line-field.tsx';
import { Page } from '../../ui/page.tsx';
import { TextButton } from '../../ui/text-button.tsx';
import { Arrow, AppArea } from './app-area.tsx';
import './view.css';

import type { DashboardService as Entry, DashboardSnapshot, DashboardTable, LaunchPlace, ListedApp as App, LogEntry, LogTarget, Opened } from '../dashboard-types.ts';

type FileRow = Extract<Entry, { path: string }>;
type Connection = Exclude<Entry, FileRow>;
type Service = { id: string; name: string; row: FileRow | (Connection & { kind: 'ready' }) };

export type Actions = {
  /** A call whose `signal` aborts before its turn does not go. */
  launch(id: string, place: LaunchPlace, signal?: AbortSignal): Promise<Opened>;
  /** The app which the page starts with; none is home. */
  start?: string;
  /** What the page shows now, by the reader's own change. */
  show(app: App | undefined): void;
  /** Gives the taker of the sidebar's picks; `""` is home. */
  picks(take: (record: string) => Promise<void>): void;
  /** The focus goes to the float of an undocked app which the sidebar picked. */
  float(app: App): Promise<Opened>;
  logs(target: LogTarget, signal: AbortSignal): Promise<readonly LogEntry[]>;
  tables(signal: AbortSignal): Promise<readonly DashboardTable[]>;
};
const appIdLabel = (app: App) => app.id + (app.kind === 'directory' ? '/' : '');
const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const shortTime = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

/** The rows which are services: a connection which is not ready is a client, or does not take calls yet. */
function serviceRows(rows: readonly Entry[]) {
  const occurrences = new Map<string, number>();
  // A running service keeps its ID over a new connection.
  const id = (kind: 'service' | 'file', value: string) => {
    const occurrence = occurrences.get(`${kind}:${value}`) ?? 0;
    occurrences.set(`${kind}:${value}`, occurrence + 1);
    return `${kind}:${occurrence}:${value}`;
  };
  return rows.flatMap((row): Service[] => {
    if ('path' in row) return [{ id: id('file', row.path), name: fileName(row.path).replace(/\.ts$/, ''), row }];
    return row.kind === 'ready' ? [{ id: id('service', row.name), name: row.name, row: { ...row, kind: row.kind } }] : [];
  });
}

function recoverId(id: string | undefined, oldIds: readonly string[], visible: readonly string[]) {
  const available = new Set(visible);
  if (id !== undefined && available.has(id)) return id;
  const index = oldIds.findIndex(key => key === id);
  if (index >= 0) {
    for (let i = index + 1; i < oldIds.length; i++) if (available.has(oldIds[i])) return oldIds[i];
    for (let i = index - 1; i >= 0; i--) if (available.has(oldIds[i])) return oldIds[i];
  }
  return undefined;
}

/** `path:line:column` of the first stack frame in the file of the failure. */
function where(path: string, stack = '') {
  for (const line of stack.split('\n')) {
    const at = line.indexOf(`${path}:`);
    const found = /^\s+at /.test(line) && at >= 0 && /^:\d+:\d+/.exec(line.slice(at + path.length));
    if (found) return path + found[0];
  }
  return path;
}

/** The output of a service, read again each second. It follows the end unless the reader scrolled up. */
function Output({ read, target, name }: { read: Actions['logs']; target: LogTarget; name: string }) {
  const [entries, setEntries] = useState<readonly LogEntry[]>([]);
  const [scrollable, setScrollable] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const end = useRef(true);
  // The place which last decided `end`: a scroll event can come after the content grew.
  const place = useRef(0);
  // The entries from the first visible one on, with their places: WebKit has no scroll anchoring.
  const held = useRef<readonly (readonly [Element, number])[]>([]);
  function look() {
    const node = scroll.current;
    if (!node || node.scrollTop === place.current) return;
    place.current = node.scrollTop;
    end.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 1;
  }
  function follow() {
    const node = scroll.current;
    if (!node || !end.current) return;
    node.scrollTop = node.scrollHeight;
    place.current = node.scrollTop;
  }
  function hold() {
    const node = scroll.current;
    look();
    if (!node || end.current) return;
    const top = node.getBoundingClientRect().top;
    held.current = Array.from(node.querySelectorAll('li'), row => [row, row.getBoundingClientRect()] as const)
      .filter(([, box]) => box.bottom > top).map(([row, box]) => [row, box.top] as const);
  }
  useEffect(() => {
    const life = new AbortController();
    let next: ReturnType<typeof setTimeout> | undefined;
    let shown: string | undefined;
    async function poll() {
      try {
        const found = await read(target, life.signal);
        if (life.signal.aborted) return;
        const text = JSON.stringify(found);
        if (text !== shown) {
          hold();
          shown = text;
          setEntries(found);
        }
      } catch {}
      if (!life.signal.aborted) next = setTimeout(() => { void poll(); }, 1000);
    }
    void poll();
    return () => { life.abort(); clearTimeout(next); };
  }, []);
  const some = entries.length > 0;
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    const resize = () => {
      setScrollable(node.scrollHeight > node.clientHeight);
      follow();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    observer.observe(node.firstElementChild!);
    return () => observer.disconnect();
  }, [some]);
  useLayoutEffect(() => {
    if (!some) {
      end.current = true;
      place.current = 0;
      return;
    }
    follow();
    const kept = held.current.find(([row]) => row.isConnected);
    if (kept) scroll.current!.scrollTop += kept[0].getBoundingClientRect().top - kept[1];
    held.current = [];
  }, [entries]);
  if (!some) return null;
  // Two files can export one name.
  const files = new Set(entries.map(entry => entry.file)).size > 1;
  // A key stays with its entry when older ones go away at the top.
  const equal = new Map<string, number>();
  const keys = entries.map(entry => {
    const key = JSON.stringify([entry.time, entry.file, entry.text]);
    equal.set(key, (equal.get(key) ?? 0) + 1);
    return `${equal.get(key)}${key}`;
  });
  return <div className="output">
    <div className="output-scroll" ref={scroll} onScroll={look} {...(scrollable && { role: 'region', 'aria-label': `Output of ${name}`, tabIndex: 0 })}>
      <ol className="log">{entries.map((entry, i) => <li key={keys[i]} className={entry.level}>
        <time dateTime={new Date(entry.time).toISOString()}>{shortTime.format(entry.time)}</time>
        <span className="text">{files && <span className="secondary">{entry.file} </span>}{entry.text}</span>
      </li>)}</ol>
    </div>
  </div>;
}

function Words({ name, words }: { name: string; words: readonly string[] }) {
  if (!words.length) return null;
  return <><dt>{name}</dt><dd>{[...new Set(words)].map(word => <code key={word}>{word}</code>)}</dd></>;
}

function Running({ name, connection, tools, readTables }: { name: string; connection: string; tools: readonly string[]; readTables: Actions['tables'] }) {
  const [tables, setTables] = useState<readonly string[]>([]);
  useEffect(() => {
    const life = new AbortController();
    readTables(life.signal).then(found => {
      if (!life.signal.aborted) setTables(found.filter(table => table.service === name).map(table => table.name));
    }, () => {});
    return () => life.abort();
  }, [connection]);
  return <dl><Words name="Tools" words={tools} /><Words name="Tables" words={tables} /></dl>;
}

function Detail({ service: { name, row }, readLogs, readTables }: { service: Service; readLogs: Actions['logs']; readTables: Actions['tables'] }) {
  return <div className="detail">
    {row.kind === 'failed' && <><code className="where">{where(row.path, row.stack)}</code><div className="reason">{row.error}</div></>}
    {row.kind === 'starting' && <div className="secondary">{row.step}</div>}
    {row.kind === 'ready' && <Running name={row.name} connection={row.key} tools={row.tools} readTables={readTables} />}
    <Output read={readLogs} target={row.kind === 'ready' ? { name: row.name } : { file: fileName(row.path) }} name={name} />
  </div>;
}

function ServiceRow({ service, open, toggle, readLogs, readTables }: { service: Service; open: boolean; toggle(): void; readLogs: Actions['logs']; readTables: Actions['tables'] }) {
  const { id, name, row } = service;
  return <>
    <button type="button" className="ko-row row service" data-entry={id} aria-expanded={open} onClick={toggle}>
      <span className={`row-name ${row.kind === 'starting' ? 'secondary' : ''}`}>{name}</span>
      <span className="ko-row-info">{row.kind === 'failed' && !open ? row.error : ''}</span>
      {row.kind === 'failed' && <span className="state"><i aria-hidden="true" className="ko-dot ko-dot-error" />Failed</span>}
      {row.kind === 'starting' && <span className="state">Starting…</span>}
    </button>
    {open && <Band width="pane" tint="neutral" bar={row.kind === 'failed' ? 'error' : 'none'}><Detail service={service} readLogs={readLogs} readTables={readTables} /></Band>}
  </>;
}

const inField = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select'));

/** Focus which the reader moves: it scrolls into view. */
function move(node: HTMLElement | null | undefined) {
  node?.focus({ preventScroll: true });
  node?.scrollIntoView({ block: 'nearest' });
}

function Dashboard({ snapshot, actions }: { snapshot: DashboardSnapshot; actions: Actions }) {
  const { project, apps, issues, services, place } = snapshot;
  const states = place?.states ?? {};
  const [query, setQuery] = useState('');
  // A field which shows stays: only Escape and Clear hide it, in a short list.
  const [filtering, setFiltering] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  const [open, setOpen] = useState<string>();
  /** The app in the app area; none is home. `user` says that the reader chose it here. */
  const [selected, setSelected] = useState<{ id: string; user: boolean } | undefined>(() => actions.start === undefined ? undefined : { id: actions.start, user: false });
  /** The apps which have a frame, in the order of their first selection: a moved iframe loads again. */
  const [loaded, setLoaded] = useState<readonly string[]>(() => actions.start === undefined ? [] : [actions.start]);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const launching = useRef(new Set<string>());
  /** Counts the reader's choices of what shows: an older launch does not replace a newer one. */
  const choice = useRef(0);
  /** A picked record which the list does not have yet. */
  const wanted = useRef<{ record: string; at: number }>(undefined);
  const field = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  /** The focus of home, which the return from an app gives back. */
  const left = useRef<HTMLElement | null>(null);
  const previous = useRef<HTMLElement[]>([]);
  const position = useRef<number | undefined>(undefined);
  const current = selected?.id;
  const name = fileName(project.replace(/\/+$/, '')) || project;
  const entries = () => Array.from(content.current!.querySelectorAll<HTMLElement>('[data-entry]'));

  const live = services.kind === 'live';
  const items = live ? serviceRows(services.rows) : [];
  const failed = items.filter(item => item.row.kind === 'failed');
  // The order of the unfolded list.
  const sorted = [...failed, ...items.filter(item => item.row.kind !== 'failed')];
  // The details never move to another service.
  if (live && open !== undefined && !items.some(item => item.id === open)) setOpen(undefined);

  const search = query.trim().toLowerCase();
  const matches = !search ? apps : apps.filter(app => [app.name, app.description, appIdLabel(app)].some(text => text.toLowerCase().includes(search)));
  if (!filtering && (apps.length > 8 || query !== '')) setFiltering(true);
  // An app which goes from the list leaves the app area.
  if (current !== undefined && !apps.some(app => app.id === current)) setSelected(undefined);

  function clear() {
    setQuery('');
    setFiltering(false);
  }

  async function launch(id: string, place: LaunchPlace) {
    if (launching.current.has(id)) return;
    launching.current.add(id);
    setPending(new Set(launching.current));
    // The app leaves the frames: it does not run twice.
    if (place !== 'frame') drop(id);
    const at = ++choice.current;
    try {
      const opened = await actions.launch(id, place);
      if ('frame' in opened && at === choice.current) show(id);
    } catch {
      // The host has the reason, and the tile shows it.
    } finally {
      launching.current.delete(id);
      setPending(new Set(launching.current));
    }
  }
  function select(id: string) {
    // An app which has a pane gets the focus there, and home stays.
    if (states[id]?.state === 'undocked') void launch(id, 'frame');
    else show(id);
  }
  function show(id: string) {
    choice.current++;
    setSelected({ id, user: true });
    setLoaded(loaded => loaded.includes(id) ? loaded : [...loaded, id]);
  }
  function home() {
    choice.current++;
    setSelected(undefined);
  }
  function drop(id: string) {
    setLoaded(loaded => loaded.filter(other => other !== id));
    setSelected(selected => selected?.id === id ? undefined : selected);
  }

  // A pick of the sidebar is done when its view is drawn; until then the page selects nothing.
  const [pick, setPick] = useState<{ done(): void }>();
  const picking = useRef<{ done(): void }>(undefined);
  const take = useRef<(record: string) => Promise<void>>(async () => {});
  take.current = record => new Promise(done => {
    picking.current?.done();
    const next = { done };
    picking.current = next;
    setPick(next);
    const app = apps.find(app => app.record === record);
    if (app) picked(app);
    else {
      home();
      if (record) wanted.current = { record, at: choice.current };
    }
  });
  function picked(app: App) {
    if (states[app.id]?.state !== 'undocked') {
      show(app.id);
      return;
    }
    home();
    const at = choice.current;
    void actions.float(app).then(opened => { if ('frame' in opened && at === choice.current) show(app.id); }, () => {});
  }
  // The next list after the pick shows its app, or ends the wait for it.
  useEffect(() => {
    const pending = wanted.current;
    wanted.current = undefined;
    const app = pending?.at === choice.current && apps.find(app => app.record === pending.record);
    if (app) picked(app);
  }, [apps]);
  useEffect(() => actions.picks(record => take.current(record)), []);
  const shown = useRef<string | null | undefined>(null);
  useEffect(() => {
    const back = current === undefined && typeof shown.current === 'string';
    const changed = current !== shown.current;
    shown.current = current;
    if (back) left.current?.focus({ preventScroll: true });
    if (picking.current) {
      if (picking.current === pick) {
        picking.current = undefined;
        pick.done();
      }
    } else if (changed) actions.show(apps.find(app => app.id === current));
  }, [current, pick]);

  useLayoutEffect(() => { content.current!.inert = current !== undefined; }, [current]);
  useLayoutEffect(() => {
    function remember(event: FocusEvent) {
      focused.current = event.target instanceof HTMLElement && content.current?.contains(event.target) ? event.target : null;
      if (focused.current) left.current = focused.current;
      position.current = focused.current?.dataset.entry === undefined ? undefined : focused.current.getBoundingClientRect().top + content.current!.scrollTop;
    }
    let frame = 0;
    function keepVisible() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const node = focused.current;
        if (node?.dataset.entry !== undefined && node === document.activeElement) {
          node.scrollIntoView({ block: 'nearest' });
          position.current = node.getBoundingClientRect().top + content.current!.scrollTop;
        }
      });
    }
    document.addEventListener('focusin', remember);
    window.addEventListener('resize', keepVisible);
    // After the listener: the field which hides must be known as the focused node.
    field.current?.focus();
    return () => { cancelAnimationFrame(frame); document.removeEventListener('focusin', remember); window.removeEventListener('resize', keepVisible); };
  }, []);
  useLayoutEffect(() => {
    const nodes = entries();
    const last = focused.current;
    if (last && !last.isConnected && document.activeElement === document.body && document.hasFocus()) {
      const id = last.dataset.entry;
      const next = id === undefined ? undefined : recoverId(id, previous.current.map(node => node.dataset.entry!), nodes.map(node => node.dataset.entry!));
      (nodes.find(node => node.dataset.entry === next) ?? field.current ?? nodes[0])?.focus();
    } else if (last?.dataset.entry !== undefined && last === document.activeElement) {
      const top = last.getBoundingClientRect().top + content.current!.scrollTop;
      if (top !== position.current) last.scrollIntoView({ block: 'nearest' });
      position.current = last.getBoundingClientRect().top + content.current!.scrollTop;
    }
    previous.current = nodes;
  });

  const keys = useRef<(event: KeyboardEvent) => void>(() => {});
  keys.current = event => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    if (current !== undefined) {
      // WebKit reaches no button with Tab.
      const buttons = Array.from(document.querySelectorAll<HTMLElement>('.app-area:not([inert]) > header button, .app-area:not([inert]) > .under button'));
      const index = buttons.indexOf(event.target as HTMLElement);
      const next = event.key !== 'Tab' ? undefined : index >= 0 ? buttons[index + (event.shiftKey ? -1 : 1)]
        : event.target === document.body ? buttons[event.shiftKey ? buttons.length - 1 : 0] : undefined;
      if (next) {
        event.preventDefault();
        next.focus();
      }
      return;
    }
    // A long list keeps its field.
    if (event.key === 'Escape' && (query || filtering && apps.length <= 8)) {
      event.preventDefault();
      clear();
      return;
    }
    if (inField(event.target)) return;
    if (event.target === document.body && event.key === 'Tab' && !event.shiftKey) {
      const first = content.current!.querySelector<HTMLElement>('button:enabled,input:enabled');
      if (first) {
        event.preventDefault();
        move(first);
      }
      return;
    }
    if (event.target === document.body && !event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      move(entries()[0]);
      return;
    }
    const slash = event.key === '/';
    if (!apps.length || !slash && !/^[\p{L}\p{N}]$/u.test(event.key)) return;
    event.preventDefault();
    flushSync(() => {
      setFiltering(true);
      if (!slash) setQuery(query + event.key);
    });
    const node = field.current;
    node?.focus();
    if (!slash) node?.setSelectionRange(node.value.length, node.value.length);
  };
  useLayoutEffect(() => {
    const listener = (event: KeyboardEvent) => keys.current(event);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  /** The arrows in the grid, by the columns which the layout has now. */
  function tileKeys(key: string, tile: HTMLElement) {
    const tiles = Array.from(content.current!.querySelectorAll<HTMLElement>('.launch'));
    const index = tiles.indexOf(tile), columns = tiles.filter(other => other.getBoundingClientRect().top === tiles[0].getBoundingClientRect().top).length;
    const row = (at: number) => Math.floor(at / columns);
    if (key === 'ArrowLeft') move(index % columns ? tiles[index - 1] : undefined);
    else if (key === 'ArrowRight') move(row(index + 1) === row(index) ? tiles[index + 1] : undefined);
    else if (key === 'ArrowUp') move(row(index) ? tiles[index - columns] : field.current);
    else if (row(index) < row(tiles.length - 1)) move(tiles[Math.min(index + columns, tiles.length - 1)]);
    else move(entries()[entries().indexOf(tiles[tiles.length - 1]) + 1]);
  }

  function rowKeys(event: ReactKeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.nativeEvent.isComposing || event.defaultPrevented) return;
    const target = event.target;
    const entry = target instanceof HTMLButtonElement ? target.dataset.entry : undefined;
    if (event.metaKey) {
      // WebKit gives no click for ⌘-Return on a button.
      if (event.key === 'Enter' && !event.shiftKey && !event.repeat && entry?.startsWith('app:')) {
        event.preventDefault();
        void launch(entry.slice(4), 'tab');
      }
      return;
    }
    if (event.key === 'Tab') {
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:enabled,input:enabled,[tabindex="0"]'));
      const index = controls.findIndex(control => control === target);
      const next = index < 0 ? undefined : controls[index + (event.shiftKey ? -1 : 1)];
      if (next) {
        event.preventDefault();
        move(next);
      }
      return;
    }
    if (event.shiftKey || entry === undefined) return;
    if (event.key === 'Enter' && event.repeat) event.preventDefault();
    if (!/^Arrow(Up|Down|Left|Right)$/.test(event.key)) return;
    event.preventDefault();
    if (entry.startsWith('app:')) {
      tileKeys(event.key, target as HTMLElement);
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') return;
    const nodes = entries();
    const index = nodes.indexOf(target as HTMLElement);
    move(event.key === 'ArrowDown' ? nodes[index + 1] : index ? nodes[index - 1] : field.current);
  }

  const names = apps.map(app => app.name.toLowerCase());
  const unlisted = issues.filter(issue => !apps.some(app => app.id === issue.id));
  const running = items.filter(item => item.row.kind === 'ready').length;
  const summary = running < items.length ? `${running} of ${items.length} services run`
    : items.length === 1 ? '1 service runs' : `${items.length} services run`;
  const serviceRow = (service: Service) => <ServiceRow key={service.id} service={service} open={service.id === open} toggle={() => setOpen(service.id === open ? undefined : service.id)} readLogs={actions.logs} readTables={actions.tables} />;
  const fold = <button key="fold" type="button" className="ko-row row fold" data-entry="fold" aria-expanded={unfolded} onClick={() => setUnfolded(!unfolded)}>
    <span className="ko-row-info">{summary}</span><span className="chev" aria-hidden="true">›</span>
  </button>;

  // WebKit leaves the focus on the body at a click, and Down then goes to the first row.
  function focusClicked(event: ReactMouseEvent) {
    (event.target as Element).closest<HTMLElement>('[data-entry]')?.focus({ preventScroll: true });
  }

  return <Page><div className="shell"><div className="dashboard" ref={content} onKeyDown={rowKeys} onClick={focusClicked}><div className="home">
    <header><h1 title={project}>{name}</h1></header>
    {filtering && <div className="filter"><LineField state="rest" kind="exact" value={query} inputRef={field} onChange={setQuery} placeholder="Filter" label="Filter" hint="/" onKeyDown={event => {
      if (event.altKey || event.ctrlKey || event.shiftKey || event.nativeEvent.isComposing) return;
      if (event.key === 'ArrowDown' && !event.metaKey) {
        event.preventDefault();
        move(entries()[0]);
      }
      if (event.key === 'Enter' && !event.repeat && matches[0]) {
        event.preventDefault();
        if (event.metaKey) void launch(matches[0].id, 'tab');
        else select(matches[0].id);
      }
    }} /></div>}
    {apps.length === 0 && <div className="empty"><strong>No apps yet</strong><div>Ask your agent to make an app for this project. Or add a file to <code>.koapp/apps</code>, for example <code>todo.ts</code>.</div></div>}
    {matches.length > 0 && <div className="tiles">{matches.map(app => {
      const state = pending.has(app.id) ? { state: 'starting' as const } : states[app.id];
      return <div key={app.id} className="tile"><button type="button" className="ko-row launch" data-entry={`app:${app.id}`}
        title="Command-click opens a tab." onClick={event => { if (event.metaKey) void launch(app.id, 'tab'); else select(app.id); }}>
        <span>
          <span className="app-name">{app.name}{names.indexOf(app.name.toLowerCase()) !== names.lastIndexOf(app.name.toLowerCase()) && <code>{appIdLabel(app)}</code>}</span>
          {app.description && <span className="app-info">{app.description}</span>}
          {state?.state === 'undocked' && <span className="app-state">Undocked</span>}
          {state?.state === 'starting' && <span className="app-state">Starting…</span>}
          {state?.state === 'failed' && <><span className="app-state"><i aria-hidden="true" className="ko-dot ko-dot-error" />Problem</span><span className="app-info reason">{state.reason}</span></>}
        </span>
      </button>
      {state?.state !== 'undocked' && <button type="button" className="undock" aria-label={`Undock ${app.name}`} title="Undock" onClick={event => {
        // This button goes with the undocked state, and the focus must not go with it.
        event.currentTarget.parentElement!.querySelector<HTMLElement>('.launch')!.focus({ preventScroll: true });
        void launch(app.id, 'float');
      }}><Arrow /></button>}</div>;
    })}</div>}
    {apps.length > 0 && matches.length === 0 && <div className="under nomatch secondary">No app matches “{query}”. <TextButton kind="main" onClick={() => {
      flushSync(clear);
      move(field.current ?? entries()[0]);
    }}>Clear</TextButton></div>}
    {unlisted.map((issue, i) => <Fragment key={`${i}:${issue.id}`}>
      <div className="row issue"><span className="row-name">{issue.id}</span><span className="ko-row-info" /><span className="state"><i aria-hidden="true" className="ko-dot ko-dot-error" />Problem</span></div>
      <div className="under reason">{issue.message}</div>
    </Fragment>)}
    {(!live || items.length > 0) && <div className="foot">
      {services.kind === 'live'
        ? (unfolded ? [fold, ...sorted.map(serviceRow)] : [...failed.map(serviceRow), fold])
        : services.kind === 'connecting' ? <div className="under secondary">Services start…</div>
        : services.kind === 'unavailable' ? <div className="under secondary" role="status">{services.reason}</div>
        : <div className="under" role="status"><span className="reason">Services do not run.</span> <span className="secondary">{services.kind === 'failed' ? services.reason : 'koapp starts them again…'}</span></div>}
    </div>}
  </div></div><section className="main" data-shown={current === undefined ? undefined : ''}>
    {loaded.map(id => <AppArea key={id} project={name} name={apps.find(app => app.id === id)?.name ?? id} shown={selected?.id === id ? selected : null}
      open={signal => actions.launch(id, 'frame', signal)} gone={() => drop(id)} home={home} undock={() => void launch(id, 'float')} />)}
  </section></div></Page>;
}

export function mount(root: HTMLElement, actions: Actions) {
  const react = createRoot(root);
  return {
    update(snapshot: DashboardSnapshot): void { react.render(<Dashboard snapshot={snapshot} actions={actions} />); },
    dispose(): void { react.unmount(); },
  };
}
