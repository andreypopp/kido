import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { topicLabel, topicMark, topicOrder, createTopicOrder, type TopicRow, type TopicKid } from './topic-row.ts';
import { TopicTitle } from './topic-title.tsx';
import { TopicsList } from './topics-list.tsx';

const now = new Date(2026, 11, 11, 15, 0);
const row = (id: string, change: Partial<TopicRow> = {}): TopicRow => ({ id, name: id, colour: 0, archived: false, working: false, waiting: false, queued: false, unread: 0, at: new Date(2026, 11, 11, 9, 5).getTime(), kids: [], ...change });
const noop = () => {};
const list = (rows: TopicRow[], current: string, form: 'wide' | 'narrow' = 'wide') => renderToStaticMarkup(<TopicsList rows={rows} current={current} first={{ type: 'new', id: 'new' }} form={form} onShow={noop} onName={noop} onArchive={noop} onMerge={noop} onDrag={noop} onChild={noop} />);

const allList = (rows: TopicRow[], form: 'wide' | 'narrow' = 'wide') => renderToStaticMarkup(<TopicsList rows={rows} current="all" first={{ type: 'all', id: 'all' }} form={form} onShow={noop} onName={noop} onArchive={noop} onMerge={noop} onDrag={noop} onChild={noop} />);

test('all aggregates live unread even while working, with a neutral selection', () => {
  const markup = allList([row('a', { working: true, unread: 2 }), row('b', { unread: 3 }), row('old', { archived: true, unread: 20 })]);
  const first = markup.slice(0, markup.indexOf('</div>') + 6);
  assert.match(first, /ko-topic-all ko-topic-current/);
  assert.match(first, /data-topic-colour="new"/);
  assert.match(first, /class="ko-count" aria-label="5 new">5</);
  assert.doesNotMatch(first, /Archive|ko-dot|queued|draggable/);
  assert.doesNotMatch(allList([]), /ko-count/);
});

test('narrow all names and counts live topics, and hides an empty session', () => {
  const markup = allList([row('a', { waiting: true, unread: 2 }), row('b'), row('old', { archived: true, unread: 20 })], 'narrow');
  assert.match(markup, />All topics</);
  assert.match(markup, /ko-dot-waiting/);
  assert.match(markup, /aria-label="2 new">2</);
  assert.match(markup, />2 topics</);
  assert.match(allList([row('a')], 'narrow'), />1 topic</);
  assert.equal(allList([], 'narrow'), '');
  assert.doesNotMatch(allList([row('old', { archived: true })], 'narrow'), /ko-topics-line-rest/);
});

test('all stays first while the supplied topic order is held', () => {
  const order = createTopicOrder(), holder = {};
  order.rows([row('a'), row('b')]);
  order.hold(holder, true);
  const markup = renderToStaticMarkup(<TopicsList rows={[row('b'), row('a')]} current="a" first={{ type: 'all', id: 'all' }} form="wide" order={order} onShow={noop} onName={noop} onArchive={noop} onMerge={noop} onDrag={noop} onChild={noop} />);
  assert.ok(markup.indexOf('>all topics<') < markup.indexOf('>a<'));
  assert.ok(markup.indexOf('>a<') < markup.indexOf('>b<'));
  assert.deepEqual(order.ids(), ['a', 'b']);
});

test('all as the first row does not change a topic narrow line', () => {
  const rows = [row('a', { colour: 2 }), row('b', { unread: 2, waiting: true })];
  const markup = renderToStaticMarkup(<TopicsList rows={rows} current="a" first={{ type: 'all', id: 'all' }} form="narrow" onShow={noop} onName={noop} onArchive={noop} onMerge={noop} onDrag={noop} onChild={noop} />);
  assert.equal(markup, list(rows, 'a', 'narrow'));
});

