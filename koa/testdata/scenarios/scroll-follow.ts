import type { PageRecord } from "../../koa-records.ts";
import { expect, next, type Scenarios } from "../scenario.ts";

const stamp = 1700000000000;
const open: PageRecord[] = [
  { type: "reset", epoch: "e1", more: false, items: [
    { seq: 0, revision: 0, at: stamp, final: true, kind: "user", text: Array(80).fill("Earlier message").join("\n\n"), images: [], attachments: [] },
    { seq: 1, revision: 0, at: stamp + 1, final: true, kind: "assistant", blocks: [{ type: "text", text: Array(40).fill("Earlier reply").join("\n\n") }], stop: "stop", error: "" },
  ] },
  { type: "state", jobs: [], topics: [], merged: [], pathEditor: false, compaction: "idle", view: { id: "s1", path: [{ id: "s1", name: "ko", type: "agent" }], type: 'root' as const, selection: { type: 'all' as const } }, agents: [], bash: [], working: false, aborted: false, name: "trace", levels: [], cwd: "/work", home: "/home", sessionId: "s1", queue: { steering: [], followUp: [] }, dialogs: [], statuses: {}, life: { type: "ready" } },
];
const shortUser = { seq: 1, revision: 0, at: stamp + 1, final: true, kind: 'user' as const, text: 'A short turn.', images: [], attachments: [] };
const shortOpen: PageRecord[] = open.map(record => record.type === 'reset' ? { ...record, epoch: 'short', items: [{ seq: 0, revision: 0, at: stamp, final: true, kind: 'assistant', blocks: [{ type: 'text', text: 'Short history.' }], stop: 'stop', error: '' }] } : record);
const sent = expect({ on: { method: "POST", path: "/prompt" }, reply: { status: 200, json: { disposition: "started" } } });

const older = expect({ on: { method: "GET", path: "/items" }, reply: { status: 200, json: { epoch: "e1", from: 0, more: false, items: [
  { seq: 8, revision: 0, at: stamp - 2, final: true, kind: "user", text: Array(60).fill("Oldest message").join("\n\n"), images: [], attachments: [] },
  { seq: 9, revision: 0, at: stamp - 1, final: true, kind: "assistant", blocks: [{ type: "text", text: Array(30).fill("Oldest reply").join("\n\n") }], stop: "stop", error: "" },
] } } });

const quoteOpen: PageRecord[] = open.map(record => record.type === 'reset' ? { ...record, items: [{ kind: 'user', seq: 0, revision: 0, at: stamp, final: true, text: 'Keep this pane.', images: [], attachments: [] }, { kind: 'assistant', seq: 1, revision: 0, at: stamp, final: true, blocks: [{ type: 'text', text: 'Keep the composer in this pane.\n\nA second quote follows the text that you type.' }], stop: 'stop', error: '' }, { kind: 'assistant', seq: 2, revision: 0, at: stamp, final: true, blocks: [{ type: 'text', text: '```js\nconst value = 1;\n```' }], stop: 'stop', error: '' }] } : record);

export const scenarios: Scenarios = {
  ReaderImageRemount: () => ({ open, steps: [], files: {} }),
  ExplicitRowExtents: () => ({ open, steps: [], files: {} }),
  ReloadKeepsView: () => ({ open: [...open].reverse(), steps: [], files: {} }),
  testKoaWebviewPlaceInset: () => {
    return { open, steps: [], files: {} };
  },
  QuoteSelection: () => ({ open: quoteOpen, steps: [], files: {} }),
  testKoaWebviewRevealKeepsFollowing: () => ({ open, steps: [], files: {} }),
  testKoaWebviewStreamingNeverStepsUp: () => ({ open, steps: [], files: {} }),
  testKoaWebviewOlderHistoryKeepsTheReaderAnchor: () => ({ open: open.map(record => record.type === "reset" ? { ...record, more: true, items: record.items.map(item => ({ ...item, seq: item.seq + 10 })) } : record), steps: [older], files: {} }),
  testKoaWebviewViewSwitchRestoresTheReaderAndJobViewFollows: () => ({ open, steps: [], files: {} }),
  testKoaWebviewScrollbarJumpMountsHistory: () => ({ open, steps: [], files: {} }),
  testKoaWebviewSelectAllCopiesTheWholeTranscript: () => ({ open, steps: [], files: {} }),
  testKoaWebviewFindSkippedHistory: () => ({ open, steps: [], files: {} }),
  SendToTop: () => ({ open, steps: [sent,
    next([{ type: 'item', item: { seq: 2, revision: 0, at: stamp + 2, final: true, kind: 'user', text: 'Show the next turn here.', images: [], attachments: [] } }]),
    next([{ type: 'item', item: { seq: 3, revision: 0, at: stamp + 3, final: true, kind: 'assistant', blocks: [{ type: 'text', text: 'A short reply fills part of the room.' }], stop: 'stop', error: '' } }]),
    next([{ type: 'item', item: { seq: 4, revision: 0, at: stamp + 4, final: true, kind: 'assistant', blocks: [{ type: 'text', text: Array(50).fill('The reply grows past the dock without moving the sent message.').join('\n\n') }], stop: 'stop', error: '' } }]),
    next(shortOpen), sent, next([{ type: 'item', item: shortUser }]),
    next([...open].reverse().map(record => record.type === 'state' ? { ...record, sessionId: 'child', view: { id: 'child', type: 'subagent', path: [{ id: 's1', name: 'ko', type: 'agent' }, { id: 'child', name: 'child', type: 'agent' }] } } : { ...record, epoch: 'child', items: [] })),
    next([...shortOpen].reverse().map(record => record.type === 'reset' ? { ...record, items: [...record.items, shortUser] } : record)),
  ], files: {} }),
};
