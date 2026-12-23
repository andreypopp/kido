import type { FixtureRecord as PageRecord } from '../row-harness.ts';
import type { Scenarios } from "../scenario.ts";

const stamp = 1700000000000;
const open: PageRecord[] = [
  { type: "reset", epoch: "e1", more: false, items: [
    { seq: 0, revision: 0, at: stamp, final: true, kind: "user", text: "Read the sweep", images: [], attachments: [] },
  ] },
  { type: "state", jobs: [], topics: [], merged: [], pathEditor: false, compaction: "idle", view: { id: "s1", path: [{ id: "s1", name: "ko", type: "agent" }], type: 'root' as const }, agents: [], bash: [], life: { type: "ready" }, aborted: false, name: "dots", levels: [], cwd: "/work", home: "/home", sessionId: "s1", statuses: {}, queue: { steering: [], followUp: [] }, dialogs: [] },
];

const initial = () => ({ open, steps: [], files: {} });
export const scenarios: Scenarios = {
  RevealTail: initial,
  UnreadGap: initial,
  WorkLine: initial,
  Login: () => ({ ...initial(), steps: [{ on: { fn: 'drafts' }, reply: { json: { drafts: {}, missing: [] } } }] }),
  Pending: initial,
  WorkedRun: initial,
  Transcript: initial,
};
