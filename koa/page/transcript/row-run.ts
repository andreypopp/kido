import { dateAttributes } from '../../../webview/ui/date-label.ts';
import { stepsOf } from '../../steps.ts';
import { relationWords, type AgentRef, type JobRef } from '../../records.ts';
import { sessionOf, type Attachment, type ImageRef, type Ref, type Step, type StepLabel } from '../../koa-records.ts';
import { postPrefix } from '../find.ts';
import { url } from '../../../webview/app/client.ts';
import { attachment, image, stepFile } from '../../koa-files.ts';
import { displayPath } from '../../path-token.ts';
import { disclosure, node, setText, type Ctx, type RowView } from './dom.ts';
import { prose, mentionOf, timestamp } from './row-text.ts';
import { noticeRow } from './row-plain.ts';
import { refKey, sourceRef, type Row, type RunSummary } from '../../rows.ts';
import { sourceKey, type Source } from '../../runs.ts';

type StepMarks = {
  key: string; links: string; cwd: string; child: HTMLElement; sum: HTMLElement; name?: HTMLElement;
  label: HTMLElement; tail: HTMLElement[]; tailKey: string; result: HTMLElement; time: HTMLElement; detail: HTMLElement; current: Step;
  file?: boolean; postName?: HTMLElement; show?: () => void; images?: ReturnType<typeof thumbnails>;
};
type RunMarks = { summary: HTMLElement; names: HTMLElement; steps: StepMarks[]; label?: string };

const cwdOf = (ctx: Ctx) => { const { cwd, home } = ctx.host.state(); return displayPath(cwd, home); };
export const duration = (ms: number | undefined) => ms === undefined ? '' : ms < 100 ? Math.round(ms) + 'ms' : ms >= 60000 ? Math.floor(ms / 60000)
  + 'm' + String(Math.floor(ms / 1000) % 60).padStart(2, '0') + 's' : Number((ms / 1000).toFixed(1)) + 's';
export const worked = (ms: number) => { const seconds = Math.max(1, Math.ceil(ms / 1000)); return seconds < 60 ? seconds + 's' : seconds < 3600
  ? Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's' : Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds % 3600 / 60) + 'm'; };
const diffMark = { ctx: '', del: '−', add: '+' };
const labelClasses: Record<StepLabel, string> = {
  name: 'ko-run-name', command: 'ko-run-command', path: 'ko-run-path', plain: '',
  agent: 'agent-name', job: 'job-name', post: 'post-step', notice: 'notice',
};

function who(ctx: Ctx, ref: AgentRef) {
  const state = ctx.host.state();
  const agent = (ref.session ? state.agents.find(agent => agent.target.type === 'view' && agent.target.id === ref.session) : undefined)
    ?? state.agents.find(agent => agent.name === ref.name);
  if (!agent) { const gone = node('span', '@' + ref.name, 'ko-mention'); gone.title = 'ended'; return gone; }
  const { kind, id, title } = mentionOf(agent), link = node('a', '@' + ref.name, 'ko-mention');
  link.href = '#' + kind + ':' + agent.name; link.title = title; link.setAttribute('data-' + kind, id);
  return link;
}
function agentLead(ctx: Ctx, agent: NonNullable<Step['agent']>, label: string) {
  const lead = node('span', undefined, 'agent-name');
  lead.append(label.slice(0, label.lastIndexOf('@')), who(ctx, agent.ref));
  if (agent.relation) lead.append(' ', node('span', relationWords[agent.relation], 'rel'));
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
  const name = step.name ? node('span', step.name) : undefined;
  const label = node('span'), result = node('span'), time = node('span'), outcome = node('span', undefined, 'outcome'), detail = node('div', undefined,
    'ko-run-body');
  if (name) sum.append(name, ' ');
  sum.append(label, ' '); outcome.append(result, time); row.append(node('span', '›', 'ko-run-mark'), sum, outcome);
  const marks: StepMarks = { key: step.key, links: '', cwd: '', child, sum, name, label, tail: [], tailKey: '', result, time, detail,
    current: step };
  fold(ctx, child, step.key, row, detail, () => marks.show?.());
  return marks;
}

