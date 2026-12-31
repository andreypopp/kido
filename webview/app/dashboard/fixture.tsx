import type { DashboardSnapshot, LogEntry } from '../dashboard-types.ts';
import { mount } from './view.tsx';

const live = {
  kind: 'live',
  rows: [
    { kind: 'ready', key: 'calendar-1', name: 'calendar', title: 'Calendar', description: 'Schedule and list workspace events.', id: '3573441a-58da-4407-b8a0-75b6918d5fa1', connectedAt: Date.UTC(2025, 11, 29, 10, 21, 4), tools: ['calendar.list', 'calendar.schedule'] },
    { kind: 'connected', key: 'koa', name: 'koa', connectedAt: Date.UTC(2025, 11, 29, 10, 23, 15), tools: [] },
    { kind: 'failed', path: '/Users/user/Workspace/agenda/.koapp/services/reminders.ts', error: 'Cannot find module \'./mail.ts\'.\n  <script>not markup</script>' },
    { kind: 'ready', key: 'todo', name: 'todo', title: 'Todo', description: 'Add, list, and complete todo items.', id: 'ae299e1e-c294-41b8-897d-63f4351a33f9', connectedAt: Date.UTC(2025, 11, 29, 10, 21, 5), tools: ['todo.add', 'todo.complete', 'todo.list'] },
    { kind: 'ready', key: 'calendar-2', name: 'calendar-copy', title: 'Calendar', connectedAt: Date.UTC(2025, 11, 29, 10, 24), tools: ['calendar.list'] },
  ],
} as const;
const initial: DashboardSnapshot = {
  project: '/Users/user/Workspace/agenda',
  apps: [
    { id: 'calendar', kind: 'directory', name: 'Calendar', description: 'See meetings and deadlines for the week.' },
    { id: 'daily-notes', kind: 'directory', name: 'Daily notes', description: 'Read the team log and add an entry.' },
    { id: 'inbox', kind: 'directory', name: 'inbox', description: '' },
    { id: 'release', kind: 'directory', name: 'Release checklist', description: '' },
    { id: 'standup', kind: 'directory', name: 'standup', description: 'See what changed since yesterday.' },
    { id: 'timer.ts', kind: 'file', name: 'timer', description: '' },
    { id: 'todo', kind: 'directory', name: 'Todo', description: 'Assign tasks and track work in progress.' },
  ],
  issues: [],
  services: { kind: 'live', rows: live.rows.slice(0, -1) },
};
const duplicateApps = [...initial.apps, { id: 'todo.ts', kind: 'file', name: 'todo', description: '' } as const];
const longError = Array.from({ length: 30 }, (_, i) => `Import failed at frame ${i + 1}.`).join('\n');
const sameName = { ...live.rows[4], key: 'calendar-3', name: 'calendar', connectedAt: Date.UTC(2025, 11, 29, 10, 25, 30) };
const presets = {
  initial: {},
  duplicates: { apps: duplicateApps, services: live },
  disconnectedWithApps: { apps: duplicateApps, services: { kind: 'disconnected', reason: 'Connection refused.' } },
  emptyApps: { apps: [] },
  whitespaceApp: { apps: [{ id: '  spaced.ts  ', kind: 'directory', name: '  spaced.ts  ', description: '' }] },
  filterNeighbors: { services: { kind: 'live', rows: [live.rows[0], live.rows[1], { ...live.rows[3], description: 'Schedule tasks.' }] } },
  sameNames: { services: { kind: 'live', rows: [live.rows[0], live.rows[4], sameName, { ...live.rows[3], tools: Array.from({ length: 10000 }, (_, i) => `todo.task${i}`) }] } },
  movedFocus: { services: { kind: 'live', rows: [...Array.from({ length: 30 }, (_, i) => ({ ...live.rows[1], key: `client-${i}`, name: `client-${i}` })), ...live.rows] } },
  appsAdded: { apps: [{ id: 'agenda', kind: 'directory', name: 'Agenda', description: '' }, ...initial.apps] },
  appsUnread: { issues: [{ id: '.koapp/apps', message: 'Cannot list the apps directory.' }] },
  kept: { place: { open: 'todo', kept: { id: 'calendar', reason: 'Todo asks before it closes. Close it, then open Calendar again.' } } },
  issues: { issues: [{ id: 'broken.ts', message: 'Cannot read entry: <example>' }] },
  emptyServices: { services: { kind: 'live', rows: [] } },
  stacked: { services: { kind: 'live', rows: [live.rows[0], { kind: 'failed', path: '/Users/user/Workspace/agenda/.koapp/services/todo.ts', error: 'start(): no such column: dueTO', stack: 'Error: start(): no such column: dueTO\n    at Object.start (.koapp/services/todo.ts:42:19)\n    at runDefinition (/usr/local/share/ko/webview/app/tools/service.ts:131:35)' }, { kind: 'starting', path: '/Users/user/Workspace/agenda/.koapp/services/mail.ts', step: 'Define table "Message" and its indexes' }] } },
  mailFailed: { services: { kind: 'live', rows: [live.rows[0], { kind: 'failed', path: '/Users/user/Workspace/agenda/.koapp/services/todo.ts', error: 'start(): no such column: dueTO', stack: 'Error: start(): no such column: dueTO\n    at Object.start (.koapp/services/todo.ts:42:19)\n    at runDefinition (/usr/local/share/ko/webview/app/tools/service.ts:131:35)' }, { kind: 'failed', path: '/Users/user/Workspace/agenda/.koapp/services/mail.ts', error: 'start(): boom', stack: 'Error: boom\n    at a\n    at b\n    at c\n    at d\n    at e' }] } },
  onlyFailure: { services: { kind: 'live', rows: [live.rows[2]] } },
  longFailure: { services: { kind: 'live', rows: [{ ...live.rows[2], error: longError }] } },
  longerFailures: { services: { kind: 'live', rows: [{ ...live.rows[2], error: `${longError}\nCaused by a missing import.` }, { ...live.rows[2], path: '/project/.koapp/services/another.ts', error: longError }] } },
  connecting: { services: { kind: 'connecting' } },
  disconnected: { services: { kind: 'disconnected', reason: 'Connection refused.' } },
  reconnecting: { services: { kind: 'reconnecting', reason: 'Connection refused.' } },
  brokerFailed: { services: { kind: 'failed', reason: 'Cannot open the database. Permission denied.' } },
  reordered: { services: { kind: 'live', rows: [live.rows[4], live.rows[0], { ...live.rows[1], kind: 'ready' }, live.rows[2], live.rows[3]] } },
  removeFirstCalendar: { services: { kind: 'live', rows: live.rows.slice(1) } },
  removeLastCalendar: { services: { kind: 'live', rows: live.rows.slice(1, -1) } },
} satisfies Record<string, Partial<DashboardSnapshot>>;
const at = (second: number) => Date.UTC(2025, 11, 29, 10, 23, second);
let log: LogEntry[] = [];
const sample: LogEntry[] = [
  { time: at(1), level: 'info', file: 'todo.ts', text: 'start' },
  { time: at(2), level: 'debug', file: 'todo.ts', text: 'opening <b>not markup</b>' },
  { time: at(3), level: 'info', file: 'todo.ts', text: '┌─────────┬────────┐\n│ (index) │ title  │\n├─────────┼────────┤\n│ 0       │ \'milk\' │\n└─────────┴────────┘' },
  { time: at(4), level: 'warn', file: 'todo.ts', text: 'Connection lost: Service connection closed. The service starts again.' },
  { time: at(5), level: 'error', file: 'todo.ts', text: 'start(): no such column: dueTO\n    at Object.start (.koapp/services/todo.ts:42:19)' },
];
const logs = {
  none: [],
  sample,
  long: [...sample, { time: at(6), level: 'info', file: 'todo.ts', text: 'word '.repeat(600) + 'x'.repeat(300) }],
  more: [...sample, { time: at(7), level: 'info', file: 'todo.ts', text: 'one more line' }],
  full: Array.from({ length: 200 }, (_, i) => ({ time: at(1), level: 'info' as const, file: 'todo.ts', text: `line ${i}` })),
  moved: Array.from({ length: 200 }, (_, i) => ({ time: at(1), level: 'info' as const, file: 'todo.ts', text: `line ${i + 5}` })),
} satisfies Record<string, LogEntry[]>;
const opened: [string, string][] = [];
let rejectLaunch: ((error: Error) => void) | undefined;
const dashboard = mount(document.querySelector<HTMLElement>('#root')!, {
  async logs() { return log; },
  async launch(id, place) {
    opened.push([id, place]);
    if (id === 'todo.ts') await new Promise<void>((_, reject) => { rejectLaunch = reject; });
  },
});
Object.assign(window, {
  fixture: {
    opened,
    rejectLaunch: () => rejectLaunch?.(new Error('Cannot open this app: <example>')),
    update: (name: keyof typeof presets) => dashboard.update({ ...initial, ...presets[name] }),
    log: (name: keyof typeof logs) => { log = logs[name]; },
  },
});
dashboard.update(initial);
