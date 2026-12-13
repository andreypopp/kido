# koa: the root agent posts messages into topics

Status: final design; every product question is decided by the
user. No code exists. A manager builds it on a branch.
The look follows the designer's written notes; the user wants no
mockup ("The look").

## The request

1. In a ROOT session the agent's regular text is no longer a
   transcript message. A tool `post_message(topic, message)` is the
   only way in which the root agent talks to the user. The regular
   text stays visible, but only as an "output" step of a run.
2. A tool `list_topics()` tells the agent which topics exist.
3. An archive and an unarchive of a topic send a notice to the agent.
4. Subagents do not change: no topics, text as messages, the report
   path as it is.
5. The root's prompt says that the agent works in a chat with topics,
   as Zulip has, and must post into the right topic.

The base is `f027ced93`. It has no `list_topics` and no shared topic
formatter: the only formatter is the local `label` of the `context`
handler (`koa/koa-agent.ts:2563`). It moves into `koa/koa-topics.ts`
as the one formatter.

## The user's decisions

1. A post does not end the turn. The agent can post several
   messages, into different topics, in one turn.
2. A turn has NO topic. Topics only organise the messages between
   the user and the agent: a user's message has the topic of the
   chat that sent it, and a post has the topic that its `topic`
   argument names. No turn marker, no topic of the current turn, no
   move of a turn. Everything that served only the topic of a turn
   goes.
3. `async_bash` and `spawn_agent` get a `topic` argument, required
   for the root agent only and absent for a subagent. The job's
   notices and the subagent's reports carry that topic. This
   replaces the inheritance from the spawning turn, also the fix of
   `f027ced93`. A resume and `message_agent` keep the child's
   recorded topic.
4. A composer message goes to the agent at once, from any topic,
   and steers the running turn.
5. The hidden `[topic …]` line stands before each user message and
   before each delivery of a job or a subagent that has a topic.
6. The topics widget shows no working dots.
7. A turn that ends with text and no post shows nothing more than
   its `output` step: no nudge and no hint row.
8. `post_message` can make a topic: an unknown name makes one.
9. A post into an archived topic is accepted and restores the topic.
10. No `voice` field. In a root session every assistant text is an
    `output` step, also the replies of older sessions.
11. Root sessions lose the question controls of `pi-infer-questions`
    until a later change.
12. The phone's decoder is deferred, as the other topic changes are.
13. No mockup. The page unit follows the notes of "The look".
14. A run's steps (thinking, output, tools) show in EVERY topic's
    chat, for simplicity, for now. The working dots in a chat follow
    the same rule. "+ new topic" stays empty of steps and dots
    until its first send.
15. The move of one message stays, for a user's message and for a
    post.
16. A message of another agent and a `ko prompt` message have NO
    topic and no `[topic …]` line. The agent decides where its
    answer goes, and can make a topic by a post to a new name.
17. Older sessions lose their topics: every message of them shows
    in the first topic.
18. The topics widget reorders on ANY activity, newest first: the
    agent's posts, notices, merges and the user's sends. This
    replaces "the order changes only at the user's own send".
    The user approved the designer's details ("The widget's
    order").

19. The root agent's work steps are partitioned between topics, by
    the posts that follow them ("Where a run's steps show"). This
    replaces decision 14 where the two conflict: only an open
    segment shows in every chat. A segment never crosses a user's
    message.

20. Subagents and jobs show in the topics widget under their topic
    ("Children in the widget"). The user approved the mockup and
    its rules.

## The model

**Messages have topics; nothing else does.** A message is a user's
message or a post. Its topic is stored once, in one entry kind. A
delivery of a job or a subagent carries the topic of its work as a
label, in its own details.

**A post is a row of its own, and it is an assistant message.** The
transcript makes a post an item of the existing kind `assistant`
with one `text` block. So the page handles a post as it handles
prose today, with no new case: rendering, the reveal, patches with a
suffix, unread, the counted message of a history page, find, copy
and quote.

