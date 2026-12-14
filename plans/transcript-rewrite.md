# koa: the page transcript, written again

Status: approved design. The user decided every item marked **[U]** on
2026-12-14 ("Decisions"); one question stays open there. No code exists. The
base is `aef28c81d`. The work lands on the branch `transcript-rewrite` and
merges into `main` whole, after its closing demo.

## The request

The page transcript breaks too often: the scroll jumps on all topics while
records arrive, groups are wrong, and a view switch is slow in a big session.
The user wants it written again from nothing, much simpler. The host side and
the feed wire stay: the phone decodes the feed, so a wire change costs a
coordinated iOS change. This plan changes no record, no route and no host
behaviour.

## Why it breaks today

1. **The DOM row is a feed item, but the thing on the screen is not.** A run
   spans items and lives in the slot of one "owner" item; the others keep empty
   slots (`reconcileRuns`, `rescue`). A group's name, its reply field and the
   "new messages" line live inside a message's row, with sub-addresses
   (`RowId`, `unitRows`, `unitView`, `rowOf`). Windowing must mount "groups of
   items" together (`groupsAfter`), and an item's height is zero or a whole
   run.
2. **A projection change throws everything away.** `refreshItems` in
   `koa/page/page.ts` clears the order, every measured height and the position
   table, and marks every row dirty. On all topics `accept` calls it for every
   new row and every filing change. Measured heights become estimates, so the
   anchor moves; the cost is O(all rows) for each record. A selection switch
   and a history page pay the same.
3. **Four incremental caches, each with its own invalidation**: the filing
   (`filingCache`), run ownership (`owners`, `invalidateRuns`), the projection
   with its side tables (`topicGroups`, `groupTitles`, `groupReplies`,
   `groupMembers`, `sharedRows`, `projectionBreaks`) and the position table
   (`patched`, `refreshTable`, `appendRow`). A live record and a rebuild take
   different paths through them.
4. **Positions come from the DOM.** `measure()` reads a rectangle for each
   mounted row and each sub-row, and answers a lookup with four cases (mounted,
   unmounted, unloaded, removed). The table of estimates and the DOM can
   disagree in the same frame.
5. **The scroll state machine also owns what is not scroll**: the unread
   ledger, the "new messages" line, the pending sends and the saved positions
   (`koa/page/scroll.ts`, 365 lines of up to 1,300 characters).
6. **About 50 module-level mutable collections and flags** in the transcript
   part of `koa/page/page.ts` (`dirty`, `stale`, `extentDirty`, `patched`,
   `windowDirty`, `revealDirty`, `resetting`, `growing`, `measuredHolds`,
   `animating`, `rhythmPending`, `textBirths`, …). A frame is correct only when
   each of them was set by each path.

## 1. Behaviour inventory

Each line: the behaviour; its cost today; the recommendation. KEEP means the
user sees no change. **[U]** is the user's decision.

### Rendering

- A user message is a band; prose is Markdown; a notice wraps, with "Show N
  more lines" over three lines. Cost: `renderItem` builds every part of an item
  in one function. KEEP; one renderer for each row kind.
- Markdown blocks are memoized; an append lexes only the tail
  (`koa/page/markdown.ts`). Cost: self-contained. KEEP as it is.
- Escaped model HTML, permitted links, agent names as view links, path links,
  message times, a `!` command's end time or elapsed time. KEEP.
- Long code fences fold; an opened fence stays open while mounted. KEEP; the
  fold state is keyed by the row key.
- The rhythm: the space between two rows depends on both (compact between two
  lines, block otherwise, "ending" on the last run). Cost: `rhythm()` walks the
  DOM and writes `data-rhythm`, then heights are measured again. SIMPLIFY: a
  pure `gap(above, below)` in the layout; no DOM pass.
- A row is sized once, at insertion; koa marks each later change. Cost: the
  rule is right, the bookkeeping (`dirtyExtent` walks to the item row) is not.
  KEEP the rule; a row marks itself.

### Runs and steps

- A run groups consecutive thinking, output, tool, agent and job steps; a
  notice joins but does not open one; empty text does not split. Cost:
  `koa/runs.ts` owners cache and `invalidateRuns`, slots and `rescue` in the
  page. KEEP the rule; a run is one row, built in the projection. The cache and
  the slots go.
