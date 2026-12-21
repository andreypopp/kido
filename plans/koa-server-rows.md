# koa: the host composes the rows

Status: plan. No unit is built. This is a refactoring with no
visible change in the page (user decision), so each unit lands on
`main` by itself, with no feature branch and no closing demo. After
each unit `main` is installable and the page is identical: koa's
tests pass and no visual reference changes.

## Goal

Today koa's host sends transcript items, and each client composes
the visible rows from them. The page does it in TypeScript. The
phone (branch `ios-native`) does it again in Swift, and it differs
from the page. After this work the host composes the rows, and the
page and the phone only show them. One schema of koa's API gives the
Swift types. The page's behaviour is the reference and does not
change, except for the two filing faults that unit 4 fixes.
"Decisions" records what the user decided.

## The pipeline today

### Host

- `koa/koa-transcript.ts` holds all items of the active branch in
  memory (`items`, line 171). `flush` (438) applies the held pi
  events, updates the history index, seals final work (`seal`, 242)
  into `work` and `digest` items and broadcasts `item` and `patch`
  records. `reset` (369) is the window of the newest 100 counted
  messages (`window`, 329). `catchUp` (734) answers a reconnect
  cursor. `rebuild` (678) makes a new epoch.
- `koa/koa-records.ts` defines the wire: `Item` (43), `Work`,
  `Digest` and `Ref` (58 to 66), `WireItem` (74), `Patch` (103),
  `PageRecord` (105), the `unread` record and `State` (91 to 96).
- `koa/koa-history.ts` is the root's index for one epoch: the filing
  role, the topic and the segment of each seq, and postings for each
  topic. `window` cuts a topic's page at its hundredth counted
  message and adds context rows; `inbox` gives the rows of the
  Inbox's threads. It holds no payload and projects nothing.
- `koa/runs.ts` holds the rules that both sides use: `filingRole`
  and `fileStep` (23, 31), `fileSegments` (75), `selectTopicRows`
  (104), `shownInTopic` (184), `runParts` (198), `openWork` (239),
  `runs` (255), `summarize` and `combine` (119, 135),
  `countedMessage` (335).
- `koa/koa-seen.ts` holds the read state; `updateUnread`
  (`koa/koa-transcript.ts`:349) makes the `unread` record.
- `koa/koa-events.ts` is the feed stream. `koa/koa-api.ts` has the
  calls: `items` (18) for older history and the Inbox, `runs` (19)
  for the details, the find counts and the copy text of compact
  refs, `seen` (31), `prompt` (15).
- `koa/koa-feed.ts` queues encoded records for each subscriber, with
  the 1 MiB cap for live records.

### Page

- `koa/page/page.ts`: `Stream` (1418) holds the root's stream and
  one child stream; `apply` (805) routes records; `prepareSwitch`
  and `commitSwitch` (789) make a view switch atomic; `send` (1840)
  makes the local row and the request.
- `koa/page/transcript/store.ts`: the item store. `putItem` (45)
  applies revisions and the ranges of `work` items, `patchStore`
  (102) applies a patch or reports a gap, `retopic` (92) moves rows,
  `shapeOf` (13) decides whether a change needs a new projection.
- `koa/page/transcript-history.ts`: one cursor for each topic, the
  pending request and the patches that wait for it.
- `koa/page/transcript/rows.ts`: `project` (89) is the composition.
  Its inputs (`Projection`, 52): the items, the scope (a child, one
  topic, the Inbox), the queue, the places of the client's own sends
  (`placements`), the `!` cards, the "new messages" line, the path
  warnings, the held send, the turn and the topic's history cursor.
  It makes the thread rows of the Inbox (153 to 207), selects a
  topic's rows (211), breaks and merges runs (217 to 276), computes
  each run's time (277 to 303) and the live tail (347 to 354).
- `koa/page/steps.ts`: `stepInfo` (62) and `stepParts` (119) make a
  step's label, detail and parts; `noticeOf` (7) makes a notice.
  The host runs the same module for find and copy.
- `koa/page/transcript/unread.ts`: the read ledger, with the page's
  pending reports and the line.
- `koa/page/transcript/engine.ts`: `reproject` (278) runs `project`
  when the store's shape or another input changed; the detail
  reader (137 to 186) loads folded runs and digests; the rest is
  mounting, measurement, the scroll write and the slide.
  `layout.ts`, `scroll.ts`, `mark.ts`, `find.ts`, `copy.ts` and the
  three row renderers read the projection's `View`.

### Phone

The answers of @ios are in "The phone" below.

## The boundary

The host owns every decision of *which rows exist, in which order,
with which content*. A client owns *how a row looks and where the
view stands*.

Moves to the host:

- Filing, the topic selection, `shownInTopic`, the run breaks, the
  merge of adjacent runs, the run's time, the tail-only run row,
  notice visibility, the open work, the `!` cards, the waiting rows
  and the place of a send.
