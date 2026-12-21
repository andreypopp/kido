import { type Scenarios } from "../scenario.ts";
import { fixtureTopic } from '../single-topic.ts';
import { stateIdle } from "../scenario-parts.ts";
import type { FixtureRecord as PageRecord } from '../row-harness.ts';
import type { JobSnapshot } from "../../records.ts";

const root = { id: "00000000-0000-7000-8000-000000000001", name: "ko" };
const sidebar = { id: "00000000-0000-7000-8000-0000000000a1", name: "sidebar-right" };
const now = 1794177132000;
const at = (hours: number, minutes: number) => new Date(new Date(now).setHours(hours, minutes, 0, 0)).getTime();
const esc = (code: string, text: string) => `\x1b[${code}m${text}\x1b[0m`;
const base64 = (text: string) => Buffer.from(text).toString("base64");

const running = [
  "\x1b[2m$ scripts/quiet-limit 60 -- make verify STAGES=unit,e2e\x1b[0m",
  `${esc("34", "fmt")} ........................ ${esc("32", "PASS")}  (1.2s)`,
  `${esc("34", "clippy")} ..................... ${esc("32", "PASS")}  (41.0s)`,
  `${esc("34", "lint")} ....................... ${esc("32", "PASS")}  (3.8s)`,
  esc("34", "unit"),
  "   Compiling ko_server v0.1.0 (/Users/andrepopp/Workspace/kido/ko_server)",
  "   Compiling ko_client v0.1.0",
  "    Finished test profile [unoptimized + debuginfo] target(s) in 38.21s",
  "     Running unittests src/lib.rs",
  `test sweep::keeps_a_start_failure ... ${esc("32", "ok")}`,
  `test sweep::removes_an_exited_pane ... ${esc("32", "ok")}`,
  `test layout::float_dock_right ... ${esc("32", "ok")}`,
  `test result: ${esc("32", "ok")}. 212 passed; 0 failed; 0 ignored`,
  esc("34", "e2e"),
  "     Running tests/client.rs",
  `test client_attach_detach ... ${esc("32", "ok")}`,
  `test client_reconnect_keeps_scroll ... ${esc("32", "ok")}`,
  `test sidebar_breadcrumb_on_linux ... ${esc("33", "running")}`,
].join("\n") + "\n";
const service = [
  `${esc("2", "14:31:02")} main at 7e9769b4 · 0 behind`,
  `${esc("2", "14:36:02")} main at 7e9769b4 · 0 behind`,
  `${esc("2", "14:41:03")} main at 999414ae · ${esc("32", "1 new")}: Floats raise on focus`,
  `${esc("2", "14:46:02")} main at 999414ae · 0 behind`,
  `${esc("2", "14:51:02")} main at e192f5f1 · ${esc("32", "1 new")}: Job rows open a log float`,
  `${esc("2", "14:56:03")} main at e192f5f1 · 0 behind`,
].join("\n") + "\n";

const job = (dir: string, owners: { id: string; name: string }[], id: string, snapshot: JobSnapshot): PageRecord => {
  const { view: _view, ...state } = stateIdle(dir);
  return {
  ...state,
  view: { id, path: [...owners.map(owner => ({ ...owner, type: "agent" as const })), { id, name: snapshot.name, type: "job" }], type: "job", job: snapshot, record: owners.slice(1).map(owner => 'agents/' + owner.name + '/').join('') + 'jobs/' + id },
  sessionId: owners.at(-1)?.id,
  type: "state",
  };
};
const open = (view: string, text: string, start = 0): PageRecord => ({ type: "job-reset", view, epoch: "job-epoch", start, end: start + Buffer.byteLength(text), data: base64(text) });

export const scenarios: Scenarios = {
  Jobs: dir => ({
    open: [{ ...stateIdle(dir), children: [
      { id: 'jobs/j7a1', view: 'j7a1', kind: 'job', name: 'make-verify', topic: fixtureTopic, state: 'working', started: at(14, 31) },
      { id: 'agents/sidebar-right', view: sidebar.id, kind: 'agent', name: sidebar.name, topic: fixtureTopic, state: 'idle' },
      { id: 'agents/sidebar-right/jobs/jm4w', view: 'jm4w', kind: 'job', name: 'main-watch', parent: 'agents/sidebar-right', topic: fixtureTopic, state: 'idle' },
    ] }, { type: 'reset', epoch: 'root', items: [], more: false }],
    steps: [
      { on: 'events', view: 'j7a1', records: [
        job(dir, [root], 'j7a1', { name: 'make-verify', command: 'scripts/quiet-limit 60 -- make verify STAGES=unit,e2e', service: false, startedAt: at(14, 31), place: { type: 'mac' }, log: '/tmp/ko-pi/01a10d51-…-jwrz3x4s.log' }),
        open('j7a1', running),
      ] },
      { on: 'events', view: 'jm4w', records: [
        job(dir, [root, sidebar], 'jm4w', { name: 'main-watch', command: 'scripts/main-watch.sh --stream', service: true, startedAt: at(14, 31), place: { type: 'runtime', name: 'devbox' }, log: '/tmp/ko-pi/01a10d51-…-jm4w1t0c.log' }),
        open('jm4w', service.repeat(8)),
      ] },
    ], files: {},
  }),
};
