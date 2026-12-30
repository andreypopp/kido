import { call, TransportError } from '../client.ts';
import type { DashboardSnapshot, LogEntry, LogTarget } from '../dashboard-types.ts';
import { mount } from './view.tsx';

type Services = DashboardSnapshot['services'];
const root = document.querySelector<HTMLElement>('#root')!;
const snapshot = call('dashboard', 'snapshot', { reload: false });
const open = call('dashboard', 'open', { reload: false });
const readServices = call('dashboard', 'services', { reload: false });
const readLogs = call('dashboard', 'logs', { reload: false });
const life = new AbortController();
const disconnected = { kind: 'disconnected', reason: 'The service feed is not available.' } satisfies Services;
const reconnecting = { kind: 'reconnecting', reason: disconnected.reason } satisfies Services;
let dashboard: ReturnType<typeof mount> | undefined;
let next: ReturnType<typeof setTimeout> | undefined;
window.addEventListener('pagehide', () => {
  life.abort();
  clearTimeout(next);
  dashboard?.dispose();
}, { once: true });

void snapshot(life.signal).then(value => {
  if (life.signal.aborted) return;
  const initial = value as DashboardSnapshot;
  dashboard = mount(root, {
    async launch(id) { await open(id, life.signal); },
    async logs(target: LogTarget, signal) { return await readLogs(target, AbortSignal.any([signal, life.signal])) as LogEntry[]; },
  });
  let current = initial.services;
  function update(services: Services) {
    current = services;
    dashboard?.update({ ...initial, services });
  }
  update(current);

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
      if (error instanceof TransportError && error.cause.type === 'failed' && (error.cause.status === 404 || error.cause.status === 409)) {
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
