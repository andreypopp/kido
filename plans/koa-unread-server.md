# The koa server keeps the unread state

Status: design. The user's decisions are final (the list below).

## Problem

The read state of a root's messages lives in each client. The page
keeps a ledger keyed by the feed's `(epoch, seq)`
(`koa/page/transcript/unread.ts`), saves it in its history state and
reports only the topic counts to the host (`POST /topics/unread`,
`koa/koa.ts:636`). The results:

- A new client knows nothing. Its rule "history is read" makes a new
  page show everything read, and a phone that connects later than a
  reply never learns that the reply was unread on the desktop, or
  was read there.
- A rebuild makes a new epoch and drops every ledger.
- The sidebar labels are the last report of a page, stale while no
  page is open (`unread` in `koa/koa-view.ts:59`).

## Decisions of the user

1. The state is in the pi session file, as `koa.seen` entries.
2. An old session starts with everything read.
3. A user's own message is never unread, on any client.
4. A child's view takes what costs less code.
5. The sidebar holds a rising count for 300 ms.
6. No flag for each message: one last-read time for each topic, in
   the terms of the messages' timestamps. A "↓ Latest" jump reads
   everything of that topic up to there. A message that moves into a
   topic takes that topic's state. A merge takes the older of the two
   times. Between clients the newest time wins. No cap.
7. iOS is not part of this plan.

## Decision in one paragraph

The koa host owns one last-read time for each topic of the root's
session, shared by all clients. A reply is unread when its timestamp
is later than its topic's time. The host stores the times as
`koa.seen` session entries, sends each root stream one
whole-replacement record with the time, the count and the first
unread message of each topic that has unread replies, and accepts
"read up to this time" reports on one Koa page route. A report never
moves a time back. Each client keeps only the server's record, its
own times that the server did not confirm yet, and its own "new
messages" line.

## The timestamp

- Each feed item has `at` in milliseconds (`Item` in
  `koa/koa-records.ts:43`), and `WireItem` keeps it (it omits only
  `index` and `lifecycle`, `koa/koa-records.ts:58`). So a client
  compares a loaded message with a time itself; no flag goes on the
  wire.
- A post's `at` is the time at which its `post_message` call
  appeared (`postStarts`, `koa/koa-transcript.ts:406`). The host
  writes the same value into the post's `koa.message` entry
  (`koa/koa-view.ts:394`), a replay reads it from there
  (`koa/koa-transcript.ts:274`) and a move keeps it
  (`koa/koa-view.ts:457`). It is thus durable: it survives a rebuild,
  a restart and a fork, and it does not depend on `seq` or the epoch.
- The times of a topic's posts do not decrease in feed order, but
  they are not unique: two posts can have the same millisecond. The
  design does not need an order. "Read up to message X" is "the
  topic's time is at least X's `at`", inclusive. A post with the
  same `at` in the same topic is read with X; they stand together.
- A clock that steps back can give a new post a time at or before
  its topic's time; that post is born read. No code handles this.

## What the server stores

**What can be unread.** A post of the root's feed with a topic and
visible text: an `assistant` item with `post` that `countedMessage`
(`koa/runs.ts:261`) accepts and `itemTopic`
(`koa/koa-transcript.ts:131`) files. No other item qualifies: a root
assistant item without a post has `output` blocks and no topic. A
post is unread when its `at` is later than its topic's time. A user
message is never unread, and neither is a session-wide message (one
with no topic): it has no topic's time to compare with, as today. No
client identity reaches the server.

**The state** is one optional floor and one time for each topic id:

    topic's time = max(floor, the topic's own time, 0 with none)

With no floor, nothing is unread: the session is not tracked yet.

**`koa.seen` entries.** The data of one entry is one of

    { type: 'floor'; at: number }
    { type: 'topics'; times: { topic: TopicId; at: number }[] }

- The fold is over `sessionManager.getEntries()`, every branch, in
  file order, not over `getBranch()`: a tree navigation to an earlier
  point must not make a read message unread. Each `topics` entry
  assigns its times; the last entry of a topic wins. The last `floor`
  wins.
- The host, not the fold, keeps the rule "never back": it appends a
  time only when the time is later than the topic's time. The one
  exception is a merge (below), which can assign an older time.
