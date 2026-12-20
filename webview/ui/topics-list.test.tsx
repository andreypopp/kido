import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { initialTopicMark, nextTopicMark, topicLabel, topicMark, createTopicOrder, type TopicRow, type TopicKid, type TopicCurrent } from './topic-row.ts';
import { TopicTitle } from './topic-title.tsx';
import { TopicsList } from './topics-list.tsx';

const now = new Date(2026, 11, 11, 15, 0);
const row = (id: string, change: Partial<Extract<TopicRow, { type: 'listed' }>> = {}): Extract<TopicRow, { type: 'listed' }> => ({ type: 'listed', id, name: id, colour: 0, archived: false, waiting: false, queued: false, unread: 0, at: new Date(2026, 11, 11, 9, 5).getTime(), kids: [], ...change });
const noop = () => {};
const list = (rows: TopicRow[], current: TopicCurrent, form: 'wide' | 'narrow' = 'wide', unfiled?: TopicKid[], order?: ReturnType<typeof createTopicOrder>) => renderToStaticMarkup(<TopicsList rows={rows} current={current} unfiled={unfiled} order={order} all="all" form={form} onShow={noop} onName={noop} onArchive={noop} onMerge={noop} onDrag={noop} onChild={noop} />);

const allList = (rows: TopicRow[], form: 'wide' | 'narrow' = 'wide') => renderToStaticMarkup(<TopicsList rows={rows} current="all" all="all" form={form} onShow={noop} onName={noop} onArchive={noop} onMerge={noop} onDrag={noop} onChild={noop} />);

const archive = Array.from({ length: 10 }, (_, index) => row(`a${index + 1}`, { archived: true }));
const names = (markup: string) => [...markup.matchAll(/class="ko-topic-name">([^<]*)</g)].map(match => match[1]);

test('the keyboard mark starts on the shown topic and walks only topic stops', () => {
  const stops = ['all', 'a', 'b', 'c'];
  assert.equal(initialTopicMark('b', stops), 'b');
  assert.equal(initialTopicMark({ child: 'job', owner: 'a' }, stops), 'a');
  assert.equal(initialTopicMark({ child: 'unfiled' }, stops), 'all');
  assert.equal(nextTopicMark(stops, 'a', 'ArrowDown'), 'b');
  assert.equal(nextTopicMark(stops, 'b', 'Delete'), 'c');
  assert.equal(nextTopicMark(stops, 'c', 'Backspace'), 'b');
  assert.equal(nextTopicMark(stops, 'a', 'x'), undefined);
});

test('dated groups hold their boundaries while a topic gains activity', () => {
  const today = new Date(), yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, 9, 5);
  const order = createTopicOrder(), holder = {}, rows = [row('today', { at: today.getTime() }), row('old', { at: yesterday.getTime() })];
  const markup = list(rows, 'all', 'wide', undefined, order);
  assert.match(markup, />Inbox<.*>today<.*>Yesterday<.*>archive all<.*>old<.*>09:05</);
  assert.equal((markup.match(/ko-topic-date/g) ?? []).length, 1);
  assert.match(list([{ ...rows[1], waiting: true }], 'all'), />archive all</);
  order.hold(holder, true);
  const update = [{ ...rows[1], at: today.getTime() }, rows[0]];
  assert.match(list(update, 'all', 'wide', undefined, order), />today<.*>Yesterday<.*>old</);
  order.hold(holder, false);
  assert.doesNotMatch(list(update, 'all', 'wide', undefined, order), /Yesterday/);
});

