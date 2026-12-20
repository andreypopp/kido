import { queueFeed, type Subscriber } from './koa-feed.ts';
import type { FeedCursor } from './koa-records.ts';

export function captureFeed<T, Cursor = FeedCursor>(view: { open(subscriber: Subscriber, view: string, cursor?: Cursor): void }, decode: (json: string) => T, cursor?: Cursor, id = '') {
  const { subscriber, take, close } = queueFeed(new AbortController().signal);
  const records: T[] = [];
  view.open(subscriber, id, cursor);
  let consumed = 0;
  const read = () => {
    for (let json = take(); json !== undefined; json = take()) records.push(decode(json));
    return records;
  };
  return Object.assign(read, { drain() { const fresh = read().slice(consumed); consumed = records.length; return fresh; }, close });
}
