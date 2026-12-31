import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Band } from '../../ui/band.tsx';
import { LineField } from '../../ui/line-field.tsx';
import { Page } from '../../ui/page.tsx';
import { TextButton } from '../../ui/text-button.tsx';
import './view.css';

import type { DashboardApp as App, DashboardService as Entry, DashboardSnapshot, DashboardTable, LaunchPlace, LogEntry, LogTarget } from '../dashboard-types.ts';

type FileRow = Extract<Entry, { path: string }>;
type Connection = Exclude<Entry, FileRow>;
type Service = { id: string; name: string; row: FileRow | (Connection & { kind: 'ready' }) };

type Actions = {
  launch(id: string, place: LaunchPlace): Promise<void>;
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

function Dashboard({ snapshot, launchApp, readLogs, readTables }: { snapshot: DashboardSnapshot; launchApp: Actions['launch']; readLogs: Actions['logs']; readTables: Actions['tables'] }) {
  const { project, apps, issues, services, place } = snapshot;
  const [query, setQuery] = useState('');
  // A field which shows stays: only Escape and Clear hide it, in a short list.
  const [filtering, setFiltering] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  const [open, setOpen] = useState<string>();
  const [failure, setFailure] = useState<{ id: string; reason: string }>();
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const launching = useRef(new Set<string>());
  const field = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  const previous = useRef<HTMLElement[]>([]);
  const position = useRef<number | undefined>(undefined);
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

  function clear() {
    setQuery('');
    setFiltering(false);
  }

  useLayoutEffect(() => {
    function remember(event: FocusEvent) {
      focused.current = event.target instanceof HTMLElement && content.current?.contains(event.target) ? event.target : null;
      position.current = focused.current?.dataset.entry === undefined ? undefined : focused.current.getBoundingClientRect().top + window.scrollY;
    }
    let frame = 0;
    function keepVisible() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const node = focused.current;
        if (node?.dataset.entry !== undefined && node === document.activeElement) {
          node.scrollIntoView({ block: 'nearest' });
          position.current = node.getBoundingClientRect().top + window.scrollY;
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
      const top = last.getBoundingClientRect().top + window.scrollY;
      if (top !== position.current) last.scrollIntoView({ block: 'nearest' });
      position.current = last.getBoundingClientRect().top + window.scrollY;
    }
    previous.current = nodes;
  });

  const keys = useRef<(event: KeyboardEvent) => void>(() => {});
  keys.current = event => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    if (event.key === 'Escape' && (query || filtering)) {
      event.preventDefault();
      clear();
      return;
    }
    if (inField(event.target)) return;
    if (event.target === document.body && event.key === 'Tab' && !event.shiftKey) {
      // WebKit reaches no button with Tab.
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
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const nodes = entries();
    const index = nodes.indexOf(target as HTMLElement);
    move(event.key === 'ArrowDown' ? nodes[index + 1] : index ? nodes[index - 1] : field.current);
  }
  async function launch(id: string, place: LaunchPlace) {
    if (launching.current.has(id)) return;
    launching.current.add(id);
    setPending(new Set(launching.current));
    setFailure(undefined);
    try {
      await launchApp(id, place);
    } catch (error) {
      setFailure({ id, reason: error instanceof Error ? error.message : String(error) });
    } finally {
      launching.current.delete(id);
      setPending(new Set(launching.current));
    }
  }

  const names = apps.map(app => app.name.toLowerCase());
  const unlisted = issues.filter(issue => !apps.some(app => app.id === issue.id));
  const running = items.filter(item => item.row.kind === 'ready').length;
  const summary = running < items.length ? `${running} of ${items.length} services run`
    : items.length === 1 ? '1 service runs' : `${items.length} services run`;
  const serviceRow = (service: Service) => <ServiceRow key={service.id} service={service} open={service.id === open} toggle={() => setOpen(service.id === open ? undefined : service.id)} readLogs={readLogs} readTables={readTables} />;
  const fold = <button key="fold" type="button" className="ko-row row fold" data-entry="fold" aria-expanded={unfolded} onClick={() => setUnfolded(!unfolded)}>
    <span className="chev" aria-hidden="true">›</span><span className="ko-row-info">{summary}</span>
  </button>;

  // WebKit leaves the focus on the body at a click, and Down then goes to the first row.
  function focusClicked(event: ReactMouseEvent) {
    (event.target as Element).closest<HTMLElement>('[data-entry]')?.focus({ preventScroll: true });
  }

  return <Page><div className="dashboard" ref={content} onKeyDown={rowKeys} onClick={focusClicked}>
    <header><h1 title={project}>{fileName(project.replace(/\/+$/, '')) || project}</h1></header>
    {filtering && <div className="filter"><LineField state="rest" kind="exact" value={query} inputRef={field} onChange={setQuery} placeholder="Filter" label="Filter" hint="/" onKeyDown={event => {
      if (event.altKey || event.ctrlKey || event.shiftKey || event.nativeEvent.isComposing) return;
      if (event.key === 'ArrowDown' && !event.metaKey) {
        event.preventDefault();
        move(entries()[0]);
      }
      if (event.key === 'Enter' && !event.repeat && matches[0]) {
        event.preventDefault();
        void launch(matches[0].id, event.metaKey ? 'tab' : 'beside');
      }
    }} /></div>}
    {apps.length === 0 && <div className="empty"><strong>No apps yet</strong><div>Ask your agent to make an app for this project. Or add a file to <code>.koapp/apps</code>, for example <code>todo.ts</code>.</div></div>}
    {matches.map(app => {
      const shown = place?.open === app.id;
      const opening = place?.starting === app.id || pending.has(app.id);
      const reason = failure?.id === app.id ? failure.reason : issues.find(issue => issue.id === app.id)?.message;
      return <Fragment key={app.id}>
        <button type="button" className="ko-row row app" data-entry={`app:${app.id}`} aria-current={shown ? 'true' : undefined}
          title={shown ? 'Shown at the right' : 'Open at the right. Command-click opens a tab.'} onClick={event => { void launch(app.id, event.metaKey ? 'tab' : 'beside'); }}>
          <span className="row-name">{app.name}{names.indexOf(app.name.toLowerCase()) !== names.lastIndexOf(app.name.toLowerCase()) && <code>{appIdLabel(app)}</code>}</span>
          <span className="ko-row-info">{app.description}</span>
          {opening ? <span className="state">Opening…</span> : reason !== undefined && <span className="state"><i aria-hidden="true" className="ko-dot ko-dot-error" />Problem</span>}
        </button>
        {!opening && reason !== undefined && <div className="under reason" role="alert">{reason}</div>}
        {place?.kept?.id === app.id && <div className="under secondary" role="alert">{place.kept.reason}</div>}
      </Fragment>;
    })}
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
  </div></Page>;
}

export function mount(root: HTMLElement, { launch, logs, tables }: Actions) {
  const react = createRoot(root);
  return {
    update(snapshot: DashboardSnapshot): void { react.render(<Dashboard snapshot={snapshot} launchApp={launch} readLogs={logs} readTables={tables} />); },
    dispose(): void { react.unmount(); },
  };
}
