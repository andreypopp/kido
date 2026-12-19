import type { JobPlace, JobSnapshot } from '../records.ts';
import type { LogChunk, PageRecord, View } from '../koa-records.ts';
import { createOutput, type StyledLine } from './job-output.ts';

type JobView = Extract<View, { type: 'job' }>;
type Reset = Extract<PageRecord, { type: 'job-reset' }>;
type Append = Extract<PageRecord, { type: 'job-append' }>;

import { dateAttributes } from '../../webview/ui/date-label.ts';

export type JobFoot = { time: string; count: string };

type JobEnv = {
  root: HTMLElement;
  foot(foot: JobFoot | undefined): void;
  node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K];
  log(label: HTMLElement): void;
  earlier(id: string, epoch: string, before: number): Promise<LogChunk>;
  resync(): void;
  changed(): void;
  reportError(error: unknown): void;
};

const bytes64 = (data: string): Uint8Array => Uint8Array.from(atob(data), char => char.charCodeAt(0));
const at = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const size = (value: number) => value >= 1e6 ? Number((value / 1e6).toFixed(1)) + ' MB' : value >= 1e3 ? Number((value / 1e3).toFixed(1)) + ' kB' : value + ' B';
function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000)), pad = (value: number) => String(value).padStart(2, '0');
  return seconds >= 3600 ? Math.floor(seconds / 3600) + 'h ' + pad(Math.floor(seconds / 60) % 60) + 'm' : seconds >= 60 ? Math.floor(seconds / 60) + 'm ' + pad(seconds % 60) + 's' : seconds + 's';
}
const place = (value: JobPlace) => value.type === 'runtime' ? 'runtime ' + value.name : value.type === 'remote' ? value.host : value.type === 'mac' ? 'this Mac' : 'this machine';

