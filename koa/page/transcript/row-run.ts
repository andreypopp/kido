import { dateAttributes } from '../../../webview/ui/date-label.ts';
import { stepInfo, stepParts, toolArgs, noticeOf, type StepInput } from '../steps.ts';
import { relationWords, type AgentRef, type JobRef, type TopicId } from '../../records.ts';
import { pathArg, type Attachment, type Ref, type WireItem } from '../../koa-records.ts';
import { failedBlock, runParts, sourceKey, type Source } from '../../runs.ts';
import { sessionOf } from '../../koa-records.ts';
import { url } from '../../../webview/app/client.ts';
import { attachment, image, stepFile } from '../../koa-files.ts';
import { displayPath } from '../../path-token.ts';
import { disclosure, node, setText, type Ctx, type RowView } from './dom.ts';
import { prose, mentionOf, timestamp } from './row-text.ts';
import { noticeRow } from './row-plain.ts';
import { refKey, runFold, sourceRef, type Row, type RunSummary } from './rows.ts';

type ImageRef = NonNullable<Extract<Extract<WireItem, { kind: 'assistant' }>['blocks'][number], { type: 'tool' }>['state'] extends infer S
  ? S extends { result?: { images: infer I } } ? I : never : never>[number];
export type Step = StepInput & { key: string };
type Entry = { step: Step; value: Step & { args: Record<string, unknown>; file: string | undefined }; info: ReturnType<typeof stepInfo> };
type StepMarks = {
  key: string; shape: string; links: string; cwd: string; card?: NonNullable<ReturnType<typeof stepInfo>['card']>; child: HTMLElement; sum: HTMLElement;
    name?: HTMLElement;
  label: HTMLElement; tail: HTMLElement[]; tailKey: string; result: HTMLElement; time: HTMLElement; detail: HTMLElement; current: Step;
  file?: string; postName?: HTMLElement; show?: () => void; images?: ReturnType<typeof thumbnails>;
};
type RunMarks = { summary: HTMLElement; names: HTMLElement; steps: StepMarks[]; label?: string };

const cwdOf = (ctx: Ctx) => { const { cwd, home } = ctx.host.state(); return displayPath(cwd, home); };
export const duration = (ms: number | undefined) => ms === undefined ? '' : ms < 100 ? Math.round(ms) + 'ms' : ms >= 60000 ? Math.floor(ms / 60000)
  + 'm' + String(Math.floor(ms / 1000) % 60).padStart(2, '0') + 's' : Number((ms / 1000).toFixed(1)) + 's';
export const worked = (ms: number) => { const seconds = Math.max(1, Math.ceil(ms / 1000)); return seconds < 60 ? seconds + 's' : seconds < 3600
  ? Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's' : Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds % 3600 / 60) + 'm'; };
const stepShape = (step: Step) => step.kind !== 'block' ? step.kind : step.block.type === 'tool' ? 'tool:' + step.block.name : step.block.type;
export const stepFailed = (step: Step) => step.kind === 'block' && failedBlock(step.block);

function who(ctx: Ctx, ref: AgentRef) {
  const state = ctx.host.state();
  const agent = (ref.session ? state.agents.find(agent => agent.target.type === 'view' && agent.target.id === ref.session) : undefined)
    ?? state.agents.find(agent => agent.name === ref.name);
  if (!agent) { const gone = node('span', '@' + ref.name, 'ko-mention'); gone.title = 'ended'; return gone; }
  const { kind, id, title } = mentionOf(agent), link = node('a', '@' + ref.name, 'ko-mention');
  link.href = '#' + kind + ':' + agent.name; link.title = title; link.setAttribute('data-' + kind, id);
  return link;
}
function agentLead(ctx: Ctx, card: NonNullable<ReturnType<typeof stepInfo>['card']>, label: string) {
  const lead = node('span', undefined, 'agent-name');
  const ref = card.direction === 'in' ? card.from : card.to;
  lead.append(label.slice(0, label.lastIndexOf('@')), who(ctx, ref));
  if (card.direction === 'in' && 'relation' in card.inbound && card.inbound.relation) lead.append(' ', node('span', relationWords[card.inbound.relation],
    'rel'));
  return lead;
}
function jobOpen(ctx: Ctx, ref: JobRef) {
  const link = node('a', 'open', 'jopen');
  link.dataset.job = ref.id;
  link.hidden = !ctx.host.state().jobs.includes(ref.id);
  link.onclick = event => { event.preventDefault(); event.stopPropagation(); ctx.host.openJob(ref.id); };
  return link;
}

