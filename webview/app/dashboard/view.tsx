import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { Band } from '../../ui/band.tsx';
import { LineField } from '../../ui/line-field.tsx';
import { Page } from '../../ui/page.tsx';
import { TextButton } from '../../ui/text-button.tsx';
import './view.css';

import type { DashboardApp as App, DashboardService as Entry, DashboardSnapshot, LaunchPlace, LogEntry, LogTarget } from '../dashboard-types.ts';

type FileRow = Extract<Entry, { path: string }>;
type Connection = Exclude<Entry, FileRow>;
const isFile = (row: Entry): row is FileRow => row.kind === 'failed' || row.kind === 'starting';

type Actions = {
  launch(id: string, place: LaunchPlace): Promise<void>;
  logs(target: LogTarget, signal: AbortSignal): Promise<readonly LogEntry[]>;
};
const appIdLabel = (app: App) => app.id + (app.kind === 'directory' ? '/' : '');
const appPath = (app: App) => `.koapp/apps/${app.id}${app.kind === 'directory' ? '/page.ts' : ''}`;
const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const rowLabel = (row: Entry) => isFile(row) ? fileName(row.path) : row.title || row.name;
function keyedRows(rows: readonly Entry[]) {
  const occurrences = new Map<string, number>();
  return rows.map(row => {
    if (!isFile(row)) return { row, id: `connection:${row.key}` };
    const occurrence = occurrences.get(row.path) ?? 0;
    occurrences.set(row.path, occurrence + 1);
    return { row, id: `file:${occurrence}:${row.path}` };
  });
}
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const includes = (value: string | undefined, query: string) => value?.toLowerCase().includes(query) ?? false;
const connectedTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const shortTime = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const titleAndName = (row: Connection) => JSON.stringify([rowLabel(row), row.name]);

function duplicates(values: readonly string[]) {
  const seen = new Set<string>(), repeated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return repeated;
}

function recoverId(id: string | undefined, oldIds: readonly string[], visible: readonly string[]) {
  const available = new Set(visible);
  if (id !== undefined && available.has(id)) return id;
  const index = oldIds.findIndex(key => key === id);
  if (index >= 0) {
    for (let i = index + 1; i < oldIds.length; i++) if (available.has(oldIds[i])) return oldIds[i];
    for (let i = index - 1; i >= 0; i--) if (available.has(oldIds[i])) return oldIds[i];
  }
  return visible[0];
}

function Details({ row }: { row: Entry }) {
  if (row.kind === 'failed') return <div className="detail">
    <strong>{row.path}</strong><div className="reason">{row.error}</div>
    {row.stack && <pre className="stack">{row.stack}</pre>}
  </div>;
  if (row.kind === 'starting') return <div className="detail">
    <strong>{row.path}</strong><div className="secondary">{row.step}</div>
  </div>;
  return <div className="detail">
    <strong>{rowLabel(row)}</strong>
    {row.description && <div className="secondary">{row.description}</div>}
    <div className="tools">{row.tools.length ? [...new Set(row.tools)].map(name => <code key={name}>{name}</code>) : <span className="secondary">No tools registered</span>}</div>
    <div className="ko-facts">
      <span><span className="ko-fact-key">Name</span>{row.name}</span>
      <span><span className="ko-fact-key">Connected</span><time dateTime={new Date(row.connectedAt).toISOString()}>{connectedTime.format(row.connectedAt)}</time></span>
    </div>
    {row.id !== undefined && <div className="ko-facts"><span><span className="ko-fact-key">ID</span>{row.id}</span></div>}
  </div>;
}

/** The log of the selected row, read again each second. `update` runs before each new list shows. */
function useLog(read: Actions['logs'], row: Entry, id: string, update: () => void) {
  const file = isFile(row) ? fileName(row.path) : undefined;
  const name = isFile(row) ? undefined : row.name;
  const [log, setLog] = useState<{ key: string; entries: readonly LogEntry[] }>();
  const key = JSON.stringify([id, file, name]);
  useEffect(() => {
    const life = new AbortController();
    let next: ReturnType<typeof setTimeout> | undefined;
    let shown: string | undefined;
    async function poll() {
      try {
        const entries = await read(file === undefined ? { name: name! } : { file }, life.signal);
        if (life.signal.aborted) return;
        const text = JSON.stringify(entries);
        if (text !== shown) {
          update();
          shown = text;
          setLog({ key, entries });
        }
      } catch {}
      if (!life.signal.aborted) next = setTimeout(() => { void poll(); }, 1000);
    }
    void poll();
    return () => { life.abort(); clearTimeout(next); };
  }, [key]);
  return log?.key === key ? log.entries : undefined;
}