- The step and notice texts (`koa/page/steps.ts`).
- The Inbox's choice of candidates for each thread.
- The window and the history pages, as rows.

Stays in the client:

- Markdown, the reveal, the row renderers.
- Measurement, the layout table, the scroll state and its one
  write, anchors, the landing, the room, the slide.
- The folds and the "show more" state, by row key.
- The selection (a topic or the Inbox) and the view. The host still
  holds no selection.
- The local row of a send before the host's row exists.
- The "new messages" line, the read ledger with its pending
  reports, Latest and its count.
- The Inbox's thread order (the visit's hold), the title rows, the
  reply fields and the ending slot.
- The keyboard's mark, find over the shown rows, copy.
- The job view. Its feed and its calls do not change.

### Client state that the projection reads today

`project` reads six facts that belong to one client. Each gets one
rule, so that the host's rows do not depend on a client:

| Fact | Rule |
| --- | --- |
| Selection | The feed carries the rows of every topic (below). |
| History depth | The host projects a page alone. A page's cut is clean, so pages join without a new projection. |
| Place of a send | The client sends the place with the prompt; the host projects that client's list with it. |
| Local row | A client row, keyed by the send's id. The host's row has the same key and takes its place. |
| "New messages" line | A client row. A run row that the line can split carries its two halves (below). |
| Pending read reports | The host sends a thread's candidates; the client's ledger chooses (below). |

The path warnings are client rows after their item's row, as now.
The held send needs no rule: a held `!` card belongs to a topic that
the client does not show yet. The implementer checks that claim
against `commandTopicSend` in `koa/page/page.ts` first.

### Rules that stay

- **No shift.** A send's row is in the chat in the frame after the
  Enter; the host's row has the same key and geometry. Folded runs
  keep their height. Nothing moves down while following.
- **Atomic swap.** One record is one change of the row lists and one
  frame. A view switch stays prepare and commit. A selection switch
  stays one frame with no request.
- **A fresh render equals the live view.** A reset gives the lists
  that the live records made.
- **Keys name the source.** The keys keep today's forms (`u`, `s`,
  `t`, `r`, `n`, `b`, `c` with the seq, block or send id), so a
  measured height, a fold and an anchor survive a reset of the same
  epoch.

## The row wire model

### Rows

`koa/koa-records.ts` gets the wire types. A `Row` is a tagged union
on `kind`. Every row has `key` and `seq`. `seq` is the seq of the
source at which the row stands; it orders the rows and addresses
ranges: it is the row's place and never decreases in a list, so a
row with no item of its own, or one that stands out of order, has
the place of the row before it. Each row carries its content, so no
client reads an item.

- `user`: the text, images, attachments, time, topic and send id.
- `waiting`: a queued prompt and its mode.
- `text`: one prose block of a reply or a post: the Markdown text,
  `final`, the time, the post's topic and time when it is a counted
  post, and its annotations.
- `run`: the summary (`span` or `elapsed`, `failed`, `aborted`), the
  send ids of its steps, and `parts` in display order. A part is a
  `Ref` (the details load later) or a ready `Step`. A step of
  sealed work or of any final item is a ref; only a step that is
  not final is ready. A final item that is never sealed, such as an
  agent's message with no topic, would else repeat its whole text
  in the run of every topic that shows it.
- `notice`: the ready notice (`NoticeData` of today), with the ref
  of a digest.
- `bash` and `card`: a `!` command's row and its card.

The line stands above the first unread post. When a turn's only
work is its tail, that post's run row stands under the line, and
the line splits it from a run above (`flushRuns` in `project`). So
a merged run row whose last run is such a tail carries `split`: the
post's seq and the two run rows that stand in its place when the
line is at that seq. The client chooses; it computes nothing.

A `Step` is what `koa/page/transcript/row-run.ts` reads today from
`stepInfo`, `stepParts` and the block's times: the source, the
label and its class, the detail, the kind, failed and aborted, the
times, the post's destination, the agent card, the file and image
refs and the parts. A post's name stays a topic id; the client
resolves the name. Each styling fact of a step is a typed field (its
kind, failed, aborted), not a class name, because the phone draws
its own look; `labelClass` of today becomes that kind. The host
fills an image's width and height when it knows them. Three facts
stay the client's, because they follow the state and not the item:
the cwd line of a bash step (a part with no text), the link of an
agent's mention and a job's "open" link.

The client's own rows (the local send, the line, a warning, a
title, a reply field, the ending slot, a job's log) are not wire
types.

### Scopes and the feed

The feed stays one stream for each view, `events` of
`koa/koa-events.ts`. A child's feed has one list. The root's feed
has one list for each topic that has a row in the window, and the
Inbox's threads. This is today's content in another form: the reset
window and the live records are unfiltered today, because a
selection switch must cost no request. A design with one stream for
each shown topic was rejected (user decision): a switch would wait for
a request, and a send from the Inbox must land in its topic in the
frame after the Enter.

