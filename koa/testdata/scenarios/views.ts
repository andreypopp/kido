import { expect, next, same, anything, type Scenario, type Scenarios, type Step } from "../scenario.ts";
import { fixtureTopic } from '../single-topic.ts';
import { stateIdle } from "../scenario-parts.ts";
import type { FixtureRecord as PageRecord } from '../row-harness.ts';
import type { State, StateData, WireItem } from "../../koa-records.ts";

type Node = { id: string; name: string };
const at = 1794330720000;
const root: Node = { id: "00000000-0000-7000-8000-000000000001", name: "ko" };
const reviewer: Node = { id: "00000000-0000-7000-8000-0000000000a1", name: "reviewer" };
const checker: Node = { id: "00000000-0000-7000-8000-0000000000a2", name: "checker" };
const deep: Node[] = [root, ...["sidebar-reviewer", "layout-geometry-checker", "snapshot-recorder-agent", "geometry-verifier-agent", "contrast-auditor-agent", "documentation-reader", "final-verification-pass"].map((name, index) => ({ id: `00000000-0000-7000-8000-0000000000b${index + 1}`, name }))];

const text = (value: string) => ({ text: value, cut: 0 });
const user = (seq: number, value: string): WireItem => ({ seq, revision: 0, at, final: true, kind: "user", text: value, images: [], attachments: [] });
const assistant = (seq: number, value: string): WireItem => ({ seq, revision: 0, at, final: true, kind: "assistant", blocks: [{ type: "text", text: value }], stop: "stop", error: "" });
const reset = (epoch: string, items: WireItem[]): PageRecord => ({ type: "reset", epoch, more: false, items });
const rootItems = [user(0, "Review the sidebar change with two agents"), assistant(1, "@reviewer reads the diff and asks @checker for the geometry. I wait for their reports.")];
const reviewerItems = [user(0, "Review the diff of the sidebar change and report what is wrong"), assistant(1, "The diff touches `SidebarRow.swift`. I ask @checker to measure the right column.")];
const checkerItems = [user(0, "Measure the right column of the sidebar rows at 200pt"), assistant(1, "The right column is 22pt wide at 200pt and 18pt at 160pt.")];

const links = (...nodes: Node[]): State["agents"] => nodes.map(node => ({ name: node.name, target: { type: "view", id: node.id } }));
const viewState = (dir: string, path: Node[], extra: Partial<StateData> = {}): PageRecord => {
  const viewed = path[path.length - 1];
  const { view: _view, ...base } = stateIdle(dir);
  const common = { ...base, sessionId: viewed.id, name: viewed === root ? 'koa reference' : viewed.name, ...extra, type: 'state' as const };
  const view = { id: viewed.id, path: path.map(node => ({ id: node.id, name: node.name, type: 'agent' as const })) };
  if (viewed === root) return { ...common, turn: common.turn && { ...common.turn, topics: [fixtureTopic] }, view: { ...view, type: 'root' as const } };
  const { topics, merged, first, children, ...child } = common;
  return { ...child, view: { ...view, type: 'subagent' } };
};
const switchTo = (dir: string, path: Node[], epoch: string, items: WireItem[], extra: Partial<StateData> = {}): Step => ({
  on: 'events', view: path[path.length - 1].id, records: [viewState(dir, path, extra), reset(epoch, items)],
});

const subagent = (dir: string): Scenario => ({
  open: [viewState(dir, [root], { agents: links(reviewer) }), reset("epoch1", rootItems)],
  steps: [
    switchTo(dir, [root, reviewer], "epoch2", reviewerItems, { agents: links(checker), model: { provider: "anthropic", id: "claude-sonnet-5-5" }, context: { tokens: 31000, window: 200000, percent: 15.5 } }),
    next([viewState(dir, [root, reviewer], { agents: links(checker), turn: { since: at, from: 0 }, model: { provider: "anthropic", id: "claude-sonnet-5-5" }, context: { tokens: 31000, window: 200000, percent: 15.5 } })], reviewer.id),
    next([viewState(dir, [root, reviewer], { agents: links(checker), model: { provider: "anthropic", id: "claude-sonnet-5-5" }, context: { tokens: 31000, window: 200000, percent: 15.5 } })], reviewer.id),
    expect({
      on: { fn: "prompt", body: value => same(value, { sendId: anything, sessionId: reviewer.id, view: reviewer.id, text: "/new", mode: "prompt", attachments: [] }) },
      reply: { json: { disposition: "handled", row: true, action: { type: "none" } } },
      after: [{ type: "item", item: { seq: 2, revision: 0, at, final: true, kind: 'command', result: { type: 'text', level: 'warning', text: text("/new: only in @ko's view") } } }],
    }),
    switchTo(dir, [root, reviewer, checker], "epoch3", checkerItems),
    switchTo(dir, [root, reviewer], "epoch4", reviewerItems, { agents: links(checker) }),
  ],
  files: {},
});

const bar = (dir: string): Scenario => ({
  open: [{ ...stateIdle(dir), agents: links(deep[7]), children: deep.slice(1).map((node, index) => ({
    id: 'agents/' + node.name, view: node.id, kind: 'agent', name: node.name, topic: fixtureTopic, state: 'idle',
    ...(index > 0 && { parent: 'agents/' + deep[index].name }),
  })) }, reset('root', rootItems)],
  steps: [switchTo(dir, deep, 'epoch1', checkerItems), switchTo(dir, deep.slice(0, 3), 'epoch2', reviewerItems)],
  files: {},
});

const atomic = (dir: string): Scenario => {
  const history = Array.from({ length: 100 }, (_, seq) => assistant(seq, `Reader row ${seq}. ` + 'A measured paragraph keeps its saved place. '.repeat(16)));
  return {
    open: [viewState(dir, [root], { agents: links(reviewer) }), reset('atomic2', rootItems)],
    steps: [
      switchTo(dir, [root, reviewer], 'atomic1', history),
      { on: 'events', view: reviewer.id, records: [viewState(dir, [root, reviewer]), { type: 'reset', epoch: 'atomic3', more: true, items: history.slice(90) }] },
      expect({ on: { fn: 'rows', body: value => typeof value === 'object' && value !== null && 'view' in value && value.view === reviewer.id }, reply: { json: { window: { epoch: 'atomic3', from: 0, more: false, items: history.slice(0, 90) } }, hold: 'atomic-history' } }),
    ],
    files: {},
  };
};

export const scenarios: Scenarios = {
  ViewSwitchAtomic: atomic,
  SubagentView: subagent,
  ViewBar: bar,
};
