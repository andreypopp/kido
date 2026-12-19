import { url } from '../../../webview/app/client.ts';
import { dateAttributes } from '../../../webview/ui/date-label.ts';
import { stepFile } from '../../koa-files.ts';
import { sessionOf } from '../../koa-records.ts';
import { noticeOf, noticeText, sessionFields, type NoticeData } from '../steps.ts';
import { dots } from '../working.ts';
import type { QueuedPrompt, WireItem } from '../../koa-records.ts';
import { inboxRow, node, setText, type Ctx, type RowView } from './dom.ts';
import { prose, messageTime, decoratePaths, timeNode, timestamp } from './row-text.ts';
import { fold, bareRun, thumbnails } from './row-run.ts';
import type { Done, Row } from './rows.ts';

type BashValue = Extract<WireItem, { kind: 'bash' }> | Done;

export function noticeRow(ctx: Ctx, data: NoticeData, bodyOnly = false, mounted?: (handle: ReturnType<typeof fold>) => void): HTMLElement {
  const { key, at, level, content } = data, text = noticeText(data), result = content.type === 'command' ? content.result : undefined;
  if (result?.type === 'compaction' && result.state.type === 'running') {
    const { row: run, line, sum } = bareRun(); run.classList.remove('transcript-run'); run.classList.add('nrow'); sum.append(dots(), text);
    line.append(timeNode(at, timestamp(at))); return bodyOnly ? sum : run;
  }
  const row = node('div', undefined, 'nrow');
  if (content.type === 'summary' || content.type === 'digest') {
    row.classList.add('ko-run');
    const lf = content.type === 'summary' ? content.text.indexOf('\n') : -1;
    const lead = content.type === 'summary' ? lf < 0 ? content.text : content.text.slice(0, lf) : content.lead;
    const line = node('div', undefined, 'ko-run-line'), summary = node('span', undefined, 'ko-run-summary'), mark = node('span', '›', 'ko-run-mark');
    const first = node('span', lead);
    summary.append(data.name + ' · ', first); line.append(mark, summary, timeNode(at, timestamp(at)));
    const body = node('div', undefined, 'ko-run-steps');
    const show = () => {
      if (body.firstChild) return;
      const saved = content.type === 'digest' ? ctx.details(content.ref)?.[0] : undefined;
      const text = content.type === 'summary' ? content.text : saved?.kind === 'summary' ? saved.text : undefined;
      if (text === undefined) return;
      const paragraphs = node('div');
      for (const paragraph of text.split(/\n\s*\n/)) paragraphs.append(node('p', paragraph.trim()));
      body.append(paragraphs);
    };
    if (bodyOnly) { show(); body.className = 'ko-run-body'; return body; }
    const read = fold(ctx, row, key, line, body, show, 'ko-run-open', () => {
      if (!ctx.folds.get(key)) body.replaceChildren();
    }, content.type === 'digest' ? { mark, refs: () => [content.ref], status(state) {
      first.classList.toggle('ko-load-error', state === 'error'); setText(first, state === 'error' ? 'did not load' : lead);
    } } : undefined);
    mounted?.(read); return row;
  }
  const line = node('div', undefined, 'ko-notice' + (level ? ' ko-notice-' + level : '')), shown = node('div', undefined, 'ko-notice-text');
  let details: HTMLElement | undefined;
  if (content.type === 'markdown') shown.append(prose(ctx, undefined, content.text, true));
  else if (result?.type === 'export') {
    const path = node('span', result.path, 'ko-path ko-path-open preview-file');
    const seq = content.type === 'command' ? content.seq : 0;
    ctx.host.previewFile(path, () => url(stepFile, sessionOf(ctx.host.state()), seq, 0));
    shown.append(node('span', text.slice(0, -result.path.length)), path);
  } else if (result?.type === 'session') {
    shown.textContent = text; details = node('div', undefined, 'ko-facts');
    for (const [name, value, mono] of sessionFields(result)) { const pair = node('span'); pair.append(node('span', name, 'ko-fact-key'), node('span', value,
      mono ? 'ko-path' : '')); details.append(pair); }
  } else { shown.textContent = text; shown.classList.add('notice-plain'); }
  if (bodyOnly) { if (level === 'error') shown.classList.add('ko-run-error'); if (details) shown.append(details); return shown; }
  line.append(shown, timeNode(at, timestamp(at))); row.append(line);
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
  const bang = node('span'), command = node('span'), count = node('span', undefined, 'count');
  const meta = node('span', undefined, 'ko-time'), outcome = node('span'), time = node('time');
  meta.append(outcome, time); line.append(bang, command, count, meta);
  const output = node('div', undefined, 'ko-run-steps'), pre = node('pre', undefined, 'ko-run-output'), footer = node('div', undefined, 'ft');
  output.append(pre, footer);
  if (!ctx.folds.has(key)) ctx.folds.set(key, true);
  fold(ctx, view, key, line, output);
  let previous: string | undefined;
  const update = (value: BashValue) => {
    const result = value.result, text = result.output.text, failed = result.exit !== undefined && result.exit !== 0;
    setText(bang, value.excludeFromContext ? '!!' : '!');
    bang.className = 'ko-run-mark ko-run-mark-bang' + (value.excludeFromContext ? ' ko-run-mark-quiet' : '');
    bang.title = value.excludeFromContext ? "not in the model's context" : '';
    setText(command, value.command);
    command.className = 'ko-run-command' + (failed ? ' ko-run-error' : '');
    setText(outcome, result.cancelled ? 'cancelled' : failed ? 'exit ' + result.exit : '');
    outcome.className = 'ex' + (failed && !result.cancelled ? ' ko-run-error' : '');
    outcome.hidden = !outcome.textContent;
    const at = 'phase' in value ? value.ended : value.at;
    setText(time, timestamp(at)); Object.assign(time, dateAttributes(at));
    if (text !== previous) {
      setText(pre, text);
      if (previous === undefined) { ctx.tails.add(pre); ctx.schedule(); }
      previous = text;
      setText(count, '· ' + (text ? text.split('\n').length : 0) + ' lines');
    }
    footer.hidden = !(result.truncated || result.output.cut);
    setText(footer, result?.fullOutputPath ? '… full output: ' + result.fullOutputPath : '… output truncated');
    ctx.mark(view);
  };
  update(value);
  return { view, update };
}