`hello` gets the hash of `koa/openapi.json` (unit 1). A client that
was built from another schema refuses the feed: the phone shows an
"update Kido" screen (user decision). The page is of the host's own
build, which `ko:app` already checks.

Records, beside `hello`, `state`, `unread`, `flush`, `reload`,
`view_gone` and the job records, which do not otherwise change:

- `reset`: the epoch, `version`, `through`, the lists (`scope`,
  `rows`, `from`, `more`) and the threads.
- `rows`: `version`, `through` and a list of changes. A change
  names a scope, a range `[from, to)` of row seqs (no `to` is the
  end), the rows that now stand in that range, and the key of the
  first live row. The client replaces its rows of that range. It
  ignores a range under its loaded history. Rows that keep their
  key keep their height and fold.
- `text`: a key and a suffix, for a streaming block. No other
  change is a patch.
- `threads`: the changed threads of the Inbox.
- `work`: the next work's topic and the ready steps of the open
  work; the turn's ordered topics stay in `state` (`turn.topics`),
  for the
  working chip; `step` replaces one of them.
- `resume`: as today.

`version` counts the records of a view's feed in one epoch.
`through` is the highest item seq that a record reflects; a client
sends the last one as the place of its send.

A row has no revision. A client that updates only changed rows
compares the rows of a range by key and value; the generated Swift
types are `Equatable`. A stream is ordered, so a record needs no
base revision and the client has no gap case. The one race is a history answer against the
stream. The answer names its `version`. While a request is pending,
the client holds the changes of that scope that lie under its
history; after it installs the page, it applies those with a higher
version. A reconnect sends the epoch and its version; the host
continues at an equal version and else sends a reset. A reset of the same epoch keeps heights, folds and anchors by
key.

### Paging

`rows` replaces `items`: a view, a scope and `before` (a seq). The
answer has the epoch, the version, `from`, `more` and one change.
The cut is today's (`window` in `koa/koa-transcript.ts` and
`koa/koa-history.ts`): the hundredth counted message of the scope.
The context rows leave the wire; the host reads them itself.

No cut is clean for every row: a run at the bottom of a client's
list can merge with the page below it, and a run of only a turn's
tail stands before its post while its owner can lie below the cut.
So the host does not trust a cut. It projects the scope twice with
one upper bound, once with the client's coverage and once with the
new one, and answers with the difference: the older rows, and the
restated rows above them up to the place where both projections
agree again. When they do not agree under the bound, the bound
grows. The parity check proves the result on real sessions.

A page alone also cannot compute its own filing: the item of
another topic that closes a segment is not among a topic's selected
items. So a projection of selected items takes its filing from the
host's index (`koa/koa-history.ts`), which knows every item. The
feed's lists take the same filing, so a page's answer and the
feed agree.

A run's time also needs every input in its range: an input that
the scope does not show still breaks the run's span. So a page's
projection reads the scope's items and every input of the session
in the projected range, of any topic, as context.

The feed owns a scope's rows only from the scope's first cut row
in the window: a message or notice row that no run straddles. The
work of the window before that row can continue a run under the
floor, which the feed cannot compute alone, so history owns it. A
quiet topic's last run takes each wide work item at the tail; the
feed then only names the scope as stale, with no projection, and a
client that holds rows there asks for the top of the scope: the
rows between the scope's last cut under the feed's start and that
start. So a wide append costs a quiet topic nothing on the host,
and only a client that shows or holds the run pays for it.

A `rows` record names, in one list, each scope whose history
changed, with one tagged case: the scope is gone (a merge); it is
reopened (the client drops its rows under the given start and loads
them again); it is stale (the client asks for the top); or the
feed's own start moved. The `rows` request and its answer are
tagged `page` or `top`. The waiting rows and the cards come from
the state, stand at a list's end in every scope and are not cuts; a
history answer never removes them.

A list's live row is the first row that holds a moving item: an
item that is not final, or the scope's last item while the scope
has open work or cards (`project` in `koa/rows.ts`). The feed names
the live row among the rows that it owns. For the zone that history
owns it sends the moving seqs under its start, and the client finds
the first row that holds one, when it holds that row. The stage
keeps each scope's last shown seq for this and projects nothing.

A change under the stage's window follows the page's three cases.
A moved item leaves its old topic through the same difference of
two projections. The destination of a move and the target of a
merge are reopened, as the page reopens their history: the client
drops its rows under the feed's floor and loads them again. Any
other late record under the floor reopens the scopes that show it.
A merged topic's scope is gone.

### Details

`runs` keeps its three operations and its addressing by `Ref`
(epoch, seq, revision, part). `details` answers with ready steps for
each ref, and with the text for a digest's ref. `find` and `copy`
do not change. The client keeps answers by ref, as the detail reader
does now.

### The Inbox

