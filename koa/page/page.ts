import './page.css';
import { mountDock, type Dock } from './dock.tsx';
import { mountQuestion } from './question.tsx';
import { mountExit } from './exit.tsx';
import { mountPath } from './path.tsx';
import { mountTopics } from './topics.tsx';
import { mountTopicSwipe } from './topic-swipe.ts';
import { mountPicker, type Picker, type Choice } from './picker.tsx';
import { mountSessions, type Sessions } from './sessions.tsx';
import { marked } from './session-match.ts';
import { listKey } from '../../webview/ui/list-key.ts';
import { update } from './annotations.ts';
import { head } from './answers.ts';
import { composer } from './composer.ts';
import { mountAttachments, attachmentState, attachmentFiles, attachmentBusy, isAttachmentFiles, type AttachmentState, type EditorPlace } from './attach.ts';
import { closeLightbox, preview, previewKey } from './preview.ts';
import { callSignal, refusal } from './call.ts';
import { TransportError, url } from '../../webview/app/client.ts';
import { jobLog, pathPreview } from '../koa-files.ts';
import { calls } from '../koa-calls.ts';

import { sessionOf } from '../koa-records.ts';
import { events, feed } from '../koa-events.ts';
import { bashCommand } from '../prompt.ts';
import { displayPath } from '../path-token.ts';
import { sourceKey } from '../row-wire.ts';
import { createJobPage } from './job.ts';
import { install } from './metrics.ts';
import { ATTACHMENT_LIMITS } from '../koa-records.ts';
import type { Attachment, State, RootState, MovedTurn, RowFeedRecord, RowRecord, QueuedPrompt, PageRecord, MetricsMode, MetricsSample, Stages, PromptMode, SessionRow, SessionScope } from '../koa-records.ts';
import { newTopicId, sameRootSelection, parseTopicId, parseRootSelection, type RootSelection, type TopicId } from '../records.ts';
import { createTopicOrder, localDay, type TopicRow } from '../../webview/ui/topic-row.ts';
import { createTopics, resolveSelection, topicKids } from './topics.ts';
import { ANCHOR_PAGES, createTranscriptHistory } from './transcript-history.ts';
import { applyPage, applyRows, beginPage, cancelPage, createRowModel, workOf, type RowModel } from '../row-client.ts';
import { rowScopeKey } from '../row-wire.ts';
import { sendIds, type Row } from './transcript/view.ts';
import { element, firstTextBox, node, setText } from './transcript/dom.ts';
import { timestamp } from './transcript/row-text.ts';
import { createTranscript } from './transcript/engine.ts';
import { rescopeImages } from './transcript/row-run.ts';
import { mountWork } from './work-view.tsx';
import type { WorkLine } from './work.ts';
import { createFind } from './transcript/find.ts';
import { createCopy } from './transcript/copy.ts';
import { isUnread, markSent, readTimes, seenReport } from './transcript/unread.ts';
import { findMark, parseAnchor, scopeKey, type Anchor, type Room, type Scope, type ScrollMemory } from './transcript/scroll.ts';
import type { Done, InboxTopic } from '../rows.ts';
import { replyKey, userKey } from '../row-wire.ts';
const activeTopic = () => { const selection = topics.shown(); return state.view.type === 'root' && selection.type === 'topic' ? selection.topic : undefined; };
type DraftTarget = { type: 'new' } | { type: 'topic'; topic: TopicId } | { type: 'agent'; view: string };
const bottomTarget = (): DraftTarget => { const topic = activeTopic(); return state.view.type !== 'root' ? { type: 'agent', view: state.view.id } : topic ? { type: 'topic', topic } : { type: 'new' }; };
const inputTarget = (): DraftTarget => focusedReply ? { type: 'topic', topic: focusedReply.topic } : bottomTarget();
const draftKey = (target: DraftTarget, view = state.view.id, session = state.sessionId) => JSON.stringify([session ?? null, target.type === 'agent' ? target.view : view]) + '\n' + (target.type === 'topic' ? target.topic : target.type);
const keyTopic = (key: string) => { const target = drafts.get(key)?.scope.target; return target?.type === 'topic' ? target.topic : undefined; };
const bashHere = () => state.bash.filter(card => state.view.type !== 'root' || topics.shown().type === 'all' && 'topics' in state && state.topics.some(topic => topic.id === card.topic && !topic.archived) || card.topic === activeTopic());

