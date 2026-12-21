import { SessionManager } from '@earendil-works/pi-coding-agent';
import { MESSAGE, TOPIC } from '../koa-topics.ts';
import { newTopicId } from '../records.ts';
import type { NoticeData, RunsReply, Step, WireRow } from '../koa-records.ts';
import type { RowModel } from '../row-client.ts';
import type { App } from './topic-program.ts';
import { pollUntil } from '../koa-agent-fixture.ts';
import { refKey } from '../row-wire.ts';
import { RpcError } from '../../webview/app/types.ts';
import { isRecord } from '../text.ts';

export async function sessionWithTopic({ cwd, sessions }: { cwd: string; sessions: string }): Promise<string[]> {
  const manager = SessionManager.create(cwd, sessions), topic = newTopicId();
  manager.appendCustomEntry(TOPIC, { topic, change: { type: 'made' } });
  manager.appendCustomEntry(MESSAGE, { type: 'user', topic, at: 1, index: 0 });
  manager.appendMessage({ role: 'user', content: 'Start', timestamp: 1 });
  const file = manager.getSessionFile();
  if (!file) throw Error('No saved session for the topic fixture');
  return ['--session', file];
}

export function visibleRows(model: RowModel): WireRow[] {
  const rows = new Map<string, WireRow>();
  for (const { list } of model.scopes.values()) for (const row of list.rows) rows.set(row.key, row);
  return [...rows.values()];
}

export async function runSteps(app: Pick<App, 'call' | 'readRows'>): Promise<Step[]> {
  const model = app.readRows(), rows = visibleRows(model);
  const steps = rows.flatMap(row => row.kind === 'run' ? row.parts.flatMap(part => part.type === 'step' ? [part.step] : []) : []);
  const refs = new Map(rows.flatMap(row => row.kind === 'run' ? row.parts.flatMap(part => part.type === 'ref' ? [[refKey(part.ref), part.ref] as const] : []) : []));
  if (refs.size && model.epoch) {
    const response = await app.call('runs', { type: 'details', topic: 'all', epoch: model.epoch, refs: [...refs.values()] });
    if (!response.ok) {
      const failure: unknown = await response.json();
      if (isRecord(failure) && typeof failure.message === 'string') throw new RpcError(failure.message, failure.data);
      throw Error(JSON.stringify(failure));
    }
    const result: RunsReply = await response.json();
    if (result.type !== 'details') throw Error('Expected run details');
    steps.push(...result.groups.flatMap(group => group.steps));
  }
  return steps.sort((a, b) => a.source.seq - b.source.seq);
}

export async function allNotices(app: Pick<App, 'call' | 'readRows'>): Promise<NoticeData[]> {
  const notices = new Map(visibleNotices(app.readRows()).map(notice => [notice.key, notice]));
  for (const step of await runSteps(app)) for (const part of step.parts) if (part.kind === 'notice') notices.set(part.row.key, part.row);
  return [...notices.values()].sort((a, b) => a.at - b.at);
}

export async function waitNotice(app: Pick<App, 'call' | 'readRows'>, predicate: (row: NoticeData) => boolean): Promise<NoticeData> {
  let found: NoticeData | undefined, version: number | undefined;
  await pollUntil(async () => {
    const model = app.readRows();
    if (version === model.version) return false;
    version = model.version;
    found = (await allNotices(app)).find(predicate);
    return found !== undefined;
  }, 5000, 'a transcript notice');
  if (!found) throw Error('Expected a transcript notice');
  return found;
}

function visibleNotices(model: RowModel): NoticeData[] {
  const notices = new Map<string, NoticeData>();
  for (const { list } of model.scopes.values()) for (const row of list.rows) {
    if (row.kind === 'notice') notices.set(row.notice.key, row.notice);
    if (row.kind === 'run') for (const part of row.parts) if (part.type === 'step') {
      for (const detail of part.step.parts) if (detail.kind === 'notice') notices.set(detail.row.key, detail.row);
    }
  }
  return [...notices.values()];
}