function userRow(ctx: Ctx, band: HTMLElement, item: Extract<WireItem, { kind: 'user' }> | QueuedPrompt,
  slots: Map<string, HTMLButtonElement>, time: number | HTMLElement, preview: boolean) {
  const sent = 'seq' in item ? item : undefined;
  band.className = 'row msg user ko-band ko-band-width-measure ' + (typeof time === 'number' ? 'ko-band-tint-accent ko-band-bar-accent' : 'waiting');
  if (!preview) band.dataset.topicColour = ctx.host.topicColour(item.topic);
  const message = prose(ctx, sent ? sent.seq + ':user' : undefined, item.text, true, undefined, 'user');
  const text = node('div', undefined, 't');
  let first = message.firstElementChild ? message : undefined;
  if (first) text.append(message);
  const refs = sent && !sent.sendId ? sent.images : item.attachments.filter(file => file.kind === 'image');
  if (refs.length) {
    const images = thumbnails(ctx, refs, slots); images.load(); text.append(images.view);
    first ??= text;
  }
  if (item.attachments.some(file => file.kind === 'file')) {
    const attached = node('div', undefined, 'paths'), fragment = document.createDocumentFragment();
    for (const [index, file] of item.attachments.entries()) {
      if (file.kind !== 'file') continue;
      const line = document.createDocumentFragment(), row = node('div'); row.append(node('code', file.path, 'ko-path')); line.append(row);
      first ??= row;
      if (sent && ctx.host.state().pathEditor) decoratePaths(ctx, line, { seq: sent.seq, index });
      fragment.append(line);
    }
    attached.append(fragment); text.append(attached);
  }
  if (!first) { first = message; text.append(message); }
  if (preview) message.querySelector('.message-time')?.remove();
  else messageTime(first, time);
  band.replaceChildren(text);
  if (preview) messageTime(band, time, true);
}