function Log({ entries }: { entries: readonly LogEntry[] }) {
  if (!entries.length) return <div className="log secondary">No output yet.</div>;
  // Two files can export one name.
  const files = new Set(entries.map(entry => entry.file)).size > 1;
  // A key stays with its entry when older ones go away at the top.
  const equal = new Map<string, number>();
  const keys = entries.map(entry => {
    const key = JSON.stringify([entry.time, entry.file, entry.text]);
    equal.set(key, (equal.get(key) ?? 0) + 1);
    return `${equal.get(key)}${key}`;
  });
  return <ol className="log" aria-label="Output">{entries.map((entry, i) => <li key={keys[i]} className={entry.level}>
    <time dateTime={new Date(entry.time).toISOString()}>{shortTime.format(entry.time)}</time>
    <span className="level">{entry.level}</span>
    <span className="text">{files && <span className="secondary">{entry.file} </span>}{entry.text}</span>
  </li>)}</ol>;
}

function Inspector({ row, id, read }: { row: Entry; id: string; read: Actions['logs'] }) {
  const scroll = useRef<HTMLDivElement>(null);
  // Whether the reader is at the end of a log, and the last place which decided it.
  const end = useRef(false);
  const place = useRef(0);
  const logged = useRef(false);
  // The entries from the first visible one on, with their places: WebKit has no scroll anchoring.
  const held = useRef<readonly (readonly [Element, number])[]>([]);
  const [scrollable, setScrollable] = useState(false);

  // A scroll event can come after the content grew: only a place which changed is news of the reader.
  function look() {
    const node = scroll.current;
    if (!node || !logged.current || node.scrollTop === place.current) return;
    place.current = node.scrollTop;
    end.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 1;
  }
  function follow() {
    const node = scroll.current;
    if (!node || !end.current) return;
    node.scrollTop = node.scrollHeight;
    place.current = node.scrollTop;
  }

  const entries = useLog(read, row, id, () => {
    const node = scroll.current;
    look();
    if (!node || end.current) return;
    const top = node.getBoundingClientRect().top;
    const rows = Array.from(node.querySelectorAll('.log li'), row => [row, row.getBoundingClientRect()] as const);
    // Above the log the details are in view, and they do not move.
    held.current = !rows.length || rows[0][1].top >= top ? []
      : rows.filter(([, box]) => box.bottom > top).map(([row, box]) => [row, box.top] as const);
  });
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node || !node.firstElementChild) return;
    const resize = () => {
      setScrollable(node.scrollHeight > node.clientHeight);
      follow();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    end.current = logged.current = false;
    place.current = 0;
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [id]);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    // A log opens at its newest entries, unless the reader has moved since the selection.
    if (!entries?.length) end.current = false;
    else if (!logged.current) {
      place.current = node.scrollTop;
      end.current = node.scrollTop === 0;
    }
    logged.current = !!entries?.length;
    follow();
    const kept = held.current.find(([row]) => row.isConnected);
    if (kept) node.scrollTop += kept[0].getBoundingClientRect().top - kept[1];
    held.current = [];
  }, [entries]);
  return <div className="inspector"><div className="inspector-scroll" ref={scroll} onScroll={look} role="region" aria-label="Service details" tabIndex={scrollable ? 0 : -1}>
    <Band width="pane" tint="neutral" bar="none"><Details row={row} />{entries && (entries.length > 0 || isFile(row)) && <Log entries={entries} />}</Band>
  </div></div>;
}

