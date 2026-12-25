import type { Notice, NoticesRecord } from '../koa-records.ts';

export type Level = 'info' | 'warning' | 'error';
export type NoticeView = { key: string; session: string | undefined };
export type NoticeItem = { key: string; notice: Notice; leaving?: boolean };
export type NoticesModel = {
  chip: { level: Level; count: number; expanded: boolean } | undefined;
  fresh: NoticeItem[];
  list: (NoticeItem & { open: boolean })[] | undefined;
};
export type NoticesActions = { attended(): boolean; hidden(): boolean; selecting(): boolean; still(): boolean; read(epoch: string, before: number): void };

const SHOWN_FOR = { info: 5000, warning: 10000, error: 10000 };
const RANKS = { info: 0, warning: 1, error: 2 };
const MAX_FRESH = 3;
const FADE_MS = 160;
const levelOf = ({ level }: Notice): Level => level ?? 'info';
// Not the id: a load gives new ids, and a repeat is the same row.
const keyOf = ({ level, source, text }: Notice) => JSON.stringify([level, source, text.text, text.cut]);
const seenKey = ({ at, source, text }: Notice) => JSON.stringify([at, source, text.text]);

type List = { epoch: string; read: number; items: Notice[] };
type Fresh = { notice: Notice; left: number; leaving?: boolean; since?: number; timer?: ReturnType<typeof setTimeout> };

export function createNotices(actions: NoticesActions, paint: (model: NoticesModel) => void) {
  const lists = new Map<string, List>(), seen = new Set<string>(), rows = new Set<string>();
  let view: NoticeView | undefined, lastKey: string | undefined, open: { level: Level } | undefined;
  let fresh: Fresh[] = [], waiting: Notice[] = [], pointer = false;
  const list = () => view && lists.get(view.key);
  const unread = () => { const shown = list(); return shown ? shown.items.filter(({ id }) => id >= shown.read) : []; };
  const highest = (notices: Notice[]) => notices.reduce<Level>((high, notice) => RANKS[levelOf(notice)] > RANKS[high] ? levelOf(notice) : high, 'info');
  const render = () => {
    const count = unread().length;
    paint({
      chip: view && (count || open) ? { level: open ? open.level : highest(unread()), count, expanded: !!open } : undefined,
      fresh: fresh.map(({ notice, leaving }) => ({ key: keyOf(notice), notice, leaving })),
      list: open && (list()?.items ?? []).map(notice => ({ key: keyOf(notice), notice, open: rows.has(keyOf(notice)) })),
    });
  };
  const stop = (entry: Fresh) => {
    if (entry.timer === undefined) return;
    clearTimeout(entry.timer); entry.timer = undefined;
    entry.left -= Date.now() - (entry.since ?? Date.now());
  };
  const keep = (wanted: (entry: Fresh) => boolean) => { fresh = fresh.filter(entry => wanted(entry) || (stop(entry), false)); };
  const remove = (entry: Fresh) => keep(other => other !== entry);
  // A timer and not animationend, which a hidden document does not give. A hold does not stop it.
  const leave = (entry: Fresh) => {
    if (actions.still()) return remove(entry);
    entry.leaving = true;
    entry.timer = setTimeout(() => { remove(entry); render(); }, FADE_MS);
  };
  const run = () => {
    const held = pointer || actions.hidden();
    for (const entry of fresh) {
      if (entry.leaving) continue;
      if (held) { stop(entry); continue; }
      if (entry.timer !== undefined) continue;
      entry.since = Date.now();
      const noticeEnd = () => { entry.timer = undefined; leave(entry); render(); };
      entry.timer = setTimeout(noticeEnd, entry.left);
    }
  };
  const place = (notice: Notice) => {
    const same = fresh.find(entry => keyOf(entry.notice) === keyOf(notice));
    if (same && !same.leaving) { same.notice = notice; return; }
    if (same) remove(same);
    fresh.push({ notice, left: SHOWN_FOR[levelOf(notice)] });
    if (fresh.length <= MAX_FRESH) return;
    remove(fresh.find(entry => entry.leaving) ?? fresh.reduce((low, entry) => RANKS[levelOf(entry.notice)] < RANKS[levelOf(low.notice)] ? entry : low));
  };
  const push = (notice: Notice) => {
    seen.add(seenKey(notice));
    if (open) return;
    if (pointer && !fresh.some(entry => !entry.leaving && keyOf(entry.notice) === keyOf(notice))) waiting.push(notice); else place(notice);
  };
  const pushUnseen = () => { for (const notice of unread()) if (notice.level && !seen.has(seenKey(notice))) push(notice); };
  const clearFresh = (stays?: Set<string>) => { keep(entry => !entry.leaving && !!stays?.has(keyOf(entry.notice))); waiting = []; pointer = false; };
  const read = () => {
    const shown = list();
    if (open && shown && unread().length && actions.attended()) actions.read(shown.epoch, Math.max(...shown.items.map(({ id }) => id)) + 1);
  };
  const close = () => {
    if (!open) return false;
    open = undefined; rows.clear();
    render();
    return true;
  };
  const openList = (key?: string) => {
    if (!view || open && key === undefined) return;
    clearFresh();
    open = { level: highest(unread()) };
    rows.clear();
    if (key !== undefined) rows.add(key);
    render();
    read();
  };
  render();
  return {
    record(of: string, record: NoticesRecord): void {
      const prior = lists.get(of);
      const items = record.reset || !prior ? record.notices : [...prior.items.filter(({ id }) => !record.gone.includes(id)), ...record.notices];
      lists.set(of, { epoch: record.epoch, read: record.read, items });
      if (of !== view?.key) return;
      if (record.reset) {
        const stays = new Map(unread().map(notice => [keyOf(notice), notice]));
        keep(entry => { const notice = stays.get(keyOf(entry.notice)); if (notice) entry.notice = notice; return !!notice; });
        waiting = waiting.filter(notice => stays.has(keyOf(notice)));
      } else for (const notice of record.notices) push(notice);
      pushUnseen();
      run();
      render();
      read();
    },
    drop(of: string): void { lists.delete(of); },
    show(next: NoticeView | undefined): void {
      if (next?.key === view?.key && next?.session === view?.session) return;
      view = next;
      // The notices of the view that the page leaves are new again at the return.
      if (next && next.key !== lastKey) { seen.clear(); lastKey = next.key; }
      open = undefined; rows.clear();
      const stays = new Set(list()?.items.map(keyOf));
      clearFresh(stays);
      pushUnseen();
      run();
      render();
    },
    open: openList,
    close,
    toggle(): void { if (!close()) openList(); },
    toggleRow(key: string): void {
      if (actions.selecting()) return;
      if (!rows.delete(key)) rows.add(key);
      render();
    },
    hold(next: boolean): void {
      pointer = next;
      if (!next) { for (const notice of waiting.splice(0)) place(notice); }
      run();
      render();
    },
    attention(): void { run(); read(); },
  };
}