test('day boundaries roll at local midnight after the widget hold releases', () => {
  const before = new Date(2026, 11, 12, 23, 59), after = new Date(2026, 11, 13, 0, 1);
  const rows = [row('dated', { at: before.getTime() }), row('undated', { at: undefined })];
  const order = createTopicOrder(), holder = {};
  order.rows(rows, undefined, undefined, undefined, before);
  order.hold(holder, true);
  const held = order.rows(rows, undefined, undefined, undefined, after);
  assert.deepEqual(held.shown.map(entry => entry.row.id), ['dated', 'undated']);
  assert.equal(held.dateNow, before);
  assert.deepEqual(held.groups.map(group => group.members.length), [2]);
  order.hold(holder, false);
  const released = order.rows(rows, undefined, undefined, undefined, after);
  assert.deepEqual(released.shown.map(entry => entry.row.id), ['undated', 'dated']);
  assert.deepEqual(released.groups.map(group => group.title), [undefined, 'Yesterday']);
});

test('archived topics fold only when at least two rows would be hidden', () => {
  const six = list(archive.slice(0, 6), 'all'), seven = list(archive.slice(0, 7), 'all');
  assert.deepEqual(names(six), ['Inbox', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
  assert.doesNotMatch(six, /ko-topic-archive-control/);
  assert.deepEqual(names(seven), ['Inbox', 'a1', 'a2', 'a3', 'a4', 'a5']);
  assert.match(seven, />show 2 more<\/button><\/div><\/div>$/);
});

test('archived exceptions stay in order without raising the cap', () => {
  const rows = archive.map(row => row.id === 'a7' ? { ...row, unread: 2 } : row);
  for (const current of ['a9', { child: 'kid', owner: 'a9' }]) {
    const markup = list(rows, current);
    assert.deepEqual(names(markup), ['Inbox', 'a1', 'a2', 'a3', 'a4', 'a5', 'a7', 'a9']);
    assert.match(markup, />show 3 more<\/button>/);
  }
});

test('the archive setting belongs to the order, not a list mount', () => {
  const order = createTopicOrder(), rows = archive.slice(0, 7);
  assert.match(list(rows, 'all', 'wide', undefined, order), />show 2 more</);
  order.setArchiveOpen(true);
  assert.doesNotMatch(list(rows, 'all', 'narrow', undefined, order), /ko-topic-archive-control/);
  assert.match(list(rows, 'all', 'wide', undefined, order), />show less</);
  assert.deepEqual(order.ids(), ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7']);
  order.setArchiveOpen(false);
  assert.match(list(rows, 'all', 'wide', undefined, order), />show 2 more</);
  assert.deepEqual(order.ids(), ['a1', 'a2', 'a3', 'a4', 'a5']);
});

test('a hold keeps a just-archived row visible until the hold ends', () => {
  const order = createTopicOrder(), holder = {}, rows = archive.slice(0, 7);
  order.rows([row('live'), ...rows]);
  order.hold(holder, true);
  const update = [...rows, row('live', { archived: true })];
  assert.match(list(update, 'all', 'wide', undefined, order), />live<.*>show 2 more</);
  order.hold(holder, false);
  const markup = list(update, 'all', 'wide', undefined, order);
  assert.doesNotMatch(markup, />live</);
  assert.match(markup, />show 3 more</);
});

for (const inbox of [false, true]) {
  test(`a restored topic joins its day group during an ${inbox ? 'Inbox visit' : 'active pointer hold'}`, () => {
    const order = createTopicOrder();
    const today = row('today'), early = row('early', { at: new Date(2026, 11, 10, 8).getTime() });
    const late = row('late', { at: new Date(2026, 11, 10, 15).getTime() });
    const archived = row('archived', { archived: true });
    const restored = row('restored', { archived: true, at: new Date(2026, 11, 10, 12).getTime() });
    order.rows([today, late, early, archived, restored], undefined, undefined, undefined, now, inbox ? ['today', 'late', 'early'] : undefined);
    if (!inbox) order.hold({}, true);
    for (let render = 0; render < 2; render += 1) {
      const result = order.rows([today, { ...restored, archived: false }, late, early, archived],
        undefined, undefined, undefined, now, inbox ? ['today', 'late', 'restored', 'early'] : undefined);
      assert.deepEqual(result.groups.map(group => [group.title, group.members.map(({ row }) => row.id)]), [
        [undefined, ['today']], ['Yesterday', ['late', 'restored', 'early']],
      ]);
      assert.equal(result.archive, 4);
      assert.deepEqual(result.shown.slice(result.archive).map(({ row }) => row.id), ['archived']);
    }
  });
}

test('new topics join the end of their held day group or start a group in day order', () => {
  const order = createTopicOrder(), today = row('today'), older = row('older', { at: new Date(2026, 11, 9, 9).getTime() });
  order.rows([today, older], undefined, undefined, undefined, now);
  order.hold({}, true);
  const result = order.rows([row('new-today', { at: undefined }), row('new-yesterday', { at: new Date(2026, 11, 10, 12).getTime() }), today, older],
    undefined, undefined, undefined, now);
  assert.deepEqual(result.groups.map(group => [group.title, group.members.map(({ row }) => row.id)]), [
    [undefined, ['today', 'new-today']], ['Yesterday', ['new-yesterday']], ['9 Dec', ['older']],
  ]);
});

test('a hold does not freeze exceptions that appear during it', () => {
  const order = createTopicOrder(), holder = {}, rows = archive.slice(0, 7);
  order.rows(rows);
  order.hold(holder, true);
  order.rows(rows.map(row => row.id === 'a7' ? { ...row, unread: 2 } : row));
  assert.deepEqual(order.ids(), ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7']);
  order.rows(rows);
  assert.deepEqual(order.ids(), ['a1', 'a2', 'a3', 'a4', 'a5']);
  order.rows(rows.map(row => row.id === 'a7' ? { ...row, archived: false } : row));
  assert.deepEqual(order.ids(), ['a7', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
  order.rows(rows.slice(0, 6));
  assert.deepEqual(order.ids(), ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
  order.rows(rows);
  assert.deepEqual(order.ids(), ['a1', 'a2', 'a3', 'a4', 'a5']);
});

test('Inbox has a neutral heading without an unread count', () => {
  const markup = allList([row('a', { unread: 2 }), row('b', { unread: 3 }), row('old', { archived: true, unread: 20 })]);
  const first = markup.slice(0, markup.indexOf('</div>') + 6);
  assert.match(first, /ko-topic-all ko-topic-current/);
  assert.match(first, /data-topic-colour="new"/);
  assert.doesNotMatch(first, /ko-count/);
  assert.match(markup, /aria-label="3 new">3</);
  assert.doesNotMatch(first, /Archive|ko-dot|queued|draggable/);
  assert.doesNotMatch(allList([]), /ko-count/);
});

test('narrow Inbox leaves header controls to the transcript', () => {
  assert.equal(allList([row('a', { waiting: true }), row('old', { archived: true })], 'narrow'), '');
  assert.equal(allList([], 'narrow'), '');
});

test('all stays first while the supplied topic order is held', () => {
  const order = createTopicOrder(), holder = {};
  order.rows([row('a'), row('b')]);
  order.hold(holder, true);
  const markup = renderToStaticMarkup(<TopicsList rows={[row('b'), row('a')]} current="a" all="all" form="wide" order={order} onShow={noop} onName={noop} onArchive={noop} onMerge={noop} onDrag={noop} onChild={noop} />);
  assert.ok(markup.indexOf('>Inbox<') < markup.indexOf('>a<'));
  assert.ok(markup.indexOf('>a<') < markup.indexOf('>b<'));
  assert.deepEqual(order.ids(), ['a', 'b']);
});

test('a topic has one mark, by rank, and its time by the day', () => {
  const all = { waiting: true, queued: true, unread: 2 };
  assert.deepEqual(topicMark(row('a', all), now), { type: 'waiting' });
  assert.deepEqual(topicMark(row('a', { ...all, waiting: false }), now), { type: 'queued' });
  assert.deepEqual(topicMark(row('a', { unread: 2 }), now), { type: 'unread', count: 2 });
  assert.deepEqual(topicMark(row('a'), now), { type: 'time', text: '09:05' });
  assert.deepEqual(topicMark(row('a', { at: new Date(2026, 11, 10, 23, 59).getTime() }), now), { type: 'time', text: '23:59' });
  assert.deepEqual(topicMark(row('a', { archived: true, at: new Date(2025, 11, 11, 9, 5).getTime() }), now), { type: 'time', text: '11 Dec' });
});

test('archived rows go last unless a hold keeps them in place', () => {
  const order = createTopicOrder(), a = row('a'), b = row('b'), x = row('x', { archived: true });
  const ids = (rows: TopicRow[]) => order.rows(rows, undefined, undefined, undefined, now).shown.map(({ row }) => row.id);
  assert.deepEqual(ids([x, a, b]), ['a', 'b', 'x']);
  order.hold({}, true);
  assert.deepEqual(ids([row('new-live'), b, x, { ...a, archived: true }, row('new-archived', { archived: true })]), ['a', 'b', 'new-live', 'x', 'new-archived']);
  assert.equal(topicLabel([row('a'), row('b')]), -1);
  assert.equal(topicLabel([row('a'), row('b', { archived: true }), row('c', { archived: true })]), 1);
  assert.equal(topicLabel([row('a', { archived: true }), row('b'), row('c', { archived: true })]), 2);
  assert.equal(topicLabel([row('a', { archived: true })]), 0);
});

test('a held list gives a provisional topic its slot before the server lists it', () => {
  const order = createTopicOrder(), popup = {};
  const archived = row('archived', { archived: true, at: new Date(2026, 11, 10, 9).getTime() });
  order.rows([archived], undefined, undefined, undefined, now);
  order.hold(popup, true);
  order.rows([{ type: 'provisional', id: 'new-topic' }, archived], undefined, undefined, undefined, now);
  assert.deepEqual(order.ids(), ['new-topic', 'archived']);
  const confirmed = row('new-topic');
  order.rows([confirmed, archived], undefined, undefined, undefined, now);
  assert.deepEqual(order.ids(), ['new-topic', 'archived']);
  const result = order.rows([confirmed, { ...archived, archived: false }], undefined, undefined, undefined, now);
  assert.deepEqual(result.groups.map(group => [group.title, group.members.map(({ row }) => row.id)]), [
    [undefined, ['new-topic']], ['Yesterday', ['archived']],
  ]);
});

test('a popup transfers its held order to a keyboard walk across two list renders', () => {
  const order = createTopicOrder(), popup = {}, walk = {};
  order.rows([row('a'), row('b'), row('c')]); order.hold(popup, true);
  const newest = [row('b'), row('a'), row('c')];
  order.rows(newest); order.rows(newest);
  order.hold(walk, true); order.hold(popup, false); order.rows(newest);
  assert.deepEqual(order.ids(), ['a', 'b', 'c']);
  order.hold(walk, false); order.rows(newest);
  assert.deepEqual(order.ids(), ['b', 'a', 'c']);
});

test('release takes the newest supplied activity order without changing the current topic', () => {
  const order = createTopicOrder(), holder = {}, before = [row('a'), row('b')];
  const activity = [row('b', { at: 20 }), row('a', { at: 10 })];
  list(before, 'a', 'wide', undefined, order);
  order.hold(holder, true);
  assert.deepEqual(names(list(activity, 'a', 'wide', undefined, order)), ['Inbox', 'a', 'b']);
  order.hold(holder, false);
  const markup = list(activity, 'a', 'wide', undefined, order);
  assert.ok(markup.indexOf('>b</span>') < markup.indexOf('>a</span>'));
  assert.match(markup, /ko-topic-current[^>]*id="[^"]*2"/);
});

test('a waiting topic has a widget archive action', () => {
  assert.match(list([row('waiting', { waiting: true })], 'all'), /aria-label="Archive waiting"/);
});

test('the wide list marks the topic on the screen and gives each row its colour', () => {
  const markup = list([row('a', { colour: 2, unread: 3 }), row('b', { name: undefined, colour: 5 }), row('w', { waiting: true }), row('c', { archived: true })], 'a');
  assert.match(markup, /class="ko-row ko-topic ko-topic-current"[^>]*data-topic-colour="2"[^>]*aria-current="true"/);
  assert.match(markup, /class="ko-row ko-topic ko-topic-all"[^>]*data-topic-colour="new"[^>]*aria-current="false"/);
  assert.match(markup, /data-topic-colour="5"[^>]*>.*?New topic<\/span>/);
  assert.match(markup, /aria-label="3 new">3</);
  assert.equal((markup.match(/aria-label="Archive a"/g) ?? []).length, 1);
  assert.equal((markup.match(/aria-label="Restore c"/g) ?? []).length, 1);
  assert.match(markup, />archive<\/button>/);
  assert.match(markup, />restore<\/button>/);
  assert.ok(markup.indexOf('>Archived<') > markup.indexOf('New topic') && markup.indexOf('>Archived<') < markup.indexOf('>c<'));
  assert.match(list([row('a')], 'all'), /ko-topic-all ko-topic-current/);
  assert.doesNotMatch(list([row('a')], 'all'), />Archived</);
});

test('a child marks its own row and opens its owner past the fold', () => {
  const kids: TopicKid[] = Array.from({ length: 8 }, (_, index) => ({ id: `kid${index}`, name: `@kid${index}`, depth: 0, status: index === 6 ? 'works' : 'ended', time: '' }));
  const rows = [row('a', { colour: 2, kids }), row('b', { unread: 2, waiting: true })];
  const folded = list(rows, { child: 'kid6', owner: 'a' });
  assert.match(folded, /aria-current="true"[^>]*><span class="ko-topic-kid-name">@kid6</);
  assert.match(folded, /class="ko-topic-kid-more">\+ 1 more</);
  assert.doesNotMatch(folded, />@kid7</);
  const ended = list([row('a', { kids: kids.map(kid => ({ ...kid, status: 'ended' })) })], 'a');
  assert.equal((ended.match(/class="ko-topic-kid /g) ?? []).length, 6);
  assert.match(ended, /class="ko-topic-kid-more">\+ 2 more</);
  const markup = list(rows, { child: 'kid7', owner: 'a' });
  assert.doesNotMatch(markup, /ko-topic-current|ko-topic-kid-more/);
  assert.equal((markup.match(/aria-current=/g) ?? []).length, 1);
  assert.match(markup, /aria-current="true"[^>]*><span class="ko-topic-kid-name">@kid7</);
  const unfiled = list(rows, { child: 'kid7' }, 'wide', [kids[7]]);
  assert.doesNotMatch(unfiled, /ko-topic-current/);
  assert.match(unfiled, /ko-topic-unfiled[^>]*data-topic-colour="new"[^>]*>.*aria-current="true"/);
  const narrow = list(rows, { child: 'kid7', owner: 'a' }, 'narrow');
  assert.doesNotMatch(narrow, /ko-topics-line-name/);
  assert.match(narrow, /ko-dot-waiting.*aria-label="2 new">2<.*>2 topics</);
  assert.match(list([], { child: 'kid7' }, 'narrow'), />0 topics</);
});

test('the no-topic group stands between live and archived topics', () => {
  const rows = [row('live'), row('old', { archived: true })];
  const unfiled: TopicKid[] = [0, 1].map(depth => ({ id: `agent${depth}`, name: `@agent${depth}`, status: 'works', time: '', depth }));
  const html = list(rows, { child: 'agent0' }, 'wide', unfiled);
  assert.deepEqual([...html.matchAll(/>(live|No topic|@agent0|@agent1|Archived|old)</g)].map(match => match[1]), ['live', 'No topic', '@agent0', '@agent1', 'Archived', 'old']);
  assert.match(html, /ko-topic-date" role="presentation">No topic/);
  assert.doesNotMatch(list(rows, 'all'), />No topic</);
});

test('the narrow line names the topic and counts the other live ones', () => {
  const markup = list([row('a', { colour: 1 }), row('b', { waiting: true, unread: 2 }), row('c', { unread: 1 }), row('d', { archived: true, unread: 9 })], 'a', 'narrow');
  assert.match(markup, /^<div class="ko-topics-line ko-topic-title" data-topic-colour="1"/);
  assert.match(markup, /aria-label="Inbox".*<button type="button" class="ko-topics-line-open" tabindex="-1"/);
  assert.match(markup, /ko-topics-line-name" title="a">a</);
  assert.match(markup, /ko-dot ko-dot-waiting/);
  assert.match(markup, /ko-count">3</);
  assert.match(markup, /<span>2 more<\/span>/);
  assert.equal(list([], 'missing', 'narrow'), '');
});

test('the wide title has an Inbox link and keeps the topic name and colour', () => {
  const wide = renderToStaticMarkup(<TopicTitle type="topic" agent="koa" row={row('a', { colour: 3 })} onInbox={() => {}} />);
  assert.match(wide, /data-topic-colour="3"/);
  assert.match(wide, /<a [^>]+href="\?topic=all" tabindex="-1" aria-label="Inbox" title="Inbox".*ko-topic-chevron.*<span class="ko-topics-line-name" title="a">a<\/span>/);
  assert.match(renderToStaticMarkup(<TopicTitle type="topic" agent="koa" row={row('a', { name: undefined })} onInbox={() => {}} />), />New topic</);
});

test('the selected topic lists its children as rows and the others show dots', () => {
  const kid = (id: string, status: TopicKid['status'], depth = 0, time = '1m05s'): TopicKid => ({ id, name: '@' + id, depth, status, time });
  const rows = [row('a', { kids: [kid('planner', 'works'), kid('router', 'works', 1), kid('rg', 'waits', 2, ''), kid('tests', 'ended', 1), kid('lint', 'failed'), kid('e', 'works'), kid('f', 'works'), kid('g', 'works'), kid('h', 'ended'), kid('i', 'ended')] }), row('b', { kids: [kid('w1', 'works'), kid('done', 'ended'), kid('wait', 'waits'), kid('x', 'failed'), ...['2', '3', '4', '5', '6'].map(id => kid(id, 'works'))] })];
  const markup = list(rows, 'a');
  assert.equal((markup.match(/class="ko-topic-kid /g) ?? []).length, 8, 'all rows through the last live child');
  assert.match(markup, />@g</);
  assert.doesNotMatch(markup, />@[hi]</);
  assert.match(markup, /class="ko-topic-kid-more">\+ 2 more</);
  assert.match(markup, /<span class="ko-topic-kid-name">@rg<\/span><span class="ko-dot ko-kid-waits"/, 'a waiting child has no time');
  assert.match(markup, /ko-topic-kid ko-topic-kid-ended"[^>]*><span class="ko-topic-kid-name">@tests<\/span><span class="ko-topic-kid-time">1m05s<\/span><span class="ko-kid-check"/);
  assert.match(markup, /ko-topic-kid-failed"[^>]*><span class="ko-topic-kid-name">@lint/);
  const dots = markup.slice(markup.indexOf('ko-topic-dots'));
  assert.deepEqual([...dots.matchAll(/ko-kid-(works|waits|failed)"/g)].map(match => match[1]), ['failed', 'waits', 'works', 'works', 'works', 'works'], 'dots go failed, waits, works, six at most, with no ended child');
  assert.match(dots, /ko-topic-dots-more">\+2</);
  assert.equal(markup.indexOf('ko-topic-dots'), markup.lastIndexOf('ko-topic-dots"'), 'the selected topic has rows, not dots');
});
