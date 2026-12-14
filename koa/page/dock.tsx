import { memo, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Band } from '../../webview/ui/band.tsx';
import { TextButton } from '../../webview/ui/text-button.tsx';
import { FootCells } from '../../webview/ui/foot-cells.tsx';
import { ToggleWords } from '../../webview/ui/toggle-words.tsx';
import type { SessionScope } from '../koa-records.ts';
import type { TopicId } from '../records.ts';
import { Meter } from '../../webview/ui/meter.tsx';
import type { JobFoot } from './job.ts';
import { markdownLine } from '../markdown-line.ts';

export type Dock = {
  view: string;
  draftOff: boolean;
  picking: 'model' | 'thinking' | undefined;
  sessions: { shown: number; total: number; scope: SessionScope } | undefined;
  bar: 'accent' | 'warning' | 'error' | 'none';
  latest: { unread: number } | undefined;
  queue: readonly { index: number; text: string; attachments: number; kind: 'steer' | 'follow-up'; topic?: { id: TopicId; label?: string } }[];
  foot: { model: string; thinking: string; tokens: string; percent: string; part: number; high: boolean; extras: readonly [key: string, text: string][]; cwd: readonly [lead: string, name: string] };
  job: JobFoot | undefined;
  alert: string;
  drop: boolean;
  editing: string | undefined;
};
export type DockActions = { scope(scope: SessionScope): void; latest(): void; unqueue(kind: 'steer' | 'follow-up', index: number, text: string, topic?: TopicId): Promise<boolean>; pick(kind: 'model' | 'thinking'): void; editorPane(): void; job(): void };
export type DockSlots = { draft: HTMLElement; attachments: HTMLElement; question: HTMLElement; exit: HTMLElement; work: HTMLElement };

const QueueRow = memo(function QueueRow(row: Dock['queue'][number] & { unqueue: DockActions['unqueue'] }) {
  const { kind, index, text, attachments, topic, unqueue } = row;
  const [pending, setPending] = useState(false);
  const display = useMemo(() => markdownLine(text), [text]);
  return <div className="ko-band-row">
    <span className="ko-band-row-text">{display}{attachments > 0 && <span className="ko-band-row-count"> · {attachments} {attachments === 1 ? 'file' : 'files'}</span>}</span>
    <span className="ko-band-row-label">{topic?.label && <>{topic.label} · </>}{kind}</span>
    <button type="button" className="ko-text-button ko-text-button-rest ko-band-row-remove" disabled={pending} aria-label="Remove from the queue" title="Remove from the queue" onClick={() => {
      setPending(true);
      void unqueue(kind, index, text, topic?.id).finally(() => setPending(false));
    }}>×</button>
  </div>;
});

