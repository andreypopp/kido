import type { PageRecord, RootState } from '../koa-records.ts';
import { decodeSeenTimes } from '../koa-seen.ts';
import { isRecord } from '../text.ts';
import { createStore, installStore, patchStore, putItem, retopic, sorted } from '../page/transcript/store.ts';
import { postTopic } from '../page/transcript/unread.ts';

export function createTopicHost() {
  let root: (RootState & { type: 'state' }) | undefined;
  let currentRoot = false, more = false;
  let unread: Extract<PageRecord, { type: 'unread' }> | undefined;
  const store = createStore();
  const reset = (): Extract<PageRecord, { type: 'reset' }> => ({ type: 'reset', epoch: store.epoch, more, items: [...sorted(store)] });
  const accept = (record: PageRecord): void => {
    if (record.type === 'state') {
      currentRoot = record.view.type === 'root';
      if (record.view.type === 'root' && 'topics' in record) {
        if (root && root.sessionId !== record.sessionId) { installStore(store, '', []); more = false; unread = undefined; }
        root = record;
      }
    } else if (record.type === 'unread') unread = record;
    else if (currentRoot || root === undefined) {
      if (record.type === 'reset') { installStore(store, record.epoch, record.items); more = record.more; }
      else if (record.type === 'item') { putItem(store, record.item); if (record.item.kind === 'retopic') retopic(store, record.item); }
      else if (record.type === 'patch') patchStore(store, record);
    }

  };
  return {
    accept,
    get root() { return root; },
    get selectedRoot() { return currentRoot; },
    reset,
    unread: () => unread?.epoch === store.epoch ? [unread] : [],
    request(path: string, value: unknown): { status: number; records: PageRecord[] } | undefined {
      if (path !== '/seen') return;
      const refuse = (status: number) => ({ status, records: [] });
      if (!isRecord(value) || typeof value.sessionId !== 'string') return refuse(400);
      const report = decodeSeenTimes(value.topics);
      if (!report) return refuse(400);
      if (root?.sessionId !== value.sessionId) return refuse(409);
      if (unread?.epoch !== store.epoch) return refuse(200);
      const times = new Map(report.map(row => [row.topic, row.at]));
      let changed = false;
      const topics = unread.topics.flatMap(row => {
        const at = times.get(row.topic);
        if (at === undefined || at <= row.at) return [row];
        const posts = sorted(store).filter(item => postTopic(item) === row.topic && item.at > row.at);
        if (!posts.some(item => item.at <= at)) return [row];
        changed = true;
        const rest = posts.filter(item => item.at > at);
        return rest.length ? [{ topic: row.topic, at, count: rest.length, first: rest[0].seq }] : [];
      });
      return changed ? { status: 200, records: [{ ...unread, topics }] } : refuse(200);
    },
  };
}