- The topic id in an entry is the resolved id at the time of the
  write. Every read of a time resolves the topic first
  (`resolveTopic`).

**The owner** is one new module, `koa/koa-seen.ts`: the entry's
name, its decoder, the fold, its step and the read of a topic's
time. `koa/koa-view.ts` appends through it, as `appendTopic` does
(`koa/koa-view.ts:73`), and folds it in `rebuild`
(`koa/koa-view.ts:161`) beside `foldTopics`. The feed gets it as it
gets `topics` (`koa/koa-view.ts:68`) and holds no copy.

**Size.** The host appends one entry for each report that moves a
time, and each move passes at least one post. So the entries are at
most the posts, the merges and one floor: they do not grow with the
clients, visits or reconnects. One entry is about 150 bytes, less
than the post's own tool call. A read changes the file's
modification time, so a chat that was only read rises in the resume
list (accepted with decision 1).

**Lifecycle.**

- Compaction: no change. The entries stay in the file.
- Rebuild (reload, tree navigation, resume, restart): a new epoch.
  The times do not name a `seq`, so nothing maps and nothing is
  lost. This removes the page rule "a reset with another epoch
  clears the ledger".
- Tree navigation: the fold reads all entries, so the times stay. A
  post of the new branch has a later `at` and is unread. One
  accepted fault: a merge of an abandoned branch that assigned an
  older time stays in the fold, so some read replies of that target
  can become unread again.
- Fork: pi copies only the entries of the branch's path
  (`createBranchedSession` reads `getBranch`). The fork has the
  times that its path wrote, then goes its own way.
- New session or session switch: the fold of that file
  (`resetSession` drops the old state, `koa/koa-view.ts:292`).
- Move: the moved post has its `at`, and the target topic's time
  decides: a move into a topic that was read later reads the post.
  When the moved post is read (its `at` is at or before the source's
  time) and the target has no unread post, the host appends one
  `topics` entry that sets the target's time to the post's `at`, if
  that is later: a read post that moves into a read topic stays
  read. Otherwise nothing is written, and a read post can become
  unread in a target with unread posts. The source topic's time does
  not change.
- Merge: `mergeTopic` (`koa/koa-view.ts:441`) compares the two
  times. When the source's time is older, it appends one `topics`
  entry that assigns it to the target. When the target's time is
  older, nothing is written: the target keeps it, and the source's
  later replies become unread.
- Rename: nothing. Archive: the times stay; clients do not count an
  archived topic, as today.
- Messages of another program (plain pi) are not posts, so they are
  never unread.

## The wire

All of it is Koa page surface (`PageRecord` in
`koa/koa-records.ts:84`, the routes of `koa/koa.ts`). No ko route
and no C export changes, so no approval is necessary.

**Server to client: one new `PageRecord`.**

    { type: 'unread'; epoch: string;
      topics: { topic: TopicId; at: number; count: number; first: number }[] }

- Root feed only. One row for each resolved topic that has unread
  posts, archived or not: its time, the number of its unread posts
  and the `seq` of the first one, also when that post is outside the
  client's window. A topic without a row has nothing unread. The
  record's size depends on the topics, not on the messages, so it
  needs no cap.
- The feed composes it, because the feed owns `seq` and the item's
  topic. `epoch` binds `first`; the times and counts do not depend
  on it.
- The feed writes it before the `reset` or the catch-up items in the
  same write of each root stream (`koa/koa-transcript.ts:548`, `:556`
  and `:613` to `:620`), so the rows never arrive without it. After
  that, it sends the record when its text changes, at the end of a
  flush (an arrival, a move, a merge) and after an accepted report.
  It is a whole replacement, so no order problem exists between
  records.
- The second stream of the root that the page opens in a child's
  view carries it too: it is a subscriber of the same feed.
- Rejected: the unread `seq`s of each topic (no bound without a cap,
  and each arrival sends them all again); the times alone (a client
  cannot count or find posts outside its window); a flag on each
  `WireItem` (a read would send whole items again).

**Client to server: `POST /seen`** replaces `POST /topics/unread`,
which goes with `acceptUnread` and `unread` in `koa/koa-view.ts`.

    request { sessionId; topics: { topic: TopicId; at: number }[] }
    response {}

- Scope `root`. 400 for a wrong shape, 409 for another session. No
  epoch: a time is valid in every epoch.