A thread record has the topic and its candidate rows in order: the
last delivered user message, the last post, each post later than
the host's read time of the topic, and the waiting prompts. The
client shows the posts that its ledger calls unread; with none, the
last post when it stands after the user message. The client adds
the title, the reply field and the order of its visit. This choice
stays in the client because the page's pending report must apply
before the host's answer: a thread must not change its cut twice.
`items` with `inbox` goes.

### The place of a send

The place of a send belongs to one client, as today (user
decision), and the client keeps it with no help from the host: no
client id, no `place` on `prompt` and no list for one subscriber.
The client holds the local row and the keys of the rows that it
had at the submit. The local row stands after those rows; a row
with a new key goes under it. When the send's own row arrives, the
local row goes and the lists show the session's order. Another
client and a reload show the session's order, as today.

One case differs from today while a send waits: sealed work that
joins a run row which the client already had grows that row above
the local row. Today those steps make a run under the send. When
the send lands, the host's rows split the run at the send's place,
as today. The open work, in the chip, is not affected. The user
accepted this difference ("Decisions"); the exact rule needs a
list for one subscriber on the host and is a follow-up item.

### Cost

The 300 MB sessions must not pay for their length on the live path.

- The stage (below) holds the items of the tail window only, as a
  page does that never paged. When the tail is twice the window, the
  stage installs a new window. A client that holds more rows keeps
  them.
- A text suffix makes one `text` record: no projection.
- A shape change projects the tail from the clean cut under the
  lowest changed seq, for each scope whose rows can change, and
  compares the encoded rows with the last ones. The feed gets the
  first changed row to the end. The page pays this cost today for
  the whole loaded store in each frame.
- A change under the tail (a move, a merge, a late correction)
  projects the part between two clean cuts, with no kept state.
- A history page costs its own rows; the index finds the cut.
- A rebuild is the one pass over the session, as today.

The units measure it (`make -C koa measure`, and the stage's time in
each flush under `--metrics`) on a copy of a real large session.
Budget, on copied real sessions with a scripted turn: a reset's
bytes at most 1.2 times today's; a flush that changes no list (a
suffix, open work) p99 at most 0.5 ms; a flush that changes lists
p99 at most 4 ms and at most 8 ms, with any number of topics; the
loop delay inside the budget of docs/dev-koa.md, "Measurement".

The first version projected every scope on each change and missed
this: 1.4 to 4 ms with one scope, 15 to 25 ms with 29 and 73
topics, and a reset of 1.99 times with 29 topics. So the stage
skips the projection when a flush touches only open work, which
makes no row; projects only the scopes whose membership signature
changed; keeps each encoded row while its sources' revisions hold;
and a run names each final item by a ref. Equal rows of several
lists were only 0.1% of a reset, so no pool exists.
The stage's `verify` mode runs the plain projection beside these
and fails on a difference; the parity check turns it on.

With these (3b-1, in shadow) the resets are 0.18 to 0.88 times
today's. Three misses remained after 3b-1; 3b-2 closed them, and every
budget holds on the ten copied sessions. A flush that
changes no list costs up to 1.5 ms with 73 topics: such a flush
must cost in proportion to the change, so only the scopes of the
turn's topics have a work entry, and no pass visits every scope. A
wide item at the tail projects every scope, up to 27 ms with 73
topics: an append changes each list only at its tail, so each scope
projects only from its last message row below the change, with the
index's filing. One session with one scope has a p99 of 4.07 ms,
which the same tail rule covers.

## The stage

The host's pipeline gets one new stage behind the transcript. The
transcript keeps its items, seals, index and windows, and its item
records (`reset`, `item`, `patch`) become internal. The stage is
the page's store and projection, moved: it takes those records and
the state's facts (topics, merges, the first topic, the turn, the
queue, the `!` commands, the cwd) and makes the row records.

This is the least change that keeps the reference:

- `store.ts`, `project` and `steps.ts` move from `koa/page/` to host
  modules with no change of a rule. `koa/runs.ts` stays.
- The tests that feed item records to the page keep their records.
  The test harness sends them through the stage, as the fixtures
  already go through `koa/testdata/single-topic.ts`. So
  `koa/koa-dom.test.ts` and the visual scenarios stay the oracle.

`WireItem`, `Work`, `Digest` and `Patch` stay as the host's internal
types and leave the page.

## The schema

koa is a `ko:app`: the page imports the server functions' own
types, and `koapp check` proves that every signature is JSON
(docs/design-node-app.md, "The static checks"). ko itself is
types-first: `ko_wire` derives `JsonSchema`, `ko api-schema` writes
`share/ko/openapi.json`, `make schemas` generates
`webview/ko-api.d.ts` (openapi-typescript) and
`app/scripts/gen-ko-model.py` generates the app's Swift types.

Options for koa:

