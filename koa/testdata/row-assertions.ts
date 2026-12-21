import { SessionManager } from '@earendil-works/pi-coding-agent';
import { MESSAGE, TOPIC } from '../koa-topics.ts';
import { newTopicId } from '../records.ts';
import type { NoticeData, RowFeedRecord, RunsReply, Step, WireRow } from '../koa-records.ts';
import type { RowModel } from '../row-client.ts';
import type { App } from './topic-program.ts';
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

type Reader = Pick<App, 'call' | 'readRows' | 'records' | 'until'>;
const rowChange = (record: RowFeedRecord) => record.type === 'rows' || record.type === 'reset';

async function readTranscript(app: Reader, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const cursor = app.records().length;
    const model = app.readRows(), rows = visibleRows(model);
    const steps = rows.flatMap(row => row.kind === 'run' ? row.parts.flatMap(part => part.type === 'step' ? [part.step] : []) : []);
    const refs = new Map(rows.flatMap(row => row.kind === 'run' ? row.parts.flatMap(part => part.type === 'ref' ? [[refKey(part.ref), part.ref] as const] : []) : []));
    if (refs.size && model.epoch) {
      const response = await app.call('runs', { type: 'details', topic: 'all', epoch: model.epoch, refs: [...refs.values()] }, signal);
      if (!response.ok) {
        const failure: unknown = await response.json();
        if (isRecord(failure) && isRecord(failure.data) && failure.data.kind === 'stale') {
          await app.until(rowChange, cursor, signal);
          continue;
        }
        if (isRecord(failure) && typeof failure.message === 'string') throw new RpcError(failure.message, failure.data);
        throw Error(JSON.stringify(failure));
      }
      const result: RunsReply = await response.json();
      if (result.type !== 'details') throw Error('Expected run details');
      steps.push(...result.groups.flatMap(group => group.steps));
    }
    return { rows, steps };
  }
}

export async function runSteps(app: Reader, signal = AbortSignal.timeout(5000)): Promise<Step[]> {
  const { steps } = await readTranscript(app, signal);
  return steps.sort((a, b) => a.source.seq - b.source.seq);
}

export async function allNotices(app: Reader, signal = AbortSignal.timeout(5000)): Promise<NoticeData[]> {
  const { rows, steps } = await readTranscript(app, signal);
  const notices = new Map<string, NoticeData>();
  for (const row of rows) if (row.kind === 'notice') notices.set(row.notice.key, row.notice);
  for (const step of steps) for (const part of step.parts) if (part.kind === 'notice') notices.set(part.row.key, part.row);
  return [...notices.values()].sort((a, b) => a.at - b.at);
}

export function waitRunStep(app: Reader, predicate: (step: Step) => boolean): Promise<Step> {
  return waitForRowValue(app, async signal => (await runSteps(app, signal)).find(predicate), AbortSignal.timeout(5000));
}

export function waitNotice(app: Reader, predicate: (row: NoticeData) => boolean, signal = AbortSignal.timeout(5000)): Promise<NoticeData> {
  return waitForRowValue(app, async signal => (await allNotices(app, signal)).find(predicate), signal);
}

async function waitForRowValue<T>(app: Reader, read: (signal: AbortSignal) => Promise<T | undefined>, signal: AbortSignal): Promise<T> {
  for (;;) {
    const cursor = app.records().length;
    const found = await read(signal);
    if (found !== undefined) return found;
    await app.until(rowChange, cursor, signal);
  }
}
