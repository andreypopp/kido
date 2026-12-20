import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { listKey } from '../../webview/ui/list-key.ts';
import { List } from '../../webview/ui/list.tsx';
import { LineField } from '../../webview/ui/line-field.tsx';
import { TextButton } from '../../webview/ui/text-button.tsx';
import type { DialogAnswer } from '../koa-records.ts';

type Question = { id: string; title: string; detail?: string; expires?: number; queued?: { count: number; next: string }; whilePending: 'locked' | 'cancel'; submit?: string }
  & ({ method: 'select'; options: readonly string[] } | { method: 'confirm' | 'close' } | { method: 'input'; placeholder: string } | { method: 'editor'; prefill: string });
type Actions = { answer(id: string, value: DialogAnswer): Promise<boolean> };

function QuestionView({ question, actions }: { question: Question; actions: Actions }) {
  const [marked, setMarked] = useState(0);
  const [value, setValue] = useState(question.method === 'editor' ? question.prefill : '');
  const [pending, setPending] = useState(false);
  const [now, setNow] = useState(Date.now);
  const ref = useRef<HTMLFormElement>(null);
  const sending = useRef(false);
  useLayoutEffect(() => { (ref.current?.querySelector<HTMLElement>('input,textarea') ?? ref.current)?.focus(); }, []);
  useEffect(() => {
    if (question.expires === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [question.expires]);
  const answer = async (cancelled: boolean) => {
    if (sending.current && (!cancelled || question.whilePending === 'locked')) return;
    sending.current = true; setPending(true);
    const result: DialogAnswer = cancelled ? { type: 'cancelled' } : question.method === 'confirm' || question.method === 'close' ? { type: 'confirmed', confirmed: true } : { type: 'value', value: question.method === 'select' ? question.options[marked] ?? '' : value };
    if (!await actions.answer(question.id, result)) { sending.current = false; setPending(false); }
  };
  return <form ref={ref} className="koa-question" tabIndex={-1} onSubmit={event => { event.preventDefault(); void answer(false); }} onKeyDownCapture={event => {
    if (event.metaKey || event.nativeEvent.isComposing || event.ctrlKey && event.key !== 'Enter') return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); void answer(true); }
    else if (question.method === 'select' && listKey(event.key, marked, question.options.length, 'top') !== undefined) { event.preventDefault(); event.stopPropagation(); setMarked(listKey(event.key, marked, question.options.length, 'top') ?? marked); }
    else if (question.method === 'select' && /^[1-9]$/.test(event.key)) { event.preventDefault(); setMarked(Math.min(question.options.length - 1, Number(event.key) - 1)); }
    else if (event.key === 'Enter' && (question.method !== 'editor' || event.ctrlKey) && !(event.target instanceof HTMLButtonElement)) { event.preventDefault(); event.stopPropagation(); void answer(false); }
  }}>
    <div className="koa-question-head"><span>{question.title}</span>{question.expires !== undefined && <span className="koa-question-time">{Math.ceil(Math.max(0, question.expires - now) / 1000)}s</span>}</div>
    {question.detail && <div className="koa-question-detail">{question.detail}</div>}
    {question.method === 'select' && <div onDoubleClick={() => { void answer(false); }}><List rows={question.options.map((text, index) => ({ text, index }))} from="top" marked={marked} label={question.title} onMark={setMarked} onChoose={() => {}} row={row => <><span className="ko-row-key">{row.index + 1}</span><span>{row.text}</span></>} /></div>}
    {question.method === 'input' && <LineField value={value} state="rest" label={question.title} placeholder={question.placeholder} onChange={setValue} />}
    {question.method === 'editor' && <LineField value={value} state="rest" label={question.title} lines={6} onChange={setValue} />}
    <div className="koa-question-actions"><TextButton kind="rest" disabled={pending && question.whilePending === 'locked'} onClick={() => { void answer(true); }}>{question.method === 'confirm' && !question.submit ? 'No' : 'Cancel'} <span className="koa-key">esc</span></TextButton><TextButton kind="main" disabled={pending} onClick={() => { void answer(false); }}>{question.submit ?? (question.method === 'close' ? 'Close' : question.method === 'confirm' ? 'Yes' : question.method === 'select' ? 'Select' : 'Submit')} <span className="koa-key">{question.method === 'editor' ? '⌃↩' : '↩'}</span></TextButton></div>
    {question.queued && <div className="koa-question-queued">+{question.queued.count} queued · {question.queued.next}</div>}
  </form>;
}

export function mountQuestion(host: HTMLElement, actions: Actions): (question: Question | undefined) => void {
  const root = createRoot(host);
  return question => flushSync(() => root.render(question ? <QuestionView key={question.id} question={question} actions={actions} /> : null));
}
