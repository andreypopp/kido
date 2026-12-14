import { mountDock, type Dock } from './dock.tsx';
import { mountQuestion } from './question.tsx';
import { mountExit } from './exit.tsx';
import { mountPath } from './path.tsx';
import { mountTopics } from './topics.tsx';
import { mountPicker, type Picker, type Choice } from './picker.tsx';
import { mountSessions, type Sessions } from './sessions.tsx';
import { marked } from './session-match.ts';
import { listKey } from '../../webview/ui/list-key.ts';
import { annotations, update } from './annotations.ts';
import { head } from './answers.ts';
import { heldAnchor, scrollInitial, scrollMemory, type ScrollMemory, type Scope, type Anchor, scrollStored, reduce, place, scrollWindow, type ItemId, type ScrollEvent, type Measure, type Decision, type Row, type Lookup } from './scroll.ts';
import { pathToken } from '../path-token.ts';
import { markdown, type Tail } from './markdown.ts';
import { revealHeight, unitsOf, type Unit } from './reveal.ts';
import { estimateExtent, groupAt, windowOf, rowKey, sameRow, type RowId, type SeqRange } from './extent.ts';
import { projectRows, segmentTopics, fileSegments, isInput, listedPlace, shownInTopic, placeInTopic, countedMessage, visibleText, runParts, runOwner, runOf, trailingRun, invalidateRuns, sourceKey, type RunContext, type Source } from '../runs.ts';
import { composer } from './composer.ts';
import { stepInfo, stepParts, toolArgs, noticeOf, noticeText, sessionFields, type NoticeData, type StepInput } from './steps.ts';
import { exportText, findSegments, lowered, matchesIn, type Segment } from './find.ts';
import { attach, attachmentState, attachmentFiles, attachmentBusy, isAttachmentFiles, type AttachmentState } from './attach.ts';
import { closeLightbox, preview, previewKey } from './preview.ts';
import { fetchJSON, scoped } from './http.ts';
import { createJobPage } from './job.ts';
import { dots } from './working.ts';
import { install } from './metrics.ts';
import { ATTACHMENT_LIMITS, pathArg } from '../koa-records.ts';
import type { Attachment, State, RootState, WireItem, QueuedPrompt, Patch, PageRecord, MetricsSample, Stages, PromptMode, ImageRef, Bash, SessionRow, SessionScope } from '../koa-records.ts';
import { sameRootSelection, parseTopicId, parseRootSelection, relationWords, type RootSelection, type TopicId, type AgentRef, type JobRef } from '../records.ts';
import { createTopics, topicKids } from './topics.ts';
const activeTopic = () => { const selection = topics.shown(); return state.view.type === 'root' && selection.type === 'topic' ? selection.topic : undefined; };
type DraftTarget = { type: 'new' } | { type: 'topic'; topic: TopicId } | { type: 'agent'; view: string };
const bottomTarget = (): DraftTarget => { const topic = activeTopic(); return state.view.type !== 'root' ? { type: 'agent', view: state.view.id } : topic ? { type: 'topic', topic } : { type: 'new' }; };
const inputTarget = (): DraftTarget => focusedReply ? { type: 'topic', topic: focusedReply.topic } : bottomTarget();
const draftKey = (target: DraftTarget, view = state.view.id, session = state.sessionId) => JSON.stringify([session ?? null, target.type === 'agent' ? target.view : view]) + '\n' + (target.type === 'topic' ? target.topic : target.type);
const keyTopic = (key: string) => { const target = drafts.get(key)?.scope.target; return target?.type === 'topic' ? target.topic : undefined; };
const bashHere = () => state.bash.filter(card => state.view.type !== 'root' || topics.shown().type === 'all' && 'topics' in state && state.topics.some(topic => topic.id === card.topic && !topic.archived) || card.topic === activeTopic());
import { createTranscriptHistory } from './transcript-history.ts';

type Step = StepInput & { key: string; slots: Map<string, Slot> };
type Slot = { type: 'image'; view: HTMLButtonElement } | { type: 'run'; view: HTMLDivElement };
declare global {
  interface Window {
    composer: Pick<ReturnType<typeof composer>, 'text' | 'setText' | 'focus'>;
    koaFocused?: boolean;
    __koFind?: (query: string, backwards: boolean) => Promise<{ index: number; count: number; loading: boolean } | { cancelled: true } | null>;
    __koFindCancel?: () => void;
    __koQuoteSelection?: () => { record: string; quote?: string } | undefined;
    __koComposer?: (state: { type: 'focus' | 'quote' } | { type: 'prompt' | 'prompt_quote'; record: string }) => void;
    koaMetrics?: { flush(): Promise<void>; readonly after: number; readonly count: number; readonly items: WireItem[] };
  }
}

function element(id: string) {
  const result = document.getElementById(id);
  if (!result) throw Error('Missing element: ' + id);
  return result;
}
const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => {
  const result = document.createElement(tag);
  if (tag === 'button') result.tabIndex = -1;
  if (text !== undefined) result.textContent = text;
  if (className) result.className = className;
  return result;
};
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
type DraftData = { text: string; selection: { anchor: number; head: number }; revision: number; attachments: Attachment[] };
type DraftScope = { session: string | undefined; view: string; target: DraftTarget };
type DraftRecord = Omit<DraftData, 'attachments'> & { scope: DraftScope; attachments: AttachmentState };
type PageMemory = { scroll: ScrollMemory; drafts: [key: string, data: DraftData][]; topics: [sessionId: string, selection: RootSelection][] };
const stored: unknown = history.state;
const isAnchor = (anchor: unknown): anchor is Anchor => {
  if (!isRecord(anchor) || anchor.edge !== 'row' || typeof anchor.offset !== 'number' || !Number.isFinite(anchor.offset) || !isRecord(anchor.item)) return false;
  const item = anchor.item;
  return item.kind === 'message' && Number.isInteger(item.seq) && (item.row === undefined || isRecord(item.row) && isRecord(item.row.source) && Number.isInteger(item.row.source.seq) && (item.row.kind === 'text' && item.row.source.kind === 'block' && Number.isInteger(item.row.source.index) || (item.row.kind === 'unread' || item.row.kind === 'topic-title' || item.row.kind === 'reply') && item.row.source.kind === 'item' || item.row.kind === 'run' && (item.row.source.kind === 'item' || item.row.source.kind === 'block' && Number.isInteger(item.row.source.index)))) || item.kind === 'job' && Number.isInteger(item.byte);
};
function decodeDraftKey(key: string): DraftScope | undefined {
  const at = key.indexOf('\n');
  if (at < 0) return;
  try {
    const scope: unknown = JSON.parse(key.slice(0, at));
    if (!Array.isArray(scope) || scope.length !== 2 || scope[0] !== null && typeof scope[0] !== 'string' || typeof scope[1] !== 'string') return;
    const name = key.slice(at + 1), topic = parseTopicId(name);
    const target: DraftTarget | undefined = name === 'new' ? { type: 'new' } : name === 'agent' ? { type: 'agent', view: scope[1] } : topic ? { type: 'topic', topic } : undefined;
    if (target) return { session: scope[0] ?? undefined, view: scope[1], target };
  } catch {}
}
const query = new URLSearchParams(location.search);
let queryRestore = stored == null;
let queryAnchor: Anchor | undefined;
const restoredSelections = new Set<string>();
let restoration: { sessionId: string; selection: RootSelection; anchor?: Anchor } | undefined;
try { const at: unknown = JSON.parse(query.get('at') ?? 'null'); if (isAnchor(at) && at.item.kind === 'message') queryAnchor = at; } catch {}
let locationPending = true;
const pageMemory = (stored: unknown): stored is PageMemory => isRecord(stored) && isRecord(stored.scroll) && Array.isArray(stored.scroll.positions) && stored.scroll.positions.every(saved => {
  if (!isRecord(saved) || !isRecord(saved.scope) || typeof saved.scope.view !== 'string' || (saved.scope.type !== 'view' && (saved.scope.type !== 'root' || !isRecord(saved.scope.selection) || saved.scope.selection.type !== 'all' && (saved.scope.selection.type !== 'topic' || !parseTopicId(saved.scope.selection.topic)))) || saved.scope.sessionId !== undefined && typeof saved.scope.sessionId !== 'string' || saved.transcript !== undefined && typeof saved.transcript !== 'string' || saved.room !== undefined && (!isRecord(saved.room) || saved.room.after !== undefined && !Number.isInteger(saved.room.after) || typeof saved.room.epoch !== 'string')) return false;
  if (!('anchor' in saved)) return true;
  return isAnchor(saved.anchor);
}) && (stored.scroll.ledger === undefined || isRecord(stored.scroll.ledger) && typeof stored.scroll.ledger.view === 'string' && (stored.scroll.ledger.sessionId === undefined || typeof stored.scroll.ledger.sessionId === 'string') && typeof stored.scroll.ledger.epoch === 'string' && Number.isInteger(stored.scroll.ledger.lastSeq) && Array.isArray(stored.scroll.ledger.candidates) && stored.scroll.ledger.candidates.every(entry => Array.isArray(entry) && entry.length === 2 && Number.isInteger(entry[0]) && isRecord(entry[1]) && (entry[1].kind === 'user' || entry[1].kind === 'assistant') && (entry[1].status === 'read' || entry[1].status === 'unread' || entry[1].status === 'own') && (entry[1].topic === undefined || parseTopicId(entry[1].topic) !== undefined))) && Array.isArray(stored.topics) && stored.topics.every(entry => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && isRecord(entry[1]) && (entry[1].type === 'all' || entry[1].type === 'topic' && parseTopicId(entry[1].topic) !== undefined)) && Array.isArray(stored.drafts) && stored.drafts.every(entry => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && decodeDraftKey(entry[0]) !== undefined && isRecord(entry[1]) && typeof entry[1].text === 'string' && Number.isInteger(entry[1].revision) && isRecord(entry[1].selection) && Number.isInteger(entry[1].selection.anchor) && Number.isInteger(entry[1].selection.head) && isAttachmentFiles(entry[1].attachments));
const memory = pageMemory(stored) ? stored : undefined;
const drafts = new Map<string, DraftRecord>((memory?.drafts ?? []).flatMap<[string, DraftRecord]>(([key, data]) => { const scope = decodeDraftKey(key); return scope ? [[key, { ...data, scope, attachments: attachmentState(data.attachments) }]] : []; }));
function draftRecord(key: string): DraftRecord {
  let value = drafts.get(key);
  if (!value) {
    const scope = decodeDraftKey(key);
    if (!scope) throw Error('Invalid draft key');
    value = { scope, text: '', selection: { anchor: 0, head: 0 }, revision: 0, attachments: attachmentState() }; drafts.set(key, value);
  }
  return value;
}
function writeDraft(key: string, text: string, selection = { anchor: text.length, head: text.length }) {
  const value = draftRecord(key);
  if (value.text !== text) value.revision++;
  value.text = text; value.selection = selection;
}
const draftText = (key: string) => drafts.get(key)?.text;
const savedDrafts = (): PageMemory['drafts'] => [...drafts].filter(([, value]) => value.text || attachmentFiles(value.attachments).length).map(([key, value]) => [key, { text: value.text, selection: value.selection, revision: value.revision, attachments: attachmentFiles(value.attachments) }]);

const rhythmPending = new Set<HTMLElement>();
const annotationItems = new Map<number, Map<number, Extract<WireItem, { kind: 'annotations' }>>>();
const items = new Map<number, WireItem>();
const projection = new Map<number, WireItem>();
let topicGroups: { topic: TopicId; first: number; last: number }[] = [];
const groupTitles = new Map<number, (typeof topicGroups)[number]>(), groupReplies = new Map<number, (typeof topicGroups)[number]>(), newestGroups = new Map<TopicId, number>(), groupMembers = new Map<number, (typeof topicGroups)[number]>();
let liveTopics = new Set<TopicId>();
let sharedRows = new Set<number>();
function placeDecorations() {
  const previous = new Map(groupReplies);
  groupTitles.clear(); groupReplies.clear(); newestGroups.clear();
  for (const group of topicGroups) {
    groupTitles.set(group.first, group); newestGroups.set(group.topic, group.first);
    const last = focusedReply?.first === group.first && focusedReply.editor.composing() ? focusedReply.seq : group.last;
    groupReplies.set(last, { ...group, last });
  }
  if (focusedReply && !groupTitles.has(focusedReply.first)) groupReplies.set(focusedReply.seq, { topic: focusedReply.topic, first: focusedReply.first, last: focusedReply.seq });
  if (previous.size !== groupReplies.size || [...previous].some(([seq, group]) => { const next = groupReplies.get(seq); return next?.first !== group.first || next.topic !== group.topic; })) {
    for (const seq of [...previous.keys(), ...groupReplies.keys()]) extents.delete(seq);
    table = undefined;
  }
}
let projectionBreaks = new Set<number>();
const shown = (seq: number) => state.view.type === 'root' ? projection.get(seq) : items.get(seq);
const views = new Map<number, { view: HTMLElement; item: WireItem; warning?: string; slots: Map<string, Slot>; runs: string }>();
const openers = new Map<string, { view: HTMLElement; open: () => void }>(), fenceOpeners = new Map<string, { view: HTMLElement; open: () => void }>(), patched = new Set<number>(), live = new Set<number>(), order: number[] = [], extents = new Map<number, Extent>(), openFences = new Set<string>(), animating = new Map<HTMLElement, { seq: number; until: number }>();
type Extent = { kind: 'measured'; width: number; lh: number; px: number } | { kind: 'estimated'; px: number };
type Group = SeqRange;
type Table = { index: Map<number, number>; starts: number[]; groups: Group[] };
let table: Table | undefined, windowDirty = true, mountedSpans: { start: number; end: number }[] = [], gaps: HTMLElement[] = [], measured = { width: 0, lh: 0 };
const template = document.createElement('template');
const folds = new Map<string, boolean>();
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const REVEAL = { cap: .4, wait: 1500, fold: 15, grow: 220 };
type Reveal = { at: number; landing?: true; tail?: { block: Tail; view: HTMLElement; shown: number; clip: number; units?: Unit[] } };
type TextMemo = { origin: RenderOrigin; render: ReturnType<typeof markdown>; view: HTMLElement; blocks: { block: ReturnType<ReturnType<typeof markdown>>[number]; nodes: ChildNode[] }[]; final?: boolean; source?: string; annotationItem?: Extract<WireItem, { kind: 'annotations' }>; fences: boolean; paths: boolean; key?: string; reveal?: Reveal; grown: number };
const texts = new Map<string, TextMemo>();
type StepMarks = { key: string; shape: string; links: string; cwd: string; card?: NonNullable<ReturnType<typeof stepInfo>['card']>; child: HTMLElement; sum: HTMLElement; name?: HTMLElement; label: HTMLElement; postName?: HTMLElement; after: HTMLElement; tail: HTMLElement[]; tailKey: string; result: HTMLElement; time: HTMLElement; detail: HTMLElement; current: Step; live: boolean; file?: string; images?: ReturnType<typeof thumbnails>; show?: () => void };
type RunMarks = { key: string; links: string; cwd: string; summary: HTMLElement; names: HTMLElement; namesKey: string; children: HTMLElement; steps: StepMarks[] };
const runMarks = new WeakMap<HTMLElement, RunMarks>();
const liveMarks = new Map<string, RunMarks>();
type WorkingPlace = { kind: 'bare'; row: HTMLElement; line: HTMLElement; sum: HTMLElement } | { kind: 'run' };
let working: { view: string; since: number; primary: HTMLElement; place: WorkingPlace; extra: Map<string, HTMLElement> } | undefined;
const previousSeq = (seq: number): number | undefined => order[orderIndex(seq) - 1];
const nextSeq = (seq: number): number | undefined => order[orderIndex(seq) + 1];
const runContext = (): RunContext => ({ items: shown, previous: previousSeq, next: nextSeq, owners, filing: currentFiling(), breakBefore: seq => projectionBreaks.has(seq) });
type Spot = { key: string; parent: HTMLElement; before: ChildNode | null };
const revealing = new Set<TextMemo>(), revealPreparation = new Set<TextMemo>();
let capTimer: number | undefined;
let pending: { kind: 'frame' | 'timer'; id: number } | undefined;
const dirty = new Set<number>(), stale = new Set<string>(), waiters: (() => void)[] = [];
const textBirths = new Set<string>();
type RenderOrigin = 'live' | 'landing';
const scrollEvents: ScrollEvent[] = [];
let revealDirty = false, resetting = false, annotated = false;
const growing: HTMLElement[] = [], measuredHolds = new Map<HTMLElement, number>(), extentDirty = new Set<HTMLElement>();
let fontsReady = false;
const pathWarnings = new Map<number, string>();
let pathWarningEpoch = 0;
let state: State = { jobs: [], topics: [], merged: [], pathEditor: false, view: { id: '', path: [], type: 'root', selection: { type: 'all' } }, agents: [], bash: [], compaction: 'idle', life: { type: 'starting' }, working: false, aborted: false, name: '', levels: [], cwd: '', home: '', statuses: {}, queue: { steering: [], followUp: [] }, dialogs: [] };
const topics = createTopics({ changed: schedule });
type Transition = {
  cover: HTMLElement; memory: PageMemory; outgoingDraftSaved: boolean; generation: number;
  phase: { kind: 'snapshot'; next: State } | { kind: 'state' } | { kind: 'layout' };
};
let transition: Transition | undefined, transitionGeneration = 0;
function cover(): HTMLElement {
  const host = document.createElement('div'); host.id = 'presentation';
  const shadow = host.attachShadow({ mode: 'open' });
  for (const style of document.querySelectorAll('style,link[rel="stylesheet"]')) shadow.append(style.cloneNode(true));
  const body = document.createElement('body');
  for (const name of document.body.getAttributeNames()) body.setAttribute(name, document.body.getAttribute(name) ?? '');
  const computed = getComputedStyle(document.body);
  for (const property of computed) if (property.startsWith('--')) body.style.setProperty(property, computed.getPropertyValue(property));
  body.style.width = innerWidth + 'px'; body.style.height = innerHeight + 'px';
  const originals = [...document.body.children].filter(child => child.tagName !== 'SCRIPT');
  for (const child of originals) body.append(child.cloneNode(true));
  const html = document.documentElement.cloneNode(false);
  if (html instanceof HTMLElement) {
    html.style.width = innerWidth + 'px'; html.style.height = innerHeight + 'px';
    html.append(body);
  }
  shadow.append(html);
  const frozen = document.createElement('style'); frozen.textContent = '*{animation-play-state:paused!important;caret-color:transparent!important}'; shadow.append(frozen);
  const source = originals.flatMap(child => [child, ...child.querySelectorAll('*')]);
  const copied = [...body.querySelectorAll('*')];
  const properties = source.map(element => ({
    top: element.scrollTop, left: element.scrollLeft,
    value: element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.value : undefined,
    animations: element.getAnimations().map(animation => animation.currentTime),
  }));
  document.body.append(host);
  copied.forEach((clone, index) => {
    const saved = properties[index];
    if (clone instanceof HTMLElement) { if (saved.top) clone.scrollTop = saved.top; if (saved.left) clone.scrollLeft = saved.left; }
    if (saved.value !== undefined && (clone instanceof HTMLInputElement || clone instanceof HTMLTextAreaElement)) clone.value = saved.value;
    clone.getAnimations().forEach((animation, index) => { const time = saved.animations[index]; if (time === undefined) animation.finish(); else animation.currentTime = time; animation.pause(); });
  });
  return host;
}
function beginTransition(next?: State, outgoingKey = draftKey(inputTarget())) {
  textBirths.clear();
  if (transition && next) {
    lastMeasurement = undefined; scrollEvents.length = 0;
  }
  const phase: Transition['phase'] = next ? { kind: 'snapshot', next } : { kind: 'layout' };
  if (transition) { transition.phase = phase; transition.generation = ++transitionGeneration; }
  else {
    writeDraft(outgoingKey, activeBinding().editor.text(), activeBinding().editor.selection());
    transition = { cover: cover(), memory: { scroll: scrollMemory(scrolling), drafts: savedDrafts(), topics: topics.memory() }, outgoingDraftSaved: false, generation: ++transitionGeneration, phase };
  }
  schedule();
}
function scrollSettled() {
  return (!transition || transition.phase.kind === 'layout') && state.life.type !== 'switching' && !transcriptHistory.pending && !job.pending && scrollEvents.length === 0 && (state.view.type === 'job' || !(windowDirty || resetting || dirty.size || extentDirty.size || revealPreparation.size || growing.length || measuredHolds.size));
}
function commitTransition(settled: boolean) {
  if (!transition || transition.phase.kind !== 'layout') return;
  if (settled && !scrollDecision.request) { transition.cover.remove(); transition = undefined; }
}
let filingCache: ReturnType<typeof fileSegments> | undefined;
const filingKey = (item: WireItem | undefined) => !item ? 'missing' : item.kind === 'assistant' && !item.topic ? 'work:' + item.final + ':' + item.stop : item?.kind === 'user' ? 'u' + (item.topic ?? '') : item?.kind === 'agent' && isInput(item) ? 'a' : item?.kind === 'assistant' && item.topic && item.blocks.some(visibleText) ? 'p' + item.topic : item?.kind === 'agent' || item?.kind === 'job' ? 't' + (item.topic ?? '') : '';
const listedTopics = () => new Set('topics' in state ? state.topics.map(topic => topic.id) : []);
const currentFiling = () => { const listed = listedTopics(); return filingCache ??= fileSegments([...items.values()].sort((a, b) => a.seq - b.seq), row => listedPlace(row, listed)); };
function topicSelection(): WireItem[] {
  const rows = [...items.values()].sort((a, b) => a.seq - b.seq);
  liveTopics = new Set('topics' in state ? state.topics.filter(topic => !topic.archived).map(topic => topic.id) : []);
  if (state.view.type !== 'root') { topicGroups = []; placeDecorations(); groupMembers.clear(); sharedRows.clear(); projectionBreaks.clear(); return rows; }
  const listed = listedTopics();
  const result = projectRows(rows.filter(item => item.seq >= transcriptHistory.covered), item => listedPlace(item, listed), item => item.kind === 'annotations' ? item.reply.seq : undefined, topics.shown(), liveTopics, 'topics' in state && state.first === activeTopic() ? 0 : undefined, currentFiling());
  topicGroups = result.groups; placeDecorations(); projectionBreaks = result.breaks;
  groupMembers.clear();
  let at = 0;
  for (const row of result.rows) {
    while (topicGroups[at] && topicGroups[at].last < row.seq) at++;
    const group = topicGroups[at];
    if (group && group.first <= row.seq) groupMembers.set(row.seq, group);
  }
  sharedRows = new Set(result.rows.filter(row => result.breaks.has(row.seq) && !groupTitles.has(row.seq)).map(row => row.seq));
  return result.rows;
}
function refreshItems(outgoing?: { anchor: Measure['anchor'] }) {
  const anchor = outgoing ? outgoing.anchor : measure().anchor;
  textBirths.clear();
  reduceEvents();
  const scope: Scope = { view: state.view.id, sessionId: state.sessionId, ...(state.view.type === 'root' ? { type: 'root', selection: topics.shown() } as const : { type: 'view' } as const) };
  if (scrolling.scope.view !== scope.view || scrolling.scope.sessionId !== scope.sessionId || JSON.stringify(scrolling.scope) !== JSON.stringify(scope)) { scrolling = reduce(scrolling, [{ type: 'scope', scope, anchor }]).state; find = undefined; selected = undefined; }
  segmentCache.clear(); owners.clear();
  order.length = 0; extents.clear(); table = undefined;
  projection.clear();
  for (const item of topicSelection()) { projection.set(item.seq, shownInTopic(item, activeTopic() ?? liveTopics)); order.push(item.seq); dirty.add(item.seq); }
  for (const seq of views.keys()) if (!shown(seq)) unmountRow(seq);
  syncReplies();
  for (const seq of scrolling.unread.candidates.keys()) if (items.has(seq)) changedItem(seq, false);
  decide({ type: 'layout', cause: 'layout' }); windowDirty = true; invalidateTopics();
}
let scrolling = scrollInitial({ view: '', sessionId: undefined, type: 'view' }, memory?.scroll);
let scrollDecision: Decision = { room: 0, latest: { show: false, count: 0 }, windowTop: 0, frame: false };
let lastMeasurement: Measure | undefined;
let dockHeight = 0, roomHeight = 0;
let epoch = '', after = -1, floor: number | undefined, delay = 200;
let escaped = false, dialogId: string | undefined;
const submissions = new Map<string, { sessionId: string | undefined; submitting: Set<string>; takingBack: Map<string, Promise<void>>; deferred: Map<string, TopicId | undefined> }>();
function pendingSubmissions() {
  let owner = submissions.get(state.view.id);
  if (!owner || owner.sessionId !== state.sessionId) { owner = { sessionId: state.sessionId, submitting: new Set(), takingBack: new Map(), deferred: new Map() }; submissions.set(state.view.id, owner); }
  return owner;
}
function isSubmitting(binding = activeBinding()) {
  const owner = submissions.get(binding.view);
  if (!owner || owner.sessionId !== binding.session) return false;
  const pending = [...owner.submitting, ...owner.takingBack.keys()];
  if (pending.includes(draftKey(binding.target, binding.view, binding.session))) return true;
  const topic = binding.target.type === 'topic' ? binding.target.topic : undefined;
  return topic !== undefined && pending.some(key => { const from = keyTopic(key); return from !== undefined && topics.resolveTopic(binding.session, from) === topic; });
}
let sendId = 0, editorId: string | undefined, shownExit: number | undefined;
const transcriptHistory = createTranscriptHistory({
  epoch: () => epoch, session: () => state.sessionId, view: () => state.view.type, scope: () => state.view.type === 'root' ? topics.shown() : { type: 'agent' },
  viewport: () => element('scroll'), has: seq => items.has(seq), accept: rows => acceptHistory(rows),
  apply: record => { if (record.type === 'patch') applyPatch(record, false); else apply(record, 'landing'); },
  history: () => decide({ type: 'history' }), rendered: () => rendered(), error: reportError,
  changed: schedule, failed: generation => decide({ type: 'load-failed', generation }),
});
let editorOpening = false;
let editorTarget: { session: string | undefined; view: string; target: DraftTarget } | undefined;
const questionHost = node('div'); questionHost.id = 'dialogs';
const exitHost = node('div'); exitHost.id = 'exited'; exitHost.hidden = true;
const fieldHost = node('div', undefined, 'ko-draft'); fieldHost.id = 'field';
const attachmentHost = node('div', undefined, 'chips'); attachmentHost.id = 'attachments'; attachmentHost.hidden = true;
const promptHost = node('div'); promptHost.id = 'prompt'; fieldHost.append(promptHost);
let focusedReply: ReplyField | undefined;
const draft = attach(attachmentHost, () => refreshComposer(), () => state.edit ? 'editing' : activeBinding().editor.bash() ? 'command' : undefined, key => draftRecord(key ?? draftKey(inputTarget())).attachments);
const pendingBash = new Map<string, ReturnType<typeof commandRun>>();
const commandTails = new Map<HTMLElement, number>();
function quit() { if (!draft.count && !draft.busy) void fetchJSON('/quit', { sessionId: state.sessionId }); }
type ReplyField = { first: number; seq: number; topic: TopicId; view: HTMLElement; editor: ReturnType<typeof composer> };
const replies = new Map<number, ReplyField>();
const replyAt = (seq: number) => [...replies.values()].find(field => field.seq === seq);
let switchingInput = false;
const bottomEditor = composer(promptHost, {
  drop: event => refuseTopicDrop(event) || draft.drop(event), dragover: refuseTopicDrop, paste: draft.paste,
  input(user) { if (!switchingInput && !focusedReply) writeDraft(draftKey(bottomTarget()), bottomEditor.text(), bottomEditor.selection()); if (user) escaped = false; refreshSessions(); refreshComposer(); },
  send(mode) { void send(activeBinding(), mode); },
  focus() { activateInput(); },
});
type EditorBinding = { session: string | undefined; view: string; target: DraftTarget; origin: 'composer' | 'reply'; editor: ReturnType<typeof composer>; host: HTMLElement; draft: DraftRecord };
const activeBinding = (): EditorBinding => { const target = inputTarget(); return { session: state.sessionId, view: state.view.id, target, origin: focusedReply ? 'reply' : 'composer', editor: focusedReply?.editor ?? bottomEditor, host: focusedReply?.view ?? fieldHost, draft: draftRecord(draftKey(target)) }; };
window.composer = bottomEditor;
function activateInput(reply?: ReplyField) {
  if (switchingInput || focusedReply === reply) return;
  switchingInput = true;
  writeDraft(draftKey(inputTarget()), activeBinding().editor.text(), activeBinding().editor.selection());
  if (focusedReply) { dirty.add(focusedReply.seq); const group = groupTitles.get(focusedReply.first); if (group) dirty.add(group.last); }
  if (reply) dirty.add(reply.seq);
  focusedReply = reply;
  placeDecorations();
  draft.view(draftKey(inputTarget()));
  const data = draftRecord(draftKey(inputTarget()));
  activeBinding().editor.setText(data.text, reply ? undefined : data.selection);
  for (const field of replies.values()) {
    field.editor.readonly(field !== reply);
    if (field !== reply) field.editor.setText('');
  }
  switchingInput = false;
  syncReplies(); refreshComposer();
}
function syncReplies() {
  if (switchingInput) return;
  for (const field of replies.values()) {
    field.view.inert = composerBlocked();
    field.editor.readonly(composerBlocked());
    field.view.dataset.topicColour = String('topics' in state ? state.topics.find(topic => topic.id === field.topic)?.colour ?? 0 : 0);
    field.editor.placeholder(state.working ? 'Steer' : 'Reply');
    if (field === focusedReply) continue;
    const text = focusedReply?.topic === field.topic || newestGroups.get(field.topic) !== field.first ? '' : draftText(draftKey({ type: 'topic', topic: field.topic })) ?? '';
    if (field.editor.text() !== text) field.editor.setText(text);
  }
}
function replyField(group: { first: number; last: number; topic: TopicId }): ReplyField {
  const { first, last: seq, topic } = group;
  const previous = replies.get(first);
  if (previous?.topic === topic) { previous.seq = seq; return previous; }
  const view = node('div', undefined, 'ko-reply'); view.dataset.topicColour = String('topics' in state ? state.topics.find(row => row.id === topic)?.colour ?? 0 : 0);
  const host = node('div', undefined, 'ko-draft'); view.append(host);
  const field: ReplyField = { first, seq, topic, view, editor: composer(host, {
    input(user) { if (switchingInput) return; if (field === focusedReply) { writeDraft(draftKey(inputTarget()), field.editor.text(), field.editor.selection()); if (user) escaped = false; refreshComposer(); } },
    send(mode) { void send(activeBinding(), mode); },
    drop: event => draft.drop(event), dragover: refuseTopicDrop, paste: draft.paste,
    focus() { activateInput(field); },
    blur() { void Promise.resolve().then(() => { if (focusedReply === field && !field.editor.hasFocus()) activateInput(); }); },
  }, 'inline') };
  host.addEventListener('compositionend', () => {
    const previous = field.seq;
    placeDecorations();
    dirty.add(previous);
    const last = groupTitles.get(field.first)?.last;
    if (last !== undefined) { field.seq = last; dirty.add(last); }
    windowDirty = true; schedule();
  });
  view.onmousedown = event => { event.preventDefault(); activateInput(field); field.editor.focus(); };
  field.editor.readonly(true);
  layoutObserver.observe(view);
  replies.set(first, field); syncReplies(); return field;
}
let reloading = false;
const composerBlocked = () => reloading || !!state.edit || state.life.type !== 'ready' || state.dialogs.length > 0 || sessionPicker === 'switching' || sessionPicker === 'confirm';