const imageUpdates = new WeakMap<HTMLButtonElement, () => void>();

export function rescopeImages(root: HTMLElement): void {
  for (const thumb of root.querySelectorAll<HTMLButtonElement>('.ko-image')) imageUpdates.get(thumb)?.();
}
export function thumbnails(ctx: Ctx, refs: readonly (ImageRef | Extract<Attachment, { kind: 'image' }>)[], slots: Map<string, HTMLButtonElement>,
  name?: string) {
  const view = node('div', undefined, 'thumbs');
  return { view, load() {
    if (view.childNodes.length) return;
    for (const ref of refs) {
      const key = 'image:' + ref.id;
      const saved = slots.get(key);
      const thumb = saved ?? node('button', undefined, 'thumb ko-image ko-image-loading');
      if (!saved) { thumb.type = 'button'; thumb.append(node('img')); slots.set(key, thumb); }
      const img = thumb.firstElementChild;
      if (!(img instanceof HTMLImageElement)) throw Error('Invalid image slot');
      const source = () => 'kind' in ref ? url(attachment, { id: ref.id })
        : url(image, sessionOf(ctx.host.state()), ref.id, { epoch: ctx.host.epoch(), revision: ref.revision });
      const update = () => {
        const src = source();
        if (img.getAttribute('src') === src) return;
        thumb.classList.remove('gone',
          'ko-image-gone'); thumb.classList.add('ko-image-loading'); thumb.removeAttribute('role'); thumb.removeAttribute('title'); thumb.disabled = false;
        while (thumb.children.length > 1) thumb.lastElementChild?.remove();
        const size = ref.width && ref.height ? ref.width + '×' + ref.height : '';
        thumb.setAttribute('aria-label', 'Preview image' + (size ? ' ' + size : ''));
        img.alt = ''; img.hidden = false;
        if (ref.width && ref.height) { img.width = ref.width; img.height = ref.height; img.style.setProperty('--w', ref.width + 'px');
          img.style.setProperty('--r', String(ref.width / ref.height)); }
        else { img.removeAttribute('width'); img.removeAttribute('height'); img.style.removeProperty('--w'); img.style.removeProperty('--r'); }
        const target = thumb;
        img.onload = () => { target.classList.remove('ko-image-loading'); };
        img.onerror = () => {
          if (target.classList.contains('gone')) return;
          target.classList.remove('ko-image-loading'); target.classList.add('gone', 'ko-image-gone'); target.setAttribute('role',
            'img'); target.setAttribute('aria-label', 'Image unavailable'); target.title = 'Image unavailable'; target.disabled = true;
          img.hidden = true; target.append(node('span', 'Image unavailable'));
        };
        img.setAttribute('src', src);
      };
      imageUpdates.set(thumb, update);
      update();
      const target = thumb;
      target.onclick = () => { if (!target.disabled) ctx.host.preview(source(), target, 'image', name, 'kind' in ref ? ref.size : ref.bytes); };
      view.append(thumb);
    }
  } };
}

export function fold(ctx: Ctx, view: HTMLElement, key: string, line: HTMLElement, details: HTMLElement, show?: () => void, className = 'ko-run-open',
  changed?: () => void, lazy?: { mark: HTMLElement; refs(): readonly Ref[]; status(state: 'idle' | 'breathe' | 'error'): void }) {
  const ready = () => !lazy || lazy.refs().every(ref => ctx.details(ref));
  view.classList.toggle(className, ctx.folds.get(key) === true && ready());
  line.setAttribute('role', 'button'); line.tabIndex = -1;
  const apply = (open: boolean) => { ctx.folds.set(key, open);
    view.classList.toggle(className, open); line.setAttribute('aria-expanded', String(open)); if (open) show?.(); changed?.(); ctx.mark(view); };
  line.setAttribute('aria-expanded', String(view.classList.contains(className)));
  const reader = lazy && disclosure(ctx, line, lazy.mark, lazy.refs, () => apply(true), state => {
    if (state === 'error') ctx.folds.set(key, false);
    lazy.status(state);
  });
  const toggle = () => {
    if (view.classList.contains('no-detail')) return;
    if (view.classList.contains(className)) { reader?.cancel(); ctx.toggle(line, () => apply(false)); }
    else if (reader) { if (!reader.start()) ctx.folds.set(key, false); }
    else ctx.toggle(line, () => apply(true));
  };
  ctx.openers.set(key, { view, open: () => { if (!view.classList.contains(className)) toggle(); } });
  line.onclick = event => { if (!(event?.target instanceof Element && event.target.closest('a'))) toggle(); };
  line.onkeydown = event => { if (!(event.target instanceof Element && event.target.closest('a')) && !event.metaKey && !event.ctrlKey
    && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); toggle(); } };
  if (view !== line && line.parentNode !== view) view.append(line);
  view.append(details);
  if (view.classList.contains(className)) show?.();
  return {
    update() {
      if (reader) {
        const kept = ctx.folds.get(key) === true;
        if (kept && !ready()) { view.classList.remove(className); line.setAttribute('aria-expanded', 'false'); }
        queueMicrotask(() => { if (line.isConnected) reader.update(ctx.folds.get(key) === true && !ready()); });
      }
      return view.classList.contains(className);
    },
    dispose() { reader?.cancel(); if (ctx.openers.get(key)?.view === view) ctx.openers.delete(key); },
  };
}

