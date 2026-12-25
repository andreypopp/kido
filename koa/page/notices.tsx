import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Pill } from '../../webview/ui/pill.tsx';
import { Popup } from '../../webview/ui/popup.tsx';
import { dateAttributes } from '../../webview/ui/date-label.ts';
import { createNotices, type Level, type NoticeItem, type NoticesActions, type NoticesModel } from './notice-state.ts';
import { timestamp } from './transcript/row-text.ts';

const Dot = ({ level }: { level: Level }) => <span className={'ko-dot' + (level === 'warning' ? ' ko-dot-waiting' : level === 'error' ? ' ko-dot-error' : '')} />;
const textOf = ({ notice: { text } }: NoticeItem) => text.cut ? text.text + '…' : text.text;
const NAMES = { info: '', warning: 'Warning: ', error: 'Error: ' };

function NoticesChip(props: NonNullable<NoticesModel['chip']> & { onClick(): void }) {
  const { count, level } = props;
  const label = (count ? count + (count === 1 ? ' new notice' : ' new notices') : 'Notices') + (level === 'info' ? '' : ', ' + level);
  return <Pill className="koa-chip-notices" label={label} expanded={props.expanded} onClick={props.onClick}>
    <Dot level={props.level} />{count > 0 && <span>{count}</span>}</Pill>;
}

function FreshChip(props: { item: NoticeItem; onClick(): void }) {
  const level = props.item.notice.level ?? 'info';
  return <div className="koa-fresh" data-leaving={props.item.leaving || undefined} role={level === 'error' ? 'alert' : undefined}>
    <Pill className={'koa-chip-fresh koa-level-' + level} label={NAMES[level] + textOf(props.item)} onClick={props.onClick}>
      <Dot level={level} /><span className="koa-fresh-text">{textOf(props.item)}</span></Pill></div>;
}

function NoticeRow(props: { item: NoticeItem & { open: boolean }; onClick(): void }) {
  const { notice, open } = props.item, level = notice.level ?? 'info';
  const time = timestamp(notice.at);
  return <div className={'koa-msg koa-level-' + level} role="button" aria-expanded={open} aria-label={`${NAMES[level]}${textOf(props.item)}, ${notice.source}, ${time}`} data-open={open || undefined} onClick={props.onClick}>
    <Dot level={level} /><span className="koa-msg-text">{textOf(props.item)}{open && notice.text.cut > 0 && <span className="koa-msg-cut">{notice.text.cut} bytes omitted</span>}</span><span className="koa-msg-source">{notice.source}</span><time className="ko-time" {...dateAttributes(notice.at)}>{time}</time></div>;
}

export function mountNotices(host: HTMLElement, actions: NoticesActions) {
  const root = createRoot(host);
  const notices = createNotices(actions, ({ chip, fresh, list }) => {
    flushSync(() => root.render(<>
      <div className="koa-fresh-stack" role="status" onPointerEnter={() => notices.hold(true)} onPointerLeave={() => notices.hold(false)}>
        {fresh.map(item => <FreshChip key={item.key} item={item} onClick={() => notices.open(item.key)} />)}
      </div>
      {list && <div className="koa-notices-list"><Popup anchor="above" label="Notices" opener={host} closeOnEscape={false} onClose={notices.close}>
        {list.length ? <div className="koa-notices-viewport"><div>{list.map(item => <NoticeRow key={item.key} item={item} onClick={() => notices.toggleRow(item.key)} />)}</div></div>
          : <div className="koa-msg">No notices</div>}
      </Popup></div>}
      {chip && <NoticesChip {...chip} onClick={notices.toggle} />}
    </>));
  });
  return notices;
}