function ServiceRow({ row, id, selected, duplicate, sameName, select }: { row: Entry; id: string; selected: boolean; duplicate: boolean; sameName: boolean; select(): void }) {
  const label = rowLabel(row);
  const title = row.kind === 'starting' ? `${label} · ${row.step}` : row.kind === 'failed' ? label : `${label} · ${row.name} · ${connectedTime.format(row.connectedAt)}`;
  const [word, tone] = row.kind === 'failed' ? ['Failed', 'ko-dot-error'] : row.kind === 'starting' ? ['Starting', ''] : row.kind === 'ready' ? ['Ready', 'ko-dot-running'] : ['Connected', ''];
  return <button type="button" className="ko-row service" data-entry={id} aria-pressed={selected} title={title} onClick={select}>
    <span className="service-label">
      <span className={`ko-row-info service-name ${row.kind === 'starting' ? 'secondary' : ''}`}>{duplicate && !isFile(row) ? row.name : label}</span>
      {sameName && !isFile(row) && <span className="short-time">{shortTime.format(row.connectedAt)}</span>}
    </span>
    <span className="state"><i aria-hidden="true" className={`ko-dot ${tone}`} />{word}</span>
    <span className="amount">{!isFile(row) && count(row.tools.length, 'tool')}</span>
  </button>;
}

