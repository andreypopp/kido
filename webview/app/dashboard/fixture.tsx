import type { DashboardApp, DashboardService, DashboardSnapshot, DashboardTable, LogEntry } from '../dashboard-types.ts';
import { mount } from './view.tsx';

const connectedAt = Date.UTC(2025, 11, 29, 10, 21, 4);
const connection = (name: string, tools: string[], key = name) =>
  ({ kind: 'ready', key, name, connectedAt, tools }) as const;
const calendar = connection('calendar', ['calendar.week']);
const todo = connection('todo', ['todo.list', 'todo.add', 'todo.done']);
const notes = connection('notes', ['notes.read']);
const client = { kind: 'connected', key: 'koa', name: 'koa', connectedAt, tools: [] } as const;
const tasks = {
  kind: 'failed', path: '.koapp/services/tasks.ts', error: 'Cannot find name \'assignee\'.\n<script>not markup</script>',
  stack: 'Error: at .koapp/services/tasks.ts:1:1 in the message\n    at table (.koapp/services/tasks.ts:14:9)\n    at load (.koapp/services/tasks.ts:3:1)',
} as const;
const mail = { kind: 'starting', path: '.koapp/services/mail.ts', step: 'Define table "Message"' } as const;
const app = (id: string, name: string, description = ''): DashboardApp => ({ id, kind: 'directory', name, description });
const apps = [
  app('calendar', 'Calendar', 'Meetings and deadlines for the week'),
  app('daily-notes', 'Daily notes', 'Read the team log and add an entry, then read what changed since yesterday'),
  app('inbox', 'inbox'),
  app('release', 'Release checklist'),
  app('todo', 'Todo', 'Assign tasks and track work in progress'),
  { ...app('todo.ts', 'todo'), kind: 'file' } as const,
  app('timer', 'timer'),
];
const names = ['Calendar', 'Daily notes', 'inbox', 'Release checklist', 'Todo', 'timer', 'Standup', 'Budget', 'Reading list', 'On call'];
const many = Array.from({ length: 40 }, (_, i) => app(`app-${i}`, names[i % 10] + (i < 10 ? '' : ` ${Math.floor(i / 10) + 1}`), i % 2 ? '' : 'What the app does'));
const live = (...rows: DashboardService[]) => ({ kind: 'live', rows }) as const;
const initial: DashboardSnapshot = {
  project: '/Users/user/Workspace/agenda', apps, issues: [],
  services: live(calendar, client, tasks, todo),
};
const presets = {
  initial: {},
  usual: { place: { open: 'todo' } },
  good: { services: live(calendar, client, todo, notes), place: { open: 'todo' } },
  one: { services: live(calendar, client) },
  onlyClients: { services: live(client) },
  noServices: { services: live() },
  nine: { apps: many.slice(0, 9) },
  eight: { apps: many.slice(0, 8) },
  many: { apps: many, services: live(calendar, todo, notes), place: { open: 'app-4' } },
  emptyApps: { apps: [], services: live() },
  starting: { services: live(mail, calendar, todo), place: { starting: 'calendar' } },
  startingFailed: { services: live(mail, calendar, tasks, todo) },
  connecting: { services: { kind: 'connecting' } },
  brokerFailed: { services: { kind: 'failed', reason: 'Cannot open the database. Permission denied.' } },
  disconnected: { services: { kind: 'disconnected', reason: 'Connection refused.' } },
  reconnecting: { services: { kind: 'reconnecting', reason: 'Connection refused.' } },
  unavailable: { services: { kind: 'unavailable', reason: 'The service snapshot is too large.' } },
  kept: { place: { open: 'todo', kept: { id: 'daily-notes', reason: 'Todo asks before it closes. Close it, then open Daily notes again.' } } },
  issues: { issues: [{ id: 'inbox', message: 'Cannot read entry: <example>' }, { id: 'broken.ts', message: 'Expected a regular file.' }] },
  recovered: { services: live(calendar, client, connection('tasks', []), todo) },
  noCalendar: { services: live(client, tasks, todo) },
  calendarAgain: { services: live(connection('calendar', ['calendar.week'], 'calendar-2'), client, tasks, todo) },
  todoAgain: { services: live(calendar, client, connection('todo', ['todo.list', 'todo.add', 'todo.done'], 'todo-2'), notes), place: { open: 'todo' } },
  appsGone: { apps: apps.filter(item => item.id !== 'inbox') },
} satisfies Record<string, Partial<DashboardSnapshot>>;

const at = (second: number) => Date.UTC(2025, 11, 29, 10, 23, second);
const line = (second: number, text: string, level: LogEntry['level'] = 'info'): LogEntry => ({ time: at(second), level, file: 'todo.ts', text });
let log: LogEntry[] = [];
const sample = [line(1, 'start'), line(4, 'Connection lost. The service starts again.', 'warn'), line(5, 'start(): no such column\n    at start (.koapp/services/todo.ts:42:19)', 'error')];
const full = Array.from({ length: 200 }, (_, i) => line(1, `line ${i}`));
const logs = {
  none: [], sample, full,
  moved: Array.from({ length: 200 }, (_, i) => line(1, `line ${i + 5}`)),
  long: [...sample, line(6, 'word '.repeat(60) + 'x'.repeat(300))],
} satisfies Record<string, LogEntry[]>;
let tables: DashboardTable[] | undefined = [{ service: 'todo', name: 'tasks' }, { service: 'todo', name: 'people' }, { service: 'calendar', name: 'events' }];
let tableReads = 0;
const opened: [string, string][] = [];
let launching: { resolve(): void; reject(error: Error): void } | undefined;
let hold = false;
const root = document.querySelector<HTMLElement>('#root')!;
let dashboard: ReturnType<typeof mount>;
function start(name: keyof typeof presets) {
  dashboard = mount(root, {
    async logs() { return log; },
    async tables() {
      tableReads++;
      if (!tables) throw new Error('Cannot read the tables.');
      return tables;
    },
    async launch(id, place) {
      opened.push([id, place]);
      if (hold) await new Promise<void>((resolve, reject) => { launching = { resolve, reject }; });
    },
  });
  dashboard.update({ ...initial, ...presets[name] });
}
Object.assign(window, {
  fixture: {
    opened,
    update: (name: keyof typeof presets) => dashboard.update({ ...initial, ...presets[name] }),
    // The render and its effects are done after the next frame.
    mount: (name: keyof typeof presets) => {
      dashboard.dispose();
      log = [];
      start(name);
      return new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)));
    },
    log: (name: keyof typeof logs) => { log = logs[name]; },
    hold: (value: boolean) => { hold = value; },
    reject: (message: string) => launching!.reject(new Error(message)),
    resolve: () => launching!.resolve(),
    noTables: () => { tables = undefined; },
    tableReads: () => tableReads,
  },
});
start('initial');