if (!window.ko) {
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  const theme = () => document.documentElement.toggleAttribute('data-browser-dark', scheme.matches);
  scheme.addEventListener('change', theme);
  theme();
}

const htmlEscape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const mentionOf = (agent: State['agents'][number]) => agent.target.type === 'view' ? { kind: 'view', id: agent.target.id, title: 'Open @' + agent.name } : { kind: 'pane', id: agent.target.pane, title: 'Focus the pane of @' + agent.name };
function who(ref: AgentRef) {
  const agent = (ref.session ? state.agents.find(agent => agent.target.type === 'view' && agent.target.id === ref.session) : undefined) ?? state.agents.find(agent => agent.name === ref.name);
  if (!agent) { const gone = node('span', '@' + ref.name, 'ko-mention'); gone.title = 'ended'; return gone; }
  const { kind, id, title } = mentionOf(agent), link = node('a', '@' + ref.name, 'ko-mention');
  link.href = '#' + kind + ':' + agent.name; link.title = title; link.setAttribute('data-' + kind, id);
  return link;
}
function linkNames(html: string) {
  if (!state.agents.length) return html;
  const agents = new Map(state.agents.map(agent => [htmlEscape(agent.name), agent]));
  const names = [...agents.keys()].map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length);
  const mention = new RegExp('(^|[^\\w@])@(' + names.join('|') + ')(?![\\w-])', 'g');
  let hidden = 0;
  return html.split(/(<[^>]*>)/).map(part => {
    if (part.startsWith('<')) { const tag = /^<(\/?)(a|code|pre)\b/.exec(part); if (tag) hidden += tag[1] ? -1 : 1; return part; }
    return hidden > 0 ? part : part.replace(mention, (match, before, name) => {
      const agent = agents.get(name);
      if (!agent) return match;
      const { kind, id, title } = mentionOf(agent);
      return before + '<a class="ko-mention" href="#' + kind + ':' + name + '" data-' + kind + '="' + htmlEscape(id) + '" title="' + htmlEscape(title) + '">@' + name + '</a>';
    });
  }).join('');
}
function agentLead(card: NonNullable<ReturnType<typeof stepInfo>['card']>, label: string) {
  const lead = node('span', undefined, 'agent-name');
  const ref = card.direction === 'in' ? card.from : card.to;
  lead.append(label.slice(0, label.lastIndexOf('@')), who(ref));
  if (card.direction === 'in' && 'relation' in card.inbound && card.inbound.relation) lead.append(' ', node('span', relationWords[card.inbound.relation], 'rel'));
  return lead;
}

function previewFile(label: HTMLElement, url: string) {
  label.classList.add('preview-file');
  let press: { x: number; y: number } | undefined;
  label.onmousedown = event => { press = undefined; if (event.button === 0 && previewModifiers(event)) { event.preventDefault(); press = { x: event.clientX, y: event.clientY }; } };
  label.onclick = event => { const start = press; press = undefined; if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 3) { event.preventDefault(); event.stopPropagation(); preview(scoped(url, state.sessionId), label, 'file', composerFocus); } };
}
function timestamp(at: number, today = new Date(), kind: 'message' | 'session' = 'message') {
  const date = new Date(at);
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === today.toDateString()) return time;
  return (date.getFullYear() === today.getFullYear() ? '' : date.getFullYear() + ' ') + date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + (kind === 'session' ? '' : ' ' + time);
}

function decoratePaths(fragment: DocumentFragment, attachment?: { seq: number; index: number }) {
  for (const code of fragment.querySelectorAll<HTMLElement>('code')) {
    if (code.closest('pre, a') || !attachment && !pathToken(code.textContent ?? '')) continue;
    code.classList.add('ko-path', 'ko-path-open', 'path-open');
    let press: { x: number; y: number } | undefined;
    code.onmousedown = event => { press = event.button === 0 ? { x: event.clientX, y: event.clientY } : undefined; };
    code.onclick = async event => {
      const start = press; press = undefined;
      if (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 3 || window.getSelection()?.isCollapsed === false) return;
      event.preventDefault(); event.stopPropagation();
      const row = code.closest<HTMLElement>('[data-seq]'), seq = Number(row?.dataset.seq), origin = state.view.id, sessionId = state.sessionId, generation = pathWarningEpoch;
      if (!row || !Number.isSafeInteger(seq)) return;
      try {
        const result = await fetchJSON('/editor/path', { sessionId, view: origin, ...(attachment ? { attachment } : { text: code.textContent ?? '' }) });
        if (state.view.id !== origin || state.sessionId !== sessionId || generation !== pathWarningEpoch) return;
        if (result.type === 'opened') window.ko?.focus?.(result.pane);
        else if (result.type === 'preview') preview(scoped(result.url + '?view=' + encodeURIComponent(origin), sessionId), code, 'file', composerFocus);
        else {
          pathWarnings.set(seq, result.text);
          dirty.add(seq); schedule();
        }
      } catch (error) { reportError(error); }
    };
  }
}

function prose(key: string | undefined, source: string, final: boolean, annotationItem?: Extract<WireItem, { kind: 'annotations' }>, kind: 'assistant' | 'user' | 'agent' | 'plain' | 'output' = 'plain', origin: RenderOrigin = 'landing') {
  let memo = key === undefined ? undefined : texts.get(key);
  if (!memo) {
    memo = { origin, render: markdown(kind === 'user'), view: node('div', undefined, 'msg ko-prose'), blocks: [], fences: kind === 'assistant' || kind === 'output', paths: kind !== 'plain' && kind !== 'output', key, reveal: kind === 'assistant' && !final ? { at: performance.now(), landing: origin === 'landing' ? true : undefined } : undefined, grown: 0 };
    if (key !== undefined) texts.set(key, memo);
  }
  if (memo.annotationItem === annotationItem && (memo.final && final || memo.source === source && memo.final === final)) return memo.view;
  const changed = memo.source !== undefined && source.startsWith(memo.source) ? memo.source.length : 0;
  if (final) delete memo.source;
  else memo.source = source;
  memo.annotationItem = annotationItem;
  memo.final = final;
  show(memo, source, final, changed);
  return memo.view;
}
function show(memo: TextMemo, source: string, final: boolean, changed = 0) {
  const { reveal } = memo, before = reveal?.tail;
  const annotated = memo.annotationItem ? annotations(source, memo.annotationItem.annotations, () => activeBinding().editor) : undefined;
  if (!reveal) memo.view.querySelector<HTMLElement>('.caret')?.remove();
  const blocks = memo.render(source, final, annotated?.marks, changed);
  let first = 0;
  while (first < blocks.length && memo.blocks[first]?.block === blocks[first]) first++;
  const removed = memo.blocks.splice(first);
  for (const saved of removed) for (const child of saved.nodes) { unwatch(child); child.remove(); }
  blocks.slice(first).forEach((block, offset) => {
    const index = first + offset;
    template.innerHTML = linkNames(block.html ?? '');
    annotated?.decorate(template.content);
    if (memo.paths && state.pathEditor) decoratePaths(template.content);
    const pres = [...template.content.querySelectorAll<HTMLElement>('pre')];
    pres.forEach((pre, ordinal) => {
      if (memo.fences && memo.key !== undefined) foldFence(pre, memo.key + ':' + index + '.' + ordinal);
    });
    const { tail } = block, content = [...template.content.childNodes];
    if (!block.streaming) delete block.html;
    const shown = reveal && tail && before?.block.start === tail.start ? before.shown : 0;
    const wrapper = reveal && tail ? node('div', undefined, shown ? 'reveal' : 'reveal dormant') : undefined;
    wrapper?.append(...content);
    const nodes = wrapper ? [wrapper] : content;
    memo.blocks.push({ block, nodes });
    memo.view.append(...nodes);
    if (!reveal) return;
    if (wrapper && tail) {
      wrapper.style.maxHeight = shown + 'px';
      wrapper.style.minHeight = shown + 'px';
      reveal.tail = { block: tail, view: wrapper, shown, clip: shown };
      revealPreparation.add(memo); revealDirty = true;
      if (before?.block.start !== tail.start) reveal.at = performance.now();
      return;
    }
    const elements = nodes.filter(child => child instanceof HTMLElement), fresh = index >= memo.grown;
    if (!elements.length) return;
    if (fresh) { memo.grown = index + 1; if (memo.origin === 'live' && !reducedMotion()) { growing.push(...elements); for (const element of elements) animating.set(element, { seq: Number(memo.key?.split(':')[0]), until: Infinity }); } reveal.at = performance.now(); }
  });
  if (reveal) {
    if (!blocks.at(-1)?.tail) reveal.tail = undefined;
    if (reveal.tail && !final) revealing.add(memo); else revealing.delete(memo);
    armCap();
  }
  if (!final && !reveal) {
    const last = memo.view.lastElementChild;
    ([...last?.querySelectorAll('li, td, th, code, p') ?? []].at(-1) ?? last ?? memo.view).append(node('span', undefined, 'caret'));
  }
  dirtyExtent(memo.view);
}
function unwatch(target: ChildNode) {
  if (!(target instanceof HTMLElement)) return;
  extentDirty.delete(target); measuredHolds.delete(target); animating.delete(target);
  for (const child of target.children) unwatch(child);
}
function clear(view: HTMLElement) {
  for (const child of [...view.childNodes]) unwatch(child);
  view.replaceChildren();
}
function foldFence(pre: HTMLElement, key: string) {
  const count = (pre.textContent ?? '').replace(/\n$/, '').split('\n').length;
  if (count <= REVEAL.fold || openFences.has(key)) return;
  const bar = node('button', 'Show ' + (count - REVEAL.fold) + ' more lines', 'ko-more');
  pre.classList.add('folded');
  pre.style.setProperty('--fold', String(REVEAL.fold));
  const expand = () => { openFences.add(key); pre.classList.remove('folded'); bar.remove(); dirtyExtent(pre); };
  bar.onclick = () => toggleAt(bar, expand);
  fenceOpeners.set(key, { view: pre, open: () => { if (pre.classList.contains('folded')) expand(); } });
  pre.after(bar);
}
const transcriptVisible = () => state.view.type !== 'job' && !element('items').hidden;
const wanted = () => fontsReady && (transcriptVisible() && (liveMarks.size > 0 && runClock !== Math.floor(Date.now() / 1000) || extentDirty.size > 0 || commandTails.size > 0 || animating.size > 0 || windowDirty || revealDirty || growing.length > 0 || measuredHolds.size > 0) || dirty.size > 0 || topicsDirty || resetting || scrollEvents.length > 0 || scrollDecision.frame || waiters.length > 0 || transition?.phase.kind === 'layout' && !transcriptHistory.pending || !!metrics?.waiting.length);
function schedule() {
  if (pending || !wanted()) return;
  pending = document.hidden ? { kind: 'timer', id: setTimeout(tick, 50) } : { kind: 'frame', id: requestAnimationFrame(tick) };
}
function armCap() {
  if (capTimer !== undefined || document.hidden) return;
  const now = performance.now(), next = Math.min(...[...revealing].flatMap(({ reveal }) => reveal && reveal.at + REVEAL.wait > now ? [reveal.at + REVEAL.wait] : []));
  if (next < Infinity) capTimer = setTimeout(() => { capTimer = undefined; revealDirty = true; schedule(); }, next - now);
}
function cancelPending() {
  if (pending?.kind === 'frame') cancelAnimationFrame(pending.id);
  else if (pending) clearTimeout(pending.id);
  pending = undefined;
}
function stopFrames() {
  cancelPending();
  clearTimeout(capTimer);
  capTimer = undefined;
}
function rendered() { return new Promise<void>(resolve => { waiters.push(resolve); schedule(); }); }
function tick() {
  pending = undefined;
  const { events, scrolled } = reduceEvents();
  const now = performance.now(), geo = geometry();
  if (runClock !== Math.floor(Date.now() / 1000)) {
    runClock = Math.floor(Date.now() / 1000);
    for (const marks of liveMarks.values()) {
      const entries = patchRunLine(marks, marks.steps.map(step => step.current));
      entries.forEach(({ value, info }, index) => stepTime(marks.steps[index], value, info));
    }
  }
  const grown = [...measuredHolds];
  measuredHolds.clear();
  for (const [target, height] of grown) {
    if (height) target.style.setProperty('--h', height + 'px');
    target.style.animationDuration = REVEAL.grow + 'ms';
    target.classList.remove('hold');
    target.classList.add('grow');
    const active = animating.get(target); if (active) active.until = now + REVEAL.grow;
    const finish = () => { target.classList.remove('grow'); animating.delete(target); dirtyExtent(target); };
    for (const type of ['animationend', 'animationcancel']) target.addEventListener(type, finish, { once: true });
  }
  renderDirty(geo);
  for (const memo of revealPreparation) { const tail = memo.reveal?.tail; if (tail) tail.units = unitsOf(tail.view, tail.block.token, tail.block.frontier); }
  revealPreparation.clear();
  if (revealDirty) {
    revealDirty = false;
    for (const memo of revealing) revealStep(memo, now, geo.viewport);
  }
  const holds = growing.splice(0);
  for (const target of holds) target.classList.add('hold');
  for (const target of holds) { measuredHolds.set(target, target.scrollHeight + target.offsetHeight - target.clientHeight); dirtyExtent(target); }
  for (const [target, active] of animating) {
    if (target.isConnected) dirtyExtent(target);
    if (!target.isConnected || now >= active.until) { target.classList.remove('grow'); animating.delete(target); }
  }
  for (const [pre] of commandTails) if (pre.isConnected) pre.scrollTop = pre.scrollHeight;
  commandTails.clear();
  let layout = flushExtents();
  reduceEvents();
  if (dirty.size) { renderDirty(geo); layout = flushExtents() || layout; reduceEvents(); }
  const scroll = element('scroll'), viewport = scroll.clientHeight;
  const fresh = { now, top: scroll.scrollTop, end: contentEnd(viewport), max: Math.max(0, scroll.scrollHeight - viewport), viewport, width: scroll.clientWidth };
  const measuredNow = !lastMeasurement || layout || fresh.end !== lastMeasurement.end || fresh.max !== lastMeasurement.max || fresh.viewport !== lastMeasurement.viewport || fresh.width !== lastMeasurement.width;
  const measurement = measuredNow || !lastMeasurement ? measure() : { ...lastMeasurement, ...fresh };
  const settled = scrollSettled();
  const beforeUnread = scrolling.unread;
  const result = place(scrolling, { ...measurement, settled, layout: events.some(event => event.type === 'layout' && event.cause === 'toggle') ? 'toggle' : layout || events.some(event => event.type === 'layout' || event.type === 'history' || event.type === 'resize') ? 'layout' : 'none', scrolled });
  scrolling = result.state;
  if (scrolling.unread !== beforeUnread) topicsDirty = true;
  if (scrollDecision.windowTop !== result.decision.windowTop) windowDirty = true;
  scrollDecision = result.decision;
  const stored = applyScroll(scrollDecision);
  element('topics').classList.toggle('ko-topics-scrolled', (stored ?? fresh.top) > 0);
  if (stored !== undefined) scrolling = scrollStored(scrolling, stored);
  if (state.view.type !== 'job' && !resetting && !windowDirty && scrolling.mode.kind !== 'landing') transcriptHistory.fill();
  commitTransition(settled);
  if (events.length || scrolled || layout || stored !== undefined || !settled || scrollDecision.request || scrolling.mode.kind === 'landing') locationPending = true;
  if (locationPending && settled && stored === undefined && !scrollDecision.request && scrolling.mode.kind !== 'landing') { writeLocation({ measurement, fresh: measuredNow }); locationPending = false; }
  renderTopics();
  reportUnread();
  for (const resolve of waiters.splice(0)) resolve();
  for (const waiter of metrics?.waiting.splice(0) ?? []) waiter();
  schedule();
  armCap();
}
function contentEnd(viewport: number): number {
  const transcript = element('transcript'), scroll = element('scroll');
  return element('room').getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop + parseFloat(getComputedStyle(transcript).paddingBottom) - viewport;
}
type Geo = { top: number; max: number; viewport: number; width: number; origin: number };
const geometry = (): Geo => { const m = lastMeasurement ?? measure(); return { ...m, top: scrolling.seen?.top ?? m.top }; };
const messageRows = (): ArrayLike<Element> => state.view.type === 'job' ? job.rows() : element('items').children;
const itemOf = (row: Element | undefined): ItemId | undefined => row instanceof HTMLElement ? row.dataset.seq !== undefined ? { kind: 'message', seq: Number(row.dataset.seq) } : row.dataset.byte !== undefined ? { kind: 'job', byte: Number(row.dataset.byte) } : undefined : undefined;
function unitView(row: RowId): HTMLElement | undefined {
  const seq = row.source.seq;
  if ((row.kind === 'text' || row.kind === 'run') && !groupTitles.has(seq) && !groupReplies.has(seq) && !hasDivider(seq) && sameRow(unitRows(seq)[0], row)) return views.get(seq)?.view;
  switch (row.kind) {
    case 'unread': return views.get(row.source.seq)?.view.querySelector<HTMLElement>('.ko-unread') ?? undefined;
    case 'topic-title': return views.get(row.source.seq)?.view.querySelector<HTMLElement>('.ko-topic-group') ?? undefined;
    case 'reply': return replyAt(row.source.seq)?.view;
    case 'run': return openers.get(rowKey(row))?.view;
    case 'text': return texts.get(rowKey(row))?.view;
  }
}
const rowOf = (item: ItemId): HTMLElement | undefined => {
  if (item.kind === 'job') return job.row(item.byte);
  if (item.row) return unitView(item.row);
  const parts = runParts(shown(item.seq)), first = parts[0];
  const seq = first && first.kind !== 'boundary' ? runOf(runContext(), first.source)?.seq ?? item.seq : item.seq;
  const view = views.get(seq)?.view;
  if (shown(seq)?.kind === 'assistant') return Array.from(view?.children ?? []).find((child): child is HTMLElement => child instanceof HTMLElement && child.classList.contains('msg')) ?? view;
  return shown(seq)?.kind === 'user' ? view?.querySelector<HTMLElement>('.user') ?? view : view;
};
function measure(): Measure {
  const scroll = element('scroll');
  const top = scroll.scrollTop;
  const origin = element('transcript').offsetTop + element('items').offsetTop;
  const viewport = scroll.clientHeight;
  const rect = scroll.getBoundingClientRect();
  const mounted = new Map<number, { row: Row; element: Element }>(), projected = new Map<string, { row: Row; element: Element }>(), units = new Map<number, RowId[]>();
  const jobView = state.view.type === 'job';
  for (const view of jobView ? Array.from(messageRows()) : resetting ? [] : [...views.values()].map(entry => entry.view)) {
    const item = itemOf(view);
    if (!item || view instanceof HTMLElement && view.hidden) continue;
    const box = view.getBoundingClientRect();
    const messageBox = item.kind === 'message' && (shown(item.seq)?.kind === 'user' || groupTitles.has(item.seq) || groupReplies.has(item.seq) || hasDivider(item.seq)) ? (rowOf(item) ?? view).getBoundingClientRect() : box;
    const row: Row = {
      item,
      top: top + messageBox.top - rect.top,
      bottom: top + messageBox.bottom - rect.top,
    };
    mounted.set(item.kind === 'message' ? item.seq : item.byte, { row, element: view });
    if (item.kind === 'message') {
      const keys = unitRows(item.seq); units.set(item.seq, keys);
      for (const key of keys) {
        const address: ItemId = { ...item, row: key }, target = unitView(key);
        if (!target) continue;
        const bounds = target === view ? box : target.getBoundingClientRect();
        const row: Row = { item: address, top: top + bounds.top - rect.top, bottom: top + bounds.bottom - rect.top };
        projected.set(rowKey(key), { element: target, row });
      }
    }
  }
  let anchorRow: Row | undefined;
  for (const { row } of [...mounted.values()].filter(({ row }) => row.item.kind !== 'message' || !units.get(row.item.seq)?.some(row => (row.kind === 'text' || row.kind === 'run'))).concat([...projected.values()])) {
    if (row.bottom > top && (!anchorRow || row.top < anchorRow.top)) anchorRow = row;
  }
  if (!jobView && (!anchorRow || anchorRow.top > top + viewport)) {
    const t = ensureTable();
    let low = 0, high = order.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (t.starts[middle + 1] > top - origin) high = middle; else low = middle + 1;
    }
    const seq = order[Math.min(low, order.length - 1)];
    if (seq !== undefined) {
      const y = origin + rowTop(seq);
      anchorRow = { item: { kind: 'message', seq }, top: y, bottom: y + extentOf(seq) };
    }
  }
  const measurement: Measure = {
    now: performance.now(),
    settled: false, layout: 'none', scrolled: false,
    top,
    max: Math.max(0, scroll.scrollHeight - viewport),
    end: contentEnd(viewport),
    lead: parseFloat(getComputedStyle(element('transcript')).paddingTop),
    tail: origin + ensureTable().starts[order.length],
    viewport,
    width: scroll.clientWidth,
    origin,
    dock: viewport - dockHeight,
    focused: window.koaFocused ?? document.hasFocus(),
    visible: window.koaFocused ?? document.visibilityState === 'visible',
    reducedMotion: reducedMotion(),
    windowMax: jobView ? undefined : Math.max(0, ensureTable().starts[order.length] - viewport),
    anchor: anchorRow && { item: anchorRow.item, offset: anchorRow.top - top, edge: 'row' },
    lookup(item): Lookup {
      const key = item.kind === 'message' ? item.seq : item.byte;
      const target = item.kind === 'message' && item.row ? unitView(item.row) : rowOf(item), unit = item.kind === 'message' && item.row ? projected.get(rowKey(item.row)) : undefined;
      if (unit && target === unit.element) return { kind: 'mounted', row: unit.row };
      if (item.kind === 'message' && !item.row && target && target !== views.get(key)?.view) { const box = target.getBoundingClientRect(); return { kind: 'mounted', row: { item, top: top + box.top - rect.top, bottom: top + box.bottom - rect.top } }; }
      const found = mounted.get(item.kind === 'message' && target ? rowSeq(target) ?? key : key);
      if (found && target === found.element) return { kind: 'mounted', row: { ...found.row, item } };
      if (item.kind === 'message') {
        const t = ensureTable();
        if (t.index.has(item.seq)) {
          const y = origin + rowTop(item.seq);
          return { kind: 'unmounted', row: { item, top: y, bottom: y + extentOf(item.seq), windowTop: y } };
        }
        if (transcriptHistory.more && (order[0] === undefined || item.seq < order[0])) return { kind: 'unloaded' };
        let low = 0, high = order.length;
        while (low < high) {
          const middle = (low + high) >> 1;
          if (order[middle] > item.seq) high = middle; else low = middle + 1;
        }
        const seq = order[low];
        const y = seq === undefined ? 0 : origin + rowTop(seq);
        return { kind: 'removed', next: seq === undefined ? undefined : { item: { kind: 'message', seq }, top: y, bottom: y + extentOf(seq) } };
      }
      if (item.byte < job.start()) return { kind: 'unloaded' };
      let next: Row | undefined;
      for (const { row } of mounted.values()) {
        if (row.item.kind === 'job' && row.item.byte > item.byte && (!next || row.top < next.top)) next = row;
      }
      return { kind: 'removed', next };
    },
  };
  if (measurement.anchor) measurement.anchor = heldAnchor(measurement.anchor, measurement.lookup);
  return lastMeasurement = measurement;
}
function applyScroll(decision: Decision) {
  let stored: number | undefined;
  if (currentDock.latest?.unread !== (decision.latest.show ? decision.latest.count : undefined)) renderDock(dockModel());
  if (decision.room !== roomHeight) { roomHeight = decision.room; element('room').style.height = roomHeight + 'px'; }
  if (decision.scrollTop !== undefined) {
    const scroll = element('scroll');
    scroll.scrollTop = decision.scrollTop;
    stored = scroll.scrollTop;
  }
  if (decision.request?.type === 'mount') windowDirty = true;
  else if (decision.request?.type === 'load') {
    const { item, generation } = decision.request;
    if (item.kind === 'message') transcriptHistory.anchor(item.seq, generation);
    else {
      const before = job.start();
      void job.earlier().then(() => { if (generation === scrolling.generation && job.start() >= before) decide({ type: 'load-failed', generation }); schedule(); });
    }
  }
  if (decision.frame) schedule();
  return stored;
}
type PageScrollEvent = ScrollEvent extends infer E ? E extends import('./scroll.ts').Observation ? Omit<E, keyof import('./scroll.ts').Observation | 'layout'> : E extends { type: 'item' } ? Omit<E, 'focused'> : E : never;
function reduceEvents() {
  const events = scrollEvents.splice(0);
  const before = scrolling.unread, divider = scrolling.divider;
  const reduced = reduce(scrolling, events);
  scrolling = reduced.state;
  if (scrolling.unread !== before) topicsDirty = true;
  if (JSON.stringify(divider) !== JSON.stringify(scrolling.divider)) {
    for (const target of [divider, scrolling.divider]) if (target.type === 'at') { dirty.add(target.seq); const view = views.get(target.seq)?.view; if (view) dirtyExtent(view); else extents.delete(target.seq); }
    windowDirty = true;
  }
  return { events, scrolled: reduced.scrolled };
}
function decide(event: PageScrollEvent) {
  switch (event.type) {
    case 'input': case 'focus': case 'visibility': case 'latest': case 'resize':
      if (event.type === 'input' || event.type === 'visibility') cancelTopicSend();
      scrollEvents.push({ ...measure(), ...event }); break;
    case 'scroll': {
      const input = scrollEvents.findLastIndex(event => event.type === 'input');
      const observation = measure();
      element('topics').classList.toggle('ko-topics-scrolled', observation.top > 0);
      scrollEvents.push({ ...observation, ...event, layout: scrollEvents.some((event, index) => index > input && (event.type === 'layout' || event.type === 'history' || event.type === 'resize')) });
      break;
    }
    case 'item': scrollEvents.push({ ...event, focused: (window.koaFocused ?? document.hasFocus()) && (window.koaFocused ?? document.visibilityState === 'visible') }); break;
    default: scrollEvents.push(event);
  }
  schedule();
}
const hasDivider = (seq: number) => state.view.type === 'root' && scrolling.divider.type === 'at' && scrolling.divider.seq === seq;
function unitRows(seq: number): RowId[] {
  const item = shown(seq), context = runContext(), keys: RowId[] = [];
  if (!item) return keys;
  if (item.kind === 'assistant') item.blocks.forEach((block, index) => { if (visibleText(block)) keys.push({ kind: 'text', source: { kind: 'block', seq, index } }); });
  for (const part of runParts(item)) if (part.kind === 'step' && sourceKey(part.source) === sourceKey(runOwner(context, part.source))) keys.push({ kind: 'run', source: part.source });
  keys.sort((a, b) => (a.source.kind === 'block' ? a.source.index : 0) - (b.source.kind === 'block' ? b.source.index : 0));
  const trailing = trailingRun(context, seq);
  if (trailing?.owner.kind === 'item' && trailing.owner.seq === seq && (trailing.failed || folds.get(rowKey({ kind: 'run', source: trailing.owner })))) keys.unshift({ kind: 'run', source: trailing.owner });
  if (groupTitles.has(seq)) keys.unshift({ kind: 'topic-title', source: { kind: 'item', seq } });
  if (groupReplies.has(seq)) keys.push({ kind: 'reply', source: { kind: 'item', seq } });
  if (hasDivider(seq)) keys.unshift({ kind: 'unread', source: { kind: 'item', seq } });
  return keys;
}
function changedItem(seq: number, appended: boolean) {
  const stored = items.get(seq);
  if (!stored) return;
  const item = shown(seq), visible = new Set(unitRows(seq).map(rowKey));
  const topic = state.view.type === 'root' && 'topic' in stored ? stored.topic : undefined;
  const counts = countedMessage(stored) && (state.view.type !== 'root' || topic !== undefined);
  if (!item || stored.kind === 'assistant' && item.kind !== 'assistant') {
    decide({ type: 'item', seq, topic, shown: false, kind: counts ? stored.kind === 'user' ? 'user' : 'assistant' : 'other', visible: false, appended });
    return;
  }
  decide({ type: 'item', seq, topic, shown: true, kind: counts ? item.kind === 'user' ? 'user' : 'assistant' : 'other', visible: counts, rows: item.kind === 'assistant' ? unitRows(seq).filter(row => row.kind === 'text').map(row => ({ row, visible: visible.has(rowKey(row)) })) : item.kind === 'user' && countedMessage(item) ? [{ visible: true }] : undefined, appended });
}
function revealStep(memo: TextMemo, now: number, viewport: number) {
  const { reveal } = memo, tail = reveal?.tail;
  if (!reveal || !tail?.units) return;
  const shown = reveal.landing ? tail.units.findLast(unit => unit.complete)?.bottom ?? 0 : revealHeight(tail.units, tail.shown, REVEAL.cap * viewport, now - reveal.at >= REVEAL.wait);
  delete reveal.landing;
  if (shown === undefined || Math.abs(shown - tail.clip) <= .5) return;
  if (shown > tail.shown) { reveal.at = now; memo.grown = Math.max(memo.grown, memo.blocks.length); }
  tail.shown = Math.max(tail.shown, shown);
  tail.clip = shown;
  tail.view.style.minHeight = tail.shown + 'px';
  tail.view.style.maxHeight = shown + 'px';
  tail.view.style.clipPath = `inset(0 0 max(0px, calc(100% - ${shown}px)) 0)`;
  tail.view.classList.toggle('dormant', tail.shown === 0);
  dirtyExtent(memo.view);
}

