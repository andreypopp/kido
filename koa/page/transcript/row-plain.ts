import { url } from '../../../webview/app/client.ts';
import { dateAttributes } from '../../../webview/ui/date-label.ts';
import { stepFile } from '../../koa-files.ts';
import { sessionOf } from '../../koa-records.ts';
import { noticeText, sessionFields } from '../../steps.ts';
import type { NoticeData } from '../../koa-records.ts';
import type { Person, QueuedPrompt, State, WireRow } from '../../koa-records.ts';
import { fullName, shortName } from '../../person.ts';
import { inboxRow, node, setText, type Ctx, type RowView } from './dom.ts';
import { prose, messageTime, decoratePaths, timeNode, timestamp } from './row-text.ts';
import { fold, thumbnails } from './row-run.ts';
import type { Done } from '../../rows.ts';
import { sourceSeq, type Row } from './view.ts';

type BashValue = Extract<WireRow, { kind: 'bash' }> | Done;

export function noticeRow(ctx: Ctx, data: NoticeData, bodyOnly = false): HTMLElement {
  const { key, at, level, content } = data, text = noticeText(data), result = content.type === 'command' ? content.result : undefined;
  const row = node('div', undefined, 'nrow');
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
  line.append(shown, timeNode(at, timestamp(at, ctx.host.today()))); row.append(line);
  if (details) row.append(details);
  else if (!result || result.type === 'text') {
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

function commandRun(ctx: Ctx, value: BashValue, key: string) {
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
    setText(time, timestamp(at, ctx.host.today())); Object.assign(time, dateAttributes(at));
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

const NAME_LIMIT = 16;

// A row without a person is the owner's in the root view.
function writerOf({ people, view }: State, person: Person | undefined) {
  const one = people && (person ?? (view.type === 'root' ? people.find(other => other.owner) : undefined));
  if (!one) return;
  const short = [...shortName(one, people)];
  return { name: short.length > NAME_LIMIT ? `${short.slice(0, NAME_LIMIT - 1).join('')}…` : short.join(''), title: fullName(one) };
}

function userRow(ctx: Ctx, band: HTMLElement, item: Extract<WireRow, { kind: 'user' }> | QueuedPrompt,
  slots: Map<string, HTMLButtonElement>, time: number | HTMLElement, preview: boolean, writer?: ReturnType<typeof writerOf>) {
  const sent = 'item' in item ? item : undefined;
  band.className = 'row msg user ko-band ko-band-width-measure ' + (typeof time === 'number' ? 'ko-band-tint-accent ko-band-bar-accent' : 'waiting');
  if (!preview) band.dataset.topicColour = ctx.host.topicColour(item.topic);
  const message = prose(ctx, sent ? sent.item + ':user' : undefined, item.text, true, undefined, 'user');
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
      if (sent && ctx.host.state().pathEditor) decoratePaths(ctx, line, { seq: sent.item, index });
      fragment.append(line);
    }
    attached.append(fragment); text.append(attached);
  }
  if (!first) { first = message; text.append(message); }
  const spoken = !!item.topic && item.spoken;
  if (preview) message.querySelector('.message-time')?.remove();
  else messageTime(first, time, ctx.host.today(), false, spoken, writer);
  band.replaceChildren(text);
  if (preview) messageTime(band, time, ctx.host.today(), true, spoken, writer);
}

export function plainRow(ctx: Ctx, row: Exclude<Row, { kind: 'text' | 'run' }>): RowView {
  const el = node('div'), slots = new Map<string, HTMLButtonElement>(), inbox = inboxRow(ctx, el);
  let source: unknown, signature = '', card: ReturnType<typeof commandRun> | undefined;
  if (row.kind === 'ending') el.id = 'tail-slot';
  const fresh = (value: unknown, key = '') => { if (value === source && key === signature) return false; source = value; signature = key;
    return true; };
  const render = (): boolean => {
    const state = ctx.host.state(), day = ctx.host.today().getTime();
    switch (row.kind) {
      case 'user': {
        const colour = ctx.host.topicColour(row.topic), writer = writerOf(state, row.person);
        if (!fresh(row, [colour, state.pathEditor, ctx.host.epoch(), state.sessionId, row.preview, day, writer?.name, writer?.title].join())) return false;
        userRow(ctx, el, row, slots, row.at, !!row.preview, writer);
        return true;
      }
      case 'local-user': {
        if (!fresh(row.prompt, ctx.host.topicColour(row.prompt.topic) + ':' + day)) return false;
        userRow(ctx, el, row.prompt, slots, row.at, false);
        return true;
      }
      case 'waiting': {
        const writer = writerOf(state, row.prompt.person);
        if (!fresh(row.prompt, [row.mode, !!row.preview, writer?.name, writer?.title].join())) return false;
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
        userRow(ctx, el, prompt, slots, stamp, !!row.preview, writer);
        return true;
      }
      case 'notice': case 'warning': {
        if (!fresh(row.notice, String(day))) return false;
        el.replaceChildren(noticeRow(ctx, row.notice));
        return true;
      }
      case 'bash': case 'card': {
        const item = row.kind === 'bash' ? row : ctx.host.card(row.id);
        if (!item || !fresh(item, String(day))) return false;
        if (!card) { card = commandRun(ctx, item, row.kind === 'bash' ? 'bash:' + row.item : 'live-bash:' + row.id); el.replaceChildren(card.view);
          } else card.update(item);
        return true;
      }
      case 'title': {
        const name = ctx.host.topicName(row.topic), topic = row.topic;
        const archive = ctx.host.topicArchive(topic);
        if (!fresh(topic, JSON.stringify([name, row.unread, archive]))) return false;
        const carrier = node('div', undefined, 'ko-topic-carrier'), title = node('div', undefined, 'ko-topic-group'), button = node('button', name);
        const chevron = node('span', undefined, 'ko-inbox-chevron'), menu = node('button');
        const icon = node('span', undefined, 'ko-topic-chevron'), hang = node('span', undefined, 'ko-topic-back');
        icon.setAttribute('aria-hidden', 'true'); hang.append(icon);
        menu.tabIndex = -1;
        menu.setAttribute('aria-label', 'Topics'); menu.setAttribute('aria-haspopup', 'dialog'); menu.setAttribute('aria-expanded', 'false');
        menu.append(hang); chevron.append(menu);
        menu.onclick = () => ctx.host.openInboxTopics(menu);
        button.replaceChildren(node('span', name, 'ko-thread-name'));
        button.onclick = () => ctx.host.showTopic(topic);
        title.append(chevron, button);
        if (row.unread) title.append(node('span', String(row.unread), 'ko-thread-count'));
        const addAction = (text: string, label: string, click: (event: MouseEvent) => void) => {
          const action = node('button', text, 'ko-topic-act ko-title-act');
          action.type = 'button'; action.tabIndex = -1; action.setAttribute('aria-label', label);
          action.onclick = event => { event.stopPropagation(); click(event); };
          title.append(action);
        };
        if (archive) {
          const label = archive.archived ? 'Restore' : 'Archive';
          addAction(label.toLowerCase(), label + ' ' + name, event => ctx.host.archiveTopic(topic, !archive.archived, event.detail === 0));
        }
        if (row.unread > 0) addAction('mark read', 'Mark ' + name + ' read', () => ctx.host.markTopicRead(topic));
        carrier.append(title); el.classList.add('ko-topic-title-row'); el.replaceChildren(carrier);
        return true;
      }
      case 'reply':
        el.setAttribute('aria-label', 'Reply to ' + ctx.host.topicName(row.topic));
        ctx.host.reply(el, row); return true;
      case 'unread': if (el.firstChild) return false; el.append(node('div', 'new messages', 'ko-unread')); return true;
      case 'log': case 'ending': return false;
    }
  };
  return {
    el,
    update(next) {
      if (next.kind === 'text' || next.kind === 'run') return;
      row = next;
      const seq = sourceSeq(row);
      if (seq === undefined) delete el.dataset.seq; else el.dataset.seq = String(seq);
      if (render()) ctx.mark(el);
      inbox.paint(row, el.firstElementChild instanceof HTMLElement ? el.firstElementChild : undefined);
    },
    measure: inbox.measure,
    dispose() {},
  };
}