export function createJobPage(env: JobEnv) {
  const { node, root } = env;
  const header = node('div', undefined, 'koa-job-head'), older = node('button', undefined, 'jolder ko-load-row ko-text-button'), out = node('pre', undefined, 'jout');
  older.hidden = out.hidden = true;
  root.append(older, header, out);
  let view: JobView | undefined, loaded: { id: string; epoch: string; start: number; end: number; chunks: Uint8Array[]; output: ReturnType<typeof createOutput>; rows: HTMLElement[]; pending?: Promise<boolean> } | undefined;

  const row = (line: StyledLine) => {
    const result = node('div', undefined, 'ln');
    result.dataset.byte = String(line.byte);
    for (const span of line.spans) {
      const part = node('span', span.text);
      if (span.bold) part.style.fontWeight = '600';
      if (span.dim) part.style.opacity = '.6';
      if (span.fg !== undefined) part.style.color = 'var(--ko-color-' + span.fg + ')';
      if (span.bg !== undefined) { part.style.background = 'var(--ko-color-' + span.bg + ')'; }
      result.append(part);
    }
    if (!line.spans.length) result.append(node('br'));
    return result;
  };
  const paint = (replaceFrom: number, lines: StyledLine[]) => {
    if (!loaded) return;
    for (const stale of loaded.rows.splice(replaceFrom)) stale.remove();
    const rows = lines.map(row);
    out.append(...rows); loaded.rows.push(...rows);
    out.hidden = !loaded.rows.length;
  };
  const joined = (chunks: Uint8Array[]) => { const all = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0)); let offset = 0; for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.length; } return all; };
  const render = (start: number, bytes: Uint8Array) => {
    if (!loaded) return;
    for (const stale of loaded.rows.splice(0)) stale.remove();
    loaded.output = createOutput(start, start > 0);
    paint(0, loaded.output.append(bytes).lines);
  };

  const drawHeader = (job: JobSnapshot, owner: { id: string; name: string } | undefined) => {
    const name = env.node('div', job.name, 'nm');
    if (job.service) name.append(env.node('span', 'service', 'svc'));
    const command = env.node('div', job.command, 'cmd'), facts = env.node('div', undefined, 'ko-facts');
    const by = env.node('a', owner ? '@' + owner.name : '', 'who'); if (owner) by.dataset.view = owner.id;
    const started = env.node('span'), stamp = document.createElement('time');
    Object.assign(stamp, dateAttributes(job.startedAt)); stamp.textContent = at(job.startedAt);
    started.append(env.node('span', 'started ', 'ko-fact-key'), stamp);
    if (owner) started.append(env.node('span', ' by ', 'ko-fact-key'), by);
    const where = env.node('span'); where.append(env.node('span', 'on ', 'ko-fact-key'), place(job.place));
    const path = env.node('a', job.log, 'ko-path-open'); path.href = '/job/log'; path.target = '_blank'; path.rel = 'noopener';
    env.log(path);
    const log = env.node('span'); log.append(env.node('span', 'log ', 'ko-fact-key'), path);
    facts.append(started, where, log);
    header.replaceChildren(name, command, facts);
  };
  let footSignature = '';
  const drawFoot = () => {
    if (!view) return;
    const { job } = view;
    const foot: JobFoot = { time: clock(Date.now() - job.startedAt), count: loaded ? size(loaded.end) : '' };
    const signature = JSON.stringify(foot);
    if (signature !== footSignature) { footSignature = signature; env.foot(foot); }
  };
  const drawOlder = () => {
    older.hidden = !loaded || loaded.start === 0;
    if (loaded && loaded.start > 0) older.textContent = 'Load earlier output · ' + size(loaded.start) + ' on disk';
  };

  const earlier = (): Promise<boolean> => {
    const current = loaded;
    if (!current || current.start === 0) return Promise.resolve(false);
    return current.pending ??= env.earlier(current.id, current.epoch, current.start).then(chunk => {
      if (loaded !== current || chunk.end !== current.start) return false;
      const all = joined([bytes64(chunk.data), ...current.chunks]);
      current.chunks = [all];
      current.start = chunk.start;
      render(current.start, all);
      drawOlder();
      env.changed();
      return true;
    }).catch(error => { if (loaded === current) { env.reportError(error); } return false; }).finally(() => { current.pending = undefined; env.changed(); });
  };
  older.onclick = () => { void earlier(); };

  return {
    get pending() { return loaded?.pending !== undefined; },
    rows: () => loaded?.rows ?? [],
    row(byte: number) {
      const rows = loaded?.rows ?? [];
      let low = 0, high = rows.length;
      while (low < high) { const middle = (low + high) >> 1; if (Number(rows[middle].dataset.byte) < byte) low = middle + 1; else high = middle; }
      return rows[low]?.dataset.byte === String(byte) ? rows[low] : undefined;
    },
    start: () => loaded?.start ?? 0,
    earlier,
    show(next: JobView) {
      if (view?.id !== next.id) { loaded = undefined; out.replaceChildren(); out.hidden = true; older.hidden = true; }
      view = next;
      const owner = next.path.at(-2);
      drawHeader(next.job, owner);
      drawFoot(); drawOlder();
    },
    hide() { if (footSignature) { footSignature = ''; env.foot(undefined); } view = undefined; loaded = undefined; out.replaceChildren(); header.replaceChildren(); older.hidden = true; },
    tick() { if (view) drawFoot(); },
    cursor: () => loaded && { epoch: loaded.epoch, after: loaded.end },
    reset(record: Reset) {
      if (!view || view.id !== record.view) return;
      const first = bytes64(record.data);
      out.replaceChildren();
      loaded = { id: record.view, epoch: record.epoch, start: record.start, end: record.end, chunks: [first], output: createOutput(record.start, record.start > 0), rows: [] };
      render(record.start, first);
      drawOlder(); drawFoot();
    },
    append(record: Append) {
      if (!loaded || loaded.id !== record.view || loaded.epoch !== record.epoch) return;
      if (record.start > loaded.end) { env.resync(); return; }
      const data = bytes64(record.data), skip = loaded.end - record.start;
      if (skip >= data.length) return;
      const fresh = data.subarray(skip);
      loaded.chunks.push(fresh); loaded.end += fresh.length;
      const result = loaded.output.append(fresh, false);
      paint(result.replaceFrom, result.lines);
      drawFoot();
    },
  };
}
