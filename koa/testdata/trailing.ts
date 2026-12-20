import type { WireItem } from '../koa-records.ts';
import { parseTopicId } from '../records.ts';

export const trailingTopic = parseTopicId('aaaaaaaa')!;
export const trailingOther = parseTopicId('bbbbbbbb')!;
export function trailingRows(kind: 'work' | 'only' | 'tool' | 'two-posts' | 'error' | 'running'): WireItem[] {
  const rows: WireItem[] = [{ seq: 0, revision: 0, at: 1000, final: true, kind: 'user', topic: trailingTopic, text: 'Check the release', images: [], attachments: [] }];
  const work = kind !== 'only' && kind !== 'error';
  if (work) rows.push({ seq: rows.length, revision: 0, at: 1000, final: true, kind: 'assistant', stop: 'toolUse', error: '', blocks: [{ type: 'thinking', text: 'Check the release notes.', started: 1000, ended: 2000 }] });
  rows.push({ seq: rows.length, revision: 0, at: 2000, final: true, kind: 'assistant', topic: trailingTopic, post: { call: 'post-a' }, stop: '', error: '', blocks: [{ type: 'text', text: 'The release notes are ready.' }] });
  if (kind === 'two-posts') rows.push({ seq: rows.length, revision: 0, at: 2500, final: true, kind: 'assistant', topic: trailingOther, post: { call: 'post-b' }, stop: '', error: '', blocks: [{ type: 'text', text: 'The tests are ready too.' }] });
  if (kind === 'tool') rows.push({ seq: rows.length, revision: 0, at: 3000, final: true, kind: 'assistant', stop: 'toolUse', error: '', blocks: [{ type: 'tool', id: 'check', name: 'bash', args: { text: '{"command":"make lint"}', cut: 0 }, started: 3000, ended: 4000, state: { type: 'done', error: false, result: { text: 'PASS', cut: 0, images: [] } } }] });
  rows.push({ seq: rows.length, revision: 0, at: 4000, ended: kind === 'running' ? undefined : 5000, final: kind !== 'running', kind: 'assistant', stop: kind === 'running' ? '' : kind === 'error' ? 'error' : 'stop', error: kind === 'error' ? 'The final check failed.' : '', blocks: [{ type: 'output', text: 'Done.', started: 4000, ...(kind === 'running' ? {} : { ended: 5000 }) }] });
  return rows;
}
export const trailingDemo: WireItem[] = Array.from({ length: 7 }, (_, turn) => {
  const rows = trailingRows(turn % 2 ? 'work' : 'only');
  const post = rows.findIndex(item => item.kind === 'assistant' && !!item.post);
  rows.splice(post, 0, { seq: 0, revision: 0, at: 1500, final: true, kind: 'assistant', stop: 'toolUse', error: '', blocks: [{ type: 'tool', id: 'post-' + turn, name: 'post', post: { type: 'topic', topic: trailingTopic }, args: { text: '{"text":"The release notes are ready."}', cut: 0 }, state: { type: 'done', error: false, result: { text: 'Posted', cut: 0, images: [] } } }] });
  return rows.map((item, index) => ({ ...item, seq: turn * 10 + index, at: item.at + turn * 10000 }));
}).flat();