- The run line: dots and duration while live, "Worked for", error colour, "·
  aborted", the names summary in the title. KEEP.
- A fold toggle holds its header at the same screen position. KEEP; it is the
  reader's anchor on that row.
- Step detail (arguments, results, diffs, images on open, previews). Cost:
  `koa/page/steps.ts` and about 380 lines of the page; correct and local. KEEP,
  moved as it is.
- One work row for each turn: the work after the last post joins the run before
  the post; a turn with only such a tail shows a chevron on the post. Cost
  today: `tailFrom`, `folded`, `trailingRun`, `setTrailingOpen`, special cases
  in five functions. KEEP; in the new model the tail's steps are members of one
  run row, and the tail-only run is a row that the projection leaves out while
  it is closed and has no error.
- The second clock ticks live runs. KEEP; it updates mounted live run rows
  only.
- Fold state is lost at a reset. Row keys no longer depend on the loaded range,
  so folds can survive a reset of the same epoch at no cost. SIMPLIFY (a gain;
  no decision needed).

### Streaming and the reveal

- Records update the model at once; a frame renders each changed row once; a
  hidden page renders on a timer. KEEP.
- New text shows by complete units only (a line that later text cannot change),
  and the tail never shrinks. Cost: `show`, `revealStep`, `koa/page/reveal.ts`.
  KEEP: it is what keeps a follower's text from moving.
- **[U]** The reveal is paced (at most 0.4 of the view in one step, a 1.5 s
  wait) and each new block grows with a 220 ms animation, measured on every
  frame. Cost: `armCap`, `growing`, `measuredHolds`, `animating`, a timer;
  about 90 lines and a per-frame measure. Decided: DROP the pacing and
  the grow; a complete unit shows in the frame in which it is complete.
