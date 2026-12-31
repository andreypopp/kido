import { call, TransportError } from '../client.ts';
import type { AppList, DashboardSnapshot, DashboardTable, LogEntry, LogTarget, Opened, PlaceState } from '../dashboard-types.ts';
import { appsFeed } from './apps-feed.ts';
import { mount } from './view.tsx';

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
  dashboard = mount(root, {
    async launch(id, place) {
      try {
        const { pane } = await open(id, place, life.signal) as Opened;
        // Kido.app moves the focus only while this page has it.
        window.ko?.focus?.(pane);
      } finally { await updatePlace(); }
    },
    async logs(target: LogTarget, signal) { return await readLogs(target, AbortSignal.any([signal, life.signal])) as LogEntry[]; },
    async tables(signal) { return await readTables(AbortSignal.any([signal, life.signal])) as DashboardTable[]; },
  });
  let current = initial.services;
  let inventory: Pick<DashboardSnapshot, 'apps' | 'issues'> = initial;
  let place: PlaceState | undefined;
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