export function plainRow(ctx: Ctx, row: Exclude<Row, { kind: 'text' | 'run' }>): RowView {
  const el = node('div'), slots = new Map<string, HTMLButtonElement>(), inbox = inboxRow(ctx, el);
  let source: unknown, signature = '', card: ReturnType<typeof commandRun> | undefined, notice: ReturnType<typeof fold> | undefined;
  if (row.kind === 'ending') el.id = 'tail-slot';
  const fresh = (value: unknown, key = '') => { if (value === source && key === signature) return false; source = value; signature = key;
    return true; };
  const render = (): boolean => {
    const state = ctx.host.state();
    switch (row.kind) {
      case 'user': {
        const item = ctx.item(row.seq);
        if (item?.kind !== 'user' || !fresh(item, [ctx.host.topicColour(item.topic), state.pathEditor, ctx.host.epoch(), state.sessionId,
          row.preview && timestamp(item.at, undefined, 'thread')].join())) return false;
        userRow(ctx, el, item, slots, item.at, !!row.preview);
        return true;
      }
      case 'local-user': {
        if (!fresh(row.prompt, ctx.host.topicColour(row.prompt.topic))) return false;
        userRow(ctx, el, row.prompt, slots, row.at, false);
        return true;
      }
      case 'waiting': {
        if (!fresh(row.prompt, row.mode + !!row.preview)) return false;
        const { prompt, mode } = row, stamp = node('span', mode, 'waiting-mode'), remove = node('button', '×', 'waiting-remove');
        remove.type = 'button'; remove.tabIndex = 0;
        remove.setAttribute('aria-label', 'Remove from the queue');
        remove.onmousedown = event => event.preventDefault();
        const wait = (request: Promise<boolean>) => {
          remove.disabled = true;
          void request.finally(() => { remove.disabled = false; });
        };
        const existing = ctx.removals.get(prompt.id);
        if (existing) wait(existing);
        remove.onclick = () => {
          const removals = ctx.removals;
          if (removals.has(prompt.id)) return;
          const request = ctx.host.unqueue(prompt.id, prompt.topic).finally(() => { removals.delete(prompt.id); });
          removals.set(prompt.id, request);
          wait(request);
        };
        stamp.append(remove);
        userRow(ctx, el, prompt, slots, stamp, !!row.preview);
        return true;
      }
      case 'notice': {
        const item = ctx.item(row.seq), warning = row.warning ? ctx.host.warning(row.seq) : undefined;
        if (!fresh(item, warning)) return false;
        const data = row.warning ? warning === undefined || !item ? undefined : { key: 'path:' + row.seq, at: item.at, level: 'warning' as const,
          name: 'notify' as const, content: { type: 'text' as const, text: warning } } : item && noticeOf(item);
        notice?.dispose(); notice = undefined;
        el.replaceChildren(...(data ? [noticeRow(ctx, data, false, fold => { notice = fold; fold.update(); })] : []));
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
        const name = ctx.host.topicName(row.topic), topic = row.topic, stamp = row.at === undefined ? undefined : timestamp(row.at, undefined, 'thread');
        const archive = ctx.host.topicArchive(topic);
        if (!fresh(topic, JSON.stringify([name, stamp, row.unread, archive]))) return false;
        const carrier = node('div', undefined, 'ko-topic-carrier'), title = node('div', undefined, 'ko-topic-group'), button = node('button', name);
        const chevron = node('span', undefined, 'ko-inbox-chevron'), menu = node('button');
        const icon = node('span', '⌄', 'ko-topic-chevron'), hang = node('span', undefined, 'ko-topic-back');
        icon.setAttribute('aria-hidden', 'true'); hang.append(icon);
        menu.setAttribute('aria-label', 'Topics'); menu.setAttribute('aria-haspopup', 'dialog'); menu.setAttribute('aria-expanded', 'false'); menu.tabIndex = 0;
        menu.append(hang); chevron.append(menu);
        menu.onclick = () => ctx.host.openInboxTopics(menu);
        button.replaceChildren(node('span', name, 'ko-thread-name'));
        button.onclick = () => ctx.host.showTopic(topic);
        title.append(chevron, button);
        if (row.unread) title.append(node('span', String(row.unread), 'ko-thread-count'));
        if (archive) {
          const label = archive.archived ? 'Restore' : 'Archive';
          const action = node('button', label.toLowerCase(), 'ko-topic-act ko-title-act');
          action.type = 'button'; action.tabIndex = 0; action.setAttribute('aria-label', label + ' ' + name);
          action.toggleAttribute('data-unavailable', !archive.available);
          action.onclick = event => { event.stopPropagation(); ctx.host.archiveTopic(topic, !archive.archived, event.detail === 0); };
          title.append(action);
        }
        if (row.at !== undefined && stamp !== undefined) title.append(timeNode(row.at, stamp, 'ko-thread-time'));
        carrier.append(title); el.classList.add('ko-topic-title-row'); el.replaceChildren(carrier);
        return true;
      }
      case 'reply': ctx.host.reply(el, row); return true;
      case 'unread': if (el.firstChild) return false; el.append(node('div', 'new messages', 'ko-unread')); return true;
      case 'log': return false;
      case 'ending': return false;
    }
  };
  return {
    el,
    update(next) {
      if (next.kind === 'text' || next.kind === 'run') return;
      row = next;
      if (row.seq !== undefined) el.dataset.seq = String(row.seq);
      if (render()) ctx.mark(el);
      inbox.paint(row, el.firstElementChild instanceof HTMLElement ? el.firstElementChild : undefined);
    },
    measure: inbox.measure,
    dispose() { notice?.dispose(); },
  };
}