- The working dots stay one attached node that moves between the ending row,
  the run line and live steps (`reconcileWorking`, `Spot`). Cost: 45 lines of
  node moves, each marks heights. SIMPLIFY: the dots are a CSS mark of the row
  that has them; every dots animation takes its phase from one origin
  (`animation-delay` from the turn's start), so a move shows no restart. The
  designer confirms the look.
- The transcript always ends in one ending row, so a turn's start and end
  change no height. KEEP; `ending` is a row kind, absent when the last row is a
  run.

### Scroll, follow, landing and Latest

- Two modes, following and reader; only the user changes the mode (scroll up,
  scroll down to within 2 px, input at the end). KEEP.
- A follower without focus becomes a reader at the first growth. KEEP (the
  user's rule; two lines).
- A reader holds its anchor through every layout change. Cost today: the anchor
  is a DOM rectangle, and estimates replace measurements (cause 2). KEEP; by
  construction ("Architecture").
- A landing writes its target in every frame until settled (start, reset,
  resize, switch, find, send). KEEP, one target type.
- **[U]** The sent turn goes to the top of the view, with an empty room below
  that shrinks as the reply grows; it survives a reload. Cost today: `Room`,
  `inTurn`, `turnTop`, the `removed` lookup. Decided: KEEP. In the new
  layout the room is one derived number. The alternative, "a send follows the
  end", deletes the room, the sent landing and one unread rule.
- **[U]** Latest and the sent turn glide for 150 ms. Cost: glide state in two
  modes, a frame loop, the window follows the glide. Decided: DROP; both
  are one write.
- Elastic overscroll is not input; the page itself never scrolls. KEEP.
- A switch away and back shows the same rows at the same places. KEEP; heights
  and keys survive a projection, so it is exact.
- The Latest row shows for a reader whose end is more than 2 px below, as "↓ N
  new" with unread messages below. KEEP; N is derived from the ledger and the
  layout.

### Unread and the "new messages" line

- Only messages can be unread; own sends never; one flag for each message over
  all screens; it survives a reload (the ledger). Cost: it lives inside the
  scroll machine. KEEP, in its own module.
- **[U]** A message is read when its whole row was in the view of a focused
  page. Cost: a list of rows with visibility for each candidate, fed by an
  `item` event for each changed row. A message taller than the view is read
  only at the bottom. Decided: SIMPLIFY: read when at least min(100 px, the
  message's height) of it is in the view; the message is the box from its
  first row's top to its last row's bottom.
- A focused follower at the bottom reads everything shown; a send reads its
  topic. KEEP.
- The "new messages" line marks the first unread message for the whole visit.
  Cost: a decoration inside a row, part of its height, with anchor translation
  (`heldAnchor`). KEEP; it is a row of its own that an anchor never names.
- The topics list counts unread replies and reports them to the host. KEEP (the
  page shell; reads the ledger).

### History paging

- A window and each older page hold 100 counted messages and whole runs; one
  cursor for all topics and one for each topic; context rows of sparse topic
  pages. Cost: the host and `koa/page/transcript-history.ts`. KEEP both as they
  are.
- Older history loads while the top is near the view and fills a short window
  by itself; a failure stops it until the next scroll; patches for rows of a
  pending page are held. KEEP.
- A page installs as one batch, on a special path. KEEP; every change is a
  batch, so no special path exists.

### Virtualization

- Only rows near the view are mounted; heights of unmounted rows are
  remembered; unseen rows are estimated. KEEP.
- Padding and gap boxes stand for absent rows; several mounted spans; a
  whole-pixel correction below. Cost: `layoutWindow`, `gaps`, `mountedSpans`,
  `extentRemainder`. SIMPLIFY: rows are positioned absolutely from the layout
  table; no box stands for an absent row.
- The live tail, a drag selection and a focused reply field stay mounted. Cost:
  pins as index ranges merged into the window. KEEP; with absolute rows a pin
  is one more mounted row.
- Mount work is bounded to 8 ms a frame. SIMPLIFY: the rows in the view always
  mount in the frame; only the overscan is bounded.
- A width or line-height change invalidates heights. SIMPLIFY: old heights stay
  as estimates until the row is measured again.

### Topics, all topics, reply fields, drafts

- One store of rows; a topic's chat and all topics are projections. KEEP.
- Work is filed into topics by segments (`fileSegments`); the open segment
  shows in every chat. KEEP; shared with the host.
- All topics shows groups: a name before, a reply field after; a stretch with
  no message joins the group before it; a session-wide row stands between
  groups. Cost: the rule is spread over `projectRows`, `placeDecorations`,
  `groupMembers`, `sharedRows`, run breaks and `renderItem`. KEEP the rule; one
  function returns the final row list, names and fields included.
- A click on a group's name shows that topic; a post in another chat is the
  step "post to NAME". KEEP.
- A draft belongs to a target; the fields of one topic share it; only the
  newest group shows it at rest. KEEP.
- Each reply field is a full editor instance, kept through regroups, with a
  case for IME composition. Cost: one editor for each mounted group (`replies`,
  `syncReplies`, `placeDecorations`). **[U]** (with the designer) Decided: SIMPLIFY: a
  field at rest is a static row ("Reply", "Steer" or the draft's text); one
  inline editor exists and moves into the field that takes the focus. A reply
  row is never moved in the DOM, so the IME case goes.
- A send from the bottom composer of all topics makes a topic and the view goes
  there when its first row arrives. **[U]** A queued send switches only if the
  user did nothing since (`newTopicSend` with phases, cancelled by keys,
  clicks, scrolls, focus). Decided: SIMPLIFY: a `started` send switches;
  a `queued` send never does.
- A send from a reply field moves nothing. KEEP.
- A moved message, a merge, an archive change the projection; an emptied topic
  goes to the receiving topic. KEEP; each is a new projection with the same
  keys.
- The working dots on all topics stand in the group that the next work joins.
  KEEP; the projection names the row.
- Queued prompts are rows of the dock. KEEP (not the transcript).

### Views and switching

- A view, session or selection switch shows once: no old rows with new chrome,
  no estimated heights, no interim position. Cost: a frozen clone of the
  document as a cover, three phases (`Transition`, `cover`), and everything
  under it rebuilt. KEEP the result; SIMPLIFY the means: the next view is
  prepared as data and committed in one frame ("Switches"). The cover goes.
- Each view and each selection keeps its position and room; a reader's anchor
  loads its history. KEEP.
- A reload keeps positions, drafts and selections in `history.state`; the
  root's location is in the URL. KEEP (the shell); the anchor's stored form
  changes, with no fallback.
- A reset of the same epoch keeps read state and positions; another epoch
  clears them. KEEP.

### Find

- Find searches the model (step labels and folded detail too), loads older
  history, opens folds, mounts the match and sets the selection. Cost:
  `koa/page/find.ts` and 130 lines of the page, with a cache keyed by item and
  neighbour. KEEP; the search unit is the row, so "only in the chats that show
  it" needs no rule.

### Copy, selection, Cmd-O

- Select All copies every loaded row from the model; a partial selection
  converts the selected DOM to Markdown, without chrome; Cmd-O quotes it in the
  composer (a job view gives it to the prompt palette). KEEP.
- A drag selection keeps its rows mounted. KEEP (a pin).

### Attachments and images

- A thumbnail reserves its box before it loads; a failed image keeps it; closed
  steps make no image elements; previews; a sent message's chips. KEEP.

### Questions

- Reply annotations add question controls to prose and posts; the newest
  annotation of a block wins. Cost: an annotation item rebuilds the projection
  today. KEEP; the store keeps annotations beside the items and marks the one
  row.

### Jobs

- A job and a subagent report are steps of a run, with an `open` link while the
  job runs. KEEP.
- A pending `!` command is a card under the rows, later a feed row. Cost: cards
  are inserted beside the rows (`pendingBash`). SIMPLIFY: a card is a row that
  the projection appends; it goes when the state drops it, as today.
- The job view streams a log under the same scroll owner (`koa/page/job.ts`).
  KEEP the module; its anchor is a byte key.

## 2. Architecture

### One data flow

    records ─► Store ─► project() ─► View (Row[]) ─► Layout (tops)
                                                        │
                    Scroll.place(tops) ◄────────────────┤
                            │                           ▼
                      one scrollTop write        mounted rows (DOM)
                                                        │
                                   measured heights ────┘ (by row key)

Data moves down only. The DOM gives back one fact: the height of a row that the
engine marked. Positions never come from the DOM.

The new code is in `koa/page/transcript/`. The old files stay unchanged until
the unit that replaces them deletes them.

### The store: `transcript/store.ts`

    type Store = {
      epoch: string
      items: Map<number, WireItem>          // canonical, aliases applied
      annotations: Map<number, Map<number, AnnotationsItem>>
      floor: number | undefined             // the reset window's lowest seq
      shape: number                         // counts changes of any item's shape
      changed: Set<number>                  // seqs to render in the next frame
    }
    install(store, rows: readonly WireItem[], aliases): void
    patch(store, record: Patch): 'applied' | 'stale' | 'missing' | 'gap'
    retopic(store, item): void

An item's *shape* is what the projection reads: its kind, topic, `final`,
`stop`, and for each block its type, whether its text is visible, and a post's
topic and state. A text suffix changes no shape. `shape` increments only when a
shape changes; a stream of tokens does not project again. Revision rules, the
reconnect cursor and held patches stay where they are (`transcript-history.ts`,
the `apply` of the page).

### The projection: `transcript/rows.ts`

    type RowKey = string
    type Row =
      | { kind: 'user'; key: RowKey; seq: number }
      | { kind: 'text'; key: RowKey; seq: number; index: number; tail?: RunRef }
      | { kind: 'run'; key: RowKey; steps: readonly Source[] }
      | { kind: 'notice'; key: RowKey; seq: number }
      | { kind: 'bash'; key: RowKey; seq: number }
      | { kind: 'card'; key: RowKey; id: string }
      | { kind: 'title'; key: RowKey; topic: TopicId }
      | { kind: 'reply'; key: RowKey; topic: TopicId; newest: boolean }
      | { kind: 'unread'; key: RowKey }
      | { kind: 'ending'; key: RowKey }
    type View = { rows: readonly Row[]; index: ReadonlyMap<RowKey, number>;
                  ofSeq: ReadonlyMap<number, readonly RowKey[]>; dots?: RowKey }
    function project(input: {
      items: readonly WireItem[]            // sorted by seq
      scope: Scope                          // agent view, all topics or a topic
      topics: TopicsState                   // listed, live, first, names
      covered: number                       // history coverage of this scope
      cards: readonly Bash[]                // pending `!` commands of this chat
      line: number | undefined              // seq under the "new messages" line
      open: (key: RowKey) => boolean        // only for the tail-only run
      working: boolean
    }): View

Rules:

- `project` is pure and total. The page calls it at most once in a frame, and
  only when `store.shape`, the scope, the topics state, the cards, the line or
  `working` changed. No function patches a `View`. So a live record and a
  rebuild give the same rows because only one path exists.
- `koa/runs.ts` keeps the rule that the host shares: `fileSegments`,
  `selectTopicRows`, `placeInTopic`, `shownInTopic`, `countedMessage`.
  `projectRows` returns one labelled list in place of `rows`, `groups` and
  `breaks`: `{ item: T; group: number | undefined }[]` and `groups: { topic:
  TopicId }[]`. `undefined` is a session-wide row. A run boundary, a group's
  name and a reply field all read that one label, so they cannot disagree. The
  host reads only the items.
- Runs are built inside `project`, by one forward walk over the labelled list:
  consecutive step parts with the same label and no boundary part are one `run`
  row; the tail steps of a joined segment are added to the run of that segment.
  A run never crosses a group because the walk cannot see across a label
  change. `RunContext`, `ownersAt`, `runOf`, `runOwner`, `invalidateRuns` and
  `trailingRun` are deleted. The host's "a page does not cut a run" uses the
  same walk through one exported `runStart`.
- Keys name the source, not the place: `u<seq>`, `t<seq>.<block>`,
  `r<seq>.<block>` (the run's first step), `n<seq>`, `c<card id>`, `g<first seq
  of the group>`, `f<first seq of the group>`, `new`, `end`. The same source
  has the same key in every projection. A key occurs once in a `View`.
- The cost is one pass. The budget is 3 ms for 10,000 items; unit 1 measures it
  and the shape counter keeps it off the token path.

### The layout: `transcript/layout.ts`

    type Height = { px: number; exact: boolean }      // exact: measured at this width
    type Layout = { tops: Float64Array; total: number }
    function arrange(view: View, heights: ReadonlyMap<RowKey, Height>,
                     estimate: (row: Row) => number): Layout
    function gap(above: Row, below: Row | undefined): number
    function rowAt(layout: Layout, y: number): number
    function span(layout: Layout, top: number, viewport: number, over: number): [number, number]

- `heights` is one map by row key. It lives as long as the epoch. A new
  projection does not touch it, so a selection switch, a history page and a
  regroup keep every measured height. A width or line-height change sets
  `exact: false` and keeps `px` as the estimate.
- `arrange` is a full prefix sum on each change. 20,000 additions cost less
  than the bookkeeping of a patched table.
- Each mounted row is `position: absolute` at `tops[i]`; `#items` has the
  height `ceil(total)`. A row is its own formatting context, so its height does
  not depend on its neighbours, and the space between rows is `gap`, part of
  the table. The DOM order is the row order, for selection and for the
  accessibility tree.
- The table is the truth for positions. The engine never reads a row's position
  from the DOM; it reads a height, once, for a marked row.

### Scroll: `transcript/scroll.ts`, the one owner

    type Anchor = { key: RowKey; seq: number; offset: number }
    type Target = { at: 'end' } | { at: 'row'; anchor: Anchor; lead: boolean }
                | { at: 'sent' } | { at: 'unread'; otherwise: Target }
    type Mode = { kind: 'following' } | { kind: 'reader'; anchor: Anchor }
              | { kind: 'landing'; target: Target }
    type Scroll = { mode: Mode; sent?: { after: number; epoch: string }; generation: number }
    function input(s: Scroll, e: ScrollInput): Scroll          // user scroll, wheel, Latest, send, navigate, scope, reset, resize
    function place(s: Scroll, g: {
      top: number; viewport: number; lead: number; dock: number
      layout: Layout; view: View
      focused: boolean; settled: boolean; loaded: (seq: number) => boolean
    }): { scroll: Scroll; top: number | undefined; room: number;
          load?: number; latest: boolean }

- `place` is pure over the layout. A reader's position is
  `tops[index(anchor.key)] - anchor.offset`. When the key is gone, the first
  row with a seq at or after `anchor.seq` takes its place. The anchor is
  captured with `rowAt`, skipping `title`, `reply`, `unread` and `ending` rows.
- A follower's position is `total + room - viewport`. The room is `max(0,
  viewport - lead - (total - top of the first row after sent.after))`: derived,
  never stored as pixels.
- The engine writes `scrollTop` in one statement of `transcript/engine.ts`.
  `koa/scripts/lint.py` refuses any other write of `scrollTop`, `scrollTo` or
  `scrollIntoView` in `koa/page/` (the job log's `pre` tail is the one named
  exception).
- Saved positions (one for each scope) and the saved `sent` stay with the
  scroll state, as today. The stored anchor form changes; an old
  `history.state` or URL anchor does not parse and opens at the end.

### Unread: `transcript/unread.ts`

    type Ledger = { epoch: string; cursor: number
                    status: Map<number, { kind: 'user' | 'assistant'; topic?: TopicId; state: 'read' | 'unread' | 'own' }>
                    pending: PendingSend[]
                    line: { type: 'waiting' } | { type: 'at'; seq: number } | { type: 'cleared' } }
    arrive, seen, submit, sendResult, merged, reset, visit   // pure, Ledger -> Ledger
    counts(ledger): Map<TopicId, number>

The store tells the ledger of each counted message once (`arrive`). The frame
tells it which unread messages are read (`seen`), from the layout alone: those
whose box (first row's top to last row's bottom) overlaps the view by at least
min(100 px, its height). It checks only the unread seqs that the `View` shows.
No per-row event exists.

### The engine: `transcript/engine.ts` and the row renderers

State of the engine, all of it: the `Store`, the memoized `View` and its input
key, `heights`, `mounted: Map<RowKey, RowView>`, `folds: Map<string, boolean>`,
the `Scroll`, the `Ledger`, the `marked: Set<RowKey>` to measure, and the
pending frame.

    type RowView = { el: HTMLElement; update(row: Row, ctx: Ctx): void; dispose(): void }
    // transcript/row-text.ts   prose and posts: Markdown memo, reveal, fences, questions
    // transcript/row-run.ts    the run line, steps, folds, the clock
    // transcript/row-plain.ts  user, notice, bash and card, title, reply, unread, ending

A renderer gets `mark()` in its context. It calls it when it changed something
that can change its height. Nothing else marks.

One frame, in this order:

1. Read `scrollTop` and the viewport. Reduce the queued inputs with
   `scroll.input`.
2. If the projection's input key changed: `project`, then `arrange`.
3. Choose the rows to mount: `span` around the place that `place` would give
   with the current table, plus the pins. Unmount the others; mount the missing
   ones; `update` the mounted rows whose seq is in `store.changed`. Insert in
   row order.
4. Measure each marked row (one `getBoundingClientRect`), write `heights`,
   `arrange`.
5. `place`. If the target position shows a row that is not mounted or not
   exact, go to 3; at most three passes. Then write each mounted row's `top`,
   the height of `#items`, the room, and `scrollTop`, once.
6. `unread.seen`, Latest, the location, the history fill, waiters.

Rows in the view always mount in the frame; the overscan (one view each side)
mounts within 8 ms and continues in the next frame.

### History and live updates

Both are `store.install` or `store.patch` followed by a frame. An older page
changes the shape, so the frame projects again; rows above the anchor are new
keys with estimated heights; the reader's position is `tops[anchor] - offset`,
exact, because the anchor row and every row in the view are mounted and
measured in the same frame. The fill rule (top within 80 px, or the rows do not
fill the view) runs at the end of the frame, as today. Find and an anchor
restore ask for pages through `place`'s `load`.

### Switches

A selection switch needs no request. It is one frame: a new scope for
`project`, the saved position for `place`, heights already known. No cover.

A view or session switch needs a state and a reset. The page keeps the old view
as it is, sets it `inert` except the view links, and collects the new state,
the reset and its records in a `pending: { state; store: Store }` that no DOM
reads. When the reset has arrived, the session's life is `ready` or `failed`,
and the saved anchor is loaded or its load failed, the page commits: it applies
the state, swaps the store and runs one frame. `Transition`, `cover()` and the
frozen clone are deleted. The rule "a switch shows once" stays, and `pagehide`
during a switch saves the memory of the view that still shows.

### Why the known failures cannot come back

- **Scroll jumps with live updates on all topics.** Today's cause is cause 2.
  In the new flow a new record cannot remove a measured height (heights are
  keyed by source and survive every projection), and the reader's position is a
  pure function of the table. Unit test: for any sequence of installs and
  patches that keeps the anchor's row, `tops[anchor] - top` is constant. Visual
  check with no capture: a reader in the middle of all topics, a turn streams
  into three groups, the anchor row's y is equal in every frame.
- **Groups split by notices, and the other grouping faults.** One function
  returns the final rows; the names, the fields and the run boundaries read one
  label. Table tests and a seeded generator check: each group has one `title`,
  at least one message and one `reply`; a stretch with no message has no title;
  no run holds steps of two labels; the rows of a topic's chat are a
  subsequence of the feed.
- **Slow switches.** A selection switch costs one `project` and the mount of
  the rows in the view. It does not measure or render the rest. A live record
  on all topics updates the rows whose keys changed. Budgets, measured with
  `koa --metrics` on a generated session of 20,000 items: a selection switch
  under 50 ms, a live record under 4 ms, both independent of the session's size
  beyond the one pass.

### Risks

- Absolute rows must give the same pixels as today's flow with collapsed
  margins. The 358 visual references check it; `gap` is the one place to
  correct.
- The prepare-and-commit switch must block input as the cover did.
- The reveal reads line boxes inside one row; it is unchanged, but it is the
  part with the most rules.

## 3. Size

Today the transcript is about 2,750 lines and 210 KB: about 1,760 lines (128
KB) of `koa/page/page.ts` and all of `scroll.ts`, `extent.ts`, `find.ts`,
`steps.ts`, `reveal.ts`, `markdown.ts`, `transcript-history.ts` and
`koa/runs.ts`. Lines there reach 1,500 characters, so bytes are the honest
measure.

Target: at most 135 KB, in at most 2,300 lines of at most 160 columns; 120 KB
with the recommended drops. `koa/page/page.ts` keeps the shell (state,
composer, dock, sessions, topics widget, sends): about 1,300 lines.

Budgets in KB: `store.ts` 6, `rows.ts` 7, `koa/runs.ts` 9, `layout.ts` 3,
`scroll.ts` 9, `unread.ts` 6, `engine.ts` 10, `row-text.ts` 12, `row-run.ts`
24, `row-plain.ts` 10, `find.ts` 10, `copy.ts` 6; steps, Markdown, reveal and
`transcript-history.ts` 29, as today.

Deleted with no successor: `refreshItems`, `topicSelection`'s side tables,
`placeDecorations`, `unitRows`, `unitView`, `rowOf`, `measure` and its
`Lookup`, `heldAnchor`, `reconcileRuns`, `rescue`, slots, `reconcileWorking`,
`groupsAfter`, `refreshTable`, `appendRow`, `extentRemainder`, `layoutWindow`,
the gap boxes, `rhythm`, `changedItem` and the `item` scroll event, `cover` and
`Transition`, `koa/page/extent.ts`, the owners cache of `koa/runs.ts`, and
about 40 of the 50 module-level collections.

The size is not the main gain. The gain is one path for each fact: one
projection, one table of positions, one scroll write, one marker of heights.

## 4. Units

All units are koa units (`docs/dev-koa.md`). Each has one manager; this plan's
author stays as the advisor. Units 3 to 6 leave named tests red on the branch;
each unit's report lists them. Nothing merges into `main` before unit 7.

0. **The oracle.** No product change. (a) `koa/koa-dom.test.ts` and
   `koa/visual/driver.ts` reach rows only through a few helpers (`rowOf(seq)`,
   `textOf(seq, block)`, `runAt(seq)`, `titleOf`, `replyOf`), so the later
   units change the helpers, not 354 tests. (b) Three tests that fail on the
   base and that the report quotes: the anchor check on all topics with live
   records (`koa/testdata/follow-monitor.ts`), the grouping cases that the user
   names, and the generated 20,000-item scenario with its metrics. Check: `make
   -C koa check`; the three fail as stated.
1. **The pure core.** `store.ts`, `rows.ts`, `layout.ts`, the labelled
   `projectRows`. Tests in `koa/koa-rows.test.ts`: the invariants above, the
   grouping cases of unit 0, the `koa/testdata/trailing.ts` cases, the 3 ms
   budget. The page does not use them yet. Check: `make -C koa check`.
2. **Scroll and unread.** `transcript/scroll.ts`, `transcript/unread.ts`.
   `koa/koa-scroll.test.ts` is written again against the new functions; its 80
   test names are the checklist, one test for each rule of "The scroll
   contract". Check: `make -C koa check`.
3. **The engine, one chat.** `engine.ts` and the three renderers;
   `koa/page/page.ts` uses them for an agent view and a topic's chat; the old
   transcript code, `extent.ts` and the old `scroll.ts` are deleted in this
   unit. In scope: rows, runs, steps, live records, windowing, follow, reader,
   landings, the sent turn, Latest, unread, history paging, `!` cards, images,
   questions, the ending row. Red until later: all topics, the cover tests,
   find, copy, the reveal's pacing. Check: the DOM tests of the scope and the
   visual fixtures `Transcript`, `MockupStates`, `WorkedRun`, `EndingRow`,
   `BangTail`, `Topics`, without `RECORD`.
4. **All topics.** Groups, names, the reply fields and the inline editor,
   drafts by target, the "new messages" line, the new-topic send, moves,
   merges, archives. Check: the DOM tests of topics; `AllTopics`,
   `TopicMessages`, `TopicsWidget`, `TopicOrder`; the anchor test of unit 0
   passes.
5. **Switches and memory.** Prepare and commit, the job view on the new scroll
   functions, `history.state`, the URL location, resets of the same and of
   another epoch. Check: the DOM tests of views, sessions, reload and restore;
   the 20,000-item budgets pass.
6. **Find, copy and streaming.** `find.ts`, `copy.ts`, Cmd-O, the selection
   pin; the reveal and the dots as decided. Check: their DOM tests;
   `RevealTail`, `ThinkingCaret`, `Dots`, `RunStepsTransitions`,
   `BandComposer`.
7. **Closing.** The lint rule for the one scroll write; `make -C koa verify`
   green; the visual references recorded once, only for the decided
   differences, each listed; the sections "Transcript model" to "Windowing,
   scrolling, find and copy" and "The page" of `docs/design-koa.md` written
   again to match, and this plan deleted; the closing demo on a real big
   session; then the merge.

### Tests

- **The behaviour oracle** is `koa/koa-dom.test.ts`. Its assertions do not
  change, except for a behaviour that the user drops; such a test is deleted
  with the decision named in the commit.
- **The look oracle** is `koa/visual/__Snapshots__/`. A unit runs its named
  fixtures without `RECORD`; a difference is a fault until unit 7 lists it as
  decided.
- **Written again**: `koa/koa-scroll.test.ts` (new functions, same rules) and
  the parts of `koa/koa-page.test.ts` that test deleted functions
  (`invalidateRuns`, `runOwner`, `windowOf`, `rowKey`, `estimateExtent`). Its
  `fileSegments`, `selectTopicRows` and projection tables stay.
- **Unchanged, as proof that the wire did not move**:
  `koa/koa-transcript.test.ts`, `koa/koa-program-topics.test.ts` and the other
  host suites.
- **New**: `koa/koa-rows.test.ts` (pure), and two visual checks with no
  capture: the anchor under live records on all topics, and the switch budgets
  on the generated session.
- No new dependency: the generator is a seeded loop in the test.

## 5. Decisions

The user decided these on 2026-12-14. The inventory's **[U]** lines give the
cost and the form of each.

1. **The reveal.** The pacing (0.4 of the view, 1.5 s) and the 220 ms grow
   animation go. A complete unit shows in the frame in which it is complete.
2. **Glides.** Latest and the sent turn are one write, with no glide.
3. **Read rule.** A message is read when at least min(100 px, the message's
   height) of it is in the view of a focused, visible page. It is not its
   start alone and not its whole row. A focused follower at the bottom still
   reads everything shown.
4. **A queued new-topic send** never switches the view. A `started` send
   switches.
5. **Reply fields.** A field at rest is a static row. One inline editor exists
   and moves into the field that takes the focus. The designer checks the rest
   state.
6. **The sent turn** stays at the top with its room.
7. **Line width.** The new modules have a limit of 160 columns, which
   `koa/scripts/lint.py` checks.
8. **The time box.** Units 0 and 2 are exempt from the 15-minute limit on
   test updates.
9. **Folds.** An opened run stays open over a reset of the same epoch.

### Open

- **Reproductions.** Which sessions or steps show the grouping errors and the
  scroll jumps? Unit 0 pins them as failing tests. Until the user names them,
  unit 0 pins the cases that the causes above predict.
