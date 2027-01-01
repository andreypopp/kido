import { call, ko, TransportError } from '../client.ts';
import type { AppList, DashboardSnapshot, DashboardTable, ListedApp, LogEntry, LogTarget, Opened, PlaceState } from '../dashboard-types.ts';
import { appsFeed } from './apps-feed.ts';
import { mount } from './view.tsx';

declare const __APP_BUILD__: string;
type Services = DashboardSnapshot['services'];
const root = document.querySelector<HTMLElement>('#root')!;
const snapshot = call('dashboard', 'snapshot', { reload: false });
const open = call('dashboard', 'open', { reload: false });
const readPlace = call('dashboard', 'place', { reload: false });
const readServices = call('dashboard', 'services', { reload: false });
const readLogs = call('dashboard', 'logs', { reload: false });
const readApps = call('dashboard', 'apps', { reload: false });
const readTables = call('dashboard', 'tables', { reload: false });
const life = new AbortController();
const disconnected = { kind: 'disconnected', reason: 'The service feed is not available.' } satisfies Services;
const reconnecting = { kind: 'reconnecting', reason: disconnected.reason } satisfies Services;
let dashboard: ReturnType<typeof mount> | undefined;
let next: ReturnType<typeof setTimeout> | undefined;
let nextApps: ReturnType<typeof setTimeout> | undefined;
// The app refuses a pick of a page with no listener, so this one is there before the first wait.
let take: ((record: string) => Promise<void>) | undefined;
let early: { record: string; done(): void } | undefined;
ko.onSelect(({ id }) => take ? take(id) : new Promise<void>(done => {
  early?.done();
  early = { record: id, done };
}));

// Each pick, selection and launch is newer than the focus which an older one asked for.
let turn = 0;
let dropFocus = () => {};
const newer = () => { dropFocus(); return ++turn; };
/** Kido.app moves the focus only while this page has it. Only a pick of the sidebar waits for that. */
function focusPane(pane: string, wait: boolean) {
  if (document.hasFocus()) window.ko?.focus?.(pane);
  else if (wait) {
    const focus = () => { dropFocus(); window.ko?.focus?.(pane); };
    const timer = setTimeout(() => dropFocus(), 5000);
    window.addEventListener('focus', focus);
    dropFocus = () => { clearTimeout(timer); window.removeEventListener('focus', focus); };
  }
}
// After the focus went to the float which a pick named, the sidebar shows home again.
let floated: 'asked' | 'gone' | undefined;
window.addEventListener('blur', () => { if (floated && !document.hasFocus()) floated = 'gone'; });
window.addEventListener('focus', () => {
  if (floated !== 'gone') return;
  floated = undefined;
  ko.select({ id: '' });
});
window.addEventListener('pagehide', () => {
  life.abort();
  clearTimeout(next);
  clearTimeout(nextApps);
  dashboard?.dispose();
}, { once: true });

/** The host serves this page no more. */
function gone(error: unknown) {
  return error instanceof TransportError && error.cause.type === 'failed' && (error.cause.status === 404 || error.cause.status === 409);
}

void snapshot(life.signal).then(value => {
  if (life.signal.aborted) return;
  const initial = value as DashboardSnapshot;
  // The host takes one launch at a time.
  let last: Promise<unknown> = Promise.resolve();
  function queue<T>(run: () => Promise<T>) {
    const done = last.then(run);
    last = done.catch(() => {});
    return done;
  }
  // The app which shows is kept for a reload of this page; another build of the host has other launches.
  const key = 'koapp.dashboard.shown';
  let restored: string | undefined;
  try {
    const [build, id] = JSON.parse(localStorage.getItem(key)!) as string[];
    if (build === __APP_BUILD__) restored = id;
  } catch {}
  const seed = ko.selected?.id;
  const first = initial.apps.find(app => seed === undefined ? app.id === restored : app.record === seed);
  const undocked = first && initial.place?.states[first.id]?.state === 'undocked';
  const start = undocked ? undefined : first?.id;
  // Kido.app gives a page which loads a pick only as `ko.selected`.
  if (undocked && seed !== undefined) early ??= { record: seed, done() {} };
  function launch(id: string, place: 'frame' | 'float' | 'tab', signal?: AbortSignal, picked = false) {
    const asked = newer();
    return queue(async () => {
      signal?.throwIfAborted();
      try {
        const opened = await open(id, place, life.signal) as Opened;
        if ('pane' in opened && (!picked || asked === turn)) focusPane(opened.pane, picked);
        return opened;
      } finally { void updatePlace(); }
    });
  }
  dashboard = mount(root, {
    start,
    launch,
    float(app: ListedApp) {
      floated = 'asked';
      return launch(app.id, 'frame', undefined, true);
    },
    show(app) {
      newer();
      floated = undefined;
      ko.select(app ? { id: app.record, title: app.title } : { id: '' });
      try { localStorage.setItem(key, JSON.stringify([__APP_BUILD__, app?.id])); } catch {}
    },
    picks(taker) {
      take = record => { newer(); floated = undefined; return taker(record); };
      if (early) void take(early.record).then(early.done);
      early = undefined;
    },
    async logs(target: LogTarget, signal) { return await readLogs(target, AbortSignal.any([signal, life.signal])) as LogEntry[]; },
    async tables(signal) { return await readTables(AbortSignal.any([signal, life.signal])) as DashboardTable[]; },
  });
  let current = initial.services;
  let inventory: Pick<DashboardSnapshot, 'apps' | 'issues'> = initial;
  let place: PlaceState | undefined = initial.place;
  function update(services: Services) {
    current = services;
    dashboard?.update({ ...initial, ...inventory, services, place });
  }
  async function updatePlace() {
    try {
      place = await readPlace(AbortSignal.any([life.signal, AbortSignal.timeout(19000)])) as PlaceState;
      if (!life.signal.aborted) update(current);
    } catch {}
  }
  void updatePlace();
  update(current);

  const feed = appsFeed(initial);
  async function pollApps() {
    try {
      const list = feed(await readApps(AbortSignal.any([life.signal, AbortSignal.timeout(19000)])) as AppList);
      if (list && !life.signal.aborted) {
        inventory = list;
        update(current);
      }
    } catch (error) {
      // Else the service feed shows that the host does not answer.
      if (gone(error)) return;
    }
    await updatePlace();
    if (!life.signal.aborted) nextApps = setTimeout(() => { void pollApps(); }, 2000);
  }
  nextApps = setTimeout(() => { void pollApps(); }, 2000);

  async function poll() {
    if (life.signal.aborted) return;
    if (current.kind === 'disconnected') update(reconnecting);
    const request = new AbortController();
    const timeout = setTimeout(() => request.abort(), 19000);
    const stale = setTimeout(() => {
      if (current.kind === 'live') update(reconnecting);
    }, 3000);
    try {
      const services = await readServices(AbortSignal.any([request.signal, life.signal])) as Services;
      request.signal.throwIfAborted();
      if (life.signal.aborted) return;
      update(services);
    } catch (error) {
      if (life.signal.aborted) return;
      if (gone(error)) {
        update({ kind: 'unavailable', reason: 'This dashboard no longer has a service feed.' });
        return;
      }
      update(disconnected);
    } finally {
      clearTimeout(stale);
      clearTimeout(timeout);
    }
    next = setTimeout(() => { void poll(); }, 1000);
  }
  void poll();
}, () => {
  if (life.signal.aborted) return;
  root.setAttribute('role', 'alert');
  root.textContent = 'Cannot load the dashboard.';
});
