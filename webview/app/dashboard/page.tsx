import { call } from '../client.ts';
import type { DashboardSnapshot } from '../dashboard-types.ts';
import { mount } from './view.tsx';

const root = document.querySelector<HTMLElement>('#root')!;
const snapshot = call('dashboard', 'snapshot');
const open = call('dashboard', 'open');
void snapshot().then(value => {
  const dashboard = mount(root, { async launch(id) { await open(id); } });
  dashboard.update(value as DashboardSnapshot);
}, () => {
  root.setAttribute('role', 'alert');
  root.textContent = 'Cannot load the dashboard.';
});
