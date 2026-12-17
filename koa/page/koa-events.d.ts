import type { FeedCursor, PageRecord } from '../koa-records.ts';

export function events(view: string | null, instance: string | null, cursor: FeedCursor | null, signal?: AbortSignal): AsyncIterable<PageRecord>;
export function promptHistory(view: string | null, sessionId: string | null): Promise<{ entries: string[] }>;
