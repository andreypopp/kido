import { FilledButton } from "../../webview/ui/filled-button.tsx";
import { ToggleWord } from "../../webview/ui/toggle-word.tsx";
import { ToggleWords } from "../../webview/ui/toggle-words.tsx";
import { TextButton } from "../../webview/ui/text-button.tsx";
import type { Review } from "../review.ts";

export type ToastMessage = { text: string; action?: { label: string; run(): void } };

export function Toast({ message }: { message: ToastMessage }) {
  return <div id="toast" className="ko-notice ko-notice-line" role="status" aria-live="polite">
    {message.text && <span className="ko-notice-text">{message.text}</span>}
    {message.action && <TextButton kind="rest" label={message.action.label} onClick={message.action.run}>{message.action.label}</TextButton>}
  </div>;
}

export function Foot(props: {
  count: number; comments: boolean; layout: Review["layout"]; wrap: boolean;
  sendLabel: string; sendDisabled: boolean; composer: boolean; expanded: boolean;
  summary?: string; toast?: ToastMessage;
  onComments(): void; onLayout(layout: Review["layout"]): void; onWrap(): void;
  onSend(): void; onMenu(): void;
}) {
  return <>
    <div id="review-controls">
      <span id="comments-button"><ToggleWord on={props.comments} disabled={!props.count} mark="underline" onChange={props.onComments}>Comments{props.count ? ` ${props.count}` : ""}</ToggleWord></span>
      <span id="layout"><ToggleWords words={[{ value: "split", label: "Split" }, { value: "stacked", label: "Stacked" }]} value={props.layout} onChange={props.onLayout} /></span>
      <span id="wrap"><ToggleWord on={props.wrap} onChange={props.onWrap}>Wrap</ToggleWord></span>
      <div id="send-controls">
        <div id="sent-summary" hidden={!props.summary}>{props.summary}</div><span id="send-button" hidden={!!props.summary}><FilledButton disabled={props.sendDisabled} onClick={props.onSend} arrow={{ label: "Choose an agent", expanded: props.expanded, disabled: props.composer, onClick: props.onMenu }}>{props.sendLabel}</FilledButton></span>
      </div>
    </div>
    {props.toast && <Toast message={props.toast} />}
  </>;
}
