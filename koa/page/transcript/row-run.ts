import { stepInfo, stepParts, toolArgs, noticeOf, type StepInput } from '../steps.ts';
import { relationWords, type AgentRef, type JobRef, type TopicId } from '../../records.ts';
import { pathArg, type WireItem } from '../../koa-records.ts';
import { runParts, sourceKey, type Source } from '../../runs.ts';
import { scoped } from '../http.ts';
import { dots } from '../working.ts';
import { node, setText, type Ctx, type RowView } from './dom.ts';
import { prose, mentionOf, timestamp } from './row-text.ts';
import { noticeRow } from './row-plain.ts';
import { runFold, type Row } from './rows.ts';

type ImageRef = NonNullable<Extract<Extract<WireItem, { kind: 'assistant' }>['blocks'][number], { type: 'tool' }>['state'] extends infer S
  ? S extends { result?: { images: infer I } } ? I : never : never>[number];
export type Step = StepInput & { key: string };
type Entry = { step: Step; value: Step & { args: Record<string, unknown>; file: string | undefined }; info: ReturnType<typeof stepInfo> };
type StepMarks = {
  key: string; shape: string; links: string; cwd: string; card?: NonNullable<ReturnType<typeof stepInfo>['card']>; child: HTMLElement; sum: HTMLElement;
    name?: HTMLElement;
  label: HTMLElement; after: HTMLElement; tail: HTMLElement[]; tailKey: string; result: HTMLElement; time: HTMLElement; detail: HTMLElement; current: Step;
    live: boolean;
  file?: string; postName?: HTMLElement; show?: () => void; images?: ReturnType<typeof thumbnails>; dots?: HTMLElement; clock?: number;
};
type RunMarks = { summary: HTMLElement; names: HTMLElement; namesKey: string; steps: StepMarks[]; active: boolean; start?: number; dots?: HTMLElement;
  dur?: { el: HTMLElement; shape: string } };

const homePath = (ctx: Ctx, value: string) => { const home = ctx.host.state().home; return home && (value === home || value.startsWith(home + '/'))
  ? '~' + value.slice(home.length) : value; };
export const duration = (ms: number | undefined) => ms === undefined ? '' : ms < 100 ? Math.round(ms) + 'ms' : ms >= 60000 ? Math.floor(ms / 60000)
  + 'm' + String(Math.floor(ms / 1000) % 60).padStart(2, '0') + 's' : Number((ms / 1000).toFixed(1)) + 's';
const worked = (ms: number) => { const seconds = Math.max(1, Math.ceil(ms / 1000)); return seconds < 60 ? seconds + 's' : seconds < 3600
  ? Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's' : Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds % 3600 / 60) + 'm'; };
const isLive = (step: Step) => step.kind === 'block' && !step.item.final && step.item.stop !== 'aborted' && (step.block.type === 'tool'
  ? step.block.state.type === 'running' || step.block.state.type === 'pending' : step.block.ended === undefined);
const stepShape = (step: Step) => step.kind !== 'block' ? step.kind : step.block.type === 'tool' ? 'tool:' + step.block.name : step.block.type;
const stepFailed = (step: Step) => step.kind === 'block' && step.block.type === 'tool' && step.block.state.type === 'done' && step.block.state.error;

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
export function jobOpen(ctx: Ctx, ref: JobRef) {
  const link = node('a', 'open', 'jopen');
  link.dataset.job = ref.id;
  link.hidden = !ctx.host.state().jobs.includes(ref.id);
  link.onclick = event => { event.preventDefault(); event.stopPropagation(); ctx.host.openJob(ref.id); };
  return link;
}

