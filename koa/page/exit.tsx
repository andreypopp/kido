import { useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { TextButton } from '../../webview/ui/text-button.tsx';

import { dateAttributes } from '../../webview/ui/date-label.ts';

type Exit = { at: number; label: string; message: string; fresh: boolean };
function ExitView({ exit, start }: { exit: Exit; start(): Promise<boolean> }) {
  const [pending, setPending] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const sending = useRef(false);
  useLayoutEffect(() => { ref.current?.querySelector('button')?.focus(); }, []);
  return <div ref={ref} className="koa-exit">
    <div className="koa-exit-head"><span>koa could not start the agent</span><time {...dateAttributes(exit.at)}>{exit.label}</time></div>
    <pre>{exit.message}</pre>
    {exit.fresh && <div className="koa-exit-fresh">No session file was saved. Start again starts a fresh session.</div>}
    <div className="koa-exit-actions"><TextButton kind="main" disabled={pending} onClick={() => {
      if (sending.current) return;
      sending.current = true; setPending(true);
      void start().then(ok => { if (!ok) { sending.current = false; setPending(false); } });
    }}>Start again <span className="koa-key">↩</span></TextButton></div>
  </div>;
}
export function mountExit(host: HTMLElement, start: () => Promise<boolean>): (exit: Exit | undefined) => void {
  const root = createRoot(host);
  return exit => flushSync(() => root.render(exit ? <ExitView key={exit.at} exit={exit} start={start} /> : null));
}
