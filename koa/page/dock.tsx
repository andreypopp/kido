import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Band } from '../../webview/ui/band.tsx';
import { TextButton } from '../../webview/ui/text-button.tsx';
import { FootCells } from '../../webview/ui/foot-cells.tsx';
import { ToggleWords } from '../../webview/ui/toggle-words.tsx';
import type { SessionScope } from '../koa-records.ts';
import { Meter } from '../../webview/ui/meter.tsx';
import type { JobFoot } from './job.ts';
import { LatestChip } from './work-chip.tsx';

export type Dock = {
  view: string;
  draftOff: boolean;
  picking: 'model' | 'thinking' | undefined;
  sessions: { shown: number; total: number; scope: SessionScope } | undefined;
  bar: ComponentProps<typeof Band>['bar'];
  chips?: { latest: { unread: number } | undefined };
  cwd: readonly [lead: string, name: string];
  foot: { model: string; thinking: string; tokens: string; percent: string; part: number; high: boolean; extras: readonly [key: string, text: string][] } | undefined;
  job: JobFoot | undefined;
  alert: string;
  drop: boolean;
  editing: string | undefined;
};
type DockActions = { scope(scope: SessionScope): void; latest(): void; pick(kind: 'model' | 'thinking'): void; editorPane(): void; job(): void };
type DockSlots = { draft: HTMLElement; attachments: HTMLElement; question: HTMLElement; exit: HTMLElement; work: HTMLElement; notices: HTMLElement };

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
  const draftSlot = (node: HTMLDivElement | null) => { if (node && slots.draft.parentElement !== node) node.append(slots.draft); };
  const attachmentSlot = (node: HTMLDivElement | null) => { if (node) node.append(slots.attachments); };
  const questionSlot = (node: HTMLDivElement | null) => { if (node) node.append(slots.question); };
  const exitSlot = (node: HTMLDivElement | null) => { if (node) node.append(slots.exit); };
  const workSlot = (node: HTMLDivElement | null) => { if (node) node.append(slots.work); };
  const noticesSlot = (node: HTMLDivElement | null) => { if (node) node.append(slots.notices); };
  return Object.assign((dock: Dock) => { const { foot } = dock; flushSync(() => root.render(
    <div className="koa-dock" title={dock.editing ? 'Editing in ' + dock.editing : undefined} onMouseDown={event => { if (dock.editing) event.preventDefault(); }} onClickCapture={event => { if (dock.editing) { event.preventDefault(); event.stopPropagation(); actions.editorPane(); } }}>
      {dock.chips && <><div className="koa-dock-edge ko-scroll-shadow" data-on={dock.chips.latest ? true : undefined} />
        <div className="koa-chips"><div className="koa-work-slot" ref={workSlot} />{dock.chips.latest && <LatestChip key={dock.view} unread={dock.chips.latest.unread} onClick={actions.latest} />}<div className="koa-notices-slot" ref={noticesSlot} /></div></>}
      <Band tint="none" bar={dock.bar} width="measure" off={dock.editing !== undefined}>
        {dock.sessions && <div className="koa-session-controls" onMouseDown={event => event.preventDefault()}><span>{dock.sessions.shown} of {dock.sessions.total} sessions</span><ToggleWords words={[{ value: 'current', label: 'this folder' }, { value: 'all', label: 'all' }]} value={dock.sessions.scope} onChange={actions.scope} /></div>}
        <div ref={questionSlot} />
        <div ref={exitSlot} />
        <div ref={jobSlot} />
        <div className={dock.draftOff ? "ko-band-off" : undefined} hidden={dock.job !== undefined}><div className="ko-band-content" id="composer">
          {dock.alert && <div className="ko-notice ko-notice-error ko-notice-clamp" role="alert" title={dock.alert}><span className="ko-notice-text">{dock.alert}</span></div>}
          {dock.drop && <div className="ko-band-row koa-drop">Drop to attach</div>}
          <div ref={attachmentSlot} hidden={!!dock.sessions} />
          <div ref={draftSlot} />
          <FootCells cells={[
            ...(foot ? [
              { key: 'model', content: <span id="model-cell" className="koa-model-cell"><button id="model" type="button" className="ko-text-button ko-text-button-rest" aria-label="Choose model" onPointerDown={dock.picking === 'model' ? event => event.stopPropagation() : undefined} onClick={() => actions.pick('model')}>{foot.model}</button><button id="thinking" type="button" className="ko-text-button ko-text-button-rest" aria-label="Choose thinking level" onPointerDown={dock.picking === 'thinking' ? event => event.stopPropagation() : undefined} onClick={() => actions.pick('thinking')}>{foot.thinking ? '· ' + foot.thinking : ''}</button></span> },
              { key: 'context', content: <span className="koa-context"><span id="context-bar"><Meter part={foot.part} tone={foot.high ? 'warning' : 'rest'} /></span><span id="tokens" className="koa-tokens">{foot.tokens}</span><span id="percent" className="koa-percent">{foot.percent}</span></span> },
              ...foot.extras.map(([key, text]) => ({ key: 'extra:' + key, content: <span className="koa-extra"><span>{key}</span> {text}</span> })),
            ] : []),
            { key: 'cwd', content: <span id="cwd" className="koa-cwd"><span className="lead">{dock.cwd[0]}</span>{dock.cwd[1]}</span> },
          ]} />
        </div></div>
      </Band>
    </div>,
  )); renderJob(dock.job); }, { job: renderJob });
}