1. **Types-first, generated by koapp (recommended).** A new command
   `koapp schema` writes an OpenAPI 3.1 document from the server
   project that `koapp check` already builds: one path for each
   export on the wire of docs/design-node-app.md ("The wire"), and
   one component for each named type. The walker reads the types
   through the checker that `webview/app/build.ts` uses. It accepts
   what `Json` accepts. A union of objects that share one property
   with distinct literal values is a `oneOf` with that
   discriminator; another union is an `anyOf`. No new
   dependency. Cost: about 350 lines and their tests in
   `webview/app/`. Risk: the checker is TypeScript 7's unstable API;
   the unit starts with a spike that names an alias, a literal and
   an optional property.
2. **`ts-json-schema-generator`.** A new dev dependency in
   `scripts/openapi/`, with about seven packages, on TypeScript 5.
   It must read koa's types with a second compiler version, and it
   needs wrapper types for the functions. Cost: one dependency, 80
   lines of glue. This is the fallback when the spike of option 1
   fails.
3. **Schema-first with TypeBox.** `typebox` is already koa's
   dependency. The wire types become schema values, and the TS types
   come from `Static`. No generator for TS and a possible check of
   requests at run time. Cost: every wire type is written again in
   a form that is harder to read, and the row types are the largest.
4. **A hand-written OpenAPI file** with openapi-typescript for the
   page. No new dependency, but about 1500 lines of JSON to keep
   by hand, and the page loses the types of the functions.

With option 1 the TS types stay the one source, as the Rust types
are for ko. The page needs no generated TS. The document is
`koa/openapi.json`, committed; koa's lint fails when it differs.
`app/scripts/gen-ko-model.py` gets the roots and the output name as
arguments and writes the phone's types on `ios-native`.

Wire rule: every union of objects that stays on the wire after unit
5 is a tagged union on `type` or `kind`, because the Swift
generator refuses an `anyOf` of objects among its roots. Unit 1
tags the two requests of today that are not: the answer of `dialog`
and the request of `editorPath`. The types that leave the wire
(`Patch`, the items) stay as they are. `RunSummary` of
`koa/page/transcript/rows.ts` gets its tag when it reaches the wire
in unit 3. `State` is split on `view.type`, a nested tag, and stays
as it is: the phone decodes `state` by hand until its own unit, and
a tag comes then if that unit wants the type generated.

The hash of `hello` is its field `schema`. `koapp schema` writes it
as the document's `info.version`: the SHA-256, in hex, of the
document's `paths` and `components` as it writes them. The host
imports `koa/openapi.json` as JSON and reads that field; the Swift
generator writes the same value as a constant.

The walker reaches only the types of the signatures. The data of an
`RpcError` (`Refusal`) is in no signature, so unit 1 leaves it out.
Unit 3 adds it for the phone: an exported type of a server module
is a component.

## The phone

@ios reported (branch `ios-native`, 08c0b4b29, files under
`ios/App/Koa/`):

- **Composition, about 1.5k to 2k lines.** `KoaTopicProjection.swift`
  (191 lines, a copy of the segment rules of `koa/runs.ts`),
  `KoaWork.swift` (383, runs, tails, the spans), `KoaRows.swift`
  (782, items to rows, the run merge, the line), `KoaInbox.swift`
  (57), and parts of `KoaTranscript.swift` (342, the item store,
  revisions, patches, retopic, history) and `KoaReading.swift`.
  `KoaRecords.swift` (823) is the hand-written decoder.
- **Transport.** koa's own wire through ko_client's pane-webview
  proxy: the calls, the `events` stream with the cursor, `items`,
  `runs` and the byte calls. It stays.
- **Differences.** None is confirmed open. Not compared with the
  page: which tool output and details show (the phone opens tool
  details and a running bash by default, its own choice), notice
  visibility, digest rows, job and agent steps, the merged run's
  time. The top-level session asks the user for the concrete case
  of the wrong tool output.
- **Client state.** Folds, the selection, the view stack, the
  scroll anchor, the line's anchor, the Inbox visit, drafts. This
  is the list of "Stays in the client".
- **Types.** It wants a committed generated Swift file, made by a
  make target and compared by lint, with no SwiftPM plugin, no new
  package and no schema library at run time; closed sets as enums
  with payloads. Option 1 below gives this.
