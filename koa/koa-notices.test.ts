import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNotices } from './koa-notices.ts';
import type { Notice, NoticesRecord } from './koa-records.ts';

const note = (text: string, at: number, level?: 'warning' | 'error') => ({ at, source: 'koa', ...(level && { level }), text: { text, cut: 0 } });
function list() {
  const sent: NoticesRecord[] = [], notices = createNotices(record => { sent.push(record); });
  const texts = () => notices.record().notices.map(({ text }) => text.text);
  return { notices, sent, texts, last: () => sent.at(-1) };
}
const short = (notices: readonly Notice[]) => notices.map(({ id, text }) => [id, text.text]);

test('a read moves forward only, to at most the next id, and not for another epoch', () => {
  const { notices, sent, last } = list();
  notices.add(note('one', 1));
  notices.add(note('two', 2));
  const { epoch } = notices.record(), count = sent.length;
  notices.read('another', 2);
  assert.deepEqual([sent.length, notices.record().read], [count, 0]);
  notices.read(epoch, 1);
  assert.deepEqual(last(), { type: 'notices', epoch, reset: false, read: 1, notices: [], gone: [] });
  notices.read(epoch, 0);
  assert.deepEqual([sent.length, notices.record().read], [count + 1, 1]);
  notices.read(epoch, 99);
  assert.equal(notices.record().read, 2);
});

test('a notice replaces an equal one and is unread', () => {
  const { notices, last } = list();
  notices.add(note('problem', 1, 'warning'));
  notices.add(note('other', 2));
  notices.read(notices.record().epoch, 2);
  notices.add(note('problem', 3, 'warning'));
  const record = last();
  assert.deepEqual(record && [short(record.notices), record.gone, record.read], [[[2, 'problem']], [0], 2]);
  assert.deepEqual(short(notices.record().notices), [[1, 'other'], [2, 'problem']]);
});

test('the bounds drop read notices first, then the lowest level, then the oldest', () => {
  const { notices, texts, last } = list();
  notices.add(note('early error', 1, 'error'));
  notices.add(note('read error', 2, 'error'));
  notices.read(notices.record().epoch, 2);
  for (let i = 0; i < 98; i++) notices.add(note(`info ${i}`, 3, undefined));
  assert.equal(texts().length, 100);
  notices.add(note('warning', 4, 'warning'));
  assert.deepEqual([texts()[0], texts().includes('read error'), last()?.gone], ['read error', true, [0]]);
});

test('the bounds drop a read notice before an unread error, then unread info before unread errors', () => {
  const { notices, texts } = list();
  notices.add(note('read info', 1));
  notices.read(notices.record().epoch, 1);
  notices.add(note('unread error', 2, 'error'));
  for (let i = 0; i < 98; i++) notices.add(note(`info ${i}`, 3));
  notices.add(note('next', 4));
  assert.deepEqual([texts().includes('read info'), texts().includes('unread error'), texts().length], [false, true, 100]);
  notices.add(note('one more', 5));
  assert.deepEqual([texts().includes('info 0'), texts().includes('unread error')], [false, true]);
});

test('the texts are at most 256 KB together', () => {
  const { notices, texts } = list();
  for (let i = 0; i < 20; i++) notices.add(note(String(i).padEnd(16 * 1024, '.'), i));
  assert.deepEqual([texts().length, texts()[0]?.slice(0, 2)], [16, '4.']);
});

test('a load puts the read ones first, keeps an equal one once and gives new ids and a new epoch', () => {
  const { notices, last } = list(), saved: unknown[] = [];
  notices.add(note('again', 10, 'error'));
  notices.add(note('new', 11));
  const { epoch } = notices.record();
  notices.load({ through: 5, read: 1, notices: [note('old', 1), note('again', 2, 'error'), note('unread', 3)] },
    [{ ...note('before through', 4), entry: 5 }, { ...note('summary', 6), entry: 8 }], value => { saved.push(value); });
  const record = last();
  assert.ok(record?.reset);
  assert.deepEqual([record.read, short(record.notices), record.gone, record.epoch === epoch],
    [1, [[0, 'old'], [1, 'unread'], [2, 'summary'], [3, 'again'], [4, 'new']], [], false]);
  assert.deepEqual(saved, [{ through: 8, read: 1, notices: [note('old', 1), note('unread', 3), note('summary', 6), note('again', 10, 'error'), note('new', 11)] }]);
});

test('a load with no document takes the stored notices as read and saves nothing', () => {
  const { notices } = list(), saved: unknown[] = [];
  notices.load(undefined, [{ ...note('summary', 1), entry: 3 }], value => { saved.push(value); });
  assert.deepEqual([notices.record().read, short(notices.record().notices), saved], [1, [[0, 'summary']], []]);
});

test('clear empties the list, starts an epoch and lets go of the session', () => {
  const { notices, last } = list(), saved: unknown[] = [];
  notices.load(undefined, [{ ...note('summary', 1), entry: 3 }], value => { saved.push(value); });
  const { epoch } = notices.record();
  notices.clear();
  const record = last();
  assert.deepEqual(record && [record.reset, record.notices, record.read, record.epoch === epoch], [true, [], 0, false]);
  notices.add(note('next', 2));
  assert.deepEqual(saved, []);
});