function Dashboard({ snapshot, launchApp, readLogs }: { snapshot: DashboardSnapshot; launchApp: Actions['launch']; readLogs: Actions['logs'] }) {
  const [view, setView] = useState<'apps' | 'services'>('apps');
  const [appsQuery, setAppsQuery] = useState('');
  const [servicesQuery, setServicesQuery] = useState('');
  const [selection, setSelection] = useState<string>();
  const priorIds = useRef<readonly string[]>([]);
  const [launchIssue, setLaunchIssue] = useState<{ id: string; reason: string }>();
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const launching = useRef(new Set<string>());
  const field = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  const previous = useRef<HTMLButtonElement[]>([]);
  const position = useRef<number | undefined>(undefined);
  const appsScroll = useRef<number | null>(null);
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
    return () => { cancelAnimationFrame(frame); document.removeEventListener('focusin', remember); window.removeEventListener('resize', keepVisible); };
  }, []);
  useLayoutEffect(() => {
    if (view === 'apps' && appsScroll.current !== null) {
      content.current?.querySelector<HTMLButtonElement>('header button')?.focus({ preventScroll: true });
      window.scrollTo(0, appsScroll.current);
    } else {
      window.scrollTo(0, 0);
      (field.current ?? content.current?.querySelector('header button'))?.focus();
    }
  }, [view]);
  useLayoutEffect(() => {
    const entries = Array.from(content.current?.querySelectorAll<HTMLButtonElement>('[data-entry]') ?? []);
    const last = focused.current;
    if (last && !last.isConnected && document.activeElement === document.body && document.hasFocus()) {
      const id = last.dataset.entry;
      const next = id === undefined ? undefined : recoverId(id, previous.current.map(node => node.dataset.entry!), entries.map(node => node.dataset.entry!));
      (entries.find(node => node.dataset.entry === next) ?? field.current ?? content.current?.querySelector('header button'))?.focus();
    } else if (last?.dataset.entry !== undefined && last === document.activeElement) {
      const top = last.getBoundingClientRect().top + window.scrollY;
      if (top !== position.current) last.scrollIntoView({ block: 'nearest' });
      position.current = last.getBoundingClientRect().top + window.scrollY;
    }
    previous.current = entries;
  });
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      const target = event.target;
      if (event.key === '/' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.isComposing && field.current && !(target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select')))) {
        event.preventDefault();
        field.current.focus();
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  const { project, apps, issues, services, place } = snapshot;
  const home = view === 'apps';
  const query = home ? appsQuery : servicesQuery;
  const filter = home ? setAppsQuery : setServicesQuery;
  const search = query.trim().toLowerCase();
  const appMatches = !home ? [] : !search ? apps : apps.filter(app => includes(appIdLabel(app), search) || includes(app.name, search) || (app.kind === 'directory' && includes(app.description, search)));
  const live = services.kind === 'live';
  const rows = live ? services.rows : [];
  const serviceSearch = servicesQuery.trim().toLowerCase();
  const keyed = keyedRows(rows);
  const serviceMatches = !serviceSearch ? keyed : keyed.filter(({ row }) => isFile(row)
    ? includes(rowLabel(row), serviceSearch) || includes(row.kind === 'failed' ? row.error : row.step, serviceSearch)
    : includes(row.name, serviceSearch) || includes(row.title, serviceSearch) || includes(row.description, serviceSearch) || row.tools.some(tool => includes(tool, serviceSearch)));
  const visibleIds = serviceMatches.map(({ id }) => id);
  const selectedId = live ? recoverId(selection, priorIds.current, visibleIds) : selection;
  if (selectedId !== selection) setSelection(selectedId);
  useLayoutEffect(() => {
    if (live) priorIds.current = visibleIds;
  });
  const selected = serviceMatches.find(({ id }) => id === selectedId);

  function navigate() {
    if (home) appsScroll.current = window.scrollY;
    setView(home ? 'services' : 'apps');
  }
  function moveFocus(event: ReactKeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.nativeEvent.isComposing || event.defaultPrevented) return;
    const target = event.target;
    if (event.metaKey) {
      // WebKit gives no click for ⌘-Return on a button.
      const id = home && event.key === 'Enter' && !event.shiftKey && !event.repeat && target instanceof HTMLButtonElement ? target.dataset.entry : undefined;
      if (id !== undefined) {
        event.preventDefault();
        void launch(id, 'tab');
      }
      return;
    }
    if (event.key === 'Tab') {
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:enabled,input:enabled,[tabindex="0"]'));
      const index = controls.findIndex(control => control === target);
      if (index < 0) return;
      const candidates = event.shiftKey ? controls.slice(0, index).reverse() : controls.slice(index + 1);
      const next = candidates.find(control => control.getAttribute('aria-disabled') !== 'true');
      if (next) {
        event.preventDefault();
        next.focus({ preventScroll: true });
        next.scrollIntoView({ block: 'nearest' });
      }
      return;
    }
    if (event.shiftKey || !(target instanceof HTMLButtonElement) || !target.dataset.entry) return;
    if (event.key === 'Enter' && event.repeat) event.preventDefault();
    if (!event.key.startsWith('Arrow')) return;
    const entries = previous.current;
    const index = entries.indexOf(target);
    const columns = home && entries[1]?.offsetTop === entries[0]?.offsetTop ? 2 : 1;
    let next: HTMLElement | null | undefined;
    switch (event.key) {
      case 'ArrowDown':
        if (home && index + columns - index % columns < entries.length) next = entries[Math.min(index + columns, entries.length - 1)];
        else if (!home) next = entries[index + 1];
        break;
      case 'ArrowUp': next = index < columns ? field.current : entries[index - columns]; break;
      case 'ArrowLeft': if (home && index % columns > 0) next = entries[index - 1]; break;
      case 'ArrowRight': if (home && index % columns < columns - 1) next = entries[index + 1]; break;
    }
    if (home || event.key === 'ArrowUp' || event.key === 'ArrowDown') event.preventDefault();
    next?.focus({ preventScroll: true });
    next?.scrollIntoView({ block: 'nearest' });
  }
  async function launch(id: string, place: LaunchPlace) {
    if (launching.current.has(id)) return;
    launching.current.add(id);
    setPending(new Set(launching.current));
    setLaunchIssue(undefined);
    try {
      await launchApp(id, place);
    } catch (error) {
      setLaunchIssue({ id, reason: error instanceof Error ? error.message : String(error) });
    } finally {
      launching.current.delete(id);
      setPending(new Set(launching.current));
    }
  }
  const connections = home ? [] : rows.filter(row => !isFile(row));
  const toolNames = new Set<string>();
  let ready = 0;
  for (const row of connections) {
    if (row.kind === 'ready') ready++;
    for (const tool of row.tools) toolNames.add(tool);
  }
  const failures = rows.filter(row => row.kind === 'failed').length;
  const duplicateApps = duplicates(home ? apps.map(app => app.name.toLowerCase()) : []);
  const duplicateServices = duplicates(connections.map(rowLabel));
  const sameNamedServices = duplicates(connections.map(titleAndName));
  const filterLabel = home ? 'Filter apps' : 'Filter services and tools';
  const results = home ? appMatches.length : serviceMatches.length;
  const health = { live: 'Live', connecting: 'Connecting…', failed: 'Failed', unavailable: 'Unavailable', disconnected: 'Disconnected', reconnecting: 'Disconnected' }[services.kind];
  return <Page><div className={`dashboard ${view}`} ref={content} onKeyDown={moveFocus}>
    <header>
      {!home && <TextButton kind="rest" label="Back to Apps" onClick={navigate}>‹ Apps</TextButton>}
      <h1>{home ? 'Apps' : 'Services'}</h1>
      <span className="dir" title={home || services.kind === 'unavailable' ? project : `${project.replace(/\/$/, '')}/.koapp/db`}><bdi>{project}</bdi></span>
      {home ? <TextButton kind="rest" label="Services" onClick={navigate}>Services ›</TextButton> : <span className="health" role="status">{health}</span>}
    </header>
    {!home && services.kind === 'live' && rows.length > 0 && <div className="totals">
      {count(connections.length, 'connection')} · {ready} ready · {count(toolNames.size, 'tool')}{failures > 0 && <span> · {failures} failed</span>}
    </div>}
    {(home ? apps.length > 0 : rows.length > 0) && <>
      <div className="filter"><LineField key={view} state="rest" kind="exact" value={query} inputRef={field} onChange={filter} placeholder={filterLabel} label={filterLabel} hint="/" onKeyDown={event => {
        if (event.altKey || event.ctrlKey || event.shiftKey || event.nativeEvent.isComposing) return;
        if (event.metaKey) {
          if (event.key === 'Enter' && !event.repeat && home && appMatches[0]) void launch(appMatches[0].id, 'tab');
          return;
        }
        if (event.key === 'Escape') filter('');
        if (event.key === 'ArrowDown' && previous.current[0]) {
          event.preventDefault();
          previous.current[0].focus();
        }
        if (event.key === 'Enter' && !event.repeat) {
          if (home && appMatches[0]) void launch(appMatches[0].id, 'beside');
          else if (!home && serviceMatches[0]) setSelection(serviceMatches[0].id);
        }
      }} /></div>
      {results === 0 && <div className="nomatch">No matches<TextButton kind="main" onClick={() => { filter(''); field.current?.focus(); }}>Clear filter</TextButton></div>}
    </>}
    {home ? <>
      {apps.length === 0 && <div className="empty"><strong>No apps yet</strong><div>Add an app to <code>.koapp/apps</code>.<br />For example, use <code>todo.ts</code> or <code>todo/page.ts</code>.</div></div>}
      {appMatches.length > 0 && <div className="tiles">{appMatches.map(app => {
        const name = app.name;
        return <button type="button" key={app.id} className="ko-row launch" data-entry={app.id} title={`Open ${appPath(app)} beside the dashboard. ⌘-click opens a new tab.`} aria-disabled={pending.has(app.id)} tabIndex={pending.has(app.id) ? -1 : undefined} onClick={event => { void launch(app.id, event.metaKey ? 'tab' : 'beside'); }}>
          <span><span className="app-name">{name}{duplicateApps.has(name.toLowerCase()) && <code>{appIdLabel(app)}</code>}</span>
            {app.kind === 'directory' && app.description && <span className="app-info secondary">{app.description}</span>}</span>
        </button>;
      })}</div>}
      {(issues.length > 0 || launchIssue || place?.kept) && <div className="issues"><Band tint="neutral" bar="warning" width="pane">
        {issues.map(issue => <div key={issue.id}><strong>{issue.id}</strong><div className="reason">{issue.message}</div></div>)}
        {launchIssue && <div role="alert"><strong>Cannot open {launchIssue.id}.</strong><div className="reason">{launchIssue.reason}</div></div>}
        {place?.kept && <div role="alert" className="reason">{place.kept.reason}</div>}
      </Band></div>}
    </> : services.kind === 'live' ? <>
      {rows.length === 0 && <div className="empty"><strong>No services are connected.</strong><div>koapp loads services from <code>.koapp/services</code>.</div></div>}
      {serviceMatches.length > 0 && <div className="service-index">{serviceMatches.map(({ row, id }) => <ServiceRow key={id} id={id} row={row} selected={id === selectedId} duplicate={duplicateServices.has(rowLabel(row))} sameName={!isFile(row) && sameNamedServices.has(titleAndName(row))} select={() => setSelection(id)} />)}</div>}
      {selected && <Inspector {...selected} read={readLogs} />}
    </> : services.kind === 'unavailable' ? <div className="empty">{services.reason}</div> : services.kind !== 'connecting' && <Band tint="neutral" bar="warning" width="pane">
      <strong>{services.kind === 'failed' ? 'Cannot start the broker.' : 'Cannot reach the broker.'}</strong>
      <div className="reason secondary">{services.reason}{services.kind === 'reconnecting' && ' Reconnecting…'}</div>
    </Band>}
  </div></Page>;
}

export function mount(root: HTMLElement, { launch, logs }: Actions) {
  const react = createRoot(root);
  return {
    update(snapshot: DashboardSnapshot): void { react.render(<Dashboard snapshot={snapshot} launchApp={launch} readLogs={logs} />); },
    dispose(): void { react.unmount(); },
  };
}