test('a topic has one mark, by rank, and its time by the day', () => {
  const all = { working: true, waiting: true, queued: true, unread: 2 };
  assert.deepEqual(topicMark(row('a', all), now), { type: 'waiting' });
  assert.deepEqual(topicMark(row('a', { ...all, waiting: false }), now), { type: 'working' });
  assert.deepEqual(topicMark(row('a', { queued: true, unread: 2 }), now), { type: 'queued' });
  assert.deepEqual(topicMark(row('a', { unread: 2 }), now), { type: 'unread', count: 2 });
  assert.deepEqual(topicMark(row('a'), now), { type: 'time', text: '09:05' });
  assert.deepEqual(topicMark(row('a', { at: new Date(2026, 11, 10, 23, 59).getTime() }), now), { type: 'time', text: 'Dec 10' });
  assert.deepEqual(topicMark(row('a', { at: new Date(2025, 11, 11, 9, 5).getTime() }), now), { type: 'time', text: 'Dec 11' });
});

test('with no hold archived rows go last; a hold appends new rows to their group', () => {
  const ids = (rows: TopicRow[], held?: string[]) => topicOrder(rows, held).map(item => item.id);
  assert.deepEqual(ids([row('x', { archived: true }), row('b'), row('a')]), ['b', 'a', 'x']);
  assert.deepEqual(ids([row('b'), row('a'), row('c')], ['a', 'b', 'c']), ['a', 'b', 'c']);
  assert.deepEqual(ids([row('b'), row('n'), row('a')], ['a', 'b', 'gone']), ['a', 'b', 'n']);
  assert.deepEqual(ids([row('b'), row('m'), row('n'), row('a')], ['n', 'a', 'b']), ['n', 'a', 'b', 'm']);
  assert.deepEqual(ids([row('b'), row('a', { archived: true }), row('c')], ['a', 'b', 'c']), ['a', 'b', 'c']);
  assert.deepEqual(ids([row('new-live'), row('x', { archived: true }), row('new-archived', { archived: true }), row('a')], ['a', 'x']), ['a', 'new-live', 'x', 'new-archived']);
  assert.equal(topicLabel([row('a'), row('b')]), -1);
  assert.equal(topicLabel([row('a'), row('b', { archived: true }), row('c', { archived: true })]), 1);
  assert.equal(topicLabel([row('a', { archived: true }), row('b'), row('c', { archived: true })]), 2);
  assert.equal(topicLabel([row('a', { archived: true })]), 0);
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
  const before = [row('a'), row('b')];
  const held = topicOrder(before, undefined).map(item => item.id);
  const activity = [row('b', { at: 20 }), row('a', { at: 10 })];
  assert.deepEqual(topicOrder(activity, held).map(item => item.id), ['a', 'b']);
  assert.deepEqual(topicOrder(activity, undefined).map(item => item.id), ['b', 'a']);
  const markup = list(activity, 'a');
  assert.ok(markup.indexOf('>b</span>') < markup.indexOf('>a</span>'));
  assert.match(markup, /ko-topic-current[^>]*id="[^"]*2"/);
});

test('the wide list marks the topic on the screen and gives each row its colour', () => {
  const markup = list([row('a', { colour: 2, unread: 3 }), row('b', { name: undefined, colour: 5, working: true }), row('w', { waiting: true }), row('c', { archived: true })], 'a');
  assert.match(markup, /class="ko-row ko-topic ko-topic-current"[^>]*data-topic-colour="2"[^>]*aria-current="true"/);
  assert.match(markup, /class="ko-row ko-topic ko-topic-new"[^>]*data-topic-colour="new"[^>]*aria-current="false"/);
  assert.match(markup, /data-topic-colour="5"[^>]*>.*?New topic<\/span>/);
  assert.match(markup, /aria-label="3 new">3</);
  assert.equal((markup.match(/aria-label="Archive a"/g) ?? []).length, 1);
  assert.equal((markup.match(/aria-label="Restore c"/g) ?? []).length, 1);
  assert.match(markup, />archive<\/button>/);
  assert.match(markup, />restore<\/button>/);
  assert.ok(markup.indexOf('>archived<') > markup.indexOf('New topic') && markup.indexOf('>archived<') < markup.indexOf('>c<'));
  assert.match(list([row('a')], 'new'), /ko-topic-new ko-topic-current/);
  assert.doesNotMatch(list([row('a')], 'new'), />archived</);
});