export function bareRun() {
  const row = node('div', undefined, 'ko-run transcript-run'), line = node('div', undefined, 'ko-run-line'), sum = node('span', undefined,
    'ko-run-summary');
  line.append(sum); row.append(line); return { row, line, sum };
}

function stepMarks(ctx: Ctx, step: Step): StepMarks {
  const child = node('div', undefined, 'ko-run step'), row = node('div', undefined, 'ko-run-line'), sum = node('span', undefined, 'ko-run-summary');
  const block = step.kind === 'block' ? step.block : undefined;
  const name = block?.type === 'tool' && !block.agent && block.name !== 'async_bash' && (block.name === 'bash' || stepInfo({ ...step,
    args: {} }).labelClass === 'path') ? node('span', block.name) : undefined;
  const label = node('span'), result = node('span'), time = node('span'), outcome = node('span', undefined, 'outcome'), detail = node('div', undefined,
    'ko-run-body');
  if (name) sum.append(name, ' ');
  sum.append(label, ' '); outcome.append(result, time); row.append(node('span', '›', 'ko-run-mark'), sum, outcome);
  const marks: StepMarks = { key: step.key, shape: stepShape(step), links: '', cwd: '', child, sum, name, label, tail: [], tailKey: '', result, time, detail,
    current: step };
  fold(ctx, child, step.key, row, detail, () => marks.show?.());
  return marks;
}