- For each row the host resolves the topic, limits `at` to the
  newest `at` of that topic's posts in the feed (so no client can
  read the future), and drops the row when the result is not later
  than the topic's time or the topic is unknown. It appends one
  `topics` entry with the rows that are left, or none. A repeat is
  harmless.
- Then the feed sends the new record to every root stream, and the
  sidebar labels follow.

**Several clients.** The host takes the later time of each topic,
so the order of two clients' reports does not matter. A reply that
the desktop reads is read on the phone with the next record. There
is no "mark as unread".

**Sidebar labels.** `unreadCounts` of `koa/koa-view.ts`
(`koa/koa-status.ts:90` reads it) gives the counts of the record,
with the hold. The label rule does not change (absent at zero and on
the shown topic). The labels are now correct with no page open and
after a restart. The hold: `koa/koa-view.ts` keeps the published
counts. A count that falls is published at once. A count that rises
starts one timer of 300 ms (again from zero on each rise); when it
fires, the published counts become the real ones and
`tree.records.changed()` runs. So a reply that an attentive client
reads in that time gives no label. The record to the pages has no
hold. Kido.app does not change.

**iOS.** The `unread` record and `POST /seen` are the contract that
the top-level session gives to @ios when unit 1 lands.

## The page

`koa/page/transcript/unread.ts` stops being the owner. The ledger
becomes a union of two cases.

**A root** holds the server's record, its own pending time for each
topic and the line.

- A topic's time is the later of the record's time and the pending
  time. A loaded post is unread when its topic has a row in the
  record and its `at` is later than that time. The page reads the
  topic from the store's item, so a move and a merge need no ledger
  code.
- The reading rules do not change, but each one now sets a time: the
  pending time of a topic becomes the newest `at` of the posts of
  that topic that the rule reads.
  - A focused follower at the bottom (`koa/page/transcript/engine.ts:304`,
    `:357`): the unread posts that the view shows.
  - 100 px of a post in a focused, visible page (`engine.ts:359` to
    `:366`): those posts.
  - A send (`submitLedger`, `sendResult`): the shown posts of its
    destination topic. A send that makes a new topic reads nothing.
  - "↓ Latest" needs no rule of its own: the click follows, the
    follower reads the newest post of each topic at the bottom, and
    that time includes every older post of that topic.
- **Accepted by the design:** a time for a topic reads every older
  post of that topic, seen or not. On the all-topics screen, a
  reader who sees the newest reply of topic A also reads A's older
  unread replies above the view. A topic with no post in the view
  keeps its state. The unread posts of a topic are thus always its
  newest ones.
- The report: after a frame, the page sends the pending times that
  are later than the ones the host acknowledged, one request in
  flight, the newer times in the next request. A failed request
  stays pending for the next attempt and the reconnect. The pending
  times stay for the session (a time is valid in every epoch); a 409
  or another session drops them.
- Counts. Latest's "↓ N new" counts the loaded unread posts below
  the view, as today. The topics widget shows the record's `count`,
  except for a topic whose pending time is later than the record's:
  there it counts the loaded posts of that topic after the pending
  time. That is exact, because a window is the end of its selection
  (`covered` in `koa/page/transcript-history.ts`), so every post
  after a shown post is loaded. The page applies a record and
  schedules a frame; the widget renders after the frame's reading,
  so an attentive follower shows no count for a reply that it reads.
- Landing at the first unread message: the smallest `first` of the
  shown topics in a record of the store's epoch, also outside the
  window; the page loads its history as it does for a saved anchor.
  The record comes before the rows, so a landing has it.
- The "new messages" line stays a fact of one client's visit: it is
  chosen from that state when a screen opens, stays while the user
  reads (also when another client reads), and goes on a send. A new
  epoch chooses it again.
- What goes: `Status` and the `status` map, the receipt cursor
  `last`, the `own` state, `arrive`'s attention rule, `resetLedger`,
  `retopicLedger`, `mergeLedger`, `unreadCounts`, `SavedLedger` with
  its validation in the history state (`koa/page/page.ts:84`,
  `ScrollMemory` in `koa/page/transcript/scroll.ts:13`),
  `reportUnread` and its queue (`koa/page/page.ts:823` to `:860`),
  and the ledger part of `offscreen` (the store of the second stream
  stays for its cursor, `rootCursor`). The pending sends stay only
  if the read at `started` and `row` needs more than the send's
  topic; the implementer deletes them otherwise.