function thumbnails(refs: ImageRef[], owner: () => Map<string, Slot>, name?: string) {
  const view = node('div', undefined, 'thumbs');
  return { view, load() {
    if (view.childNodes.length) return;
    const slots = owner();
    for (const ref of refs) {
      const key = 'image:' + ref.id;
      const saved = slots.get(key);
      const thumb = saved?.type === 'image' ? saved.view : node('button', undefined, 'thumb ko-image ko-image-loading');
      if (!saved || saved.type !== 'image') { thumb.type = 'button'; thumb.append(node('img')); slots.set(key, { type: 'image', view: thumb }); }
      const image = thumb.firstElementChild;
      if (!(image instanceof HTMLImageElement)) throw Error('Invalid image slot');
      const base = '/images/' + encodeURIComponent(ref.id) + '?e=' + encodeURIComponent(epoch) + '&r=' + ref.revision, src = scoped(base, state.sessionId);
      thumb.setAttribute('data-base', base);
      if (image.getAttribute('src') !== src) {
        thumb.classList.remove('gone', 'ko-image-gone'); thumb.classList.add('ko-image-loading'); thumb.removeAttribute('role'); thumb.removeAttribute('title'); thumb.disabled = false;
        while (thumb.children.length > 1) thumb.lastElementChild?.remove();
        const size = ref.width && ref.height ? ref.width + '×' + ref.height : '';
        thumb.setAttribute('aria-label', 'Preview image' + (size ? ' ' + size : ''));
        image.alt = ''; image.hidden = false;
        if (ref.width && ref.height) { image.width = ref.width; image.height = ref.height; image.style.setProperty('--w', ref.width + 'px'); image.style.setProperty('--r', String(ref.width / ref.height)); }
        else { image.removeAttribute('width'); image.removeAttribute('height'); image.style.removeProperty('--w'); image.style.removeProperty('--r'); }
        const target = thumb;
        image.onload = () => { target.classList.remove('ko-image-loading'); };
        image.onerror = () => {
          if (target.classList.contains('gone')) return;
          target.classList.remove('ko-image-loading'); target.classList.add('gone', 'ko-image-gone'); target.setAttribute('role', 'img'); target.setAttribute('aria-label', 'Image unavailable'); target.title = 'Image unavailable'; target.disabled = true;
          image.hidden = true; target.append(node('span', 'Image unavailable'));
        };
        image.setAttribute('src', src);
      }
      const target = thumb;
      target.onclick = () => { if (!target.disabled) preview(scoped(base, state.sessionId), target, 'image', composerFocus, name, ref.bytes); };
      view.append(thumb);
    }
  } };
}

