# koa: the topics of a turn

Status: design, not started. This plan changes
[design-koa.md](../docs/design-koa.md), "Topics" ("Rows", "Where the
work shows", "Topics of work", "The agent's posts") and "Background
jobs". The line numbers are those of `main` at 4dbfcacfd.

## The fault

The filing of the root's work (`koa/runs.ts`) cuts only at messages:
a user's message, a post, an input with no topic. A report of a
child and a notice of a job carry the topic of their work
(`details.topic`), and the row has that topic, but the filing treats
the row as inert. So:

- A turn that a report or a job's notice starts has no start of its
  own. Its work joins the segment of the turn before it: it shows in
  the topic of that turn's last post, or stays in the open segment
  of a turn that made no post.
- A `bash` call that moved to the background has no topic, so its
  row is unfiled and the turn that its notice starts has no topic.

## The rule

A turn is the root's work from one starting row to the next. A
turn has a set of topics, and each member is an exact fact of a row
of that turn:

1. the topic of the row that starts the turn: a user's message, or
   a delivery for a child or a job (a report, a message or steer of
   a child, the notice of its stop, a job's notice or output batch)
   that stands where no turn runs;
2. the topic of each such delivery that enters the turn while it
   runs;
3. the topic of each post of the turn.

Two cases have no exact fact, and there the small model chooses
(the only classifiers): a moved `bash` job in a turn with several
topics, among those topics; and a message with no topic, among the
session's live topics or a new one. Each has a fixed fallback, so
no job and no started turn stays without a topic.

koa stores nothing new for the set: it is a fold of the rows, as
the segments are. A session that was saved before this change has
`details.topic` on its deliveries already, so a rebuild gives it the
same sets. No code handles its older shapes.

### Where a turn starts

- Each user's message starts a turn, also a steer. This is the
  cut that the filing has now ("a segment never crosses a user's
  message"); the work before a steer stays in the turn before it. A
  queued prompt starts its turn when pi delivers it.
- An input with no topic (a peer's message, `ko prompt`) starts a
  turn, as now.
- A delivery for a child or a job starts a turn when no turn runs:
  no row stands before it, or the model's last step before it is
  terminal (`terminalStop` in `koa/runs.ts`). Else it enters the
  running turn. pi delivers a steer after the tool calls of a step,
  and a follow-up after a terminal step, so the rows give the same
  answer live and in a rebuild.
- The transcript decides this once, when it records the row
  (`starts`), because a page that holds sparse history does not
  have the row before. The fact is on the item and on the wire.

Limit: a turn that an abort ends inside a tool call can have no
terminal step. The implementer pins what pi stores
(`koa/koa-pi-topics.test.ts`). If pi stores no aborted assistant
message, a delivery after that abort enters the aborted turn; a
user's message still starts a new one.

### Where the work shows

The post boundaries stay. The set fills only what they leave open:

- A segment that posts end shows in the topics of those posts
  (unchanged). A post is the agent's own statement of where the work
  before it belongs, so a delivery of another topic adds nothing to
  such a segment.
- A segment that no post ends shows in the topic of the row that
  started it and in the topics of the deliveries that entered it
  (user decision; the later rules do not change it).
  For a turn with no post that is the turn's whole set. Its owner
  (`allOwner`) is the first of those topics.
- A delivery inside a turn cuts nothing, so "one work row for each
  turn" and the tail's join hold as now. The delivery's own row
  shows in its topic, as now.
- The open segment, the work line (`nextWork`) and the widget's
  waiting mark take the start row of a turn that a delivery started,
  with no new code: the row is an input with a topic.

Not chosen: the whole set in place of the post boundaries (all work
of a turn in every topic of the turn). It shows the work for topic
A in the chat of B after one post to B, and it removes the rule
"work between two posts keeps its own segments", which the user
approved.

### Listing (user decisions 1 and 2)

- A topic that holds a running job or a live subagent is listed,
  also while it holds no message. The fold owns this fact, not only
  the widget: the view gives the fold the topics of the live records
  (`liveRecords` in `koa/koa-status.ts`), as it gives the queued
  prompts, and `topicListing` reads it. So the page and the host's
  history index agree, which they do not now. `topicSnapshot` loses
  its `kept` argument.
- A row's topic is its topic, listed or not: `listedPlace` goes. Now
  a report of a hidden topic is work of the segment in which it
  stands, and it changes place when the topic gets a message or the
  child ends. With decision 1 a live child's topic is listed, so the
  case is only a topic whose children all ended and that holds no
  message. Its rows and the turns that its deliveries started are
  filed to it and show when it is listed again. A work row still
  keeps no topic listed.
- `spawn_agent` and `async_bash` into an archived topic restore it,
  with no notice, as a post does. A moved job that takes an archived
  topic restores it too. The user can archive the topic again while
  the work runs; then the sidebar rule for an archived topic's child
  (`z`) applies.
- An archived topic is a member of a set like any other. A report
  and a notice do not restore it (unchanged).
- A merge: every edge holds the resolved topic, and
  `history.foldChanged` files the affected turns again, so two
  members that merge become one. A rename changes no id.

### No topicless children (user decision 3)

Every child and job of a root has a topic. The cases for one
without go, with their docs: the widget's "No topic" group
(`unfiled`), the `job?.topic`-less root job, and the clause "that
has a topic" of the `resume_from` exception. `ChildData.topic` stays
optional only because a subagent's own registry has no topics. A
session saved before topics gets no code.

### A job that `bash` moved (user decisions)

`Job.topic` stays one topic. At the move (`promoteJob` for
`{ type: 'bash' }`) a root's job takes a topic from the set of the
running turn, at once, so it never has none:

- one topic: that topic. It is exact, and no model runs.
- several topics: at once, the topic of the row that started the
  turn (the accepted fallback). Then the small model chooses among
  the turn's topics, and its answer replaces the job's topic when it
  differs. It never makes a topic and never names one outside the
  set.

The classifier:

- Model: the one small model, `koa.topics.model` (`Small` in
  `koa/koa-agents.ts` :297, reasoning `low`, no retry), under the
  naming deadline (`namingDeadlineMs`, 15 s), through `completeSmall`
  in `koa/koa-topics.ts`. `off` makes no call. A failure, a timeout
  and an answer that is not a number of the list keep the fallback
  and give the one warning of the process (`topicWarned`).
- It reads: the command (2000 bytes), and for each topic of the set
  its number, its name and the turn's newest row of that topic (the
  start message, a post or a report; 500 bytes each).
- System prompt: "A shell command runs in the background. Choose the
  topic that it belongs to. Answer with the number of the topic and
  nothing else."
- It runs after the move's handoff, so the tool call returns without
  it. Until the answer the job has the fallback: its row stands
  under that topic, and a batch or a notice that goes out meanwhile
  carries it. The answer moves the row once (`options.changed()`).
  A job that ended, a session change and a tree navigation drop the
  answer.
- Record: none. A job does not outlive its process, and each notice
  and batch stores the topic that the job had at its delivery
  (`details.topic`), which is all that a rebuild reads. The
  classifier runs only at a live move, so a replay cannot ask.

The set is read at the move, not at the call's start: no steer
enters during a tool call, so they differ only by posts of the same
step.

### A turn that a message with no topic starts (user decisions)

A peer's or an unrelated agent's message or steer, and a `ko
prompt`, have no exact topic. koa gives each one topic. This is a
guess over all the session's topics from the text alone, unlike the
job's case, where the candidates are exact facts of the turn. The
user can move the row.

- Delivery does not wait. pi gets the message at once, and the turn
  starts with an empty set; its open work shows in every chat as
  open work does. A bash call cannot move before the answer, because
  the naming deadline is shorter than the move's.
- The small model picks one live topic or gives the name of a new
  one. It cannot answer "none". An archived topic is no candidate: a
  guess must not restore what the user put away. A new name that a
  topic has resolves to that topic (`resolveTopicRef`), and restores
  it when it is archived, as work in it does.
- It reads: the sender's name and relation (or "ko prompt"), the
  message (2000 bytes), and the live topics, newest activity first,
  at most 30: number, name, and the first line of the topic's newest
  user message or post (200 bytes).
- System prompt: "A message reached an agent that works in a chat
  with topics. Choose the topic that the message belongs to. Answer
  with the number of the topic, or, when none fits, with 'new: ' and
  a topic name of 2 to 6 words. Answer with nothing else."
- Fallback (accepted): with `off`, a failure, a timeout or an
  unusable answer, the message goes to the topic named after its
  sender, "@NAME", made if absent, found by `resolveTopicRef` as any
  name. With `off` this happens at the message's start, so the turn
  has its topic from the start. A `ko prompt` has no sender; its
  fallback topic has the name "from ko prompt" (user decision).
- Record: the answer is a `koa.message` entry, as a user's move
  writes. A `ko prompt` is a user message, so its key exists
  (`type: 'user'`). An agent's message gets the new key `type:
  'delivery'` (its timestamp and its place among the agent rows of
  that timestamp). The entry occupies the topic, so a new topic is
  listed. The page gets the `retopic` item of a move. A rebuild
  reads the entry; the classifier runs only when a live message with
  no entry starts, so a replay never asks. A koa that ends between
  the delivery and the answer leaves that one message with no topic.
- The message does not count for the post reminder (unchanged).

A turn then has an empty set only in two cases, and neither gets a
reminder: no row starts it (a hidden trigger of another extension),
so its work continues the turn before it, as now; and a koa that
ended between a delivery and its answer, for that one message.

### What does not change

- The Inbox and the unread counts read posts and user messages only.
  A `ko prompt` that gets a topic is that topic's user message.
- The sidebar's records read `Job.topic` and the child's topic
  through `childTopic` in `koa/koa-status.ts`.
- The model's context line reads `details.topic` and the message's
  entry; a moved job's notice and a classified `ko prompt` get their
  line with no new code. An agent's message with a `delivery` entry
  gets its line from that entry.
- `spawn_agent` and `async_bash` keep their `topic` argument.

## The user's decisions on the open points

- A segment that no post ends shows in the topic of its start row
  and in the topics of the deliveries that entered it (A and B).
- Every row keeps its topic, listed or not: `listedPlace` goes.
- A `ko prompt` gets the classifier as a peer's message does, and
  its fallback topic has the name "from ko prompt".

No question is open.

## Unit 1: the filing (koa)

`koa/koa-records.ts`
- :46-47 `Item` `agent` and `job`: add `starts?: true`. :52
  `notice`: add `topic?: TopicId; starts?: true`.
- :62 `Work`: `role: 'start' | 'input' | 'report'` in the variant
  that has `topic`.

`koa/koa-transcript.ts`
- A local `let idle = true` beside `assistant` (:188). The custom
  case (:581-589) reads it into the item (`...(bound && idle ?
  { starts: true } : {})`) for an agent, a job notice, a stream
  batch and a notice whose details have a topic, and sets it false.
  A user row and the start of an assistant item set it false; the
  end of an assistant item (:564, and the branch path) sets it to
  `terminalStop(item.stop)`. The rebuild (:666-670) sets it true.
- :589 the plain notice keeps `details.topic` on the item (the
  notice of a child's stop). :138 `itemTopic`: add `'notice'`.
- :333 and `classify` (:198): no change; `historyFacts` gets the
  item.

`koa/koa-run-feed.ts` :16 `const role = item.starts ? 'start' :
item.kind === 'agent' && isInputForm(item.inbound.form) ? 'input' :
item.topic ? 'report' : 'work'`; a `start` keeps its topic. :62
`extendWork` refuses `start` as it refuses `input`.

`koa/runs.ts`
- :4 `Placed`: add `starts?: boolean`. :14 `Segment`: add
  `joined?: Edge[]`. :23 `Role`: add `{ type: 'joins' }`. :30
  `FilingState`: add `turn: TopicId[]`.
- :9 `isInput`: also a row that starts a turn: `place.kind ===
  'work' ? place.role === 'start' : (place.kind === 'agent' ||
  place.kind === 'job' || place.kind === 'notice') && !!place.starts`.
  With no listed topic it is the topicless input that exists now.
- :24 `filingRole`: after the post case, a row of kind `agent`,
  `job`, `notice`, or `work` with role `input` or `report`, that has
  a topic, is `joins`.
- :32 `fileStep`: `input` sets `state.turn` to the edge's topic or
  to none; `post` adds its topic. New case `joins`: when the
  segment's end is `posts`, open its successor as the `work` case
  does; push the edge to `segment.joined`; add the topic to
  `state.turn`; call `change` with the owner before and after.
  The `input` case calls `change` once for each topic of
  `segmentTopics`.
- :80-84 `segmentInputTopic` gives the distinct topics of `start`
  and `joined`; `segmentTopics` returns them. :99 `allOwner`: the
  first of them. :15 `segmentContext`: add the `joined` edges, so a
  topic's history page holds them.
- :91 `topicMembership`: a `notice` with a topic is `[topic]`.
- :77 `nextWork`: the last post, else the first edge of `start`
  and `joined` that has a topic.

`koa/koa-history.ts` :10 `Facts`, :366 `historyFacts`: pass
`starts` into the place. :99 `changedSegment`: unchanged shape, more
calls. Export `turnTopics: () => frontier.turn` (:357). `update`
(:164) needs no state: `starts` is on the fact and a start row is in
`inputs`.

`koa/page/transcript/store.ts` :23: the shape key of an agent, a
job and a notice includes `starts`. `koa/page/transcript/rows.ts`
:78, :212, :226 use `isInput` and `filingRole`; check that a start
row breaks the run and is its first step.

Delete: nothing but the replaced expressions.

Tests, each fails before the change:
- `koa/koa-transcript.test.ts`, beside :1523: user(A), work, post
  (A), terminal; then a report with topic B (B listed), work,
  terminal, user(A). B's window holds the report and the work after
  it; A's does not. Before: the work is in A's tail. Live and after
  a rebuild, and `compareWindows`.
- Same file: user(A), work, a report of B inside the turn, work,
  terminal, user(A), no post. The work shows in A and B; with a
  post to A before the end, in A only.
- Same file, in place of the test at :1555: a report of a topic
  with no message and no live child keeps its topic; it and the turn
  that it starts show in that topic's window after a post lists the
  topic, and in no other window before.
- `koa/koa-topics.test.ts`: a topic with no message is `live` while
  the view names it as a topic of live work, and `unlisted` after;
  the fold emits the `listing` change both times.
- Same file, beside :1537: the pages of A and B, loaded sparse,
  project as the full feed does (`selectTopicRows` on both), with a
  start row and a joined row.
- A merge of B into A after the second case leaves one topic in the
  segment and in `turnTopics`.
- `koa/koa-pi-topics.test.ts`: what pi stores after an abort inside
  a tool call (the limit above).

Listing, in the same unit:
- `koa/koa-topics.ts`: `setWorkTopics(topics, ids)` stores the set
  in `Data` and emits a `listing` change for each topic that it
  changes; :160 `topicListing` reads it; :80 `topicSnapshot` and
  :114 `topicList` lose `kept` for children (the queued prompts
  stay). `koa/koa-view.ts` calls it when the records change
  (`records.changed`), with the topics of `liveRecords`
  (`koa/koa-status.ts` :69, which loses `keep`).

## Unit 2: the topic of work (koa and `webview/ui`)

It depends on unit 1. It changes `webview/ui/`, so it is not a koa
unit: it runs `scripts/checks.sh`.

`koa/koa-view.ts` :477 `workTopic(text)`: restore an archived topic
(`editTopic` with `archive: false`), as `post` does at :483; move
that restore into the shared `workTopic` at :447 and delete it from
`post`. New `jobTopic(command: string, assign: (topic: TopicId) =>
void): TopicId | undefined`: reads `feed.turnTopics()`; none gives
undefined; one gives it; several give the start row's topic and
start `chooseTopic`, whose answer calls `assign` when it differs and
the session did not change (the checks of `named`, :105-108). Both
paths restore an archived topic.

`koa/koa-transcript.ts`: `turnTopics(): { topic: TopicId; text:
string }[]`, in the set's order: it flushes, reads
`history.turnTopics()` and gives the text of the turn's newest row
of each topic, for the prompt.

`koa/koa-topics.ts`, beside `nameTopic` (:354): `chooseTopic(small,
system, text, count, signal, deadlineMs): Promise<number>`, which
accepts only an integer from 1 to `count`.

`koa/koa-agent.ts`
- :1742, before `promoteJob`: `if (!host.self.parent) job.topic =
  host.self.view.jobTopic(command, topic => { if (job.state.type ===
  'running') { job.topic = topic; host.jobs.changed(); } })`. The
  reload move (:2796) takes the same path.
- :2323 the refusal reads `!params.topic && !existing`; its text
  and the argument's description (:2228) lose "that has a topic".
- :2586 the guideline and the tool descriptions say that work in an
  archived topic restores it, where they name archives.

`koa/koa-status.ts` :26-35: `prefix` keeps `z` for an archived topic
and a topic with no record only. `koa/page/page.ts` :1211-1213,
:1226, `koa/page/topics.ts` (`topicKids`), `koa/page/topics.tsx` :9
and `webview/ui/topics-list.tsx` :8, :62, :92, :152 lose `unfiled`
and "No topic", with the tests at `webview/ui/topics-list.test.tsx`
:221-236.

Tests, each fails before the change:
- `koa/koa-agent-bash.test.ts`, beside :10: a root's moved call in
  a turn with one topic gives that topic on its notice, with no
  model call. With two topics and a small model that answers "2",
  the job has the start topic at the move and the second topic
  after the answer. With `off`, a timeout, a failure and the answer
  "3" it keeps the start topic; the failure warns once.
- `koa/koa-agent-topics.test.ts`: `async_bash` and `spawn_agent`
  into an archived topic restore it; a resume of a recorded child
  with no `topic` argument keeps its topic.
- The status test: the moved job's record is under its topic's
  record, and moves with the answer.
- `koa/koa-program-topics.test.ts`: a rebuild of a session with a
  moved job's notice makes no model call.
- `make prompts`.

## Unit 3: messages with no topic (koa)

It depends on unit 1.

`koa/koa-topics.ts` :9, :41-43 `MessageTopic` and `MessageKey`: the
variant `{ type: 'delivery'; at: number; index: number }`;
`messageKey` and `messageTopicEntry` (:53) take it;
`deliveryTopic(topics, at, index)` beside `messageTopic` (:44).
`classifyMessage(small, sender, text, rows, signal, deadlineMs):
Promise<{ type: 'topic'; index: number } | { type: 'new'; name:
TopicName }>` beside `nameTopic`, with `parseTopicAnswer` for the
name.

`koa/koa-transcript.ts`: an agent item gets `index` as a user item
has (:577, `userIndices`); :138 `itemTopic` for an agent row is
`item.topic` (the details) or else `deliveryTopic`; `messageAt`
gives the `delivery` key, so `retopic` (:873) and the lookup of
`foldChanged` (:214) serve it.

`koa/koa-view.ts` :314-322: at the `message_start` of a user
message with no send, and at the end of an agent's message whose
details have no topic, in a root: with no small model, place it in
the fallback topic at once; else start `classifyMessage` and place
its answer or, on a failure, the fallback. "Place" is one function:
resolve (`workTopic` for a name, which also restores), append the
`koa.message` entry, `feed.retopic`, publish. The checks of `named`
(:105-108) guard a late answer.

`koa/koa-agent.ts` :2574-2579: the context line of a custom message
with no `details.topic` reads `deliveryTopic`.

Tests, each fails before the change:
- `koa/koa-program-message-topics.test.ts`: a `ko prompt` and a
  peer's message are delivered before the model answers; the answer
  "2" files the row and its turn to the second live topic; "new:
  Build fixes" makes and lists that topic; an archived topic is not
  in the prompt. With `off`, a timeout and a bad answer the row goes
  to "@NAME" (a `ko prompt` to "from ko prompt"), made once and
  found again by the next message.
- Same file: after a rebuild the rows have the same topics and the
  model was not called.
- `koa/koa-topics.test.ts`: the fold of a `delivery` entry, and the
  newest entry wins.
- `make prompts`.

Docs (the manager, over the three units): "Identity and entries"
(the `delivery` key, the message with no chat), "Rows", "Where the
work shows", "Topics of work", "The small model" (it now has three
uses), "The page" (no "No topic" group), "Background jobs", "Status
records" and "Limits" (the phone).

## Unit 4: the phone (branch `ios-native`)

`ios/App/Koa/KoaRecords.swift` decodes `starts` on agent, job and
notice items and the work role `start`.
`ios/App/Koa/KoaTopicProjection.swift` (:55-95, :156) takes the same
step as `fileStep`: `isInput` for a start row, `joins`, the topics
of a segment with no post. Until then the phone files as before
this change, and its chats can differ from the page's for turns
that a delivery starts.