**A child's view** keeps a page-local set of unread `seq`s, for
Latest's count only (decision 4; no server state for subagent
sessions). An assistant message that arrives while the view is a
reader or without focus enters the set; the two reading rules and a
send remove from it. It is not shared and not saved. A user message
is never in it (decision 3). A child's view has no topics, no line
and no list row.

## Migration

The floor makes "old sessions start read" and "a new session is
tracked from its start" one rule. Before the host records a post
(`post` in `koa/koa-view.ts:387`) in a session whose fold has no
floor, it appends one `floor` whose time is the newest `at` of the
posts that the feed has, or 0 with none.

- An old session with no new post has no floor: nothing is unread.
- Its first new post writes the floor at the older posts, so they
  are read and the new one is unread.
- A new session gets the floor 0 at its first post, so every post is
  tracked, also when koa restarts before the first read.
- The floor is never the session's first entry, whose id is the
  first topic's id (`firstEntry`, `koa/koa-topics.ts:182`): the
  assistant message that holds the post call stands before it.

There is no other compatibility code: a saved ledger in an old
page's history state is ignored state.

## Units

Each unit is a koa unit (docs/dev-koa.md) and leaves `main`
installable.

1. **The server's state.** `koa/koa-seen.ts` and its fold, the floor
   at the first post, the merge rule, `POST /seen`, the `unread`
   record on root streams (`recordTypes` in `koa/koa-records.ts:88`
   gets its name). The page gets an arm that ignores the record;
   `/topics/unread` and the labels do not change. No visible change,
   except the entries.
2. **The page and the labels.** The page's ledger becomes the two
   cases above and reports times; the sidebar labels come from the
   server with the hold; `/topics/unread`, `acceptUnread`,
   `reportUnread` and `SavedLedger` are deleted. The manager
   rewrites "Unread", "The 'new messages' line", "A reset keeps what
   the page knows", "A reload and a restart keep the intent", "The
   widget in a child's view" and the label paragraph of
   docs/design-koa.md. The page's visual snapshots should not
   change.

## Tests that must fail first

Unit 1 (host, `koa-program-*.test.ts`, and the unit test of
`koa-seen.ts`):

- The fold: the last time of a topic wins over all entries; a time
  below the floor gives the floor; no floor gives nothing unread.
- Two root streams; a post arrives: both get `unread` with the
  topic's count 1 and the post's `seq` as `first`. One client posts
  `/seen` with the post's `at`: both streams get a record without
  the topic, and the file has one `topics` entry.
- A repeat of that `/seen`, and one with an older time, append no
  entry. A time later than the newest post is stored as that post's
  `at`, so the next post is unread.
- Two unread posts of one topic; `/seen` with the first one's `at`:
  count 1, and `first` is the second post.
- Restore of the session (a new epoch): the record has the same
  count and the new `seq`; the read post stays read.
- A tree navigation to a point before the `topics` entry, then a new
  post: the old post stays read and the new one is unread.
- A session fixture with posts and no `koa.seen` entry: the record
  is empty and the bind writes no entry; the next post writes one
  floor and is the only unread post. A new session's posts stay
  unread over a restart.
- A move of an unread post into a topic with a later time removes it
  from the record. A merge of a source with an older time into a
  read target gives the target the source's time and its unread
  posts; the opposite merge writes no entry.
- `/seen` for another session is 409.

Unit 2:

- Host: with no stream open, a post gives its topic's sidebar record
  the label 1 after the hold (today: none); `/seen` removes it at
  once; a `/seen` within the hold publishes no label.
- `unread.ts` unit tests: a post is unread by the later of the
  record's and the pending time; a topic without a row is read; a
  409 drops the pending times; the report has one time for each
  topic, the newest `at` that was read.
- Page (DOM): a page that opens on a session with a server-unread
  reply outside its window lands at it with the line and the
  widget's count; a reload keeps the count with no saved ledger; a
  record from a second client's read removes the count and Latest's
  number but not the line; on all topics, a read of topic A's newest
  reply reports one time for A and leaves topic B's count.
