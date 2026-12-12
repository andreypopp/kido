# koa topics

koa units (`docs/dev-koa.md`) that land on `main` one by one
(section 8). The mechanism is the user's
(`app/design/koa2/NOTES.md`, "Topics come back, simpler"). The UI is
the designer's (`~/Workspace/kido-design/app/design/topics/NOTES.md`
with `topics.tsx`; the user approved the look). The
removed feature is `7a1fb35bd^`; this plan names what to take from
it. All line numbers are of `048b797be`.

Differences from the removed feature, which decide the design:

- A topic is an id, not a name: the user makes a topic before it has
  a name, and two topics can have one name.
- The topic belongs to a turn, not to a text section. No marker
  syntax in a message, no agent labels, no `list_topics`, no index.
- One pi run has one topic (the gate, section 4). So a row's topic
  is the topic of its turn, and nothing splits an item.
- There is no view of all messages. A topic is a projection with its
  own history cursor and its own scroll memory.

## 1. Data model

### Ids

`koa/koa-topics.ts` (new) owns the types and the fold.

```ts
export type TopicId = string & { readonly topic: unique symbol };  // parseTopicId: /^[0-9a-f-]{8,36}$/
export type TurnId = string & { readonly turn: unique symbol };    // a UUID that koa mints at a turn's start
export type TopicName = string & { readonly name: unique symbol }; // parseTopicName: take it from 7a1fb35bd^:koa/records.ts
```

The page mints the id of a new topic (`crypto.randomUUID()`). A
request that names an id that the session does not know makes that
topic. So no request has a "new" case, no answer returns an id, and
the view of "+ new topic" has its scope key before the first send.

### Session entries

Three entry kinds, all in the root's pi session. Nothing else stores
a topic.

1. **The turn marker**: a hidden custom message, `customType:
   'koa.turn'`, `display: false`, written with
   `session.sendCustomMessage` while the session is idle, directly
   before the input that starts the run (pi's `_appendCustomMessage`,
   `agent-session.js:1985`, persists it and puts it in the model's
   context).

   ```ts
   type TurnDetails = { turn: TurnId; origin: { type: 'topic'; topic: TopicId } | { type: 'turn'; turn: TurnId } };
   // content: `[topic ${id}]`; the model sees the text of "How koa tells the agent"
   ```

   `origin.topic` is the user's choice (or the result of section 7).
   `origin.turn` is inheritance: the turn that started the subagent
   or the job whose message starts this turn. Inheritance is stored
   as inheritance, and an inherited input never joins a turn of
   another lineage (section 4), so a moved turn takes every turn
   that it caused with it.
   The marker is also how koa tells the agent the topic (below).
   A marker whose run did not start (a `handled` command, a failed
   preflight) stays as an empty turn.
   The marker is in the in-memory branch at once and reaches the
   file with pi's first flush (`session-manager.js:790-811`): pi
   keeps a new session's entries in memory until its first user or
   assistant message. A `made` edit does the same. That is enough:
   an entry that no message follows carries nothing to lose. The
   fold reads the session manager's branch, never the file. A test
   of the preflight reads koa's published state and feed; after the
   run it asserts on the file that exactly one marker stands
   before the first user message, with no user, assistant, tool
   result or shown custom message between them. pi can put a system
   message of its own there (the prompt's patch, `_prepareRun`,
   `agent-session.js:1589-1592`); that is in the marker's turn and
   changes nothing.

2. **`koa.topic`** (a `custom` entry, `sessionManager.appendCustomEntry`):

   ```ts
   type TopicEdit = { topic: TopicId; change: { type: 'made' } | { type: 'dropped' } | { type: 'name'; name: TopicName; by: 'user' | 'model' | 'command' } | { type: 'archive'; archived: boolean } | { type: 'merge'; into: TopicId } };
   ```

3. **`koa.turn-topic`** (a `custom` entry): `{ turn: TurnId; topic: TopicId }`,
   the move of one turn by a drag.

### The fold

```ts
export type Topic = { id: TopicId; name?: TopicName; archived: boolean; at: number; colour: 0 | 1 | 2 | 3 | 4 | 5 };  // wire type, in koa-records.ts
// Topics is plain data. Unit 1 (section 8) has the exported functions:
// foldTopics, stepTopics, touchTopics, topicList, topicOf, resolveTopic,
// newestTopic, lineage, nameable, bashTopic.
// Below, `of(turn)`, `resolve(topic)`, `list` and `newest` name topicOf,
// resolveTopic, topicList and newestTopic.
```

Rules of the fold, in branch order (take the merge chain and the
archive rules from `7a1fb35bd^:koa/topic-list.ts`):

- A turn is the entries from its marker to the next marker.
  `of(turn)` is: the newest `koa.turn-topic` of that turn; else
  `origin.topic`; else `of(origin.turn)`; each then through
  `resolve`. A turn whose origin does not resolve (its parent is on
  another branch) has the topic of the turn before it.