export function thumbnails(ctx: Ctx, refs: ImageRef[], slots: Map<string, HTMLButtonElement>, name?: string) {
  const view = node('div', undefined, 'thumbs');
  return { view, load() {
    if (view.childNodes.length) return;
    for (const ref of refs) {
      const key = 'image:' + ref.id;
      const saved = slots.get(key);
      const thumb = saved ?? node('button', undefined, 'thumb ko-image ko-image-loading');
      if (!saved) { thumb.type = 'button'; thumb.append(node('img')); slots.set(key, thumb); }
      const image = thumb.firstElementChild;
      if (!(image instanceof HTMLImageElement)) throw Error('Invalid image slot');
      const base = '/images/' + encodeURIComponent(ref.id) + '?e=' + encodeURIComponent(ctx.host.epoch()) + '&r=' + ref.revision, src = scoped(base,
        ctx.host.state().sessionId);
      thumb.setAttribute('data-base', base);
      if (image.getAttribute('src') !== src) {
        thumb.classList.remove('gone',
          'ko-image-gone'); thumb.classList.add('ko-image-loading'); thumb.removeAttribute('role'); thumb.removeAttribute('title'); thumb.disabled = false;
        while (thumb.children.length > 1) thumb.lastElementChild?.remove();
        const size = ref.width && ref.height ? ref.width + '×' + ref.height : '';
        thumb.setAttribute('aria-label', 'Preview image' + (size ? ' ' + size : ''));
        image.alt = ''; image.hidden = false;
        if (ref.width && ref.height) { image.width = ref.width; image.height = ref.height; image.style.setProperty('--w', ref.width + 'px');
          image.style.setProperty('--r', String(ref.width / ref.height)); }
        else { image.removeAttribute('width'); image.removeAttribute('height'); image.style.removeProperty('--w'); image.style.removeProperty('--r'); }
        const target = thumb;
        image.onload = () => { target.classList.remove('ko-image-loading'); };
        image.onerror = () => {
          if (target.classList.contains('gone')) return;
          target.classList.remove('ko-image-loading'); target.classList.add('gone', 'ko-image-gone'); target.setAttribute('role',
            'img'); target.setAttribute('aria-label', 'Image unavailable'); target.title = 'Image unavailable'; target.disabled = true;
          image.hidden = true; target.append(node('span', 'Image unavailable'));
        };
        image.setAttribute('src', src);
      }
      const target = thumb;
      target.onclick = () => { if (!target.disabled) ctx.host.preview(base, target, 'image', name, ref.bytes); };
      view.append(thumb);
    }
  } };
}

export function fold(ctx: Ctx, view: HTMLElement, key: string, line: HTMLElement, details: HTMLElement, show?: () => void, className = 'ko-run-open',
  changed?: () => void) {
  view.classList.toggle(className, ctx.folds.get(key) === true);
  line.setAttribute('role', 'button'); line.tabIndex = -1;
  line.setAttribute('aria-expanded', String(ctx.folds.get(key) === true));
  const toggle = () => { if (view.classList.contains('no-detail')) return; const open = !view.classList.contains(className); ctx.folds.set(key, open);
    view.classList.toggle(className, open); line.setAttribute('aria-expanded', String(open)); if (open) show?.(); changed?.(); ctx.mark(view); };
  ctx.openers.set(key, { view, open: () => { if (!view.classList.contains(className)) toggle(); } });
  line.onclick = event => { if (!(event?.target instanceof Element && event.target.closest('a'))) ctx.toggle(line, toggle); };
  line.onkeydown = event => { if (!(event.target instanceof Element && event.target.closest('a')) && !event.metaKey && !event.ctrlKey
    && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); ctx.toggle(line, toggle); } };
  if (view !== line && line.parentNode !== view) view.append(line);
  view.append(details);
  if (ctx.folds.get(key)) show?.();
}