function displayPath(value: string) { return state.home && (value === state.home || value.startsWith(state.home + '/')) ? '~' + value.slice(state.home.length) : value; }
const duration = (ms: number | undefined, separator = '') => ms === undefined ? '' : ms < 100 && !separator ? Math.round(ms) + 'ms' : ms >= 60000 ? Math.floor(ms / 60000) + 'm' + separator + String(Math.floor(ms / 1000) % 60).padStart(2, '0') + 's' : Number((ms / 1000).toFixed(1)) + 's';
function toggleAt(line: HTMLElement, change: () => void) {
  const row = Array.from(messageRows()).find(row => row.contains(line));
  const item = itemOf(row);
  if (!row || !item) { change(); return; }
  const before = line.getBoundingClientRect().top;
  const rowBefore = row.getBoundingClientRect().top;
  change();
  flushExtents();
  const measurement = measure();
  const found = measurement.lookup(item);
  if (found.kind !== 'mounted') return;
  const delta = row.contains(line) ? line.getBoundingClientRect().top - before : row.getBoundingClientRect().top - rowBefore;
  const top = measurement.top + delta;
  decide({ type: 'layout', cause: 'toggle', anchor: { item, offset: found.row.top - top, edge: 'row' } });
}
function fold(view: HTMLElement, key: string, line: HTMLElement, details: HTMLElement, show?: () => void, className = 'ko-run-open', changed?: () => void) {
  view.classList.toggle(className, folds.get(key) === true);
  line.setAttribute('role', 'button'); line.tabIndex = -1;
  line.setAttribute('aria-expanded', String(folds.get(key) === true));
  const toggle = () => { if (view.classList.contains('no-detail')) return; const open = !view.classList.contains(className); folds.set(key, open); view.classList.toggle(className, open); line.setAttribute('aria-expanded', String(open)); if (open) show?.(); changed?.(); const row = Array.from(messageRows()).find(row => row.contains(view)); rhythm(row ? [row] : []); dirtyExtent(view); };
  openers.set(key, { view, open: () => { if (!view.classList.contains(className)) toggle(); } });
  line.onclick = event => { if (!(event?.target instanceof Element && event.target.closest('a'))) toggleAt(line, toggle); };
  line.onkeydown = event => { if (!(event.target instanceof Element && event.target.closest('a')) && !event.metaKey && !event.ctrlKey && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); toggleAt(line, toggle); } };
  if (view !== line && line.parentNode !== view) view.append(line);
  view.append(details);
  if (folds.get(key)) show?.();
}
const isLive = (step: Step) => step.kind === 'block' && !step.item.final && step.item.stop !== 'aborted' && (step.block.type === 'tool' ? step.block.state.type === 'running' || step.block.state.type === 'pending' : step.block.ended === undefined);
const setText = (target: HTMLElement, next: string) => { if (target.textContent !== next) target.textContent = next; };
const stepShape = (step: Step) => step.kind !== 'block' ? step.kind : step.block.type === 'tool' ? 'tool:' + step.block.name : step.block.type;
const stepFailed = (step: Step) => step.kind === 'block' && step.block.type === 'tool' && step.block.state.type === 'done' && step.block.state.error;
function rescue(host: HTMLElement, into: HTMLElement) {
  if (working) for (const mark of [working.primary, ...working.extra.values()]) if (host.contains(mark)) into.append(mark);
}
function topicName(id: TopicId) { return 'topics' in state ? state.topics.find(topic => topic.id === id)?.name ?? 'New topic' : 'New topic'; }
function stepMarks(step: Step): StepMarks {
  const child = node('div', undefined, 'ko-run step'), row = node('div', undefined, 'ko-run-line'), sum = node('span', undefined, 'ko-run-summary');
  const block = step.kind === 'block' ? step.block : undefined;
  const name = block?.type === 'tool' && !block.agent && block.name !== 'async_bash' && (block.name === 'bash' || stepInfo({ ...step, args: {} }).labelClass === 'path') ? node('span', block.name) : undefined;
  const label = node('span'), result = node('span'), time = node('span'), outcome = node('span', undefined, 'outcome'), detail = node('div', undefined, 'ko-run-body');
  if (name) sum.append(name, ' ');
  sum.append(label, ' '); outcome.append(result, time); row.append(node('span', '›', 'ko-run-mark'), sum, outcome);
  const marks: StepMarks = { key: step.key, shape: stepShape(step), links: '', cwd: '', child, sum, name, label, after: name ?? label, tail: [], tailKey: '', result, time, detail, current: step, live: false };
  fold(child, step.key, row, detail, () => marks.show?.());
  return marks;
}
function stepDetail(marks: StepMarks, step: Step & { args: Record<string, unknown>; file: string | undefined }, info: ReturnType<typeof stepInfo>) {
  const block = step.kind === 'block' ? step.block : undefined, nodes: Node[] = [];
  const refs = block?.type === 'tool' && 'result' in block.state ? block.state.result?.images : undefined;
  marks.images = refs?.length ? thumbnails(refs, () => marks.current.slots, step.file) : undefined;
  let diff: HTMLElement | undefined;
  for (const part of stepParts(step, info, displayPath(state.cwd), !!marks.images)) {
    switch (part.kind) {
      case 'notice': { const body = noticeRow(part.row, true); if (body.childNodes.length) nodes.push(body); break; }
      case 'agent': { const body = prose(undefined, part.text, true, undefined, 'agent'); body.className = 'agent-body ko-prose'; nodes.push(body); break; }
      case 'job': { const head = node('div', undefined, 'job-head'); head.append(jobOpen(part.job)); nodes.push(head, node('pre', part.text, 'ko-run-output')); if (part.facts) nodes.push(node('div', part.facts, 'delta')); break; }
      case 'prose': { const body = prose(step.key + ':post', part.text, step.item.final, undefined, 'output'); body.className = 'think output-body ko-prose ko-prose-quiet'; nodes.push(body); break; }
      case 'redacted': nodes.push(node('div', part.text, 'think redacted')); break;
      case 'head': diff = node('div', undefined, 'ko-diff-lines'); diff.append(node('div', part.text, 'ko-diff-head')); nodes.push(diff); break;
      case 'diff': { const row = node('div', part.mark + part.text, 'ko-diff-line' + (part.change === 'ctx' ? '' : ' ko-diff-' + part.change)); diff?.append(row); break; }
      case 'command': nodes.push(node('pre', part.text, 'ko-run-output')); break;
      case 'cwd': nodes.push(node('div', part.text, 'kv')); break;
      case 'log': nodes.push(jobLog(part.job)); break;
      case 'result': nodes.push(node(part.note ? 'div' : 'pre', part.text, part.note ? 'note' : 'ko-run-output')); break;
      case 'cut': nodes.push(node('div', part.text, 'delta')); break;
    }
  }
  marks.child.classList.toggle('agent-step', !!info.card);
  marks.child.classList.toggle('job-step', step.kind === 'job');
  if (marks.images) { if (block?.type === 'tool' && block.name === 'read') marks.images.view.classList.add('large'); nodes.push(marks.images.view); }
  marks.detail.replaceChildren(...nodes);
  const disclosure = nodes.length > 0 || block?.type === 'thinking' && !!block.text;
  marks.child.classList.toggle('no-detail', !disclosure);
  const line = marks.child.firstElementChild;
  if (!disclosure) { marks.child.classList.remove('ko-run-open'); folds.delete(step.key); line?.removeAttribute('role'); line?.removeAttribute('aria-expanded'); }
  else { line?.setAttribute('role', 'button'); line?.setAttribute('aria-expanded', String(folds.get(step.key) === true)); }
  noticeDisclosure(marks);
}
function noticeDisclosure(marks: StepMarks) {
  if (marks.current.kind !== 'notice') return;
  const full = (marks.detail.textContent ?? '').replace(/\s+/g, ' ').trim(), label = (marks.label.textContent ?? '').replace(/\s+/g, ' ').trim();
  const more = !!full && (!label.includes(full) || marks.sum.scrollWidth > marks.sum.clientWidth), line = marks.child.firstElementChild;
  marks.child.classList.toggle('no-detail', !more);
  if (more) { line?.setAttribute('role', 'button'); line?.setAttribute('aria-expanded', String(folds.get(marks.key) === true)); }
  else { marks.child.classList.remove('ko-run-open'); folds.delete(marks.key); line?.removeAttribute('role'); line?.removeAttribute('aria-expanded'); }
}
function stepTime(marks: StepMarks, step: Step, info: ReturnType<typeof stepInfo>) {
  const block = step.kind === 'block' ? step.block : undefined, error = stepFailed(step) || info.failed;
  const result = info.aborted ? 'aborted' : '', ended = block?.ended ?? (info.aborted && step.kind === 'block' ? step.item.ended : !step.item.final ? Date.now() : undefined);
  setText(marks.result, result); marks.result.className = error ? 'ko-run-error' : '';
  setText(marks.time, step.kind !== 'block' ? timestamp(step.item.at) : (result ? ' ' : '') + duration((block?.type === 'tool' ? block.durationMs : undefined) ?? (block?.started !== undefined && ended !== undefined ? ended - block.started : undefined)));
  marks.time.className = 'ko-time' + (step.kind === 'block' && !info.card && error ? ' ko-run-error' : '');
}
function patchStep(marks: StepMarks, step: Step & { args: Record<string, unknown>; file: string | undefined }, info: ReturnType<typeof stepInfo>, links: string) {
  const block = step.kind === 'block' ? step.block : undefined, error = stepFailed(step) || info.failed;
  const previous = marks.current, cwd = block?.type === 'tool' && block.name === 'bash' ? displayPath(state.cwd) : '';
  const changed = step.kind === 'block' ? previous.kind !== 'block' || previous.block !== step.block : previous.kind !== step.kind || previous.item !== step.item;
  const detailsChanged = (info.card ? marks.card !== info.card || marks.links !== links : changed || marks.cwd !== cwd) || !marks.tail.length;
  marks.current = step; marks.live = isLive(step);
  if (step.file !== marks.file) {
    marks.file = step.file;
    if (step.file && step.kind === 'block') previewFile(marks.label, '/steps/' + step.item.seq + '/' + step.index + '/file');
    else marks.label.onmousedown = marks.label.onclick = null;
  }
  if (marks.name) marks.name.className = 'ko-run-name' + (error ? ' ko-run-error' : '');
  const labelClass = (info.labelClass === 'name' ? 'ko-run-name' : info.labelClass === 'cmd' ? 'ko-run-command' : info.labelClass === 'path' ? 'ko-run-path' : info.labelClass) + (error ? ' ko-run-error' : '');
  marks.label.className = marks.file ? labelClass + ' preview-file' : labelClass;
  if (info.card && (marks.card !== info.card || marks.links !== links)) marks.label.replaceChildren(...agentLead(info.card, info.label).childNodes);
  else if (!info.card && info.post) {
    const post = info.post.destination, tag = post.type === 'topic' ? 'a' : 'span';
    if (marks.postName?.tagName !== tag.toUpperCase()) {
      const name = node(tag, undefined, 'post-name'); marks.postName = name;
      if (post.type === 'topic') { name.setAttribute('href', '#'); name.onclick = event => { event.preventDefault(); event.stopPropagation(); const current = marks.current; if (current.kind === 'block' && current.block.type === 'tool' && current.block.post?.type === 'topic') showTopic(current.block.post.topic); }; }
      marks.label.replaceChildren(info.post.prefix, name);
    }
    const name = marks.postName;
    if (name) { setText(name, info.post.name); if (post.type === 'topic') { const topic = 'topics' in state ? state.topics.find(topic => topic.id === post.topic) : undefined, colour = String(topic?.colour ?? 'new'); if (name.dataset.topicColour !== colour) name.dataset.topicColour = colour; } }
  } else if (!info.card) setText(marks.label, info.label);
  for (const mention of marks.label.querySelectorAll('.ko-mention')) mention.classList.toggle('ko-run-error', error);
  marks.card = info.card; marks.links = links; marks.cwd = cwd;
  if (marks.tailKey !== info.detail || !marks.tail.length) {
    marks.tailKey = info.detail;
    for (const old of marks.tail) old.remove();
    const counts = info.detail.match(/^\+(\d+) −(\d+)$/);
    marks.tail = counts ? [node('span', '+' + counts[1], 'added'), node('span', ' '), node('span', '−' + counts[2], 'ko-run-error')] : [node('span', info.detail, info.card ? 'agent-preview' : step.kind === 'job' && error ? 'delta ko-run-error' : 'delta')];
    marks.sum.append(...marks.tail);
  }
  stepTime(marks, step, info);
  if (detailsChanged) {
    const thinking = block?.type === 'thinking' && !block.redacted || block?.type === 'output';
    if (!thinking && !info.post) stepDetail(marks, step, info);
    marks.show = info.post ? () => stepDetail(marks, step, info) : thinking ? () => {
      const current = marks.current;
      if (current.kind !== 'block' || !['thinking', 'output'].includes(current.block.type) || !('text' in current.block) || !current.block.text) return;
      const view = prose(current.key, current.block.text, current.item.final, undefined, current.block.type === 'output' ? 'output' : 'plain', textBirths.has(current.key) ? 'live' : 'landing'); view.className = 'think ko-prose ko-prose-quiet' + (current.block.type === 'output' ? ' output-body' : '');
      if (marks.detail.firstChild !== view) marks.detail.replaceChildren(view);
    } : marks.images?.load;
  }
  if (folds.get(step.key)) marks.show?.();
}
function patchRunLine(marks: RunMarks, input: Step[], links = JSON.stringify(state.agents)) {
  const entries = input.map(step => { const block = step.kind === 'block' ? step.block : undefined; const value = { ...step, args: block?.type === 'tool' ? toolArgs(block) : {}, file: block ? pathArg(block) : undefined }; return { step, value, info: stepInfo(value, topicName) }; });
  const failed = new Set(entries.filter(({ step, info }) => (step.kind !== 'notice' || step.item.kind === 'assistant') && (stepFailed(step) || info.failed)).map(({ info }) => info.kind));
  marks.names.className = 'names worked' + (failed.size ? ' ko-run-error' : '');
  const aborted = input.some(step => step.kind === 'block' && step.item.stop === 'aborted' && step.item.blocks.slice(step.index + 1).every(block => block.type !== 'text' || !block.text));
  const owner = trailingOwner();
  const active = input.some(isLive) || state.working && state.view.type !== 'job' && state.compaction !== 'running' && state.since !== undefined && !!owner && rowKey({ kind: 'run', source: owner }) === marks.key && !aborted;
  const counts = new Map<string, { count: number; info: ReturnType<typeof stepInfo> }>();
  for (const { info } of entries) { const old = counts.get(info.kind); counts.set(info.kind, { count: (old?.count ?? 0) + 1, info }); }
  const namesKey = [...counts].map(([kind, { count }]) => kind + ':' + count + (failed.has(kind) ? '!' : '')).join(',') + ':' + links;
  if (marks.namesKey !== namesKey) {
    marks.namesKey = namesKey; const parts: (Node | string)[] = [];
    for (const [kind, { count, info }] of counts) {
      if (parts.length) parts.push(', ');
      const name = node('span', undefined, failed.has(kind) ? 'ko-run-error' : '');
      if (info.card) { const ref = info.card.direction === 'in' ? info.card.from : info.card.to, mention = who(ref); mention.classList.toggle('ko-run-error', failed.has(kind)); name.append((info.card.direction === 'in' ? 'from' : 'to') + ' ', mention); }
      else name.textContent = (info.summary ?? info.kind) + (count > 1 ? ' x' + count : '');
      if (info.card && count > 1) name.append(' x' + count);
      parts.push(name);
    }
    marks.names.replaceChildren(...parts);
    marks.summary.parentElement?.setAttribute('title', [...counts.values()].map(({ count, info }) => (info.card ? (info.card.direction === 'in' ? 'from @' + info.card.from.name : 'to @' + info.card.to.name) : info.summary ?? info.kind) + (count > 1 ? ' x' + count : '')).join(', '));
  }
  const intervals = input.flatMap(step => {
    if (step.kind !== 'block') return [[step.item.at, step.item.at]];
    const block = step.block;
    const start = block.started;
    if (start === undefined) return [];
    const end = Math.max(start, block.ended ?? (block.type === 'tool' && block.durationMs !== undefined ? start + block.durationMs : start), step.item.ended ?? start);
    return [[start, end]];
  }).sort((a, b) => a[0] - b[0]);
  if (input.some(step => step.kind === 'block')) {
    const start = intervals[0]?.[0];
    let end = Math.max(...intervals.map(interval => interval[1]));
    const last = input.at(-1);
    if (last) {
      for (let seq: number | undefined = last.item.seq; seq !== undefined; seq = nextSeq(seq)) {
        const item = shown(seq);
        if (!item) break;
        if (item.kind === 'assistant') {
          if (item.post) { end = item.at; break; }
          end = Math.max(end, item.ended ?? -Infinity);
        }
        if (seq !== last.item.seq && runParts(item).some(part => part.kind === 'boundary')) break;
      }
    }
    if (active) end = Date.now();
    const seconds = Math.max(1, Math.ceil(start === undefined ? 0 : (end - start) / 1000));
    const text = seconds < 60 ? seconds + 's' : seconds < 3600 ? Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's' : Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds % 3600 / 60) + 'm';
    marks.names.replaceChildren(...(active ? [] : ['Worked for ']), node('span', text, 'dur'));
    if (aborted) marks.names.append(' ', node('span', '· aborted', 'ab'));
    const line = marks.summary.parentElement;
    line?.setAttribute('aria-label', 'Worked for ' + text + (aborted ? ' · aborted' : '') + ', ' + line.getAttribute('title'));
  }
  return entries;
}
function patchRun(marks: RunMarks, input: Step[], links = JSON.stringify(state.agents)) {
  marks.links = links; marks.cwd = displayPath(state.cwd);
  const entries = patchRunLine(marks, input, links);
  const known = new Map(marks.steps.map(record => [record.key, record]));
  marks.steps = entries.map(({ step, value, info }) => {
    let record = known.get(step.key); known.delete(step.key);
    if (record && record.shape !== stepShape(step)) { rescue(record.child, marks.summary); record.child.remove(); record = undefined; }
    record ??= stepMarks(step); patchStep(record, value, info, links);
    if (value.kind === 'agent') record.child.dataset.turnSeq = String(value.item.seq);
    return record;
  });
  for (const old of known.values()) { rescue(old.child, marks.summary); old.child.remove(); }
  marks.steps.forEach((record, index) => { if (marks.children.children[index] !== record.child) marks.children.insertBefore(record.child, marks.children.children[index] ?? null); });
  if (marks.steps.some(step => step.live)) liveMarks.set(marks.key, marks); else liveMarks.delete(marks.key);
  dirtyExtent(marks.summary);
}
function bareRun(): Extract<WorkingPlace, { kind: 'bare' }> {
  const row = node('div', undefined, 'ko-run transcript-run working'), line = node('div', undefined, 'ko-run-line'), sum = node('span', undefined, 'ko-run-summary');
  line.append(sum); row.append(line); return { kind: 'bare', row, line, sum };
}
function trailingOwner() {
  for (const seq of [...order].reverse()) {
    const item = shown(seq), part = item && runParts(item).at(-1);
    if (part) { const owner = part.kind !== 'boundary' ? runOf(runContext(), part.source) : undefined; return owner; }
  }
}
function setTrailingOpen(post: number, open: boolean) {
  const source: Source = { kind: 'item', seq: post }, key = rowKey({ kind: 'run', source });
  folds.set(key, open);
  const segment = currentFiling().folded.get(post);
  if (open && segment?.tailFrom !== undefined && segment.span) for (const seq of order) {
    if (seq < segment.tailFrom || seq > segment.span.last.seq) continue;
    for (const part of runParts(shown(seq))) if (part.kind !== 'boundary' && sourceKey(runOwner(runContext(), part.source)) === sourceKey(source)) folds.set(sourceKey(part.source), true);
  }
  segmentCache.clear(); dirty.add(post); windowDirty = true; schedule();
}
function run(input: Step[]) {
  const first = input[0], source = runOwner(runContext(), first.kind === 'block' ? { kind: 'block', seq: first.item.seq, index: first.index } : { kind: 'item', seq: first.item.seq });
  const { row: view, line, sum: summary } = bareRun(), names = node('span', undefined, 'names'), children = node('div', undefined, 'ko-run-steps');
  view.classList.remove('working'); line.insertBefore(node('span', '›', 'ko-run-mark'), summary); summary.insertBefore(names, summary.firstChild);
  const marks: RunMarks = { key: rowKey({ kind: 'run', source }), links: '', cwd: '', summary, names, namesKey: '', children, steps: [] };
  fold(view, marks.key, line, children, undefined, 'ko-run-open', () => {
    if (source.kind === 'item' && trailingRun(runContext(), source.seq)) setTrailingOpen(source.seq, folds.get(marks.key) === true);
    reconcileWorking();
  });
  runMarks.set(view, marks);
  patchRun(marks, input); return view;
}
function removeRow(view: HTMLElement) {
  const before = view.previousElementSibling;
  if (before instanceof HTMLElement) { rhythmPending.add(before); dirtyExtent(before); }
  dirtyExtent(view.parentElement ?? view);
  extentDirty.delete(view); view.remove();
}
function clearWorking() {
  if (working?.place.kind === 'bare') removeRow(working.place.row);
  if (working) { dirtyExtent(working.primary); working.primary.remove(); working.extra.forEach(mark => { dirtyExtent(mark); mark.remove(); }); working = undefined; }
}
function lastRun() { const source = trailingOwner(); return source ? openers.get(rowKey({ kind: 'run', source }))?.view : undefined; }
function reconcileWorking() {
  const since = state.working && state.view.type !== 'job' && state.compaction !== 'running' && (state.view.type !== 'root' || 'topics' in state && (topics.shown().type === 'all' || state.topics.some(row => row.id === activeTopic()))) ? state.since : undefined;
  const tail = lastRun(), edge = currentFiling().nextWork;
  const group = state.view.type === 'root' && topics.shown().type === 'all' && edge?.topic ? groupMembers.get(edge.seq) : undefined;
  const absent = state.view.type === 'root' && topics.shown().type === 'all' && edge?.topic && !group;
  for (const view of new Set([tail, working?.primary.parentElement?.parentElement?.parentElement])) {
    const marks = view && runMarks.get(view);
    if (marks) patchRunLine(marks, marks.steps.map(step => step.current));
  }
  element('tail-slot').hidden = state.view.type === 'job' || !!trailingOwner() || !!group || !!absent;
  if (since === undefined || !tail && absent) { clearWorking(); return; }
  if (working?.view !== state.view.id || working.since !== since) {
    clearWorking(); working = { view: state.view.id, since, primary: dots(), place: bareRun(), extra: new Map() };
  }
  const turn = working, spots: Spot[] = [], bare = turn.place.kind === 'bare' ? turn.place.row : undefined;
  if (tail) {
    turn.place = { kind: 'run' };
    for (const marks of liveMarks.values()) {
      const live = marks.steps.filter(step => step.live), open = folds.get(marks.key) === true;
      spots.push({ key: 'sum:' + marks.key, parent: marks.summary, before: marks.names });
      if (open) for (const step of live) spots.push({ key: 'step:' + step.key, parent: step.sum, before: step.after.nextSibling });
    }
    if (!spots.length) { const marks = runMarks.get(tail); if (marks) spots.push({ key: 'sum:' + marks.key, parent: marks.summary, before: marks.names }); }
  } else {
    if (turn.place.kind !== 'bare') turn.place = bareRun();
    const { row, sum } = turn.place, slot = group ? views.get(group.last)?.view : element('tail-slot');
    if (!slot) { clearWorking(); return; }
    const reply = group && replyAt(group.last)?.view;
    if (row.parentNode !== slot || reply && row.nextSibling !== reply) { removeRow(row); slot.insertBefore(row, reply || null); }
    spots.push({ key: 'bare', parent: sum, before: null });
  }
  const place = (mark: HTMLElement, { parent, before }: Omit<Spot, 'key'>) => {
    if (before !== mark && (mark.parentNode !== parent || mark.nextSibling !== before)) { dirtyExtent(mark); parent.insertBefore(mark, before); dirtyExtent(parent); }
  };
  if (spots[0]) place(turn.primary, spots[0]);
  const extra = new Map(spots.slice(1).map(spot => [spot.key, spot]));
  for (const [key, mark] of turn.extra) if (!extra.has(key)) { dirtyExtent(mark); mark.remove(); turn.extra.delete(key); }
  for (const [key, spot] of extra) { let mark = turn.extra.get(key); if (!mark) { mark = dots(); turn.extra.set(key, mark); } place(mark, spot); }
  if (tail && bare && bare !== tail) removeRow(bare);
}
function reconcileRuns() {
  const context = runContext(), groups = new Map<string, { source: Source; steps: Step[] }>(), touched = new Set<number>(), links = JSON.stringify(state.agents);
  for (const seq of [...views.keys()].sort((a, b) => a - b)) {
    touched.add(seq);
    const entry = views.get(seq); if (!entry) continue;
    for (const part of runParts(shown(seq))) if (part.kind !== 'boundary' && runOf(context, part.source)) {
      const key = sourceKey(part.source), source = runOwner(context, part.source), owner = sourceKey(source), group = groups.get(owner) ?? { source, steps: [] };
      const item = shown(seq); if (!item) continue;
      let step: StepInput | undefined;
      if (part.kind === 'notice') { const row = noticeOf(item); if (row) step = { kind: 'notice', item, row }; }
      else if (part.source.kind === 'block' && item.kind === 'assistant') {
        const index = part.source.index, block = item.blocks[index];
        if (block.type !== 'text') step = { kind: 'block', item, block, index };
      } else if (item.kind === 'agent') step = { kind: 'agent', item };
      else if (item.kind === 'job') step = { kind: 'job', item };
      if (step) { group.steps.push({ ...step, key, slots: entry.slots }); groups.set(owner, group); }
    }
  }
  for (const [key, { source, steps }] of groups) {
    const owner = views.get(source.seq)?.slots.get(key);
    if (owner?.type !== 'run') continue;
    const trailing = source.kind === 'item' && trailingRun(context, source.seq);
    if (trailing && !trailing.failed && !folds.get(rowKey({ kind: 'run', source }))) continue;
    const current = owner.view.firstElementChild;
    let marks = current instanceof HTMLElement ? runMarks.get(current) : undefined;
    if (!marks) { const next = run(steps); owner.view.replaceChildren(next); dirtyExtent(owner.view); marks = runMarks.get(next); }
    else {
      const records = marks.steps;
      if (marks.links !== links || marks.cwd !== displayPath(state.cwd) || records.length !== steps.length || steps.some((step, index) => {
        const previous = records[index]?.current;
        return !previous || previous.key !== step.key || (step.kind === 'block' ? previous.kind !== 'block' || previous.block !== step.block || previous.item.final !== step.item.final || previous.item.stop !== step.item.stop || previous.item.ended !== step.item.ended : previous.kind !== step.kind || previous.item !== step.item);
      })) patchRun(marks, steps, links);
      else { steps.forEach((step, index) => { records[index].current = step; }); patchRunLine(marks, steps, links); }
    }
    for (const step of steps.slice(1)) {
      const slot = views.get(step.item.seq)?.slots.get(step.key);
      if (slot?.type === 'run' && slot !== owner && slot.view.childNodes.length) {
        const first = slot.view.firstElementChild; if (first instanceof HTMLElement) liveMarks.delete(runMarks.get(first)?.key ?? '');
        dirtyExtent(slot.view);
        if (marks) { rescue(slot.view, marks.summary); dirtyExtent(marks.summary); }
        clear(slot.view);
      }
    }
  }
  return touched;
}
type NoticeContent = { type: 'progress'; text: string } | { type: 'text'; text: string } | { type: 'markdown'; text: string } | { type: 'details'; text: string; body: HTMLElement } | { type: 'lead'; lead: string; preview: string; body: HTMLElement } | { type: 'inline'; head: () => HTMLElement[] };
type NoticeRow = { key: string; at: number; level?: 'warning' | 'error'; content: NoticeContent };
function noticeRow(input: NoticeRow | NoticeData, bodyOnly = false) {
  if (input.content.type === 'command') return noticeRow(commandNotice({ seq: input.content.seq, at: input.at, result: input.content.result }, noticeText({ key: input.key, at: input.at, name: 'command', content: input.content })), bodyOnly);
  if (input.content.type === 'summary') return noticeRow({ ...input, content: { type: 'lead', lead: input.content.lead, preview: ' · ' + input.content.text.split('\n')[0], body: paragraphs(input.content.text) } }, bodyOnly);
  const { key, at, level, content } = input;
  const row = node('div', undefined, 'nrow');
  if (content.type === 'progress') {
    const { row: run, line, sum } = bareRun(); run.classList.remove('working', 'transcript-run'); run.classList.add('nrow'); sum.append(dots(), content.text); line.append(node('time', timestamp(at), 'ko-time')); return bodyOnly ? sum : run;
  }
  if (content.type === 'lead') {
    row.classList.add('ko-run');
    const line = node('div', undefined, 'ko-run-line'), summary = node('span', content.lead + content.preview, 'ko-run-summary');
    line.append(node('span', '›', 'ko-run-mark'), summary, node('time', timestamp(at), 'ko-time'));
    const body = node('div', undefined, 'ko-run-steps'); body.append(content.body);
    if (bodyOnly) { body.className = 'ko-run-body'; return body; }
    fold(row, key, line, body); return row;
  }
  const line = node('div', undefined, 'ko-notice' + (level ? ' ko-notice-' + level : '')), text = node('div', undefined, 'ko-notice-text');
  if (content.type === 'text') { text.textContent = content.text; text.classList.add('notice-plain'); }
  else if (content.type === 'markdown') text.append(prose(undefined, content.text, true));
  else if (content.type === 'details') text.textContent = content.text;
  else text.append(...content.head());
  if (bodyOnly) { if (level === 'error') text.classList.add('ko-run-error'); if (content.type === 'details') text.append(content.body); return text; }
  line.append(text, node('time', timestamp(at), 'ko-time')); row.append(line);
  if (content.type === 'text' || content.type === 'markdown') {
    const lines = content.text.split(/\r\n?|\n/).length;
    if (lines > 3) {
      const more = node('button', 'Show ' + (lines - 3) + ' more lines', 'ko-more');
      const open = () => { folds.set(key, true); line.classList.remove('ko-notice-clamp'); more.remove(); dirtyExtent(row); };
      openers.set(key, { view: row, open });
      more.onclick = () => toggleAt(more, open);
      if (!folds.get(key)) { line.classList.add('ko-notice-clamp'); row.append(more); }
    }
  } else if (content.type === 'details') row.append(content.body);
  return row;
}
function paragraphs(text: string) {
  const body = node('div');
  for (const paragraph of text.split(/\n\s*\n/)) body.append(node('p', paragraph.trim()));
  return body;
}
function commandNotice(item: Pick<Extract<WireItem, { kind: 'command' }>, 'seq' | 'at' | 'result'>, text: string): NoticeRow {
  const key = 'notice:' + item.seq, at = item.at, result = item.result;
  switch (result.type) {
    case 'export': {
      const head = () => { const path = node('span', result.path, 'ko-path ko-path-open preview-file'); previewFile(path, '/steps/' + item.seq + '/0/file'); return [node('span', text.slice(0, -result.path.length)), path]; };
      return { key, at, content: { type: 'inline', head } };
    }
    case 'session': {
      const grid = node('div', undefined, 'ko-facts');
      for (const [name, value, mono] of sessionFields(result)) { const pair = node('span'); pair.append(node('span', name, 'ko-fact-key'), node('span', value, mono ? 'ko-path' : '')); grid.append(pair); }
      return { key, at, content: { type: 'details', text, body: grid } };
    }
    case 'compaction': switch (result.state.type) {
      case 'running': return { key, at, content: { type: 'progress', text } };
      case 'cancelled': return { key, at, content: { type: 'text', text } };
      case 'failed': return { key, at, level: 'error', content: { type: 'text', text } };
    }
  }
}
function canonicalItem(item: WireItem): WireItem {
  if (state.view.type !== 'root') return item;
  switch (item.kind) {
    case 'user': case 'assistant': case 'agent': case 'job': case 'notice': case 'bash': case 'notify': case 'command': {
      const aliases = topics.aliases(state.sessionId), topic = item.topic && aliases.get(item.topic);
      const blocks = item.kind === 'assistant' && item.blocks.some(block => block.type === 'tool' && block.post?.type === 'topic' && aliases.has(block.post.topic)) ? item.blocks.map(block => { const topic = block.type === 'tool' && block.post?.type === 'topic' ? aliases.get(block.post.topic) : undefined; return topic ? { ...block, post: { type: 'topic' as const, topic } } : block; }) : undefined;
      return topic || blocks ? { ...item, ...(topic ? { topic } : {}), ...(blocks ? { blocks } : {}) } : item;
    }
    default: return item;
  }
}
function installItem(value: WireItem, source: 'snapshot' | 'update' = 'update') {
  const item = source === 'snapshot' ? value : canonicalItem(value), filingChanged = filingKey(items.get(item.seq)) !== filingKey(item);
  if (filingChanged) filingCache = undefined;
  items.set(item.seq, item);
  if (item.kind === 'assistant' && !item.final || item.kind === 'command' && item.result.type === 'compaction' && item.result.state.type === 'running') live.add(item.seq); else live.delete(item.seq);
  let related: number | undefined;
  if (item.kind === 'annotations') {
    let blocks = annotationItems.get(item.reply.seq);
    if (!blocks) { blocks = new Map(); annotationItems.set(item.reply.seq, blocks); }
    const previous = blocks.get(item.reply.block);
    if (!previous || previous.seq < item.seq) { blocks.set(item.reply.block, item); related = item.reply.seq; annotated = true; }
  }
  return { related, item, filingChanged };
}
function advanceAfter() {
  after = Math.max(after, (floor ?? 0) - 1);
  while (items.get(after + 1)?.final) after++;
}
function acceptHistory(rows: readonly WireItem[], source: 'snapshot' | 'update' = 'update') {
  const related = new Set<number>();
  for (const item of rows) { const result = installItem(item, source); if (result.related !== undefined) related.add(result.related); }
  for (const seq of related) { const item = items.get(seq); if (item) items.set(seq, { ...item }); }
  refreshItems();
  for (const item of rows) changedItem(item.seq, false);
  advanceAfter(); schedule();
}
let movedTurn: { from: TopicId; to: TopicId; seq: number } | undefined;
function accept(value: WireItem) {
  const previous = shown(value.seq), { item, related, filingChanged } = installItem(value);
  if (item.kind === 'retopic') {
    const first = item.ranges[0]?.[0], old = first === undefined ? undefined : items.get(first);
    movedTurn = undefined;
    if (first !== undefined && old && 'topic' in old && old.topic && old.topic !== item.topic) movedTurn = { from: old.topic, to: item.topic, seq: first };
    for (const [seq, row] of items) {
      switch (row.kind) {
        case 'user': case 'assistant': case 'agent': case 'job': case 'notice': case 'bash':
          if (item.ranges.some(([first, last]) => seq >= first && seq <= last)) items.set(seq, { ...row, topic: item.topic });
          break;
      }
    }
    filingCache = undefined;
    if (item.ranges.length) transcriptHistory.reopen(item.topic);
    find = undefined; selected = undefined;
    refreshItems(); advanceAfter(); return;
  }
  if (state.view.type === 'root' && topics.shown().type === 'all' && (!previous || filingChanged)) { refreshItems(); advanceAfter(); return; }
  if (state.view.type === 'root' && topics.shown().type === 'all' && !projection.has(item.seq)) { advanceAfter(); return; }
  if (filingChanged && state.view.type === 'root' && 'topics' in state) {
    const selected = topicSelection();
    const row = (seq: number) => seq !== item.seq && items.get(seq)?.kind !== 'annotations', others = selected.filter(entry => row(entry.seq));
    if (others.length !== [...projection.keys()].filter(row).length || others.some(entry => !projection.has(entry.seq))) { refreshItems(); advanceAfter(); return; }
  }
  const topic = activeTopic(), place = topic ? placeInTopic({ ...listedPlace(item, listedTopics()), filed: segmentTopics(currentFiling().segments.get(item.seq)) }, topic) : 'own';
  if (topic && item.kind === 'annotations') { if (related !== undefined) { const target = items.get(related); if (target) items.set(related, { ...target }); } refreshItems(); advanceAfter(); return; }
  if (topic && (item.seq < transcriptHistory.covered || place === 'none')) {
    if (previous) refreshItems();
    advanceAfter(); return;
  }
  if (topic && place === 'wide' && !order.length && 'topics' in state && state.first !== topic || !previous && order.length && item.seq < order[order.length - 1]) {
    refreshItems(); advanceAfter(); return;
  }
  if (state.view.type === 'root') projection.set(item.seq, shownInTopic(item, activeTopic() ?? liveTopics));
  if (!previous) order.splice(orderIndex(item.seq), 0, item.seq);
  if (!views.has(item.seq)) extents.delete(item.seq);
  const topology = (item: WireItem) => runParts(item).map(part => part.kind === 'boundary' ? 'boundary' : part.kind + ':' + sourceKey(part.source)).join('|');
  const same = previous && topology(previous) === topology(shown(item.seq) ?? item);
  const appended = !previous && table && order.at(-1) === item.seq;
  const affected = same ? item.seq : invalidateRuns(runContext(), item.seq);
  for (let at: number | undefined = item.seq; at !== undefined && at <= affected; at = nextSeq(at)) { segmentCache.delete(at); if (!views.has(at)) extents.delete(at); }
  if (!same && !appended) table = undefined;
  else if (appended && table) appendRow(table, item.seq);
  else if (table) patched.add(item.seq);
  windowDirty = true;
  if (related !== undefined) { const target = items.get(related); if (target) accept({ ...target }); }
  dirty.add(item.seq);
  if (!same) for (const seq of views.keys()) if (seq > item.seq) dirty.add(seq);
  advanceAfter(); schedule();
}
function syncChildren(parent: HTMLElement, children: HTMLElement[]) {
  for (const child of [...parent.childNodes]) if (!children.some(wanted => wanted === child)) { unwatch(child); child.remove(); }
  children.forEach((child, index) => { if (parent.childNodes[index] !== child) parent.insertBefore(child, parent.childNodes[index] ?? null); });
}
function messageTime(message: HTMLElement, at: number) {
  let time = message.querySelector<HTMLElement>('.message-time');
  if (!time) {
    const stamp = node('time', undefined, 'message-time');
    stamp.append(node('span', timestamp(at), 'ko-time'));
    stamp.dateTime = new Date(at).toISOString();
    time = stamp;
  }
  const first = message.firstElementChild === time ? time.nextElementSibling : message.firstElementChild;
  const block = first?.classList.contains('reveal') ? first.firstElementChild : first;
  if (block?.tagName === 'P') {
    time.classList.remove('separate');
    if (time.parentElement !== block) block.prepend(time);
  } else {
    time.classList.add('separate');
    if (time.parentElement !== message) message.prepend(time);
  }
}
function renderItem(item: WireItem) {
  const previous = views.get(item.seq), warning = pathWarnings.get(item.seq);
  const firstGroup = groupTitles.get(item.seq), lastGroup = groupReplies.get(item.seq);
  const paint = 'topics' in state ? state.topics.filter(topic => topic.id === firstGroup?.topic || topic.id === lastGroup?.topic || 'topic' in item && topic.id === item.topic).map(topic => [topic.id, topic.name, topic.colour]) : [];
  const context = runContext(), trailing = trailingRun(context, item.seq), trailingOnly = trailing?.owner.kind === 'item' && trailing.owner.seq === item.seq ? trailing : undefined;
  const trailingKey = rowKey({ kind: 'run', source: { kind: 'item', seq: item.seq } }), trailingOpen = folds.get(trailingKey) === true;
  const runs = JSON.stringify([hasDivider(item.seq), firstGroup, lastGroup, paint, sharedRows.has(item.seq), trailingOnly, trailingOpen]) + runParts(item).map(part => part.kind === 'boundary' ? 'boundary' : part.kind + ':' + sourceKey(part.source) + ':' + (runOf(context, part.source) ? sourceKey(runOwner(context, part.source)) : '')).join('|');
  if (previous?.item === item && previous.warning === warning && previous.runs === runs) return false;
  const view = previous?.view ?? node('div');
  view.dataset.seq = String(item.seq);
  if (!lastGroup) { const field = replyAt(item.seq); if (field && field !== focusedReply && !groupTitles.has(field.first)) { layoutObserver.unobserve(field.view); field.editor.destroy(); replies.delete(field.first); } }
  const refs = item.kind === 'user' ? item.images : item.kind === 'assistant' ? item.blocks.flatMap(block => block.type === 'tool' && 'result' in block.state ? block.state.result?.images ?? [] : []) : [];
  const ids = new Set(refs.map(ref => 'image:' + ref.id));
  const children: HTMLElement[] = [], slots = new Map([...previous?.slots ?? []].filter(([key]) => ids.has(key)));
  if (trailingOnly) {
    const key = sourceKey(trailingOnly.owner), saved = previous?.slots.get(key);
    const slot: Slot = saved?.type === 'run' ? saved : { type: 'run', view: node('div') };
    slots.set(key, slot);
    if (trailingOnly.failed || trailingOpen) children.push(slot.view);
  }
  let steps: Step[] = [];
  const flush = () => {
    if (steps.length) {
      const key = steps[0].key, saved = previous?.slots.get(key);
      const slot: Slot = saved?.type === 'run' ? saved : { type: 'run', view: node('div') };
      slots.set(key, slot); children.push(slot.view);
    }
    steps = [];
  };
  if (item.kind === 'assistant') {
    view.className = 'assistant';
    item.blocks.forEach((block, index) => {
      const context = runContext();
      if (block.type === 'text' ? !visibleText(block) : !runOf(context, { kind: 'block', seq: item.seq, index })) return;
      const previousStep = steps.at(-1);
      if (block.type === 'text' || previousStep?.kind === 'block' && sourceKey(runOwner(context, { kind: 'block', seq: item.seq, index })) !== sourceKey(runOwner(context, { kind: 'block', seq: item.seq, index: previousStep.index }))) flush();
      const key = item.seq + ':' + index;
      if (block.type === 'text') {
        flush();
        const message = prose(key, block.text, item.final || index < item.blocks.length - 1, annotationItems.get(item.seq)?.get(index), 'assistant', textBirths.has(key) ? 'live' : 'landing');
        message.querySelector('.ko-trailing-mark')?.remove();
        if (!children.some(part => part.classList.contains('msg'))) messageTime(message, item.at);
        children.push(message);
      }
      else steps.push({ kind: 'block', block, item, key, index, slots });
    });
    flush();
    const error = noticeOf(item);
    if (error) {
      if (runOf(runContext(), { kind: 'item', seq: item.seq })) {
        const key = sourceKey({ kind: 'item', seq: item.seq }), slot: Slot = { type: 'run', view: node('div') };
        slots.set(key, slot); children.push(slot.view);
      } else children.push(noticeRow(error));
    }
  } else {
    view.className = 'msg ' + item.kind + (item.kind === 'user' ? ' ko-band ko-band-tint-accent ko-band-bar-accent ko-band-width-measure' : '');
    if (item.kind === 'user') {
      view.dataset.topicColour = String('topics' in state ? state.topics.find(row => row.id === item.topic)?.colour ?? 0 : 0);
      const message = prose(item.seq + ':user', item.text, true, undefined, 'user');
      messageTime(message, item.at);
      const text = node('div', undefined, 't'); text.append(message);
      if (item.images.length) { const images = thumbnails(item.images, () => slots); images.load(); text.append(images.view); }
      if (item.attachments.some(file => file.kind === 'file')) {
        const attached = node('div', undefined, 'paths'), fragment = document.createDocumentFragment();
        for (const [index, file] of item.attachments.entries()) {
          if (file.kind !== 'file') continue;
          const line = document.createDocumentFragment(), row = node('div'); row.append(node('code', file.path, 'ko-path')); line.append(row);
          if (state.pathEditor) decoratePaths(line, { seq: item.seq, index });
          fragment.append(line);
        }
        attached.append(fragment); text.append(attached);
      }
      children.push(text);
    } else if (item.kind === 'agent' || item.kind === 'job' || noticeOf(item) && runOf(runContext(), { kind: 'item', seq: item.seq })) {
      view.className = '';
      const key = sourceKey({ kind: 'item', seq: item.seq }), saved = previous?.slots.get(key);
      const slot: Slot = saved?.type === 'run' ? saved : { type: 'run', view: node('div') };
      slots.set(key, slot); children.push(slot.view);
    }
    else if (item.kind === 'annotations' || item.kind === 'retopic') { view.hidden = true; }
    else if (item.kind === 'bash') { view.className = ''; children.push(commandRun(item, 'bash:' + item.seq).view); }
    else { const row = noticeOf(item); view.className = ''; if (row) children.push(noticeRow(row)); }
  }
  if (item.kind === 'user' && (warning || firstGroup || lastGroup || hasDivider(item.seq))) {
    const user = node('div', undefined, view.className);
    user.dataset.topicColour = String('topics' in state ? state.topics.find(topic => topic.id === item.topic)?.colour ?? 0 : 0);
    user.append(...children); children.splice(0, children.length, user); view.className = '';
  }
  if (warning) children.push(noticeRow({ key: 'path:' + item.seq, at: item.at, level: 'warning', content: { type: 'text', text: warning } }));
  if (firstGroup) {
    const title = node('div', undefined, 'ko-topic-group'), button = node('button', topicName(firstGroup.topic));
    title.dataset.topicColour = String('topics' in state ? state.topics.find(topic => topic.id === firstGroup.topic)?.colour ?? 0 : 0);
    button.onclick = () => showTopic(firstGroup.topic); title.append(button); children.unshift(title);
  }
  if (trailingOnly && !trailingOnly.failed) {
    const post = children.find(child => child.classList.contains('msg'));
    if (post) {
      post.classList.add('ko-trailing-post'); post.classList.toggle('ko-trailing-open', trailingOpen);
      const mark = node('button', '›', 'ko-run-mark ko-trailing-mark'); mark.tabIndex = -1; mark.setAttribute('aria-label', 'Show trailing work'); mark.setAttribute('aria-expanded', String(trailingOpen));
      mark.onclick = () => toggleAt(mark, () => setTrailingOpen(item.seq, !trailingOpen));
      post.prepend(mark);
    }
  }
  if (lastGroup) children.push(replyField(lastGroup).view);
  if (hasDivider(item.seq)) children.unshift(node('div', 'new messages', 'ko-unread'));
  view.classList.toggle('ko-shared-row', sharedRows.has(item.seq));
  syncChildren(view, children);
  views.set(item.seq, { view, item, warning, slots, runs });
  if (!previous) {
    const container = element('items'), next = [...views.keys()].filter(seq => seq > item.seq).sort((a, b) => a - b)[0];
    container.insertBefore(view, views.get(next)?.view ?? [...pendingBash.values()].find(card => card.view.parentNode === container)?.view ?? null);
    if (view.previousElementSibling) dirtyExtent(view.previousElementSibling);
  }
  dirtyExtent(view);
  return true;
}
function orderIndex(seq: number) {
  let low = 0, high = order.length;
  while (low < high) { const middle = (low + high) >> 1; if (order[middle] < seq) low = middle + 1; else high = middle; }
  return low;
}
const lineHeight = () => parseFloat(getComputedStyle(element('items')).lineHeight);
function readMetrics() { measured = { width: element('items').clientWidth, lh: lineHeight() }; }
function extentOf(seq: number) {
  let extent = extents.get(seq);
  if (!extent) {
    const item = shown(seq), next = nextSeq(seq), sharedGap = groupReplies.has(seq) && next !== undefined && sharedRows.has(next);
    extent = { kind: 'estimated', px: !item ? 0 : estimateExtent(item, measured.lh, runContext()) + (hasDivider(seq) ? 16 : 0) + (groupTitles.has(seq) ? 54 : 0) + (groupReplies.has(seq) ? 38 : 0) + (sharedGap ? 16 : 0) };
    extents.set(seq, extent);
  }
  return extent.px;
}
function groupsAfter(t: Table, seq: number) {
  const context = runContext();
  for (const part of runParts(shown(seq))) if (part.kind !== 'boundary') {
    const owner = runOf(context, part.source);
    if (!owner) continue;
    if (owner.seq === seq) continue;
    const last = t.groups.at(-1);
    if (last && last.to >= owner.seq) last.to = seq;
    else t.groups.push({ from: owner.seq, to: seq });
  }
}
function refreshTable(t: Table) {
  let low = order.length;
  for (const seq of patched) { const at = t.index.get(seq); if (at !== undefined) { extentOf(seq); low = Math.min(low, at); } }
  patched.clear();
  for (let at = low; at < order.length; at++) t.starts[at + 1] = t.starts[at] + extentOf(order[at]);
}
function ensureTable(): Table {
  if (table) { if (patched.size) refreshTable(table); return table; }
  patched.clear();
  if (!measured.lh) readMetrics();
  const t: Table = { index: new Map(), starts: [0], groups: [] };
  for (const seq of order) { groupsAfter(t, seq); t.index.set(seq, t.index.size); t.starts.push(t.starts[t.starts.length - 1] + extentOf(seq)); }
  return table = t;
}
function appendRow(t: Table, seq: number) {
  groupsAfter(t, seq); t.index.set(seq, t.index.size);
  t.starts.push(t.starts[t.starts.length - 1] + extentOf(seq));
}
function extentRemainder(t: Table) {
  const slot = element('tail-slot');
  const height = t.starts[order.length] + (slot.hidden ? 0 : slot.getBoundingClientRect().height + (parseFloat(getComputedStyle(slot).marginBottom) || 0));
  return Math.ceil(height) - height;
}
const rowTop = (seq: number) => { const t = ensureTable(); return (t.starts[t.index.get(seq) ?? 0] ?? 0); };
function dirtyExtent(target: Element) {
  const list = element('items');
  let row: Element | null = target;
  while (row && row.parentNode !== list) row = row.parentElement;
  if (row instanceof HTMLElement && row.dataset.seq !== undefined) { extentDirty.add(row); schedule(); }
}
function invalidateExtents() {
  readMetrics(); extents.clear(); table = undefined; windowDirty = true;
  for (const entry of views.values()) dirtyExtent(entry.view);
  const tails = [...texts.values()].flatMap(memo => {
    const tail = memo.reveal?.tail;
    return tail ? [{ tail, units: unitsOf(tail.view, tail.block.token, tail.block.frontier) }] : [];
  });
  for (const { tail, units } of tails) {
    tail.units = units;
    tail.shown = tail.clip = units.findLast(unit => unit.complete && unit.bottom <= tail.clip + .5)?.bottom ?? 0;
    tail.view.style.minHeight = tail.shown + 'px';
    tail.view.style.maxHeight = tail.clip + 'px';
    tail.view.style.clipPath = '';
    tail.view.classList.toggle('dormant', tail.shown === 0);
    revealDirty = true;
  }
  schedule();
}
function flushExtents() {
  const list = element('items');
  if (list.hidden || state.view.type === 'job') return false;
  const { width, lh } = measured, rows = [...extentDirty];
  extentDirty.clear();
  const next = (row: Element) => { for (let at = row.nextElementSibling; at; at = at.nextElementSibling) if (at instanceof HTMLElement && !at.hidden) return at; return null; };
  let changed = false;
  for (const row of rows) {
    if (!row.isConnected || row.hidden || row.dataset.seq === undefined) continue;
    for (const run of row.querySelectorAll<HTMLElement>('.transcript-run')) { const marks = runMarks.get(run); if (marks) for (const step of marks.steps) noticeDisclosure(step); }
    const seq = Number(row.dataset.seq), after = next(row), joined = after instanceof HTMLElement && after.dataset.seq !== undefined;
    const earlier = extents.get(seq), bounds = row.getBoundingClientRect();
    const px = joined ? after.getBoundingClientRect().top - bounds.top : bounds.height + (parseFloat(getComputedStyle(row).marginBottom) || 0);
    changed ||= earlier?.kind !== 'measured' || earlier.px !== px;
    if (earlier?.kind === 'measured' && earlier.px === px && earlier.width === width && earlier.lh === lh) continue;
    extents.set(seq, { kind: 'measured', width, lh, px });
    if (table) patched.add(seq);
    windowDirty = true;
  }
  if (table && patched.size) refreshTable(table);
  return changed;
}
function liveRange(t: Table) {
  let from = order.length && (state.working && state.view.type !== 'job' || bashHere().length) ? order[order.length - 1] : Infinity;
  for (const seq of live) from = Math.min(from, seq);
  for (const [target, { seq }] of animating) if (element('items').contains(target)) from = Math.min(from, seq); else animating.delete(target);
  const at = t.index.get(from), group = groupAt(t.groups, from);
  return at === undefined ? undefined : { lo: group ? t.index.get(group.from) ?? at : at, hi: order.length - 1 };
}
function unmountRow(seq: number) {
  const entry = views.get(seq);
  if (!entry) return;
  const reply = replyAt(seq);
  if (reply) { if (focusedReply === reply) { activateInput(); bottomEditor.focus(); } layoutObserver.unobserve(reply.view); reply.editor.destroy(); replies.delete(reply.first); }
  views.delete(seq); removeRow(entry.view);
  unwatch(entry.view);
  for (const registry of [openers, fenceOpeners]) for (const [key, opener] of [...registry]) if (entry.view.contains(opener.view)) registry.delete(key);
  for (const [key, memo] of [...texts]) if (key.startsWith(seq + ':')) { texts.delete(key); revealing.delete(memo); }
  for (const [key, marks] of [...liveMarks]) if (entry.view.contains(marks.summary)) liveMarks.delete(key);
}
function windowStep(geo: Geo, rendered: number[]) {
  const t = ensureTable(), top = scrollWindow(scrolling, item => item.kind === 'message' && t.index.has(item.seq) ? rowTop(item.seq) : undefined, geo.top - geo.origin, Math.max(0, t.starts[order.length] - geo.viewport));
  windowDirty = false;
  const want = windowOf(order, t.starts, top, geo.viewport, geo.viewport, t.groups), tail = liveRange(t), chosen = selected && { lo: t.index.get(selected.from), hi: t.index.get(selected.to) };
  const focused = focusedReply && t.index.get(focusedReply.seq);
  const pins = [focused === undefined ? undefined : { lo: focused, hi: focused }, tail, chosen && chosen.lo !== undefined && chosen.hi !== undefined ? { lo: chosen.lo, hi: chosen.hi } : undefined].filter(range => range !== undefined);
  const lo = want ? t.index.get(want.from) ?? 0 : 0, hi = want ? t.index.get(want.to) ?? -1 : -1;
  const inPins = (at: number) => pins.some(range => at >= range.lo && at <= range.hi), keep = (at: number) => at >= lo && at <= hi || inPins(at);
  const at = (seq: number) => t.index.get(seq);
  for (const seq of [...views.keys()]) { const index = at(seq); if (index === undefined || !keep(index)) unmountRow(seq); }
  const mount = (index: number) => {
    const seq = order[index];
    if (views.has(seq)) return;
    const item = shown(seq);
    if (item && renderItem(item)) rendered.push(seq);
  };
  const bounds = (index: number): [number, number] => { const group = groupAt(t.groups, order[index]); return group ? [at(group.from) ?? index, at(group.to) ?? index] : [index, index]; };
  let pivot = 0;
  { let low = 0, high = order.length; while (low < high) { const middle = (low + high) >> 1; if (t.starts[middle + 1] > top) high = middle; else low = middle + 1; } pivot = Math.max(lo, Math.min(hi, low)); }
  const have = [...views.keys()].map(seq => at(seq) ?? -1).filter(index => index >= lo && index <= hi && !inPins(index)).sort((x, y) => x - y);
  const runs: { lo: number; hi: number }[] = [];
  for (const index of have) { const last = runs.at(-1); if (last && last.hi === index - 1) last.hi = index; else runs.push({ lo: index, hi: index }); }
  const distance = (run: { lo: number; hi: number }) => pivot < run.lo ? run.lo - pivot : pivot > run.hi ? pivot - run.hi : 0;
  const best = runs.reduce<{ lo: number; hi: number } | undefined>((chosen, run) => !chosen || distance(run) < distance(chosen) ? run : chosen, undefined);
  for (const run of runs) if (run !== best) for (let index = run.lo; index <= run.hi; index++) unmountRow(order[index]);
  if (want) {
    const deadline = performance.now() + 8;
    let low = best?.lo ?? pivot, high = best?.hi ?? pivot - 1;
    if (!best) { const [from, to] = bounds(pivot); for (let index = from; index <= to; index++) mount(index); low = from; high = to; }
    while ((low > lo || high < hi) && performance.now() < deadline) {
      const down = high < hi, up = low > lo;
      const below = down && (!up || high < pivot || low <= pivot && Math.max(0, t.starts[high + 1] - top - geo.viewport) <= Math.max(0, top - t.starts[low]));
      if (below) { const to = bounds(high + 1)[1]; for (let index = high + 1; index <= to; index++) mount(index); high = to; }
      else { const from = bounds(low - 1)[0]; for (let index = from; index < low; index++) mount(index); low = from; }
    }
    if (low > lo || high < hi) windowDirty = true;
  }
  for (const range of pins) for (let index = range.lo; index <= range.hi; index++) mount(index);
  layoutWindow(t);
}
function layoutWindow(t: Table) {
  const list = element('items'), indexes = [...views.keys()].map(seq => t.index.get(seq) ?? -1).sort((x, y) => x - y);
  const ranges: { lo: number; hi: number }[] = [];
  for (const index of indexes) { const last = ranges.at(-1); if (last && last.hi === index - 1) last.hi = index; else ranges.push({ lo: index, hi: index }); }
  const first = ranges[0], last = ranges.at(-1);
  list.style.paddingTop = (first ? t.starts[first.lo] : 0) + 'px';
  list.style.paddingBottom = ((last ? t.starts[order.length] - t.starts[last.hi + 1] : 0) + extentRemainder(t)) + 'px';
  gaps.splice(Math.max(0, ranges.length - 1)).forEach(extra => { if (extra.previousElementSibling) dirtyExtent(extra.previousElementSibling); extra.remove(); });
  ranges.slice(1).forEach((range, index) => {
    const next = views.get(order[range.lo])?.view, between = gaps[index] ??= node('div', undefined, 'gap');
    between.style.height = t.starts[range.lo] - t.starts[ranges[index].hi + 1] + 'px';
    if (next && between.nextSibling !== next) { if (between.previousElementSibling) dirtyExtent(between.previousElementSibling); list.insertBefore(between, next); if (between.previousElementSibling) dirtyExtent(between.previousElementSibling); }
  });
  mountedSpans = ranges.map(range => ({ start: t.starts[range.lo], end: t.starts[range.hi + 1] }));
}
function rhythm(changed: Iterable<Element> = []) {
  const pending = new Set([...rhythmPending, ...changed]), roots = new Set<HTMLElement>(), list = element('items'), lines = '.ko-run,.nrow,.cmdrun,.step,.agent-step,.job-step';
  const cached = new Map<HTMLElement, HTMLElement[]>();
  rhythmPending.clear();
  for (let root of pending) {
    while (root.parentNode instanceof HTMLElement && root.parentNode !== list) root = root.parentNode;
    if (root instanceof HTMLElement && root.parentNode === list) roots.add(root);
  }
  const parts = (root: HTMLElement) => {
    const known = cached.get(root); if (known) return known;
    const blocks: HTMLElement[] = [];
    const collect = (view: HTMLElement) => {
      if (view.hidden) return;
      if (view.matches('.msg,.ko-unread,' + lines + ',.gap')) blocks.push(view);
      else for (const child of view.children) if (child instanceof HTMLElement) collect(child);
    };
    collect(root); cached.set(root, blocks); return blocks;
  };
  const adjacent = (start: Element | null, previous: boolean) => {
    for (let row = start; row; row = previous ? row.previousElementSibling : row.nextElementSibling) if (row instanceof HTMLElement) {
      const blocks = parts(row), edge = previous ? blocks.at(-1) : blocks[0];
      if (edge) return edge;
    }
  };
  for (const root of roots) {
    const before = adjacent(root.previousElementSibling, true), after = adjacent(root.nextElementSibling, false);
    const blocks = before ? [before, ...parts(root)] : parts(root);
    blocks.forEach((view, index) => {
      if (view.matches('.gap')) return;
      const next = blocks[index + 1] ?? after, spacing = !next && view.matches('.ko-run') ? 'ending' : view.matches(lines) && next?.matches(lines) ? 'compact' : 'block';
      if (view.dataset.rhythm !== spacing) { view.dataset.rhythm = spacing; dirtyExtent(view); }
    });
  }
}
function renderDirty(geo: Geo = geometry()) {
  const focused = focusedReply?.editor.hasFocus() ? focusedReply : undefined;
  const reset = resetting;
  if (resetting) {
    resetting = false;
    const list = element('items');
    extentDirty.clear();
    if (working && working.view === state.view.id && working.since === state.since && state.working) {
      working.extra.forEach(mark => mark.remove()); working.extra.clear();
    } else clearWorking();
    views.clear(); texts.clear(); openers.clear(); fenceOpeners.clear(); liveMarks.clear(); revealing.clear(); revealPreparation.clear(); growing.length = 0; measuredHolds.clear(); animating.clear(); openFences.clear();
    list.replaceChildren(); gaps.length = 0; mountedSpans = []; table = undefined; windowDirty = true;
  }
  for (const key of stale) { const memo = texts.get(key); if (memo) revealing.delete(memo); texts.delete(key); }
  stale.clear();
  const seqs = [...dirty].sort((a, b) => a - b), rendered: number[] = [];
  dirty.clear();
  if (windowDirty && state.view.type !== 'job') windowStep(geo, rendered);
  for (const seq of seqs) { const item = shown(seq); if (item && views.has(seq) && renderItem(item)) rendered.push(seq); }
  const touched = rendered.length || seqs.length ? reconcileRuns() : [];
  if (annotated) { annotated = false; update(activeBinding().editor.text()); }
  if (reset) { refreshBash(bashHere().filter(card => state.working || card.phase !== 'completed')); refreshComposer(); }
  reconcileWorking(); rhythm(new Set([...seqs, ...rendered].flatMap(seq => { const view = views.get(seq)?.view; return view ? [view] : []; })));
  for (const seq of new Set([...seqs, ...seqs.flatMap(seq => { const next = nextSeq(seq); return next === undefined ? [] : [next]; }), ...touched])) changedItem(seq, false);
  if (focused && focused === focusedReply && !focused.editor.hasFocus()) focused.editor.focus();
  textBirths.clear();
  const older = element('older');
  if (older.hidden === transcriptHistory.more) older.hidden = !transcriptHistory.more;
  return reset;
}