- **Needs.** Stable keys; Markdown source with the source ranges
  of answer options (the annotations of a `text` row); pixel sizes
  of images (on `ImageRef` and `Attachment` today); deltas, a resume
  cursor and an explicit reset; paging by topic; an explicit kind
  for each row; cut texts with their byte count (`Text.cut`); the
  turn's state apart from the rows (`state` and `work`). No height
  hints and no offline cache. Its one request that the model
  answers in another way is a revision for each row ("Scopes and
  the feed").

What it deletes: the composition above and `KoaRecords.swift`.

What it consumes: the generated types; the feed's lists and
threads; `rows` for history; `runs` for details. It writes the
client rules again: the range replace, the text suffix, the line's
choice of `split` and the Inbox's choice. Unit 3 writes test
vectors (`koa/testdata/rows-vectors.json`: feed records and the
lists that they make), and the phone's tests replay them. Its
choice to open tool details by default stays a look of the phone;
which parts a step has comes from the host.

**Releases.** The phone speaks koa's wire with no version gate. A
koa release that holds a wire change breaks the current phone
build until the phone adopts it. The wire changes are: unit 1 (the
tags on the answer of `dialog` and the request of `editorPath`),
unit 2 (the answer of `runs` `details`) and unit 5 (the item feed,
`items` and the old cursor go). Unit 3 only adds. The phone's one
unit starts when unit 3 is on `main` and adopts the wire of unit 5;
unit 5 lands when the phone's unit is ready to merge. Between unit
1 and that point a released koa and the current phone build do not
work together. koa is released as usual in that time (user
decision); the phone on `ios-native` is not released, and it is
rebuilt at its own unit. From unit 1 the phone's unit can read the
hash of `hello`.

## Units

Each lands on `main` by itself and changes nothing that the user
sees in the page. Each is a koa unit (docs/dev-koa.md), except unit
1's parts in `webview/app/` and `app/scripts/`.

1. **The schema.** `koapp schema`, `koa/openapi.json` with its lint,
   the tags on the untagged unions, the schema's hash in `hello`,
   the generator's arguments.
   Tests: the walker's cases in `webview/app/`; the app's
   `KoSchemaTests` still passes. No behaviour changes.
2. **Steps from the host.** `steps.ts` moves to `koa/steps.ts`, a
   shared module that makes a `Step` from an item. `details`
   answers with steps, a digest's ref with one notice step, after
   `shownInTopic` of the request's topic. The page renders from
   `Step`; for work that is not sealed it makes the steps from its
   own items with the same function, and the chip stays as it is
   (the `work` record comes in unit 3). The page's find and copy
   read segments of a `Step` through one function that the host's
   `find` and `copy` also use. The item feed stays. Tests:
   the existing DOM and visual tests of runs, lazy runs and the
   chip pass with no new reference.
3. **The stage, in shadow,** in three units, each with no change
   in the page:
   - **3a.** The store and `project` move to shared host modules
     (`koa/row-store.ts`, `koa/rows.ts`) that the page imports. The
     row wire types, the encoder from a projection to wire rows
     with its tests, and `Refusal` as a component.
   - **3b.** The stage (`koa/row-stage.ts`), the row feed as a
     second stream `feed` beside `events`, the `rows` call, the
     threads, the `work` record, the parity check, the vectors and
     the measurement. A reconnect with another version gets a
     reset.
   Unit 3c is dropped: the place of a send is a client rule in
   unit 4, and a reconnect with another version gets a reset.
4. **The page shows the host's rows.** The page's store holds row
   lists; the engine, the renderers, find, copy, the history and the
   Inbox read them; the local row, the line and the thread choice
   become the client rules above. The test harness gets the stage.
   The tests that read the page's item store by name
   (`transcript.store.items`, about 170 places) get a mechanical
   rename to the harness's store; that is the unit's test update,
   and its time box applies.

   Unit 4 fixes two faults of today's page, as an intended visible
   change (user decision). Both come from the page's filing over
   its own loaded items, and both go because the host's rows take
   their filing from the index, which knows every item:
   - *The Inbox load.* The Inbox's answer puts old rows with no
     context into the page's one store. An old post of a topic can
     then make later work belong to that topic too, so a run row
     shows in a topic only on a client that opened the Inbox.
   - *Filing under the page's base.* A topic's page does not hold
     the item of another topic that closes a segment, so a run can
     hold work that belongs to the other topic, such as an unscoped
     steer that the other topic's post closed.

   The test oracle is the parity check's two conditions: a list of
   the page model may differ from the host's rows only if its list
   before the Inbox load equals them, or if its own store projected
   with the index's filing gives them. A DOM test or a visual
   reference changes only for these two cases; every other
   expectation stays as it is.
5. **The item wire goes.** The item records of `events`, `items`,
   the context rows and the page's item types are deleted. A job's
   view stays on `events`, for the page and for the phone, so
   `events` keeps its job records and its `state` and `unread`
   records, with the job's cursor. The parity
   check goes with the page's projection; the test that pages join
   without a new projection stays as a host test. The manager
   writes docs/design-koa.md ("Transcript model", "Runs, Markdown
   and rendering", "Windowing, scrolling, find and copy", "The
   page", "Limits") and docs/dev-koa.md, and this plan is deleted.
   It lands when the phone's unit is ready ("The phone",
   "Releases").
6. **The phone**, on `ios-native`, by its own agents, beside unit 4.
   It is not a part of koa's verification.

The shortest path from unit 3 to the page on the host's rows:

- Unit 4 has one implementer for the page (`koa/page/`) and, in a
  second worktree at the same time, one for the test harness: the
  fakes and the DOM harness give the page the `feed` stream and
  `rows` from the stage over their item fixtures, and the tests
  that read `transcript.store.items` read the harness's store. The
  harness lands first, in shadow, because it changes no product
  code; the page switch then lands on it.
- The phone's unit starts when 3b-2 is on `main`, beside unit 4:
  the feed, `rows` and the vectors are on `main` in shadow from
  then. A wire change of unit 4 reaches it through the schema's
  hash and the generated types.
- The copied real sessions run once, before unit 4 lands. Unit 4
  adds no parity mode in the page.
- Unit 5 only deletes. It waits for the phone and blocks nothing.

The planner stays as the advisor of all units.

### The two briefs of unit 4

Both start when 3b-2 is on `main`, each in its own worktree. No
file belongs to both. The harness lands first.

**4-harness** owns `koa/koa-dom.test.ts`, `koa/koa-replay.test.ts`,
`koa/koa-feed-fixture.ts`, `koa/testdata/` and `koa/visual/`, and
the new `koa/testdata/row-harness.ts`. It changes no product file.

- `row-harness.ts` holds, for one test page, a transcript with its
  stage (`koa/koa-transcript.ts`, `koa/row-stage.ts`), an item
  store (`koa/row-store.ts`) and the reference projection
  (`project` of `koa/rows.ts`). It takes the item records and the
  `items` answers that the tests and scenarios give today and
  returns the row records, the `rows` answers (`page` and `top`)
  and the `runs` answers. The fixtures stay item fixtures.
- The place where the DOM test wraps the page's `apply`, and the
  streams and calls of `koa/testdata/replay.ts`, go through it. A
  flag `rows`, off in this unit, chooses what the page gets: the
  item records as today, or the row records.
- The tests that read the page's item store or its projection
  (`transcript.store.items`, `.store.epoch`, `.view.rows`,
  `.view.items`, `.view.index`, `.view.owners`, `.view.messages`,
  `.view.work`: about 190 places) read the harness's store and
  reference projection. A DOM assertion stays as it is.
- Check: the whole koa suite passes with the flag off; a test of
  the harness alone replays `koa/testdata/rows-vectors.json`.

**4-page** owns `koa/page/`, `koa/row-client.ts`, `koa/row-wire.ts`
and the host files of the feed (`koa/koa-events.ts`,
`koa/koa-main.ts`, `koa/koa-api.ts`) where the switch needs them.
It also owns the unit tests of the page's modules, which follow
their functions: `koa/koa-page.test.ts`, `koa/koa-scroll.test.ts`,
`koa/koa-unread.test.ts`, and `koa/koa-rows-parity.test.ts`, whose
reference imports the item history of
`koa/page/transcript-history.ts`: that code moves beside the
parity test, with the reference, until unit 5 deletes both. It
edits no file of the harness until the harness is on `main`; then it
rebases, turns the flag on, and deletes the flag and the item path
of the harness in the same unit.

- `koa/page/transcript/engine.ts` holds a `RowModel`
  (`koa/row-client.ts`) in place of the item store and `project`;
  its view is made from the lists, the threads, the work entry and
  the live value. The renderers (`row-run.ts`, `row-text.ts`,
  `row-plain.ts`), `find.ts`, `copy.ts`, `mark.ts`, `unread.ts`
  read wire rows and `Step`.
- `koa/page/transcript-history.ts` and the history part of
  `koa/page/page.ts` use `rows` (`page`, and `top` for a stale
  scope that the page shows or holds) with the pending rule of the
  reducer. The Inbox reads the threads.
- Client rules, in the page: the local row and its place ("The
  place of a send"), the warnings, the line and its choice of
  `split`, the thread choice by the pending reads.
- The page keeps `events` for `state`, `unread` and the job and
  child views' records that are not rows; the item records of the
  root and of a child are no longer read.
- Check: `docs/dev-koa.md`, with the flag on; the copied real
  sessions once, the 12-18 copy included, which the last run of
  3b-2 did not finish; the visual references change only for the
  two filing faults.


Unit 3 adds `koa/koa-rows-parity.test.ts`. It runs two models side
by side in Node and compares the rows of every scope after each
step: the key, the kind, the seq, the content, a run's summary and
parts.

- The reference: the page's store, history cursors and `project`,
  driven by the item feed and `items`.
- The subject: the client reducer (the range replace and the text
  suffix), driven by the row feed and `rows`.

Inputs: every scenario of `koa/testdata/scenarios/`; the program
fixtures with the scripted model, record by record; random edit
sequences, as `koa/testdata/reference-window.ts` does; and, under
`KOA_PARITY_SESSIONS=DIR`, copied real sessions, with a rebuild, a
reset and history to the start of every topic. The real sessions
do not run in CI. The manager runs them before unit 4 starts and
again before unit 5 deletes the reference, and reports the count of
compared rows and each difference.

### The brief of unit 5

One koa unit, small track with one correctness reviewer. It only
deletes; a behaviour change is a fault. It starts when the phone's
unit reads the row feed, and it is a wire change: the schema's hash
moves, and the phone regenerates its types in the same step.

Delete:

- The item records of the root's and a child's `events` stream
  (`reset`, `item`, `patch` with items, the item cursor) in
  `koa/koa-events.ts`, `koa/koa-feed.ts`, `koa/koa-transcript.ts`
  and `koa/koa-main.ts`, with their types in `koa/koa-records.ts`.
  `events` keeps `hello`, `state`, `unread`, `view_gone` and a
  job's records with its cursor.
- The `items` call (`koa/koa-api.ts`, `koa/koa-main.ts`,
  `koa/koa-view.ts`) and the context rows of its answer.
- The parity check: `koa/koa-rows-parity.test.ts`, the item
  history beside it, and the conditions I, F and T.
- What only the parity reference or the item path used: exports of
  `koa/row-store.ts`, `koa/rows.ts`, `koa/runs.ts` and
  `koa/page/transcript-history.ts` with no caller left, and the
  item answers in `koa/testdata/scenario.ts` and
  `koa/testdata/replay.ts`.

Keep: `project`, the store and the filing as host modules (the
stage reads them); `koa/testdata/row-harness.ts` and the item
fixtures behind it; `koa/testdata/rows-vectors.json` (the phone
replays it); the stage's `verify` oracle and its tests.

Check:

- No file of `koa/page/` imports `koa/rows.ts`, `koa/runs.ts` or
  `koa/row-store.ts` for more than a key or a type. The helpers
  that the page still uses (`runFold`, `runKey`, `refKey`,
  `replyKey`, `userKey`, `keyForSend`, `sourceKey`, `decoration`)
  move to `koa/row-wire.ts`, so the page's bundle holds no
  projection. Compare the bundle's size before and after.
- `koa/scripts/measure-feed.ts` loses its item-reset baseline; the
  reset budget becomes the absolute bytes of the copied sessions
  at unit 4.
- A page of history still joins the list with no new projection
  in the client: one host test, from the parity check's cases.
- The regression cases that failed first in unit 3 and unit 4
  stay as stage or reducer tests when the parity file goes.
- The checks of docs/dev-koa.md, the visual stage once; no
  reference changes.
- `scripts/release.sh koa`: whether the removed call needs a minor
  bump.
- `ReaderAnchorLive` failed once under load in unit 4 (the line
  was not shown while a reply mounted). One look at its wait, as
  the rule for a flaky test says; no rerun.

The manager writes docs/design-koa.md and docs/dev-koa.md from
this plan and deletes the plan.


The user decided these. None is open.

1. **The schema's source** is the TS types: `koapp schema`, with no
   new dependency. `ts-json-schema-generator` comes only if the
   spike of unit 1 fails, and then the top-level session asks the
   user for the dependency.
2. **The root feed carries every topic's rows.** One stream for each
   shown topic was rejected: a topic switch would wait for a
   request.
3. **A send's place belongs to one client,** as today ("The place of
   a send"). A place that the host keeps for the epoch for every
   client was rejected, because it changes what another client and
   a reload show.
   The client keeps the place alone. The user accepted the one
   difference while a send waits: sealed work that joins a run
   above the local send grows that row above it ("The place of a
   send").
4. **The "new messages" line keeps its place** when a turn's only
   work is its tail: the run row carries `split` ("Rows"). This
   follows from the rule that the page does not change.
5. **koa is released as usual during the work.** The phone is
   rebuilt at its own unit.
6. **Version skew of the phone.** `hello` carries the schema's hash,
   and the phone refuses another hash with an "update Kido" screen.
   Decoding an unknown kind as an unsupported row was rejected,
   because it hides a fault.
7. **Unit 4 fixes the two filing faults of the page** (the Inbox
   load, and the filing under the page's base) as a side effect of
   the host's rows. This is the one intended visible change of the
   work.

## Follow-up items, not in this work

- A replay ring for the row feed, so a reconnect after a short gap
  gets the missed records and not a reset. A reset is at most 0.82
  times today's on the copied sessions; the phone on a slow link is
  the reason to add the ring.
- The exact place of a send while it waits, through a list for one
  subscriber on the host ("The place of a send").
- Content that the host's `Step` does not carry and the phone
  showed: the cut bytes of a notify, and a tool part that is
  pending against one that did not run when both are empty. The
  host's `Step` is the authority; a visible difference gets a
  decision.
- Incremental facts (3b-2's open item): the stage updates the
  facts of only the items that changed, instead of computing them
  again. Deferred, because the timing budgets hold without it.

- The host trusts the shape of a request, because the page's types
  prove it. The phone's requests have no such proof.
- A topic with no row in the window opens empty and then fills, as
  today.