export function bareRun() {
  const row = node('div', undefined, 'ko-run transcript-run working'), line = node('div', undefined, 'ko-run-line'), sum = node('span', undefined,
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
  const marks: StepMarks = { key: step.key, shape: stepShape(step), links: '', cwd: '', child, sum, name, label, after: name ?? label, tail: [], tailKey: '',
    result, time, detail, current: step, live: false };
  fold(ctx, child, step.key, row, detail, () => marks.show?.());
  return marks;
}

function stepDetail(ctx: Ctx, marks: StepMarks, step: Entry['value'], info: ReturnType<typeof stepInfo>, slots: Map<string, HTMLButtonElement>) {
  const block = step.kind === 'block' ? step.block : undefined, nodes: Node[] = [];
  const refs = block?.type === 'tool' && 'result' in block.state ? block.state.result?.images : undefined;
  marks.images = refs?.length ? thumbnails(ctx, refs, slots, step.file) : undefined;
  let diff: HTMLElement | undefined;
  for (const part of stepParts(step, info, homePath(ctx, ctx.host.state().cwd), !!marks.images)) {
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

export function noticeDisclosure(ctx: Ctx, marks: StepMarks) {
  if (marks.current.kind !== 'notice') return;
  const full = (marks.detail.textContent ?? '').replace(/\s+/g, ' ').trim(), label = (marks.label.textContent ?? '').replace(/\s+/g, ' ').trim();
  const more = !!full && (!label.includes(full) || marks.sum.scrollWidth > marks.sum.clientWidth), line = marks.child.firstElementChild;
  marks.child.classList.toggle('no-detail', !more);
  if (more) { line?.setAttribute('role', 'button'); line?.setAttribute('aria-expanded', String(ctx.folds.get(marks.key) === true)); }
  else { marks.child.classList.remove('ko-run-open'); ctx.folds.delete(marks.key); line?.removeAttribute('role'); line?.removeAttribute('aria-expanded'); }
}

function stepTime(marks: StepMarks, step: Step, info: ReturnType<typeof stepInfo>) {
  const block = step.kind === 'block' ? step.block : undefined, error = stepFailed(step) || info.failed;
  const result = info.aborted ? 'aborted' : '', ended = block?.ended ?? (info.aborted && step.kind === 'block' ? step.item.ended : !step.item.final
    ? Date.now() : undefined);
  marks.clock = block?.started !== undefined && block.ended === undefined && !result && !step.item.final && (block.type !== 'tool'
    || block.durationMs === undefined) ? block.started : undefined;
  setText(marks.result, result); marks.result.className = error ? 'ko-run-error' : '';
  setText(marks.time, step.kind !== 'block' ? timestamp(step.item.at) : (result ? ' ' : '') + duration((block?.type === 'tool'
    ? block.durationMs : undefined) ?? (block?.started !== undefined && ended !== undefined ? ended - block.started : undefined)));
  marks.time.className = 'ko-time' + (step.kind === 'block' && !info.card && error ? ' ko-run-error' : '');
}

function patchStep(ctx: Ctx, marks: StepMarks, entry: Entry, links: string, slots: Map<string, HTMLButtonElement>) {
  const { value: step, info } = entry, block = step.kind === 'block' ? step.block : undefined, error = stepFailed(step) || info.failed;
  const previous = marks.current, cwd = block?.type === 'tool' && block.name === 'bash' ? homePath(ctx, ctx.host.state().cwd) : '';
  const changed = step.kind === 'block' ? previous.kind !== 'block' || previous.block !== step.block : previous.kind !== step.kind
    || previous.item !== step.item;
  const detailsChanged = (info.card ? marks.card !== info.card || marks.links !== links : changed || marks.cwd !== cwd) || !marks.tail.length;
  marks.current = step; marks.live = isLive(step);
  if (step.file !== marks.file) {
    marks.file = step.file;
    if (step.file && step.kind === 'block') ctx.host.previewFile(marks.label, '/steps/' + step.item.seq + '/' + step.index + '/file');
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
  for (const mention of marks.label.querySelectorAll('.ko-mention')) mention.classList.toggle('ko-run-error', error);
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

function entries(ctx: Ctx, input: Step[]): Entry[] {
  return input.map(step => { const block = step.kind === 'block' ? step.block : undefined; const value = { ...step, args: block?.type === 'tool'
    ? toolArgs(block) : {}, file: block ? pathArg(block) : undefined }; return { step, value, info: stepInfo(value, (id: TopicId) =>
      ctx.host.topicName(id)) }; });
}

function patchRunLine(ctx: Ctx, marks: RunMarks, list: Entry[], end: (from: number) => number, links: string) {
  const input = list.map(entry => entry.step);
  const failed = new Set(list.filter(({ step, info }) => (step.kind !== 'notice' || step.item.kind === 'assistant') && (stepFailed(step)
    || info.failed)).map(({ info }) => info.kind));
  marks.names.className = 'names worked' + (failed.size ? ' ko-run-error' : '');
  const aborted = input.some(step => step.kind === 'block' && step.item.stop === 'aborted' && step.item.blocks.slice(step.index + 1).every(block =>
    block.type !== 'text' || !block.text));
  const counts = new Map<string, { count: number; info: ReturnType<typeof stepInfo> }>();
  for (const { info } of list) { const old = counts.get(info.kind); counts.set(info.kind, { count: (old?.count ?? 0) + 1, info }); }
  const namesKey = [...counts].map(([kind, { count }]) => kind + ':' + count + (failed.has(kind) ? '!' : '')).join(',') + ':' + links;
  if (marks.namesKey !== namesKey) {
    marks.namesKey = namesKey; const parts: (Node | string)[] = [];
    for (const [kind, { count, info }] of counts) {
      if (parts.length) parts.push(', ');
      const name = node('span', undefined, failed.has(kind) ? 'ko-run-error' : '');
      if (info.card) { const ref = info.card.direction === 'in' ? info.card.from : info.card.to, mention = who(ctx, ref);
        mention.classList.toggle('ko-run-error', failed.has(kind)); name.append((info.card.direction === 'in' ? 'from' : 'to') + ' ', mention); }
      else name.textContent = (info.summary ?? info.kind) + (count > 1 ? ' x' + count : '');
      if (info.card && count > 1) name.append(' x' + count);
      parts.push(name);
    }
    marks.names.replaceChildren(...parts);
    marks.summary.parentElement?.setAttribute('title', [...counts.values()].map(({ count, info }) => (info.card ? (info.card.direction === 'in'
      ? 'from @' + info.card.from.name : 'to @' + info.card.to.name) : info.summary ?? info.kind) + (count > 1 ? ' x' + count : '')).join(', '));
  }
  let start = Infinity, stop = -Infinity, blocks = false;
  for (const step of input) {
    if (step.kind !== 'block') { start = Math.min(start, step.item.at); stop = Math.max(stop, step.item.at); continue; }
    blocks = true;
    const block = step.block, from = block.started;
    if (from === undefined) continue;
    start = Math.min(start, from);
    stop = Math.max(stop, from, block.ended ?? (block.type === 'tool' && block.durationMs !== undefined ? from + block.durationMs : from),
      step.item.ended ?? from);
  }
  marks.start = start === Infinity ? undefined : start;
  if (blocks) {
    const text = worked(marks.start === undefined ? 0 : (marks.active ? Date.now() : end(stop)) - marks.start);
    const shape = (marks.active ? 'live' : 'worked') + (aborted ? ':aborted' : ''), dur = marks.dur?.el ?? node('span', undefined, 'dur');
    setText(dur, text);
    if (marks.dur?.shape !== shape || dur.parentNode !== marks.names) {
      marks.dur = { el: dur, shape };
      marks.names.replaceChildren(...(marks.active ? [] : ['Worked for ']), dur);
      if (aborted) marks.names.append(' ', node('span', '· aborted', 'ab'));
    }
    const line = marks.summary.parentElement;
    line?.setAttribute('aria-label', 'Worked for ' + text + (aborted ? ' · aborted' : '') + ', ' + line.getAttribute('title'));
  }
}

function stepsOf(ctx: Ctx, sources: readonly Source[]): Step[] {
  return sources.flatMap((source): Step[] => {
    const item = ctx.item(source.seq), key = sourceKey(source);
    if (!item) return [];
    if (source.kind === 'block') { const block = item.kind === 'assistant' ? item.blocks[source.index] : undefined; return item.kind === 'assistant' && block
      && block.type !== 'text' ? [{ kind: 'block', item, block, index: source.index, key }] : []; }
    if (item.kind === 'agent') return [{ kind: 'agent', item, key }];
    if (item.kind === 'job') return [{ kind: 'job', item, key }];
    const row = noticeOf(item);
    return row ? [{ kind: 'notice', item, row, key }] : [];
  });
}

export function runView(ctx: Ctx, key: string, changed: () => void) {
  const slots = new Map<string, HTMLButtonElement>();
  const { row: view, line, sum: summary } = bareRun(), names = node('span', undefined, 'names'), children = node('div', undefined, 'ko-run-steps');
  view.classList.remove('working'); line.insertBefore(node('span', '›', 'ko-run-mark'), summary); summary.insertBefore(names, summary.firstChild);
  const marks: RunMarks = { summary, names, namesKey: '', steps: [], active: false };
  fold(ctx, view, key, line, children, undefined, 'ko-run-open', changed);
  let previous: string | undefined;
  const patch = (input: Step[], active: boolean, dotted: boolean, end: (from: number) => number, relayout: boolean) => {
    const links = JSON.stringify(ctx.host.state().agents), cwd = homePath(ctx, ctx.host.state().cwd), signature = links + cwd + input.map(step =>
      step.key).join();
    const list = entries(ctx, input), known = new Map(marks.steps.map(record => [record.key, record]));
    marks.active = active;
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
        if (record && record.shape !== stepShape(entry.step)) { record.child.remove(); record = undefined; }
        record ??= stepMarks(ctx, entry.step); patchStep(ctx, record, entry, links, slots);
        if (entry.value.kind === 'agent') record.child.dataset.turnSeq = String(entry.value.item.seq);
        return record;
      });
      for (const old of known.values()) old.child.remove();
      marks.steps.forEach((record, index) => { if (children.children[index] !== record.child) children.insertBefore(record.child,
        children.children[index] ?? null); });
      for (const record of marks.steps) noticeDisclosure(ctx, record);
    } else input.forEach((step, index) => { marks.steps[index].current = step; if (active) stepTime(marks.steps[index], step, list[index].info); });
    patchRunLine(ctx, marks, list, end, links);
    const open = ctx.folds.get(key) === true;
    if (dotted) { marks.dots ??= dots(); if (marks.dots.parentNode !== summary || marks.dots.nextSibling !== names) summary.insertBefore(marks.dots, names); }
    else { marks.dots?.remove(); marks.dots = undefined; }
    for (const step of marks.steps) {
      if (dotted && open && step.live) { step.dots ??= dots(); if (step.dots.parentNode !== step.sum
        || step.dots.previousSibling !== step.after) step.sum.insertBefore(step.dots, step.after.nextSibling); }
      else { step.dots?.remove(); step.dots = undefined; }
    }
  };
  const tick = () => {
    if (!marks.active) return;
    const before = view.textContent?.length, now = Date.now();
    if (marks.dur && marks.start !== undefined) setText(marks.dur.el, worked(now - marks.start));
    for (const step of marks.steps) if (step.clock !== undefined) setText(step.time, duration(now - step.clock));
    if (view.textContent?.length !== before) ctx.mark(view);
  };
  return { view, patch, tick };
}

export function runRow(ctx: Ctx, row: Extract<Row, { kind: 'run' }>): RowView {
  const el = node('div');
  const run = runView(ctx, runFold(row.owner), () => { if (row.trailing) ctx.trailing(row.seq, ctx.folds.get(runFold(row.owner)) === true);
    else self.update(row, false); });
  el.append(run.view);
  const end = (from: number) => {
    let at = from;
    const last = row.steps.at(-1);
    for (let seq: number | undefined = last?.seq; seq !== undefined; seq = ctx.next(seq)) {
      const item = ctx.item(seq);
      if (!item) break;
      if (item.kind === 'assistant') { if (item.post) return item.at; at = Math.max(at, item.ended ?? -Infinity); }
      if (seq !== last?.seq && runParts(item).some(part => part.kind === 'boundary')) break;
    }
    return at;
  };
  const self: RowView = {
    el,
    update(next, relayout) {
      if (next.kind !== 'run') return;
      row = next;
      el.dataset.seq = String(row.seq);
      run.patch(stepsOf(ctx, row.steps), row.active, row.dots, end, relayout);
      ctx.mark(el);
    },
    tick: run.tick,
    dispose() {},
  };
  return self;
}
