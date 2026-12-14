import { noticeOf, noticeText, sessionFields, type NoticeData } from '../steps.ts';
import { dots } from '../working.ts';
import type { Bash, WireItem } from '../../koa-records.ts';
import { node, setText, type Ctx, type RowView } from './dom.ts';
import { prose, messageTime, decoratePaths, timestamp } from './row-text.ts';
import { fold, bareRun, thumbnails, duration } from './row-run.ts';
import type { Row } from './rows.ts';

type BashValue = Extract<WireItem, { kind: 'bash' }> | Bash;
const colour = (ctx: Ctx, topic: string | undefined) => { const state = ctx.host.state(); return String('topics' in state ? state.topics.find(row =>
  row.id === topic)?.colour ?? 0 : 0); };

export function noticeRow(ctx: Ctx, data: NoticeData, bodyOnly = false): HTMLElement {
  const { key, at, level, content } = data, text = noticeText(data), result = content.type === 'command' ? content.result : undefined;
  if (result?.type === 'compaction' && result.state.type === 'running') {
    const { row: run, line, sum } = bareRun(); run.classList.remove('working', 'transcript-run'); run.classList.add('nrow'); sum.append(dots(), text);
    line.append(node('time', timestamp(at), 'ko-time')); return bodyOnly ? sum : run;
  }
  const row = node('div', undefined, 'nrow');
  if (content.type === 'summary') {
    row.classList.add('ko-run');
    const line = node('div', undefined, 'ko-run-line'), summary = node('span', content.lead + ' · ' + content.text.split('\n')[0], 'ko-run-summary');
    line.append(node('span', '›', 'ko-run-mark'), summary, node('time', timestamp(at), 'ko-time'));
    const body = node('div', undefined, 'ko-run-steps'), paragraphs = node('div');
    for (const paragraph of content.text.split(/\n\s*\n/)) paragraphs.append(node('p', paragraph.trim()));
    body.append(paragraphs);
    if (bodyOnly) { body.className = 'ko-run-body'; return body; }
    fold(ctx, row, key, line, body); return row;
  }
  const line = node('div', undefined, 'ko-notice' + (level ? ' ko-notice-' + level : '')), shown = node('div', undefined, 'ko-notice-text');
  let details: HTMLElement | undefined;
  if (content.type === 'markdown') shown.append(prose(ctx, undefined, content.text, true));
  else if (result?.type === 'export') {
    const path = node('span', result.path, 'ko-path ko-path-open preview-file');
    ctx.host.previewFile(path, '/steps/' + (content.type === 'command' ? content.seq : 0) + '/0/file');
    shown.append(node('span', text.slice(0, -result.path.length)), path);
  } else if (result?.type === 'session') {
    shown.textContent = text; details = node('div', undefined, 'ko-facts');
    for (const [name, value, mono] of sessionFields(result)) { const pair = node('span'); pair.append(node('span', name, 'ko-fact-key'), node('span', value,
      mono ? 'ko-path' : '')); details.append(pair); }
  } else { shown.textContent = text; shown.classList.add('notice-plain'); }
  if (bodyOnly) { if (level === 'error') shown.classList.add('ko-run-error'); if (details) shown.append(details); return shown; }
  line.append(shown, node('time', timestamp(at), 'ko-time')); row.append(line);
  if (details) row.append(details);
  else if (!result || result.type === 'compaction') {
    const lines = text.split(/\r\n?|\n/).length;
    if (lines > 3) {
      const more = node('button', 'Show ' + (lines - 3) + ' more lines', 'ko-more');
      const open = () => { ctx.folds.set(key, true); line.classList.remove('ko-notice-clamp'); more.remove(); ctx.mark(row); };
      ctx.openers.set(key, { view: row, open });
      more.onclick = () => ctx.toggle(more, open);
      if (!ctx.folds.get(key)) { line.classList.add('ko-notice-clamp'); row.append(more); }
    }
  }
  return row;
}

export function commandRun(ctx: Ctx, value: BashValue, key: string) {
  const view = node('div', undefined, 'ko-run cmdrun'), line = node('div', undefined, 'ko-run-line');
  const live = dots(), bang = node('span'), command = node('span'), count = node('span', undefined, 'count');
  const meta = node('span', undefined, 'ko-time'), outcome = node('span'), time = node('span');
  meta.append(outcome, time); line.append(bang, command, count, meta);
  const output = node('div', undefined, 'ko-run-steps'), pre = node('pre', undefined, 'ko-run-output'), footer = node('div', undefined, 'ft');
  output.append(pre, footer);
  pre.onscroll = () => { if (pre.scrollHeight - pre.clientHeight - pre.scrollTop > 1 && ctx.tails.get(pre) !== pre.scrollTop) ctx.tails.delete(pre); };
  if (!ctx.folds.has(key)) ctx.folds.set(key, true);
  fold(ctx, view, key, line, output);
  let previous: string | undefined, held = 0;
  const measure = (value: BashValue) => {
    const text = 'phase' in value ? value.phase === 'completed' ? value.result.output.text : value.output.text : value.result.output.text;
    if (text === previous) return undefined;
    const top = pre.scrollTop, height = pre.offsetHeight, scrollHeight = pre.scrollHeight, clientHeight = pre.clientHeight;
    return { text, height, top, following: previous === undefined || ctx.tails.get(pre) === top || scrollHeight - clientHeight - top <= 1 };
  };
  let current = value;
  const update = (value: BashValue) => {
    current = value;
    const measurement = measure(value);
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
      if (previous === undefined || running && following) { ctx.tails.set(pre, top); ctx.schedule(); }
      else ctx.tails.delete(pre);
      previous = text;
      setText(count, '· ' + (text ? text.split('\n').length : 0) + ' lines');
    }
    if (!running) pre.style.minHeight = '';
    pre.classList.toggle('live', running);
    footer.hidden = !(result?.truncated || result?.output.cut);
    setText(footer, result?.fullOutputPath ? '… full output: ' + result.fullOutputPath : '… output truncated');
    ctx.mark(view);
  };
  update(value);
  const tick = () => { if ('phase' in current && current.phase !== 'completed') setText(time, duration(Date.now() - current.started)); };
  return { view, update, tick };
}