- **Messages before any topic are the first topic.** When a message
  entry that belongs to no other topic stands before the first
  marker (a `!` command's message that has its `koa.bash` pair
  belongs to the pair's topic and does not count; the pair can come
  before or after it, so this is decided when the list is read), the list starts with a topic
  whose id is the id of the branch's first entry (deterministic, so
  nothing is written at a resume). `of(undefined)` is that id. It
  takes edits and markers as every topic. Its rows have no turn, so
  they move only by a merge. With no `name` edit its name is the
  session's name (the newest session info entry), else the first
  line of its first user message, as the session list shows it (the
  designer's D8); the model never names it.
- A topic exists from its `made` edit, which the gate appends when
  it accepts the first input of an unknown topic, held or not (a
  `custom` entry can be appended while a run works). So a topic
  whose first message still waits is a topic as every other: it has
  its row, its colour, and can be renamed, archived and merged. A
  marker that names an unknown topic also makes it. Any other edit
  of an unknown topic is ignored.
- A `dropped` edit takes a topic away: it leaves the list, as a
  merged topic does. The fold takes it only for a topic that has no
  marker and no `!` row; else it is ignored, so a topic that had a
  turn stays. The gate appends it when a take-back or a removal
  leaves a topic that it made with no held input and no turn (the
  designer's D10). The topic still counts in the making order, so
  no other topic's colour changes. A `made` edit (or a marker) of
  that id AFTER the `dropped` makes the topic again, with its old
  place in the order, its colour and its name: the gate writes
  `made` whenever it accepts an input for an id that
  `hasTopic` does not know, and a dropped id is such an id (the
  page, or a second page, can still send with it). A `made` of a
  topic that exists stays ignored. No other edit kind is needed.
- `colour`: the number of topics that the branch made before this
  one (its `made` edits, and the first topic), modulo six. The first
  topic takes its place in that order at the first message entry
  before the first marker, of any kind, also a `!` command's that
  has a pair: the place depends only on the entries' order, so a
  pair that comes late changes no colour. A first topic that does
  not exist keeps its place unused. The count includes the first topic and the topics
  that a merge removed later, so a merge, an archive, a restore and
  a rename change no topic's colour, and a merge's target keeps its
  own. The page cannot derive it (a merged topic is absent from the
  list), so the fold does and the wire carries it.
- `name`: the newest `name` edit. `by` says who gave it. The model
  may name a topic (`nameable`) when it has no name or its name is
  `by: 'command'`, and never the session's first topic. A `!`
  command that makes a topic names it with the command's first
  line, `by: 'command'`, with no model call (the designer's D12). Control
  characters of that line (a tab) become spaces first; the parser
  of a name stays strict for a user's and a model's name. `archived`: the newest `archive`
  edit; a send does not restore. `merge`: `from` resolves to `into`
  (a chain resolves to its end); `into` keeps its name and its
  archived state; a merge into itself or into a merged topic's own
  source is ignored.
- `at`: the newest `message.timestamp` of the user, assistant, tool
  result and `!` command messages of the topic. It is the message's
  own time, not the entry's, so the live value and a rebuild's are
  equal.
- `lineage(turn)`: the turn and the chain of its `origin.turn`s.

The view (`koa/koa-view.ts`) keeps the fold of the current branch,
a cache of a derivation with one owner. The view owns one `Topics`
value and the step functions change it in place (a copy for each
live entry would cost the size of the state each time); a rebuild
and a tree navigation replace it with a new fold. pi emits `message_end`
BEFORE it appends the message's entry (`agent-session.js:810`), and
emits no `entry_appended` for an ordinary message, so the view never
reads the branch in a message event. Its sync points are:

- an entry that koa appends itself (a marker, a `koa.topic`, a
  `koa.turn-topic`): `stepTopics` with that entry, read back by the
  id that the append returns (for the marker: the leaf after
  `sendCustomMessage` resolves);
- `message_end` of a user, assistant or tool result message:
  `touchTopics(topics, turn cursor, message.timestamp)`, which moves
  only `at`; `stepTopics` on a message entry does the same, so the
  two paths agree;
- `session_info_changed`: `stepTopics` with the newest
  `session_info` entry of the branch. That step is idempotent (it
  only sets the session's name), so the view keeps no record of
  the entries that the fold saw;
- a rebuild and a tree navigation: `foldTopics` of the branch.

### A row's topic

`koa/koa-transcript.ts` keeps a turn cursor: `applyMessage` (:298),
in `case 'custom'` before the `display` test (:330), reads a
`koa.turn` message and sets the cursor; `rebuild` (:388) starts with
no turn. The live path and the rebuild both pass the marker through
`applyMessage`, so they agree by construction.

Host `Item` (`koa/koa-records.ts:31`) gets `turn?: TurnId` on the
kinds `user`, `assistant`, `agent`, `job`, `notice`. `wireItem`
replaces it with `topic: TopicId` (`topics.of(turn)`), computed when
the record is written, so a history page always has current topics.
In a subagent's feed the field is absent: absent means "this view
has no topics".

**Session-wide rows** are the kinds without the field: `notify`,
`command`, `summary`. `annotations` follows its reply. They
show in every topic (section 3). No field marks them; the kind does.

**A `!` command** belongs to the topic in which the user typed it
(the designer's D3), and it is not part of a turn: it runs at once,
also while another topic's turn works, and pi records its message
later, at the turn's settlement, with no place for koa's data. So:

- `/prompt` with a `!` text carries the topic as every prompt; in
  "+ new topic" the gate's `made` edit makes the topic. The command
  does not pass the gate's states.
- The live card (`Bash`, `koa/koa-records.ts`) gets `topic: TopicId`.
- When a command completes, koa appends a `custom` entry `koa.bash`
  `{ topic: TopicId }`. pi records completed commands in their
  order of completion, so the fold and the transcript pair the n-th
  `koa.bash` entry of the branch with its n-th `bashExecution`
  message. The live transcript takes the topic from the view's
  queue of completed cards in the same order. A `bashExecution`
  with no pair (an older session) belongs to the turn in which it
  stands: the host's item has that `turn`, so it follows a move of
  the turn, and the live path, a reconnect and a rebuild agree.
  Before the first marker it belongs to the first topic.
- The wire `bash` item gets `topic`. A paired row has no turn, so a
  drag does not move it; a merge does.

**A typed command's row** (the designer's D14). A row that a
built-in command makes (`/model`, `/session`, `/compact`'s row, a
reload's line: every `notify` and `command` item that the `/prompt`
route's handlers write for that request) belongs to the topic in
which it was typed and shows in no other. These items are koa's
own, not pi's entries, so the topic is on the item: the host's
`notify` and `command` items get `topic?: TopicId`, set from the
request's `topic`, and the wire carries it resolved through merges.
With the field the row is the topic's own row; without it the row
is session-wide. The row lives as the item does: it stays over a
page's reload and a rebuild of the same session, and goes with a
restart, as today. A typed command never makes a topic: on "+ new
topic" the item has the page's `newId`, which no fold knows; the
first message later makes the topic with that id, and the rows are
then its rows, above that message.

**A provider's error** is not an item of its own: it is the `error`
of an assistant item (`koa/koa-transcript.ts:212`). An assistant
item with `stop: 'error'` shows whole in its topic and as its error
line alone in every other topic. The item is not copied: the page
projects it (section 3), and the host's topic window includes it for
every topic.

### Inheritance

- **Subagent.** `ENTRY_AGENT` data of a subagent (`ChildData`,
  `koa/koa-agent.ts:1990`; not the peer form :1985, because a
  peer's message is classified, section 7) gets `turn?: TurnId`, the root's turn cursor at
  the spawn. A report, a notice or a stop of that child enters with
  `{ type: 'turn', turn }`. Only the root's children carry it; a
  child's own children report to the child, which has no topics.
- **Job.** `Job` (`koa/koa-agent.ts:231`) gets `turn?: TurnId`, set at
  the start from `createJobs`' new option `turn(): TurnId | undefined`
  (:385). The end notice and the stream batches of a root's job enter
  with `{ type: 'turn', turn }`.
- **The turn that such a message starts** gets a marker with `origin:
  { type: 'turn', turn }`, so it has that topic and follows a later
  move of the origin turn.

### How koa tells the agent

The marker is a model-visible message before the turn's input, and
every message up to the next marker is in its topic. The model must
see what the fold says, also after a move, a merge, a rename and a
compaction, and pi puts no `custom` entry in the context. So the
root's extension has a `context` handler (pi's
`extensions/runner.js:1014` calls it before each request) that:

- writes each `koa.turn` message's content again as `[topic <id>:
  <name>]` (or `[topic <id>: not named yet]`) from the view's fold,
  with the topic of `of(details.turn)`. The id is there because two
  topics can have one name.
- when no marker stands before the first kept message (a compaction
  dropped it, `session-manager.js:166`), inserts the marker that is
  in effect at the newest compaction entry's `firstKeptEntryId`,
  found by a walk of the branch.

A copied child has the root's markers: a fork copies the root's
session into the child (`koa/koa-agents.ts:415`), and they would
stand in its context with their raw content. So the handler is in
every agent's extension and depends on the role: a child's handler
removes every `koa.turn` message from the context. The child's
transcript already shows none (`display: false`) and has no topics.

The context changes only when the fold changes, so the prompt cache
breaks once for each rename, move or merge. One guideline for the
root (`before_agent_start`, `koa/koa-agent.ts:2554`; not for
`host.self.parent`): a hidden line `[topic …]` names the topic of
the messages after it; topics are separate lines of work; answer in
the topic of the message. `make -C koa prompts` regenerates the
fixture.

### The user's changes

All are routes of the root view (`koa/koa.ts`, `scope: "agent"`,
refused for a child), serial with the prompt routes (`v.serial`),
and each appends one entry, folds, and publishes state:

| Route | Body | Entry |
| --- | --- | --- |
| `POST /topics/name` | `{ topic, name }` | `koa.topic` name (an empty name is refused) |
| `POST /topics/archive` | `{ topic, archived }` | `koa.topic` archive; refused while the topic's turn runs |
| `POST /topics/merge` | `{ from, into }` | `koa.topic` merge |
| `POST /topics/turn` | `{ epoch, seq, topic }` | `koa.turn-topic` for `items[seq].turn`; 409 when `epoch` is not the feed's epoch; 400 when the row has no turn |

A seq names a row only inside its epoch: a tree navigation rebuilds
the feed in the same session and uses the seqs again
(`koa/koa-view.ts:289`, `koa/koa-transcript.ts:388`). So the move
carries the epoch of the page's rows, checked inside `v.serial`.

A turn's move also appends one feed item (section 2). A merge
appends none: the state's `merged` is its one mechanism.

The routes' edges (unit 4). Every id goes through `parseTopicId`
(400) and `resolveTopic`, so a merged id acts on its target; an id
that `hasTopic` does not know (unknown or dropped) is 404. A request
that changes nothing answers 200 and appends no entry.

- `name`: the name through `parseTopicName` (whitespace normalised;
  empty or bad is 400); the edit has `by: 'user'`.
- `archive`: `archived: true` is 409 while `gate.turn()` is that
  topic (`starting` or `running`); a restore is always taken.
- `merge`: both ids resolved; equal after that is 400 (a merge into
  itself, and a cycle). The entry holds the resolved ids. A running
  topic and the first topic can be the source. `gate.held()`
  resolves its topics, so a held prompt of the source shows in the
  target.
- `turn`: another `epoch` is 409; a seq with no row, or a row with
  no `turn`, is 400; the row can be of any kind that has a turn.

The feed item: the view owns the entry and the fold, the transcript
owns the rows. For a move the view takes `movedTurns(topics, turn)`
(new in `koa/koa-topics.ts`: exactly the turns whose `topicOf`
passes through that turn: the turn, and every turn with no move of
its own that reaches it by the resolver's own steps, which are
`origin.turn`, or the turn before for an origin that the branch
does not hold; one private function gives that step to both), appends the entry, steps the fold, and calls
`feed.retopic({ type: 'turns', turns }, topic)`; the transcript
makes the ranges: the spans of consecutive rows whose `turn` is in
the set (an unpaired `!` row is in its turn). A row that is not of
those turns and has a topic (a paired `!` command, of any topic)
ends a span, so a range never holds a row
that did not move; rows with no topic do not end one. The item goes
out before the state that follows. A merge makes no item.

## 2. Wire and feed

`koa/koa-records.ts`:

```ts
export type Topic = { id: TopicId; name?: string; archived: boolean; at: number; colour: 0 | 1 | 2 | 3 | 4 | 5 };
export type HeldPrompt = QueuedPrompt & { topic: TopicId };
export type RootState = StateData & { view: …; topics: Topic[]; first?: TopicId; merged: [from: TopicId, into: TopicId][]; turn?: { topic: TopicId }; held: HeldPrompt[] };
// Item kinds user | assistant | agent | job | notice: + topic?: TopicId   (wire)
// new Item kind:
{ kind: 'retopic'; ranges: [first: number, last: number][]; topic: TopicId }   // a move of turns; a merge has no item
export type PromptResult = … // unchanged
```

- `topics`: the fold's list. A held prompt's topic is in it, because
  the gate made it at the acceptance (section 1).
- `first`: the session's first topic (`firstTopic(topics)` of the
  fold; absent with no topic), for the rule of section 3. The page
  cannot derive it from the list when the first topic was merged.
- `merged`: each merged topic with the topic that it resolves to
  (`mergedTopics(topics)` of the fold). A connection gets the state
  before the replay of its items, so a page whose topic is not in
  the list must know from the state alone whether the topic was
  merged (show its target) or dropped (show "+ new topic"). The
  page also sets the topic of its loaded rows through `merged`:
  when `merged` changes, and for each row that it installs later (a
  history answer or a replayed item can still carry a merged id).
  So no order of the state, the replay and a history answer leaves
  an old id. A merge has no feed item. A page that starts with a saved topic that
  was merged meanwhile also gets the target.
- **Colours.** koa supplies the index only: `Topic.colour`, in the
  widget's rows, and as `data-topic-colour` on the root view's
  transcript and dock for the topic on the screen (absent in a
  subagent's and a job's view, and for no other element); on
  "+ new topic" its value is `new`, which has no topic colour. The
  designer's batch supplies the rest: the six colours from the
  theme's accent, the rule from the attribute to a custom property,
  the Band's tone from that property (the user's band and the
  composer's focus bar), and the widget's bars, names and counts.
  koa's code has no colour and no palette.
- `turn`: present while the gate is `starting` or `running`
  (section 4): the topic of that turn. It
  is derived at each publish from the turn cursor, so a moved running
  turn changes it.
- `retopic`: a metadata item, as `annotations` is, for the cursor
  reason that the removed design gives: a correction changes rows
  that a reconnect cursor has passed. It is only for a move of
  turns. The page applies it to the loaded rows (every row that owns
  a topic in one of `ranges`); rows that it loads later already
  have the new topic. A move's `ranges` hold every turn whose `of` changed: the
  moved turn and the turns of its lineage, which other turns can
  separate. The host compares `of` of each turn before and after
  the entry.
  It is idempotent and ordered by seq. A rebuild folds the entries
  and makes no `retopic` item. `transcript-history` buffers it as it
  buffers a patch, and applies it after the page of a pending
  request.
- `POST /prompt` (`koa/page/http.ts:8`, `promptBody` `koa/koa.ts:70`):
  `topic: TopicId`, required in the root view, refused in a child's.
- `GET /items` (`koa/page/http.ts:11`, `koa/koa-transcript.ts:490`):
  `topic: TopicId` beside `before`, required in the root view
  (section 3).
- `/queue/clear` gets `topic`; `/queue/remove`'s `kind` gets `'held'`
  (section 4).
- The reset window, the catch-up and the live records stay
  unfiltered: the page needs every topic's live rows for the marks.

### iOS

The phone's decoder is not on `main`. It is
`ios/App/Koa/KoaRecords.swift` on the branch `ios-native`
(`12f44bbd7`, 2026-11-22): `KoaItem.init` (:299-:310) and
`KoaRecord.init` (:421-:431) throw `koaUnknown` for an unknown
discriminator, and `KoaConnection` then stops as `incompatible`.
Swift's `Decodable` ignores an unknown field, so `topic`, `topics`,
`turn` and `held` do not break it. Two things do:

- the item kind `retopic` (the first move of a turn ends the phone's
  connection);
- `/prompt` without `topic` is refused.

There is no fallback on koa's side, and the phone is not part of
this effort (the user's decision): it is a follow-up (section 8).
Its history request (`ios/App/Koa/KoaPaneSession.swift:276`) is
unfiltered, so it must also project by topic.

## 3. The page: projection and scroll

`koa/page/topics.ts` (new; the removed file of that name is the
reference for its memory and its interactions) owns the page's topic
state: the topic on the screen for each session, the per-topic
history state, the drag, and the model that it gives to the widget.

### Projection

- `items` (`koa/page/page.ts:71`) stays the one store of every loaded
  row, of every topic.
- The topic on the screen is a `TopicId` that is in `state.topics`,
  or the page's minted id of "+ new topic". At a page's start with
  no memory it is the live topic with the newest `at`, or "+ new
  topic" when there is none.
- **A notice as a step** (the designer's decision). A notice that
  joins a run is a step of it. Its step has the "›" only when it has
  more than its label: a notice whose whole text shows in its label
  has no "›" and cannot be opened, and it keeps the mark's slot
  empty, so its label stands in line with the other steps'. This
  holds for every notice step, also the error line of another
  topic's reply. Whether the whole text shows is measured: the
  body against the label, and the label's own overflow, in the
  frame's extent pass. Only a failed step of the run's own turn marks the
  run's line as failed: a failed tool, and an errored reply of that
  turn. A session-wide row and another topic's error line inside
  the run keep their red step and do not mark the run.
- **The session's first topic shows the session-wide rows from the
  session's start; the cut-off at a topic's first row (D3) is only
  for the topics that were made later** (the manager's decision). A
  session's startup notices (an extension's warning, a model or an
  auth notice, a reload's line) stand before the first user
  message, and a resumed session must not hide them. The first
  topic is `state.first`: the topic of the lowest place in the
  making order that the list still has, through merges (so when the
  first topic is merged, its target shows those rows). With no
  topic in the session, "+ new topic" is the first topic to be and
  shows them. In code this is `since` 0 for that topic in
  `selectTopicRows`, on the page and in the host's window, with no
  second rule.
- Each topic has a coverage cursor `covered` (History, below): the
  page holds every row of the topic, and every session-wide row,
  from that seq up. A row shows when its seq is at or above
  `covered` and either its `topic` is the topic on the screen, or
  it is session-wide (or an errored assistant item of another
  topic, as its error line) and its seq is above the lowest shown
  row of the topic. So session-wide rows stand at their time in the
  topic's order, a topic's view starts at its first row, a new
  topic's view is empty with no special case, and a row that a
  `retopic` brings in under `covered` does not show before the
  history between is loaded.
- "+ new topic" (D14): a typed command's row shows there because
  it is the chat's own row. A session-wide row that arrives while
  that chat is on the screen shows there too. This part is the
  page's own: the page keeps `since`, the epoch and the seq of the
  first such row, for that id, and the projection shows the wide
  rows from `since` on, also under the chat's first own row; so
  they stay above the first message when the send makes the topic,
  and nothing moves. `since` is in the page's memory
  (`history.state`), so a reload keeps it while the epoch is the
  same; a rebuild drops it, and the host's topic window does not
  know it, so such a row older than the reset's window does not
  come back. When the user leaves "+ new topic" with no send, the
  page mints a new `newId` (the draft moves to it): the typed rows
  and `since` of the old id are gone from that screen, and a notice
  still shows in the other topics by D3.
- Runs, the position table, find and copy work on the projection.
  `koa/runs.ts` walks adjacent seqs (`ownersAt`, `at--`,
  `koa/runs.ts:21`), which is wrong over hidden rows. `RunContext`
  gets `previous(seq): number | undefined`, the shown row before a
  row (the host's unfiltered window gives `seq - 1`), and `items`
  answers only for shown rows; the run walk uses it. So a run is a
  run of the topic's own order, and a notice can join different
  runs in different topics. The page and the host's topic window use
  this one rule.
  A hole in the seqs does not split a run any more. The feed has
  no hole: the store holds every row from the reset's floor up, and
  under it the host sends every row of the topic's projection, so
  a missing seq there is another topic's row. The one real gap, the
  unloaded history above a topic's lowest row, still ends the walk,
  because that row has no row before it.
- A topic switch builds the rendering model again from `items` in
  one batch, as `acceptHistory` does (`koa/page/page.ts:1049`),
  which clears the run owners, the table and the extents: a row's
  run, and so its box, can differ between topics. The rows are
  measured again under the cover. A `retopic` clears the same for
  the rows of its ranges and their neighbours in both topics.
- The working indicator (the dots of the end row and of a running
  run, `reconcileWorking`, `koa/page/page.ts:894`) shows only when
  `state.turn?.topic` is the topic on the screen. In another topic's
  chat nothing says "working" and the composer is ready; the
  widget's row is the only sign. A compaction outside a turn has no
  `turn`; its row is session-wide and shows in every topic.
- A question and a dialog show only when `turn` is absent or is the
  topic on the screen. The queue's rows show
  `state.queue` in the running turn's topic and the `held` rows of
  the topic on the screen ("waits for <name of turn.topic>").

### History

`koa/page/transcript-history.ts` keeps `{ covered, more }` per topic,
as it keeps `before` and `more` today (:13): the cursor is what the
page fetched, not its lowest row. A reset sets `covered` to the
window's lowest seq and `more` to the reset's `more`, for every
topic. The page asks `GET /items?topic=T&before=covered`, and the
answer sets `covered` to the lowest seq that the host looked at for
that page (the answer gets `from: number`), also when the page holds
no row. A `retopic` does not move a cursor: a row that it puts
under a topic's `covered` waits for that topic's history. But it
can end the topic's exhaustion: a move with a range under the
destination's `covered`, and a new alias of the state's `merged`
for its target, set the destination's
`more` to true, so the page asks again (one empty answer sets it
back). The
host's `window` (`koa/koa-transcript.ts:182`) takes an optional
topic and applies the same rule to the topic's projection: back to
the hundredth counted message of the topic, back to the start of
that run (by the projection's run rule), with the session-wide rows
and the errored replies of other topics above the page's lowest
topic row. `more` is "an older row of this topic exists". It is a linear
filter of the in-memory items; no index. `fill`, the anchor load of
a restore and find's load use the same request, so each stays inside
the topic on the screen. A reset whose window holds no row of the
topic is filled by `fill` before the landing settles.

### Scroll

The contract of `docs/design-koa.md`, "The scroll contract", holds
unchanged; a topic is one more key of a view's scope. Take the
`scroll.ts` part of `git show 7a1fb35bd -- koa/page/scroll.ts` in
reverse:

- `Scope` (`koa/page/scroll.ts:6`) gets `topic?: TopicId`;
  `scopeKey` is the view and the topic. So `Saved` (the mode's
  intent, the anchor, `last`, the room) is per topic, and
  `scrollMemory` writes it to `history.state` as today. Nothing new
  is stored for the scroll.
- **A topic switch is a view switch**: the `scope` event, the cover
  (`beginTransition`, `koa/page/page.ts:140`), the landing, one
  write. The landing's target (the designer's D2, the rule of the
  removed topics): a topic with unread messages opens as a reader
  at the unread line above its first unread message (the removed
  target `{ at: 'unread' }` and `firstUnread`, from the same diff);
  a topic with none opens at its saved anchor, or at its end if it
  was left following, with no line. The switch and the way back
  give the same rows at the same places, by the rule "A fresh render
  equals the live view".
- A `scope` event that changes only the topic keeps
  `unread.candidates` and `transcript` (the epoch), and sets every
  candidate invisible; the shown rows then report again as known
  rows, which keep their status.
- An appended counted message of a topic that is not on the screen
  is a candidate with `visible: false` and the status `unread` (or
  `own`). The `item` event gets `shown: boolean`; the line that
  makes an invisible unread candidate `read` (`scroll.ts`, in
  `unread`, the `!keys.has(key)` loop) applies only to a shown row.
- **The empty new topic** (the user's approved look): while the
  topic on the screen is the page's minted id and has no row and no
  held prompt, the dock stands in the middle of the chat's column,
  not at the bottom. It is one derived state of the page's layout
  (a class on the root, from the facts above; nothing stored). The
  page's own submit ends it at once, before the answer, with no
  animation, so the sent turn's landing measures the dock at the
  bottom. The centre holds only while the chat has no row: the
  first row of any kind (a typed command's row, a notice of D14)
  puts the dock at the bottom at once, as the first send does. The
  transcript has no rows in that state, so no scroll rule reads a
  moved row. Unit 6 builds it.
- The view of "+ new topic" has no rows: its landing at the end
  settles at once. Its first send needs no scope change, because the
  minted id is already its key; the page then mints the next id.
- A `retopic` that removes the reader's anchor row uses the existing
  `Lookup` case `removed`.
- A reset with another epoch clears the saved positions of every
  topic of the session (the existing rule, by session).

`PageMemory` (`koa/page/page.ts:58`) gets `topics: [sessionId:
string, topic: TopicId][]`, and a root draft's key is the view and
the topic (the draft of "+ new topic" has one fixed key, so a draft
that is not sent stays with it).

## 4. A message in another topic waits

One rule, one owner: `createGate` in `koa/koa-topics.ts`, one gate
for the root view (`AgentView.gate`; a child's view has none).

```ts
export type TopicSource =
  | { type: 'chosen'; topic: TopicId }                   // the page's prompt
  | { type: 'turn'; turn: TurnId | undefined }           // a subagent's or a job's message
  | { type: 'peer'; from: AgentRef; text: string; steer: boolean }  // section 7
  | { type: 'current' };                                 // no choice exists: ko prompt, a command-line message, a system notice
export type Input = { source: TopicSource; send(): Promise<'run' | 'none'>; prompt?: QueuedPrompt };   // prompt: the row that a held input shows
type GateState = { type: 'idle' } | { type: 'starting'; turn: TurnId } | { type: 'running'; turn: TurnId } | { type: 'compacting' };
// gate.enter(input): Promise<{ type: 'held' } | { type: 'sent'; accepted: Promise<'run' | 'none'> }>; gate.event(event: 'agent_start' | 'agent_settled' | 'compaction_start' | 'compaction_end'): void;
// gate.ensure(topic): void; gate.turn(): TopicId | undefined; gate.held(): HeldPrompt[]; gate.takeBack(topic): HeldPrompt[]; gate.remove(index, text): boolean; gate.suspend(): void; gate.resume(): void; gate.reset(): void
```

```ts
export function createGate(options: {
  topics(): Topics;                           // the view's fold, read at each decision
  id(): string;                               // randomUUID; a test gives fixed ids
  made(topic: TopicId): void;                 // the owner appends the `made` edit and steps the fold
  dropped(topic: TopicId): void;              // the same for `dropped`
  mark(details: TurnDetails): Promise<void>;  // the owner appends the marker (sendCustomMessage) and steps the fold
  changed(): void;                            // the owner publishes the state
  failed(error: unknown, prompt: HeldPrompt | undefined): void;   // a held input's send was refused: the owner shows the notice and gives a prompt back to the composer
}): Gate;
```

- `Input.send()` settles at pi's ACCEPTANCE, never at the run's end:
  it resolves `run` when pi took the input for a run (`started` or
  `queued` of `submitPrompt`'s `preflightResult`), `none` when pi
  handled it with no run, and rejects when the preflight fails. A
  caller that needs pi's own disposition keeps it in its closure.
- The gate's chain holds only the decision: resolve the topic, make
  it when unknown (`made`), then hold, or `mark` and set `starting`
  and call `send()`. The chain is free again before `send` settles.
  `enter` resolves at the decision: `{ type: 'held' }`, or `{ type:
  'sent'; accepted }`, where `accepted` is `send`'s promise. For a
  start (`idle`) it resolves directly after it called `send()`, so
  the preflight is outside every queue. For a join (`running`) it
  resolves after `send` settled (a rejected join rejects `enter`):
  pi takes a queued message at once, and the join then stays in
  order with the queue's clear and removal. For an input that the
  gate takes later from the held list, a rejection goes to
  `failed`.
- The route's order: `/prompt` runs its preparation (the owner
  check, the mention lookup) and `gate.enter` inside `v.serial`, as
  `queuePrompt` is today, and awaits `accepted` OUTSIDE it. So a
  second `/prompt` reaches the gate while the first is in its
  preflight, sees `starting` and is held. `send` checks the owner
  again (`validate`) before it adds the prompt and calls pi.
- `send` resolves `none` or rejects in `starting`: `idle`, and the
  next held input. `send` resolves `run`: the state stays
  `starting` until `agent_start`. An `agent_settled` in `starting`
  also gives `idle`.
- **The chain never waits for pi.** Every step on the gate's chain
  is a decision with no wait for a `send`: an input's decision, an
  event's change of state, and the settlement of a `send`. For a
  join the chain's step counts the join and calls `send()`, and
  ends; `enter`'s own promise waits for `send` outside the chain.
  The settlement (the count goes down, then the rule below) is a
  new step on the chain. So an `agent_settled` that comes while a
  join's `send` waits is handled before that settlement and sees
  the join in flight.
- **A join can outlive the turn.** A join's `send` awaits pi's
  input hooks; if the run settles meanwhile, pi starts a new run
  for that prompt (`_preparePrompt`, `agent-session.js:1749-1776`:
  not streaming, so no queue). The gate counts the joins whose
  `send` has not settled. At `agent_settled` with such a join it
  does not go `idle` and takes no held input: the state is
  `starting` with the SAME turn and no new marker, because the late
  join continues its turn. When that join resolves `run`, the gate
  waits for `agent_start` as for every start; when the last such
  join resolves `none` or rejects, the gate goes `idle` and takes
  the next held input. The gate is `idle` only with no run and no
  join in flight. The caller's closure marks its queue entry as a
  `prompt` when pi answers `started` for a send that asked for a
  steer or a follow-up (`prompts.started(entry)` in
  `koa/koa-queue.ts`), so the entry matches the user message. It
  does this inside pi's `preflightResult` callback (`submitPrompt`
  gets an `accepted(disposition)` option that it calls before it
  resolves): pi starts the run synchronously after that callback,
  so a step after an `await` could come after `message_start`.
- **Acceptance and delivery check different things.** At the
  acceptance (in the route, before `gate.enter`) the check is
  `owned(req, owner)`: the session and the request's view. A held
  input's `send` runs later, when the user can show another view,
  so `send` checks only the session's life: `alive(agent, owner)`
  (`agent.session === owner` and not torn). `owned` is `alive` and
  `req.valid()`. A held prompt whose `send` fails goes to
  `failed(error, prompt)`: the owner shows the error and, while the
  same pi session is current, gives the text and the attachments
  back to the composer through `state.editor`, as the removed
  feature did for an accepted prompt.
- A run that the gate did not start (`agent_start` in `idle`: an
  extension's own send, and before unit 3 koa's own deliveries) is
  `running` with no turn of the gate: its topic is `newestTopic`.
- `gate.ensure(topic)` makes an unknown topic without an input (the
  `!` command). The gate remembers the topics that it made and that
  have no marker yet; only for those does a take-back or a removal
  that leaves no held input call `dropped`.
- `changed` is called when the held list or the state changes.

The callers in unit 2: `/prompt` (`chosen`) and the command-line
messages (`current`). The inbox's `user` and every delivery of the
extension stay as they are until unit 3 (`host.deliver`); the
`turn` source comes with unit 3 and the `peer` source with unit 7.

The gate has one state, because pi has a time between a send and
its run: `prompt` awaits the extension commands, the input hooks
and the auth check before `_startRun` (`agent-session.js:1695`),
and it refuses a prompt during a compaction (:1712).

- `idle`: no run and no reserved turn.
- `starting`: the gate wrote a marker and called `send()`; pi has
  not emitted `agent_start`. Every input is held, also one of the
  same topic, so no second marker and no second run can start.
- `running`: from `agent_start` to `agent_settled`.
- `compacting`: a compaction outside a run (`compaction_start` while
  `idle`). Every input is held. pi also compacts inside
  `_prepareRun` and inside a running turn
  (`agent-session.js:1544`): a `compaction_start` or
  `compaction_end` in `starting` or `running` changes nothing.

`enter` runs on the gate's own promise chain (not `view.serial`,
which some callers already hold) and does this:

1. It resolves the topic `T`, at this time and again when a held
   input is taken (the branch can change between): `chosen` through
   `resolve`; `turn` through `of`; `current` is the running turn's
   topic, else `newest`, else a new id. A `peer` source is `current`
   when it is a steer in `running`; else its topic is `pending`
   until `peerTopic` answers, and step 4 applies (section 7).
2. `idle`: it reserves the turn: it appends the marker (`origin` is
   the topic, or the turn for a `turn` source), sets `starting`, and
   calls `send()`. `send` resolves `none` when pi started no run (a
   `handled` command) and rejects when the preflight fails; both
   set `idle` and take the next held input.
3. `running`, and the input may join: it calls `send()`; pi steers
   or queues as the caller asked. This is the only steer. An input
   may join when `T` is the running turn's topic and, for a `turn`
   source, the running turn is in the same lineage (it is the
   source's turn, or `lineage(running)` holds it). So a report
   never joins a turn that its origin did not cause, and a move of
   the origin moves it.
4. Else it holds the input, in order.

**One turn, one topic, never merged.** Today a job's end, a report
and a notice are `steer` with `triggerTurn`
(`koa/koa-agent.ts:1656`, :1661), so the first of several that come
together starts a run and the others join it, whatever their
topics. The gate is the one place that splits them: every delivery
of the root enters it, the first reserves its turn, and the others
are held because the state is `starting`. At `agent_start` only
those of the same topic and lineage join; each other one starts its
own turn, with its own marker, in the order of arrival. pi's own
queue never holds an input of another topic. A job's stream batch
enters the same way.

At `agent_start` (`starting` to `running`) the gate takes the held
inputs in order and sends those that may join. At `agent_settled`,
and at a `compaction_end` that leaves `compacting` (both handled
after the event, because pi defers a run that starts inside the
emission, `agent-session.js:1968`), it sets `idle` and takes the
oldest held input through step 2. So each
held input starts its own turn after the running turn and after
pi's own queue, which holds only inputs that joined.

`gate.reset()` (from `resetSession`: a session replacement, a
rebind, a failed session) drops the held inputs with pi's queue, as
today, and sets `idle`; a pending `peerTopic` call ends on the
view's `sessionStop` signal and its input is dropped. A tree
navigation keeps every held input in its place (a command that
navigates runs inside its own reserved start, and a prompt can be
held meanwhile): `gate.rebase()` (from `treeNavigated`, after the
view's fold of the new branch) changes no ordinary input, because
step 1 resolves its topic on the new branch when it is taken, and
for a peer's `pending` input it aborts the classifier's call and
starts it again. The view aborts every naming call in flight at a
navigation and starts none again; the next turn start of a topic
that can still be named asks.

**A stop and a switch are different.** A stop (`/abort`, Escape)
ends only the running turn: at its settlement the gate takes the
next held input, of any topic. The page takes back the running
topic's own queue before the abort, as today. The page sends the
stop only from the chat of the running turn's topic. In another
topic's chat Escape and the stop take back that topic's held rows
and never stop the turn; with none waiting they do nothing. A session switch must
not start held work in the session that it leaves: today the page
aborts and then asks for the switch (`koa/page/page.ts:2096`), and
the gate would start a held input between the two. So the abort
moves into the host's switch (`switchSession`, `koa/koa.ts`): it
calls `gate.suspend()`, aborts, and switches. While suspended the
gate holds every input and takes none. `replaced` resets the gate
(the held inputs go with the old session); a cancelled or failed
switch that keeps the session (`replaceFailed` with `torn` false)
calls `gate.resume()`, which takes the oldest held input. The
page's two `/abort` calls before `continueSession` go.

The queue code to change:

- `queuePrompt` (`koa/koa.ts:493`): its body from `v.prompts.add`
  (:503) is the `send` of an input; the `sending` choice (:502) stays
  inside it. `/prompt` (:637-:641) calls `gate.enter` and answers
  `queued` for `held`. Its attachments are consumed as `queued`.
- `koa/koa-queue.ts` does not change: it mirrors pi's queue, and a
  held prompt enters it only at its `send`.
- `own()` (`koa/koa-view.ts`) adds `held: gate.held()`; `reloadBusy`
  (:277) counts a held input; `resetSession` calls `gate.reset()`.
- `/queue/clear` (`koa/koa.ts:650`): with the running turn's topic
  it does what it does today; with another topic it returns
  `gate.takeBack(topic)`. `/queue/remove` (:659): kind `held` calls
  `gate.remove`. The page's `takeBack` and `unqueue`
  (`koa/page/page.ts:1512`, :1528) send the topic on the screen.
- The `turn` source (unit 3), by what the fold knows of its turn:
  a known turn gives its topic, the marker's `origin` is that turn,
  and the join rule is the lineage rule. No turn (`undefined`: the
  child or the job started before any marker) gives the first
  topic, else the newest, else a new one; the marker's `origin` is
  that topic, and the input joins a running turn of the same topic.
  A turn that the branch does not hold is `current` in every
  respect.
- The command-line messages (`koa/koa.ts:849`) enter with `current`
  in unit 2, and the inbox's `user` (`koa/koa-agents.ts:519`) in
  unit 3, through `host.deliver`.
- The extension (`koa/koa-agent.ts`). pi's extension send methods
  catch their own errors (`agent-session.js:2861`), so a `send():
  void` could leave the gate in `starting` for ever. The host owns
  the delivery: `AgentHost` (`koa/koa-agents.ts:98`) gets

  ```ts
  type Delivery = { type: 'user'; text: string } | { type: 'custom'; message: CustomMessage; mode: 'steer' | 'followUp' };
  deliver(source: TopicSource, delivery: Delivery, sent: () => void): void;
  ```

  The host sends it on the agent's `AgentSession`; that is the
  gate's `send`, with the acceptance of `Input.send`:

  - `user`: `submitPrompt` with `source: 'extension'` and
    `expandPromptTemplates: false` (what pi's `sendUserMessage`
    passes, `agent-session.js:2034`), and `streamingBehavior:
    'followUp'` when the session streams. Its `preflightResult`
    is the acceptance, as for a page's prompt.
  - `custom`: `session.sendCustomMessage(message, { deliverAs: mode,
    triggerTurn: true })`, which has no acceptance callback. When
    the session streams at the call, pi queues the message and the
    promise resolves at once: `run`. Else pi starts a run and the
    promise ends with that run: the host subscribes to the
    session's events BEFORE the call and resolves `run` at the
    first `agent_start`; a rejection before it rejects (a failed
    `_prepareRun`); a promise that ends with no `agent_start` is
    `none`. The wait for `agent_start` also ends on the view's
    `sessionStop` (the delivery is dropped). An error after the acceptance is a notice
    (`view.hooks.notify`), as `submitPrompt` does.
  - While pi emits `agent_settled` it does not send a custom
    message: it defers the call and resolves at once
    (`agent-session.js:1968`), which would read as `none`. The
    extension's handlers run inside that emission and a job's end
    can land in it. So before a `custom` send the host reads pi's
    flag (`emittingSettled(session)`, one function beside the
    `clearQueue` patch in `koa/koa-agents.ts`, with one comment
    line that names pi's quirk and its line; a test on a real pi
    session asserts that the field exists and is a boolean, so a
    pi update that renames it fails) and, when it is set, waits for the view's
    `agent_settled` event and then sends. For the gate that input
    is a join in flight or a start; the late-join rule covers it.
  - The host waits for these two events through the view, which
    is the session's one subscriber: `view.wait(event:
    'agent_start' | 'agent_settled'): { done: Promise<'event' |
    'stopped'>; cancel(): void }`, one list of waiters that the
    view resolves after its own handling of the event and after
    `gate.event`, and resolves as `stopped` at a session reset. It
    replaces the view's one-slot `settleWait` and `clearSettleWait`
    (the command-line messages use it too). The host makes no
    subscription of its own: a listener that leaves during pi's
    emission changes pi's listener array and another listener is
    skipped.
  - A held delivery's `send` checks only the session's life
    (`alive`); for a session that is gone it does nothing.

  For a child
  the host sends at once, with no gate. `sent` runs directly before
  the send and holds the caller's bookkeeping (`workStarted`,
  `queuedInput`), so a held input has done nothing yet. The bodies
  of `deliver` (:1645), `jobStream` (:1650), `deliverNotice` (:1659),
  `deliverAgentMessage` (:1666) and the `steer` and `system` cases
  of `receive` (:1697) become one `host.deliver` call each. An
  `interrupt` aborts the run of any topic and then enters as a
  peer's message.

A held notice (a job's end, a report) is not shown until its turn
starts. The transcript's turn cursor and `state.turn` follow the
marker, so `state.turn` is set from the reserve, not from
`agent_start`.

## 5. Marks: derive, do not store

| Fact | Source of truth | Derivation, in the page |
| --- | --- | --- |
| working | `state.working`, `state.turn`, `state.dialogs` | `turn?.topic === id` and no dialog is open |
| waits for the user | `state.dialogs`, `state.turn` | `dialogs.length > 0 && turn?.topic === id` |
| queued | `state.held` | `held.some(row => row.topic === id)` |
| unread count | the scroll state's candidates (`koa/page/scroll.ts`), the one store of unread | the count of items with an `unread` candidate whose `topic` is `id` |
| time | `Topic.at` (the fold, stepped on every appended entry) | none |

A turn that waits for the user's answer is not working for the
widget (the manager's and the designer's decision): the component
ranks working over waiting, so `topicFacts` gives `working` false
while a dialog of that turn is open, and the row has the orange
dot. koa gives these facts and the rows' order to the widget. The widget
chooses the one mark (working, waiting, queued, unread, time),
formats the time and shows "New topic" for a row with no name; koa
has no code for those. The host stores none of the facts. Unread is in the page's memory only,
as today, and ends as today; the rows of a topic that is not on the
screen become read only when that topic shows them. A dialog that
no turn owns (an extension's at `session_start`) shows in every
topic and marks none.

## 6. The name of a new topic

- A `Topic` without `name` reads "New topic". The widget shows that
  text; where koa's own rows name a topic (a held row's "waits for
  …"), the page uses the same words.
- `koa/koa-topics.ts`: `nameTopic(runtime, model, text, signal):
  Promise<TopicName>`, built from `7a1fb35bd^:koa/koa-classify.ts`:
  `classify`'s call (`runtime.completeSimple`, low reasoning, no
  retry, no tools) with the naming sentence of `classifierPrompt`
  and with `parseClassification`. The setting is `koa.topics.model`
  in pi's global settings (`provider/id` or `off`; the removed
  default and its parser are in `git show 7a1fb35bd --
  koa/koa-agents.ts`), the deadline 15 s
  (`TreeOptions.namingDeadlineMs` for tests).
- When: the gate, after it wrote a marker for a topic that is
  `nameable`, starts the call with the text of that turn's input, and does
  not wait for it. One call for each topic at a time: the gate
  keeps `naming: Map<TopicId, AbortController>` and starts none
  while one is there. A merge of the topic into another, a user's
  name for it and `gate.reset()` abort its call. The answer goes
  through `view.serial`: it appends the `name` edit only when the
  session is the same and the fold of the current branch still
  lists the topic (not merged) with no name. So a name that the
  user gave first stays.
- `off`: no call and no warning; the topic stays "New topic" until
  the user names it.
- Failure: the topic stays "New topic"; one warning notice for each
  process, with the error; the next turn start of that topic asks
  again; a double click names it.

## 7. A peer's message: the classifier

The user's decision: a turn that a PEER agent's message starts, with
no turn of this session behind it, gets its topic from a small
model. This is the only place where a topic is classified. A user's
message has the user's choice, and a subagent's report and a job's
end inherit; none of them reaches this function.

```ts
// koa/koa-topics.ts; called only by the gate, only for a `peer` source that is not a steer into a running turn
export function peerTopic(input: { topics: Topics; items: readonly Item[]; branch: readonly SessionEntry[]; from: AgentRef; text: string }, small: Small | undefined, signal: AbortSignal): Promise<TopicId | undefined>;
export type Small = { complete(context: Context, signal: AbortSignal): Promise<string> };
```

`undefined` is "a new topic". The function never throws: a failure
is `undefined`, and the gate's `onWarning` gets its text (one
warning notice for each process, as the name's).

- **Model.** `Small` is one call path for this and for the name
  (section 6): the model of `koa.topics.model` (default
  `openai-codex/gpt-6-luna`), through `runtime.completeSimple` with
  low reasoning, no retry and no tools, as `classify` of
  `7a1fb35bd^:koa/koa-classify.ts` did. `off` gives `small:
  undefined`, and every peer's message is then a new topic.
- **Context.** `topicContext` of the removed file, by `item.topic`
  in place of the text label: the live topics (not archived, not
  merged), each with its number in this request, its name ("not
  named yet" without one) and its three newest user and reply
  texts of 300 characters; the five newest topics have their
  messages and the others only their names. Then the sender's name
  and relation, and one line of evidence when it exists: the number
  of the topic in which this session last sent a message to that
  agent or got one from it (the walk of `branch` for
  `from.session`, or for its pane; it uses the
  resolved `agent` that unit 7 adds to the result details of
  `message_agent` and `spawn_agent`, because the result holds only
  `{ to: name, outcome }` today, `koa/koa-agent.ts:2201`, :2207).
  Then the message, 2000 bytes at most.
- **Answer.** One line: a topic's number, or `none`. The request
  numbers the topics because names are not unique and a model
  copies a long id badly; the function maps the number to the id.
  The parser takes the first line that is not empty without quotes,
  brackets and a final period (`parseClassification`'s cleaning).
  Any other answer, a tool call, an error stop and a number of no
  listed topic are failures.
- **A new topic.** For `none` the gate mints the id, as for
  `current` with no topic. Its name comes from the one naming call
  of section 6, with the peer's message as the text. The classifier
  does not name.
- **Deadline.** 5 s (`TreeOptions.classifierDeadlineMs`), which the
  function adds to `signal`. A timeout, a failure and an answer
  that cannot be used are a new topic (the user's decision).
- **The UI** shows nothing of the choice. A wrong choice is fixed
  with the existing move: the drag of a topic's row onto the peer's
  message (`POST /topics/turn` with that row's seq). So an inbound
  `agent` row of a peer is a drop target as a user message is.

### The gate while the classifier runs

The gate does not wait on its chain for the model. A `peer` input
is held at once, at its place in the order of arrival, with its
topic `pending`, and `peerTopic` starts at the same time. So a held
input is `{ input; topic: TopicId | 'pending' }`.

- A pending input is not on the screen and has no row in a queue.
- Every rule that takes "the oldest held input" skips a pending
  one. So a user's message, a report or a job's end that comes
  later starts its turn while the classifier works; the gate never
  stands still for the deadline.
- When the answer comes (`T`, or a minted id for `none`), the input
  is an ordinary held input at its old place: if the gate is `idle`
  it starts its turn; if a turn runs in `T` it joins (a peer's
  message has no lineage); else it waits for its turn in the order.
- A peer's steer into a running turn is `current` and makes no
  call. An `interrupt` aborts the run and then enters as a peer's
  message, classified.
- `gate.reset()` aborts the call and drops the input. A tree
  navigation aborts the call and starts it again on the new branch.
- `reloadBusy` counts a pending input.

## 8. Units

Process:

- The units run through unit 7 with no demo for the user between
  them. One closing demo comes at the end.
- For a visible change, the designer reviews key screenshots in
  light and in dark before the unit is reported.
- The visual references are recorded once, at the very end, after
  the closing demo is approved. Until then a unit runs the visual
  cases that it affects without `RECORD`, and lists their diffs and
  the missing references under "Visual diffs to record" below.
- Each unit runs `make -C koa check` once, at its end.

Each unit has one implementer and lands on `main` alone. After each unit `main` is installable and koa
works: a wire field that the page does not read yet is fine, and a
field that a route requires lands with the page that sends it. The
tests named here fail before the unit.

**1. The fold.** Pure code that nothing calls yet.

Files:

- `koa/records.ts` (shared with the page, no pi import): the ids
  and the name. Take `TopicName`, `TOPIC_NAME_PATTERN` and
  `parseTopicName` from `7a1fb35bd^:koa/records.ts:3-11`, but the
  pattern does not refuse `]`: that was for the removed marker
  syntax in a message's text. A name is 1 to 200 characters with no
  control character, whitespace normalised. So a `!` command's first
  line, cut to 200 characters, is always a name.

  ```ts
  export type TopicId = string & { readonly [topicId]: true };   // parseTopicId(value: unknown): TopicId | undefined, /^[0-9a-f-]{8,36}$/
  export type TurnId = string & { readonly [turnId]: true };     // parseTurnId, the same pattern
  ```

- `koa/koa-records.ts`: `export type Colour = 0 | 1 | 2 | 3 | 4 | 5`
  and `Topic` (section 2). Nothing else of section 2 yet.
- `koa/koa-topics.ts` (new, host only; `SessionEntry` is a type
  import from pi):

  ```ts
  export const TURN = 'koa.turn', TOPIC = 'koa.topic', TURN_TOPIC = 'koa.turn-topic', BASH = 'koa.bash';
  export type TurnDetails = { turn: TurnId; origin: { type: 'topic'; topic: TopicId } | { type: 'turn'; turn: TurnId } };
  export type TopicEdit = { topic: TopicId; change: { type: 'made' } | { type: 'dropped' } | { type: 'name'; name: TopicName; by: 'user' | 'model' | 'command' } | { type: 'archive'; archived: boolean } | { type: 'merge'; into: TopicId } };
  export function turnDetails(value: unknown): TurnDetails | undefined;      // the one parser of a marker's details
  export type Topics;                                                         // plain data that its one owner mutates; its fields are private to this module
  export function noTopics(): Topics;                                         // fresh storage
  export function stepTopics(topics: Topics, entry: SessionEntry): void;      // one entry, in place
  export function touchTopics(topics: Topics, turn: TurnId | undefined, at: number): void;
  export function foldTopics(branch: readonly SessionEntry[]): Topics;        // noTopics(), then stepTopics for each entry
  export function topicList(topics: Topics): Topic[];                          // making order; merged topics absent
  export function nameable(topics: Topics, topic: TopicId): boolean;         // the model may name it
  export function movedTurns(topics: Topics, turn: TurnId): TurnId[];        // unit 4: the turn and the turns that follow its topic
  export function firstTopic(topics: Topics): TopicId | undefined;          // unit 5: the lowest place of the making order that the list has, resolved
  export function mergedTopics(topics: Topics): [from: TopicId, into: TopicId][];   // unit 5: every merged id with its resolved target
  export function hasTopic(topics: Topics, topic: TopicId): boolean;         // it is in the list, itself or through a merge; false for a dropped id
  export function topicOf(topics: Topics, turn: TurnId | undefined): TopicId | undefined;
  export function resolveTopic(topics: Topics, topic: TopicId): TopicId;
  export function newestTopic(topics: Topics): TopicId | undefined;
  export function lineage(topics: Topics, turn: TurnId): TurnId[];             // the turn, then its origin turns
  export function bashTopic(topics: Topics, index: number): TopicId | undefined;  // of the index-th bashExecution message of the branch
  ```

  `stepTopics` reads four things and ignores every other entry:
  a `custom_message` entry with `customType` `TURN` (its `details`
  through `turnDetails`); a `custom` entry with `customType`
  `TOPIC`, `TURN_TOPIC` or `BASH` (its `data`, parsed here; a bad
  shape is ignored); a `message` entry (`at` from
  `message.timestamp` for the roles `user`, `assistant`,
  `toolResult` and `bashExecution`; the count of `bashExecution`;
  the first topic's existence and its first user line); a
  `session_info` entry (the first topic's name). The rules are
  those of section 1, "The fold", "A row's topic" (the `!`
  command) and of the colours. Also: a marker with a turn id that
  the fold has is ignored; a second `made` of one topic is ignored;
  a move to an unknown topic is ignored; a merge moves `at` (the
  newer of the two) and keeps the target's colour.
- `koa/koa-topics.test.ts` (new, pure; entries are built by a
  small helper in the test file).

Tests, each with exact values (`assert.deepEqual` on `topicList`
and on `topicOf`):

1. A `made` edit and a marker make one topic; a marker alone, with
   an unknown topic, makes it too.
2. `origin.turn` inherits; a `koa.turn-topic` of the origin turn
   moves the inheriting turn; a `koa.turn-topic` of the inheriting
   turn moves only it.
3. A merge chain A into B, B into C resolves A to C; a merge into
   itself and a merge of an unknown topic change nothing.
4. `archived` across a merge: the target keeps its own state; a
   marker in an archived topic does not restore it.
5. The first topic: a branch with a user message before the first
   marker lists a topic with the id of the branch's first entry;
   `topicOf(undefined)` is that id; a branch that starts with a
   marker has none.
6. The first topic's name: the session's name; with none, or with
   koa's default name "koa" (D13), the first line of the first user
   message; a `name` edit wins.
7. An origin turn that the branch does not hold: the topic of the
   turn before it.
8. `lineage` of a turn two inheritances deep.
9. `colour`: three made topics have 0, 1, 2; after a merge of the
   first into the third, an archive and a rename, the second and
   the third keep theirs; a fourth topic has 3 also after the second
   was dropped; the seventh topic has 0.
10. A `made` topic with no marker is in the list and takes a name,
    an archive and a merge. A `dropped` edit removes it; a `dropped`
    edit of a topic with a marker, or with a paired `!` command,
    changes nothing. `made`, `dropped`, `made` of one id lists the
    topic again with its first colour and name, and `hasTopic` is
    true, false, true; `made`, `made`, `dropped` leaves it dropped.
15. `nameable`: true with no name and with a name `by: 'command'`;
    false after a name `by: 'user'` or `by: 'model'`, and for the
    first topic.
11. `at`: an assistant message entry after the marker moves its
    topic's `at` to `message.timestamp`; a custom entry does not;
    `touchTopics` gives the same value as the step of that entry.
12. `bashTopic`: two `koa.bash` entries and two `bashExecution`
    messages pair in order, through a merge; a third message with
    no pair has the topic of the turn before it.
13. `foldTopics(branch)` equals a fresh `noTopics()` stepped one
    entry at a time (compared through the read functions), for the
    branch of each test above.
14. The parsers: a bad id, a name with a control character or over
    200 characters (a name with `]` is taken),
    and a marker's details with a missing `origin` are refused.

Delete: nothing.

**2. Turns, the gate, the state.** `createGate`; the marker; the
turn cursor and `topic` in `koa/koa-transcript.ts`; `topics`, `turn`,
`held` in the state (`compose`, `koa/koa.ts`); `/prompt`'s `topic`;
the queue routes with their `topic`; the abort inside the host's
switch; the guideline and the `context` handler; the `!` command's
topic. The page changes in the same unit, so `main` works: it sends
`topic` in `/prompt` and in the queue routes (a module variable
until unit 5: the newest topic of `state.topics`, else a minted
id), and drops its aborts before a switch. Every session then has
one topic, and the page shows every row as today. Tests: `koa/koa-program-topics.test.ts`
(the program fixture, scripted model): a prompt writes the marker
and its rows carry the topic, the same after a rebuild; while a
turn runs in A, a prompt in B answers `queued`, is in `held`, the
model's next request has no steer, and after A's end a turn runs in
B with B's marker; a prompt in A steers; a take-back in B returns
the held prompt; a prompt without `topic` is 400. The event orders
of section 4 with the real pi: two prompts of one topic while the
first is in its preflight (a fixture extension whose `input`
handler waits for a gate) make one marker and one run, and the
second joins after `agent_start`; a joining prompt whose `input`
handler the fixture holds until A's run settles starts no second
marker, its reply has A's topic, and a prompt held for B starts
only after that run; a prompt held for B is sent after the user
selected a subagent's view, and is not lost; a prompt during `/compact` is
held and runs after it, and an automatic compaction inside a
running turn of A does not start a held prompt of B before A
ends (pi checks the threshold after the run's last reply, before
`agent_settled`: the fixture's settings have `compaction.
keepRecentTokens` 1, an earlier turn gives history to cut, and A's
reply reports 90000 prompt tokens against the fake model's window
of 100000; the summary request is gated; the ordered state records
then show `working: false` with B still held before any record
with B's `turn`); a session switch from a running
turn with a held prompt starts no turn in the old session, and a
cancelled switch starts it; a stop starts the held prompt; a
take-back of a new topic's only held prompt appends `dropped` and
the topic leaves `topics`, and a take-back in a topic that had a
turn does not; a `!` command in a new topic names it with its
first line; a held
`!` command typed in B while A's turn runs has B's topic on its
card and on its row, the same after a rebuild; a held
prompt's new topic is in `topics` with its colour, and keeps the
colour after its turn starts; a `handled` command leaves `idle` and the
next held input starts; a session switch drops a held prompt; the
state's `at` is the reply's `message.timestamp` after the reply,
with no rebuild, and a rebuild gives the same value. The `context`
handler: the model's request has the marker as `[topic <id>: not
named yet]`, written from the fold and not from the stored content;
a forked child's request has no marker; after a compaction the request has a marker
before its first kept message. Pure, `koa/koa-topics.test.ts`: the
gate's states with a fake `send`, and here also the failed
preflight: a `send` that rejects in `starting` gives `idle`, the
next held input starts, and the error goes to the caller or to
`failed`. It has no test with the real pi: pi rejects a prompt only
with no model or no auth (`agent-session.js:1763-1776`), `setModel`
refuses a model with no key (:2111), and an input handler's error
is caught, so no fixture can fail one prompt and pass the next
without a hook in the product. The `handled` command covers the
same change of state with the real pi. `koa/koa-prompt.test.ts`: the
guideline.

**3. Inheritance and the split.** `turn` in `ENTRY_AGENT` and in `Job`;
`AgentHost.deliver`; the extension's deliveries through it;
a peer's message enters as `current` until unit 7. Tests,
`koa/koa-agent-fixture.ts`: a
child spawned in turn P of A reports while an unrelated turn of A
runs: the notice is held and starts its own turn with `origin.turn`
P, and it joins when the running turn is P; a
child spawned in A reports while B's turn runs: the notice is held
and then starts a turn whose marker has `origin.turn`; the same for
a job's end. `koa/koa-program-agents.test.ts`: the report's rows
carry A's topic. The split, which fails today: with the root idle,
a job of topic A and a job of topic B end, and a child of topic C
reports, all while the first run's model request is gated (the
test waits for the two other arrivals before it opens the gate; it
does not depend on the order that the OS gives); the session gets
three markers and three runs (the exact order of arrival is a pure
gate test); the messages that each
run's first model request adds to the request before it are the
reply of that earlier request, then that run's marker and its one
notice, and nothing else; and each notice's rows carry its topic.
The three-way split runs on the real pi
(`koa/koa-program-agents.test.ts`), with one lineage case end to
end. The lineage rule itself is a pure gate test
(`koa/koa-topics.test.ts`). The agent fixture has no gate: its
host's `deliver` records the source and the delivery and sends at
once, as the product does for a child, and its tests assert what
the extension decides: the source of each delivery, the `turn` in
`ENTRY_AGENT` and in a job, and that the bookkeeping runs in
`sent`. A custom delivery made while `emittingSettled` is
true is sent only after `agent_settled`, and two such deliveries of
one emission are both sent. `koa/koa-view.test.ts`: `wait`'s list
(two waiters of one event, another event's waiter, `cancel`, the
reset).

**4. The user's changes.** The four routes; `retopic`, which the
page keeps in `items` as it keeps an `annotations` item (so its
cursor passes it), with no row, no run part and no extent, and
does not apply to the loaded rows until unit 5. No page
calls the routes before unit 6. Tests: `koa/koa-program-topics.test.ts`: each
route's entry and state, and its edges (an unknown and a dropped
id 404, a merged id acts on its target, a request with no change
appends nothing, a merge into itself or its own source 400, a
restore of the running topic is taken); a move's ranges do not
hold a `!` command's row of another topic that stands inside the
turn; a held prompt's new topic takes a rename
and keeps it after its turn starts; after a rename, and after a
move of the turn, the model's next request has the new name or
topic in the old marker; a move sends one `retopic`, a merge sends
none and the state has it in `merged`, and a later `/items` has the
new topics after both; a move of a turn sends the
ranges of that turn and of a later turn that inherits from it,
with another turn between them, and a rebuild gives the same
topics; a move with the epoch of before a tree navigation is 409;
archive is
refused for the
running topic.

**5. The page's model and the topic's history.** `koa/page/topics.ts`;
the projection; the per-topic history, with the host's `window` by
topic and the required `topic` of `/items` in the same unit (the
page that sends it lands with it); `Scope.topic`; the memory; the held rows; the
dialog rule; `retopic`. Tests: `koa/koa-scroll.test.ts`: a topic
`scope` event keeps the candidates, restores the saved anchor,
lands at the unread line when the topic has unread messages, and
a message of a topic that is not shown stays unread until shown;
a send in B is held, then a send in A is made and its row lands,
then B's row arrives and is the page's own, and a user row of
another topic takes no slot;
`koa/koa-page.test.ts`: the first topic shows a wide row that
stands before its first own row, a later topic does not, and after
a merge of the first topic its target does; with no topic, "+ new
topic" shows the session's wide rows; a `notify` and a `command` with a topic
are own rows of it and of no other topic; on `newId` a wide row
that arrives shows, stays above the first own row after the send,
and is gone after a leave with no send; a topic with `covered` 200 and `more` false
asks again after a move of seq 10 into it, and shows the row when
the page comes; the projection rule (session-wide rows, an
empty new topic, an errored reply of another topic as its error
line, a row under `covered`), a run joins the steps that are
adjacent in the topic's order, also over hidden rows of another
topic, and holds none of those rows,
the cursor after a `retopic` of seq 10 into a topic covered from
200 still asks from 200, the marks of section 5;
`koa/koa-dom.test.ts`
with a `topics` replay scenario (`koa/testdata/scenarios/topics.ts`;
the removed one is the form): a page that starts with a saved
topic shows only that topic's rows, and a merge of the shown topic
switches to the target with the cover, also when the state comes
before the replayed `retopic` (a reconnect) and when the page
starts with a saved topic that was merged; the queue row of a held
prompt shows only in its topic, a `retopic` moves a turn's rows.
`koa/koa-program-topics.test.ts`: a built-in command typed in topic
A writes its row with A's topic, the same after a rebuild, and it
is in A's window and in no other; typed with an unknown id it
makes no topic; `/items?topic=` returns the
topic's hundred, its session-wide rows and no other topic's row; an
errored reply is in the window of every topic; `/items` without
`topic` is 400. `koa/koa-transcript.test.ts`: the window of a
sparse topic does not cut a run. Until unit 6 a session still has
one topic, so the page shows what it showed before.

Unit 5 also removes `retopic`'s merge variant, which unit 4 landed:
from the host (`feed.retopic` and the merge route's call), the wire
type, the page and unit 4's tests. `retopic` is then
`{ ranges, topic }`, for a move of turns only.

Unit 5 in code. The removed page is the reference for the switch
(`7a1fb35bd^:koa/page/page.ts`: `projections`, `shown`,
`refreshTopicItems`, `filterChanged`).

*The shared rule* (`koa/runs.ts`, used by the host's window and by
the page):

```ts
export type Placed = { kind: WireItem['kind']; topic?: TopicId; stop?: string; error?: string };   // what the rule reads; a wire item and a host item both give it
export function placeInTopic(item: Placed, topic: TopicId): 'own' | 'wide' | 'none';
// own: the item's `topic` is the topic (also a notify or a command that has one, a typed command's
// row). wide: notify and command with no topic, summary, and an assistant item of
// another topic with stop 'error' and an error text (with no text its own topic shows no line either).
// none: every other row of another topic, retopic, and annotations (an annotations item goes with
// its reply). The kind is read first: a retopic item's `topic` is its target, not its place.
export function selectTopicRows<T extends { seq: number }>(rows: Iterable<T>, placed: (row: T) => Placed, reply: (row: T) => number | undefined, topic: TopicId, since?: number): T[];
// ascending seq in; the ORIGINAL rows of the topic out: every own row; every wide row above the
// lowest own row or from `since` on (the caller gives 0 for the session's first topic, and the
// page's D14 seq for a topic that began on "+ new topic"); an annotations row whose reply is a selected own row.
export function shownInTopic(item: WireItem, topic: TopicId): WireItem;
// display only, for the page's projection: an errored assistant of another topic becomes
// { kind: 'notify', level: 'error', text: its error }; every other row is itself.
export type RunContext = { items(seq: number): WireItem | undefined; previous(seq: number): number | undefined; next(seq: number): number | undefined; owners: … };
```

`ownersAt` walks `previous`, `invalidateRuns` walks `next`; no
`at--`, `at++` or `seq - 1` stays in `koa/runs.ts`,
`koa/page/find.ts` or `koa/page/page.ts` (:1803).

The wire and the page's store always hold the original rows; only
the projection's value is the displayed form. The host selects its
own items with `selectTopicRows` (the topic from a cheap function
of the item, not from `wireItem`), counts and finds the run's start
on the selection with the displayed row's run parts (an errored
reply of another topic is a notice there), and only then writes the
selected rows with `wireItem` and one `seen` map, so no row that
the page does not get is serialised.

*The host* (`koa/koa-transcript.ts`): `window(before, topic?)`.
With a topic: go back from `before` over `selectTopicRows`' rule (the
host places its own items with the same function, on the topic
that `wireItem` gives) to the hundredth counted own message, then
to the run's start by `runParts` of the placed rows, and cut the
wide rows under the page's lowest own row. Every answer of
`/items`, with and without a topic, gets `from`: the seq of the
page's lowest row, or `before` for an empty page; `more` with a
topic is "an own row is under `from`". `/items` needs `topic` when
the feed has topics (the root) and refuses it in a child's feed
(400 both ways). The reset and the cursor replay do not change.

*The page's store and view* (`koa/page/page.ts`):

- `items` stays the store of every loaded row. `first` goes; the
  store gets `floor`, the lowest seq of the last reset's window,
  which only a reset sets (a reset with no row: no floor, and
  every topic's `covered` is 0 with `more` false). `after` starts from `floor - 1`
  (:1062, :1087): a topic's older pages are sparse and must not
  move the reconnect cursor.
- `shown(seq): WireItem | undefined` is the one read of the view:
  the row as the topic on the screen shows it, from a `projection:
  Map<number, WireItem>` that `selectTopicRows` and `shownInTopic` fill from the rows at or
  above the topic's `covered`. In a subagent's view the projection
  is `items`. `order` holds only shown seqs. Every read of
  `items.get` that serves rendering, runs, extents, find, copy and
  the scroll's `item` event reads `shown` (:93, :465, :623, :630,
  :872, :937, :939, :1205, :1210, :1316, :1409, :1771, :1800,
  :1803); the reads that serve the store keep `items` (:1038-:1063,
  :1080, :1087, :1606, :1646, :1914). The lookup's `unloaded` case
  (:546) and find's load (:1877) use `order[0]` and the topic's
  `more`.
- A live item: install in `items`; then if it is the newest and its
  place is own, or wide with an own row shown, add it to the
  projection and take the existing incremental path of `accept`;
  an item of another topic takes no render path, only the scroll's
  `item` event with `shown: false`. Every other change (a history
  page, a `retopic`, a topic switch, a reset) builds the projection
  again and takes `refreshItems`' batch path.
- `retopic`: set the new `topic` on the loaded rows of its ranges
  that own a topic; tell the history (below). A merge is not a
  `retopic`: the state's `merged` sets the rows' topics (section 2)
  and, through `topics.state`, the topic on the screen, and the
  page then runs `topicChanged`.

*The topics module* (`koa/page/topics.ts`, no DOM, tested in
`koa/koa-page.test.ts`):

```ts
export function createTopics(deps: { mint(): TopicId; changed(): void }): {
  shown(): TopicId; newId(): TopicId;                       // shown is a topic of the state, or newId
  state(sessionId: string | undefined, topics: readonly Topic[], merged: readonly [TopicId, TopicId][], saved: TopicId | undefined): { selection?: { from: TopicId; to: TopicId }; moves: { from: TopicId; to: TopicId }[] };  // at each state record
  show(topic: TopicId, sending: boolean): { moves: { from: TopicId; to: TopicId }[] };   // sending: the topic that it leaves has a send in flight
  notice(epoch: string, seq: number): void; since(topic: TopicId, epoch: string): number | undefined;   // D14
  resolve(sessionId: string | undefined, topic: TopicId): TopicId;   // through that session's aliases; then a known topic or newId is itself, any other is newId
  aliases(sessionId: string | undefined): ReadonlyMap<TopicId, TopicId>;
  memory(): [sessionId: string, topic: TopicId][];
};
// one record for each session: { shown: TopicId; known: Set<TopicId>; aliases: Map<TopicId, TopicId> }
export function topicFacts(state: RootState, topic: TopicId, unread: number): { working: boolean; waiting: boolean; queued: boolean; unread: number };  // section 5
```

`state`: a saved or shown topic goes through `merged` first. A new
session takes its saved topic if the state has it, else
`newestTopic`, else `newId`; a shown topic that is not in the list
after that and is not `newId` (dropped) becomes `newId`; when `newId` is in
the list (the first send made it), `newId` becomes a new mint.
`page.ts`'s `topic` variable and `topicBody` (:29-:30, :1682-:1684)
read `shown()`.

*D14 in code*. Host: `feed.notify(text, level, topic?)` and
`feed.command(result, topic?)`; the `/prompt` route gives the
request's topic to every handler of a built-in command (`notify`,
`outcome`, `stats`, `announce`, the compaction's row); `wireItem`
writes it through `resolveTopic`. The topics module, which owns
`newId`, owns `since`: `notice(epoch, seq)` records the first wide
row that arrives while the shown topic is a `newId` that the list
does not have; `since(topic, epoch)` reads it and deletes an entry
of another epoch; `memory()` gets it. `show(topic, sending)`
returns `{ moves }`. When it leaves a `newId` that the list does
not have and `sending` is false, it mints a new one, drops the old
id's `since` and returns the move of the old id's draft to it.
With `sending` true (the page passes whether the key that it
leaves has a send in flight) it does none of that: the state that
comes will list the id, and an id whose send made no topic stays
the reserved `newId` with its draft and its rows. A merge and a
drop of a topic remove its `since`; nothing is combined, and the
target's rows follow the normal rule. `selectTopicRows` takes
`since` and selects the wide rows from that seq on.

*The history* (`koa/page/transcript-history.ts`): `before`, `more`
and `filled` become one record for each key, `Map<string, {
covered: number; more: boolean }>`, where the key is the topic in
the root view and `''` elsewhere; an unknown key reads the reset's
values. New dep `topic(): TopicId | undefined`; the request adds
`&topic=`; the answer sets `covered` to `from`. `reopen(topic, lowest?)` sets a
destination's `more` (a move with a row under its `covered`, or a
new alias). `fill`
stops when an answer did not lower `covered`.

*The scroll* (`koa/page/scroll.ts`; the removed diff is the form):

- `Scope` gets `topic?: TopicId`; `scopeKey` is the view and the
  topic.
- The `scope` event with the same view and session: keep
  `unread.candidates` (all not visible) and `transcript`; the mode
  is `{ kind: 'landing', target: { at: 'unread', otherwise } }`,
  where `otherwise` is the saved anchor's landing or the end. It
  is a pending target: at the end of each `reduce`, as the removed
  code did, a landing at `unread` becomes a reader's landing at the
  divider of the first visible unread candidate when there is one;
  until then `place` writes `otherwise`'s target, and a landing
  that settles while it is pending ends as `otherwise`. The shown
  rows report in later batches than the `scope` event, so the page
  is not settled while it holds scroll events that are not reduced.
- The `item` event gets `shown: boolean`. Not shown: with no
  candidate for the seq, an appended counted message gets one
  candidate, not visible, `unread` (or `own`); with candidates,
  nothing changes. Shown: as today.
- The page's own row: one pending send for each topic.
  `unread.pendingSend` becomes `pendingSends`, a list of `{ id;
  topic; after; epoch; state }` (the empty topic outside the root
  view). The page numbers its sends. `submit` (with the id and the
  topic) removes the records of that topic and adds one, so a
  second send in a topic still replaces; `send-result` names the id
  and changes that record only. The `item` event gets the row's
  topic: an appended user row is `own` when an unconsumed record has its
  topic (a record in the state `shown` already took its row and
  only waits for its answer), and takes one such record: one that
  is not `queued` first (a started send's row comes before a
  waiting one's), else the oldest. So a
  send in B that waits, then a send in A whose row lands, leaves
  B's record, and B's row is the page's own when its turn starts
  later, on the screen or not. A merge does not lose a record: the
  page, which owns the aliases, sends the event `merged` with them
  when the state's `merged` changes, and the reducer sets the
  records' topics to their targets; two records can then have one
  topic, and each row takes one. The sent turn's landing and its
  room read the newest record of the scope's topic that is not
  `queued`. A reset with another epoch and a change of view or
  session clear the list; a topic-only `scope` event keeps it.
- `unreadSeqs(state): number[]`, the seqs with an unread candidate;
  the page counts them by `items.get(seq).topic` for the marks.

*The switch* (`topicChanged(from, to)` in `page.ts`, private): it
runs after the model changed, at once and before any render, on the
path of a view switch with no request: `beginTransition()`, save
the draft under `from`'s key,
`transcriptHistory.cancel('request')`, build the projection for
`to`, `refreshItems` (whose scope has the topic; the scroll's
reducer saves the scope that it leaves), put `to`'s draft back,
`fill`. The cover goes on `scrollSettled`, as for a view. Its two
callers: `applyState`, when `topics.state` returns a change in the
same session, and unit 6's `onShow` after `topics.show`. A change of
session keeps the existing transition. Unit 5 adds no control and
no test hook (`koaMetrics` exists only with the metrics meta and
stays so). Two real paths reach the switch before the widget: a
page that starts with a saved topic in its `history.state`, and a
state whose `merged` names the topic on the screen, which shows the
target. The tests and the designer's screenshots use those.

*Memory and drafts*: `PageMemory` gets `topics: [sessionId: string,
topic: TopicId][]`. A draft's key is the view's id, and in the root
view the view's id and the topic's id; for "+ new topic" that id is
`newId` itself, so the first send changes no key and nothing is
renamed. The text and the attachments of a draft use the same key
(`draft.view(key)`), so a topic keeps its attachments as a view
does. The module keeps, for each session, the shown topic, the set of
the topic ids of its last state (ids, not rows) and the aliases of
its `merged`. It is the one owner of the aliases: the rows'
topics, the guard of a send in flight, the scroll's `merged` event
and the key of a draft that gets text back all read `resolve` or
`aliases`, and the page keeps no alias map. A child's state has no
topics, so the root's record stays while a child's view shows, and
an answer that comes then is resolved against the last root state
and goes to the root's draft by its key. `state` returns in
`moves` every id of that session's set that left the list, with
its `merged` target or `newId`; a session's first state has no
moves. The page saves the editor's text when the selection
changes, applies every move to the drafts (`draft.move(fromKey,
toKey)` in `koa/page/attach.ts` moves the chips and the uploads in
progress), and then runs `topicChanged`. A draft whose key has a send in flight does not move until that
send ends: the move waits in the view's record, the send's end
keeps today's rules on its own key (a success clears the draft
only if it is still the sent text), and then the move takes what
is left. So a merge during a send never puts the sent text into
the target's draft, and no text is matched to find it. A draft follows its topic
and is never thrown away: when the
state's `merged` gives a topic a target, its text and attachments
are added to the target's draft; when a topic is dropped, they are
added to `newId`'s draft. An answer that gives text back (a
take-back, a removal's unsent rows, a failed send) goes to the
draft of the topic that the request named, resolved the same way
at the time of the answer: through `merged`, and to `newId` when
the topic is not in the state. So the D10 take-back needs no field
in its answer and no order between the answer and the state: if
the state comes first, the old draft has moved to `newId` and the
text joins it; if the answer comes first, the text is in the old
draft and moves with it. Only the stored form differs: `pagehide` writes `newId`'s
draft under the fixed word `new`, and the start gives that draft
to the page's new `newId` (attachments do not survive a reload, as
today).

*The dock and the marks*: `here = state.view.type !== 'root' ||
!state.turn || state.turn.topic === shown`. The working mark
(`reconcileWorking`) and the dialogs (`dialogs`, `composerBlocked`)
use `state.working && here` and `here`. The queue's rows:
`state.queue` when `state.turn?.topic === shown`, then the `held`
rows of the shown topic, each with "waits for <the turn's topic's
name, or New topic>" and its index in `state.held` for `/queue/remove`
(kind `held`). The `!` cards: those of `state.bash` whose `topic`
is the shown one. `stop` (Escape, the stop) acts on the chat on
the screen, in this order: a running `!` command whose card shows
here is cancelled; else a turn of the shown topic is stopped (after
the take-back of its queue, as today); else the shown topic's held
rows are taken back (`/queue/clear`); else nothing. Today `/abort`
cancels a running command before a turn whatever the page meant,
so it gets a required `target: 'command' | 'turn'` and does only
that: `command` never stops a turn, and `turn` never cancels a
command of another topic. The page never sends `turn` from another
topic's chat.

**6. The widget and the look.** After `webview/ui/topics-list.tsx`
is on `main` (the contract is in section 9, D1). `page.css` imports
`topic-colour.css` and `topics-list.css`; the narrow form's Popup
is koa's (`onOpen`); the focus stays in the composer; Control-Tab
and Control-Shift-Tab change the topic (section 9, D11). The
centred dock of the empty new topic and `data-topic-colour` are in
this unit. koa mounts it
(`mountTopics` in `koa/page/topics.tsx`, as `mountPath`), feeds it
the model of unit 5 and connects its events to the routes; the drop
of a topic on a user message is koa's (the transcript is the
target). Tests: `koa/koa-dom.test.ts`: a click shows the topic, a
rename, an archive, a merge and a move send their requests;
`onOpen` shows the Popup with the list, and a choice closes it; the
composer has the focus after a choice; a send in A is pending,
the user shows B through the widget and sends, and A's answer
comes while B shows: B's view does not move and A's record gets
the result (unit 5 cannot reach this without a control);
Control-Tab from the
composer shows the next topic of the list, wraps through "+ new
topic", skips archived topics, leaves the focus in the composer
and does not open the narrow list; `data-topic-colour` is the
topic's index, and `new` on "+ new topic"; a take-back of a new
topic's only held message shows "+ new topic" with the text in its
draft; the
root has the empty-topic class only with no row and no held
prompt, and loses it at the submit and at the first row of D14; a
peer's inbound message is a drop target of the move; a
visual fixture `Topics` with one capture for each of the mockup's
ten screens, and a geometry case: a switch to another topic and
back gives the same row boxes and scroll position, for a reader
and for a follower (`make -C koa visual ONLY=Topics`, with no
`RECORD`; see "Process"); `koa/koa-build.test.ts`'s byte cap moves by the component's
size.

Unit 6 in code. `koa/page/topics.tsx`: `mountTopics(host): {
render(model | undefined): void; closeMenu(): boolean }`, as
`mountPath` in `koa/page/path.tsx` (a React root, `flushSync`, a
`register` for the close). The model is plain data that the page
makes from unit 5's module and `topicFacts`: `{ rows: TopicRow[];
current; newId; form; onShow; onName; onArchive; onMerge; onDrag }`.

- **Rows and order.** The topics module gets the order (it owns the
  selection): for each session a list of ids, sorted by `at`, newest
  first, at the session's first state and at the page's own submit;
  between them a new topic goes to the top and a topic that left
  goes out. The page gives the rows in that order and
  `TopicsList` puts the archived ones last (`topicOrder`).
- **Control-Tab** uses that same order of koa (the `newId`, then the
  live rows), not the order that the component holds while the
  pointer is over it; the two differ only if the user sends while
  the pointer rests on the widget, and koa's is then the newer one.
- **Form.** The page decides it at its resize: `wide` when the
  pane's width is at least 960 design px (`--px` is the terminal
  font's size / 13, read from the computed style), else `narrow`.
  Wide: an `aside` beside the transcript, placed as the mockup's
  `.kt-topics`. Narrow: one row at the pane's top in the path row's
  place, as `.kt-line`; a subagent's and a job's view have the path
  row and no topics host. The transcript's top padding counts that
  row as it counts the path row.
- **The narrow list.** As `PathView`'s menu: `onOpen(word)` stores
  the word and its rectangle; the view renders the library's `Popup`
  at it with a second `TopicsList` in the `wide` form; a choice, a
  click outside, a change of the layout or of the form, and
  `closeMenu()` close it. The popup's list gets no focus; the
  page's Escape calls `closeMenu()` first, where it calls
  `pathRow.closeMenu()`.
- **Focus.** koa never gives the component the focus, and takes it
  back: after each callback of the component the page focuses the
  composer, and a `focusin` on the topics host whose target is the
  listbox itself (the component focuses it when a rename ends with
  Return or Escape) does the same. The rename's own input keeps the
  focus while the user types in it; the page's key routing already
  leaves a text input alone.
- **Callbacks.** `onShow`: `topics.show(id, sending)` and
  `topicChanged`. `onName`, `onArchive`, `onMerge`: their routes; an
  error is the alert line. `onDrag(id)`: while an id is dragged, the
  rows of the transcript that can take it (a user message, a peer's
  inbound message, each `movable` and of another topic than the
  dragged one) are drop targets. The wire does not carry a row's
  turn, so the wire's `user` and `agent` items get `movable:
  boolean` in a feed with topics: the host's item has a turn (a row
  from before the first marker has none); a drop sends `/topics/turn` with
  the feed's epoch and the row's seq.
- **Colour and the centre.** `data-topic-colour` on `#transcript`
  and `#dock` in the root view (`new` for an id that the list does
  not have); the root's class for the centred dock while the shown
  chat has no row and no held row (section 3).

**7. The small model: the name and the classifier.** `Small`, the
setting, `nameTopic` and the gate's call of it; the `peer` source,
the gate's pending input, `peerTopic`, and `agent` in the result
details of `message_agent` and `spawn_agent`. Tests, `koa/koa-program-topics.test.ts`: the scripted
provider answers the naming request and the state gets the name; a
user's name that comes first stays; a topic that a `!` command
named gets the model's name at its first turn; a failure gives one warning and
no name; two fast turns of an unnamed topic make one naming
request; an answer that comes after the topic was merged writes
nothing. `koa/koa-agent-fixture.ts` with the scripted provider
(`koa/koa-fake-provider.ts`, which refuses a request that its script
does not expect): a peer's message with the answer `2` starts its
turn in the second listed topic, and the request holds the topics'
numbers, names and newest messages, the evidence line and the
message; `none` starts a new topic, and one naming request follows
with the peer's text; an answer that is no number and a number of
no topic each give a new topic and one warning (the deadline is a
pure test: `peerTopic` and `nameTopic` take it as an argument, and
a `Small` that never answers with a deadline of a few ms gives a
new topic, or a rejection, and an aborted signal; no test waits
for the product's 5 s); with `off` there is no request and no
notice; an archived topic is not in the request; a user's
prompt, a child's report and a job's end make no classifier request
(the script expects none, so one would fail the test). The result details of `message_agent` and `spawn_agent` hold the
recipient's session. Pure, `koa/koa-topics.test.ts`: the parser's
cases; with a `peerTopic` that the test resolves: a later user
input starts its turn while a peer input is pending; the peer input
then starts its own turn; it joins a running turn of its answered
topic; a reset aborts the call.

Unit 7 in code.

*`Small`* (`koa/koa-topics.ts`: the type, `nameTopic`, `peerTopic`,
their prompts and parsers; no pi import but types). The tree
(`koa/koa-agents.ts`) makes the one value, because it owns the
shared `ModelRuntime` and the startup settings:

```ts
type SmallSetting = { type: 'off' } | { type: 'model'; provider: string; id: string } | { type: 'invalid'; setting: string };   // koa.topics.model, parsed once at the tree's start
export type Small = { complete(context: Context, signal: AbortSignal): Promise<string> };   // rejects on an unknown model, an error stop, a tool call
```

`off` gives the view `small: undefined`. `invalid` and an unknown
model give a `Small` whose `complete` rejects with the setting's
text, so the one-warning path reports it. The view gets `small` and
the two deadlines as options (`TreeOptions.namingDeadlineMs`,
`classifierDeadlineMs`); a child's view gets none.

*Naming* (owner: the view; the gate only says when). `createGate`
gets `named(topic: TopicId, text: string): void`, which it calls
after `mark` for a topic that is `nameable`, with the text of the
input (`Input` gets `text?: string`: the prompt's text, or a
delivery's body). The view keeps `naming: Map<TopicId,
AbortController>`: it starts no call while one is there, aborts on
the user's name, a merge or a drop of that topic (in `editTopic`)
and on `resetSession`, and writes the answer inside `view.serial`:
the `name` edit `by: 'model'`, only when the session is the same
and the topic is still `nameable`. A failure is the view's one
warning for the process (`Topic names: …`), shared with the
classifier.

*The peer source*. `TopicSource` gets `{ type: 'peer'; from:
AgentRef; relation?: Relation; text: string; steer: boolean }` (the
relation is in the classifier's request; a steer can have none). The extension gives it
where it gives `current` for an agent's message today: `inherited`
(`koa/koa-agent.ts:1652`) returns it when the sender is not an own
child, for `deliverAgentMessage` and the `steer` case; the user's
inbox message, a system notice with no child and the command line
stay `current`.

*The gate* (the held list stays one list; no second queue). A held
entry is `{ input; topic: TopicId | 'pending' }`. `createGate` gets
`classify(sender: { from: AgentRef; relation?: Relation }, text:
string, signal: AbortSignal): Promise<TopicId | undefined>` (the view binds `peerTopic` to its
fold, its items, its branch and `small`).

- A `peer` input with `steer` true in `running`: `current`, no call.
- Any other `peer` input: push it as `pending` at its place and
  call `classify` with a signal that `reset` and a tree navigation
  abort. Its settlement is a step on the chain: `undefined` becomes
  `options.id()`; an unknown topic is `made`; the entry gets its
  topic; then the same decision as for every held input (start if
  `idle`, join if it may, else stay). A rejection cannot happen
  (`peerTopic` does not throw); an aborted call removes the entry,
  and a tree navigation starts the call again for it.
- Each "take the oldest held input" skips a `pending` entry.
  `held()` and `takeBack` never show one. `reloadBusy` counts it.

*Evidence*. The result details of `message_agent` (both returns,
`koa/koa-agent.ts:2201`, :2207) and of `spawn_agent` get `agent:
AgentRef`, the resolved recipient (session, or pane). `peerTopic`'s
evidence line reads the branch for the newest of: an inbound custom
message whose `details.agent` is the sender, or a tool result with
that `agent`; its turn's topic, if it is live, is the line.

**Docs** (the manager, after unit 6, and again after unit 7): the sections "Views",
"Transcript model", "The scroll contract" and "Composer, commands
and queue" of `docs/design-koa.md`, and a section "Topics"; this
plan is then deleted.

Delete: nothing of the removed feature is in the tree. Do not bring
back `koa/topic-run.ts`, `koa/text.ts`'s marker scan, `list_topics`,
the topic index of the transcript, or `koa/page/topics.ts`'s chips
and filters.

### Visual diffs to record

Each unit adds its lines here: the fixture and capture, and whether
it is a diff or a missing reference. They are recorded together
after the closing demo (`make -C koa visual ONLY=… RECORD=1`).

Unit 5, second run (the failed and blank cases only, no `RECORD`):
pass 122, diff 5, missing 8, errors 5.

- `MISSING Topics/alpha-light`
- `MISSING Topics/alpha-dark`
- `MISSING Topics/beta-light`
- `MISSING Topics/beta-dark`
- `MISSING Topics/moved-light`
- `MISSING Topics/moved-dark`
- `MISSING Topics/merged-light`
- `MISSING Topics/merged-dark`
- `DIFF Transcript/banglight max_delta=254 actual=1920x1400 reference=1920x1400`
- `DIFF WorkedRun/failedlight max_delta=130 actual=1360x1114 reference=1360x1114`
- `DIFF WorkedRun/faileddark max_delta=139 actual=1360x1114 reference=1360x1114`
- `DIFF NarrowStates/narrow-details-light max_delta=dimension-change actual=832x52 reference=832x872`
- `DIFF Agents/agents-in-light max_delta=189 actual=1328x394 reference=1328x394`

Unit 5, third run (`Topics` and `WorkedRun` only, after the fix of
the provider error's styling, no `RECORD`): pass 12, diff 2,
missing 8, errors 0. The two diffs are the `WorkedRun` lines above
with the same values, and the eight missing are the `Topics`
captures above; the list does not change.

Unit 5, fourth run (no `RECORD`), the lines that it adds
(`Transcript/banglight` is in the list above with the same values):

- `DIFF Transcript/main-400light max_delta=254 actual=800x1400 reference=800x1400`
- `DIFF Transcript/bangdark max_delta=189 actual=1920x1400 reference=1920x1400`
- `DIFF Transcript/main-400dark max_delta=178 actual=800x1400 reference=800x1400`

Unit 5, last run (`Notices` and `SubagentView`, no `RECORD`): pass
10, diff 0, missing 0, errors 0.

State after unit 5's last changes (the implementer's report). Seven
of the eight diffs above were faults of the fixtures' readiness and
are equal to their references again (`Transcript`, `WorkedRun`,
`NarrowStates`: pass 29, diff 0). What is left to record or decide:

- the eight `MISSING Topics/…` captures above;
- `DIFF Agents/agents-in-light`: to record. It is not an artifact:
  the fixture's rows jump from seq 4 to seq 7, which the feed never
  does. The old run walk stopped at that hole; the walk over the
  shown order joins seq 7 to the run, so the run's line names one
  more recipient ("@ko-pi"), and the descenders of the added text
  reach the crop's top 3 px. The component's bounds are the same.

Unit 6 (no `RECORD`; the runs end with no error and no diff). The
geometry case of `TopicsWidget` is an assertion with no capture, and
it passes for a reader and for a follower. The eight `MISSING
Topics/…` captures of unit 5 are still to record. New, to record:

- `MISSING TopicsWidget/main-light`
- `MISSING TopicsWidget/main-dark`
- `MISSING TopicsWidget/fresh-light`
- `MISSING TopicsWidget/fresh-dark`
- `MISSING TopicsWidget/unnamed-light`
- `MISSING TopicsWidget/unnamed-dark`
- `MISSING TopicsWidget/rename-light`
- `MISSING TopicsWidget/rename-dark`
- `MISSING TopicsWidget/merge-light`
- `MISSING TopicsWidget/merge-dark`
- `MISSING TopicsWidget/move-light`
- `MISSING TopicsWidget/move-dark`
- `MISSING TopicsWidget/session-light`
- `MISSING TopicsWidget/session-dark`
- `MISSING TopicsWidget/waiting-light`
- `MISSING TopicsWidget/waiting-dark`
- `MISSING TopicsWidget/narrow-light`
- `MISSING TopicsWidget/narrow-dark`
- `MISSING TopicsWidget/narrow-open-light`
- `MISSING TopicsWidget/narrow-open-dark`

### The order and `main`

- After unit 2 every session has one topic: the page sends the
  newest topic, the first message of a session makes it, and no
  other source makes one. The page shows every row.
- Units 3 and 4 add no way to make a second topic (the routes have
  no caller; a peer's message is `current`).
- Unit 5 projects by topic. With one topic that is every row.
- Unit 6 gives the user the widget: from here a session can have
  several topics. A new topic reads "New topic" until the user
  names it.
- Unit 7 adds the model: the names, and a peer's message can make
  a topic.

### Follow-up, not in this effort

- The phone (`ios-native`): its decoder needs the item kind
  `retopic`, and its requests need the required `topic` (`/prompt`,
  `/items`, the queue routes); it must project by topic (section 2,
  "iOS"). Its decoder ignores the state's new field `merged`, so it
  needs nothing for it beyond this list.

## 9. Open questions

### For the user

None. The answers (2026-12-11), which the plan has:

- U1: a classifier that fails, times out or gives no usable answer
  gives a new topic; the deadline is 5 s.
- U2: a report that the running turn did not cause waits for its
  own turn, also inside one topic.
- U3: the phone is a follow-up; the units land on `main` one by one.
- U4: a message with no choice goes to the running turn's topic,
  else the newest topic, else a new one.
- U5: a subagent keeps the topic of the turn that spawned it.

### For the designer

The user approved the look (2026-12-11): colours in form D, the
topic on the screen as a band in the widget, the centred composer
of the empty new topic. The designer answered D1 to D9
(`NOTES.md`, "Answers to the plan's questions D1 to D9"; the
designer's, not the user's), and the plan follows them:

- D1: the contract, as the component has it
  (`webview/ui/topics-list.tsx` and `webview/ui/topic-row.ts` in
  `~/Workspace/kido-webview-ui`, not on `main` yet):

  ```ts
  TopicsList { rows: readonly TopicRow[]; current: string; newId: string; form: 'wide' | 'narrow';
               onShow(id); onName(id, name); onArchive(id, archived); onMerge(from, into); onDrag(id | undefined); onOpen?(word: HTMLElement) }
  type TopicRow = { id: string; name: string | undefined; colour: 0 | 1 | 2 | 3 | 4 | 5; archived: boolean; working: boolean; waiting: boolean; queued: boolean; unread: number; at: number };
  ```

  koa gives the facts of each row and the order (the newest
  activity first, changed only at the user's own send). The
  component ranks the marks, formats the time, shows "New topic",
  holds its order under the pointer, and owns the rename field,
  the "×" and "↺", and the keys of D11. The narrow form is only the
  top row: a button that calls `onOpen(word)`; koa then shows the
  library's Popup at that word with the component inside in its
  `wide` form.
- D2: the landing of section 3. D3: session-wide rows from the
  topic's first row on; a `!` command belongs to its topic
  (section 1). D4: "working" is the root's turn only; a topic with
  background work can be archived. D5: Escape and the stop act on
  the topic on the screen only. D6: a draft for each topic. D7: the
  first screen. D8: the first topic's name (section 1).
- D9, with the user's change: `data-topic-colour` on the transcript
  and on the dock is `"0"` to `"5"`, or `"new"` on "+ new topic",
  which has no topic colour (neutral grey; the colour comes with the
  first send). So the state has no `nextColour`. koa's `page.css`
  imports `topic-colour.css` and `topics-list.css`.
- D10: a topic whose only message is taken back before its turn
  started goes away (the `dropped` edit, section 1). The page then
  shows "+ new topic" with the text in its draft. A topic that had
  a turn stays.
- D11 (revised): the widget is not a Tab stop (the component sets
  `tabIndex` -1), and koa never gives it the focus; its own keys
  (Up, Down, Return, F2, Delete) stay for a later use. koa's keys,
  in `koa/page/page.ts`'s keydown handler before its plain Tab rule
  (:2269): **Control-Tab** shows the next topic down the widget's
  list and **Control-Shift-Tab** the one before. The list is "+ new
  topic" and the live topics in the widget's shown order, and it
  wraps. The focus stays in the composer. The same keys work in the
  narrow form, and do not open its list. Rename, archive, restore,
  merge and move have no keys now.

  Control-Tab and Control-Shift-Tab reach the page in Kido's page
  pane, and the web view keeps the first responder: the app's test
  `WebviewPaneTests/testControlTabReachesPage` pins it.
- D12: the first line of a `!` command names the topic that it
  makes, with no model call; the topic's first turn asks the model
  unless the user renamed it (`by`, section 1).

- D13: koa's default session name "koa" is not a name: an old
  session's first topic takes the first line of its first message,
  and only a name that the user gave counts.

Still open:

- D14 is closed: a typed command's row belongs to its topic
  (section 1), and "+ new topic" shows its own typed rows and the
  notices that arrive while it is on the screen (section 3).
- The designer owes keys for rename, archive, merge and move,
  later.