test('the narrow line names the topic and counts the other live ones', () => {
  const markup = list([row('a', { colour: 1 }), row('b', { waiting: true, unread: 2 }), row('c', { unread: 1 }), row('d', { archived: true, unread: 9 })], 'a', 'narrow');
  assert.match(markup, /^<button type="button" tabindex="-1" class="ko-topics-line" data-topic-colour="1"/);
  assert.match(markup, /ko-topics-line-name">a</);
  assert.match(markup, /ko-dot ko-dot-waiting/);
  assert.match(markup, /ko-count">3</);
  assert.match(markup, /<span>2 more<\/span>/);
  const fresh = list([], 'new', 'narrow');
  assert.match(fresh, /data-topic-colour="new"/);
  assert.match(fresh, />\+ new topic</);
  assert.doesNotMatch(fresh, /more/);
});

test('the title of the wide form is the topic\'s name in its colour, with no control', () => {
  assert.equal(renderToStaticMarkup(<TopicTitle row={row('a', { colour: 3 })} />), '<div class="ko-topics-line" data-topic-colour="3"><span class="ko-topics-line-name">a</span></div>');
  assert.match(renderToStaticMarkup(<TopicTitle row={row('a', { name: undefined })} />), />New topic</);
});

test('the selected topic lists its children as rows and the others show dots', () => {
  const kid = (id: string, status: TopicKid['status'], depth = 0, time = '1m05s'): TopicKid => ({ id, name: '@' + id, depth, status, time });
  const rows = [row('a', { kids: [kid('planner', 'works'), kid('router', 'works', 1), kid('rg', 'waits', 2, ''), kid('tests', 'ended', 1), kid('lint', 'failed'), kid('e', 'works'), kid('f', 'works'), kid('g', 'works')] }), row('b', { kids: [kid('w1', 'works'), kid('done', 'ended'), kid('wait', 'waits'), kid('x', 'failed'), ...['2', '3', '4', '5', '6'].map(id => kid(id, 'works'))] })];
  const markup = list(rows, 'a');
  assert.equal((markup.match(/class="ko-topic-kid /g) ?? []).length, 6, 'six rows, then the rest line');
  assert.match(markup, /class="ko-topic-kid-more">\+ 2 more</);
  assert.match(markup, /padding-inline-start:calc\(var\(--side\) \+ 2 \* var\(--s-5\)\)"><span class="ko-topic-kid-name">@rg<\/span><span class="ko-dot ko-kid-waits"/, 'a nested child is indented by its depth; a waiting child has no time');
  assert.match(markup, /ko-topic-kid ko-topic-kid-ended"[^>]*><span class="ko-topic-kid-name">@tests<\/span><span class="ko-topic-kid-time">1m05s<\/span><span class="ko-kid-check"/);
  assert.match(markup, /ko-topic-kid-failed"[^>]*><span class="ko-topic-kid-name">@lint/);
  const dots = markup.slice(markup.indexOf('ko-topic-dots'));
  assert.deepEqual([...dots.matchAll(/ko-kid-(works|waits|failed)"/g)].map(match => match[1]), ['failed', 'waits', 'works', 'works', 'works', 'works'], 'dots go failed, waits, works, six at most, with no ended child');
  assert.match(dots, /ko-topic-dots-more">\+2</);
  assert.equal(markup.indexOf('ko-topic-dots'), markup.lastIndexOf('ko-topic-dots"'), 'the selected topic has rows, not dots');
});
