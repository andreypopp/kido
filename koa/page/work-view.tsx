import { memo } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Popup } from '../../webview/ui/popup.tsx';
import { duration, worked } from './transcript/row-run.ts';
import { phase } from './working.ts';
import { Dots, WorkChip } from './work-chip.tsx';
import type { WorkStep } from '../koa-records.ts';
import type { WorkLine } from './work.ts';

const Steps = memo(function Steps({ steps }: { steps: readonly WorkStep[] }) {
  return <div className="koa-work-viewport"><div>{steps.map(step => <div key={step.key} className={'ko-row koa-work-step' + (step.state.type === 'ended' && step.state.failed ? ' failed' : '')} onMouseDown={event => event.preventDefault()}>
    <span className="koa-work-name">{step.name}</span><span className="koa-work-summary">{step.summary}</span>
    {step.state.type === 'live' ? <Dots /> : <span className="ko-time">{duration(step.state.ms)}</span>}
  </div>)}</div></div>;
});

export function mountWork(host: HTMLElement) {
  const root = createRoot(host);
  host.hidden = true;
  let shown: WorkLine | undefined, view: string | undefined, opener: HTMLButtonElement | undefined, time = '';
  let steps: readonly WorkStep[] = [];
  const close = () => {
    if (!opener) return false;
    opener = undefined;
    steps = [];
    paint();
    return true;
  };
  const toggle = (button: HTMLButtonElement) => {
    if (close() || !shown) return;
    steps = shown.steps();
    if (!steps.length) return;
    opener = button;
    paint();
    phase(host, shown.since);
  };
  const paint = () => flushSync(() => root.render(shown && <>
    <WorkChip work={shown} time={time} expanded={!!opener} onToggle={toggle} />
    {opener && <div className="koa-chip-steps"><Popup anchor="above" label="Work steps" opener={opener} closeOnEscape={false} onClose={close}>
      <Steps steps={steps} />
    </Popup></div>}
  </>));
  return {
    render(next: WorkLine | undefined, nextView: string) {
      if (!shown && !next) return;
      if (nextView !== view || next?.type !== shown?.type || next?.since !== shown?.since) opener = undefined;
      steps = opener && next ? next.steps() : [];
      if (!steps.length) opener = undefined;
      view = nextView;
      shown = next;
      host.hidden = !next;
      time = next ? worked(Date.now() - next.since) : '';
      paint();
      if (next) phase(host, next.since);
    },
    tick() {
      if (!shown) return;
      const next = worked(Date.now() - shown.since);
      if (next !== time) { time = next; paint(); }
    },
    close,
    isOpen: () => !!opener,
  };
}
