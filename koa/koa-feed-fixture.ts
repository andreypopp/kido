import { queueFeed, type Subscriber } from './koa-feed.ts';
import type { FeedCursor } from './koa-records.ts';

export function captureFeed<T>(view: { open(subscriber: Subscriber, view: string, document: boolean, cursor?: FeedCursor): void }, decode: (json: string) => T, cursor?: FeedCursor, id = ''): () => T[] {
  const { subscriber, take } = queueFeed(new AbortController().signal);
  const records: T[] = [];
  view.open(subscriber, id, false, cursor);
  return () => {
    for (let json = take(); json !== undefined; json = take()) records.push(decode(json));
    return records;
  };
}