export function mountDock(host: HTMLElement, slots: DockSlots, actions: DockActions): ((dock: Dock) => void) & { job(job: JobFoot | undefined): void } {
  const root = createRoot(host);
  const jobHost = host.ownerDocument.createElement('div'), jobRoot = createRoot(jobHost);
  const jobSlot = (node: HTMLDivElement | null) => { if (node) node.append(jobHost); };
  const renderJob = (job: JobFoot | undefined) => flushSync(() => jobRoot.render(job ? <div className="koa-job-foot"><FootCells cells={[
          { key: 'state', content: <span className="koa-job-state"><span className="ko-dot ko-dot-running" />running</span> },
          { key: 'time', content: job.time },
          { key: 'count', content: job.count },
          { key: 'action', content: <TextButton kind="danger" onClick={actions.job}>Stop</TextButton> },
        ]} /></div> : null));
  const draftSlot = (node: HTMLDivElement | null) => { if (node) node.append(slots.draft); };
  const attachmentSlot = (node: HTMLDivElement | null) => { if (node) node.append(slots.attachments); };
  const questionSlot = (node: HTMLDivElement | null) => { if (node) node.append(slots.question); };
  const exitSlot = (node: HTMLDivElement | null) => { if (node) node.append(slots.exit); };
  const workSlot = (node: HTMLDivElement | null) => { if (node) node.append(slots.work); };
  return Object.assign((dock: Dock) => { flushSync(() => root.render(
    <div className="koa-dock" title={dock.editing ? 'Editing in ' + dock.editing : undefined} onMouseDown={event => { if (dock.editing) event.preventDefault(); }} onClickCapture={event => { if (dock.editing) { event.preventDefault(); event.stopPropagation(); actions.editorPane(); } }}>
      <Band tint="neutral" bar={dock.bar} width="measure" off={dock.editing !== undefined}>
        {dock.sessions && <div className="koa-session-controls" onMouseDown={event => event.preventDefault()}><span>{dock.sessions.shown} of {dock.sessions.total} sessions</span><ToggleWords words={[{ value: 'current', label: 'this folder' }, { value: 'all', label: 'all' }]} value={dock.sessions.scope} onChange={actions.scope} /></div>}
        <div className="koa-over"><button key={dock.view} type="button" tabIndex={-1} id="latest" hidden={!!dock.sessions || dock.job !== undefined} inert={!dock.latest} className={`ko-band ko-band-bar-${dock.bar} koa-latest${dock.latest ? ' show' : ''}`} onMouseDown={event => event.preventDefault()} onClick={actions.latest}><span>{dock.latest?.unread ? <>↓ <span className="ko-count">{dock.latest.unread}</span> new</> : '↓ Latest'}</span></button><div ref={workSlot} /></div>
        <div ref={questionSlot} />
        <div ref={exitSlot} />
        <div ref={jobSlot} />
        <div className={dock.draftOff ? "ko-band-off" : undefined} hidden={dock.job !== undefined}><div className="ko-band-content" id="composer">
          <div id="queue" className="koa-queue">{dock.queue.map(row => <QueueRow key={JSON.stringify([dock.view, row.kind, row.index, row.text])} {...row} unqueue={actions.unqueue} />)}</div>
          {dock.alert && <div className="ko-notice ko-notice-error ko-notice-clamp" role="alert" title={dock.alert}><span className="ko-notice-text">{dock.alert}</span></div>}
          {dock.drop && <div className="ko-band-row koa-drop">Drop to attach</div>}
          <div ref={attachmentSlot} hidden={!!dock.sessions} />
          <div ref={draftSlot} />
          <FootCells cells={[
            { key: 'model', content: <span id="model-cell" className="koa-model-cell"><button id="model" type="button" className="ko-text-button ko-text-button-rest" aria-label="Choose model" onPointerDown={dock.picking === 'model' ? event => event.stopPropagation() : undefined} onClick={() => actions.pick('model')}>{dock.foot.model}</button><button id="thinking" type="button" className="ko-text-button ko-text-button-rest" aria-label="Choose thinking level" onPointerDown={dock.picking === 'thinking' ? event => event.stopPropagation() : undefined} onClick={() => actions.pick('thinking')}>{dock.foot.thinking ? '· ' + dock.foot.thinking : ''}</button></span> },
            { key: 'context', content: <span className="koa-context"><span id="context-bar"><Meter part={dock.foot.part} tone={dock.foot.high ? 'warning' : 'rest'} /></span><span id="tokens" className="koa-tokens">{dock.foot.tokens}</span><span id="percent" className="koa-percent">{dock.foot.percent}</span></span> },
            ...dock.foot.extras.map(([key, text]) => ({ key: 'extra:' + key, content: <span className="koa-extra"><span>{key}</span> {text}</span> })),
            { key: 'cwd', content: <span id="cwd" className="koa-cwd"><span className="lead">{dock.foot.cwd[0]}</span>{dock.foot.cwd[1]}</span> },
          ]} />
        </div></div>
      </Band>
    </div>,
  )); renderJob(dock.job); }, { job: renderJob });
}