function commandRun(value: Extract<WireItem, { kind: 'bash' }> | Bash, key: string) {
  const view = node('div', undefined, 'ko-run cmdrun'), line = node('div', undefined, 'ko-run-line');
  const live = dots(), bang = node('span'), command = node('span'), count = node('span', undefined, 'count');
  const meta = node('span', undefined, 'ko-time'), outcome = node('span'), time = node('span');
  meta.append(outcome, time); line.append(bang, command, count, meta);
  const output = node('div', undefined, 'ko-run-steps'), pre = node('pre', undefined, 'ko-run-output'), footer = node('div', undefined, 'ft');
  output.append(pre, footer);
  pre.onscroll = () => { if (pre.scrollHeight - pre.clientHeight - pre.scrollTop > 1 && commandTails.get(pre) !== pre.scrollTop) commandTails.delete(pre); };
  if (!folds.has(key)) folds.set(key, true);
  fold(view, key, line, output);
  let previous: string | undefined, held = 0;
  const measure = (value: Extract<WireItem, { kind: 'bash' }> | Bash) => {
    const text = 'phase' in value ? value.phase === 'completed' ? value.result.output.text : value.output.text : value.result.output.text;
    if (text === previous) return undefined;
    const top = pre.scrollTop, height = pre.offsetHeight, scrollHeight = pre.scrollHeight, clientHeight = pre.clientHeight;
    return { text, height, top, following: previous === undefined || commandTails.get(pre) === top || scrollHeight - clientHeight - top <= 1 };
  };
  const update = (value: Extract<WireItem, { kind: 'bash' }> | Bash, measurement: ReturnType<typeof measure>) => {
    const running = 'phase' in value && value.phase !== 'completed';
    const result = 'phase' in value ? value.phase === 'completed' ? value.result : undefined : value.result;
    const failed = result?.exit !== undefined && result.exit !== 0;
    setText(bang, value.excludeFromContext ? '!!' : '!');
    bang.className = 'ko-run-mark ko-run-mark-bang' + (value.excludeFromContext ? ' ko-run-mark-quiet' : '');
    bang.title = value.excludeFromContext ? "not in the model's context" : '';
    setText(command, value.command);
    command.className = 'ko-run-command' + (failed ? ' ko-run-error' : '');
    if (running) { if (live.parentNode !== line) line.insertBefore(live, count); } else live.remove();
    setText(outcome, result?.cancelled ? 'cancelled' : failed ? 'exit ' + result?.exit : '');
    outcome.className = 'ex' + (failed && !result?.cancelled ? ' ko-run-error' : '');
    outcome.hidden = !outcome.textContent;
    setText(time, 'phase' in value ? value.phase === 'completed' ? timestamp(value.ended) : duration(Date.now() - value.started) : timestamp(value.at));
    if (measurement) {
      const { text, following, height, top } = measurement;
      if (running) { held = Math.max(held, height); pre.style.minHeight = `min(${held}px, calc(var(--lh-code) * 12))`; }
      setText(pre, text);
      if (previous === undefined || running && following) { commandTails.set(pre, top); schedule(); }
      else commandTails.delete(pre);
      previous = text;
      setText(count, '· ' + (text ? text.split('\n').length : 0) + ' lines');
    }
    if (!running) pre.style.minHeight = '';
    pre.classList.toggle('live', running);
    footer.hidden = !(result?.truncated || result?.output.cut);
    setText(footer, result?.fullOutputPath ? '… full output: ' + result.fullOutputPath : '… output truncated');
    dirtyExtent(view);
  };
  update(value, measure(value));
  return { view, update, measure };
}
function refreshBash(cards = bashHere()) {
  const updates = cards.map(item => { const card = pendingBash.get(item.id); return { item, card, measurement: card?.measure(item) }; });
  const ids = new Set(cards.map(item => item.id));
  for (const [id, card] of pendingBash) if (!ids.has(id)) { removeRow(card.view); pendingBash.delete(id); }
  for (const { item, card: previous, measurement } of updates) {
    let card = previous;
    if (!card) { card = commandRun(item, 'live-bash:' + item.id); pendingBash.set(item.id, card); }
    else card.update(item, measurement);
    if (!card.view.isConnected) { element('items').append(card.view); rhythmPending.add(card.view); }
  }
}
function refreshComposer() {
  if (state.view.type === 'job') { element('field').inert = true; composerFocus(); return; }
  update(activeBinding().editor.text());
  const blocked = composerBlocked(), working = state.working && !blocked;
  syncReplies();
  const available = element('field').inert && !blocked;
  element('field').inert = blocked;
  if (available) focusComposer();
  const running = bashHere().some(item => item.phase !== 'completed') && !working && activeBinding().editor.empty();
  activeBinding().editor.running(running);
  activeBinding().editor.readonly(editing());
  draft.refresh();
  const addressed = viewedName();
  bottomEditor.placeholder(sessionsOpen() ? 'Search sessions…' : state.life.type === 'starting' ? 'Starting pi…' : state.life.type === 'switching' ? 'Loading…' : running ? 'running… ⎋ cancels' : hasFailed() ? 'koa could not start the agent' : state.view.type === 'root' && topics.shown().type === 'all' ? 'New topic' : working && state.compaction !== 'running' ? 'Steer ' + addressed + '…' : 'Message ' + addressed + '…');
  renderDock(dockModel());
}
const renderQuestion = mountQuestion(questionHost, { async answer(id, value) {
  if (id === 'switch') return sessionAnswer?.(id, value) ?? true;
  try { await fetchJSON('/dialog', { sessionId: state.sessionId, id, ...value }); return true; }
  catch (error) { reportError(error); return false; }
} });
function dialogs() {
  composerFocus();
  if (sessionPicker === 'confirm') return;
  const request = state.dialogs[0];
  const previous = dialogId; dialogId = request?.id;
  renderQuestion(request ? {
    ...(request.method === 'input' ? { ...request, placeholder: request.placeholder ?? '' } : request.method === 'editor' ? { ...request, prefill: request.prefill ?? '' } : request), detail: 'message' in request ? request.message : undefined,
    whilePending: 'locked',
    ...('timeout' in request && request.timeout ? { expires: request.expires ?? Date.now() + request.timeout } : {}),
    queued: state.dialogs.length > 1 ? { count: state.dialogs.length - 1, next: state.dialogs[1].title } : undefined,
  } : undefined);
  if (!request && previous) focusComposer();
}
function unqueue(kind: 'steer' | 'follow-up', index: number, text: string, topic = activeTopic()): Promise<boolean> {
  const origin = state.sessionId, view = state.view.id, owner = pendingSubmissions();
  return fetchJSON('/queue/remove', { sessionId: origin, kind, index, text, ...(topic ? { topic } : {}) }).then(() => true, error => {
    if (submissions.get(view) !== owner) return false;
    const unsent = error?.body?.unsent, key = restoreKey(view, topic, origin);
    if (unsent) restoreUnsent([...unsent.steering, ...unsent.followUp], view, origin);
    if (key === draftKey(inputTarget())) reportError(error); else notice(error instanceof Error ? error.message : String(error));
    return false;
  });
}
function restoreKey(view: string, topic: TopicId | undefined, sessionId = state.sessionId) {
  const resolved = topic && topics.resolveTopic(sessionId, topic);
  return draftKey(topic === undefined ? { type: 'agent', view } : resolved ? { type: 'topic', topic: resolved } : { type: 'new' }, view, sessionId);
}
function restoreQueued(entries: QueuedPrompt[], key = draftKey(inputTarget())) {
  const visible = key === draftKey(inputTarget()), text = [visible ? activeBinding().editor.text() : draftText(key), ...entries.map(entry => entry.text)].filter(Boolean).join('\n\n');
  if (visible) activeBinding().editor.setText(text); else writeDraft(key, text);
  draft.restore(entries.flatMap(entry => entry.attachments), key);
  if (visible) { refreshComposer(); activeBinding().editor.focus(); }
}
let restoreStoredDrafts = memory !== undefined;
function restoreUnsent(entries: QueuedPrompt[], view: string, session: string | undefined) {
  const grouped = new Map<string, QueuedPrompt[]>();
  for (const entry of entries) {
    const key = restoreKey(view, entry.topic, session);
    const rows = grouped.get(key) ?? []; rows.push(entry); grouped.set(key, rows);
  }
  for (const [key, rows] of grouped) restoreQueued(rows, key);
}
function takeBack(target = inputTarget()): Promise<void> {
  if (state.life.type !== 'ready' || state.dialogs.length) return Promise.resolve();
  const topic = target.type === 'topic' ? target.topic : undefined;
  const owner = pendingSubmissions(), key = draftKey(target), existing = owner.takingBack.get(key);
  if (existing) return existing;
  const session = state.sessionId, view = state.view.id;
  const done = (async () => {
    const result = await fetchJSON('/queue/clear', { sessionId: session, ...(topic ? { topic } : {}) });
    if (submissions.get(view) === owner) restoreUnsent([...result.steering, ...result.followUp], view, session);
  })().catch(error => { if (submissions.get(view) === owner && error?.body?.unsent) restoreUnsent([...error.body.unsent.steering, ...error.body.unsent.followUp], view, session); throw error; }).finally(() => { owner.takingBack.delete(key); if (submissions.get(view) === owner && state.view.id === view) refreshComposer(); });
  owner.takingBack.set(key, done); return done;
}
async function stop() {
  const target = inputTarget();
  const owner = pendingSubmissions(), key = draftKey(target);
  if (isSubmitting() || state.life.type !== 'ready' || state.dialogs.length) return;
  const command = bashHere().some(item => item.phase === 'running'), turn = state.working;
  if (!command && !turn) return;
  owner.submitting.add(key);
  const origin = state.view.id, session = state.sessionId;
  try {
    await fetchJSON('/abort', { sessionId: session, target: command ? 'command' : 'turn' });
    if (state.view.id !== origin || state.sessionId !== session || submissions.get(origin) !== owner) return;
    if (!command) await takeBack(target);
  } catch (error) { reportError(error); }
  finally { finishSubmission(origin, key, owner); }
}
function hasFailed() { return state.life.type === 'failed'; }
const renderExit = mountExit(exitHost, async () => {
  try { await fetchJSON('/agent/start', { sessionId: state.sessionId }); return true; }
  catch (error) { reportError(error); return false; }
});
function exited() {
  composerFocus();
  const life = state.life;
  exitHost.hidden = life.type !== 'failed';
  if (life.type === 'failed' && shownExit !== life.at) closePicker();
  shownExit = life.type === 'failed' ? life.at : undefined;
  renderExit(life.type === 'failed' ? { at: timestamp(life.at), message: life.message, fresh: !state.sessionFile } : undefined);
}
let pickerModel: Picker | undefined;
const renderPicker = mountPicker(element('picker'), choice => { void choosePicker(choice); }, closePicker);
async function choosePicker(choice: Choice) {
  try {
    if (choice.kind === 'model') await fetchJSON('/model', { sessionId: state.sessionId, provider: choice.provider, modelId: choice.id });
    else await fetchJSON('/thinking', { sessionId: state.sessionId, level: choice.id });
    closePicker();
  } catch (error) { reportError(error); }
}
function closePicker() { const open = pickerModel !== undefined; element('picker').hidden = true; pickerModel = undefined; renderPicker(undefined); if (open) { focusComposer(); requestAnimationFrame(focusComposer); } composerFocus(); }
function pickerAnchor(word: HTMLElement) {
  const rect = (word.offsetParent === null ? element('field') : word).getBoundingClientRect();
  return { left: rect.left, top: rect.top, bottom: rect.bottom };
}
function positionPicker() {
  if (!pickerModel) return;
  pickerModel = { ...pickerModel, anchor: pickerAnchor(element(pickerModel.kind)) };
  renderPicker(pickerModel);
}
async function picker(kind: 'model' | 'thinking', search = '') {
  if (editing()) return;
  if (state.life.type !== 'ready') return;
  if (pickerModel?.kind === kind) { closePicker(); return; }
  closePicker();
  const choices: Choice[] = [];
  try {
    if (kind === 'model') {
      const origin = state.view.id, models = (await fetchJSON('/models', undefined, 'GET', undefined, state.sessionId)).models;
      if (state.view.id !== origin) return;
      choices.push(...models.map(model => ({ kind: 'model' as const, id: model.id, provider: model.provider })));
      if (element('thinking').offsetParent === null) choices.push(...state.levels.map(id => ({ kind: 'thinking' as const, id })));
    } else choices.push(...state.levels.map(id => ({ kind: 'thinking' as const, id })));
  } catch (error) { reportError(error); return; }
  const current = choices.flatMap((choice, index) => (choice.kind === 'model' ? choice.id === state.model?.id && choice.provider === state.model?.provider : choice.id === state.thinking) ? [index] : []);
  pickerModel = { kind, choices, current, anchor: pickerAnchor(element(kind)), search };
  element('picker').hidden = false;
  renderPicker(pickerModel);
  composerFocus();
}
function resync() {
  transcriptHistory.cancel('request'); refreshItems(); epoch = ''; after = -1;
  if (source) source.onmessage = source.onerror = source.onopen = null;
  source?.close(); clearTimeout(reconnect);
  connect();
}
function applyPatch(record: Patch, buffer: boolean) {
  const current = items.get(record.seq);
  if (!current) { if (buffer) transcriptHistory.buffer(record); return; }
  if (current.kind !== 'assistant') return resync();
  if (record.revision <= current.revision) return;
  if (record.baseRevision !== current.revision) return resync();
  const item = { ...current, blocks: current.blocks.slice(), revision: record.revision };
  Object.assign(item, { final: record.final, stop: record.stop, error: record.error, ended: record.ended });
  for (const change of record.blocks) {
    if ('block' in change) {
      const key = record.seq + ':' + change.index;
      if (buffer && !current.blocks[change.index] && (change.block.type === 'text' || change.block.type === 'thinking' || change.block.type === 'output')) textBirths.add(key);
      item.blocks[change.index] = change.block;
      if (current.blocks[change.index]?.type !== change.block.type) stale.add(key);
    }
    else {
      const block = item.blocks[change.index];
      if (block.type !== 'tool') item.blocks[change.index] = { ...block, text: block.text + change.suffix };
    }
  }
  accept(item); changedItem(item.seq, !countedMessage(current) && countedMessage(item));
}
function apply(record: PageRecord, origin: RenderOrigin = 'live') {
  if ((record.type === 'reset' || record.type === 'job-reset') && transition?.phase.kind === 'snapshot') {
    const next = transition.phase.next;
    transition.phase = next.life.type === 'switching' ? { kind: 'state' } : { kind: 'layout' };
    applyState(next);
  }
  if (record.type === 'reset') {
    textBirths.clear();
    pathWarnings.clear(); pathWarningEpoch++;
    activeBinding().editor.resetCompletion();
    find = undefined; selected = undefined; segmentCache.clear(); owners.clear(); epoch = record.epoch; after = -1; floor = record.items.length ? record.items.reduce((lowest, item) => Math.min(lowest, item.seq), Infinity) : undefined; items.clear(); filingCache = undefined; projection.clear(); order.length = 0; extents.clear(); live.clear(); dirty.clear(); stale.clear(); annotationItems.clear(); folds.clear(); transcriptHistory.cancel('request');
    decide({ type: 'reset', epoch: record.epoch });
    lastMeasurement = undefined;
    resetting = true;
    transcriptHistory.reset(record);
    acceptHistory(record.items, 'snapshot');
    if (!order.length && transcriptHistory.more) void transcriptHistory.earlier();
    schedule();
  } else if (record.type === 'item') {
    const current = items.get(record.item.seq);
    if (!current && transcriptHistory.outside(record.item.seq)) { transcriptHistory.buffer(record); return; }
    if (!current || record.item.revision > current.revision || record.item.kind === 'retopic' && origin === 'landing') {
      if (origin === 'live' && record.item.kind === 'assistant') record.item.blocks.forEach((block, index) => { if ((block.type === 'text' || block.type === 'thinking' || block.type === 'output') && (current?.kind !== 'assistant' || !current.blocks[index])) textBirths.add(record.item.seq + ':' + index); });
      if (record.item.kind === 'retopic' && origin === 'live') transcriptHistory.buffer(record);
      accept(record.item); changedItem(record.item.seq, !current || !countedMessage(current) && countedMessage(record.item));
    }
  } else if (record.type === 'patch') applyPatch(record, true);
  else if (record.type === 'reload') location.reload();
  else if (record.type === 'job-reset') { refreshItems(); decide({ type: 'reset', epoch: record.epoch }); epoch = record.epoch; job.reset(record); after = job.cursor(); }
  else if (record.type === 'view_gone') { submissions.delete(record.view); for (const [key, draft] of drafts) if (draft.scope.session === state.sessionId && draft.scope.view === record.view) drafts.delete(key); }
  else if (record.type === 'job-append') { job.append(record); after = job.cursor(); }
  else if (record.type === 'state') {
    if (transition?.phase.kind === 'state' && record.view.id === state.view.id && record.sessionId === state.sessionId) {
      applyState(record);
      if (record.life.type === 'ready' || record.life.type === 'failed') transition.phase = { kind: 'layout' };
      schedule(); return;
    }
    if (transition?.phase.kind === 'snapshot' && (record.life.type === 'failed' || transition.phase.next.life.type === 'switching' && record.life.type === 'ready' && record.view.id === state.view.id && record.sessionId === state.sessionId)) {
      transition.phase = { kind: 'layout' }; applyState(record); schedule(); return;
    }
    if (state.view.id && (state.view.id !== record.view.id || state.sessionId !== record.sessionId || transition?.phase.kind === 'snapshot')) {
      beginTransition(record); transcriptHistory.cancel('scope'); return;
    }
    if (record.life.type === 'switching' && state.view.id) { beginTransition(record); transcriptHistory.cancel('scope'); return; }
    applyState(record);
  }
  selectSentTopic();
}
function moveDraft(source: string, target: string) {
  if (source === target) return;
  writeDraft(target, [draftText(target), draftText(source)].filter(Boolean).join('\n\n'));
  draft.move(source, target); drafts.delete(source);
}
function finishSubmission(view: string, key: string, owner: ReturnType<typeof pendingSubmissions>) {
  owner.submitting.delete(key);
  const moved = owner.deferred.has(key), to = owner.deferred.get(key); owner.deferred.delete(key);
  if (submissions.get(view) !== owner) return;
  if (moved) {
    const resolved = to && topics.resolveTopic(owner.sessionId, to);
    const target = draftKey(resolved ? { type: 'topic', topic: resolved } : { type: 'new' }, view, owner.sessionId);
    writeDraft(draftKey(inputTarget()), activeBinding().editor.text()); moveDraft(key, target);
    if (target === draftKey(inputTarget())) activeBinding().editor.setText(draftText(target) ?? '');
  }
  if (state.view.id === view) refreshComposer();
  invalidateTopics();
}
function moveDrafts(moves: readonly { from: TopicId; to: TopicId | undefined }[]) {
  const owner = pendingSubmissions();
  for (const { from, to } of moves) {
    const source = draftKey({ type: 'topic', topic: from }), target = draftKey(to ? { type: 'topic', topic: to } : { type: 'new' });
    if (owner.submitting.has(source)) owner.deferred.set(source, to); else moveDraft(source, target);
  }
}
let wantedLocation: string | undefined;
let locationTimer: ReturnType<typeof setTimeout> | undefined;
function flushLocation() {
  clearTimeout(locationTimer); locationTimer = undefined;
  if (wantedLocation === undefined || wantedLocation === location.pathname + location.search) return;
  try { history.replaceState(history.state, '', wantedLocation); } catch {}
}
function writeLocation(live?: { measurement: Measure; fresh: boolean }) {
  if (state.view.type !== 'root' || !state.sessionFile || !state.sessionId || state.life.type !== 'ready') return;
  const selection = topics.shown();
  let anchor: Anchor | undefined;
  if (live) anchor = scrolling.mode.kind === 'reader' ? (live.fresh ? live.measurement : measure()).anchor : undefined;
  else {
    const saved = scrollMemory(scrolling).positions.find(saved => saved.scope.view === state.view.id && saved.scope.sessionId === state.sessionId && saved.scope.type === 'root' && JSON.stringify(saved.scope.selection) === JSON.stringify(selection));
    anchor = saved && 'anchor' in saved ? saved.anchor : undefined;
  }
  const params = new URLSearchParams({ session: state.sessionFile, topic: selection.type === 'all' ? 'all' : selection.topic, at: anchor?.item.kind === 'message' ? JSON.stringify(anchor) : 'following' });
  const path = '/?' + params;
  wantedLocation = path;
  if (locationTimer === undefined && path !== location.pathname + location.search) locationTimer = setTimeout(flushLocation, 500);
}
function topicChanged(from: RootSelection, to: RootSelection, moves: readonly { from: TopicId; to: TopicId | undefined }[] = [], landing?: number) {
  activateInput();
  const previous = draftKey(from.type === 'topic' ? from : { type: 'new' });
  if (!transition) beginTransition(undefined, previous);
  writeDraft(previous, activeBinding().editor.text()); moveDrafts(moves);
  if (transition) transition.memory.drafts = savedDrafts();
  draft.view(draftKey(to.type === 'topic' ? to : { type: 'new' }));
  transcriptHistory.cancel('request');
  refreshItems(); activeBinding().editor.setText(draftText(draftKey(inputTarget())) ?? '');
  refreshBash(); refreshComposer(); dialogs(); invalidateTopics();
  if (landing !== undefined && shown(landing)) decide({ type: 'navigate', lead: true, anchor: { item: { kind: 'message', seq: landing }, offset: 0, edge: 'row' } });
  if (!order.length && transcriptHistory.more) void transcriptHistory.earlier(); else transcriptHistory.fill();
  writeLocation();
}
function applyState(record: State) {
  if (state.sessionId !== record.sessionId || state.life.type !== record.life.type) activeBinding().editor.resetCompletion();
  if (state.sessionId && state.sessionId !== record.sessionId) { closeSessions(); closePicker(); editorId = undefined; }
  const agentsChanged = JSON.stringify(state.agents) !== JSON.stringify(record.agents);
  const listingChanged = JSON.stringify('topics' in state ? state.topics.map(topic => [topic.id, topic.archived]).sort() : []) !== JSON.stringify('topics' in record ? record.topics.map(topic => [topic.id, topic.archived]).sort() : []);
  if (listingChanged) filingCache = undefined;
  if (JSON.stringify('topics' in state ? state.topics.map(topic => [topic.id, topic.archived]) : []) !== JSON.stringify('topics' in record ? record.topics.map(topic => [topic.id, topic.archived]) : [])) transcriptHistory.reopenAll();
  const topicLabelsChanged = JSON.stringify('topics' in state ? state.topics.map(topic => [topic.id, topic.name, topic.colour]) : []) !== JSON.stringify('topics' in record ? record.topics.map(topic => [topic.id, topic.name, topic.colour]) : []);
  const wasEditing = !!state.edit, viewChanged = state.view.id !== record.view.id, transcriptWasVisible = transcriptVisible();
  const bindSnapshot = state.sessionId === undefined && epoch !== '', wasFirst = 'topics' in state && state.first === activeTopic();
  const previousKey = draftKey(inputTarget()), scopeChanged = viewChanged || state.sessionId !== record.sessionId, outgoingAnchor = scopeChanged ? measure().anchor : undefined;
  if (scopeChanged) leaveView();
  if (scopeChanged) { textBirths.clear(); pathWarnings.clear(); pathWarningEpoch++; }
  const previous = topics.aliases(state.sessionId);
  let restore = false;
  let restoreSend: typeof restoration;
  const queryTopic = queryRestore && record.sessionFile === query.get('session') ? parseRootSelection(query.get('topic')) : undefined;
  const savedSelection = memory?.topics.find(([id]) => id === record.sessionId)?.[1];
  const beforeTopic = topics.shown();
  const topicState = record.view.type === 'root' && 'topics' in record ? topics.state(record.sessionId, record.topics, record.merged, record.view.selection) : undefined;
  if (record.view.type === 'root') {
    topics.show(record.view.selection);
    if (topicState && !sameRootSelection(beforeTopic, topics.shown())) topicState.selection = { from: beforeTopic, to: topics.shown() };
  }
  if (record.view.type === 'root' && record.life.type === 'ready' && record.sessionId && !restoredSelections.has(record.sessionId)) {
    restoredSelections.add(record.sessionId);
    const requested = savedSelection ?? queryTopic;
    if (requested) {
      const target = requested.type === 'topic' ? topics.resolveTopic(record.sessionId, requested.topic) : undefined;
      restoration = { sessionId: record.sessionId, selection: target ? { type: 'topic', topic: target } : requested, ...(queryTopic && sameRootSelection(requested, queryTopic) && queryAnchor ? { anchor: queryAnchor } : {}) };
      restoreSend = restoration;
    } else queryRestore = false;
  }
  if (focusedReply && 'topics' in record && !record.topics.some(topic => topic.id === focusedReply?.topic && !topic.archived)) { activateInput(); bottomEditor.focus(); }
  const change = topicState?.selection, aliases = topics.aliases(record.sessionId), merged = [...aliases], aliasesChanged = JSON.stringify([...previous]) !== JSON.stringify(merged);
  const landing = movedTurn && change && !scopeChanged && change.from.type === 'topic' && change.from.topic === movedTurn.from && change.to.type === 'topic' && change.to.topic === movedTurn.to ? movedTurn.seq : undefined;
  movedTurn = undefined;
  const moves = [...topicState?.moves ?? []];
  if (restoreStoredDrafts && record.view.type === 'root' && record.sessionId !== undefined) {
    for (const [key, draft] of drafts) if (draft.scope.session === record.sessionId && draft.scope.view === record.view.id) {
      const from = keyTopic(key);
      if (from) { const to = topics.resolveTopic(record.sessionId, from); if (from !== to) moves.push({ from, to }); }
    }
    restoreStoredDrafts = false;
  }
  state = record; pendingSubmissions(); invalidateTopics();
  for (const link of document.querySelectorAll<HTMLElement>('[data-job]')) link.hidden = !state.jobs.includes(link.dataset.job ?? '');
  if (record.view.type === 'root' && restoration && restoration.sessionId === record.sessionId && sameRootSelection(restoration.selection, record.view.selection)) {
    if (restoration.anchor) scrolling = reduce(scrolling, [{ type: 'restore', saved: { scope: { view: record.view.id, sessionId: record.sessionId, type: 'root', selection: record.view.selection }, anchor: restoration.anchor } }]).state;
    restore = true; restoration = undefined; queryRestore = false;
  }
  if (!change || scopeChanged) {
    if (!scopeChanged && moves.length) writeDraft(previousKey, activeBinding().editor.text());
    moveDrafts(moves);
    if (!scopeChanged && moves.some(move => draftKey(move.to ? { type: 'topic', topic: move.to } : { type: 'new' }, record.view.id) === previousKey)) activeBinding().editor.setText(draftText(draftKey(inputTarget())) ?? '');
  }
  if (aliasesChanged) decide({ type: 'merged', aliases: merged });
  if (aliasesChanged && aliases.size) {
    for (const [seq, item] of items) items.set(seq, canonicalItem(item));
    filingCache = undefined;
    if (!scopeChanged) for (const [from, to] of aliases) if (previous.get(from) !== to) transcriptHistory.reopen(to);
  }
  reportComposer();
  if (scopeChanged || restore) {
    transcriptHistory.cancel(bindSnapshot ? 'request' : 'scope');
    draft.view(draftKey(inputTarget())); activeBinding().editor.setText(draftText(draftKey(inputTarget())) ?? '');
    refreshItems({ anchor: outgoingAnchor });
  } else if (change) topicChanged(change.from, change.to, moves, landing);
  else if (aliasesChanged || listingChanged || wasFirst !== ('topics' in state && state.first === activeTopic())) { find = undefined; selected = undefined; refreshItems(); }
  if (topicLabelsChanged) { segmentCache.clear(); find = undefined; }
  writeLocation();
  windowDirty = true; schedule(); if (agentsChanged || topicLabelsChanged || viewChanged) for (const seq of views.keys()) dirty.add(seq);
  document.body.dataset.sessionId = state.sessionId ?? ''; element('items').hidden = state.life.type === 'switching';
  showJobView();
  if (!transcriptWasVisible && transcriptVisible()) invalidateExtents();
  if (viewChanged) rescopeImages();
  renderBar(); refreshBash(); reconcileWorking(); refreshComposer(); dialogs(); exited();
  if (state.life.type === 'ready' && state.editor && editorId !== state.editor.id) {
    const key = editorTarget && editorTarget.session === state.sessionId && editorTarget.view === state.view.id ? editorTarget.target.type === 'topic' ? restoreKey(editorTarget.view, editorTarget.target.topic, editorTarget.session) : draftKey(editorTarget.target, editorTarget.view, editorTarget.session) : state.editor.topic ? restoreKey(state.view.id, state.editor.topic) : draftKey(inputTarget());
    editorTarget = undefined;
    if (state.editor.attachments) restoreQueued([{ text: state.editor.text, attachments: state.editor.attachments }], key);
    else if (key === draftKey(inputTarget())) activeBinding().editor.setText(state.editor.text);
    else writeDraft(key, [draftText(key), state.editor.text].filter(Boolean).join('\n\n'));
    editorId = state.editor.id;
    void fetchJSON('/editor/ack', { sessionId: state.sessionId, id: state.editor.id }).catch(reportError);
  }
  if (wasEditing && !state.edit) focusComposer();
  if (restoreSend) {
    const sent = restoreSend;
    void fetchJSON('/view', { type: 'root', sessionId: sent.sessionId, selection: sent.selection }).catch(error => { if (restoration === sent) restoration = undefined; if (error?.status !== 409) reportError(error); });
  }
}
function leaveView() {
  const replyFocused = focusedReply?.editor.hasFocus();
  activateInput();
  if (replyFocused) bottomEditor.focus();
  const previous = state.view.id;
  closeSessions(); closePicker(); closeLightbox(); topicsView.closeMenu(); pathRow.closeMenu();
  topicsView.render(undefined); topicsDirty = true;
  activeBinding().editor.resetCompletion(); transcriptHistory.cancel('request'); editorId = undefined; escaped = false;
  setAlert('');
  if (previous && (!transition || !transition.outgoingDraftSaved)) writeDraft(draftKey(inputTarget()), activeBinding().editor.text());
  if (transition) transition.outgoingDraftSaved = true;
}
function rescopeImages() {
  for (const thumb of element('items').querySelectorAll<HTMLButtonElement>('[data-base]')) {
    const image = thumb.firstElementChild, src = scoped(thumb.getAttribute('data-base') ?? '', state.sessionId);
    if (!(image instanceof HTMLImageElement) || image.getAttribute('src') === src) continue;
    thumb.classList.remove('gone', 'ko-image-gone'); thumb.classList.add('ko-image-loading'); thumb.removeAttribute('role'); thumb.removeAttribute('title'); thumb.disabled = false;
    while (thumb.children.length > 1) thumb.lastElementChild?.remove();
    image.hidden = false; image.setAttribute('src', src);
  }
}
let jobFoot: Dock['job'];
const job = createJobPage({
  root: element('jobv'), foot: foot => { jobFoot = foot; commitDock.job(foot); }, node, resync, reportError,
  log: link => previewFile(link, '/job/log'),
  earlier: async (id, jobEpoch, before) => { const result = await fetchJSON('/job/earlier', { sessionId: state.sessionId, id, epoch: jobEpoch, before }); decide({ type: 'history' }); return result; },
  changed: () => decide({ type: 'layout', cause: 'layout' }),
});
function showJobView() {
  const current = state.view.type === 'job' ? state.view : undefined;
  document.body.classList.toggle('jobmode', !!current);
  element('jobv').hidden = !current;
  if (current) job.show(current); else job.hide();
}
function jobOpen(ref: JobRef) {
  const link = node('a', 'open', 'jopen');
  link.dataset.job = ref.id;
  link.hidden = !state.jobs.includes(ref.id);
  link.onclick = event => { event.preventDefault(); event.stopPropagation(); fetchJSON('/view', { type: 'record', sessionId: state.sessionId, id: ref.id }).catch(reportError); };
  return link;
}
function jobLog(ref: JobRef) { const result = node('div', 'log: ' + ref.log, 'delta'); result.append(' ', jobOpen(ref)); return result; }
const pathRow = mountPath(element('path'));
const topicsView = mountTopics(element('topics'));
let topicWalking = false;
let topicsDirty = true, topicsForm: 'wide' | 'narrow' = 'narrow', draggedTopic: TopicId | undefined, topicOver: HTMLElement | undefined;
function refuseTopicDrop(event: DragEvent): boolean {
  if (draggedTopic === undefined) return false;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
  return true;
}
function invalidateTopics() { topicsDirty = true; topicPresentation(); schedule(); }
function resizeTopics() {
  const size = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ko-font-size')), before = topicsForm;
  const anchor = scrolling.mode.kind === 'reader' ? scrolling.mode.anchor : undefined;
  const titleAtLead = anchor?.item.kind === 'message' && anchor.item.row?.kind === 'topic-title' && anchor.offset === lastMeasurement?.lead;
  topicsForm = innerWidth >= 960 * (Number.isFinite(size) ? size / 13 : 1) ? 'wide' : 'narrow';
  invalidateTopics();
  if (before !== topicsForm) renderTopics();
  if (before !== topicsForm && titleAtLead && anchor) decide({ type: 'navigate', anchor, lead: true });
}
function showTopic(id: string, sent = false) {
  if (!sent) cancelTopicSend();
  const selection = parseRootSelection(id);
  if (!selection || state.view.type !== 'root') return;
  activateInput();
  void fetchJSON('/view', { type: 'root', sessionId: state.sessionId, selection }).catch(reportError);
  topicsView.closeMenu();
  bottomEditor.focus();
}
function topicPresentation() {
  const host = element('topics'), root = state.view.type === 'root' && 'topics' in state ? state : undefined;
  host.hidden = !root;
  host.dataset.form = topicsForm;
  if (root) element('dock').dataset.selection = topics.shown().type; else delete element('dock').dataset.selection;
  const topic = root?.topics.find(topic => topic.id === activeTopic());
  for (const id of ['transcript', 'dock']) { if (topic) element(id).dataset.topicColour = String(topic.colour); else delete element(id).dataset.topicColour; }
}
const runTime = (ms: number) => { const seconds = Math.max(0, Math.floor(ms / 1000)); return seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm' + String(seconds % 60).padStart(2, '0') + 's'; };
let kidTick: ReturnType<typeof setTimeout> | undefined;
function tickClocks() {
  const clocks = [...document.querySelectorAll<HTMLElement>('.ko-topic-kid-time[data-clock]')];
  for (const clock of clocks) setText(clock, runTime(Date.now() - Number(clock.dataset.clock)));
  if (clocks.length) kidTick = setTimeout(tickClocks, 1000);
}
type UnreadReport = { key: string; binding: string; body: { sessionId: string; epoch: string; counts: { topic: TopicId; count: number }[] } };
let unreadProjection: { ledger: typeof scrolling.unread; rows: RootState['topics']; aliases: RootState['merged']; sessionId?: string; epoch: string; transcript?: string; counts: Map<TopicId, number>; report?: UnreadReport } | undefined;
function topicUnread(): Map<TopicId, number> {
  if (state.view.type !== 'root' || !('topics' in state)) return new Map();
  if (unreadProjection && unreadProjection.ledger === scrolling.unread && unreadProjection.rows === state.topics && unreadProjection.aliases === state.merged && unreadProjection.sessionId === state.sessionId && unreadProjection.epoch === epoch && unreadProjection.transcript === scrolling.transcript) return unreadProjection.counts;
  const counts = new Map<TopicId, number>(), live = new Set(state.topics.filter(topic => !topic.archived).map(topic => topic.id));
  for (const candidate of scrolling.unread.candidates.values()) {
    const topic = candidate.topic && topics.resolveTopic(state.sessionId, candidate.topic);
    if (topic && live.has(topic) && candidate.kind === 'assistant' && candidate.status === 'unread') counts.set(topic, (counts.get(topic) ?? 0) + 1);
  }
  const body = state.sessionId && epoch && scrolling.transcript === epoch ? { sessionId: state.sessionId, epoch, counts: [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([topic, count]) => ({ topic, count })) } : undefined;
  unreadProjection = { ledger: scrolling.unread, rows: state.topics, aliases: state.merged, sessionId: state.sessionId, epoch, transcript: scrolling.transcript, counts, ...(body ? { report: { body, key: JSON.stringify(body), binding: JSON.stringify([body.sessionId, body.epoch]) } } : {}) };
  return counts;
}
const unreadQueue: UnreadReport[] = [];
let unreadAcknowledged: string | undefined, unreadExhausted: string | undefined, unreadRejectedBinding: string | undefined, unreadSending = false;
function reportUnread() {
  if (state.view.type !== 'root' || resetting || transition) return;
  topicUnread();
  const report = unreadProjection?.report;
  if (!report || report.key === unreadAcknowledged || report.key === unreadExhausted || report.binding === unreadRejectedBinding) return;
  unreadQueue.splice(0, unreadQueue.length, report);
  if (unreadSending) return;
  unreadSending = true;
  void (async () => {
    try {
      while (unreadQueue.length) {
        const current = unreadQueue.shift();
        if (!current) break;
        if (current.key === unreadAcknowledged || current.key === unreadExhausted || current.binding === unreadRejectedBinding) continue;
        for (let attempt = 0; attempt < 3; attempt++) {
          try { await fetchJSON('/topics/unread', current.body); unreadAcknowledged = current.key; break; }
          catch (error) {
            if (isRecord(error) && error.status === 409) { unreadRejectedBinding = current.binding; break; }
            if (attempt === 2) { unreadExhausted = current.key; reportError(error); break; }
            await new Promise<void>(resolve => setTimeout(resolve, 100 * (attempt + 1)));
            if (unreadQueue.some(next => next.key !== current.key)) break;
          }
        }
      }
    } finally { unreadSending = false; }
  })();
}
function renderTopics() {
  if (!topicsDirty) return;
  topicsDirty = false; topicPresentation();
  if (state.view.type !== 'root' || !('topics' in state)) return;
  const root = state, current = topics.shown(), queued = new Set([...root.queue.steering, ...root.queue.followUp].flatMap(row => row.topic ? [row.topic] : []));
  const unread = topicUnread();
  const now = Date.now(), aliases = topics.aliases(state.sessionId), resolve = (topic: TopicId): TopicId => aliases.get(topic) ?? topic, kids = topicKids(root.children ?? [], resolve, child => child.state === 'blocked' || child.started === undefined || child.state !== 'working' && child.state !== 'idle' ? '' : runTime(now - child.started));
  clearTimeout(kidTick);
  if (current.type === 'topic' && kids.get(current.topic)?.some(kid => kid.clock !== undefined)) kidTick = setTimeout(tickClocks, 1000);
  const rows = topics.ordered(root.topics).map(topic => ({ ...topic, name: topic.name, working: false, waiting: false, queued: queued.has(topic.id), unread: unread.get(topic.id) ?? 0, kids: kids.get(topic.id) ?? [] }));
  topicsView.render({ rows, current: current.type === 'all' ? 'all' : current.topic, form: topicsForm, walking: topicWalking, focus: () => bottomEditor.focus(), onShow: showTopic,
    onName(id, name) { const topic = parseTopicId(id); if (topic) void fetchJSON('/topics/name', { sessionId: state.sessionId, topic, name }).catch(reportError); },
    onArchive(id, archived) { const topic = parseTopicId(id); if (topic) void fetchJSON('/topics/archive', { sessionId: state.sessionId, topic, archived }).catch(reportError); },
    onMerge(source, target) { const from = parseTopicId(source), into = parseTopicId(target); if (from && into) void fetchJSON('/topics/merge', { sessionId: state.sessionId, from, into }).catch(reportError); },
    onDrag(id) { draggedTopic = id === undefined ? undefined : parseTopicId(id); clearTopicOver(); },
    onChild(id) { fetchJSON('/view', { type: 'record', sessionId: state.sessionId, id }).catch(reportError); },
  });
}
function clearTopicOver() { topicOver?.classList.remove('topic-over'); topicOver = undefined; }
function topicDrop(target: EventTarget | null) {
  if (!draggedTopic || state.view.type !== 'root' || !(target instanceof HTMLElement)) return undefined;
  const row = target.closest<HTMLElement>('[data-turn-seq]') ?? target.closest<HTMLElement>('[data-seq]');
  if (!row || !element('items').contains(row)) return undefined;
  const item = items.get(Number(row.dataset.turnSeq ?? row.dataset.seq));
  return item?.kind === 'user' && item.topic !== draggedTopic ? { row, seq: item.seq } : undefined;
}
element('items').ondragover = event => { const target = topicDrop(event.target); clearTopicOver(); if (target) { event.preventDefault(); topicOver = target.row; topicOver.classList.add('topic-over'); if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'; } };
element('items').ondragleave = event => { if (!(event.relatedTarget instanceof Node) || !topicOver?.contains(event.relatedTarget)) clearTopicOver(); };
element('items').ondrop = event => { const target = topicDrop(event.target), topic = draggedTopic; clearTopicOver(); draggedTopic = undefined; if (target && topic) { event.preventDefault(); void fetchJSON('/topics/turn', { sessionId: state.sessionId, epoch, seq: target.seq, topic }).catch(reportError); activeBinding().editor.focus(); } };
let shownPath = '';
const viewedName = () => state.view.path.length > 1 ? '@' + (state.view.path.at(-1)?.name ?? '') : 'koa';
function viewTo(id: string) {
  pathRow.closeMenu();
  fetchJSON('/view', { type: 'record', sessionId: transition?.phase.kind === 'snapshot' ? transition.phase.next.sessionId : state.sessionId, id }).catch(error => { if (error?.status !== 409) reportError(error); });
}
function renderBar() {
  const path = state.view.path, shown = path.length > 1;
  const signature = JSON.stringify(path.map(entry => [entry.id, entry.name, entry.type]));
  if (signature === shownPath) return;
  shownPath = signature;
  document.body.classList.toggle('viewing', shown);
  element('path').hidden = !shown;
  pathRow.render(shown ? { crumbs: path.map((entry, index) => ({ label: (entry.type === 'job' ? '' : '@') + entry.name, onClick: index < path.length - 1 ? () => viewTo(entry.id) : undefined })), onBack: () => viewTo(path[path.length - 2].id) } : undefined);
}
function dockResized(height: number) {
  document.body.style.setProperty('--dock-h', height + 'px');
  if (height === dockHeight) return;
  dockHeight = height;
  decide({ type: 'layout', cause: 'layout' });
}
type Match = { seq: number; segment: number; start: number };
type Find = { query: string; backwards: boolean; started: boolean; loadedFrom: number | undefined; cursor: Match | undefined };
type FindAnswer = { index: number; count: number; loading: boolean } | { cancelled: true } | null;
let find: Find | undefined;
type Cached = { item: WireItem; previous: WireItem | undefined; segments: Segment[]; needle?: string; starts?: number[][] };
const segmentCache = new Map<number, Cached>(), owners: RunContext['owners'] = new Map();
const findContext = () => ({ ...runContext(), fold: REVEAL.fold, cwd: displayPath(state.cwd), topicName, hiddenRun: (source: Source) => {
  const trailing = source.kind === 'item' && trailingRun(runContext(), source.seq);
  return !!trailing && sourceKey(trailing.owner) === sourceKey(source) && !trailing.failed && !folds.get(rowKey({ kind: 'run', source }));
} });
let selected: { from: number; to: number } | undefined;
function rowSeq(node: Node | null) {
  for (let at = node; at; at = at.parentNode) if (at.parentNode === element('items') && at instanceof HTMLElement && at.dataset.seq !== undefined) return Number(at.dataset.seq);
  return undefined;
}
function wholeSelection() {
  const selection = getSelection();
  if (!selection || !order.length || !selection.rangeCount || selection.isCollapsed) return false;
  const content = leaves(element('items')), first = content[0], last = content.at(-1);
  if (!first || !last) return false;
  const range = selection.getRangeAt(0), length = last.textContent?.length ?? 0;
  const top = range.startContainer === first && range.startOffset === 0 || selection.containsNode(first, false);
  const bottom = range.endContainer === last && range.endOffset === length || selection.containsNode(last, false);
  return first !== last && top && bottom;
}
function pinnedRows() {
  const selection = getSelection();
  if (!selection || !selection.rangeCount || selection.isCollapsed || wholeSelection()) return undefined;
  const range = selection.getRangeAt(0), list = element('items'), rows = [...list.children].flatMap(child => child instanceof HTMLElement && child.dataset.seq !== undefined ? [Number(child.dataset.seq)] : []);
  const first = rowSeq(range.startContainer), last = rowSeq(range.endContainer);
  const from = first ?? (last !== undefined && list.compareDocumentPosition(range.startContainer) & 2 ? rows[0] : undefined);
  const to = last ?? (first !== undefined && list.compareDocumentPosition(range.endContainer) & 4 ? rows[rows.length - 1] : undefined);
  if (from === undefined || to === undefined) return;
  const groups = ensureTable().groups, firstGroup = groupAt(groups, Math.min(from, to)), lastGroup = groupAt(groups, Math.max(from, to));
  return { from: firstGroup?.from ?? Math.min(from, to), to: lastGroup?.to ?? Math.max(from, to) };
}
function transcriptText() {
  const context = findContext();
  return order.flatMap(seq => { const item = shown(seq), text = item ? exportText(item, context) : ''; return text ? [text] : []; }).join('\n\n');
}
function cached(seq: number) {
  const before = previousSeq(seq), item = shown(seq), previous = before === undefined ? undefined : shown(before), entry = segmentCache.get(seq);
  if (!item) return undefined;
  if (entry?.item === item && entry.previous === previous) return entry;
  const fresh: Cached = { item, previous, segments: findSegments(item, findContext()) };
  segmentCache.set(seq, fresh);
  return fresh;
}
const segmentsOf = (seq: number) => cached(seq)?.segments ?? [];
function allMatches(needle: string) {
  const list: Match[] = [];
  for (const seq of order) {
    const entry = cached(seq);
    if (!entry) continue;
    if (entry.needle !== needle) { entry.starts = entry.segments.map(segment => matchesIn(segment, needle)); entry.needle = needle; }
    entry.starts?.forEach((starts, segment) => { for (const start of starts) list.push({ seq, segment, start }); });
  }
  return list;
}
const squash = (text: string) => text.replace(/\s+/g, '');
function leaves(node: Node, into: Node[] = []) {
  if (node instanceof HTMLElement && node.classList.contains('message-time')) return into;
  if (!node.childNodes.length) { if (node.textContent) into.push(node); }
  else for (const child of node.childNodes) leaves(child, into);
  return into;
}
function locate(row: HTMLElement, segments: Segment[], match: Match, length: number) {
  const segment = segments[match.segment], key = squash(segment.text);
  const earlier = segments.slice(0, match.segment).filter(other => other.step === segment.step && squash(other.text) === key).length;
  const containers: Node[] = [];
  const deepest = (node: Node): boolean => {
    if (!squash(leaves(node).map(leaf => leaf.textContent ?? '').join('')).includes(key)) return false;
    let deeper = false;
    for (const child of node.childNodes) if (child.childNodes.length && deepest(child)) deeper = true;
    if (!deeper) containers.push(node);
    return true;
  };
  deepest(row);
  const container = containers[Math.min(earlier, containers.length - 1)];
  if (!container) return undefined;
  const chars: { node: Node; offset: number }[] = [];
  let flat = '';
  for (const leaf of leaves(container)) { const text = leaf.textContent ?? ''; for (let offset = 0; offset < text.length; offset++) if (!/\s/.test(text[offset])) { chars.push({ node: leaf, offset }); flat += text[offset]; } }
  const at = flat.indexOf(key), first = at + squash(segment.text.slice(0, match.start)).length, count = squash(segment.text.slice(match.start, match.start + length)).length;
  if (at < 0 || !count || !chars[first] || !chars[first + count - 1]) return undefined;
  return { start: chars[first], end: { node: chars[first + count - 1].node, offset: chars[first + count - 1].offset + 1 } };
}
function collapseAt(match: Match, needle: string, backwards: boolean) {
  const segment = segmentsOf(match.seq)[match.segment], step = segment.step && openers.get(segment.step)?.view;
  const row = step ? segment.step && segment.folds.includes(segment.step) ? step.querySelector<HTMLElement>('.ko-run-body') ?? step : step : views.get(match.seq)?.view;
  const found = row && locate(row, segmentsOf(match.seq), match, needle.length);
  if (found) getSelection()?.collapse(backwards ? found.end.node : found.start.node, backwards ? found.end.offset : found.start.offset);
}
async function reveal(mine: Find, match: Match, needle: string, backwards: boolean) {
  const view = state.view.id, generation = epoch, seq = match.seq, segment = segmentsOf(seq)[match.segment];
  const alive = () => find === mine && state.view.id === view && epoch === generation && segmentsOf(seq)[match.segment]?.text === segment.text && segmentsOf(seq)[match.segment]?.folds.join() === segment.folds.join();
  for (const key of segment.folds) folds.set(key, true);
  for (const key of segment.fences) openFences.add(key);
  decide({ type: 'navigate', anchor: { item: { kind: 'message', seq }, offset: geometry().viewport / 3, edge: 'row' } });
  windowDirty = true;
  for (let turn = 0; turn < 8; turn++) { await rendered(); if (!alive()) return false; if (views.has(seq) && !windowDirty) break; }
  for (const key of segment.folds) openers.get(key)?.open();
  for (const key of segment.fences) fenceOpeners.get(key)?.open();
  if (!alive()) return false;
  collapseAt(match, needle, backwards);
  return true;
}
async function koFind(query: string, backwards: boolean): Promise<FindAnswer> {
  if (state.view.type === 'job') return null;
  const needle = lowered(query), view = state.view.id;
  if (!needle) { find = undefined; return { index: 0, count: 0, loading: false }; }
  if (find?.query !== needle) find = { query: needle, backwards, started: false, loadedFrom: undefined, cursor: undefined };
  const mine = find, list = allMatches(needle);
  if (transcriptHistory.more) {
    if (!transcriptHistory.pending) {
      if (mine.started && mine.loadedFrom === transcriptHistory.covered) { find = undefined; throw Error('Could not load earlier messages'); }
      mine.started = true; mine.loadedFrom = transcriptHistory.covered;
      void transcriptHistory.earlier();
    }
    return { index: 0, count: list.length, loading: true };
  }
  const direction = mine.started ? mine.backwards : backwards, cursor = mine.cursor;
  mine.started = false;
  if (!list.length) { mine.cursor = undefined; return { index: 0, count: 0, loading: false }; }
  const current = cursor ? list.findIndex(match => match.seq === cursor.seq && match.segment === cursor.segment && match.start === cursor.start) : -1;
  const index = current < 0 ? direction ? list.length - 1 : 0 : (current + (direction ? list.length - 1 : 1)) % list.length;
  mine.cursor = list[index];
  if (!await reveal(mine, list[index], needle, direction) || state.view.id !== view) return { cancelled: true };
  return { index: index + 1, count: list.length, loading: false };
}
if (window.ko) { window.__koFind = koFind; window.__koFindCancel = () => { find = undefined; }; }
const koaInstance = document.querySelector<HTMLMetaElement>('meta[name="koa-instance"]')?.content;
const metricsMode = document.querySelector<HTMLMetaElement>('meta[name="koa-metrics"]')?.content;
const metrics: { mode: string; bytes: number; pending: { t: number; stages: Stages }[]; samples: MetricsSample[]; timer?: number; writes: Promise<void>; frames: Set<Promise<void>>; waiting: (() => void)[]; error?: string } | undefined = metricsMode ? { mode: metricsMode, bytes: 0, pending: [], samples: [], timer: undefined, writes: Promise.resolve(), frames: new Set(), waiting: [], error: undefined } : undefined;
const probe = metrics && install(tick, metrics.mode === 'probe');
function sendMetrics(force = false) {
  if (!metrics || !force && !metrics.samples.length && !probe?.pending()) return;
  clearTimeout(metrics.timer); metrics.timer = undefined;
  const samples = metrics.samples.splice(0, 50), observations = probe?.drain(200) ?? [];
  metrics.writes = metrics.writes.then(async () => {
    const response = await fetch('/metrics', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ samples, observations }) });
    if (!response.ok) throw Error('Metrics write failed: ' + response.status);
  }).catch(error => { metrics.error = error.message; console.error(error); });
}
if (metrics) window.koaMetrics = {
  async flush() {
    await Promise.all([...metrics.frames]);
    while (metrics.samples.length || probe?.pending()) sendMetrics();
    sendMetrics(true); await metrics.writes;
    if (metrics.error) throw Error(metrics.error);
  },
  get after() { return after; },
  get count() { return items.size; },
  get items() { return [...items.values()]; },
};
let source: EventSource, reconnect: number | undefined, closed = false, failed = false;
function connect() {
  if (closed) return;
  source = new EventSource('/events?epoch=' + encodeURIComponent(epoch) + '&after=' + after + '&koa=' + encodeURIComponent(koaInstance ?? ''));
  const lost = () => {
    source.onmessage = source.onerror = source.onopen = null;
    source.close();
    if (!reloading) setAlert('Connection lost. Reconnecting…');
    reconnect = setTimeout(connect, delay); delay = Math.min(delay * 2, 5000);
  };
  source.onopen = () => { delay = 200; if (!reloading) setAlert(''); };
  source.onerror = lost;
  source.onmessage = event => {
    const received = metrics ? performance.timeOrigin + performance.now() : 0, visibility = metrics && document.hidden ? 'hidden' : 'visible';
    try {
      const record: PageRecord = JSON.parse(event.data);
      if (metrics && record.type === 'flush') { metrics.bytes = record.bytes; metrics.pending.push({ t: record.t, stages: { id: record.id, received, visibility } }); }
      else if (probe) probe.applying(record.type, () => apply(record));
      else apply(record);
      if (metrics?.pending.length) {
        const pending = metrics.pending.splice(0), bytes = metrics.bytes;
        const sampled = (kind: 'applied' | 'frame') => {
          const at = performance.timeOrigin + performance.now();
          const request = kind === 'frame' ? probe?.request() : undefined;
          for (const { t, stages } of pending) {
            if (request && request.fired >= stages.received) stages.request = request;
            metrics.samples.push({ t, [kind]: at, bytes, clockError: Date.now() - at, ...kind === 'frame' && { stages } });
            if (metrics.samples.length === 50) sendMetrics();
          }
          metrics.timer ??= setTimeout(sendMetrics, 250);
        };
        if (metrics.mode === 'applied') sampled('applied');
        else {
          let finish: () => void = () => {};
          const frame = new Promise<void>(resolve => { finish = resolve; });
          metrics.frames.add(frame);
          metrics.waiting.push(() => { sampled('frame'); metrics.frames.delete(frame); finish(); });
          schedule();
        }
      }
    } catch (error) {
      failed = true;
      console.error(error);
      source.onmessage = source.onerror = source.onopen = null;
      source.close();
      setAlert(`This page cannot show koa's state: ${error instanceof Error ? error.message : String(error)}. Reload the pane.`);
    }
  };
}
window.addEventListener('pagehide', () => { closed = true; source?.close(); clearTimeout(reconnect); });
window.addEventListener('pageshow', event => { if (event.persisted && closed && !failed) { closed = false; connect(); } });
let sessionAnswer: Parameters<typeof mountQuestion>[1]['answer'] | undefined;
let sessionRows: Partial<Record<SessionScope, SessionRow[]>> = {};
let sessionList: { source: SessionRow[]; model: Extract<Sessions, { kind: 'list' }> } | undefined;
let sessionScope: SessionScope = 'current', sessionScan: AbortController | undefined, sessionAction: AbortController | undefined;
let sessionPicker: 'closed' | 'loading' | 'list' | 'error' | 'switching' | 'confirm' = 'closed';
let sessionDraft: string | undefined, sessionError = '';
const sessionsOpen = () => sessionPicker === 'loading' || sessionPicker === 'list' || sessionPicker === 'error';
const renderSessionPage = mountSessions(element('sessions'), {
  open: openSessionRow,
  mark: markSession,
  retry() { void openSessions(sessionScope); },
  close: closeSessions,
});
let alertText = '';
function setAlert(text: string) { alertText = text; renderDock(dockModel()); }
function dockModel(): Dock {
  const queue: Dock['queue'][number][] = [];
  for (const [kind, entries] of [['steer', state.queue.steering], ['follow-up', state.queue.followUp]] as const) entries.forEach((entry, index) => { if (state.view.type !== 'root' || topics.shown().type === 'all' || entry.topic === activeTopic()) queue.push({ kind, index, text: entry.text, attachments: entry.attachments.length, ...(entry.topic ? { topic: { id: entry.topic, ...(state.view.type === 'root' && topics.shown().type === 'all' ? { label: topicName(entry.topic) } : {}) } } : {}) }); });
  const context = state.context, percent = context?.percent;
  const path = displayPath(state.cwd).replace(/\/$/, ''), slash = path.lastIndexOf('/');
  const drop = draft.hover && !state.edit;
  return {
    view: JSON.stringify([state.view.id, topics.shown()]),
    draftOff: hasFailed() || state.dialogs.length > 0 || sessionPicker === 'confirm',
    picking: pickerModel?.kind,
    sessions: sessionsOpen() ? { shown: sessionsModel().kind === 'list' ? sessionList?.model.rows.length ?? 0 : 0, total: sessionRows[sessionScope]?.length ?? 0, scope: sessionScope } : undefined,
    bar: state.edit || state.view.type === 'job' ? 'none' : hasFailed() ? 'error' : state.dialogs.length || sessionPicker === 'confirm' ? 'warning' : drop || composerReceivesKeys() ? 'accent' : 'none',
    latest: scrollDecision.latest.show ? { unread: scrollDecision.latest.count } : undefined,
    queue,
    foot: {
      model: state.model?.id ?? '', thinking: state.thinking ?? '',
      tokens: context ? (context.tokens === null ? '—' : Math.round(context.tokens / 1000) + 'k') + ' / ' + Math.round(context.window / 1000) + 'k' : '',
      percent: percent === null || percent === undefined ? '—' : Math.round(percent) + '%',
      part: (percent ?? 0) / 100, high: percent !== null && percent !== undefined && percent > 75,
      extras: Object.entries(state.statuses || {}).sort(([a], [b]) => a.localeCompare(b)),
      cwd: [path.slice(0, slash + 1), path.slice(slash + 1)],
    },
    job: state.view.type === 'job' ? jobFoot : undefined, alert: alertText, drop, editing: state.edit?.editor,
  };
}
let currentDock: Dock;
const commitDock = mountDock(element('dock'), { draft: fieldHost, attachments: attachmentHost, question: questionHost, exit: exitHost }, {
  latest: () => decide({ type: 'latest' }), unqueue,
  scope: scope => { void openSessions(scope); },
  pick: kind => { void picker(kind); },
  editorPane: () => { if (state.edit) window.ko?.focus?.(state.edit.pane); },
  job: () => { if (state.view.type === 'job') void fetchJSON('/job/stop', { sessionId: state.sessionId, id: state.view.id }).catch(reportError); },
});
function renderDock(dock: Dock) { currentDock = dock; commitDock(dock); }
renderDock(dockModel());
function closeSessions() {
  if (sessionPicker === 'confirm') renderQuestion(undefined);
  sessionAnswer = undefined;
  sessionScan?.abort(); sessionScan = undefined; sessionAction?.abort(); sessionAction = undefined;
  document.removeEventListener('keydown', sessionKeys, { capture: true });
  sessionRows = {}; sessionList = undefined;
  sessionPicker = 'closed';
  topicPresentation();
  dialogs();
  renderSessionPage(undefined, '');
  if (sessionDraft !== undefined) { const text = sessionDraft; sessionDraft = undefined; activeBinding().editor.plain(false); activeBinding().editor.setText(text); }
  refreshComposer(); focusComposer();
}
function sessionsModel(): Sessions {
  if (sessionPicker === 'loading') return { kind: 'loading' };
  if (sessionPicker === 'error') return { kind: 'error', message: sessionError };
  const query = activeBinding().editor.text().trim().toLocaleLowerCase(), source = sessionRows[sessionScope] ?? [];
  if (sessionList?.source === source && sessionList.model.query === query && sessionList.model.scope === sessionScope) return sessionList.model;
  const rows = source.flatMap(row => {
    const texts = [row.name || row.firstMessage || row.id, row.name ? row.firstMessage : '', displayPath(row.cwd)];
    const parts = texts.map(text => marked(text, query));
    if (parts.every(part => part === undefined)) return [];
    const [name, first, directory] = parts.map((part, index) => part ?? [{ text: texts[index], match: false }]);
    return [{ path: row.path, name, first, directory, count: row.messageCount, time: timestamp(row.modified, new Date(), 'session'), current: row.id === state.sessionId }];
  });
  const selected = query ? 0 : Math.max(0, rows.findIndex(row => !row.current));
  const model: Extract<Sessions, { kind: 'list' }> = { kind: 'list', query, scope: sessionScope, marked: selected, rows };
  sessionList = { source, model };
  return model;
}
function refreshSessions() {
  topicPresentation();
  if (sessionsOpen()) renderSessionPage(sessionsModel(), '@' + (state.view.path[0]?.name ?? 'koa'));
}
function markSession(index: number) {
  const model = sessionsModel();
  if (model.kind !== 'list' || model.marked === index) return;
  if (sessionList) sessionList.model = { ...model, marked: index };
  refreshSessions();
}
function openSessionRow(index: number) {
  const model = sessionsModel(), row = model.kind === 'list' ? model.rows[index] : undefined;
  if (sessionPicker === 'list' && row && !row.current) void chooseSession({ type: 'switch', path: row.path });
}
function sessionKeys(event: KeyboardEvent) {
  if (!sessionsOpen() || pickerModel || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || !['ArrowUp', 'ArrowDown', 'Home', 'End', 'Tab', 'Enter', 'Escape'].includes(event.key)) return;
  event.preventDefault(); event.stopImmediatePropagation();
  if (event.key === 'Escape') { if (activeBinding().editor.text()) activeBinding().editor.setText(''); else closeSessions(); }
  else if (event.key === 'Tab') void openSessions(sessionScope === 'current' ? 'all' : 'current');
  else if (event.key === 'Enter') openSessionRow(sessionList?.model.marked ?? 0);
  else { const model = sessionsModel(); if (model.kind === 'list') { const next = listKey(event.key, model.marked, model.rows.length, 'bottom'); if (next !== undefined) markSession(next); } }
}
async function openSessions(scope: SessionScope = 'current') {
  if (editing()) return;
  closePicker(); sessionScan?.abort(); sessionScan = undefined;
  sessionScope = scope; sessionPicker = 'loading';
  document.addEventListener('keydown', sessionKeys, { capture: true });
  if (sessionDraft === undefined) { sessionDraft = activeBinding().editor.text(); activeBinding().editor.plain(true); activeBinding().editor.setText(''); }
  refreshSessions(); refreshComposer(); activeBinding().editor.focus();
  if (sessionRows[scope]) { sessionPicker = 'list'; refreshSessions(); refreshComposer(); return; }
  const scan = new AbortController(); sessionScan = scan;
  try {
    const result = await fetchJSON('/sessions/list', { sessionId: state.sessionId, scope }, 'POST', scan.signal);
    if (scan.signal.aborted || sessionScan !== scan) return;
    sessionRows[scope] = result.rows;
    sessionPicker = 'list'; refreshSessions(); refreshComposer();
  } catch (error) {
    if (scan.signal.aborted || sessionScan !== scan) return;
    sessionPicker = 'error'; sessionError = error instanceof Error ? error.message : String(error); refreshSessions(); refreshComposer();
  }
}
async function chooseSession(choice: { type: 'switch'; path: string } | { type: 'new' }) {
  const sessionId = state.sessionId;
  closeSessions(); sessionPicker = 'switching'; refreshComposer();
  try { await fetchJSON(choice.type === 'switch' ? '/sessions/switch' : '/sessions/new', { sessionId, ...(choice.type === 'switch' ? { path: choice.path } : {}) }); }
  catch (error) { reportError(error); if (choice.type === 'switch') await openSessions(sessionScope); }
  finally { if (sessionPicker === 'switching') closeSessions(); }
}
async function sessionCommand(kind: 'resume' | 'new') {
  const continueSession = async () => { closeSessions(); if (kind === 'resume') await openSessions(); else await chooseSession({ type: 'new' }); };
  const commandRunning = state.bash.some(item => item.phase !== 'completed'), turnRunning = state.working;
  if (!turnRunning && !commandRunning) { await continueSession(); return; }
  const action = new AbortController(); sessionAction = action;
  sessionPicker = 'confirm';
  sessionAnswer = async (_id, value) => {
    if ('cancelled' in value) { closeSessions(); return true; }
    if (action.signal.aborted) return true;
    try {
      if (!action.signal.aborted) await continueSession();
    } catch (error) { if (!action.signal.aborted) { closeSessions(); reportError(error); } }
    return true;
  };
  renderQuestion({ id: 'switch', whilePending: 'cancel', method: 'confirm', title: 'Switch session?', detail: turnRunning ? 'koa is working on a turn; it will be aborted.' : 'a command is running; it will be cancelled.', submit: 'Switch' });
  refreshComposer();
}
function canSend(binding: EditorBinding) {
  if (state.view.id !== binding.view || state.sessionId !== binding.session || isSubmitting(binding) || state.compaction === 'running' || editing()) return false;
  const text = binding.editor.text(), bang = binding.editor.bash(), busy = attachmentBusy(binding.draft.attachments), count = attachmentFiles(binding.draft.attachments).length;
  if (bang) return !!bang.command.trim() && !state.bash.some(item => item.phase !== 'completed') && !busy && !count;
  return /^\/\S+/.test(text.trim()) || !busy && count <= ATTACHMENT_LIMITS.files && (!!text.trim() || count > 0);
}
let noticeTimer: number | undefined;
function notice(text: string) {
  clearTimeout(noticeTimer);
  setAlert(text);
  noticeTimer = setTimeout(() => { if (alertText === text) setAlert(''); }, 4000);
}
function editing() { return !!state.edit || editorOpening; }
async function openEditor() {
  if (state.life.type !== 'ready' || state.dialogs.length || isSubmitting() || editorOpening) return;
  editorOpening = true; refreshComposer();
  const origin = state.view.id;
  editorTarget = { session: state.sessionId, view: origin, target: inputTarget() };
  try { const { pane } = await fetchJSON('/editor/open', { sessionId: state.sessionId, text: activeBinding().editor.text() }); if (state.view.id === origin) window.ko?.focus?.(pane); }
  catch (error) { notice(error instanceof Error ? error.message : String(error)); }
  finally { editorOpening = false; refreshComposer(); }
}
function reportError(error: unknown) { setAlert(error instanceof Error ? error.message : String(error)); }
let newTopicSend: { submit: Extract<ScrollEvent, { type: 'submit' }> & { topic: TopicId }; session: string | undefined; view: string; phase: { type: 'waiting' } | { type: 'ready'; result: 'started' | 'row' | 'queued' } | { type: 'requested'; result: 'started' | 'row' } } | undefined;
function cancelTopicSend() { newTopicSend = undefined; }
function selectSentTopic() {
  const pending = newTopicSend;
  if (!pending) return;
  if (state.view.type !== 'root' || state.view.id !== pending.view || state.sessionId !== pending.session) { newTopicSend = undefined; return; }
  if (pending.phase.type === 'requested') {
    if (activeTopic() === pending.submit.topic) {
      newTopicSend = undefined;
      decide({ type: 'send-result', id: pending.submit.id, result: pending.phase.result, landing: { after: pending.submit.after, epoch: pending.submit.epoch } });
      bottomEditor.focus();
    }
    return;
  }
  if (topics.shown().type !== 'all') { newTopicSend = undefined; return; }
  if (pending.phase.type === 'waiting') return;
  if (pending.phase.result === 'queued' && (!(window.koaFocused ?? document.hasFocus()) || document.hidden)) { cancelTopicSend(); return; }
  if (!('topics' in state) || !state.topics.some(topic => topic.id === pending.submit.topic) || ![...items.values()].some(item => item.seq > (pending.submit.after ?? -1) && 'topic' in item && item.topic === pending.submit.topic)) return;
  pending.phase = { type: 'requested', result: pending.phase.result === 'row' ? 'row' : 'started' };
  showTopic(pending.submit.topic, true);
}
async function send(binding: EditorBinding, mode: PromptMode = 'prompt') {
  const target = binding.target, text = binding.editor.text(), key = draftKey(target, binding.view, binding.session);
  writeDraft(key, text, binding.editor.selection());
  const submitted = binding.draft, files = attachmentFiles(submitted.attachments), revision = submitted.revision;
  const owner = pendingSubmissions();
  if (!canSend(binding)) return;
  const minted = target.type === 'new' && !/^\s*\//.test(text) ? parseTopicId(crypto.randomUUID()) : undefined;
  const sendingTopic = target.type === 'topic' ? target.topic : minted;
  const sourceEditor = binding.editor, sendOrigin = binding.origin;
  const id = ++sendId, sendingSession = binding.session, origin = binding.view, generation = scrolling.generation;
  owner.submitting.add(key);
  invalidateTopics();
  let boundary: number | undefined;
  for (const seq of items.keys()) if (boundary === undefined || seq > boundary) boundary = seq;
  const submit: Extract<ScrollEvent, { type: 'submit' }> = { type: 'submit', origin: minted ? 'new-topic' : sendOrigin, id, topic: sendingTopic, after: boundary, epoch };
  decide(submit);
  if (minted) newTopicSend = { submit: { ...submit, topic: minted }, session: sendingSession, view: origin, phase: { type: 'waiting' } };
  const response = fetchJSON('/prompt', { sessionId: sendingSession, text, mode, attachments: files.map(file => file.id), ...(sendingTopic ? { topic: sendingTopic } : {}) });
  let copied: Promise<{ characters: number } | { error: unknown }> | undefined;
  if (/^\/copy(?:\s|$)/.test(text.trim())) {
    let count = 0;
    const content = response.then(result => {
      if (result.disposition !== 'handled' || result.action.type !== 'copy') throw new Error(result.disposition === 'handled' && result.action.type === 'warning' ? result.action.text : 'No assistant response to copy.');
      count = result.action.text.length;
      return new Blob([result.action.text], { type: 'text/plain' });
    });
    void content.catch(() => {});
    try { copied = navigator.clipboard.write([new ClipboardItem({ 'text/plain': content })]).then(() => ({ characters: count })); }
    catch (error) { copied = Promise.reject(error); }
    copied = copied.catch(error => ({ error }));
  }
  try {
    const result = await response;
    if (submissions.get(origin) !== owner) return;
    if (result.disposition !== 'handled') draft.sent(files, submitted.attachments);
    const unchanged = submitted.revision === revision;
    if (unchanged) {
      writeDraft(key, '');
      if (state.view.id === origin && state.sessionId === sendingSession) {
        const displaying = [...(draftKey(bottomTarget()) === key ? [bottomEditor] : []), ...[...replies.values()].filter(field => draftKey({ type: 'topic', topic: field.topic }) === key).map(field => field.editor)];
        switchingInput = true;
        for (const editor of displaying) if (editor.text() === text) editor.setText('');
        switchingInput = false;
      }
    }
    if (state.view.id !== origin || state.sessionId !== sendingSession) return;
    const outcome = result.disposition === 'handled' && result.row ? 'row' : result.disposition;
    decide({ type: 'send-result', id, result: outcome });
    if (minted && newTopicSend?.submit.id === id) {
      if (outcome === 'handled') newTopicSend = undefined;
      else { newTopicSend.phase = { type: 'ready', result: outcome }; selectSentTopic(); }
    }
    if (scrolling.generation !== generation || sourceEditor !== activeBinding().editor || draftKey(inputTarget()) !== key) { syncReplies(); return; }
    refreshComposer(); if (sendOrigin === 'composer') focusComposer(); setAlert('');
    if (result.disposition === 'handled') {
      switch (result.action.type) {
        case 'picker': await picker(result.action.kind, result.action.search); break;
        case 'session': await sessionCommand(result.action.kind); break;
        case 'reload': reloading = true; setAlert('Reloading…'); refreshComposer(); break;
        case 'warning': notice(result.action.text); break;
        case 'copy': case 'none': case 'quit': break;
      }
    }
    const copiedResult = await copied;
    if (state.view.id !== origin || state.sessionId !== sendingSession || scrolling.generation !== generation) return;
    if (copiedResult && !(result.disposition === 'handled' && result.action.type === 'warning')) notice('error' in copiedResult ? `Copy failed: ${copiedResult.error instanceof Error ? copiedResult.error.message : String(copiedResult.error)}` : `Copied ${copiedResult.characters} characters`);
  }
  catch (error) {
    if (newTopicSend?.submit.id === id) newTopicSend = undefined;
    if (submissions.get(origin) !== owner) return;
    const destination = target.type === 'topic' ? restoreKey(origin, target.topic, sendingSession) : key, restoreTarget = owner.deferred.has(key) ? key : destination, current = draftKey(inputTarget()) === restoreTarget ? activeBinding().editor.text() : draftText(restoreTarget);
    restoreQueued([{ text: current === text ? '' : text, attachments: files }], restoreTarget);
    if (state.view.id === origin && state.sessionId === sendingSession) decide({ type: 'send-result', id, result: 'failed' });
    if (draftKey(inputTarget()) === destination) reportError(error); else notice(error instanceof Error ? error.message : String(error));
  }
  finally { finishSubmission(origin, key, owner); }
}
element('older').onclick = () => { void transcriptHistory.earlier(); };
for (const type of ['click', 'pointerdown', 'mousedown', 'keydown', 'wheel', 'touchstart', 'touchmove', 'beforeinput', 'drop', 'paste', 'dragenter', 'dragover', 'dragleave']) document.addEventListener(type, event => {
  cancelTopicSend();
  if (!transition) return;
  const target = type === 'click' ? event.composedPath().find(target => target instanceof HTMLElement && target.dataset.view) : undefined;
  if (target instanceof HTMLElement && target.dataset.view) viewTo(target.dataset.view);
  event.preventDefault(); event.stopImmediatePropagation();
}, { capture: true, passive: false });
function isTextInput(target: EventTarget | null) { return target instanceof HTMLElement && (target.isContentEditable || !!target.closest('input,textarea,select')); }
const isControl = (target: EventTarget | null) => isTextInput(target) || target instanceof HTMLElement && !!target.closest('button,[role=button],[role=option],[role=listbox],[role=menuitem],a[href]');
function composerReceivesKeys() { return document.hasFocus() && !fieldHost.inert && !(state.dialogs.length) && !document.querySelector('.lightbox') && (activeBinding().editor.hasFocus() || !isTextInput(document.activeElement)); }
function composerFocus() { renderDock(dockModel()); }
function focusComposer() { composerFocus(); if (composerReceivesKeys() && !pickerModel && (sessionPicker === 'closed' || sessionsOpen()) && (!isControl(document.activeElement) || activeBinding().editor.hasFocus())) activeBinding().editor.focus(); }
window.addEventListener('focus', () => { focusComposer(); decide({ type: 'focus' }); });
matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => schedule());
window.addEventListener('load', focusComposer);
document.addEventListener('click', event => {
  const link = event.target instanceof Element ? event.target.closest('a') : null;
  if (!link?.classList.contains('ko-mention')) return;
  event.preventDefault();
  const view = link.getAttribute('data-view'), pane = link.getAttribute('data-pane');
  if (view) viewTo(view);
  else if (pane) window.ko?.focus?.(pane);
});
window.addEventListener('pagehide', () => {
  reduceEvents();
  const scroll = scrollMemory(scrolling.mode.kind === 'reader' ? { ...scrolling, mode: { kind: 'reader', anchor: measure().anchor } } : scrolling);
  writeLocation({ measurement: measure(), fresh: true }); flushLocation();
  decide({ type: 'visibility' }); stopFrames();
  writeDraft(draftKey(inputTarget()), activeBinding().editor.text(), activeBinding().editor.selection());
  const saved: PageMemory = { scroll: transition?.memory.scroll ?? scroll, drafts: savedDrafts(), topics: topics.memory() };
  try { history.replaceState(saved, ''); } catch {}
});
document.addEventListener('visibilitychange', () => { if (document.hidden) { reduceEvents(); writeLocation({ measurement: measure(), fresh: true }); flushLocation(); } decide({ type: 'visibility' }); cancelPending(); if (!document.hidden) { revealDirty ||= revealing.size > 0; windowDirty = true; armCap(); } schedule(); });
document.addEventListener('focusin', composerFocus);
document.addEventListener('focusout', composerFocus);
const previewModifiers = (event: MouseEvent | KeyboardEvent) => event.shiftKey && event.metaKey && !event.ctrlKey && !event.altKey;
const previewHover = (event: KeyboardEvent) => document.documentElement.classList.toggle('preview-modifiers', previewModifiers(event));
document.addEventListener('keyup', event => { previewHover(event); if (event.key === 'Control') { topicWalking = false; invalidateTopics(); } });
window.addEventListener('blur', () => { cancelTopicSend(); topicWalking = false; invalidateTopics(); decide({ type: 'focus' }); document.documentElement.classList.remove('preview-modifiers'); composerFocus(); });
document.addEventListener('selectionchange', () => {
  reportComposer();
  const next = pinnedRows();
  if (next?.from === selected?.from && next?.to === selected?.to) return;
  selected = next; windowDirty = true; schedule();
});
function transcriptSelected(selection: Selection | null) {
  return selection && !selection.isCollapsed && !element('prompt').contains(selection.anchorNode) && !element('prompt').contains(selection.focusNode) && (wholeSelection() || element('items').contains(selection.anchorNode) && element('items').contains(selection.focusNode));
}
function reportComposer() {
  if (!window.__koComposer) return;
  const selection = window.getSelection();
  window.__koComposer(state.view.type === 'job'
    ? { type: jobSelected(selection) ? 'prompt_quote' : 'prompt', record: state.view.record }
    : { type: transcriptSelected(selection) ? 'quote' : 'focus' });
}
function jobSelected(selection: Selection | null) {
  return selection && !selection.isCollapsed && element('jobv').contains(selection.anchorNode) && element('jobv').contains(selection.focusNode);
}
const selectionExcluded = 'button, time, .ko-option-set, .message-time, .ko-time, .ko-run-mark, .outcome, .post-name, .new-messages, .transcript-run>.ko-run-line';
function selectionMarkdown(root: Node): string {
  const render = (part: Node): string => {
    if (part.nodeType === 3 || !(part instanceof Element) || part.tagName === '#text') return part.textContent ?? '';
    const tag = part.tagName.toLowerCase();
    const children = Array.from(part.childNodes);
    const text = children.length ? children.map(render).reduce((text, next) => text.endsWith('\n') && next.startsWith('\n') ? text.replace(/\n+$/, '\n\n') + next.replace(/^\n+/, '') : text + next, '') : part.textContent ?? '';
    switch (tag) {
      case 'br': return '\n';
      case 'strong': case 'b': return text ? '**' + text + '**' : '';
      case 'em': case 'i': return text ? '*' + text + '*' : '';
      case 'del': return text ? '~~' + text + '~~' : '';
      case 'code': {
        const fence = '`'.repeat(Math.max(1, ...Array.from(text.matchAll(/`+/g), match => match[0].length + 1)));
        const pad = text.startsWith('`') || text.endsWith('`') || text.startsWith(' ') && text.endsWith(' ') ? ' ' : '';
        return fence + pad + text + pad + fence;
      }
      case 'pre': {
        const code = Array.from(part.children).find(child => child.tagName === 'CODE'), source = code?.textContent ?? part.textContent ?? '';
        if (part.classList.contains('ko-run-output')) return '\n\n' + source + '\n\n';
        const fence = '`'.repeat(Math.max(3, ...Array.from(source.matchAll(/`+/g), match => match[0].length + 1)));
        const language = code?.className.match(/(?:^|\s)language-([^\s]+)/)?.[1] ?? '';
        return '\n\n' + fence + language + '\n' + source.replace(/\n$/, '') + '\n' + fence + '\n\n';
      }
      case 'a': return '[' + text + '](' + (part.getAttribute('href') ?? '') + ')';
      case 'img': return part.getAttribute('alt') ?? '';
      case 'ul': case 'ol': return '\n\n' + Array.from(part.children).map((child, index) => {
        const prefix = tag === 'ol' ? String(Number(part.getAttribute('start') ?? 1) + index) + '. ' : '- ';
        return prefix + render(child).trim().replace(/\n/g, '\n' + ' '.repeat(prefix.length));
      }).join('\n') + '\n\n';
      case 'blockquote': return '\n\n' + text.trim().split('\n').map(line => '> ' + line).join('\n') + '\n\n';
      case 'hr': return '\n\n---\n\n';
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + text.trim() + '\n\n';
      case 'table': {
        const rows = Array.from(part.querySelectorAll('tr')).map(row => '| ' + Array.from(row.children).map(cell => render(cell).trim().replaceAll('|', '\\|')).join(' | ') + ' |');
        if (rows.length) rows.splice(1, 0, '| ' + Array.from(part.querySelectorAll('tr')[0].children).map(() => '---').join(' | ') + ' |');
        return '\n\n' + rows.join('\n') + '\n\n';
      }
      case 'p': case 'div': return text ? '\n\n' + text.trim() + '\n\n' : '';
      default: return text;
    }
  };
  return render(root).trim();
}
function selectedTranscript(selection: Selection) {
  const fragment = selection.getRangeAt(0).cloneContents();
  const host = document.createElement('div'); host.append(fragment);
  for (const child of host.querySelectorAll('*')) if (child.matches(selectionExcluded)) child.remove();
  for (const option of host.querySelectorAll('.ko-option')) option.replaceWith(...Array.from(option.childNodes));
  return { text: wholeSelection() ? transcriptText() : selectionMarkdown(host), html: host.innerHTML };
}
function quoteSelection() {
  const selection = window.getSelection();
  if (state.view.type === 'job') return window.ko ? { record: state.view.record, ...(selection && jobSelected(selection) ? { quote: selection.toString() } : {}) } : undefined;
  if (selection && !selection.isCollapsed && (activeBinding().host.contains(selection.anchorNode) || activeBinding().host.contains(selection.focusNode))) return;
  if (selection && transcriptSelected(selection)) {
    const text = selectedTranscript(selection).text;
    if (text) {
      const draft = activeBinding().editor.text();
      escaped = false;
      selection.removeAllRanges();
      activeBinding().editor.setText(draft + (draft && !draft.endsWith('\n\n') ? draft.endsWith('\n') ? '\n' : '\n\n' : '') + head(text).replace(/^> $/gm, '>'));
    }
  }
  activeBinding().editor.focus();
}
if (window.ko) window.__koQuoteSelection = quoteSelection;
document.addEventListener('copy', event => {
  const selection = getSelection();
  if (state.view.type === 'job' || !selection || !transcriptSelected(selection)) return;
  const content = selectedTranscript(selection);
  event.preventDefault();
  event.clipboardData?.setData('text/plain', content.text);
  event.clipboardData?.setData('text/html', content.html);
});
function stopRunning(): boolean {
  if (bashHere().some(item => item.phase === 'running')) { escaped = false; void stop(); return true; }
  if (state.working) { escaped = true; void stop(); return true; }
  return false;
}
document.addEventListener('keydown', event => {
  if (event.target instanceof HTMLElement && element('topics').contains(event.target) && isTextInput(event.target)) return;
  if (!event.defaultPrevented && event.key === 'Tab' && event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing && activeBinding().editor.hasFocus() && state.view.type === 'root' && 'topics' in state) {
    topicWalking = true; invalidateTopics(); renderTopics();
    const archived = new Set<string>(state.topics.filter(topic => topic.archived).map(topic => topic.id));
    const ids = topicsView.order().filter(id => !archived.has(id)), index = ids.indexOf(activeTopic() ?? 'all');
    event.preventDefault(); showTopic(ids[index < 0 ? event.shiftKey ? ids.length - 1 : 0 : (index + (event.shiftKey ? -1 : 1) + ids.length) % ids.length]); return;
  }
  if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && (event.key.toLowerCase() === 'c' || /[^\x00-\x7f]/.test(event.key) && event.code === 'KeyC')) { event.preventDefault(); if (state.view.type !== 'job' && !(state.dialogs.length) && !pickerModel && sessionPicker === 'closed' && !editing()) stopRunning(); return; }
  if (!window.ko && !event.defaultPrevented && !event.isComposing && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'o' && (/Mac|iPhone|iPad/.test(navigator.platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) {
    event.preventDefault(); quoteSelection(); return;
  }
  if (sessionsOpen() && !pickerModel) {
    if (!event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.altKey && !event.isComposing && event.key.length === 1 && !isTextInput(event.target)) { event.preventDefault(); activeBinding().editor.focus(); activeBinding().editor.insert(event.key); }
    return;
  }
  if (!isControl(event.target)) {
    const direction = ['ArrowUp', 'PageUp', 'Home'].includes(event.key) || event.key === ' ' && event.shiftKey ? 'up'
      : ['ArrowDown', 'PageDown', 'End', ' '].includes(event.key) ? 'down' : undefined;
    if (direction) decide({ type: 'input', direction });
  }
  previewHover(event); if (previewKey(event)) return; if (event.key === 'Escape' && (topicsView.closeMenu() || pathRow.closeMenu())) { event.preventDefault(); return; } if (state.view.type === 'job') return; if (!event.defaultPrevented && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !event.isComposing && event.key === 'g' && composerReceivesKeys() && !editing()) { event.preventDefault(); void openEditor(); return; } if (!event.defaultPrevented && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !event.isComposing && event.key === 'd' && composerReceivesKeys() && (activeBinding().editor.hasFocus() || !isControl(event.target)) && !pickerModel && sessionPicker === 'closed' && !activeBinding().editor.text()) { event.preventDefault(); quit(); return; } if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.isComposing || state.dialogs.length || pickerModel || sessionPicker !== 'closed') return; if (!event.shiftKey && !activeBinding().editor.composing() && composerReceivesKeys() && (activeBinding().editor.hasFocus() || !isControl(event.target))) {
    if (event.key === 'Enter') { event.preventDefault(); void send(activeBinding(), event.altKey ? 'follow_up' : 'prompt'); return; }
    if (event.altKey && event.key === 'ArrowUp') { event.preventDefault(); if (state.life.type === 'ready' && !editing() && !isSubmitting()) void takeBack().catch(reportError); return; }
  }
  if (event.key === 'Tab') { event.preventDefault(); if (!element('field').inert) { activateInput(); bottomEditor.focus(); } return; } if (composerReceivesKeys() && !event.altKey && event.key.length === 1 && !(event.key === ' ' && isControl(event.target)) && !isTextInput(event.target)) { event.preventDefault(); activeBinding().editor.focus(); activeBinding().editor.insert(event.key); return; } if (event.key === 'Enter' && hasFailed() && event.target === document.body) element('exited').querySelector('button')?.click(); if (event.key === 'Escape') { event.preventDefault(); if (editing()) return; if (stopRunning()) return; if (escaped) { activeBinding().editor.setText(''); } else { escaped = true; } } });
element('scroll').onscroll = () => {
  decide({ type: 'scroll' });
  const geo = geometry(), top = geo.top - geo.origin, half = geo.viewport / 2, total = ensureTable().starts[order.length];
  if (!mountedSpans.some(span => span.start <= Math.max(0, top - half) && span.end >= Math.min(total, top + geo.viewport + half))) { windowDirty = true; schedule(); }
  if (scrolling.mode.kind !== 'landing') transcriptHistory.fill();
};
element('scroll').addEventListener('wheel', event => {
  if (event.deltaY && Math.abs(event.deltaY) >= Math.abs(event.deltaX)) decide({ type: 'input', direction: event.deltaY < 0 ? 'up' : 'down' });
}, { passive: true });
let touchY = 0;
element('scroll').addEventListener('touchstart', event => { touchY = event.touches[0].clientY; }, { passive: true });
element('scroll').addEventListener('touchmove', event => {
  const y = event.touches[0].clientY;
  if (y !== touchY) decide({ type: 'input', direction: y > touchY ? 'up' : 'down' });
  touchY = y;
}, { passive: true });
const layoutObserver = new ResizeObserver(entries => probe ? probe.within('ResizeObserver', () => resized(entries)) : resized(entries));
function resized(entries: ResizeObserverEntry[]) {
  if (fontsReady && transcriptVisible() && (element('items').clientWidth !== measured.width || lineHeight() !== measured.lh)) invalidateExtents();
  for (const { target, borderBoxSize } of entries) {
    if (target === element('dock')) { dockResized(borderBoxSize[0].blockSize); positionPicker(); }
    if (target.classList.contains('ko-reply')) dirtyExtent(target);
  }
  if (lastMeasurement && (element('scroll').clientHeight !== lastMeasurement.viewport || element('scroll').clientWidth !== lastMeasurement.width)) decide({ type: 'resize' });
  decide({ type: 'layout', cause: 'layout' });
}
for (const id of ['scroll', 'items', 'jobv', 'dock']) layoutObserver.observe(element(id));
let runClock = Math.floor(Date.now() / 1000);
function clock() {
  job.tick();
  if (state.view.type !== 'job') for (const item of bashHere()) pendingBash.get(item.id)?.update(item, undefined);
  if (liveMarks.size) schedule();
  setTimeout(clock, 1000 - Date.now() % 1000);
}
setTimeout(clock, 1000 - Date.now() % 1000);
window.addEventListener('resize', positionPicker);
window.addEventListener('resize', resizeTopics);
let fontGeneration = 0;
let fontKey = '';
function readyFonts() {
  const style = getComputedStyle(element('items'));
  const key = [style.fontFamily, style.fontSize, ...['--ko-font-family', '--ko-font-size', '--prose'].map(name => style.getPropertyValue(name))].join(':');
  if (key === fontKey) return;
  const generation = ++fontGeneration;
  fontKey = key; fontsReady = false; cancelPending(); resizeTopics();
  void document.fonts.ready.then(() => {
    if (generation !== fontGeneration) return;
    fontsReady = true; invalidateExtents(); schedule();
  });
}
window.addEventListener('ko-theme', readyFonts);
readyFonts();
refreshComposer(); focusComposer(); void connect();