declare global {
  interface Window {
    composer: Pick<ReturnType<typeof composer>, 'text' | 'setText' | 'focus'>;
    koaFocused?: boolean;
    __koFind?: (query: string, backwards: boolean) => Promise<{ index: number; count: number; loading: boolean } | { cancelled: true } | null>;
    __koFindCancel?: () => void;
    __koSelect?: (id: string) => void;
    __koQuoteSelection?: () => { record: string; quote?: string } | undefined;
    __koComposer?: (state: { type: 'focus' | 'quote' } | { type: 'prompt' | 'prompt_quote'; record: string }) => void;
    koaMetrics?: { flush(): Promise<void>; timeHistory(): Promise<number[]>; readonly after: number; readonly count: number };
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
type EditorTarget = { opener: string; key: string; start: number; text: string; combined: boolean; pane?: string };
// A prompt whose send failed without an answer of koa, which can have it: the same text and files go again with the same id, so koa does not run it twice.
type Resend = { sendId: string; topic?: TopicId; files: string[]; lifetime?: string };
type DraftData = { text: string; selection: { anchor: number; head: number }; revision: number; attachments: Attachment[]; resend?: Resend };
type DraftScope = { session: string | undefined; view: string; target: DraftTarget };
type DraftRecord = Omit<DraftData, 'attachments'> & { scope: DraftScope; attachments: AttachmentState };
type PageMemory = { scroll: ScrollMemory; topics: [sessionId: string, selection: RootSelection][] };
const stored: unknown = history.state;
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
let localTopicPaint = false;
let restoringChild = false;
try { queryAnchor = parseAnchor(JSON.parse(query.get('at') ?? 'null')); } catch {}
const pageMemory = (stored: unknown): stored is PageMemory => isRecord(stored) && isRecord(stored.scroll) && Array.isArray(stored.scroll.positions) && stored.scroll.positions.every(saved => {
  if (!isRecord(saved) || !isRecord(saved.scope) || typeof saved.scope.view !== 'string' || (saved.scope.type !== 'view' && (saved.scope.type !== 'root' || !isRecord(saved.scope.selection) || saved.scope.selection.type !== 'all' && (saved.scope.selection.type !== 'topic' || !parseTopicId(saved.scope.selection.topic)))) || saved.scope.sessionId !== undefined && typeof saved.scope.sessionId !== 'string' || saved.epoch !== undefined && typeof saved.epoch !== 'string') return false;
  if (saved.room !== undefined && (!isRecord(saved.room) || typeof saved.room.sendId !== 'string'
    || !Number.isSafeInteger(saved.room.after))) return false;
  return !('anchor' in saved) || parseAnchor(saved.anchor) !== undefined;
}) && Array.isArray(stored.topics) && stored.topics.every(entry => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && isRecord(entry[1]) && (entry[1].type === 'all' || entry[1].type === 'topic' && parseTopicId(entry[1].topic) !== undefined));
const memory = pageMemory(stored) ? stored : undefined;
if (memory?.scroll.again) try { history.replaceState({ ...memory, scroll: { positions: memory.scroll.positions } }, ''); } catch {}
const draftPrefix = 'koa.drafts.', draftExpiry = 30 * 24 * 60 * 60 * 1000;
let uploadLifetime: string | undefined;
const drafts = new Map<string, DraftRecord>(), restoreStoredDrafts = new Set<string>();
const pendingUploads = new Map<string, { lifetime: string | undefined; files: Map<string, readonly Attachment[]> }>();
const isDraftData = (value: unknown): value is DraftData => isRecord(value) && typeof value.text === 'string' && Number.isSafeInteger(value.revision) && isRecord(value.selection) && Number.isSafeInteger(value.selection.anchor) && Number.isSafeInteger(value.selection.head) && isAttachmentFiles(value.attachments);
function isEditorTarget(value: unknown): value is EditorTarget {
  return isRecord(value) && typeof value.opener === 'string' && value.opener.length > 0 && typeof value.key === 'string'
    && typeof value.start === 'number' && Number.isSafeInteger(value.start) && value.start >= 0 && typeof value.text === 'string'
    && typeof value.combined === 'boolean' && (value.pane === undefined || typeof value.pane === 'string');
}
function parseResend(value: unknown): Resend | undefined {
  if (!isRecord(value) || typeof value.sendId !== 'string' || !Array.isArray(value.files) || !value.files.every(file => typeof file === 'string')) return;
  const topic = parseTopicId(value.topic);
  return { sendId: value.sendId, files: value.files, ...(topic && { topic }), ...(typeof value.lifetime === 'string' && { lifetime: value.lifetime }) };
}
function readStoredDrafts(key: string) {
  const entries = new Map<string, DraftData>();
  let value: unknown;
  try { value = JSON.parse(localStorage.getItem(key) ?? 'null'); } catch {}
  if (!isRecord(value) || typeof value.seen !== 'number' || !Number.isFinite(value.seen) || !Array.isArray(value.entries)) return { seen: -Infinity, entries, editorTarget: undefined, dirty: true, lifetime: undefined };
  const lifetime = typeof value.uploadLifetime === 'string' ? value.uploadLifetime : undefined;
  const session = key.slice(draftPrefix.length), uploads = uploadLifetime === undefined || lifetime === uploadLifetime;
  const editorTarget = isEditorTarget(value.editorTarget) && decodeDraftKey(value.editorTarget.key)?.session === session ? value.editorTarget : undefined;
  let dirty = value.editorTarget !== editorTarget;
  for (const entry of value.entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') { dirty = true; continue; }
    const [key, data] = entry;
    if (decodeDraftKey(key)?.session !== session || !isDraftData(data)) { dirty = true; continue; }
    const text = data.text.replace(/\r\n?/g, '\n'), attachments = uploads ? data.attachments : [];
    const clamp = (offset: number) => Math.max(0, Math.min(text.length, offset));
    const anchor = clamp(data.selection.anchor), head = clamp(data.selection.head);
    if (text !== data.text || anchor !== data.selection.anchor || head !== data.selection.head || attachments.length !== data.attachments.length) dirty = true;
    const resend = parseResend(data.resend);
    if (text || attachments.length) entries.set(key, { text, selection: { anchor, head }, revision: data.revision, attachments, ...(resend && { resend }) });
    else dirty = true;
  }
  return { seen: value.seen, entries, editorTarget, dirty, lifetime };
}
function writeStoredDrafts(key: string, entries: Map<string, DraftData>, seen: number, editorTarget: EditorTarget | undefined, lifetime = uploadLifetime) {
  if (entries.size || editorTarget) try {
    localStorage.setItem(key, JSON.stringify({ seen, uploadLifetime: lifetime, entries: [...entries], editorTarget }));
    return;
  } catch {}
  try { localStorage.removeItem(key); } catch {}
}
function persistDrafts(session: string | undefined, ...changed: string[]) {
  if (session === undefined) return;
  const key = draftPrefix + session, { entries, editorTarget, lifetime } = readStoredDrafts(key);
  for (const id of changed) {
    const draft = drafts.get(id), attachments = draft ? uploadLifetime === undefined ? entries.get(id)?.attachments ?? [] : attachmentFiles(draft.attachments) : [];
    if (draft && (draft.text || attachments.length)) entries.set(id, { text: draft.text, selection: draft.selection, revision: draft.revision, attachments, ...(draft.resend && { resend: draft.resend }) });
    else entries.delete(id);
  }
  writeStoredDrafts(key, entries, Date.now(), editorTarget, uploadLifetime ?? lifetime);
}
function storeEditorTarget(session: string | undefined, opener: string, target?: EditorTarget) {
  if (session === undefined) return;
  const key = draftPrefix + session, { entries, editorTarget, lifetime } = readStoredDrafts(key);
  if (target || editorTarget?.opener === opener) writeStoredDrafts(key, entries, Date.now(), target, uploadLifetime ?? lifetime);
}
try {
  const cutoff = Date.now() - draftExpiry, saved: ({ key: string } & ReturnType<typeof readStoredDrafts>)[] = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (key?.startsWith(draftPrefix)) saved.push({ key, ...readStoredDrafts(key) });
  }
  saved.sort((a, b) => b.seen - a.seen).forEach(({ key, seen, entries, editorTarget, dirty, lifetime }, index) => {
    if (seen < cutoff || index >= 50) {
      writeStoredDrafts(key, new Map(), seen, undefined, lifetime);
      return;
    }
    const session = key.slice(draftPrefix.length), files = new Map<string, readonly Attachment[]>();
    for (const [id, data] of entries) {
      const scope = decodeDraftKey(id);
      if (!scope) continue;
      drafts.set(id, { ...data, scope, attachments: attachmentState(() => persistDrafts(session, id)) });
      restoreStoredDrafts.add(session);
      if (data.attachments.length) files.set(id, data.attachments);
    }
    if (files.size) pendingUploads.set(session, { lifetime, files });
    if (editorTarget) { draftRecord(editorTarget.key); restoreStoredDrafts.add(session); }
    if (dirty || !entries.size) writeStoredDrafts(key, entries, seen, editorTarget, lifetime);
  });
} catch {}
function restoreUploads(lifetime: string) {
  uploadLifetime = lifetime;
  let restored = false;
  for (const [session, pending] of pendingUploads) {
    if (pending.lifetime === lifetime) {
      for (const [id, files] of pending.files) {
        const saved = drafts.get(id);
        if (!saved) continue;
        saved.attachments = attachmentState(() => persistDrafts(session, id), files);
        restored = true;
      }
    } else {
      const key = draftPrefix + session, { seen, entries, editorTarget, dirty } = readStoredDrafts(key);
      if (dirty) writeStoredDrafts(key, entries, seen, editorTarget);
    }
  }
  pendingUploads.clear();
  if (restored) { draft.view(draftKey(inputTarget())); refreshComposer(); }
}
function draftRecord(key: string): DraftRecord {
  let value = drafts.get(key);
  if (!value) {
    const scope = decodeDraftKey(key);
    if (!scope) throw Error('Invalid draft key');
    value = { scope, text: '', selection: { anchor: 0, head: 0 }, revision: 0, attachments: attachmentState(() => persistDrafts(scope.session, key)) }; drafts.set(key, value);
  }
  return value;
}
function writeDraft(key: string, text: string, selection = { anchor: text.length, head: text.length }) {
  const value = draftRecord(key);
  if (value.text === text && value.selection.anchor === selection.anchor && value.selection.head === selection.head) return;
  if (value.text !== text) { value.revision++; delete value.resend; }
  value.text = text; value.selection = selection;
  persistDrafts(value.scope.session, key);
}
const draftText = (key: string) => drafts.get(key)?.text;

const pathWarnings = new Map<number, string>();
let pathWarningEpoch = 0;
let widgetRoot: (RootState & { aliases: ReadonlyMap<TopicId, TopicId> }) | undefined;
function setWidgetRoot(root: RootState) {
  // The rows can show before koa takes a read mark, so the marks of that time go out at 'ready'.
  if (root.life.type === 'ready' && widgetRoot?.life.type !== 'ready') schedule();
  return widgetRoot = { ...root, aliases: new Map(root.merged) };
}
const listings = (root?: RootState) => JSON.stringify(root?.topics.map(topic => [topic.id, topic.archived]) ?? []);
const labels = (root?: RootState) => JSON.stringify(root?.topics.map(topic => [topic.id, topic.name, topic.colour]) ?? []);
let state: State = { jobs: [], topics: [], merged: [], pathEditor: false, view: { id: '', path: [], type: 'root' }, agents: [], bash: [], compaction: 'idle', life: { type: 'starting' }, aborted: false, name: '', levels: [], cwd: '', home: '', statuses: {}, queue: { steering: [], followUp: [] }, dialogs: [] };
const topics = createTopics({ changed: () => schedule() });
type Reset = Extract<RowRecord, { type: 'reset' }>;
type BufferedRecord = Exclude<RowFeedRecord, { type: 'hello' | 'reload' | 'view_gone' | 'flush' }>;
type Switching = { stream: Stream; state?: State; snapshot?: Reset | Extract<PageRecord, { type: 'job-reset' }>; records: BufferedRecord[]; prepared?: AbortController | { model?: RowModel; rowsRead: number } };
let switching: Switching | undefined;
const liveTopics = (value: State) => new Set('topics' in value ? value.topics.filter(topic => !topic.archived).map(topic => topic.id) : []);
const currentScope = (): Scope => ({ view: state.view.id, sessionId: state.sessionId, ...(state.view.type === 'root' ? { type: 'root', selection: topics.shown() } as const : { type: 'view' } as const) });
function topicLabel(id: TopicId) {
  const resolved = topics.resolveTopic(state.sessionId, id);
  return 'topics' in state ? state.topics.find(topic => topic.id === resolved)?.name : undefined;
}
function topicName(id: TopicId) { return topicLabel(id) ?? 'New topic'; }
let coloured: RootState['topics'] | undefined, colours = new Map<TopicId, number>();
function topicColour(id: TopicId | undefined) {
  const rows = 'topics' in state ? state.topics : undefined;
  if (rows !== coloured) { coloured = rows; colours = new Map(rows?.map(row => [row.id, row.colour])); }
  return String(id && rows ? colours.get(id) ?? 'new' : 0);
}
let latestShown: { unread: number } | undefined, locationPending = true, topicLocationPending = false;
let today = new Date(localDay(new Date().getTime()));
const attended = () => window.koaFocused ?? (document.hasFocus() && document.visibilityState === 'visible');
const transcript = createTranscript({
  today: () => today,
  state: () => state, editor(key) {
    if (composerBlocked() || sessionsOpen()) return;
    if (!allTopics()) return activeBinding().editor;
    const topic = answerTopic(key);
    if (!topic) return;
    const reply = transcript.view.rows[transcript.view.index.get(replyKey(topic)) ?? -1];
    if (reply?.kind !== 'reply') return;
    activateInput(reply);
    const at = transcript.view.index.get(reply.key), last = transcript.last;
    if (at !== undefined && last) {
      const top = transcript.layout.tops[at] + last.origin;
      if (top < last.top || top + transcript.layout.heights[at] > last.top + last.viewport) {
        transcript.navigate({ key: reply.key, offset: last.viewport / 3 }, 'anchor');
        transcript.frame();
      }
    }
    if (!transcript.rowEl(reply.key)) transcript.frame();
    return inline;
  }, epoch: () => transcript.epoch, topicName, topicColour, showTopic: topic => showTopic(topic),
  topicArchive(id) {
    const row = topicsView.row(id);
    return row?.type === 'listed' ? { archived: row.archived } : undefined;
  },
  archiveTopic(id, archived, keyboard) { archiveThread(id, archived, keyboard); },
  markTopicRead,
  openInboxTopics(word) { topicsView.openInbox(word); },
  async openPath(code, seq, attachment) {
    const origin = state.view.id, sessionId = state.sessionId, generation = pathWarningEpoch;
    try {
      const result = await calls.editorPath({ sessionId, view: origin, ...(attachment ? { type: 'attachment', attachment } as const : { type: 'text', text: code.textContent ?? '' } as const) }, callSignal());
      if (state.view.id !== origin || state.sessionId !== sessionId || generation !== pathWarningEpoch) return;
      if (result.type === 'opened') window.ko?.focus?.(result.pane);
      else if (result.type === 'preview') preview(url(pathPreview, { sessionId, view: origin }, result.token), code, 'file', composerFocus);
      else { pathWarnings.set(seq, result.text); transcript.refresh(); }
    } catch (error) { reportError(error); }
  },
  openJob: viewTo,
  preview: (url, label, kind, name, bytes) => preview(url, label, kind, composerFocus, name, bytes),
  previewFile, unqueue, reply: renderReply, warning: seq => pathWarnings.get(seq), card: id => state.bash.find((card): card is Done => card.id === id && card.phase === 'completed'),
  scope: currentScope,
  rowScope: projectionScope,
  history: { get pending() { return transcriptHistory.pending; }, get older() { return transcriptHistory.older; }, unloaded: seq => transcriptHistory.unloaded(seq), fill: () => { if (state.sessionId) transcriptHistory.fill(); }, anchor: generation => transcriptHistory.anchor(generation) },
  job: { rows: () => job.rows(), start: () => job.start(), earlier: () => job.earlier() },
  settled: () => !switching && state.life.type !== 'switching' && (state.view.type === 'job' || !!transcript.epoch),
  attended,
  dock: () => dockHeight,
  sendEdge: () => (document.querySelector('.koa-chips:has(.koa-chip-work,.koa-chip-latest)') ?? element('dock')).getBoundingClientRect().top,
  heldSend: () => heldSendId(),
  latest(show, count) { latestShown = show ? { unread: count } : undefined; renderDock(dockModel()); },
  moved() { element('topics').classList.toggle('ko-topics-scrolled', element('scroll').scrollTop > 0); locationPending = true; },
  unread() { unreadDirty = true; },
  prepare() {
    holdTopics();
    if (localTopicPaint) {
      localTopicPaint = false;
      element('topics').classList.remove('ko-topics-scrolled');
      refreshComposer(); dialogs(); reportComposer();
      topicsView.closeMenu();
    }
    element('older').hidden = !transcriptHistory.more; renderTopics();
  },
  presentationReady: () => !restoringChild,
  applyDockResize,
  rendered: afterFrame,
  markLost: returnToComposer, clearMainMark,
}, memory?.scroll);
function schedule() { transcript.schedule(); }
function rendered() { return transcript.rendered(); }
function afterFrame() {
  if (state.view.type === 'job') holdTopics();
  updateAnswers();
  const agent = topicsForm === 'narrow' && inboxTitle.querySelector('.ko-agent-title');
  if (agent) agent.classList.toggle('ko-agent-stuck', agent.getBoundingClientRect().bottom > (parseFloat(getComputedStyle(element('gauge')).top) || 0));
  topicsView.placeInboxMarks(element('items').querySelector('.ko-topic-stuck .ko-topic-group'));
  const settled = transcript.scroll.mode.kind !== 'landing';
  if (!switching && element('transcript').style.visibility !== 'hidden' && (topicLocationPending || locationPending && settled)) {
    topicLocationPending = false;
    if (settled) locationPending = false;
    writeLocation(settled);
  }
  const workTopic = transcript.work?.topic;
  if (unreadDirty || paintedWorkTopic !== workTopic) { topicsDirty = true; unreadDirty = false; }
  renderTopics();
  if (archiveFocus) {
    transcript.rowEl(archiveFocus)?.querySelector<HTMLElement>('.ko-title-act')?.focus({ preventScroll: true });
    archiveFocus = undefined;
  }
  reportSeen();
  renderWork();
  for (const waiter of metrics?.waiting.splice(0) ?? []) waiter();
}
function previewFile(label: HTMLElement, source: () => string) {
  label.classList.add('preview-file');
  let press: { x: number; y: number } | undefined;
  label.onmousedown = event => { press = undefined; if (event.button === 0 && previewModifiers(event)) { event.preventDefault(); press = { x: event.clientX, y: event.clientY }; } };
  label.onclick = event => { const start = press; press = undefined; if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 3) { event.preventDefault(); event.stopPropagation(); preview(source(), label, 'file', composerFocus); } };
}
let selected: [string, string] | undefined;
const finder = createFind(transcript, { cwd: () => displayPath(state.cwd, state.home), topicName, job: () => state.view.type === 'job', history: { get more() { return transcriptHistory.more; }, get stopped() { return transcriptHistory.stopped; }, get pending() { return transcriptHistory.pending; }, get covered() { return transcriptHistory.covered; }, earlier: () => transcriptHistory.earlier() } });
const copier = createCopy(transcript, { items: () => element('items'), prompt: () => element('prompt'), text: () => finder.text() });
let nativeSelection: { type: 'waiting'; id?: string } | { type: 'pending'; id: string; session: string } | { type: 'ready' } | { type: 'reporting'; after: 'hold' | 'switch' } = { type: 'waiting' };
if (window.ko) {
  nativeSelection.id = window.ko.initialRecord;
  window.__koFind = (query, backwards) => finder.find(query, backwards);
  window.__koFindCancel = () => finder.cancel();
  window.__koSelect = id => {
    if (nativeSelection.type === 'waiting') { nativeSelection.id = id; return; }
    selectRecord(id);
    if (widgetRoot?.sessionId && !listed(id, widgetRoot)) {
      nativeSelection = { type: 'pending', id, session: widgetRoot.sessionId };
    }
  };
}
function rescope() {
  transcript.scope(currentScope());
  transcriptHistory.update(); transcriptHistory.ensure();
  finder.reset(); selected = undefined;
  invalidateTopics();
}
let dockHeight = 0;
let dialogId: string | undefined;
const submissions = new Map<string, { sessionId: string | undefined; submitting: Set<string>; takingBack: Map<string, Promise<void>>; deferred: Map<string, TopicId | undefined>; editorId?: string; editorTarget?: EditorTarget }>();
function pendingSubmissions() {
  let owner = submissions.get(state.view.id);
  if (!owner || owner.sessionId !== state.sessionId) {
    const editorTarget = state.sessionId === undefined ? undefined : readStoredDrafts(draftPrefix + state.sessionId).editorTarget;
    owner = { sessionId: state.sessionId, submitting: new Set(), takingBack: new Map(), deferred: new Map(),
      editorTarget: editorTarget && decodeDraftKey(editorTarget.key)?.view === state.view.id ? editorTarget : undefined };
    submissions.set(state.view.id, owner);
  }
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
let shownExit: number | undefined;
const transcriptHistory = createTranscriptHistory({
  model: () => transcript.model, binding: () => sessionOf(state),
  scope: () => {
    const topic = activeTopic();
    return state.view.type === 'job' ? undefined : state.view.type !== 'root' ? { type: 'agent' } : topic ? { type: 'topic', topic } : undefined;
  },
  page: (request, signal) => calls.rows(request, callSignal(signal)),
  viewport: () => element('scroll'),
  rendered: () => rendered(), error: reportError,
  changed: schedule, failed: generation => transcript.input({ type: 'load-failed', generation }),
});
let editorOpening = false;
const questionHost = node('div'); questionHost.id = 'dialogs';
const workHost = node('div'); workHost.id = 'work';
const work = mountWork(workHost);
const dockView = () => JSON.stringify([state.sessionId, state.view.id, topics.shown()]);
const dockChips = () => !allTopics() && state.view.type !== 'job' && !sessionsOpen();
let workKey: unknown[] = [];
function renderWork() {
  const view = dockView();
  if (!dockChips() || state.dialogs.length || sessionPicker === 'confirm' || hasFailed()) { workKey = []; work.render(undefined, view); return; }
  const turn = state.turn, open = turn ? transcript.work : undefined;
  const compacting = turn && state.compaction === 'running' && ('topics' in turn && Array.isArray(turn.topics) && !turn.topics.length && !!open
    || state.view.type === 'subagent' && open?.steps.some(step => step.key === sourceKey({ kind: 'item', seq: turn.from }) && step.state.type === 'live'));
  const key = [open, state, view, compacting];
  if (key.length === workKey.length && key.every((value, index) => value === workKey[index])) return;
  workKey = key;
  const running = state.bash.filter(card => card.phase !== 'completed');
  if (!state.turn && !running.length) { work.render(undefined, view); return; }
  const commandTopic = running[0]?.topic;
  const ids = state.view.type === 'root' && 'topics' in state ? state.turn ? state.turn.topics : commandTopic ? [commandTopic] : [] : [];
  const timing = { since: state.turn?.since ?? Math.min(...running.map(card => card.started)), steps() {
    const steps: ReturnType<WorkLine['steps']>[number][] = (open?.steps ?? []).map(work => {
      const post = work.post;
      if (!post) return work;
      const id = post.type === 'name' ? parseTopicId(post.name) : post.topic;
      return { ...work, summary: (id && topicLabel(id)) ?? work.summary };
    });
    for (const card of running) steps.push({ key: 'bash:' + card.id, start: card.started, name: '!', summary: card.command.split('\n')[0], state: { type: 'live' } });
    return steps.sort((a, b) => a.start - b.start);
  } };
  work.render(compacting ? { type: 'compaction', ...timing } : { type: state.turn ? 'turn' : 'command', topics: ids.map(id => ({ id, name: topicName(id), colour: topicColour(id) })), ...timing }, view);
}
const exitHost = node('div'); exitHost.id = 'exited'; exitHost.hidden = true;
const fieldHost = node('div', undefined, 'ko-draft'); fieldHost.id = 'field';
const attachmentHost = node('div', undefined, 'chips'); attachmentHost.id = 'attachments'; attachmentHost.hidden = true;
const promptHost = node('div'); promptHost.id = 'prompt'; fieldHost.append(promptHost);
type ReplyTarget = { key: string; topic: TopicId };
let focusedReply: ReplyTarget | undefined;
const sameReply = (reply?: ReplyTarget) => focusedReply?.key === reply?.key && focusedReply?.topic === reply?.topic;
const draft = mountAttachments(refreshComposer, () => composerBlocked() && !typingAhead() ? 'editing' : activeBinding().editor.bash() ? 'command' : undefined, key => draftRecord(key ?? draftKey(inputTarget())).attachments, (event, focus) => {
  const target = event.target;
  if (target instanceof Element) {
    const key = target.closest('.ko-reply')?.parentElement?.dataset.key;
    const row = key === undefined ? undefined : transcript.view.rows[transcript.view.index.get(key) ?? -1];
    if (row?.kind === 'reply') {
      if (focus && !composerBlocked()) { activateInput({ key: row.key, topic: row.topic }); inline.focus(); }
      return { type: 'reply', key: row.key };
    }
    if (element('dock').contains(target)) {
      if (focus && !composerBlocked()) { activateInput(); bottomEditor.focus(); }
      return { type: 'dock' };
    }
  }
  return focusedReply ? { type: 'reply', key: focusedReply.key } : { type: 'dock' };
});
function leave(token?: string) { if (token) void calls.leave({ token }, callSignal()).catch(() => {}); }
function quit() { if (!draft.count && !draft.busy) void calls.quit(sessionOf(state), callSignal()).then(({ token }) => leave(token)).catch(reportError); }
let switchingInput = false;
async function loadPromptHistory(topic = activeTopic()) {
  const scope = topic && !topics.provisional(topic) ? topic : 'all';
  return (await calls.history({ ...sessionOf(state), ...(state.view.type === 'root' ? { topic: scope } : {}) }, callSignal())).entries;
}
const bottomEditor = composer(promptHost, {
  loadHistory: loadPromptHistory,
  drop: event => refuseTopicDrop(event) || draft.drop(event), dragover: refuseTopicDrop, paste: draft.paste,
  input() { if (!switchingInput && !focusedReply) saveBottomDraft(); refreshSessions(); refreshComposer(); },
  send(mode) { void send(activeBinding(), mode); },
  focus() { activateInput(); },
  tab: focusTopics,
  leave: () => leaveDraft(),
});
type EditorBinding = { session: string | undefined; view: string; target: DraftTarget; place: EditorPlace; editor: ReturnType<typeof composer>; host: HTMLElement; draft: DraftRecord };
const activeBinding = (): EditorBinding => {
  const target = inputTarget();
  return { session: state.sessionId, view: state.view.id, target, place: focusedReply ? { type: 'reply', key: focusedReply.key } : { type: 'dock' },
    editor: focusedReply ? inline : bottomEditor, host: focusedReply ? inlineHost : fieldHost, draft: draftRecord(draftKey(target)) };
};
window.composer = bottomEditor;
const inlineHost = node('div', undefined, 'ko-draft');
const inline = composer(inlineHost, {
  loadHistory: () => loadPromptHistory(focusedReply?.topic),
  input() { if (switchingInput || !focusedReply) return; if (!sessionSearching) writeDraft(draftKey(inputTarget()), inline.text(), inline.selection()); refreshComposer(); },
  send(mode) { void send(activeBinding(), mode); },
  drop: event => draft.drop(event), dragover: refuseTopicDrop, paste: draft.paste,
  tab: focusTopics,
  leave: () => !!focusedReply && leaveDraft(focusedReply.key),
  blur() { void Promise.resolve().then(() => { if (focusedReply && !inline.hasFocus()) activateInput(); }); },
}, 'inline');
inline.readonly(true);
function leaveDraft(reply?: string) {
  if (topicsView.closeMenu() || pathRow.closeMenu()) return true;
  if (composerBlocked() || pickerModel || sessionPicker !== 'closed' || document.querySelector('.lightbox')) return false;
  if (reply === undefined) return focusMainRow();
  if (!transcript.setMark({ key: reply })) return false;
  activateInput();
  return true;
}
function activateInput(reply?: ReplyTarget) {
  if (switchingInput || sessionSearching || sameReply(reply)) return;
  switchingInput = true;
  if (!sessionSearching) writeDraft(draftKey(inputTarget()), activeBinding().editor.text(), activeBinding().editor.selection());
  focusedReply = reply;
  transcript.focusReply(reply?.key);
  draft.view(draftKey(inputTarget()));
  const data = draftRecord(draftKey(inputTarget()));
  inline.readonly(!reply);
  if (reply) inline.setText(data.text, data.selection); else { inline.setText(''); bottomEditor.setText(data.text, data.selection); }
  switchingInput = false;
  refreshComposer();
}
function syncReplies() {
  if (switchingInput) return;
  inline.readonly(composerBlocked() || !focusedReply);
  inline.placeholder('Reply');
  for (const [key, { view }] of transcript.mounted) {
    const row = transcript.view.rows[transcript.view.index.get(key) ?? -1];
    if (row?.kind === 'reply') renderReply(view.el, row);
  }
}
function renderReply(el: HTMLElement, row: Extract<Row, { kind: 'reply' }>) {
  let view = el.querySelector<HTMLElement>('.ko-reply');
  if (!view) {
    el.setAttribute('role', 'group');
    view = node('div', undefined, 'ko-reply');
    const host = node('div', undefined, 'ko-draft'), text = node('div', undefined, 'ko-reply-text');
    text.append(node('div', undefined, 'ko-reply-rest'));
    host.append(node('div', undefined, 'chips'), text);
    view.append(host); el.append(view);
  }
  view.inert = composerBlocked();
  const hover = !view.inert && draft.hover?.type === 'reply' && draft.hover.key === row.key;
  view.classList.toggle('ko-reply-drop', hover);
  view.classList.toggle('ko-band-tint-accent', hover);
  view.onmousedown = event => {
    event.preventDefault();
    if (event.target instanceof Element && event.target.closest('button')) return;
    activateInput({ key: row.key, topic: row.topic });
    inline.focus();
  };
  const focused = sameReply(row);
  const data = drafts.get(draftKey({ type: 'topic', topic: row.topic }));
  const text = data?.text ?? '', command = focused ? !!inline.bash() : !!bashCommand(text);
  const chips = view.querySelector<HTMLElement>('.chips'), field = view.querySelector<HTMLElement>('.ko-reply-text'), rest = view.querySelector<HTMLElement>('.ko-reply-rest');
  if (!chips || !field || !rest) return;
  draft.layout(chips, data?.attachments, command);
  rest.hidden = focused;
  rest.textContent = text || 'Reply';
  rest.classList.toggle('ko-reply-empty', !text);
  if (focused) {
    if (inlineHost.parentNode !== field) field.append(inlineHost);
  } else if (inlineHost.parentNode === field) inlineHost.remove();
}
let reloading = false;
const composerBlocked = () => reloading || !!state.edit || state.life.type !== 'ready' || state.dialogs.length > 0 || sessionPicker === 'switching' || sessionPicker === 'confirm';
// The field takes text while the session changes or koa moves to a new host, and canSend() refuses a send until then.
const typingAhead = () => !state.edit && !state.dialogs.length && sessionPicker !== 'confirm'
  && (commandDraft !== undefined && (sessionPicker === 'switching' || !!switching) || state.sessionId !== undefined && (state.life.type === 'starting' || state.life.type === 'reloading'));
function typesAhead(event: Event) {
  if (!typingAhead() || !(event.target instanceof Node) || !element('field').contains(event.target)) return false;
  if (!(event instanceof KeyboardEvent)) return event.type === 'beforeinput' || event.type === 'paste';
  if (event.key.length === 1) return !event.ctrlKey && !event.metaKey || event.key === 'v';
  return event.key === 'Backspace' || event.key === 'Delete' || event.key === 'Enter' && event.shiftKey;
}

if (!window.ko) {
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  const theme = () => document.documentElement.toggleAttribute('data-browser-dark', scheme.matches);
  scheme.addEventListener('change', theme);
  theme();
}

function allTopics() { return state.view.type === 'root' && topics.shown().type === 'all'; }
function answerTopic(key: string | undefined) {
  const view = transcript.view, row = key === undefined ? undefined : view.rows[view.index.get(key) ?? -1];
  return row?.kind === 'text' ? row.preview?.topic : undefined;
}
function updateAnswers() {
  if (!allTopics()) { const text = activeBinding().editor.text(); update(() => text); return; }
  update(key => {
    const topic = answerTopic(key);
    if (!topic) return '';
    return focusedReply?.topic === topic ? inline.text() : draftText(draftKey({ type: 'topic', topic })) ?? '';
  });
}
function refreshComposer() {
  if (localTopicPaint) return;
  if (state.view.type === 'job') { element('field').inert = true; composerFocus(); return; }
  updateAnswers();
  const blocked = composerBlocked(), working = !!state.turn && !blocked;
  syncReplies();
  const inert = blocked && !typingAhead() && !(state.life.type === 'picking' && sessionsOpen());
  const available = element('field').inert && !inert;
  element('field').inert = inert;
  if (available) focusComposer();
  const running = bashHere().some(item => item.phase !== 'completed') && !working && activeBinding().editor.empty();
  activeBinding().editor.running(running);
  activeBinding().editor.readonly(editing());
  draft.layout(attachmentHost, draftRecord(draftKey(bottomTarget())).attachments, !state.edit && !!bottomEditor.bash(), true);
  const addressed = viewedName();
  const steering = working && (state.compaction !== 'running' || workOf(transcript.model, { type: 'session' }) !== undefined);
  bottomEditor.placeholder(sessionsOpen() ? 'Search sessions…' : state.life.type === 'starting' ? 'Starting pi…' : state.life.type === 'switching' ? 'Loading…' : running ? 'running… ⌃C cancels' : hasFailed() ? 'koa could not start the agent' : state.view.type === 'root' && topics.shown().type === 'all' ? 'New topic' : steering ? 'Steer ' + addressed + '…' : 'Message ' + addressed + '…');
  renderDock(dockModel());
}
const renderQuestion = mountQuestion(questionHost, { async answer(id, value) {
  if (id === 'switch') return sessionAnswer?.(id, value) ?? true;
  try { const { token } = await calls.dialog({ ...sessionOf(state), id, ...value }, callSignal()); leave(token); return true; }
  catch (error) { reportError(error); return false; }
} });
function dialogs() {
  if (localTopicPaint) return;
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
// koa refuses the id of a prompt that left its queue.
function forgetResend(id: string) {
  for (const [key, value] of drafts) if (value.resend?.sendId === id) { delete value.resend; persistDrafts(value.scope.session, key); }
}
function unqueue(id: string, topic?: TopicId): Promise<boolean> {
  const origin = state.sessionId, view = state.view.id, owner = pendingSubmissions();
  return calls.queueRemove({ ...sessionOf(state), id, ...(topic ? { topic } : {}) }, callSignal()).then(() => {
    forgetResend(id);
    if (submissions.get(view) === owner) transcript.takeBackSend({ view, sessionId: origin }, id);
    return true;
  }, error => {
    if (submissions.get(view) !== owner) return false;
    const key = restoreKey(view, topic, origin);
    if (key === draftKey(inputTarget())) reportError(error); else notice(error instanceof Error ? error.message : String(error));
    return false;
  });
}
function restoreKey(view: string, topic: TopicId | undefined, sessionId = state.sessionId) {
  const resolved = topic && topics.resolveTopic(sessionId, topic);
  return draftKey(topic === undefined ? { type: 'agent', view } : resolved ? { type: 'topic', topic: resolved } : { type: 'new' }, view, sessionId);
}
function restoreQueued(entries: Pick<QueuedPrompt, 'text' | 'attachments'>[], key = draftKey(inputTarget())) {
  const visible = !sessionSearching && key === draftKey(inputTarget()), text = [visible ? activeBinding().editor.text() : draftText(key), ...entries.map(entry => entry.text)].filter(Boolean).join('\n\n');
  if (visible) activeBinding().editor.setText(text); else writeDraft(key, text);
  draft.restore(entries.flatMap(entry => entry.attachments), key);
  if (visible) { refreshComposer(); activeBinding().editor.focus(); }
}
function restoreUnsent(entries: QueuedPrompt[], view: string, session: string | undefined) {
  const grouped = new Map<string, QueuedPrompt[]>();
  for (const entry of entries) {
    forgetResend(entry.id);
    if (commandTopicSend?.room.sendId === entry.id) cancelTopicSend();
    transcript.takeBackSend({ view, sessionId: session }, entry.id);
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
    const result = await calls.queueClear({ ...sessionOf(state), ...(topic ? { topic } : {}) }, callSignal());
    if (submissions.get(view) === owner) restoreUnsent([...result.steering, ...result.followUp], view, session);
  })().finally(() => { owner.takingBack.delete(key); if (submissions.get(view) === owner && state.view.id === view) refreshComposer(); });
  owner.takingBack.set(key, done); return done;
}
async function stop() {
  const target = inputTarget();
  const owner = pendingSubmissions(), key = draftKey(target);
  if (isSubmitting() || state.life.type !== 'ready' || state.dialogs.length) return;
  const command = bashHere().some(item => item.phase === 'running'), turn = !!state.turn;
  if (!command && !turn) return;
  owner.submitting.add(key);
  const origin = state.view.id, session = state.sessionId, bound = sessionOf(state);
  try {
    if (!command) {
      await takeBack(target).catch(reportError);
      if (submissions.get(origin) !== owner || state.view.id === origin && (state.sessionId !== session || !state.turn)) return;
    }
    await calls.abort({ ...bound, target: command ? 'command' : 'turn' }, callSignal());
  } catch (error) { reportError(error); }
  finally { finishSubmission(origin, key, owner); }
}
function hasFailed() { return state.life.type === 'failed'; }
const renderExit = mountExit(exitHost, async () => {
  try { await calls.agentStart(sessionOf(state), callSignal()); return true; }
  catch (error) { reportError(error); return false; }
});
function exited() {
  composerFocus();
  const life = state.life;
  exitHost.hidden = life.type !== 'failed';
  if (life.type === 'failed' && shownExit !== life.at) closePicker();
  shownExit = life.type === 'failed' ? life.at : undefined;
  renderExit(life.type === 'failed' ? { at: life.at, label: timestamp(life.at, today), message: life.message, fresh: !state.sessionFile } : undefined);
}
let pickerModel: Picker & { fromReply: boolean } | undefined;
const renderPicker = mountPicker(element('picker'), choice => { void choosePicker(choice); }, closePicker);
async function choosePicker(choice: Choice) {
  try {
    if (choice.kind === 'model') await calls.model({ ...sessionOf(state), provider: choice.provider, modelId: choice.id }, callSignal());
    else await calls.thinking({ ...sessionOf(state), level: choice.id }, callSignal());
    closePicker();
  } catch (error) { reportError(error); }
}
function closePicker() { const open = pickerModel !== undefined; element('picker').hidden = true; pickerModel = undefined; renderPicker(undefined); if (open) { schedule(); focusComposer(); requestAnimationFrame(focusComposer); } composerFocus(); }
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
  const choices: Choice[] = [], fromReply = !!focusedReply;
  try {
    if (kind === 'model') {
      const origin = state.view.id, models = (await calls.models(sessionOf(state), callSignal())).models;
      if (state.view.id !== origin) return;
      choices.push(...models.map(model => ({ kind: 'model' as const, id: model.id, provider: model.provider })));
      if (element('thinking').offsetParent === null) choices.push(...state.levels.map(id => ({ kind: 'thinking' as const, id })));
    } else choices.push(...state.levels.map(id => ({ kind: 'thinking' as const, id })));
  } catch (error) { reportError(error); return; }
  const current = choices.flatMap((choice, index) => (choice.kind === 'model' ? choice.id === state.model?.id && choice.provider === state.model?.provider : choice.id === state.thinking) ? [index] : []);
  pickerModel = { kind, choices, current, anchor: pickerAnchor(element(kind)), search, fromReply };
  element('picker').hidden = false;
  renderPicker(pickerModel);
  composerFocus();
}
let movedTurn: MovedTurn | undefined;
function resetTranscript(record: Reset, model?: RowModel, buffered?: readonly RowRecord[]) {
  pathWarnings.clear(); pathWarningEpoch++; movedTurn = undefined;
  activeBinding().editor.resetCompletion();
  finder.reset(); selected = undefined;
  transcriptHistory.cancel();
  transcript.rows(record, model, buffered);
  transcriptHistory.update(); transcriptHistory.ensure();
  refreshComposer();
}
async function prepareSwitch(pending: Switching, snapshot: NonNullable<Switching['snapshot']>) {
  const record = pending.state;
  if (!record) return;
  const controller = pending.prepared = new AbortController();
  const current = () => switching === pending && pending.prepared === controller;
  let model: RowModel | undefined, rowsRead = 0;
  if (snapshot.type === 'reset') {
    model = createRowModel(); applyRows(model, snapshot);
    const staged = model;
    const sync = () => {
      for (; rowsRead < pending.records.length; rowsRead++) {
        const queued = pending.records[rowsRead];
        if ('version' in queued) applyRows(staged, queued);
      }
    };
    sync();
    const selection = record.view.type === 'root' ? rootSwitchSelection(record) : undefined;
    const scope = selection?.type === 'topic' ? selection : !selection ? { type: 'agent' } as const : undefined;
    const key = scopeKey({ view: record.view.id, sessionId: record.sessionId, ...(selection ? { type: 'root', selection } as const : { type: 'view' } as const) });
    const saved = transcript.memory().positions.find(saved => scopeKey(saved.scope) === key), anchor = saved?.anchor;
    const mark = saved?.epoch === snapshot.epoch ? undefined : anchor?.mark;
    if (scope) {
      const read = () => staged.scopes.get(rowScopeKey(scope))?.list;
      let list = read();
      for (let pages = 0; list?.more && pages < ANCHOR_PAGES && ((mark ? findMark(list.rows, mark) === 'older' : anchor?.seq !== undefined && anchor.seq < list.from) || list.rows.every(row => row.kind === 'waiting' || row.kind === 'card')); pages++) {
        const request = { type: 'page', scope, before: list.from } as const;
        const id = beginPage(staged, request);
        try {
          const answer = await calls.rows({ ...sessionOf(record), ...request }, callSignal(controller.signal));
          if (!current()) return;
          sync();
          if (!applyPage(staged, id, answer)) { cancelPage(staged, scope, id); break; }
          list = read();
          if (list && list.from >= request.before) break;
        } catch { cancelPage(staged, scope, id); break; }
      }
    }
  }
  if (!current()) return;
  pending.prepared = { model, rowsRead };
  commitSwitch();
}
function rootSwitchSelection(record: State): RootSelection {
  const selection = topics.shownIn(record.sessionId);
  return 'topics' in record ? resolveSelection(selection, record.topics, record.merged) : selection;
}
function commitSwitch() {
  const pending = switching, snapshot = pending?.snapshot;
  if (!pending?.state || !snapshot || pending.state.life.type === 'switching') return;
  if (!pending.prepared) { void prepareSwitch(pending, snapshot); return; }
  if (pending.prepared instanceof AbortController) return;
  const { model, rowsRead } = pending.prepared;
  switching = undefined;
  holdRows(false);
  if (pending.stream !== rootStream) restoringChild = false;
  applyState(pending.state);
  if (snapshot.type === 'reset') resetTranscript(snapshot, model, pending.records.slice(0, rowsRead).filter(record => 'version' in record));
  else apply(snapshot);
  for (const [at, record] of pending.records.entries()) if (!('version' in record) || at >= rowsRead) apply(record);
  transcript.frame();
}
// The /reload and /restart commands of this page by their id: a problem that koa meets later comes as a line with that id.
// A /restart that ends the wait of a /reload fails under the id of the /reload.
const openMoves = new Map<string, string>();
function apply(record: BufferedRecord) {
  switch (record.type) {
    case 'unread': transcript.unread(record); break;
    case 'reset': resetTranscript(record); break;
    case 'rows': {
      if (record.moved) { movedTurn = record.moved; finder.reset(); selected = undefined; }
      transcript.rows(record); transcriptHistory.update(transcript.model, sessionOf(state), record.scopes);
      for (const row of openMoves.size ? record.changes.flatMap(change => change.rows) : []) {
        if (row.kind === 'notice' && row.sendId && openMoves.has(row.sendId) && row.notice.content.type === 'text') setAlert(row.notice.content.text);
        if (row.kind !== 'run') continue;
        // A run has only the id of a line in it; its text comes when the run opens.
        const id = row.sends.find(id => openMoves.has(id));
        if (id) { setAlert(`${openMoves.get(id)} has a message in the work of this chat`); openMoves.delete(id); }
      }
      break;
    }
    case 'work':
      transcript.rows(record); transcriptHistory.update();
      if (state.compaction === 'running') refreshComposer();
      break;
    case 'text': case 'threads': case 'resume': transcript.rows(record); transcriptHistory.update(); break;
    case 'job-reset': transcript.input({ type: 'reset', epoch: record.epoch }); job.reset(record); break;
    case 'job-append': job.append(record); transcript.schedule(); break;
    case 'state': applyState(record); break;
  }
  selectSentTopic();
}
function moveDraft(source: string, target: string) {
  if (source === target) return;
  const before = draftText(target) ?? '', moved = draftText(source) ?? '';
  const view = drafts.get(source)?.scope.view, edit = view === undefined ? undefined : submissions.get(view)?.editorTarget;
  if (edit?.key === source) {
    edit.key = target; edit.start += before && moved ? before.length + 2 : before.length;
    edit.combined ||= !!before;
  } else if (edit?.key === target && moved) edit.combined = true;
  writeDraft(target, [before, moved].filter(Boolean).join('\n\n'));
  draft.move(source, target); drafts.delete(source);
  const session = draftRecord(target).scope.session;
  persistDrafts(session, source, target);
  if (edit?.key === target) storeEditorTarget(session, edit.opener, edit);
}
function finishSubmission(view: string, key: string, owner: ReturnType<typeof pendingSubmissions>) {
  owner.submitting.delete(key);
  const moved = owner.deferred.has(key), to = owner.deferred.get(key); owner.deferred.delete(key);
  if (submissions.get(view) !== owner) return;
  if (moved) {
    const resolved = to && topics.resolveTopic(owner.sessionId, to);
    const target = draftKey(resolved ? { type: 'topic', topic: resolved } : { type: 'new' }, view, owner.sessionId);
    if (!sessionSearching) {
      const editor = activeBinding().editor;
      writeDraft(draftKey(inputTarget()), editor.text(), editor.selection());
    }
    moveDraft(key, target);
    if (!sessionSearching && target === draftKey(inputTarget())) activeBinding().editor.setText(draftText(target) ?? '');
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
let wantedSearch: string | undefined;
let locationTimer: ReturnType<typeof setTimeout> | undefined;
function locationHeld() {
  return topicLocationPending || holdingNativePick() || nativeSelection.type === 'reporting' && nativeSelection.after === 'switch' && switching !== undefined;
}
function flushLocation() {
  clearTimeout(locationTimer); locationTimer = undefined;
  if (locationHeld() || restoringChild || wantedSearch === undefined || '/' + wantedSearch === location.pathname + location.search) return;
  try { history.replaceState(history.state, '', '/' + wantedSearch); } catch {}
}
function writeLocation(live = false) {
  if (locationHeld()) return;
  const view = state.view;
  let params: URLSearchParams;
  if (view.type === 'root' && state.sessionFile && state.sessionId && state.life.type === 'ready') {
    const selection = topics.shown();
    let anchor: Anchor | undefined;
    if (live) anchor = transcript.scroll.mode.kind === 'reader' ? transcript.anchor() : undefined;
    else anchor = transcript.memory().positions.find(saved => saved.scope.view === view.id && saved.scope.sessionId === state.sessionId && saved.scope.type === 'root' && JSON.stringify(saved.scope.selection) === JSON.stringify(selection))?.anchor;
    params = new URLSearchParams({ session: state.sessionFile, topic: selection.type === 'all' ? 'all' : selection.topic, at: anchor ? JSON.stringify(anchor) : 'following' });
  } else params = new URLSearchParams(wantedSearch ?? location.search);
  if (!restoringChild) {
    let record: string | undefined;
    switch (view.type) {
      case 'root': if (state.life.type === 'ready') record = topics.shown().type === 'all' ? '' : shownTopicRow()?.record; break;
      case 'job': record = view.record; break;
      case 'subagent': record = widgetRoot?.children?.find(child => child.view === view.id)?.id; break;
    }
    if (record === undefined) params.delete('record'); else params.set('record', record);
  }
  wantedSearch = params.size ? '?' + params : '';
  if (restoringChild) return;
  if (nativeSelection.type === 'reporting') {
    nativeSelection = { type: 'ready' };
    flushLocation();
    window.ko?.reportRecord?.();
  } else if (params.get('record') !== new URLSearchParams(location.search).get('record')) flushLocation();
  else if (locationTimer === undefined && '/' + wantedSearch !== location.pathname + location.search) locationTimer = setTimeout(flushLocation, 500);
}
function saveBottomDraft(key = draftKey(bottomTarget())) {
  if (!sessionSearching) writeDraft(key, bottomEditor.text(), bottomEditor.selection());
}
function topicChanged(to: RootSelection, moves: readonly { from: TopicId; to: TopicId | undefined }[] = [], landing?: number) {
  cancelTopicSwipe();
  activateInput();
  moveDrafts(moves);
  draft.view(draftKey(to.type === 'topic' ? to : { type: 'new' }));
  transcriptHistory.cancel();
  rescope();
  if (!sessionSearching) {
    const binding = activeBinding();
    binding.editor.setText(binding.draft.text, binding.draft.selection);
  }
  refreshComposer(); dialogs();
  if (to.type === 'topic' && landing !== undefined) {
    const row = transcript.model.scopes.get(to.topic)?.list.rows.find(row => 'item' in row && row.item === landing
      || row.kind === 'run' && row.parts.some(part => (part.type === 'ref' ? part.ref.seq : part.step.source.seq) === landing));
    transcript.navigate({ key: row?.key ?? userKey(landing), seq: landing, offset: 0 }, 'lead');
  }
  transcriptHistory.fill();

  writeLocation();
}
function applyState(record: State, requestedRoot?: RootSelection) {
  if (state.view.id !== record.view.id || state.sessionId !== record.sessionId || state.life.type !== record.life.type) activeBinding().editor.resetCompletion();
  if (state.sessionId && state.sessionId !== record.sessionId) { closeSessions(); closePicker(); }
  const priorRoot = 'topics' in record ? widgetRoot : undefined;
  const pathEditorChanged = state.pathEditor !== record.pathEditor;
  const agentsChanged = JSON.stringify(priorRoot?.agents ?? state.agents) !== JSON.stringify(record.agents);
  const listingChanged = 'topics' in record && listings(priorRoot) !== listings(record);
  const topicLabelsChanged = 'topics' in record && labels(priorRoot) !== labels(record);
  const wasEditing = !!state.edit, wasRoot = state.view.type === 'root' ? state.view.id : undefined, viewChanged = state.view.id !== record.view.id;
  const wasFirst = 'topics' in state && state.first === activeTopic();
  const previousKey = draftKey(inputTarget()), scopeChanged = viewChanged || state.sessionId !== record.sessionId;
  if (scopeChanged) { sendMetrics(); localTopicPaint = false; topicLocationPending = false; cancelTopicSend(); leaveView(); }
  if (scopeChanged) { pathWarnings.clear(); pathWarningEpoch++; }
  const previous = topics.aliases(record.sessionId);
  let restore = false;
  const queryTopic = queryRestore && record.sessionFile === query.get('session') ? parseRootSelection(query.get('topic')) : undefined;
  const savedSelection = memory?.topics.find(([id]) => id === record.sessionId)?.[1];
  const root = record.view.type === 'root' && 'topics' in record ? record : undefined;
  let nativePick: string | undefined, restoreChild: string | undefined;
  if (root?.life.type === 'ready' && root.sessionId && (nativeSelection.type === 'waiting' || nativeSelection.type === 'pending')) {
    const held = holdingNativePick();
    nativePick = takeNativePick(root);
    const id = nativePick ?? (held ? undefined : query.get('record'));
    restoreChild = root.children?.find(child => child.id === id)?.view;
    if (restoreChild) restoringChild = true;
  }
  const bottomKey = draftKey(bottomTarget()), provisional = activeTopic();
  const wasProvisional = provisional !== undefined && topics.provisional(provisional);
  const topicState = root ? topics.state(root.sessionId, root.topics, root.merged) : undefined;
  if (wasProvisional && provisional === activeTopic() && !topics.provisional(provisional)) bottomEditor.resetHistory();
  const moves = topicState?.moves ?? [];
  if (!scopeChanged && topicState?.selection) saveBottomDraft(bottomKey);
  const nativeTopic = nativePick !== undefined ? recordTopic(nativePick, root) : undefined;
  if (root?.life.type === 'ready' && root.sessionId) {
    const first = !restoredSelections.has(root.sessionId), picked = requestedRoot;
    const canRestore = first && nativePick === undefined && !holdingNativePick();
    const requested = picked ?? nativeTopic ?? (canRestore ? savedSelection ?? queryTopic : undefined);
    if (requested) {
      const selection = resolveSelection(requested, root.topics, root.merged);
      moves.push(...topics.show(selection).moves);
      if (!picked && canRestore && queryTopic && sameRootSelection(requested, queryTopic) && queryAnchor) {
        transcript.restore({ scope: { view: root.view.id, sessionId: root.sessionId, type: 'root', selection }, anchor: queryAnchor });
      }
      restore = true;
    }
    if (first && !holdingNativePick()) restoredSelections.add(root.sessionId);
    if (canRestore || nativePick !== undefined || picked) queryRestore = false;
  }
  if (focusedReply && 'topics' in record && !record.topics.some(topic => topic.id === focusedReply?.topic && !topic.archived)) { activateInput(); bottomEditor.focus(); }
  const change = restore ? undefined : topicState?.selection, aliases = topics.aliases(record.sessionId), merged = [...aliases], aliasesChanged = JSON.stringify([...previous]) !== JSON.stringify(merged);
  const landing = movedTurn && change && !scopeChanged && change.from.type === 'topic' && change.from.topic === movedTurn.from && change.to.type === 'topic' && change.to.topic === movedTurn.to ? movedTurn.seq : undefined;
  movedTurn = undefined;
  if (record.view.type === 'root' && record.life.type === 'ready' && record.sessionId !== undefined && restoreStoredDrafts.delete(record.sessionId)) {
    for (const [key, draft] of drafts) if (draft.scope.session === record.sessionId && draft.scope.view === record.view.id) {
      const from = keyTopic(key);
      if (from) { const to = topics.resolveTopic(record.sessionId, from); if (from !== to) moves.push({ from, to }); }
    }
  }
  if (record.sessionId !== undefined && state.sessionId !== record.sessionId) {
    persistDrafts(record.sessionId);
  }
  const wasPicking = state.life.type === 'picking';
  state = record;
  if (wasPicking && record.life.type !== 'picking' && sessionsOpen()) closeSessions();
  if (record.view.type === 'root' && 'topics' in record) setWidgetRoot(record);
  else if (widgetRoot?.view.id !== record.view.path[0]?.id) widgetRoot = undefined;
  pendingSubmissions(); invalidateTopics();
  if (!change || scopeChanged) {
    if (!scopeChanged && moves.length && !sessionSearching) {
      const editor = activeBinding().editor;
      writeDraft(previousKey, editor.text(), editor.selection());
    }
    moveDrafts(moves);
    if (!scopeChanged && !sessionSearching && moves.some(move => draftKey(move.to ? { type: 'topic', topic: move.to } : { type: 'new' }, record.view.id) === previousKey)) activeBinding().editor.setText(draftText(draftKey(inputTarget())) ?? '');
  }
  if (aliasesChanged && !scopeChanged) transcript.merged(new Map(merged));
  if (scopeChanged || restore) {
    cancelTopicSwipe();
    transcriptHistory.cancel();
    if (scopeChanged && commandDraft !== undefined) {
      const { key, files } = commandDraft, { session, view } = draftRecord(key).scope, target = draftKey(inputTarget());
      if (view === wasRoot && state.view.type === 'root' && session !== state.sessionId) {
        moveDraft(key, target);
        draft.sent(files, draftRecord(target).attachments);
        draft.restore(files, key);
        persistDrafts(session, key);
        commandDraft = undefined;
      }
    }
    draft.view(draftKey(inputTarget()));
    if (!sessionSearching) {
      const binding = activeBinding();
      binding.editor.setText(binding.draft.text, binding.draft.selection);
    }
    rescope();
    if (aliasesChanged && scopeChanged) transcript.merged(new Map(merged));
  } else if (change) topicChanged(change.to, moves, landing);
  else if (aliasesChanged || listingChanged || wasFirst !== ('topics' in state && state.first === activeTopic())) rescope();
  if (archivePending && 'topics' in record && record.sessionId === archivePending.session
    && record.topics.some(topic => topic.id === archivePending?.topic && topic.archived)) {
    if (archivePending.landing && allTopics()) transcript.navigate(archivePending.landing, 'anchor');
    archiveFocus = archivePending.key;
    archivePending = undefined;
  }
  reportComposer();
  for (const link of document.querySelectorAll<HTMLElement>('[data-job]')) link.hidden = !state.jobs.includes(link.dataset.job ?? '');
  if (topicLabelsChanged) finder.reset();
  writeLocation();
  if (agentsChanged || topicLabelsChanged || pathEditorChanged) transcript.refresh(); else schedule();
  document.body.dataset.sessionId = state.sessionId ?? ''; document.body.dataset.boundView = sessionOf(state).view ?? ''; element('items').hidden = state.life.type === 'switching';
  showJobView();
  if (scopeChanged) rescopeImages(element('items'));
  renderBar(); refreshComposer(); dialogs(); exited();
  if (!wasPicking && record.life.type === 'picking') void openSessions();
  if (viewChanged && record.view.type === 'root') bottomEditor.focus();
  const owner = pendingSubmissions(), result = state.editor, target = owner.editorTarget;
  if (state.life.type === 'ready' && result && owner.editorId !== result.id && (result.opener === undefined || result.opener === target?.opener)) {
    const external = result.opener === undefined ? undefined : target;
    const key = external?.key ?? (result.topic ? restoreKey(state.view.id, result.topic) : draftKey(inputTarget()));
    const visible = key === draftKey(inputTarget());
    if (result.attachments) restoreQueued([{ text: result.text, attachments: result.attachments }], key);
    else {
      let text = result.text;
      if (!external && !visible) text = [draftText(key), text].filter(Boolean).join('\n\n');
      if (external?.combined) {
        const existing = (visible ? activeBinding().editor.text() : draftText(key)) ?? '';
        const end = external.start + external.text.length;
        text = existing.slice(external.start, end) === external.text ? existing.slice(0, external.start) + text + existing.slice(end)
          : [existing, text].filter(Boolean).join('\n\n');
      }
      if (visible) activeBinding().editor.setText(text); else writeDraft(key, text);
    }
    if (external) { delete owner.editorTarget; storeEditorTarget(owner.sessionId, external.opener); }
    owner.editorId = result.id;
    void calls.editorAck({ ...sessionOf(state), id: result.id }, callSignal()).catch(reportError);
  }
  if (state.life.type === 'ready' && !editorOpening && !state.edit && target && result?.opener !== target.opener) {
    delete owner.editorTarget;
    storeEditorTarget(owner.sessionId, target.opener);
  }
  if (wasEditing && !state.edit) focusComposer();
  if (restoreChild) viewTo(restoreChild);
}
function leaveView() {
  const replyFocused = !!focusedReply && inline.hasFocus();
  activateInput();
  if (replyFocused) bottomEditor.focus();
  const previous = state.view.id;
  closeSessions(); closePicker(); closeLightbox(); topicsView.closeMenu(); pathRow.closeMenu();
  activeBinding().editor.resetCompletion(); transcriptHistory.cancel();
  setAlert('');
  if (previous) {
    const editor = activeBinding().editor;
    writeDraft(draftKey(inputTarget()), editor.text(), editor.selection());
  }
}

let jobFoot: Dock['job'];
const job = createJobPage({
  root: element('jobv'), foot: foot => { jobFoot = foot; commitDock.job(foot); }, node, resync: () => restart(childStream, true), reportError,
  log: link => { const source = () => url(jobLog, sessionOf(state)); previewFile(link, source); link.href = source(); },
  earlier: async (id, jobEpoch, before) => { const result = await calls.jobEarlier({ ...sessionOf(state), view: id, id, epoch: jobEpoch, before }, callSignal()); transcript.schedule(); return result; },
  changed: () => transcript.schedule(),
});
function showJobView() {
  const current = state.view.type === 'job' ? state.view : undefined;
  document.body.classList.toggle('jobmode', !!current);
  element('jobv').hidden = !current;
  if (current) job.show(current); else job.hide();
}
const pathRow = mountPath(element('path'));
const inboxTitle = node('div'); inboxTitle.id = 'inbox-title';
const topicOrder = createTopicOrder(() => { topicsDirty = true; schedule(); }), inboxHold = {};
function holdTopics() {
  topicOrder.attend(attended());
  topicOrder.hold(inboxHold, allTopics() && (transcript.inboxScrolled() || !!focusedReply || !!pickerModel?.fromReply || rowsActive()));
}
const topicsView = mountTopics(element('topics'), element('path-topics'), inboxTitle, topicOrder);
const cancelTopicSwipe = mountTopicSwipe(() => activeTopic() !== undefined, () => showTopic('all'));
let topicWalking = false;
let paintedWorkTopic: TopicId | undefined;
let topicsDirty = true, unreadDirty = false, topicsForm: 'wide' | 'narrow' = 'narrow', draggedTopic: TopicId | undefined, topicOver: HTMLElement | undefined;
function refuseTopicDrop(event: DragEvent): boolean {
  if (draggedTopic === undefined) return false;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
  return true;
}
function invalidateTopics() { topicsDirty = true; topicPresentation(); schedule(); }
function resizeTopics() {
  const size = parseFloat(getComputedStyle(document.documentElement).fontSize), before = topicsForm;
  topicsForm = innerWidth >= 960 * (Number.isFinite(size) ? size / 13 : 1) ? 'wide' : 'narrow';
  invalidateTopics();
  if (before !== topicsForm) renderTopics();
}
function showTopic(id: string, reason?: 'sent' | 'minted') {
  if (reason !== 'sent' && reason !== 'minted') cancelTopicSend();
  const selection = parseRootSelection(id);
  const root = widgetRoot;
  if (!selection || !root?.sessionId) return;
  const alreadyInbox = selection.type === 'all' && allTopics();
  cancelNativePick();
  activateInput();
  returnToRoot(selection, reason === 'minted');
  if (!localTopicPaint) topicsView.closeMenu();
  if (alreadyInbox) returnToComposer(); else bottomEditor.focus();
}
function shownTopicRow() {
  const id = activeTopic();
  if (id !== undefined && 'topics' in state) return state.topics.find(topic => topic.id === id);
}
function topicPresentation() {
  if (localTopicPaint) return;
  const host = element('topics'), root = state.view.type === 'root' && 'topics' in state ? state : undefined;
  host.hidden = !widgetRoot || state.life.type === 'picking';
  host.dataset.form = topicsForm;
  const dock = element('dock'), inbox = allTopics() && !sessionsOpen();
  if (root) dock.dataset.selection = topics.shown().type; else delete dock.dataset.selection;
  inboxTitle.hidden = !inbox;
  if (inbox && dock.parentElement !== element('transcript')) { element('transcript').prepend(inboxTitle, dock); dockResized(dock.getBoundingClientRect().height); }
  else if (!inbox && dock.parentElement === element('transcript')) {
    const focused = bottomEditor.hasFocus();
    document.body.append(dock);
    inboxTitle.remove();
    if (focused) bottomEditor.focus();
    dockResized(dock.getBoundingClientRect().height);
  }
  const topic = activeTopic(), colour = root && topic !== undefined ? topicColour(topic) : undefined;
  for (const id of ['transcript', 'dock']) { if (colour !== undefined) element(id).dataset.topicColour = colour; else delete element(id).dataset.topicColour; }
}
const runTime = (ms: number) => { const seconds = Math.max(0, Math.floor(ms / 1000)); return seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm' + String(seconds % 60).padStart(2, '0') + 's'; };
let kidTick: ReturnType<typeof setTimeout> | undefined;
function tickClocks() {
  clearTimeout(kidTick);
  const clocks = [...document.querySelectorAll<HTMLElement>('.ko-topic-kid-time[data-clock]')];
  for (const clock of clocks) setText(clock, runTime(Date.now() - Number(clock.dataset.clock)));
  kidTick = clocks.length ? setTimeout(tickClocks, 1000) : undefined;
}
const noUnread = new Map<TopicId, number>();
let unreadMemo: { topics: RootState['topics']; record: object; pending: string; threads?: RowModel['threads']; counts: ReadonlyMap<TopicId, number> } | undefined;
function topicUnread(): ReadonlyMap<TopicId, number> {
  const root = widgetRoot, saved = transcript.root, ledger = saved?.ledger, loaded = saved?.model;
  if (!root || !ledger || !loaded || ledger.view !== root.view.id || ledger.sessionId !== root.sessionId
    || !ledger.record || ledger.record.epoch !== loaded.epoch) return noUnread;
  const pending = ledger.pending.size ? JSON.stringify(readTimes(ledger)) : '', threads = pending ? loaded.threads : undefined;
  if (unreadMemo?.topics === root.topics && unreadMemo.record === ledger.record && unreadMemo.pending === pending && unreadMemo.threads === threads)
    return unreadMemo.counts;
  const counts = new Map<TopicId, number>(), live = liveTopics(root), local = new Set<TopicId>();
  for (const row of ledger.record.topics.values()) {
    if (!live.has(row.topic)) continue;
    if ((ledger.pending.get(row.topic)?.at ?? row.at) > row.at) local.add(row.topic);
    else counts.set(row.topic, row.count);
  }
  for (const topic of local) {
    const candidates = loaded.threads.get(topic)?.rows ?? [], unread = new Set<number>();
    for (const row of candidates) if (row.kind === 'text' && isUnread(ledger, loaded.epoch ?? '', row)) unread.add(row.item);
    counts.set(topic, unread.size);
  }
  unreadMemo = { topics: root.topics, record: ledger.record, pending, threads, counts };
  return counts;
}
let inboxCache: { ids: readonly string[]; unread: ReadonlyMap<TopicId, number>; rows: InboxTopic[] } | undefined;
function projectionScope() {
  if (!('topics' in state) || state.view.type !== 'root') return { type: 'agent' } as const;
  const selection = topics.shown();
  if (selection.type === 'topic') return selection;
  const unread = topicUnread(), ids = topicOrder.live(state.topics, today);
  if (inboxCache?.ids !== ids || inboxCache.unread !== unread) {
    inboxCache = { ids, unread, rows: ids.flatMap(value => { const id = parseTopicId(value); return id ? [{ id, unread: unread.get(id) ?? 0 }] : []; }) };
  }
  return { type: 'inbox', topics: inboxCache.rows } as const;
}
let seenSending = false;
function reportSeen() {
  const ledger = transcript.root?.ledger, sessionId = ledger?.sessionId;
  if (seenSending || !ledger || !sessionId || widgetRoot?.life.type !== 'ready' || widgetRoot.sessionId !== sessionId) return;
  const topics = seenReport(ledger);
  if (!topics.length) return;
  seenSending = true;
  void (async () => {
    let retry = true;
    try {
      await calls.seen({ sessionId, topics: topics.map(({ topic, at }) => ({ topic, at })) }, callSignal());
      markSent(ledger, topics);
    } catch (error) {
      if (refusal(error)?.kind === 'stale') { ledger.pending.clear(); topicsDirty = true; renderTopics(); }
      else retry = false;
    } finally {
      seenSending = false;
      const current = transcript.root?.ledger;
      if (current && seenReport(current).some(row =>
        retry || current !== ledger || !topics.some(sent => sent.entry === row.entry))) schedule();
    }
  })();
}
function renderTopics() {
  if (!topicsDirty || localTopicPaint) return;
  topicsDirty = false; topicPresentation();
  const root = widgetRoot;
  if (!root || state.life.type === 'picking') { clearTimeout(kidTick); topicsView.render(undefined); return; }
  const child = state.view.type !== 'root', selection = topics.shown(), queued = new Set([...root.queue.steering, ...root.queue.followUp].flatMap(row => row.topic ? [row.topic] : []));
  const unread = topicUnread();
  const now = Date.now();
  const kids = topicKids(root.children ?? [], topic => root.aliases.get(topic) ?? topic, start => runTime(now - start));
  const owner = child ? [...kids].find(([, rows]) => rows.some(row => row.id === state.view.id))?.[0] : undefined;
  const binding = { view: root.view.id, sessionId: root.sessionId };
  const stored = transcript.root;
  const hiddenWork = child && root.turn && stored?.ledger.sessionId === root.sessionId && stored?.ledger.view === root.view.id
    ? workOf(stored.model, { type: 'inbox' })?.topic : undefined;
  const workTopic = child ? hiddenWork : transcript.work?.topic;
  paintedWorkTopic = child ? undefined : workTopic;
  const rows: TopicRow[] = root.topics.map(topic => ({ ...topic, type: 'listed', name: topic.name,
    waiting: !!root.dialogs.length && workTopic === topic.id || kids.get(topic.id)?.some(kid => kid.status === 'waits') === true, queued: queued.has(topic.id), unread: unread.get(topic.id) ?? 0, kids: kids.get(topic.id) ?? [] }));
  if (!child && selection.type === 'topic' && topics.provisional(selection.topic)) rows.unshift({ type: 'provisional', id: selection.topic });
  const inboxHref = '?' + new URLSearchParams({ ...(root.sessionFile && { session: root.sessionFile }), topic: 'all' });
  topicsView.render({ rows, inboxHref, agent: root.name || 'koa', current: child ? { child: state.view.id, owner } : selection.type === 'all' ? 'all' : selection.topic, form: topicsForm, walking: topicWalking, clocks: tickClocks, now: today, focus: () => bottomEditor.focus(), onShow: showTopic,
    onName(id, name) { const topic = parseTopicId(id); if (topic) void calls.topicsName({ ...binding, topic, name }, callSignal()).catch(reportError); },
    onArchive(id, archived) { const topic = parseTopicId(id); if (topic) void calls.topicsArchive({ ...binding, topic, archived }, callSignal()).catch(reportError); },
    onTitleArchive(id, archived, keyboard) { const topic = parseTopicId(id); if (topic) archiveThread(topic, archived, keyboard); },
    onMerge(source, target) { const from = parseTopicId(source), into = parseTopicId(target); if (from && into) void calls.topicsMerge({ ...binding, from, into }, callSignal()).catch(reportError); },
    onDrag(id) { draggedTopic = id === undefined ? undefined : parseTopicId(id); clearTopicOver(); },
    onChild: viewTo,
  });
  topicsView.placeInboxMarks(element('items').querySelector('.ko-topic-stuck .ko-topic-group'));
}
let archivePending: ({ session: string | undefined; topic: TopicId } & NonNullable<ReturnType<typeof transcript.threadLanding>>) | undefined;
let archiveFocus: string | undefined;
function markTopicRead(id: TopicId) {
  if (!allTopics() || !topicUnread().get(id) || !transcript.markTopicRead(id)) return;
  const landing = transcript.threadLanding(id, 'read')?.landing;
  if (landing) transcript.navigate(landing, 'anchor');
}
function archiveThread(id: TopicId, archived: boolean, keyboard: boolean) {
  const view = archived && allTopics() ? transcript.threadLanding(id, 'archive') : undefined;
  if (view) archivePending = { ...view, session: state.sessionId, topic: id, key: keyboard ? view.key : undefined };
  topicsView.archive(id, archived);
}
function clearTopicOver() { topicOver?.classList.remove('topic-over'); topicOver = undefined; }
function topicDrop(target: EventTarget | null) {
  if (!draggedTopic || state.view.type !== 'root' || !(target instanceof HTMLElement)) return undefined;
  const row = target.closest<HTMLElement>('[data-turn-seq]') ?? target.closest<HTMLElement>('[data-seq]');
  if (!row || !element('items').contains(row)) return undefined;
  const seq = Number(row.dataset.turnSeq ?? row.dataset.seq);
  if (row.dataset.turnSeq !== undefined) return row.hasAttribute('data-movable') && row.dataset.topic !== draggedTopic ? { row, seq } : undefined;
  const item = transcript.view.rows.find(value => value.kind === 'user' && value.item === seq);
  return item?.kind === 'user' && item.topic !== draggedTopic ? { row, seq } : undefined;
}
let threadPress: { topic: string; x: number; y: number } | undefined;
function hitThread(target: EventTarget | null, y: number) {
  if (target === element('items')) return transcript.threadAt(y);
  if (target instanceof Element) return target.closest<HTMLElement>('[data-inbox-topic]')?.dataset.inboxTopic;
}
element('items').addEventListener('pointerdown', event => {
  const topic = hitThread(event.target, event.clientY);
  threadPress = event.button === 0 && topic ? { topic, x: event.clientX, y: event.clientY } : undefined;
});
element('items').addEventListener('click', event => {
  const press = threadPress; threadPress = undefined;
  const target = event.target;
  if (!allTopics() || event.defaultPrevented || !press || !(target instanceof Element) || draggedTopic || getSelection()?.isCollapsed === false
    || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4
    || target.closest('a,button,input,[role=button],.ko-path,.ko-reply')) return;
  if (hitThread(target, event.clientY) === press.topic) showTopic(press.topic);
});
element('items').ondragover = event => { const target = topicDrop(event.target); clearTopicOver(); if (target) { event.preventDefault(); topicOver = target.row; topicOver.classList.add('topic-over'); if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'; } };
element('items').ondragleave = event => { if (!(event.relatedTarget instanceof Node) || !topicOver?.contains(event.relatedTarget)) clearTopicOver(); };
element('items').ondrop = event => { const target = topicDrop(event.target), topic = draggedTopic; clearTopicOver(); draggedTopic = undefined; if (target && topic) { event.preventDefault(); void calls.topicsTurn({ sessionId: state.sessionId, epoch: transcript.epoch, seq: target.seq, topic }, callSignal()).catch(reportError); activeBinding().editor.focus(); } };
let shownPath = '';
const viewedName = () => state.view.path.length > 1 ? '@' + (state.view.path.at(-1)?.name ?? '') : 'koa';
function recordTopic(id: string, root: Pick<RootState, 'topics'> | undefined): RootSelection | undefined {
  if (id === '') return { type: 'all' };
  const topic = root?.topics.find(row => row.record === id)?.id;
  if (topic) return { type: 'topic', topic };
}
function listed(id: string, root: RootState) {
  return id === '' || root.topics.some(row => row.record === id) || !!root.children?.some(child => child.id === id);
}
function holdingNativePick() {
  return nativeSelection.type === 'pending' || nativeSelection.type === 'waiting' && nativeSelection.id !== undefined;
}
function cancelNativePick(): boolean {
  if (nativeSelection.type !== 'pending') return false;
  restoredSelections.add(nativeSelection.session);
  queryRestore = false;
  nativeSelection = { type: 'reporting', after: 'hold' };
  return true;
}
function takeNativePick(root: RootState): string | undefined {
  if (root.life.type !== 'ready' || !root.sessionId || (nativeSelection.type !== 'waiting' && nativeSelection.type !== 'pending')) return;
  const { id } = nativeSelection;
  if (nativeSelection.type === 'pending' && nativeSelection.session !== root.sessionId) nativeSelection = { type: 'reporting', after: 'hold' };
  else if (id !== undefined && !listed(id, root)) nativeSelection = { type: 'pending', id, session: root.sessionId };
  else { nativeSelection = id === undefined ? { type: 'ready' } : { type: 'reporting', after: 'hold' }; return id; }
}
function selectRecord(id: string) {
  const selection = recordTopic(id, widgetRoot);
  if (selection) showTopic(selection.type === 'all' ? 'all' : selection.topic);
  else {
    const child = widgetRoot?.children?.find(child => child.id === id);
    if (child) viewTo(child.view);
  }
}
function returnToRoot(selection?: RootSelection, minted = false) {
  disconnect(childStream); childStream = undefined;
  if (switching?.stream !== rootStream) { dropSwitchPage(switching); switching = undefined; }
  holdRows(!!switching);
  restoringChild = false;
  const root = widgetRoot;
  if (!root?.sessionId) return;
  if (state.view.type !== 'root') {
    applyState(root, selection);
    transcript.input({ type: 'reset', epoch: transcript.epoch });
    transcriptHistory.update();
    transcript.frame();
    return;
  } else if (selection) {
    restoredSelections.add(root.sessionId); queryRestore = false;
    const key = draftKey(bottomTarget());
    const { selection: change, moves } = topics.show(minted && selection.type === 'topic' ? { type: 'provisional', topic: selection.topic } : selection);
    if (change) {
      saveBottomDraft(key);
      localTopicPaint = true; topicLocationPending = true;
      clearTimeout(locationTimer); locationTimer = undefined;
      topicChanged(change.to, moves);
    }
  }
  writeLocation(); schedule();
}
function viewTo(id: string) {
  cancelNativePick();
  if (nativeSelection.type === 'reporting') nativeSelection.after = id === state.view.id ? 'hold' : 'switch';
  pathRow.closeMenu(); topicsView.closeMenu(); cancelTopicSend();
  if (id === widgetRoot?.view.id) { returnToRoot(); return; }
  if (id !== childStream?.view) {
    disconnect(childStream);
    childStream = { view: id, delay: 200 };
    if (state.view.id === id) { dropSwitchPage(switching); switching = undefined; holdRows(false); }
    else beginSwitch(childStream);
    connect(childStream);
  }
  if (nativeSelection.type === 'reporting' && nativeSelection.after === 'hold') writeLocation();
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
  if (element('dock').parentElement === element('transcript')) {
    document.body.style.setProperty('--inbox-composer-height', height + 'px');
    height = 0;
  }
  document.body.style.setProperty('--dock-h', height + 'px');
  if (height === dockHeight) return;
  dockHeight = height;
  transcript.schedule();
}
type PageMetrics = { mode: MetricsMode; view?: string; bytes: number; pending: { t: number; stages: Stages }[]; samples: MetricsSample[]; timer?: number; writes: Promise<void>; frames: Set<Promise<void>>; waiting: (() => void)[]; error?: string };
let metrics: PageMetrics | undefined, probe: ReturnType<typeof install> | undefined;
function sendMetrics(force = false) {
  const current = metrics;
  if (!current || !force && !current.samples.length && !probe?.pending()) return;
  clearTimeout(current.timer); current.timer = undefined;
  const view = current.view, samples = current.samples.splice(0, 50), observations = probe?.drain(200) ?? [];
  current.writes = current.writes.then(async () => {
    await calls.metrics({ view, samples, observations }, callSignal());
  }).catch(error => { current.error = error.message; console.error(error); });
}
function startMetrics(mode: MetricsMode) {
  const metrics: PageMetrics = { mode, bytes: 0, pending: [], samples: [], writes: Promise.resolve(), frames: new Set(), waiting: [] };
  probe = install(transcript.frame, mode === 'probe');
  window.koaMetrics = {
  async flush() {
    await Promise.all([...metrics.frames]);
    while (metrics.samples.length || probe?.pending()) sendMetrics();
    sendMetrics(true); await metrics.writes;
    if (metrics.error) throw Error(metrics.error);
  },
  async timeHistory() {
    const elapsed: number[] = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      await loadPromptHistory();
      elapsed.push(performance.now() - start);
    }
    return elapsed;
  },
  get after() { return state.view.type === 'job' ? job.cursor()?.after ?? -1 : transcript.model.through; },
  get count() { return transcript.view.messages.size; },
  };
  return metrics;
}
type RootRecord = RowRecord | Extract<PageRecord, { type: 'state' | 'unread' }>;
type Stream = { view?: string; source?: { close(): void; take(record: RowFeedRecord): boolean; end(): void }; retry?: number; delay: number };
const rootStream: Stream = { delay: 200 };
let childStream: Stream | undefined, closed = false, failed = false;
function hiddenRoot(record: RootRecord) {
  if (record.type === 'state') {
    if (record.view.type !== 'root' || !('topics' in record)) return;
    const previous = widgetRoot, root = setWidgetRoot(record);
    transcript.bindHiddenRoot(root.view.id, root.sessionId);
    if (labels(previous) !== labels(root) || JSON.stringify(previous?.agents) !== JSON.stringify(root.agents)) transcript.refreshParked();
    invalidateTopics();
    const pick = nativeSelection.type === 'pending' ? takeNativePick(root) : undefined;
    if (pick !== undefined) selectRecord(pick);
    if (nativeSelection.type === 'reporting' || state.view.type === 'subagent') writeLocation();
    return;
  }
  transcript.updateHiddenRoot(record);
  if (transcript.root && widgetRoot) transcriptHistory.update(transcript.root.model, sessionOf(widgetRoot), record.type === 'rows' ? record.scopes : []);
}
function dropSwitchPage(pending?: Switching) {
  if (pending?.prepared instanceof AbortController) { pending.prepared.abort(); pending.prepared = undefined; }
}
function disconnect(stream?: Stream) {
  if (!stream) return;
  if (switching?.stream === stream) dropSwitchPage(switching);
  stream.source?.close(); stream.source = undefined;
  clearTimeout(stream.retry); stream.retry = undefined;
}
// The dock can be among the rows, and an inert parent would take the keys from its field.
function holdRows(held: boolean) { for (const id of ['older', 'items', 'jobv']) element(id).inert = held; }
function beginSwitch(stream: Stream, next?: State) {
  dropSwitchPage(switching);
  switching = { stream, state: next, records: [] };
  holdRows(true);
  transcriptHistory.cancel();
}
function bufferSwitch(pending: Switching, record: BufferedRecord) {
  if (record.type === 'state') {
    const prior = pending.state;
    if (prior && (prior.view.id !== record.view.id || prior.sessionId !== record.sessionId)) {
      beginSwitch(pending.stream, record); return;
    }
    pending.state = record;
    if (!pending.snapshot && prior?.life.type === 'switching' && record.life.type === 'ready' && state.view.id === record.view.id && state.sessionId === record.sessionId) {
      switching = undefined; holdRows(false);
      applyState(record);
      for (const queued of pending.records) apply(queued);
      transcript.frame(); return;
    }
    if (prior && 'topics' in prior && 'topics' in record && (listings(prior) !== listings(record) || JSON.stringify(prior.merged) !== JSON.stringify(record.merged))) { dropSwitchPage(pending); switching = { ...pending, prepared: undefined }; }
  } else if (record.type === 'reset' || record.type === 'job-reset') {
    dropSwitchPage(pending);
    pending.snapshot = record;
    pending.records = pending.records.filter(row => row.type === 'unread' && row.epoch === record.epoch);
    pending.prepared = undefined;
  } else pending.records.push(record);
  commitSwitch();
}
function receive(stream: Stream, record: RowFeedRecord) {
  if (record.type === 'flush') return;
  if (record.type === 'reload' || record.type === 'hello' && uploadLifetime !== undefined && record.process !== uploadLifetime) {
    location.reload(); disconnect(rootStream); disconnect(childStream); return;
  }
  if (record.type === 'hello') {
    if (uploadLifetime !== undefined) return;
    restoreUploads(record.process);
    if (record.metrics) metrics = startMetrics(record.metrics);














    return;
  }
  if (record.type === 'view_gone') {
    if (stream !== childStream) return;
    const id = stream.view;
    returnToRoot();
    if (id !== undefined) submissions.delete(id);
    for (const [key, draft] of drafts) if (draft.scope.view === id) { drafts.delete(key); persistDrafts(draft.scope.session, key); }
    return;
  }
  if (stream === rootStream && state.view.type !== 'root') {
    if ('version' in record || record.type === 'state' || record.type === 'unread') hiddenRoot(record);
    return;
  }
  if (switching?.stream === stream) { bufferSwitch(switching, record); return; }
  if (record.type === 'state' && state.view.id && (state.view.id !== record.view.id || state.sessionId !== record.sessionId || record.life.type === 'switching')) {
    if (stream === rootStream && switching) returnToRoot();
    beginSwitch(stream, record); return;
  }
  apply(record);
}
function restart(stream: Stream | undefined, reset = false) {
  if (!stream) return;
  disconnect(stream);
  if (switching?.stream === stream) { beginSwitch(stream); reset = true; }
  stream.retry = setTimeout(() => { stream.retry = undefined; connect(stream, reset); }, stream.delay);
  stream.delay = Math.min(stream.delay * 2, 5000);
}
// How often the page got a feed, and if it has one now.
let feedOpens = 0, feedOpen = false;
function connect(stream = rootStream, reset = false) {
  if (closed || failed || stream !== rootStream && stream !== childStream) return;
  const target = stream === rootStream ? transcript.root?.model : transcript.model;
  const wantReset = reset || switching?.stream === stream;
  const cursor = !wantReset && target?.epoch ? { epoch: target.epoch, version: target.version } : null;
  const viewingJob = stream !== rootStream && state.view.type === 'job' && stream.view === state.view.id;
  const jobCursor = viewingJob && !wantReset ? job.cursor() : undefined;
  const opened = () => { feedOpens++; feedOpen = true; stream.delay = 200; if (!reloading && stream.view === sessionOf(state).view) setAlert(''); schedule(); };
  const lost = () => {
    feedOpen = false;
    if (!reloading && stream.view === sessionOf(state).view) setAlert('Connection lost. Reconnecting…');
    restart(stream);
  };
  const fatal = (error: unknown) => {
    failed = true; disconnect(rootStream); disconnect(childStream);
    console.error(error);
    setAlert(`This page cannot show koa's state: ${error instanceof Error ? error.message : String(error)}. Reload the pane.`);
  };
  const applyRecord = (record: RowFeedRecord, received: number) => {
    const measurement = metrics;
    try {
      const presented = (record.type === 'flush' || probe || measurement?.pending.length) && stream.view === sessionOf(state).view;
      if (record.type === 'flush' && !presented) return;
      if (measurement && record.type === 'flush') {
        measurement.bytes = record.bytes;
        measurement.pending.push({ t: record.t, stages: { id: record.id, received, visibility: document.hidden ? 'hidden' : 'visible' } });
      }
      else if (probe && presented) probe.applying(record.type === 'text' ? 'patch' : record.type === 'rows' || record.type === 'threads'
        || record.type === 'work' ? 'item' : record.type, () => receive(stream, record));
      else receive(stream, record);
      if (presented && measurement?.pending.length) {
        const pending = measurement.pending.splice(0), bytes = measurement.bytes;
        const sampled = (kind: 'applied' | 'frame') => {
          if (stream.view !== sessionOf(state).view) return;
          const at = performance.timeOrigin + performance.now();
          const request = kind === 'frame' ? probe?.request() : undefined;
          if (measurement.samples.length && measurement.view !== stream.view) sendMetrics();
          measurement.view = stream.view;
          for (const { t, stages } of pending) {
            if (request && request.fired >= stages.received) stages.request = request;
            measurement.samples.push({ t, [kind]: at, bytes, clockError: Date.now() - at, stages });
            if (measurement.samples.length === 50) sendMetrics();
          }
          measurement.timer ??= setTimeout(sendMetrics, 250);
        };
        if (measurement.mode === 'applied') sampled('applied');
        else {
          let finish: () => void = () => {};
          const frame = new Promise<void>(resolve => { finish = resolve; });
          measurement.frames.add(frame);
          measurement.waiting.push(() => { sampled('frame'); measurement.frames.delete(frame); finish(); });
          schedule();
        }
      }
    } catch (error) {
      fatal(error);
    }
  };
  const current = (source: Stream['source']) => !closed && !failed && stream.source === source && (stream === rootStream || stream === childStream);
  const abort = new AbortController();
  let first = true;
  const source = stream.source = {
    close: () => abort.abort(),
    take(record: RowFeedRecord) {
      if (!current(source)) return false;
      if (first) { opened(); first = false; }
      applyRecord(record, metrics && record.type === 'flush' ? performance.timeOrigin + performance.now() : 0);
      return true;
    },
    end() { if (current(source)) lost(); },
  };
  void (async () => {
    try {
      if (viewingJob) {
        for await (const record of events(stream.view ?? null, jobCursor ?? null, abort.signal)) {
          if (!source.take(record)) break;
        }
      } else for await (const record of feed(stream.view ?? null, cursor, abort.signal)) {
        if (!source.take(record)) break;
      }
    } catch {}
    source.end();
  })();
}
window.addEventListener('pagehide', () => { closed = true; transcriptHistory.cancel(); disconnect(rootStream); disconnect(childStream); });
window.addEventListener('pageshow', event => { if (event.persisted && closed && !failed) { closed = false; connect(); if (childStream) connect(childStream); } });
let sessionAnswer: Parameters<typeof mountQuestion>[1]['answer'] | undefined;
let sessionRows: Partial<Record<SessionScope, SessionRow[]>> = {};
let sessionList: { source: SessionRow[]; today: Date; model: Extract<Sessions, { kind: 'list' }> } | undefined;
let sessionScope: SessionScope = 'current', sessionScan: AbortController | undefined, sessionAction: AbortController | undefined;
let sessionPicker: 'closed' | 'loading' | 'list' | 'error' | 'switching' | 'confirm' = 'closed';
let sessionSearching = false, sessionError = '';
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
  const context = state.context, percent = context?.percent;
  const path = displayPath(state.cwd, state.home).replace(/\/$/, ''), slash = path.lastIndexOf('/');
  const drop = draft.hover?.type === 'dock' && !composerBlocked();
  return {
    view: dockView(),
    draftOff: hasFailed() || state.dialogs.length > 0 || sessionPicker === 'confirm',
    picking: pickerModel?.kind,
    sessions: sessionsOpen() ? { shown: sessionsModel().kind === 'list' ? sessionList?.model.rows.length ?? 0 : 0, total: sessionRows[sessionScope]?.length ?? 0, scope: sessionScope } : undefined,
    bar: state.life.type === 'picking' ? 'neutral' : state.edit || state.view.type === 'job' ? 'none' : hasFailed() ? 'error' : state.dialogs.length || sessionPicker === 'confirm' ? 'warning' : 'none',
    chips: dockChips() ? { latest: latestShown } : undefined,
    cwd: [path.slice(0, slash + 1), path.slice(slash + 1)],
    foot: state.life.type === 'picking' ? undefined : {
      model: state.model?.id ?? '', thinking: state.thinking ?? '',
      tokens: context ? (context.tokens === null ? '—' : Math.round(context.tokens / 1000) + 'k') + ' / ' + Math.round(context.window / 1000) + 'k' : '',
      percent: percent === null || percent === undefined ? '—' : Math.round(percent) + '%',
      part: (percent ?? 0) / 100, high: percent !== null && percent !== undefined && percent > 75,
      extras: Object.entries(state.statuses || {}).sort(([a], [b]) => a.localeCompare(b)),
    },
    job: state.view.type === 'job' ? jobFoot : undefined, alert: alertText, drop, editing: state.edit?.editor,
  };
}
const commitDock = mountDock(element('dock'), { draft: fieldHost, attachments: attachmentHost, question: questionHost, exit: exitHost, work: workHost }, {
  latest: () => transcript.input({ type: 'latest' }),
  scope: scope => { void openSessions(scope); },
  pick: kind => { void picker(kind); },
  editorPane: () => { if (state.edit?.pane) window.ko?.focus?.(state.edit.pane); },
  job: () => { if (state.view.type === 'job') void calls.jobStop({ ...sessionOf(state), id: state.view.id }, callSignal()).catch(reportError); },
});
function renderDock(dock: Dock) { if (!localTopicPaint) { topicPresentation(); commitDock(dock); renderWork(); } }
renderDock(dockModel());
function cancelSessions() {
  if (state.life.type === 'picking') void chooseSession({ type: 'new' });
  else { commandDraft = undefined; closeSessions(); }
}
function closeSessions() {
  if (sessionPicker === 'confirm') renderQuestion(undefined);
  sessionAnswer = undefined;
  sessionScan?.abort(); sessionScan = undefined; sessionAction?.abort(); sessionAction = undefined;
  document.removeEventListener('keydown', sessionKeys, { capture: true });
  sessionRows = {}; sessionList = undefined;
  sessionPicker = 'closed';
  topicPresentation();
  dialogs();
  renderSessionPage(undefined);
  if (sessionSearching) { sessionSearching = false; const { editor, draft } = activeBinding(); editor.plain(false); editor.setText(draft.text, draft.selection); }
  refreshComposer(); focusComposer();
}
function sessionsModel(): Sessions {
  if (sessionPicker === 'loading') return { kind: 'loading' };
  if (sessionPicker === 'error') return { kind: 'error', message: sessionError };
  const query = activeBinding().editor.text().trim().toLocaleLowerCase(), source = sessionRows[sessionScope] ?? [];
  const cached = sessionList?.source === source && sessionList.model.query === query && sessionList.model.scope === sessionScope ? sessionList : undefined;
  if (cached?.today === today) return cached.model;
  const rows = source.flatMap(row => {
    const texts = [row.name || row.firstMessage || row.id, row.name ? row.firstMessage : '', displayPath(row.cwd, state.home)];
    const parts = texts.map(text => marked(text, query));
    if (parts.every(part => part === undefined)) return [];
    const [name, first, directory] = parts.map((part, index) => part ?? [{ text: texts[index], match: false }]);
    return [{ path: row.path, name, first, directory, count: row.messageCount, modified: row.modified, time: timestamp(row.modified, today, 'session'), current: row.id === state.sessionId }];
  });
  const selected = cached?.model.marked ?? (query ? 0 : Math.max(0, rows.findIndex(row => !row.current)));
  const model: Extract<Sessions, { kind: 'list' }> = { kind: 'list', query, scope: sessionScope, marked: selected, rows };
  sessionList = { source, today, model };
  return model;
}
function refreshSessions() {
  topicPresentation();
  if (sessionsOpen()) renderSessionPage(sessionsModel(), state.life.type === 'picking' ? undefined : '@' + (state.view.path[0]?.name ?? 'koa'));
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
  if (event.key === 'Escape') { if (state.life.type !== 'picking' && activeBinding().editor.text()) activeBinding().editor.setText(''); else cancelSessions(); }
  else if (event.key === 'Tab') void openSessions(sessionScope === 'current' ? 'all' : 'current');
  else if (event.key === 'Enter') openSessionRow(sessionList?.model.marked ?? 0);
  else { const model = sessionsModel(); if (model.kind === 'list') { const next = listKey(event.key, model.marked, model.rows.length, 'bottom'); if (next !== undefined) markSession(next); } }
}
async function openSessions(scope: SessionScope = 'current') {
  if (editing()) return;
  closePicker(); sessionScan?.abort(); sessionScan = undefined;
  sessionScope = scope; sessionPicker = 'loading';
  document.addEventListener('keydown', sessionKeys, { capture: true });
  if (!sessionSearching) { activateInput(); sessionSearching = true; bottomEditor.plain(true); bottomEditor.setText(''); }
  refreshSessions(); refreshComposer(); activeBinding().editor.focus();
  if (sessionRows[scope]) { sessionPicker = 'list'; refreshSessions(); refreshComposer(); return; }
  const scan = new AbortController(); sessionScan = scan;
  try {
    const result = await calls.sessionsList({ ...sessionOf(state), scope }, callSignal(scan.signal));
    if (scan.signal.aborted || sessionScan !== scan) return;
    sessionRows[scope] = result.rows;
    sessionPicker = 'list'; refreshSessions(); refreshComposer();
  } catch (error) {
    if (scan.signal.aborted || sessionScan !== scan) return;
    sessionPicker = 'error'; sessionError = error instanceof Error ? error.message : String(error); refreshSessions(); refreshComposer();
  }
}
async function chooseSession(choice: { type: 'switch'; path: string } | { type: 'new' }) {
  if (state.life.type === 'picking') commandDraft = { key: draftKey(inputTarget()), files: [] };
  const life = state.life.type, session = sessionOf(state);
  closeSessions(); sessionPicker = 'switching'; refreshComposer();
  try { await (choice.type === 'switch' ? calls.sessionsSwitch({ ...session, path: choice.path }, callSignal()) : calls.sessionsNew(session, callSignal())); }
  catch (error) {
    // The refusal can come before the record that ends 'switching'. After a cut answer the switch can still go through.
    const refused = state.life.type === life || state.life.type === 'switching' && !(error instanceof TransportError);
    const shown = refused && state.sessionId === session.sessionId && sessionOf(state).view === session.view;
    if (shown) reportError(error);
    if (shown && (life === 'picking' || choice.type === 'switch' && life === 'ready')) await openSessions(sessionScope);
    else if (shown || !(error instanceof TransportError)) commandDraft = undefined;
  }
  finally { if (sessionPicker === 'switching') closeSessions(); }
}
async function sessionCommand(kind: 'resume' | 'new') {
  const continueSession = async () => { closeSessions(); if (kind === 'resume') await openSessions(); else await chooseSession({ type: 'new' }); };
  const commandRunning = state.bash.some(item => item.phase !== 'completed'), turnRunning = !!state.turn;
  if (!turnRunning && !commandRunning) { await continueSession(); return; }
  const action = new AbortController(); sessionAction = action;
  sessionPicker = 'confirm';
  sessionAnswer = async (_id, value) => {
    if (value.type === 'cancelled') { cancelSessions(); return true; }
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
  if (state.view.id !== binding.view || state.sessionId !== binding.session || isSubmitting(binding) || state.compaction === 'running' || editing() || !!switching || composerBlocked()) return false;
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
  if (state.edit) { if (state.edit.pane) window.ko?.focus?.(state.edit.pane); return; }
  editorOpening = true; refreshComposer();
  const origin = state.view.id, binding = sessionOf(state), owner = pendingSubmissions();
  const prior = owner.editorTarget, text = activeBinding().editor.text(), key = draftKey(inputTarget());
  const target: EditorTarget = prior ?? { opener: crypto.randomUUID(), key, start: 0, text, combined: false };
  owner.editorTarget = target;
  storeEditorTarget(owner.sessionId, target.opener, target);
  try {
    const { pane } = await calls.editorOpen({ ...binding, opener: target.opener, text }, callSignal());
    if (owner.editorTarget === target) {
      if (target.pane !== undefined && target.pane !== pane) Object.assign(target, { key, start: 0, text, combined: false });
      target.pane = pane;
      storeEditorTarget(owner.sessionId, target.opener, target);
    }
    if (state.view.id === origin && state.sessionId === binding.sessionId) window.ko?.focus?.(pane);
  } catch (error) {
    if (!prior && owner.editorTarget === target) { delete owner.editorTarget; storeEditorTarget(owner.sessionId, target.opener); }
    notice(error instanceof Error ? error.message : String(error));
  }
  finally { editorOpening = false; refreshComposer(); }
}
function reportError(error: unknown) { setAlert(error instanceof Error ? error.message : String(error)); }
let commandTopicSend: { topic: TopicId; room: Room; session: string | undefined; view: string; slide?: { from?: number }; phase: 'waiting' | 'ready' | 'requested' } | undefined;
function heldSendId() {
  const pending = commandTopicSend;
  return allTopics() && pending?.view === state.view.id && pending.session === state.sessionId ? pending.room.sendId : undefined;
}
function cancelTopicSend() {
  const pending = commandTopicSend;
  if (!pending) return;
  commandTopicSend = undefined;
  transcript.input({ type: 'cancel-sent', sendId: pending.room.sendId });
}
function selectSentTopic() {
  const pending = commandTopicSend;
  if (!pending) return;
  if (state.view.type !== 'root' || state.view.id !== pending.view || state.sessionId !== pending.session) { cancelTopicSend(); return; }
  if (pending.phase === 'waiting') return;
  const id = pending.room.sendId, queue = state.queue, listed = 'topics' in state && state.topics.some(topic => topic.id === pending.topic);
  const reported = queue.steering.some(prompt => prompt.id === id) || queue.followUp.some(prompt => prompt.id === id);
  const hasRow = reported || transcript.model.scopes.get(pending.topic)?.list.rows.some(row => sendIds(row).includes(id))
    || state.bash.some(card => card.phase === 'completed' && card.sendId === id);
  if (pending.phase === 'requested') {
    if (!listed || !hasRow) { cancelTopicSend(); return; }
  } else {
    if (topics.shown().type !== 'all') { cancelTopicSend(); return; }
    if (!hasRow || !listed) return;
    pending.phase = 'requested';
    showTopic(pending.topic, 'sent');
  }
  if (activeTopic() !== pending.topic) return;
  commandTopicSend = undefined;
  if (pending.slide) transcript.landSend(pending.room, pending.slide.from);
}
function mintTopic(): TopicId {
  let id = newTopicId();
  while ('topics' in state && (state.topics.some(row => row.id === id) || state.merged.some(([from, into]) => from === id || into === id))) id = newTopicId();
  return id;
}
// The draft that a session command left: what the user adds to it moves to the next session, and the files that it had stay.
let commandDraft: { key: string; files: Attachment[] } | undefined;
async function send(binding: EditorBinding, mode: PromptMode = 'prompt') {
  const target = binding.target, text = binding.editor.text(), key = draftKey(target, binding.view, binding.session);
  writeDraft(key, text, binding.editor.selection());
  const submitted = binding.draft, files = attachmentFiles(submitted.attachments), revision = submitted.revision;
  const owner = pendingSubmissions();
  if (!canSend(binding)) return;
  const slash = /^\s*\//.test(text), probe = target.type === 'new' && slash;
  // A new koa process has none of the files, so the prompt that it can have is known by its text.
  const ids = files.map(file => file.id), held = submitted.resend;
  const resend = held && (held.files.join() === ids.join() || !ids.length && held.lifetime !== uploadLifetime) ? held : undefined;
  delete submitted.resend;
  let minted = target.type === 'new' && !probe ? resend?.topic ?? mintTopic() : undefined;
  const sourceEditor = binding.editor, place = binding.place;
  const firstLine = allTopics() ? binding.host.querySelector('.cm-line') : undefined;
  const from = firstLine ? firstTextBox(firstLine).top : undefined;
  const sendingSession = binding.session, origin = binding.view;
  const rootSend = state.view.type === 'root';
  const sendScope = { view: origin, sessionId: sendingSession };
  owner.submitting.add(key);
  invalidateTopics();
  const bash = bashCommand(text), user = !slash && !bash;
  const working = state.turn || state.compaction === 'running';
  const room = { sendId: resend?.sendId ?? crypto.randomUUID(), after: transcript.model.through };
  let cleared = false, submissionKey = key;
  const clearDraft = () => {
    if (cleared || submissions.get(origin) !== owner || submitted.revision !== revision) return false;
    cleared = true;
    writeDraft(key, '');
    if (!currentView()) return false;
    const displaying = [...(draftKey(bottomTarget()) === key ? [bottomEditor] : []), ...(focusedReply && draftKey({ type: 'topic', topic: focusedReply.topic }) === key ? [inline] : [])];
    switchingInput = true;
    for (const editor of displaying) if (editor.text() === text) editor.setText('');
    switchingInput = false;
    return true;
  };
  const forgetSent = () => {
    if (draftText(key) === text) writeDraft(key, '');
    draft.sent(files, submitted.attachments);
  };
  const track = (topic: TopicId | undefined) => {
    if (user && from !== undefined) {
      draft.sent(files, submitted.attachments);
      clearDraft();
    }
    if (place.type === 'reply' && topic && (user || bash)) showTopic(topic, 'sent');
    if (minted && user) {
      showTopic(minted, 'minted');
      submissionKey = draftKey({ type: 'topic', topic: minted }, origin, sendingSession);
      owner.submitting.delete(key); owner.submitting.add(submissionKey);
    } else if (minted) commandTopicSend = { topic: minted, room, session: sendingSession, view: origin, slide: bash ? { from } : undefined, phase: 'waiting' };
    const prompt = { id: room.sendId, text, attachments: files, topic };
    const landing = !user && !(bash && !minted) ? { type: 'stay' } as const
      : place.type === 'reply' ? { type: 'switch', from } as const : { type: 'send', topic, from } as const;
    transcript.submit(landing, room, () => {
      if (user) draft.sent(files, submitted.attachments);
      if (clearDraft()) {
        refreshComposer();
        dockResized(element('dock').getBoundingClientRect().height);
      }
    }, user ? working ? { kind: 'waiting', prompt, mode: mode === 'follow_up' ? 'follow-up' : 'steer' }
      : { kind: 'local-user', prompt, at: Date.now() } : undefined);
  };
  const bindingOnSend = sessionOf(state);
  const post = (topic: TopicId | undefined) => calls.prompt({
    ...bindingOnSend, text, mode, attachments: files.map(file => file.id), sendId: room.sendId, ...(topic ? { topic } : {}),
  }, callSignal());
  const currentView = () => submissions.get(origin) === owner && state.view.id === origin && state.sessionId === sendingSession;
  const topic = target.type === 'topic' ? target.topic : minted;
  track(topic);
  commandDraft = undefined;
  const leaves = /^\s*\/(?:new|resume|reload|restart)(?:\s|$)/.test(text);
  const moves = /^\s*(\/(?:reload|restart))(?:\s|$)/.exec(text)?.[1];
  if (moves === '/reload') openMoves.clear();
  if (moves) openMoves.set(room.sendId, moves);
  if (leaves) clearDraft();
  if (/^\s*\/(?:new|resume)(?:\s|$)/.test(text)) commandDraft = { key, files };
  const generation = transcript.scroll.generation;
  const response = probe ? post(undefined).catch(error => {
    if (refusal(error)?.kind !== 'topic_required' || !currentView()) throw error;
    transcript.sendResult(sendScope, 'failed', room);
    minted = mintTopic();
    track(minted);
    return post(minted);
  }) : post(topic);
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
    if (result.disposition === 'handled') leave(result.token);
    if (submissions.get(origin) !== owner) { forgetSent(); return; }
    if (user || result.disposition !== 'handled') draft.sent(files, submitted.attachments);
    const outcome = result.disposition === 'handled' && result.row ? 'row' : result.disposition;
    if (outcome === 'handled' || room.sendId !== heldSendId()) clearDraft();
    transcript.sendResult(sendScope, outcome, room);
    const refused = moves && result.disposition === 'handled' && result.action.type === 'warning' ? result.action.text : undefined;
    if (refused) setAlert(refused);
    if (!currentView()) return;
    if (minted && commandTopicSend?.room.sendId === room.sendId) {
      if (outcome === 'started' || outcome === 'queued' || outcome === 'row') {
        if (commandTopicSend.phase === 'waiting') commandTopicSend.phase = 'ready';
        selectSentTopic();
      } else cancelTopicSend();
    }
    if (transcript.scroll.generation !== generation || sourceEditor !== activeBinding().editor || draftKey(inputTarget()) !== submissionKey) { syncReplies(); return; }
    refreshComposer(); if (place.type === 'dock') focusComposer(); setAlert(refused ?? '');
    if (result.disposition === 'handled') {
      switch (result.action.type) {
        case 'picker': await picker(result.action.kind, result.action.search); break;
        case 'session': await sessionCommand(result.action.kind); break;
        case 'reload': reloading = true; setAlert('Reloading…'); refreshComposer(); break;
        case 'warning': if (!refused) notice(result.action.text); break;
        case 'copy': case 'none': case 'quit': break;
      }
    }
    const copiedResult = await copied;
    if (state.view.id !== origin || state.sessionId !== sendingSession || transcript.scroll.generation !== generation) return;
    if (copiedResult && !(result.disposition === 'handled' && result.action.type === 'warning')) notice('error' in copiedResult ? `Copy failed: ${copiedResult.error instanceof Error ? copiedResult.error.message : String(copiedResult.error)}` : `Copied ${copiedResult.characters} characters`);
  }
  catch (error) {
    if (commandTopicSend?.room.sendId === room.sendId) cancelTopicSend();
    if (leaves) commandDraft = undefined;
    // koa can end before its answer to /reload or /restart is out. Without a feed the page already says that it waits for koa.
    if (moves && error instanceof TransportError) {
      const opens = feedOpens;
      setTimeout(() => { if (feedOpen && feedOpens === opens) reportError(error); }, 3000);
      return;
    }
    const root = rootSend && (widgetRoot?.view.id !== origin || widgetRoot.sessionId !== sendingSession) ? widgetRoot : undefined;
    if (root || submissions.get(origin) !== owner) {
      forgetSent();
      if (root && !leaves) restoreQueued([{ text, attachments: files }], state.view.id === root.view.id ? draftKey(inputTarget()) : draftKey({ type: 'new' }, root.view.id, root.sessionId));
      reportError(error); return;
    }
    const destination = user && topic ? restoreKey(origin, topic, sendingSession) : target.type === 'topic' ? restoreKey(origin, target.topic, sendingSession) : key;
    const restoreTarget = owner.deferred.has(submissionKey) ? submissionKey : destination;
    const current = draftKey(inputTarget()) === restoreTarget ? activeBinding().editor.text() : draftText(restoreTarget);
    if (key !== restoreTarget) { draft.sent(files, submitted.attachments); clearDraft(); }
    restoreQueued([{ text: !cleared && current === text || leaves && current ? '' : text, attachments: files }], restoreTarget);
    const restored = draftRecord(restoreTarget);
    if (user && !refusal(error) && restored.text === text && attachmentFiles(restored.attachments).map(file => file.id).join() === ids.join()) {
      restored.resend = { sendId: room.sendId, files: ids, ...(topic && { topic }), ...(uploadLifetime && { lifetime: uploadLifetime }) };
      persistDrafts(sendingSession, restoreTarget);
    }
    transcript.sendResult(sendScope, 'failed', room);
    if (draftKey(inputTarget()) === destination) reportError(error); else notice(error instanceof Error ? error.message : String(error));
  }
  finally { finishSubmission(origin, submissionKey, owner); }
}
element('older').onclick = () => { void transcriptHistory.earlier(); };
for (const type of ['click', 'pointerdown', 'mousedown', 'keydown', 'wheel', 'touchstart', 'touchmove', 'beforeinput', 'drop', 'paste', 'dragenter', 'dragover', 'dragleave']) document.addEventListener(type, event => {
  if (type === 'keydown' && 'key' in event && event.key === 'Escape' && work.close()) { event.preventDefault(); event.stopPropagation(); return; }
  if (!switching) {
    if ((type === 'beforeinput' || type === 'paste') && rowMode()) event.preventDefault();
    return;
  }
  if (typesAhead(event)) return;
  const target = type === 'click' ? event.composedPath().find(target => target instanceof HTMLElement && target.dataset.view) : undefined;
  if (target instanceof HTMLElement && target.dataset.view) viewTo(target.dataset.view);
  event.preventDefault(); event.stopImmediatePropagation();
}, { capture: true, passive: false });
function isTextInput(target: EventTarget | null) { return target instanceof HTMLElement && (target.isContentEditable || !!target.closest('input,textarea,select')); }
const isControl = (target: EventTarget | null) => isTextInput(target) || target instanceof HTMLElement && !!target.closest('button,[role=button],[role=option],[role=listbox],[role=menuitem],a[href]');
function rowsActive() { return document.activeElement === element('items'); }
function mainMarked() { return document.activeElement === fieldHost; }
function rowMode() { return rowsActive() || mainMarked(); }
function clearMainMark() {
  if (!fieldHost.hasAttribute('tabindex')) return;
  fieldHost.removeAttribute('tabindex');
  fieldHost.removeAttribute('role');
  fieldHost.removeAttribute('aria-label');
  if (mainMarked()) fieldHost.blur();
}
function focusMainRow(landing?: 'top' | 'end' | 'edge') {
  fieldHost.setAttribute('tabindex', '-1');
  fieldHost.setAttribute('role', 'group');
  fieldHost.setAttribute('aria-label', allTopics() ? 'New topic, Return edits' : 'Message koa, Return edits');
  fieldHost.focus({ preventScroll: true });
  if (!mainMarked()) { clearMainMark(); return false; }
  if (allTopics()) {
    if (landing === 'top' || !transcript.inboxComposerWhole()) transcript.input({ type: 'land-end' });
  } else if (landing === 'end') transcript.input({ type: 'latest' });
  else if (landing === 'edge') transcript.input({ type: 'input', direction: 'down' });
  return true;
}
function topicsActive() { return element('topics').contains(document.activeElement); }
function focusTopics() {
  if (state.dialogs.length || pickerModel || sessionPicker !== 'closed' || document.querySelector('.lightbox')) return false;
  renderTopics();
  return topicsView.focusList();
}
function returnToComposer() {
  bottomEditor.focus();
  if (allTopics() && !transcript.inboxComposerWhole()) transcript.input({ type: 'land-end' });
}
function leaveTopics() {
  const active = document.activeElement;
  topicsView.closeMenu();
  if (state.view.type === 'job') { if (active instanceof HTMLElement) active.blur(); }
  else returnToComposer();
}
function bodyActive() { return !document.activeElement || document.activeElement === document.body; }
function draftActive() { return activeBinding().editor.hasFocus() || bodyActive(); }
function composerReceivesKeys() {
  const active = document.activeElement;
  return document.hasFocus() && !rowMode() && !fieldHost.inert && !state.dialogs.length && !document.querySelector('.lightbox')
    && (activeBinding().editor.hasFocus() || !isTextInput(active) && !element('topics').contains(active));
}
function composerFocus() { renderDock(dockModel()); }
function focusComposer() { composerFocus(); if (composerReceivesKeys() && !pickerModel && (sessionPicker === 'closed' || sessionsOpen()) && (!isControl(document.activeElement) || activeBinding().editor.hasFocus())) activeBinding().editor.focus(); }
window.addEventListener('focus', () => {
  checkDay();
  if (bodyActive() && fieldHost.hasAttribute('tabindex')) fieldHost.focus({ preventScroll: true });
  else if (!(bodyActive() || rowsActive()) || !transcript.focusMark()) focusComposer();
  schedule();
});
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
  writeLocation(true); flushLocation();
  transcript.cancel();
  const saved: PageMemory = { scroll: { ...transcript.memory(), ...(widgetRoot?.life.type === 'reloading' && { again: true }) }, topics: topics.memory() };
  try { history.replaceState(saved, ''); } catch {}
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { transcript.endSlide(); writeLocation(true); flushLocation(); }
  else checkDay();
  transcript.cancel(); schedule();
});
document.addEventListener('focusin', event => {
  if (event.target !== element('items')) transcript.clearMark();
  if (event.target !== fieldHost) clearMainMark();
  composerFocus(); reportComposer();
});
document.addEventListener('focusout', event => {
  if (document.hasFocus()) {
    if (event.target === element('items')) transcript.clearMark();
    if (event.target === fieldHost) clearMainMark();
  }
  composerFocus(); reportComposer();
});
const previewModifiers = (event: MouseEvent | KeyboardEvent) => event.shiftKey && event.metaKey && !event.ctrlKey && !event.altKey;
const previewHover = (event: KeyboardEvent) => document.documentElement.classList.toggle('preview-modifiers', previewModifiers(event));
document.addEventListener('keyup', event => { previewHover(event); if (event.key === 'Control') { topicWalking = false; invalidateTopics(); } });
window.addEventListener('blur', () => {
  transcript.hideMark(); transcript.endSlide(); topicWalking = false; invalidateTopics(); schedule();
  document.documentElement.classList.remove('preview-modifiers'); composerFocus();
});
document.addEventListener('selectionchange', () => {
  reportComposer();
  selected = copier.pinned();
  transcript.select(selected);
});
element('scroll').addEventListener('pointerdown', () => { transcript.clearMark(); clearMainMark(); });
document.addEventListener('paste', event => {
  if (event.defaultPrevented || switching || rowMode() || draft.paste(event) || !bodyActive() || !composerReceivesKeys()) return;
  const text = event.clipboardData?.getData('text/plain');
  if (text) { event.preventDefault(); returnToComposer(); bottomEditor.insert(text); }
});
const transcriptSelected = (selection: Selection | null) => copier.selected(selection);
const markedSelection = (selection: Selection | null) => (!selection || selection.isCollapsed) && transcript.markedMessage();
function reportComposer() {
  if (localTopicPaint || !window.__koComposer) return;
  const selection = window.getSelection();
  window.__koComposer(state.view.type === 'job'
    ? { type: jobSelected(selection) ? 'prompt_quote' : 'prompt', record: state.view.record }
    : { type: transcriptSelected(selection) || transcript.markedMessage() ? 'quote' : 'focus' });
}
function jobSelected(selection: Selection | null) {
  return selection && !selection.isCollapsed && element('jobv').contains(selection.anchorNode) && element('jobv').contains(selection.focusNode);
}
function quoteSelection() {
  const selection = window.getSelection();
  if (state.view.type === 'job') return window.ko ? { record: state.view.record, ...(selection && jobSelected(selection) ? { quote: selection.toString() } : {}) } : undefined;
  if (selection && !selection.isCollapsed && (activeBinding().host.contains(selection.anchorNode) || activeBinding().host.contains(selection.focusNode))) return;
  const content = copier.content(selection);
  if (content) {
    const { text, selection: selected } = content, binding = activeBinding(), scope = transcript.ctx.detailScope(), revision = binding.draft.revision;
    const anchorNode = selected?.anchorNode, anchorOffset = selected?.anchorOffset, focusNode = selected?.focusNode, focusOffset = selected?.focusOffset;
    const insert = (text: string) => {
      const current = activeBinding();
      if (!text || scope !== transcript.ctx.detailScope() || current.draft !== binding.draft || current.editor !== binding.editor
        || revision !== binding.draft.revision || selected?.anchorNode !== anchorNode || selected?.anchorOffset !== anchorOffset
        || selected?.focusNode !== focusNode || selected?.focusOffset !== focusOffset) return;
      const draft = binding.editor.text();
      selected?.removeAllRanges();
      binding.editor.setText(draft + (draft && !draft.endsWith('\n\n') ? draft.endsWith('\n') ? '\n' : '\n\n' : '') + head(text).replace(/^> $/gm, '>'));
      if (selected) binding.editor.focus(); else returnToComposer();
    };
    if (typeof text === 'string') insert(text);
    else void text.then(insert).catch(reportError);
  } else if (!rowMode()) activeBinding().editor.focus();
}
if (window.ko) window.__koQuoteSelection = quoteSelection;
document.addEventListener('beforecopy', event => { if (markedSelection(getSelection())) event.preventDefault(); });
document.addEventListener('copy', event => {
  const selection = getSelection();
  if (state.view.type === 'job') return;
  const content = copier.content(selection);
  if (!content) return;
  event.preventDefault();
  if (typeof content.text === 'string') {
    event.clipboardData?.setData('text/plain', content.text);
    event.clipboardData?.setData('text/html', content.html);
  } else {
    const text = content.text.then(value => new Blob([value], { type: 'text/plain' }));
    const html = text.then(() => new Blob([content.html], { type: 'text/html' }));
    try { void navigator.clipboard.write([new ClipboardItem({ 'text/plain': text, 'text/html': html })]).catch(reportError); }
    catch (error) { void text.catch(() => {}); void html.catch(() => {}); reportError(error); }
  }
});
document.addEventListener('keydown', event => {
  if (event.target instanceof HTMLElement && element('topics').contains(event.target) && isTextInput(event.target)) return;
  const rows = rowMode();
  if (!event.defaultPrevented && event.key === 'Tab' && event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing && (state.view.type === 'job' || draftActive() || rows) && widgetRoot) {
    topicWalking = true; invalidateTopics(); renderTopics();
    const archived = new Set<string>(widgetRoot.topics.filter(topic => topic.archived).map(topic => topic.id));
    const selection = topics.shown(), current = state.view.type === 'root' ? selection.type === 'all' ? 'all' : selection.topic : topicsView.current();
    const ids = topicsView.order().filter(id => !archived.has(id));
    const index = ids.indexOf(typeof current === 'string' ? current : current?.owner ?? 'all');
    event.preventDefault(); showTopic(ids[index < 0 ? event.shiftKey ? ids.length - 1 : 0 : (index + (event.shiftKey ? -1 : 1) + ids.length) % ids.length]); return;
  }
  if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && (event.key.toLowerCase() === 'c' || /[^\x00-\x7f]/.test(event.key) && event.code === 'KeyC')) { event.preventDefault(); if (state.view.type !== 'job' && !(state.dialogs.length) && !pickerModel && sessionPicker === 'closed' && !editing()) void stop(); return; }
  if (event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey && !event.isComposing && (event.key.toLowerCase() === 'n' || /[^\x00-\x7f]/.test(event.key) && event.code === 'KeyN')) {
    event.preventDefault();
    if (widgetRoot && !state.dialogs.length && !pickerModel && sessionPicker === 'closed' && !editing() && !document.querySelector('.lightbox')) { if (allTopics()) returnToComposer(); else showTopic('all'); }
    return;
  }
  if (!window.ko && !event.defaultPrevented && !event.isComposing && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'o' && (/Mac|iPhone|iPad/.test(navigator.platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) {
    event.preventDefault(); quoteSelection(); return;
  }
  if (sessionsOpen() && !pickerModel) {
    if (!event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.altKey && !event.isComposing && event.key.length === 1 && !isTextInput(event.target)) { event.preventDefault(); activeBinding().editor.focus(); activeBinding().editor.insert(event.key); }
    return;
  }
  previewHover(event);
  if (previewKey(event)) return;
  const available = !event.defaultPrevented && !event.metaKey && !event.isComposing && !state.dialogs.length && !pickerModel && sessionPicker === 'closed';
  if (available && !event.ctrlKey && event.key === 'Escape') {
    if (topicsActive()) { event.preventDefault(); leaveTopics(); return; }
    if (topicsView.closeMenu() || pathRow.closeMenu()) { event.preventDefault(); return; }
    if (rows) { event.preventDefault(); returnToComposer(); return; }
    if (bodyActive() && leaveDraft()) { event.preventDefault(); return; }
  }
  if (available && !event.ctrlKey && !event.altKey) {
    const key = event.key;
    if (rows) {
      if (key === 'PageUp' || key === 'PageDown' || key === ' ') {
        event.preventDefault(); transcript.page(key === 'PageUp' || key === ' ' && event.shiftKey ? 'up' : 'down'); return;
      }
      if (key.length === 1) {
        event.preventDefault();
        if (key.toLowerCase() === 'm') {
          const topic = transcript.markedTopic();
          if (topic !== undefined) markTopicRead(topic);
        }
        return;
      }
      if (!event.shiftKey && (key === 'ArrowUp' || key === 'ArrowDown' || key === 'Home' || key === 'End')) {
        event.preventDefault();
        const inbox = allTopics(), direction = key === 'ArrowUp' ? -1 : key === 'ArrowDown' ? 1 : key === 'Home' ? 'home' : 'end';
        if (direction === (inbox ? 'home' : 'end')) focusMainRow(inbox ? 'top' : 'end');
        else if (mainMarked()) {
          if (direction !== (inbox ? -1 : 1)) transcript.setMark(direction);
        } else if (!transcript.moveMark(direction) && direction === (inbox ? -1 : 1)) focusMainRow('edge');
        return;
      }
      if (key === 'Enter') {
        event.preventDefault();
        if (!event.shiftKey) {
          if (mainMarked()) {
            if (!allTopics() || transcript.inboxComposerVisible()) returnToComposer();
          }
          else {
            const action = transcript.activateMark();
            if (action?.type === 'topic') showTopic(action.topic);
            else if (action?.type === 'reply') { activateInput(action); inline.focus(); }
          }
        }
        return;
      }
    } else if (bodyActive() && composerReceivesKeys()) {
      if (!event.shiftKey && (key === 'ArrowUp' || key === 'ArrowDown')) {
        event.preventDefault(); returnToComposer(); bottomEditor.history(key === 'ArrowUp' ? -1 : 1); return;
      }
      if (key === 'Home' || key === 'End' || key === 'PageUp' || key === 'PageDown') {
        event.preventDefault();
        if (key === 'Home' || key === 'End') transcript.scrollEdge(key === 'Home' ? 'top' : 'bottom');
        else transcript.page(key === 'PageUp' ? 'up' : 'down');
        return;
      }
    }
  }
  if (!event.defaultPrevented && !isControl(event.target) && !rows && (!bodyActive() || state.view.type === 'job')) {
    const direction = ['ArrowUp', 'PageUp', 'Home'].includes(event.key) || event.key === ' ' && event.shiftKey ? 'up'
      : ['ArrowDown', 'PageDown', 'End', ' '].includes(event.key) ? 'down' : undefined;
    if (direction) transcript.input({ type: 'input', direction });
  }
  if (available && !event.ctrlKey && !event.altKey && event.key === 'Tab') {
    if (topicsActive()) { event.preventDefault(); leaveTopics(); return; }
    if (focusTopics()) { event.preventDefault(); return; }
    if (state.view.type !== 'job' && !element('field').inert) { event.preventDefault(); bottomEditor.focus(); }
    return;
  }
  if (available && topicsActive() && !event.ctrlKey && !event.altKey && event.key.length === 1) { event.preventDefault(); return; }
  if (state.view.type === 'job' || !available) return;
  if (event.ctrlKey && !event.altKey && !event.shiftKey) {
    if (event.key === 'g' && (composerReceivesKeys() || rows) && !editing()) { event.preventDefault(); void openEditor(); return; }
    if (event.key === 'd' && composerReceivesKeys() && (activeBinding().editor.hasFocus() || !isControl(event.target)) && !activeBinding().editor.text()) { event.preventDefault(); quit(); }
    return;
  }
  if (event.ctrlKey) return;
  if (!event.shiftKey && !activeBinding().editor.composing()) {
    if (event.key === 'Enter' && composerReceivesKeys() && (activeBinding().editor.hasFocus() || !isControl(event.target))) { event.preventDefault(); void send(activeBinding(), event.altKey ? 'follow_up' : 'prompt'); return; }
    if (event.altKey && event.key === 'ArrowUp' && (rows || composerReceivesKeys() && (activeBinding().editor.hasFocus() || !isControl(event.target)))) { event.preventDefault(); if (state.life.type === 'ready' && !editing() && !isSubmitting()) void takeBack().catch(reportError); return; }
  }
  if (bodyActive() && composerReceivesKeys() && !event.altKey && event.key.length === 1 && !isControl(event.target)) {
    event.preventDefault(); returnToComposer(); bottomEditor.insert(event.key); return;
  }
  if (event.key === 'Enter' && hasFailed() && event.target === document.body) element('exited').querySelector('button')?.click();
  if (event.key === 'Escape') event.preventDefault();
});
element('scroll').onscroll = () => { element('topics').classList.toggle('ko-topics-scrolled', element('scroll').scrollTop > 0); schedule(); };
element('scroll').addEventListener('wheel', event => {
  if (event.deltaY && Math.abs(event.deltaY) >= Math.abs(event.deltaX)) transcript.input({ type: 'input', direction: event.deltaY < 0 ? 'up' : 'down' });
}, { passive: true });
let touchY = 0;
element('scroll').addEventListener('touchstart', event => { touchY = event.touches[0].clientY; }, { passive: true });
element('scroll').addEventListener('touchmove', event => {
  const y = event.touches[0].clientY;
  if (y !== touchY) transcript.input({ type: 'input', direction: y > touchY ? 'up' : 'down' });
  touchY = y;
}, { passive: true });
const layoutObserver = new ResizeObserver(entries => probe ? probe.within('ResizeObserver', () => resized(entries)) : resized(entries));
let dockResize: number | undefined;
function resized(entries: ResizeObserverEntry[]) {
  const dock = entries.find(entry => entry.target === element('dock'));
  if (dock) dockResize = dock.borderBoxSize[0].blockSize;
  schedule();
}
function applyDockResize() {
  const height = dockResize;
  dockResize = undefined;
  if (height !== undefined) { dockResized(height); positionPicker(); }
}
for (const id of ['scroll', 'jobv', 'dock']) layoutObserver.observe(element(id));
function checkDay() {
  const day = localDay(new Date().getTime());
  if (today.getTime() === day) return;
  today = new Date(day);
  topicsDirty = true;
  if (hasFailed()) exited();
  if (sessionPicker === 'list') refreshSessions();
  transcript.refreshParked();
  transcript.refresh();
}
function clock() {
  checkDay();
  job.tick();
  work.tick();
  setTimeout(clock, 1000 - Date.now() % 1000);
}
setTimeout(clock, 1000 - Date.now() % 1000);
window.addEventListener('resize', () => { transcript.endSlide(); positionPicker(); });
window.addEventListener('resize', resizeTopics);
let fontGeneration = 0;
let fontKey: string | undefined;
function readyFonts() {
  const root = document.documentElement, style = getComputedStyle(root);
  const family = style.getPropertyValue('--ko-font-family'), size = style.getPropertyValue('--ko-font-size');
  const key = family + ':' + size;
  if (key === fontKey) return;
  const generation = ++fontGeneration;
  fontKey = key;
  const commit = () => {
    if (generation !== fontGeneration) return;
    root.style.setProperty('--koa-font-size', size);
    root.style.setProperty('--koa-font-family', family);
    resizeTopics();
    dockResized(element('dock').getBoundingClientRect().height);
    transcript.fonts();
  };
  if (family && size) void document.fonts.load(size + ' ' + family).catch(() => []).then(() => document.fonts.ready).then(commit);
  else if (size || family || root.style.getPropertyValue('--koa-font-size') !== '') void Promise.resolve(document.fonts.ready).then(commit);
}
window.addEventListener('ko-theme', readyFonts);
transcript.fonts();
readyFonts();
refreshComposer(); focusComposer(); void connect();