function stepDetail(ctx: Ctx, marks: StepMarks, step: Step, slots: Map<string, HTMLButtonElement>) {
  const nodes: Node[] = [];
  marks.images = step.images.length ? thumbnails(ctx, step.images, slots, step.file ? step.label : undefined) : undefined;
  let diff: HTMLElement | undefined;
  for (const part of step.parts) {
    switch (part.kind) {
      case 'notice': { const body = noticeRow(ctx, part.row, true); if (body.childNodes.length) nodes.push(body); break; }
      case 'agent': { const body = prose(ctx, undefined, part.text, true, undefined, 'agent'); body.className = 'agent-body ko-prose'; nodes.push(body);
        break; }
      case 'job': { const head = node('div', undefined, 'job-head'); head.append(jobOpen(ctx, part.job)); nodes.push(head, node('pre', part.text,
        'ko-run-output')); if (part.facts) nodes.push(node('div', part.facts, 'delta')); break; }
      case 'prose': { const body = prose(ctx, step.key + ':post', part.text, step.final, undefined, 'output');
        body.className = 'think output-body ko-prose ko-prose-quiet'; nodes.push(body); break; }
      case 'redacted': nodes.push(node('div', part.text, 'think redacted')); break;
      case 'head': diff = node('div', undefined, 'ko-diff-lines'); diff.append(node('div', part.text, 'ko-diff-head')); nodes.push(diff); break;
      case 'diff': { const row = node('div', diffMark[part.change] + part.text, 'ko-diff-line' + (part.change === 'ctx' ? '' : ' ko-diff-' + part.change));
        diff?.append(row); break; }
      case 'command': nodes.push(node('pre', part.text, 'ko-run-output')); break;
      case 'cwd': nodes.push(node('div', 'cwd ' + cwdOf(ctx), 'kv')); break;
      case 'log': { const log = node('div', 'log: ' + part.job.log, 'delta'); log.append(' ', jobOpen(ctx, part.job)); nodes.push(log); break; }
      case 'result': nodes.push(node(part.note ? 'div' : 'pre', part.text, part.note ? 'note' : 'ko-run-output')); break;
      case 'cut': nodes.push(node('div', part.text, 'delta')); break;
    }
  }
  marks.child.classList.toggle('agent-step', !!step.agent);
  marks.child.classList.toggle('job-step', step.kind === 'job');
  if (marks.images) { if (step.large) marks.images.view.classList.add('large'); nodes.push(marks.images.view); }
  marks.detail.replaceChildren(...nodes);
  const disclosure = nodes.length > 0;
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

function stepTime(marks: StepMarks, step: Step, today: Date) {
  const { time, failed, aborted } = step, result = aborted ? 'aborted' : '';
  setText(marks.result, result); marks.result.className = failed ? 'ko-run-error' : '';
  setText(marks.time, time.type === 'at' ? timestamp(time.at, today) : (result ? ' ' : '') + duration(time.ms));
  marks.time.title = time.type === 'span' ? '' : dateAttributes(time.at).title ?? '';
  marks.time.className = 'ko-time' + (time.type === 'span' && !step.agent && failed ? ' ko-run-error' : '');
}

function patchStep(ctx: Ctx, marks: StepMarks, step: Step, links: string, slots: Map<string, HTMLButtonElement>) {
  const { agent, post, failed, detail, delta } = step, previous = marks.current, cwd = step.tool === 'bash' ? cwdOf(ctx) : '';
  const agentChanged = !!agent && (previous !== step || marks.links !== links);
  const detailsChanged = !marks.tail.length || previous !== step || agentChanged || marks.cwd !== cwd;
  marks.current = step;
  if (step.file !== marks.file) {
    marks.file = step.file;
    if (step.file && step.source.kind === 'block') {
      const { seq, index } = step.source;
      ctx.host.previewFile(marks.label, () => url(stepFile, sessionOf(ctx.host.state()), seq, index));
    } else marks.label.onmousedown = marks.label.onclick = null;
  }
  if (marks.name) marks.name.className = 'ko-run-name' + (failed ? ' ko-run-error' : '');
  marks.label.className = labelClasses[step.labelKind] + (step.level ? ' ' + step.level : '') + (failed ? ' ko-run-error' : '')
    + (step.file ? ' preview-file' : '');
  if (agent && (agentChanged || !marks.tail.length)) marks.label.replaceChildren(...agentLead(ctx, agent, step.label).childNodes);
  else if (!agent && post) {
    const tag = post.type === 'topic' ? 'a' : 'span';
    if (marks.postName?.tagName !== tag.toUpperCase()) {
      const name = node(tag, undefined, 'post-name'); marks.postName = name;
      if (post.type === 'topic') { name.setAttribute('href', '#'); name.onclick = event => { event.preventDefault(); event.stopPropagation();
        const current = marks.current.post; if (current?.type === 'topic') ctx.host.showTopic(current.topic); }; }
      marks.label.replaceChildren(postPrefix, name);
    }
    const name = marks.postName;
    if (name) { setText(name, post.type === 'name' ? post.name : ctx.host.topicName(post.topic));
      if (post.type === 'topic') { const colour = 'topics' in ctx.host.state() ? ctx.host.topicColour(post.topic) : 'new';
        if (name.dataset.topicColour !== colour) name.dataset.topicColour = colour; }
    }
  } else if (!agent) { setText(marks.label, step.label); marks.postName = undefined; }
  for (const mention of marks.label.querySelectorAll('.ko-mention')) mention.classList.toggle('ko-run-error', failed);
  marks.links = links; marks.cwd = cwd;
  const tailClass = agent ? 'agent-preview' : step.kind === 'job' && failed ? 'delta ko-run-error' : 'delta';
  const tailKey = tailClass + ':' + detail;
  if (marks.tailKey !== tailKey) {
    marks.tailKey = tailKey;
    for (const old of marks.tail) old.remove();
    marks.tail = delta ? [node('span', '+' + delta.added, 'added'), node('span', ' '), node('span', '−' + delta.removed, 'ko-run-error')]
      : [node('span', detail, tailClass)];
    marks.sum.append(...marks.tail);
  }
  stepTime(marks, step, ctx.host.today());
  if (detailsChanged) {
    if (!step.body && !post) stepDetail(ctx, marks, step, slots);
    marks.show = post ? () => stepDetail(ctx, marks, marks.current, slots) : step.body ? () => {
      const current = marks.current, body = current.body;
      if (!body?.text) return;
      const view = prose(ctx, current.key, body.text, current.final, undefined, body.style);
      view.className = 'think ko-prose ko-prose-quiet' + (body.style === 'output' ? ' output-body' : '');
      if (marks.detail.firstChild !== view) marks.detail.replaceChildren(view);
    } : marks.images?.load;
  }
  if (ctx.folds.get(step.key)) marks.show?.();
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
    const links = JSON.stringify(ctx.host.state().agents);
    const signature = JSON.stringify([links, cwdOf(ctx), ctx.host.today().getTime(), input.map(step => step.post?.type === 'topic'
      ? [ctx.host.topicName(step.post.topic), ctx.host.topicColour(step.post.topic)] : undefined)]);
    if (previous !== signature || relayout || marks.steps.length !== input.length || input.some((step, index) => marks.steps[index].current !== step)) {
      previous = signature;
      const known = new Map(marks.steps.map(record => [record.key, record]));
      marks.steps = input.map(step => {
        let record = known.get(step.key); known.delete(step.key);
        if (record && (record.current.tool || step.tool ? record.current.tool !== step.tool : record.current.kind !== step.kind)) {
          remove(record); record = undefined;
        }
        record ??= stepMarks(ctx, step); patchStep(ctx, record, step, links, slots);
        if (step.kind === 'agent' && step.source.kind === 'item') record.child.dataset.turnSeq = String(step.source.seq);
        return record;
      });
      for (const old of known.values()) remove(old);
      marks.steps.forEach((record, index) => { if (children.children[index] !== record.child) children.insertBefore(record.child,
        children.children[index] ?? null); });
      for (const record of marks.steps) noticeDisclosure(ctx, record);
    }
  };
  return { view, patch, dispose: opened.dispose };
}

export const runFold = (source: Source) => 'run:' + sourceKey(source);

export function runRow(ctx: Ctx, row: Extract<Row, { kind: 'run' }>): RowView {
  const el = node('div');
  const run = runView(ctx, runFold(row.owner), () => self.update(row, false), () => row.refs);
  el.append(run.view);
  const self: RowView = {
    el,
    update(next, relayout) {
      if (next.kind !== 'run') return;
      row = next;
      el.dataset.seq = String(row.seq);
      run.patch(row.summary, () => {
        const seen = new Set<string>();
        return row.steps.flatMap(source => {
          const ref = sourceRef(ctx.item(source.seq), source);
          if (!ref) return stepsOf(seq => ctx.item(seq), [source]);
          const key = refKey(ref);
          if (seen.has(key)) return [];
          seen.add(key);
          return ctx.details(ref) ?? [];
        });
      }, relayout);
      ctx.mark(el);
    },
    dispose: run.dispose,
  };
  return self;
}