**The model's text becomes a step.** In a transcript that has topics
(the root's), a text block of the model's message is a block of the
new type `output`. Each dispatch on `block.type === 'text'` then
reads prose only, and each `else` branch already makes a step
(`koa/runs.ts:41`, `koa/page/find.ts:24`, `koa/page/page.ts:1197`).
The compiler names the places that need a label
(`koa/page/steps.ts`). A subagent's transcript has no topics, so its
text is prose, also the text that a fork copied from a root; a
copied `post_message` call is there a plain tool step.

**A step belongs to the messages around it.** A run has no topic.
Its steps show in the chats of the posts that end their segment,
else in the chat of the message that started it, and in every chat
while the segment is open. The projection derives this
from the order of the rows; nothing stores it ("Where a run's steps
show").

## Topics of messages

### The entry

`koa/koa-topics.ts` gets one entry kind, `koa.message`, which
replaces the turn marker (`koa.turn`) and the turn's move
(`koa.turn-topic`):

    type MessageTopic = { topic: TopicId; at: number } & (
      | { type: 'user'; index: number } // `at` is the user message's timestamp; `index` counts the user messages of that timestamp
      | { type: 'post'; call: string } // the tool call's id; `at` is the post's time
    );

It is a plain custom entry, so it is never in the model's context
and koa can append it at any time, also inside a run, as it appends
a topic's edit today. The newest entry of a message wins, so a move
is a second entry and needs no kind of its own.

- **A user's message.** pi delivers a queued message later than its
  send, and gives the extension no entry id, so the message's own
  timestamp is the key, as it is for reply annotations. pi stamps a
  queued message with `Date.now()`, and the check on the real pi
  showed two queued messages with one timestamp. So the key is the
  timestamp and the message's place among the user messages that
  have it (`index`, from 0, in the order of delivery, which is the
  branch's order). The transcript counts the same way in a rebuild.
  The `context` handler counts the user messages of one timestamp
  in the context and, because a compaction keeps the newest
  messages, gives them the last of that timestamp's topics. The view
  appends the entry at the `message_start` of the user's message.
  The record of `koa/koa-queue.ts`, which already matches a starting
  user message to its send, gets the topic.
- **A post.** `view.post` appends the entry at the execution.
- **A message with no chat** (`ko prompt`, the command line, a
  message of another agent) gets no entry and has no topic. Its row
  is session-wide, as a step is, and it has no line in the context.
  It is never unread: only a row with a topic is a candidate of a
  topic's count.
- **The first topic** is the chat of a session that has rows and no
  chat. `stepTopics` claims it at a user's, an assistant's or a `!`
  command's message entry when no topic holds a message yet; its id
  is the id of the branch's first entry, as today. So a session
  whose first input is a `ko prompt` has one chat, an older session
  has its first topic, and a session that starts with a composer
  send has none: that send's `koa.message` entry stands before its
  message. A topic-less message that comes later claims nothing; it
  shows in the chats that exist. On the live path pi appends a
  message's entry after its `message_end`, so the view steps the
  fold there with an entry that it makes from the message, through
  the same `stepTopics`; when the branch is still empty, it steps at
  the session's next event, so the first entry's id is the real one.
- **An older session's messages** have no entry, so they are
  session-wide too. A session-wide row shows in the session's first
  topic from the session's start, so they all show there.

The fold keeps one map from a message's key to its topic. A topic is
occupied by its messages and its `!` rows, and its activity is the
newest `at` of them. The colour, name, archive, merge, `made` and
`dropped` rules do not change.

### The line in the context

The `context` handler (`koa/koa-agent.ts:2559`) no longer rewrites
markers. It inserts one hidden line `[topic ID: NAME]`:

- before each user message whose timestamp the fold knows, so a
  message with no topic has none;
- before each custom message whose details have a `topic` (a job's
  notice or output batch, a subagent's message or report, the notice
  of a stopped subagent).

The line is made from the fold at each request, so a rename, a merge
and a move reach the model, at the cost of one prompt-cache break
each, as today. A compaction needs no special case: the handler
writes lines for the messages that the context holds. A child's
handler has nothing to remove.

### Topics of work: `spawn_agent` and `async_bash`

For the root, both tools get `topic: string`, required, resolved by
the one parser ("Topics as the agent names them"). A subagent's
schema has no such argument.

- The child's registry record and the job's record
  (`koa/koa-agent.ts:180`, `:234`) hold `topic?: TopicId` in place
  of `turn?: TurnId`.
- Each delivery that the extension makes for that child or job puts
  the recorded topic in the message's details: the details types of
  `koa/records.ts` get `topic?: TopicId`. The handler writes the
  line from it, and the transcript gives the row that topic: a
  subagent's and a job's row show in the topic of their work, as a
  step of that chat's run.
- A resume and `message_agent` keep the recorded topic. With
  `resume_from` of a recorded child the argument is optional; when
  it is given, it replaces the record, because the agent can give a
  child new work.
- A job that the `bash` tool moved to the background has no topic:
  its notice has no line.
- `inherited` and `messageSource` (`koa/koa-agent.ts:1650`, `:1655`)
  go; `host.deliver` loses its `TopicSource` argument.

## Delivery: no gate

`createGate` goes. Its duties were the marker, the hold of an input
of another topic or lineage, and the peer's topic; none is left. The
root's delivery is the path that a subagent's view has today: a
prompt and a delivery go to pi at once (`koa/koa.ts:682`,
`koa/koa-agents.ts:440`). What stays, in the view:

- **Making a topic.** The first send of "+ new topic" makes the
  topic (`made`), and a take-back or a failed send that leaves it
  with no message drops it. The view does this at the send and at
  the take-back.
- **The name.** The first user message of a topic that the model may
  name starts the small model's call. This is the small model's one
  use.

To check first, on the real pi: what the subagent's path does with a
prompt during a compaction outside a run and between a send and its
run's start, which the gate held. The plan accepts pi's answer (a
queue or a refusal that gives the text back to the composer) and
keeps no hold of koa's own; if pi loses a prompt there, the check
goes back to the planner.

### A composer message while a turn runs

- **The send.** `session.prompt` with the streaming behaviour of the
  user's key: a steer for Return, a follow-up for the follow-up key.
  The chat's topic does not change the mode. The answer is `queued`.
- **The delivery point** is pi's: a steer enters after the tool
  calls of the current model step, before the next request; a
  follow-up enters when the agent would stop. pi gives one queued
  message at each such point.
- **The topic line.** The view appends the message's entry at its
  `message_start`, and the handler writes the line before it in the
  next request. Each user message has its own line.
- **The dock.** Between the send and the delivery the message is a
  queue row, "steer" or "follow-up" as today, only in the chat of
  its topic: `QueuedPrompt` (`koa/koa-records.ts`) gets `topic?:
  TopicId`. The row goes at the delivery, when the message becomes a
  transcript row. `state.held`, `HeldPrompt`, the `held` kind of a
  queue row and the label "waits for TOPIC" go.
- **Escape, the stop and the take-back.** In every chat, in this
  order: a running `!` command of that chat; else, while the
  session works, the stop of the run, which gives the queued
  messages of that chat back to its draft; else nothing. The remove
  button of a queue row takes that row only. pi has only
  `clearQueue` (`koa/koa.ts:727`), so koa clears the queue and sends
  the messages of the other chats again in their order.
- **A send that fails after the clear** gives every message that
  was removed and not delivered back to the draft of its own topic,
  by the rule that drafts have today. A topic that such a message
  made and that now holds no message is dropped, and its draft is
  added to the draft of "+ new topic"; two such topics add their
  texts there in the order of their sends, with a blank line
  between. koa keeps no topic alive for a draft and has no store
  for unsent messages. While a message waits in the queue, its
  topic stays listed, as a held one did.

## Where a run's steps show

The user's decision 19. The rule is derived when a chat is
projected, from the order of the rows, with no stored state. It
extends the one projection, `selectTopicRows` in `koa/runs.ts`,
which the host's history window and the page both use; there is no
second mechanism.

- **A message** is a user's message, a post (a post item that shows
  text; an emptied post item is none) or an input with no topic (a
  message of another agent, a `ko prompt` message).
- **A segment** is the root agent's work between two messages: the
  model's items with their thinking, output and tool steps, the
  step of a post into another topic, and a notice inside the run.
  It starts after one message and ends at the next message of any
  kind. It never crosses a user's message.
- **Posts end it:** it belongs to the topics of those posts, the
  posts between its last row and the next work row. Two posts
  there, to X and to Y, show the segment in both chats.
- **Another message ends it, with no post:** it belongs to the
  topic of the message that started it. This is the work before a
  steer, and the work of a turn that ended with no post before a
  new message came. A segment that a post started (the model's last
  words after its post) belongs to that post's topic. A segment
  that an input with no topic started, or that no message started,
  stays session-wide.
- **Nothing ends it yet:** an open segment shows in every chat. Only
  the newest segment can be open. So no work is filed to a later
  turn's post, and no work stays in every chat for ever, but the
  work that an input with no topic started.
- **An input with no topic** shows with the segment that it starts:
  in the chats of that segment's posts, else session-wide.
- **A subagent's and a job's row with a topic** show in that topic
  and are not part of the rule. They are steps, not messages, so
  they do not cut a segment.
- **While that topic is not listed** (it has no message: it is
  hidden as empty, or a `spawn_agent` made it and no post came),
  such a row is a row with no topic of its own: it is part of the
  segment in which it stands and shows where that segment shows.
  It still cuts nothing. When the topic gets a message, the next
  projection shows the row there. A work row never keeps a topic
  listed: only a message and a `!` row occupy a topic, so the
  widget never shows a topic whose chat has no message. A child of
  such a topic is in no place of the widget until the topic is
  listed ("Children in the widget").
- **A move of a message** changes nothing but the message's topic;
  the next projection gives the segments their new chats. History,
  the live feed and a reconnect use the same projection.

What follows:

- `placeInTopic` cannot decide a model's item alone. The projection
  walks the rows once and gives each segment its topics; a model's
  item is `own` in those topics, or `wide` while its segment has no
  post. The host derives over all its items and then cuts the
  window, so a page's end does not hide the message that ends its
  last segment.
- A topic's history answer is sparse, so the page would miss a
  message of another topic that cuts a segment, and would join two
  segments. So the host's answer for a topic also holds, for each
  segment that it returns, the message that starts it and the
  messages that end it, when they are rows of another topic. They
  are whole rows, not a new record: the page stores them as it
  stores every row of a topic that is not on the screen, and its
  one projection then gives the host's result. They do not move
  the cursor of their own topic, which is what was fetched, so that
  topic does not show them before its own page holds them; they are
  history, so they are never unread. The reset's window, which is
  not filtered, goes back to the message that starts its lowest
  segment, for the same reason.
- When a message ends the open segment, the segment leaves every
  chat but its own: the post's, or the chat of the message that
  started it. In another chat the run that showed the running work
  goes. A folded run has the height of the ending row's slot, so
  nothing moves; an open run takes its steps with it, and a reader
  whose anchor was in it lands at the end. This is the one case in
  which shown rows leave a chat, and "The scroll contract" names it.
- A post's call is emptied in the chat of its topic, where the
  message stands (`shownInTopic`, in flight or ended with no
  error). The step "post to NAME" therefore shows only while its
  segment is in another chat too: a segment with posts to two
  topics, a failed post while its segment is open, and a failed
  post in a segment that goes to the chat of its start.
- A topic's history page holds its messages and the segments that
  are filed to it, so the page is bounded by the topic's own work.
  The limit of the earlier design (every step of the session in
  each page) does not exist.
- An open or session-wide segment shows, in a topic that was made
  later, only from that topic's first row on, by the rule of a
  session-wide row.
- Unread does not change: a step is never unread.
- Find matches a step only in the chats that show it.
- "+ new topic" is not a topic and has no row, so it shows no steps
  and no dots until its first send (decision 14).

**The working dots show in every chat while the session works,**
by the same rule: the running segment is open and is in every
chat, so the dots stand on it where the chat ends in a run,
and on the ending row's slot where it ends in a message. `here` and `workingHere`
(`koa/page/page.ts:35`) become `state.working`; `state.turn` goes.
The stop and Escape work in every chat. A dialog of the agent shows
in every chat. The topics widget shows no dots: the `working` fact
and "waits for you" go from `topicFacts` (`koa/page/topics.ts:60`),
and "queued" and the unread count stay. A topic can be archived
while the agent works.

## Moving a message

The move of a turn goes: `koa.turn-topic`, `movedTurns`, `lineage`,
the origin of a turn, the `movable` flag of the wire.

A move of a MESSAGE stays, for a user's message and for a post. It
is the same route with the same key (the feed's epoch and seq), and
it appends a `koa.message` entry with the new topic.

- It stays because the user can send in the wrong chat, and now the
  agent can post into the wrong topic. A junk topic that a wrong
  name made is fixed with a merge, which exists.
- Each message moves alone. A moved message takes the segments that
  belong to it to its new chat, by the projection. An answer does not follow
  its question: the user moves both.
- The `retopic` item stays as the page's notice of the change, with
  the one row.
  `receivers` in the fold (the topic that got an emptied topic's
  last message) stays.

## Topics as the agent names them

`resolveTopicRef(topics, text)` in `koa/koa-topics.ts` is the one
parser, for `post_message`, `spawn_agent` and `async_bash`:

    type TopicRef =
      | { type: 'known'; topic: TopicId }
      | { type: 'new'; name: TopicName }
      | { type: 'unknown' } | { type: 'ambiguous' };

- A known id is that topic; a merged id resolves to its target.
- Else a name that exactly one topic has, compared without case
  after `normalizeTopicName`, is that topic, listed or hidden as
  empty. A name of two topics is `ambiguous`: an error that holds
  the list.
- Else a text that `parseTopicName` accepts is `new`: the view mints
  an id and appends the `made` edit and a name edit with `by:
  'model'`. A text that has the form of an id and is not known is
  `unknown`, an error with the list: it is a wrong id, not a name.
- A post into an archived topic appends the edit that restores it,
  with no notice. `spawn_agent` and `async_bash` restore nothing.
- `spawn_agent` and `async_bash` make a topic for a `new` name, as
  a post does. That topic has no message, so it is hidden as empty
  until its first post; the parser still finds it by its name and
  the line still names it.
- An empty message is an error.

`list_topics()` returns one string for each listed topic, archived
ones too: `topicLabel(topics, id)`, `topic <id>: <name>`, with
` (archived)` where it applies. The line in the context is `[` +
that text + `]`.

## The post

- **Storage.** The text is the `message` argument of the tool call;
  the topic is the `koa.message` entry of the call. A rebuild makes
  a post item for a call that has a result with no error and an
  entry.
- **The item.** `koa/koa-records.ts`: the assistant item loses
  `turn` and gets `post?: { call: string }`; only a post has a
  topic. The `user`, `agent`, `job` and `notice` items lose `turn`
  too. `Block` gets `{ type: 'output'; text:
  string }`, and the `tool` block of a `post_message` call gets
  `post: { type: 'topic'; topic: TopicId } | { type: 'name'; name:
  string }` beside `agent` and `job`. The `name` kind is a call
  whose `topic` argument named no topic (an unknown id, a name of
  two topics): it holds the given text, cleaned to one line and
  cut, so the page never parses the arguments. Its step is the
  failed "post to NAME" in every chat, NAME as plain text with no
  colour and no link.
- **The stream.** pi parses a tool call's partial arguments on each
  delta (`parseStreamingJson` in pi-ai). `applyAssistant`
  (`koa/koa-transcript.ts:238`) makes the post item, after the
  model's item, when the `topic` argument resolves to a known topic
  and the `message` argument exists; its text grows by patches. The
  schema names `topic` before `message`. A post into a topic that
  the call makes shows whole at the execution.
- **The execution.** The tool calls `host.self.view.post(callId,
  topic, message)`. The view resolves the topic, makes or restores
  it, appends the entry, makes the item if no stream made it, sets
  its final text, steps the fold and sets the sidebar line. The tool
  holds no rule.
- **A failure** empties the post item: its block becomes the empty
  text block, which every consumer skips (`visibleText`). The call
  shows as a failed step.
- **An abort** during the stream empties the post row, as a failure
  does, and the view appends no entry. The check on the real pi
  showed that an aborted assistant message stores the call's
  arguments as `{}`, so a rebuild cannot make the row; the live
  path does the same, and the two agree. The text that came is
  gone from the chat. This is the second case in which a shown
  text goes away.
- **The call's step.** The call stays a `tool` block with `post`
  and its arguments cut as every tool's. It is the step "post to
  NAME" in each chat that shows its segment, but NAME's ("Where a
  run's steps show"). The step holds the text a
  second time because one topic does not load another topic's
  history; the cut bounds it.
- `final` (`koa/koa-transcript.ts:130`): a post item is final when
  its call has a result or will not run.

## What is deleted

- `koa/koa-topics.ts`: `TURN`, `TURN_TOPIC`, `TurnDetails`,
  `turnDetails`, the `turns` map with `Turn`, `resolver`, `ancestor`,
  `topicOf`, `lineage`, `movedTurns`, `touchTopics` by turn;
  `TopicSource`, `Input`, `Held`, `createGate` whole; `peerTopic`,
  `parsePeerChoice`. `TurnId` and `parseTurnId` in `koa/records.ts`.
- `koa/koa-view.ts`: the gate and its options (line 76), `mark`,
  `classify`, the gate's events, `moveTurn` (replaced by the
  message's move), the refusal to archive a running topic (396),
  `turn` in `topicsState` (421).
- `koa/koa-transcript.ts`: the turn cursor (line 139, 377),
  `turnAt`, the `movable` flag.
- `koa/koa-agent.ts`: `inherited`, `messageSource`, the marker
  rewrite and the compaction case of the handler, `turn` in the
  child's and the job's records and in `createJobs`.
- `koa/koa.ts`: the gate's calls (682, 724-739, 840-846, 939), the
  `held` kind of `/queue/remove`.
- `koa/koa-records.ts`: `HeldPrompt`, `held` and `turn` of
  `RootState`, `movable`.
- `koa/runs.ts`: the error case of `placeInTopic` and of
  `shownInTopic`.
- The page: `here` (`koa/page/page.ts:35`), the held rows (2185),
  the working and waiting facts of the widget.
- Their tests.

An older session's markers are not read. Its rows are all in its
first topic, its other topics are empty and hidden, and the text of
its markers stays in the model's context as old lines. "No backward
compatibility" applies; the report to the user names this.

## What each dispatch does

| Concept | Place | Decision |
| --- | --- | --- |
| Feed item kinds | `Item` in `koa/koa-records.ts` | Extend: `assistant` is the model's item or a post; no new kind |
| Blocks | `Block` in `koa/koa-records.ts` | Extend: `output`; `post` on a tool block |
| Prose or step | `runParts`, `koa/runs.ts:41` | No change: `output` is not `text`, so it is a step |
| What a chat shows | `selectTopicRows`, `placeInTopic`, `shownInTopic`, `koa/runs.ts` | Extend the projection: a segment of steps is in the chats of the posts after it, else `wide`; a post's call is emptied in its own chat; the error case goes |
| Run splitting | `koa/runs.ts` | No change: a post is visible prose. An `output` step opens a run |
| Step label and detail | `koa/page/steps.ts:83`, `:124` | Extend: the `output` case; `post` as `agent` is read |
| Unread | `countedMessage`, `koa/runs.ts`; `changedItem`, `koa/page/page.ts:648` | Extend: a message with no topic is never unread. A post into a topic that is not on the screen is unread until that topic shows it, and the widget counts it |
| A row's topic | `itemTopic`, `koa/koa-transcript.ts:140` | Replace: the entry of a user's message or a post; a step has none |
| An input's delivery | `createGate` | Delete |
| A turn's topic, a turn's move | the marker, `koa.turn-topic` | Delete; a message's move replaces the move |
| A peer's topic | `peerTopic` | Delete |
| The line in the context | the `context` handler | Replace: inserted before each user message and each delivery with a topic |
| A merge | `resolveTopic` at the wire; the page's alias pass | Extend the pass to a tool block's `post` |
| Empty topics, activity, the newest topic | `topicRows`, `koa/koa-topics.ts:173` | Replace: from the messages' entries and the `!` rows |
| Dots, stop, dialog | `koa/page/page.ts:35` | Replace: the session's, in every chat |
| Widget facts | `topicFacts`, `koa/page/topics.ts:60` | Delete working and waiting; keep queued and unread |
| Queue rows | `state.queue`, `koa/page/page.ts:2184` | Extend: a queued prompt has its topic; delete held |
| Sidebar second line | `messageLine`, `koa/koa-view.ts:47`; the rebuild at `:192` | Replace for the root: the newest post or user message |
| Status and attention | `status` in `koa/koa-view.ts` | No change: they follow the run |
| History pages | `window`, `koa/koa-transcript.ts:212` | No change: a post counts, a model's item with only steps does not |
| Find | `koa/page/find.ts:24` | No change in the rule; the `output` step gives its text through `steps.ts` |
| Copy | Select All; `/copy` in `koa/koa-commands.ts:51` | Select All: no change. `/copy` reads the feed: the newest counted assistant message that the command's topic shows; `getLastAssistantText` goes |
| Quote and reply, the prompt palette | `koa/page/answers.ts`, `koa/page/page.ts:2448` | No change |
| Reply annotations | `annotation`, `koa/koa-transcript.ts:400` | No change: it accepts a `text` block only, and a root's model item has none. A line of "Limits" |
| Browser mode, named views | the same page and feed | No change |
| The phone | the `ios-native` decoder | Deferred. A line of "Limits" |
| `!` commands, session-wide rows, summaries | `placeInTopic`, the `koa.bash` pair | No change; a command with no pair is session-wide |
| Subagent views and reports | `koa/koa-agent.ts` | No change; one sentence in the child's instruction |

## The tools and the prompt

`koa/koa-agent.ts`, for the root only:

    post_message({ topic: string, message: string })
    list_topics({})
    spawn_agent({ topic: string, ... })
    async_bash({ topic: string, ... })

`post_message` returns `Posted to topic <id>: <name>.`, with "new
topic" or "restored from the archive" where they apply, or the
error. It does not end the turn.

The root's guideline at `koa/koa-agent.ts:2586` is replaced by this
text. No second guideline is added:

> You talk to the user in a chat with topics, as Zulip has. A topic
> is one line of work, and the user reads one topic at a time. The
> user sees only what you post with post_message(topic, message).
> Your plain text is not a message: the user finds it only as an
> "output" step when they open your work, so never put an answer, a
> question or a result there. A hidden line [topic ID: NAME] stands
> before each message of the user, and before each report of a
> subagent and each notice of a job, and names its topic. A message
> with no such line, as one of another agent, has no topic: choose
> the topic of your answer yourself. Input can arrive from any
> topic while you work. Decide for each thing
> you have to say which topic it belongs to, and post it there; you
> can post several messages into different topics in one turn.
> Answer the user's message in its topic. Give a topic by its ID or
> by its name; list_topics lists the topics. A name that no topic
> has makes a new topic, so use one only for a new subject. A post
> into an archived topic restores it. Post when you have something
> for the user: an answer, a question, a result, or a short note
> before long work. A turn that has nothing for the user needs no
> post. After your last post, end the turn with no more text. Give
> spawn_agent and async_bash the topic of the work, so that their
> reports and notices come back with it. Use one subagent for one
> topic; for work in another topic, spawn a new subagent. A subagent
> has no topics and cannot post: you post what the user must know
> from its report.

`SUBAGENT_INSTRUCTION` (`koa/koa-agent.ts:205`) gets: "You have no
post_message tool, also when your history shows calls of it."

## The archive notice

`archiveTopic` (`koa/koa-view.ts:394`), after its edit, sends one
hidden custom message (`display: false`, type `koa.topic-notice`)
with pi's `sendCustomMessage` and no `triggerTurn`:

    [topic <id>: <name>] The user archived this topic. Post into it only when it has new input.
    [topic <id>: <name>] The user restored this topic from the archive.

It starts no turn: with no run pi appends it at once, and in a run
after the current model step. It is hidden, it stands at the end of
the context, and a request that changes nothing sends nothing. The
agent's own restore by a post sends none. A compaction can summarize
it away; `list_topics` is the state. The implementer checks what
`sendCustomMessage` does during a compaction outside a run.

## The look

These are the notes of `@kido-app-design`; unit 3 builds from them.
The rules they use are in `app/design/koa2/NOTES.md` ("What
changes", "Open thinking", "A code block over 15 lines").

1. **A post** is today's assistant message with no mark. Streamed
   arguments reveal as a reply does; whole arguments appear whole
   with the block reveal. In its own chat it has no step in the run
   and splits the run where it stands.
2. **The output step** has the thinking step's shape: the word
   "output" in the name's place, lower case, no glyph, then the
   time, and the dots while it streams. One step for each stretch
   of text between two tool calls. It does not open by itself. Its
   open body is as open thinking, with no 260 px limit, and code
   over 15 lines folds as in a reply.
3. **A post into another topic** is, in every other chat, one
   step in the shape of the agent-message step: "post to NAME", NAME
   in the topic's colour, and a click on NAME shows that topic.
   Open: the text, as the output body. In the target topic it is
   the plain message, with no run and no hint.
4. **A failed post** is the same step with the name in the error
   colour. Open: the tool's error line, then the text.

## The widget's order

The user's decision 18, for unit 3. The order of the topics list is
newest activity first, and it changes on each activity, not only at
the user's own send (`docs/design-koa.md`, "Topics", "The page",
gives the rule that this replaces). `@kido-app-design` specifies the
details: what counts as activity, and the hold of the order while
the pointer is over the list or a drag runs. The proposal is the
last section of `~/Workspace/kido-design/app/design/topics/NOTES.md`
(the design checkout), "The list's order follows every activity".
The user approved those details as they stand, so they are the
user's decision and unit 3 builds them. The reorder is built only
on this feature's branch, in unit 3, and not on `main`. The fold already gives each topic's
newest activity (`at`), which a post now moves; the page's stable
order and its "first seen" rule in `koa/page/topics.ts` are what
the unit replaces.

## Children in the widget

The user's decision 20. The specification is the approved mockup
`~/Workspace/kido-design/app/design/topics/children.html` and the
last section of `~/Workspace/kido-design/app/design/topics/NOTES.md`,
"Subagents and jobs under their topic"; the rules of the notes win
over the mockup's pixels. The plan repeats none of them.

What the plan fixes for it:

- A child's topic is the `topic` argument of its `spawn_agent` or
  `async_bash` call, which the registry record and the job's record
  hold ("Topics of work"). A nested child (a subagent's subagent or
  job) has no argument and takes the topic of its ancestor that the
  root started.
- A child with no topic (a job that the `bash` tool moved to the
  background, a child that an older session recorded) stands under
  no topic and shows nowhere in the widget.
- A merged topic's children stand under its target, through
  `resolveTopic`, as its rows do.
- The root's state gets, for each such child, its topic, its place
  under its parent, its start time and its status; the page stores
  none of it. The status is the one that the child's status record
  and the job's snapshot have today, not a second derivation.
- The status marks of children are not the working dots of the
  turn, which the widget does not show (decision 6).
- "Until the topic was seen" is the user's decision: it is the
  "seen" of the unread count, derived from the existing unread
  owner (the scroll state of `koa/page/scroll.ts`, with the
  boundaries that it saves), and it survives a reload exactly as
  unread does. No new fact is stored, and it is not a second
  memory of the page. An ended or failed child's row goes when its
  topic has been seen past the child's end. For the comparison the
  state gives an ended child the feed seq at its end (the last seq
  of the feed at that moment), because the unread owner's
  boundaries are seqs; a rebuild, which gives the feed new seqs,
  ends these rows as it ends unread.

It is built on this feature's branch after the segments of
decision 19.

## Units

Each unit is a koa unit (`docs/dev-koa.md`). The feature lands on a
branch and merges into `main` whole, after the closing demo.

1. **Topics of messages.** The `koa.message` entry and the fold; the
   deletion of the turn, the gate and the peer's choice;
   `resolveTopicRef` and `topicLabel`; the line of
   the handler; `topic` on `spawn_agent` and `async_bash` with the
   records and details; steps as session-wide rows; the message's
   move; the topic on a queued prompt; the dots and the widget's
   facts. After this unit the agent's prose is session-wide, so the
   branch runs but every chat shows every answer until unit 2.
2. **Posts, session side.** The `output` block and the post item, live and
   rebuilt; `view.post`; `post_message` and `list_topics`; the
   sidebar line; `/copy`; the replaced guideline and `make prompts`.
3. **Page.** The `output` step and the post step, by "The look"; the
   alias pass; the widget's order, by the designer's notes; the
   visual states.
4. **The archive notice.** Small.

Docs, by the manager, in `docs/design-koa.md`: "Topics" is rewritten
("Identity and entries", "Rows", the gate's section as "Delivery",
"The agent's view of topics", "The small model", "The user's
changes", "The page", "Limits") with a new section "The agent's
posts"; "Transcript model"; "Runs, Markdown and rendering"; "The
scroll contract" (the dots); "Composer, commands and queue";
"Addressing and messages"; "The registry and reporting"; "Spawn,
resume and peers" and "Background jobs" (the `topic` argument).

## Tests that must fail first

Unit 1, in `koa/koa-topics.test.ts`, `koa/koa-transcript.test.ts`,
`koa/koa-program-topics.test.ts` and `koa/koa-agent-topics.test.ts`:

- While a run works on a message of topic A, a user's message of
  topic B is delivered in the same run (the fake provider gets it
  in that run's next request; today it gets it in a second run). Its
  row has topic B, the branch holds one `koa.message` entry for it
  and no `koa.turn` entry, and the request holds the line of B
  directly before it, once.
- The model's items have no topic on the wire. With no post after
  them, the history window of each topic holds them from that
  topic's first row on. After a post to X, only X's window holds
  the segment before it; after posts to X and Y with no step
  between, both do. A window that ends between a segment and its
  post still files the segment. A segment that a user's message of
  A started and that a steer of B ends, with no post, is in A's
  window only; so is the work of a turn that ended with no post,
  after the next message. A segment that a `ko prompt` started and
  that ends with no post is in every window. The page's projection
  of a topic equals the host's window of the same range when pages
  of other topics are loaded too. A move of the post, or of the
  starting message, moves the segment.
- A report of a subagent that was spawned with topic A enters a run
  that a message of B started: the request holds A's line before
  it. A job's notice the same. A resumed child keeps its topic.
- `spawn_agent` and `async_bash` with no `topic` fail for the root,
  and a subagent's schema has no `topic`.
- A move of a user's message gives its row the new topic and
  leaves every other row. A rebuild gives the same.
- A queued prompt shows in its topic only; a stop in one chat gives
  back that chat's prompts and leaves the other chat's prompt
  queued.
- `state` has no `turn` and no `held`; the dots show in two chats
  while the session works (`koa/koa-dom.test.ts`).

Unit 2, in the same files:

- A root's message with text and a `post_message` call gives one
  model's item whose text block is `output`, and one assistant item
  with one `text` block and the named topic.
- A post into another topic has that topic on the wire; the history
  window of that topic holds it and counts it.
- A name that no topic has makes a topic with that name; a second
  post by that name goes to it. A name of two topics and an unknown
  id are errors that hold the list and change no entry.
- A post into an archived topic restores it and sends no notice.
- Streamed arguments give patches with a suffix on the post item.
- A rebuild gives the same items as the live path. An aborted call
  leaves an empty post item, no entry and no post row, live and
  rebuilt. A move of a post changes its topic.
- A subagent's transcript of the same messages gives `text` blocks,
  and a subagent has neither tool.
- The sidebar line is the post's first line, not the model's text.
- `/copy` in a topic gives that topic's newest post.
- The prompt snapshot holds the new guideline once and not the old.

Unit 3, in `koa/koa-dom.test.ts`, `koa/koa-page.test.ts` and the
visual checks: the `output` step opens and shows its text; find
matches it and opens the run; a post has no step in its own chat and
the step "post to NAME" in another; "+ new topic" shows no step and
no dots while the session works; a post into a topic that is not shown adds one to that
topic's count and none to the shown topic's; a click on the post
step's name shows its topic.

Unit 4, in `koa/koa-program-topics.test.ts`: an archive with no run
appends the notice and starts no turn (the fake provider gets no
request); the next request holds the line; an archive that changes
nothing appends nothing; no row shows.

## Checks on the real pi before building

No product question is open. The manager's implementer makes these
checks first, each as a test, and a result that differs from the
plan's assumption goes back to the planner:

1. A prompt during a compaction outside a run, and a prompt between
   a send and its run's start: pi queues it or refuses it with the
   text given back. The gate held these; the plan keeps no hold.
2. A user's message that pi delivers from its queue has, at its
   `message_start`, the timestamp that its entry and the context
   keep. Done: it holds. Two queued messages can have one
   timestamp, which the key's `index` covers; the check is now that
   two such messages are delivered and recorded in the order of
   their sends.
3. A tool call's partial arguments are in the message of each
   `message_update`. Done: it holds. An aborted message stores the
   call's arguments as `{}`, so an abort empties the post row.
4. `sendCustomMessage` with no `triggerTurn` appends at once with no
   run and after the model step in a run, and what it does during a
   compaction.
5. A stop followed by `clearQueue` and a new send of the other
   chats' messages keeps their order and loses none.
