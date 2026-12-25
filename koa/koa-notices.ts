import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineDoc } from '@earendil-works/pi-durable';
import type { Session } from './koa-contract.ts';
import type { Notice, NoticesRecord } from './koa-records.ts';
import { conversationOf } from './koa-store.ts';
import { mintId } from './text.ts';

const MAX_NOTICES = 100, MAX_BYTES = 256 * 1024;
const RANKS = { warning: 1, error: 2 };

export type NewNotice = Omit<Notice, 'id'> & { entry?: number };   // entry: of a notice that the session stores
// read: how many of the notices, from the start. through: the newest stored entry that the list has seen.
export type NoticesDocument = { through: number; read: number; notices: Omit<Notice, 'id'>[] };
export const NoticesDoc = defineDoc<NoticesDocument>({ kind: 'koa.notices', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ through: 0, read: 0, notices: [] }), checkpointWhen: () => true });

export async function openNotices({ harness, store }: Pick<Session, 'harness' | 'store'>) {
  const { id } = await conversationOf({ harness, store });
  const stored = await harness.snapshot(NoticesDoc, id, BACKGROUND_CONTEXT);
  const save = (value: NoticesDocument) => harness.commit(async tx => { Object.assign(await tx.doc(NoticesDoc, id), value); }, BACKGROUND_CONTEXT, { persistence: { kind: 'deferred', withinMs: 1000 } });
  return { stored, save };
}

type Listed = NewNotice & { id: number };
const wire = ({ entry: _, ...notice }: Listed): Notice => notice;
const same = ({ level, source, text }: NewNotice): string => JSON.stringify([level, source, text.text, text.cut]);

export function createNotices(send: (record: NoticesRecord) => void) {
  let epoch = mintId(), next = 0, read = 0, through = 0, items: Listed[] = [], save: ((value: NoticesDocument) => void) | undefined;
  const record = (reset: boolean, added: readonly Listed[], gone: number[] = []): NoticesRecord => ({ type: 'notices', epoch, reset, read, notices: added.map(wire), gone });
  const store = () => save?.({ through, read: items.filter(({ id }) => id < read).length, notices: items.map(({ id: _, entry: __, ...notice }) => notice) });
  // The first to go: a read one, then the lowest level, then the oldest.
  const bound = (): number[] => {
    const gone: number[] = [], rank = ({ id, level }: Listed) => (id < read ? 0 : 3) + (level ? RANKS[level] : 0);
    for (let bytes = items.reduce((sum, { text }) => sum + Buffer.byteLength(text.text), 0); items.length > MAX_NOTICES || bytes > MAX_BYTES;) {
      const out = items.reduce((low, item) => rank(item) < rank(low) ? item : low);
      items.splice(items.indexOf(out), 1);
      bytes -= Buffer.byteLength(out.text.text);
      gone.push(out.id);
    }
    return gone;
  };
  return {
    get through(): number { return through; },
    record: (): NoticesRecord => record(true, items),
    add(notice: NewNotice): void {
      const key = same(notice), item = { ...notice, id: next++ };
      const gone = items.filter(one => same(one) === key).map(({ id }) => id);
      items = [...items.filter(one => same(one) !== key), item];
      gone.push(...bound());
      through = Math.max(through, notice.entry ?? 0);
      send(record(false, items.includes(item) ? [item] : [], gone.filter(id => id !== item.id)));
      store();
    },
    read(of: string, before: number): void {
      const to = Math.max(read, Math.min(before, next));
      if (of !== epoch || to === read) return;
      read = to;
      send(record(false, []));
      store();
    },
    // Joins what the session has with what came before it was open. entries: the stored notices of the session.
    load(stored: NoticesDocument | undefined, entries: readonly (NewNotice & { entry: number })[], saves: (value: NoticesDocument) => void): void {
      const known = stored?.through ?? 0;
      const early = items.filter(({ entry }) => entry === undefined || entry > known);
      const fresh = entries.filter(({ entry }) => entry > known && !early.some(one => one.entry === entry));
      const byTime = (some: NewNotice[]) => some.sort((a, b) => a.at - b.at);
      const old = byTime([...stored ? stored.notices.slice(0, stored.read) : fresh, ...early.filter(({ id }) => id < read)]);
      const unread = byTime([...stored ? [...stored.notices.slice(stored.read), ...fresh] : [], ...early.filter(({ id }) => id >= read)]);
      const joined = new Map<string, { notice: NewNotice; read: boolean }>();
      for (const [at, notice] of [...old, ...unread].entries()) {
        joined.delete(same(notice));
        joined.set(same(notice), { notice, read: at < old.length });
      }
      items = [...joined.values()].map(({ notice }, id) => ({ ...notice, id }));
      epoch = mintId(); next = items.length; read = [...joined.values()].filter(one => one.read).length;
      through = Math.max(known, through, ...entries.map(({ entry }) => entry));
      bound();
      send(record(true, items));
      save = saves;
      if (early.length || stored && fresh.length) store();
    },
    clear(): void {
      items = []; next = read = through = 0; epoch = mintId(); save = undefined;
      send(record(true, items));
    },
  };
}