function stepDetail(ctx: Ctx, marks: StepMarks, step: Entry['value'], info: ReturnType<typeof stepInfo>, slots: Map<string, HTMLButtonElement>) {
  const block = step.kind === 'block' ? step.block : undefined, nodes: Node[] = [];
  const refs = block?.type === 'tool' && 'result' in block.state ? block.state.result?.images : undefined;
  marks.images = refs?.length ? thumbnails(ctx, refs, slots, step.file) : undefined;
  let diff: HTMLElement | undefined;
  for (const part of stepParts(step, info, cwdOf(ctx), !!marks.images)) {
    switch (part.kind) {
      case 'notice': { const body = noticeRow(ctx, part.row, true); if (body.childNodes.length) nodes.push(body); break; }
      case 'agent': { const body = prose(ctx, undefined, part.text, true, undefined, 'agent'); body.className = 'agent-body ko-prose'; nodes.push(body);
        break; }
      case 'job': { const head = node('div', undefined, 'job-head'); head.append(jobOpen(ctx, part.job)); nodes.push(head, node('pre', part.text,
        'ko-run-output')); if (part.facts) nodes.push(node('div', part.facts, 'delta')); break; }
      case 'prose': { const body = prose(ctx, step.key + ':post', part.text, step.item.final, undefined, 'output');
        body.className = 'think output-body ko-prose ko-prose-quiet'; nodes.push(body); break; }
      case 'redacted': nodes.push(node('div', part.text, 'think redacted')); break;
      case 'head': diff = node('div', undefined, 'ko-diff-lines'); diff.append(node('div', part.text, 'ko-diff-head')); nodes.push(diff); break;
      case 'diff': { const row = node('div', part.mark + part.text, 'ko-diff-line' + (part.change === 'ctx' ? '' : ' ko-diff-' + part.change));
        diff?.append(row); break; }
      case 'command': nodes.push(node('pre', part.text, 'ko-run-output')); break;
      case 'cwd': nodes.push(node('div', part.text, 'kv')); break;
      case 'log': { const log = node('div', 'log: ' + part.job.log, 'delta'); log.append(' ', jobOpen(ctx, part.job)); nodes.push(log); break; }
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
  if (!disclosure) { marks.child.classList.remove('ko-run-open'); ctx.folds.delete(step.key); line?.removeAttribute('role');
    line?.removeAttribute('aria-expanded'); }
  else { line?.setAttribute('role', 'button'); line?.setAttribute('aria-expanded', String(ctx.folds.get(step.key) === true)); }
  noticeDisclosure(ctx, marks);
}

function noticeDisclosure(ctx: Ctx, marks: StepMarks) {
  if (marks.current.kind !== 'notice') return;
  const full = (marks.detail.textContent ?? '').replace(/\s+/g, ' ').trim(), label = (marks.label.textContent ?? '').replace(/\s+/g, ' ').trim();
  const more = !!full && (!label.includes(full) || marks.sum.scrollWidth > marks.sum.clientWidth), line = marks.child.firstElementChild;
  marks.child.classList.toggle('no-detail', !more);
  if (more) { line?.setAttribute('role', 'button'); line?.setAttribute('aria-expanded', String(ctx.folds.get(marks.key) === true)); }
  else { marks.child.classList.remove('ko-run-open'); ctx.folds.delete(marks.key); line?.removeAttribute('role'); line?.removeAttribute('aria-expanded'); }
}

export const stepDuration = (step: Step, aborted = false) => {
  if (step.kind !== 'block') return undefined;
  const block = step.block, ended = block.ended ?? (aborted ? step.item.ended : undefined);
  return (block.type === 'tool' ? block.durationMs : undefined) ?? (block.started !== undefined && ended !== undefined ? ended - block.started : undefined);
};
function stepTime(marks: StepMarks, step: Step, info: ReturnType<typeof stepInfo>) {
  const error = stepFailed(step) || info.failed, result = info.aborted ? 'aborted' : '';
  setText(marks.result, result); marks.result.className = error ? 'ko-run-error' : '';
  setText(marks.time, step.kind !== 'block' ? timestamp(step.item.at) : (result ? ' ' : '') + duration(stepDuration(step, !!info.aborted)));
  marks.time.title = step.kind === 'block' ? '' : dateAttributes(step.item.at).title ?? '';
  marks.time.className = 'ko-time' + (step.kind === 'block' && !info.card && error ? ' ko-run-error' : '');
}

function patchStep(ctx: Ctx, marks: StepMarks, entry: Entry, links: string, slots: Map<string, HTMLButtonElement>) {
  const { value: step, info } = entry, block = step.kind === 'block' ? step.block : undefined, error = stepFailed(step) || info.failed;
  const previous = marks.current, cwd = block?.type === 'tool' && block.name === 'bash' ? cwdOf(ctx) : '';
  const changed = step.kind === 'block' ? previous.kind !== 'block' || previous.block !== step.block : previous.kind !== step.kind
    || previous.item !== step.item;
  const detailsChanged = (info.card ? marks.card !== info.card || marks.links !== links : changed || marks.cwd !== cwd) || !marks.tail.length;
  marks.current = step;
  if (step.file !== marks.file) {
    marks.file = step.file;
    if (step.file && step.kind === 'block') {
      const { item: { seq }, index } = step;
      ctx.host.previewFile(marks.label, () => url(stepFile, sessionOf(ctx.host.state()), seq, index));
    }
    else marks.label.onmousedown = marks.label.onclick = null;
  }
  if (marks.name) marks.name.className = 'ko-run-name' + (error ? ' ko-run-error' : '');
  const labelClass = (info.labelClass === 'name' ? 'ko-run-name' : info.labelClass === 'cmd' ? 'ko-run-command' : info.labelClass === 'path'
    ? 'ko-run-path' : info.labelClass) + (error ? ' ko-run-error' : '');
  marks.label.className = marks.file ? labelClass + ' preview-file' : labelClass;
  if (info.card && (marks.card !== info.card || marks.links !== links)) marks.label.replaceChildren(...agentLead(ctx, info.card, info.label).childNodes);
  else if (!info.card && info.post) {
    const post = info.post.destination, tag = post.type === 'topic' ? 'a' : 'span';
    if (marks.postName?.tagName !== tag.toUpperCase()) {
      const name = node(tag, undefined, 'post-name'); marks.postName = name;
      if (post.type === 'topic') { name.setAttribute('href', '#'); name.onclick = event => { event.preventDefault(); event.stopPropagation();
        const current = marks.current; if (current.kind === 'block' && current.block.type === 'tool'
          && current.block.post?.type === 'topic') ctx.host.showTopic(current.block.post.topic); }; }
      marks.label.replaceChildren(info.post.prefix, name);
    }
    const name = marks.postName;
    if (name) { setText(name, info.post.name); if (post.type === 'topic') { const state = ctx.host.state(), topic = 'topics' in state
      ? state.topics.find(topic =>
        topic.id === post.topic) : undefined, colour = String(topic?.colour ?? 'new');
          if (name.dataset.topicColour !== colour) name.dataset.topicColour = colour; } }
  } else if (!info.card) setText(marks.label, info.label);
  for (const mention of marks.label.querySelectorAll('.ko-mention')) mention.classList.toggle('ko-run-error', !!error);
  marks.card = info.card; marks.links = links; marks.cwd = cwd;
  if (marks.tailKey !== info.detail || !marks.tail.length) {
    marks.tailKey = info.detail;
    for (const old of marks.tail) old.remove();
    const counts = info.detail.match(/^\+(\d+) −(\d+)$/);
    marks.tail = counts ? [node('span', '+' + counts[1], 'added'), node('span', ' '), node('span', '−' + counts[2], 'ko-run-error')] : [node('span',
      info.detail, info.card ? 'agent-preview' : step.kind === 'job' && error ? 'delta ko-run-error' : 'delta')];
    marks.sum.append(...marks.tail);
  }
  stepTime(marks, step, info);
  if (detailsChanged) {
    const thinking = block?.type === 'thinking' && !block.redacted || block?.type === 'output';
    if (!thinking && !info.post) stepDetail(ctx, marks, step, info, slots);
    marks.show = info.post ? () => stepDetail(ctx, marks, step, info, slots) : thinking ? () => {
      const current = marks.current;
      if (current.kind !== 'block' || !['thinking', 'output'].includes(current.block.type) || !('text' in current.block) || !current.block.text) return;
      const view = prose(ctx, current.key, current.block.text, current.item.final, undefined, current.block.type === 'output'
        ? 'output' : 'plain'); view.className = 'think ko-prose ko-prose-quiet' + (current.block.type === 'output' ? ' output-body' : '');
      if (marks.detail.firstChild !== view) marks.detail.replaceChildren(view);
    } : marks.images?.load;
  }
  if (ctx.folds.get(step.key)) marks.show?.();
}

export function entries(ctx: Ctx, input: Step[]): Entry[] {
  return input.map(step => { const block = step.kind === 'block' ? step.block : undefined; const value = { ...step, args: block?.type === 'tool'
    ? toolArgs(block) : {}, file: block ? pathArg(block) : undefined }; return { step, value, info: stepInfo(value, (id: TopicId) =>
      ctx.host.topicName(id)) }; });
}

function patchRunLine(marks: RunMarks, summary: RunSummary) {
  marks.names.className = 'names worked' + (summary.failed ? ' ko-run-error' : '');
  const elapsed = summary.elapsed ?? (summary.span && summary.span.end - summary.span.start);
  const duration = elapsed === undefined ? undefined : worked(elapsed);
  const label = (duration ? 'Worked for ' + duration : 'Worked') + (summary.aborted ? ' · aborted' : '');
  if (label === marks.label) return;
  marks.label = label;
  marks.names.replaceChildren(...duration ? ['Worked for ', node('span', duration, 'dur')] : ['Worked']);
  if (summary.aborted) marks.names.append(' ', node('span', '· aborted', 'ab'));
  marks.summary.parentElement?.setAttribute('aria-label', label);
}

export function stepsOf(lookup: (seq: number) => WireItem | undefined, sources: readonly Source[], offset = 0): Step[] {
  return sources.flatMap((source): Step[] => {
    const item = lookup(source.seq), key = sourceKey(source.kind === 'block' ? { ...source, index: source.index + offset } : source);
    if (!item) return [];
    if (source.kind === 'block') { const block = item.kind === 'assistant' ? item.blocks[source.index] : undefined; return item.kind === 'assistant' && block
      && block.type !== 'text' ? [{ kind: 'block', item, block, index: source.index + offset, key }] : []; }
    if (item.kind === 'agent') return [{ kind: 'agent', item, key }];
    if (item.kind === 'job') return [{ kind: 'job', item, key }];
    const row = noticeOf(item);
    return row ? [{ kind: 'notice', item, row, key }] : [];
  });
}

function runView(ctx: Ctx, key: string, changed: () => void, refs: () => readonly Ref[]) {
  const slots = new Map<string, HTMLButtonElement>();
  const { row: view, line, sum: summary } = bareRun(), names = node('span', undefined, 'names'), children = node('div', undefined, 'ko-run-steps');
  const mark = node('span', '›', 'ko-run-mark'), failure = node('span'), words = node('span', 'did not load', 'ko-load-error');
  line.insertBefore(mark, summary); summary.insertBefore(names, summary.firstChild); summary.append(failure);
  const marks: RunMarks = { summary, names, steps: [] };
  const opened = fold(ctx, view, key, line, children, undefined, 'ko-run-open', changed, { refs, mark, status(state) {
    if (state === 'error') failure.replaceChildren(' · ', words); else failure.replaceChildren();
  } });
  let previous: string | undefined;
  const remove = (record: StepMarks) => {
    ctx.openers.delete(record.key);
    for (const pre of record.child.querySelectorAll<HTMLElement>('[data-fence-key]')) {
      if (pre.dataset.fenceKey !== undefined) ctx.fenceOpeners.delete(pre.dataset.fenceKey);
    }
    ctx.texts.delete(record.key); ctx.texts.delete(record.key + ':post');
    record.child.remove();
  };
  const patch = (summary: RunSummary, steps: () => Step[], relayout: boolean) => {
    patchRunLine(marks, summary);
    if (!opened.update()) {
      for (const record of marks.steps) remove(record);
      marks.steps = []; slots.clear(); previous = undefined; return;
    }
    const input = steps();
    const links = JSON.stringify(ctx.host.state().agents), cwd = cwdOf(ctx), signature = links + cwd + input.map(step =>
      step.key).join();
    const list = entries(ctx, input), known = new Map(marks.steps.map(record => [record.key, record]));
    const same = previous === signature && marks.steps.length === input.length && input.every((step, index) => {
      const old = marks.steps[index].current;
      return old.key === step.key && (step.kind === 'block'
        ? old.kind === 'block' && old.block === step.block && old.item.final === step.item.final && old.item.stop === step.item.stop
          && old.item.ended === step.item.ended
        : old.kind === step.kind && old.item === step.item);
    });
    previous = signature;
    if (!same || relayout) {
      marks.steps = list.map(entry => {
        let record = known.get(entry.step.key); known.delete(entry.step.key);
        if (record && record.shape !== stepShape(entry.step)) { remove(record); record = undefined; }
        record ??= stepMarks(ctx, entry.step); patchStep(ctx, record, entry, links, slots);
        if (entry.value.kind === 'agent') record.child.dataset.turnSeq = String(entry.value.item.seq);
        return record;
      });
      for (const old of known.values()) remove(old);
      marks.steps.forEach((record, index) => { if (children.children[index] !== record.child) children.insertBefore(record.child,
        children.children[index] ?? null); });
      for (const record of marks.steps) noticeDisclosure(ctx, record);
    } else input.forEach((step, index) => { marks.steps[index].current = step; });
  };
  return { view, patch, dispose: opened.dispose };
}

export function runRow(ctx: Ctx, row: Extract<Row, { kind: 'run' }>): RowView {
  const el = node('div');
  const run = runView(ctx, runFold(row.owner), () => { if (row.trailing) ctx.trailing(row.seq, ctx.folds.get(runFold(row.owner)) === true);
    else self.update(row, false); }, () => row.refs);
  el.append(run.view);
  let expandedTrail = false;
  const self: RowView = {
    el,
    update(next, relayout) {
      if (next.kind !== 'run') return;
      row = next;
      el.dataset.seq = String(row.seq);
      if (!ctx.folds.get(runFold(row.owner))) expandedTrail = false;
      run.patch(row.summary, () => {
        const seen = new Set<string>();
        const steps = row.steps.flatMap(source => {
          const ref = sourceRef(ctx.item(source.seq), source);
          if (!ref) return stepsOf(seq => ctx.item(seq), [source]);
          const key = refKey(ref);
          if (seen.has(key)) return [];
          seen.add(key);
          return (ctx.details(ref) ?? []).flatMap(raw => {
            const item = ctx.show(raw);
            return stepsOf(() => item, runParts(item).flatMap(part => part.kind === 'boundary' ? [] : [part.source]), ref.part);
          });
        });
        if (row.trailing && !expandedTrail) {
          for (const step of steps) ctx.folds.set(step.key, true);
          expandedTrail = true;
        }
        return steps;
      }, relayout);
      ctx.mark(el);
    },
    dispose: run.dispose,
  };
  return self;
}