function userRow(ctx: Ctx, band: HTMLElement, item: Extract<WireItem, { kind: 'user' }>, slots: Map<string, HTMLButtonElement>) {
  band.className = 'row msg user ko-band ko-band-tint-accent ko-band-bar-accent ko-band-width-measure';
  band.dataset.topicColour = colour(ctx, item.topic);
  const message = prose(ctx, item.seq + ':user', item.text, true, undefined, 'user');
  messageTime(message, item.at);
  const text = node('div', undefined, 't'); text.append(message);
  if (item.images.length) { const images = thumbnails(ctx, item.images, slots); images.load(); text.append(images.view); }
  if (item.attachments.some(file => file.kind === 'file')) {
    const attached = node('div', undefined, 'paths'), fragment = document.createDocumentFragment();
    for (const [index, file] of item.attachments.entries()) {
      if (file.kind !== 'file') continue;
      const line = document.createDocumentFragment(), row = node('div'); row.append(node('code', file.path, 'ko-path')); line.append(row);
      if (ctx.host.state().pathEditor) decoratePaths(ctx, line, { seq: item.seq, index });
      fragment.append(line);
    }
    attached.append(fragment); text.append(attached);
  }
  band.replaceChildren(text);
}

export function plainRow(ctx: Ctx, row: Exclude<Row, { kind: 'text' | 'run' }>): RowView {
  const el = node('div'), slots = new Map<string, HTMLButtonElement>();
  let source: unknown, signature = '', card: ReturnType<typeof commandRun> | undefined, bare: ReturnType<typeof bareRun> | undefined,
    mark: HTMLElement | undefined;
  if (row.kind === 'ending' && row.seq === undefined) el.id = 'tail-slot';
  const fresh = (value: unknown, key = '') => { if (value === source && key === signature) return false; source = value; signature = key;
    return true; };
  const render = (): boolean => {
    const state = ctx.host.state();
    switch (row.kind) {
      case 'user': {
        const item = ctx.item(row.seq);
        if (item?.kind !== 'user' || !fresh(item, [colour(ctx, item.topic), state.pathEditor, ctx.host.epoch(), state.sessionId].join())) return false;
        userRow(ctx, el, item, slots);
        return true;
      }
      case 'notice': {
        const item = ctx.item(row.seq), warning = row.warning ? ctx.host.warning(row.seq) : undefined;
        if (!fresh(item, warning)) return false;
        const data = row.warning ? warning === undefined || !item ? undefined : { key: 'path:' + row.seq, at: item.at, level: 'warning' as const,
          name: 'notify' as const, content: { type: 'text' as const, text: warning } } : item && noticeOf(item);
        el.replaceChildren(...(data ? [noticeRow(ctx, data)] : []));
        return true;
      }
      case 'bash': case 'card': {
        const value = row.kind === 'bash' ? ctx.item(row.seq) : ctx.host.card(row.id), item = value && 'kind' in value ? value.kind === 'bash' ? value
          : undefined : value;
        if (!item || !fresh(item)) return false;
        if (!card) { card = commandRun(ctx, item, row.kind === 'bash' ? 'bash:' + row.seq : 'live-bash:' + row.id); el.replaceChildren(card.view);
          } else card.update(item);
        return true;
      }
      case 'title': {
        const name = ctx.host.topicName(row.topic), paint = colour(ctx, row.topic), topic = row.topic;
        if (!fresh(topic, name + paint)) return false;
        const title = node('div', undefined, 'ko-topic-group'), button = node('button', name);
        title.dataset.topicColour = paint;
        button.onclick = () => ctx.host.showTopic(topic); title.append(button);
        el.replaceChildren(title);
        return true;
      }
      case 'reply': ctx.host.reply(el, row); return true;
      case 'unread': if (el.firstChild) return false; el.append(node('div', 'new messages', 'ko-unread')); return true;
      case 'log': return false;
      case 'ending': {
        if (!fresh(row.dots)) return false;
        if (!row.dots) { el.replaceChildren(); bare = undefined; mark = undefined; return true; }
        bare ??= bareRun(); mark ??= dots();
        el.replaceChildren(bare.row); bare.sum.append(mark);
        return true;
      }
    }
  };
  return {
    el,
    tick() { card?.tick(); },
    update(next) {
      if (next.kind === 'text' || next.kind === 'run') return;
      row = next;
      if (row.seq !== undefined) el.dataset.seq = String(row.seq);
      if (render()) ctx.mark(el);
    },
    dispose() {},
  };
}
