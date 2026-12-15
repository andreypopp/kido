import type { PageRecord, RootState } from '../koa-records.ts';
import { parseTopicId, type RootSelection } from '../records.ts';
import { decodeSeenTimes } from '../koa-seen.ts';
import { isRecord } from '../text.ts';
import { createStore, installStore, patchStore, putItem, retopic, sorted } from '../page/transcript/store.ts';
import { postTopic } from '../page/transcript/unread.ts';

export function createTopicHost() {
  let root: (RootState & { type: 'state' }) | undefined;
  let currentRoot = false, selectedSession: string | undefined, more = false;
  let unread: Extract<PageRecord, { type: 'unread' }> | undefined;
  const store = createStore();
  const reset = (): Extract<PageRecord, { type: 'reset' }> => ({ type: 'reset', epoch: store.epoch, more, items: [...sorted(store)] });
  const resolve = (selection: RootSelection): RootSelection | undefined => {
    if (selection.type === 'all') return selection;
    if (!root) return;
    const aliases = new Map(root.merged), visited = new Set<string>();
    let topic = selection.topic;
    while (aliases.has(topic) && !visited.has(topic)) { visited.add(topic); topic = aliases.get(topic) ?? topic; }
    if (root.topics.some(row => row.id === topic)) return { type: 'topic', topic };
  };
  const accept = (record: PageRecord): PageRecord => {
    if (record.type === 'state') {
      currentRoot = record.view.type === 'root'; selectedSession = record.sessionId;
      if (record.view.type === 'root' && 'topics' in record) {
        const previous = root && root.sessionId === record.sessionId ? root.view.selection : record.view.selection;
        if (root && root.sessionId !== record.sessionId) { installStore(store, '', []); more = false; unread = undefined; }
        root = record;
        root = { ...record, view: { ...record.view, selection: resolve(previous) ?? { type: 'all' } } };
        return root;
      }
    } else if (record.type === 'unread') unread = record;
    else if (currentRoot || root === undefined) {
      if (record.type === 'reset') { installStore(store, record.epoch, record.items); more = record.more; }
      else if (record.type === 'item') { putItem(store, record.item); if (record.item.kind === 'retopic') retopic(store, record.item); }
      else if (record.type === 'patch') patchStore(store, record);
    }
    return record;
  };
  return {
    accept,
    get root() { return root; },
    get selectedRoot() { return currentRoot; },
    reset,
    unread: () => unread?.epoch === store.epoch ? [unread] : [],
    request(path: string, value: unknown): { status: number; records: PageRecord[] } | undefined {
      if (path !== '/seen' && !(path === '/view' && isRecord(value) && value.type === 'root')) return;
      const refuse = (status: number) => ({ status, records: [] });
      if (!isRecord(value) || typeof value.sessionId !== 'string') return refuse(400);
      if (path === '/seen') {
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
      }
      if (!isRecord(value.selection)) return refuse(400);
      const topic = parseTopicId(value.selection.topic);
      const selection = value.selection.type === 'all' ? { type: 'all' as const } : value.selection.type === 'topic' && topic ? { type: 'topic' as const, topic } : undefined;
      if (!selection) return refuse(400);
      if (!root || (currentRoot ? root.sessionId : selectedSession) !== value.sessionId) return refuse(409);
      const selected = resolve(selection);
      if (!selected) return refuse(409);
      if (currentRoot && JSON.stringify(root.view.selection) === JSON.stringify(selected)) return refuse(200);
      root = { ...root, view: { ...root.view, selection: selected } };
      return { status: 200, records: currentRoot ? [root] : [root, ...(unread?.epoch === store.epoch ? [unread] : []), reset()] };
    },
  };
}
