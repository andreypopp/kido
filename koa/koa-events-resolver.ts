import type { Subscriber } from "./koa-feed.ts";
import type { FeedCursor } from "./koa-records.ts";

type Resolver = {
  events(subscriber: Subscriber, view: string | null, instance: string | null, cursor: FeedCursor | null): void;
  history(view: string | null, sessionId: string | null): { entries: string[] };
};

let resolver: Resolver | undefined;
export function setResolver(value: Resolver): void { resolver = value; }
export function eventResolver(): Resolver {
  if (!resolver) throw new Error('koa events are not bound');
  return resolver;
}
