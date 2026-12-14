# koa topics (proposal, 2026-12-11)

The mechanism is the user's (`../koa2/NOTES.md`, "Topics come
back, simpler"); the user agreed to its five added rules. The look
and the details below are the designer's proposal; the user has
not seen these screens.

The design page is made of the library's components
(`webview/ui`: Band, FootCells, Meter, LineField, Popup, and the
sheets for rows, runs, notices, dots, counts), not hand-made
HTML: `topics.tsx`, `topics.css`, `topics.html`. It builds with
the library's esbuild (`NODE_PATH` at `webview/ui/node_modules`).
Ten screens (`#s=main`, `fresh`, `unnamed`, `rename`, `merge`,
`move`, `session`, `waiting`, `narrow`, `narrowOpen`; `&dark`).
The rows of the widget can be clicked, renamed, archived and
dragged in the page.

## The mechanism

1. Each user message is in one topic. The user chooses it; nothing
   guesses it.
2. A turn that a user message starts has that message's topic. A
   subagent or an async job has the topic of the turn that started
   it. A turn that a subagent's message or a job's end starts has
   the same topic.
3. The chat shows ONE topic. There is no view of all messages and
   no mark of a topic on a message.
4. koa tells the agent the topic of each message.
5. A session's messages from before topics, and the first messages
   of a new session, are its first topic.
6. Topics are in the root agent's view only. A subagent's view and
   a job's view have none.

DECIDED by the user (2026-12-11, as @ko reported it to the
designer; the user had named it as a likely answer in the
designer's pane before): a turn that a PEER agent's message
starts, with no turn of the user behind it, gets its topic from a
small-model classifier. It is the one place where a model chooses
a topic.

The designer's details for it, not the user's:

- The classifier chooses among the live topics (not the archived
  ones) or says "none"; with "none" the turn starts a new topic,
  named as any new topic.
- The peer's message is the first row of its turn in that topic,
  as an agent's message row is today. Nothing marks that a model
  chose the topic.
- A wrong choice is put right as a message in the wrong topic is:
  a topic's row dragged onto the peer's message row moves that
  turn.
- The turn does not wait for the classifier longer than a short
  limit; without an answer it goes to a new topic.
- The page has no screen for it: it looks as any turn that a
  message starts.

## One turn, one topic (the user, 2026-12-11)

- A turn has exactly one topic, and turns are never merged. When
  the ends of jobs and the messages of subagents of DIFFERENT
  topics come at the same time, each starts its own turn in its
  own topic, one after the other; they are never given to the
  agent together as one turn. The same holds for a message of the
  user that waits for another topic's turn.
- The working indicator (the dots in the transcript's end row and
  in a running run) shows only in the chat of the topic whose turn
  runs. In the chat of another topic nothing moves and nothing
  says "working"; the widget's row of the working topic has the
  dots, and that is the only sign of it there.
- The composer in another topic's chat is ready: a send there
  waits (see "While another topic's turn runs").

## The new topic's screen (the user, 2026-12-11: "can we have composer centered horizontally and vertically?")

- With "+ new topic" chosen the chat is empty and the composer is
  not at the pane's bottom: it is in the middle, centred
  vertically in the pane and horizontally in the chat's column
  (the text measure, at the left of the widget; in the narrow
  form, in the pane).
- The designer's details: the composer there is 560 px wide at
  most and does not touch the pane's edge, but keeps its band, its
  focus bar at its left and its foot. With the first send it goes
  to its place at the bottom at once, with no animation, and the
  message is the first row. Nothing else is on the screen: no
  text, no hint.

## The widget (wide)

- Place: at the right of the measure, 16 design px from it, from
  14 under the pane's top; as wide as the room, 300 at most. No
  surface, no line: rows on the page.
- From the pane's width of 960 design px up (the measure, the gap
  and 200 for the widget). Under it: the narrow form.
- A row is a `ko-row` of the row height (22): the name, cut at its
  end; at the right a mark slot 44 wide.
- The first row is "+ new topic", in the secondary tone.
- Then the live topics, the newest activity first. A change of
  order happens only on the user's own send, never while the
  pointer is over the widget.
- Then, under the faint label "archived", the archived topics,
  with their names at 45%.
- **The topic on the screen** has a 2 px accent bar at the row's
  left. No fill, no weight change.
- **The mark**, one of, in this order of rank:
  1. waits for the user (a question, a dialog): an orange dot;
  2. working: the three dots;
  3. a message waits for another topic's turn: the word "queued",
     faint;
  4. new replies that the user has not seen: their count in the
     accent colour;
  5. else the time of the last activity, faint, in the code font.
- Under the pointer the mark gives its slot to one control: "×"
  (archive), or "↺" on an archived row (restore). Nothing moves.
- A click shows the topic. The view takes the place that the
  topic had when the user left it (its end if it was following);
  a topic with a count opens at the unread line (see D2).

## "+ new topic"

- With it chosen the chat is empty and the draft has the focus.
- The first send makes the topic. Its row is directly under "+ new
  topic" and says "New topic" until the small model gives the
  name (as Zulip's recap); the row keeps its place and its height
  when the name comes.
- A draft that is not sent stays with "+ new topic".

## Rename, archive, restore

- A double click on a name edits it in place: a LineField in the
  row (the accent line under the text, no box). Return keeps it,
  Escape leaves it, a click outside keeps it. An empty name
  leaves the old one. Two topics can have the same name.
- A name that the user gave is not changed by the model later.
- (The "×" and "↺" below are the words "archive" and "restore"
  now; see the last section.)
- Archive ("×") needs no confirm. An archived topic can be read
  and can be sent to; a send does not restore it. Only "↺"
  restores. A working topic cannot be archived (no "×" while it
  has the dots).

## Merge, and a turn to another topic

- A topic's row dragged onto another row: the target has the
  cursor's lines. On the drop the dragged topic's turns go into
  the target in the order of their times; the dragged row goes
  away; the target keeps its name and its archived state.
- A topic's row dragged onto a user message: that message has the
  cursor's lines. On the drop that turn (the message, its reply,
  its runs, its subagents' and jobs' rows) moves to the topic.
  This is for a message sent in the wrong topic.
- A drag of the topic on the screen onto its own message does
  nothing. A drag can be left with Escape.
- No keyboard form of the two drags in this design; it is owed
  (the widget's other keys: D11).

## Session-wide rows

A reload's line, a compaction, a provider's error and pi's exit
show in every topic, at their time in that topic's order.

## While another topic's turn runs

- There is one agent loop. A message that the user sends in topic
  B while a turn runs in topic A is not a steer. It waits as a row
  in the composer's band with "waits for <A's name>" at its right
  and the "×", and starts its own turn in B after A's turn.
- A steer is only for the topic whose turn runs: there the row
  says "steer", as today.
- The queue's rows show only in the topic that they were written
  in. That topic's row in the widget says "queued".
- A question or a dialog of a turn shows only in its topic; the
  widget's orange dot is the way to it.
- Only the turn that runs can open a dialog, so at most one topic
  has the orange dot, and no topic has the dots at that time: a
  turn with its dialog open waits, it does not work (2026-12-12,
  from koa's rule; the first drawing had both at once).

## The narrow form

- The user chose the title form T1 (2026-12-12; `#s=narrow&t=title`),
  which replaces the small line: the row is 44 design px high
  (`--h-title`), the name is 17/24 design px, weight 600, in the
  topic's ink colour, starting at the text edge; the 2 px bar in
  the topic's colour is at the pane's edge for the row's height.
  No line under the row. The row stays pinned; the marks at its
  right keep their small size.
- The user made it smaller and asked for it in the wide form too
  (2026-12-12): `--h-title` is 36 design px and the name is 15/22
  design px, weight 600. In the wide form the same title is at
  the top of the chat, with its bar at the pane's edge, no marks
  at its right and no click; "+ new topic" has no title there.
  The name is then in the title and in the widget's row.
- The title's surface (user, 2026-12-12, form S3 with two
  changes): no fill. The title is as wide as the transcript's
  text measure (`--measure`, as the user's band and the
  composer), not the whole chat column. A 1 px line (`--line-color`)
  shows under it only while the transcript is scrolled from its
  top; it fades in 120 ms, with no fade under reduced motion. Not decided: a line that shows
  only while the chat is scrolled under the row.

- One row at the pane's top, of the path row's height (26), on
  the page's colour with the line under it: the name of the topic
  on the screen at the left (cut at its end); at the right the
  other topics' marks together: the orange dot when one waits,
  the count of all new replies in the accent colour, and "N more"
  faint.
- A click on the name opens the library's Popup under the row
  with the widget's rows, the same marks and controls. A choice
  closes it; Escape closes it.
- In a subagent's or a job's view the path row is there and this
  row is not.

## Colours (the user, 2026-12-11: "let's color code the topics"; the forms are the designer's)

- Each topic has one colour of a palette of six, by the order in
  which the topics were made in the session (the seventh takes
  the first again). The colour stays with the topic through a
  rename, an archive and a restore. In a merge the target keeps
  its colour.
- The palette comes from the theme, with no colour literal: the
  accent's lightness and chroma, with its hue turned by 0, 300,
  50, 215, 90 and 150 degrees (`oklch(from var(--ko-color-4) l c
  calc(h + N))`): blue, teal, purple, olive, pink, brown on the
  Kido themes. The order puts the hues that are near the error
  red and the warning orange last.
- The page's Colour menu has four forms (`&c=bar`, `&c=name`,
  `&c=widget`; D, at the list's end here, is the default):
  - A: every topic's row has a 2 px bar in its colour at its
    left, shorter than the row; the topic on the screen has the
    bar over the row's whole height and its name in the text
    colour, the others' names are in the secondary tone. The chat
    takes the colour: the user messages' band (the 9% tint and
    the bar) and the composer's focus bar are in the topic's
    colour.
  - B: the names are in their colours; only the topic on the
    screen has a bar. The chat takes the colour as in A.
  - C: the bars of A in the widget; the chat stays in the accent.
- In A and B the count of new replies is in its topic's colour.
  The working dots, the orange dot and "queued" do not change.
- Links, the cursor's lines, options and "Show more" stay in the
  accent in every topic: only the user's band and the composer's
  bar take the topic's colour.
- The narrow row has the topic's bar before its name.
- The library's Band has no colour but the accent today: with A
  or B it needs a tone from a custom property (a batch for the
  library).
- D (the user, 2026-12-11: "can we also color topic title as
  well?"; the default now): the bars of A, and each name in its
  colour: the topic on the screen at the full colour, the others
  at 80% of it. The chat takes the colour as in A. In the narrow
  row the name is in its colour too.
- **The topic on the screen** (the user, 2026-12-11: "need better
  active state in topic widget"): its row is a band, as a user
  message is: a 12% tint of its colour over the row's whole width,
  a 3 px bar of its colour over the row's whole height, and its
  name in the text colour. The other rows have no fill, the short
  2 px bar and the name in their colour. No weight change. This
  replaces "the full colour" for the name of the topic on the
  screen in D.
- A colour as TEXT (a name, a count) is the topic's colour mixed
  55% with the text colour, so that it can be read on both
  themes (the dark theme's accent is too dark for text). Bars and
  the band's tint use the colour itself.

## Answers to the plan's questions D1 to D9 (the designer, 2026-12-11; not the user's)

- D1. koa gives the facts of a row and its order; the component
  chooses the one mark by the rank above, formats the time (the
  clock time today, else "Dec 10") and shows "New topic" for a row
  with no name. The component keeps the order that it showed while
  the pointer is over it and takes koa's order when the pointer
  leaves; a row that is new in that time goes directly under "+
  new topic". The rename field, the popup of the narrow form and
  the "×"/"↺" under the pointer are the component's own state. No
  "×" on a row with `working`.
  As built in the library (`webview/ui/topics-list.tsx`): the
  narrow form is only the top row, a button, and calls
  `onOpen(word)`; koa shows a Popup at that word with the same
  component in the wide form in it, as it does for PathRow's "…".
- D2. A topic with a count opens as a reader at the unread line (the
  line near the top, the rows before it above); the count goes as
  the rows are seen. A topic with no count opens where it was
  left, at its end if it was following, with no line. This is the
  rule of the removed topics (the user's, then).
- D3. Session-wide rows show in a topic only from the topic's
  first row on. A `!` command is not session-wide: its row belongs
  to the topic in which it was typed. In "+ new topic" it makes
  the topic, as a first message does.
- D4. "Working" is the root's turn in that topic only. A subagent
  or a job of the topic that still runs with no turn gives no
  mark; its end starts a turn, and then the dots show. A topic
  with such work can be archived; its later turn does not restore
  it.
- D5. Escape and the stop in topic B act on B only: they take back
  B's waiting messages and never stop A's turn. With nothing
  waiting in B they do nothing. A's turn is stopped from A's chat.
- D6. Each topic keeps its draft, and "+ new topic" keeps its own.
- D7. With no saved view the first screen is the live topic with
  the newest activity; with no live topic, "+ new topic".
- D8. A session from before topics is one topic, named with the
  session's name, else with the first line of its first message
  (as the session list does). No model call at the resume, and no
  later rename by the model.
- D9. `data-topic-colour="0".."5"` on the transcript and on the
  dock is the form; the library's rule sets one custom property
  from it, and Band's bar and tint and the widget's rows read that
  property, with the accent as the value without the attribute.
  "+ new topic" has NO topic colour (the user, 2026-12-11: "new
  topic should have neutral accent though"): its row's band and
  bar and the composer's focus bar are in the secondary gray
  (`data-topic-colour="new"`). The colour comes with the first
  send.

## Answers to D10 to D12 (the designer, 2026-12-11; not the user's)

- D10. A topic whose only message is taken back before its turn
  started (Escape or Option-Up on a message that waits) goes
  away: no row, nothing archived. The view goes to "+ new topic"
  with the text in its draft. A topic that has had a turn stays.
- D11 (revised: the composer is the only Tab stop of koa, the
  user's earlier decision, so the widget is not one). From the
  composer, Control-Tab shows the next topic down the widget's
  list and Control-Shift-Tab the one before; the list is "+ new
  topic" and the live topics, not the archived ones, and it goes
  round at its ends. The focus stays in the composer, and the
  draft of each topic stays with it. The order is the one that
  the widget shows. Checked in Kido by the build (2026-12-11): the
  page receives both keys and the web view keeps the focus. In the narrow form the keys
  are the same; the list does not open.
  Rename, archive and restore have no key in this design: the
  pointer only. The library's component is not in the Tab order
  (`tabIndex` -1); it has keys for a later design (Up, Down, Home,
  End, Return, F2, Delete) that work only if koa gives it the
  focus, which this design does not do. Still owed: rename,
  archive, a merge and a turn's move with keys.
- D12. A topic that a `!` command made has the command's first
  line as its name, cut as any name, with no model call. Its
  first turn (the first message of the user in it) asks the model
  for the name as a new topic does; a name that the user gave
  before stays.

- D13. For D8 the default session name "koa" is no name: the old
  session's topic then takes the first line of its first message.
  Only a name that the user gave counts.

- D14 (the designer, 2026-12-12; not the user's). A row that a
  typed command makes (`/model`, `/session`, a reload line) belongs
  to the topic where it was typed, like `!`; it shows in no other
  topic. A typed command never makes a topic. Other session-wide
  rows keep D3.
  On "+ new topic" the chat has no topic yet. A typed command's
  row, and a notice that arrives while that screen shows, show
  there. They go into the topic that the first message makes, above
  that message, so nothing moves or goes away at the send. If the
  user leaves "+ new topic" with no message sent, these rows are
  gone when the screen shows again (a notice still shows in the
  other topics by D3).
  The composer is in the centre only while the chat has no row.
  With the first such row it goes to its usual place at the bottom,
  with no animation, as at the first send.

- D15 (topics-mgr's, accepted by the designer, 2026-12-12; not
  the user's). The session's first topic shows session-wide rows
  from the session's start, so the notices of the start have a
  place. D3's limit is only for topics that are made later.
- A notice step in a run shows the › and opens only when it has
  more than its label shows: more than one line, or a label that
  the width cuts (measured again when the width changes). A notice
  that shows whole has no ›; its slot stays empty.
- An error of another topic, or a session-wide row, inside a run
  keeps its own colour but does not give the run the failed colour.

## The look (the user, 2026-12-11: "how it looks now good")

Said after the centred composer of the new topic's screen, with
the page at form D of the colours, the band as the active state in
the widget and the centred composer. The designer reads it as the
approval of the look as the page has it now. The user did not
answer one by one: the chat that takes the topic's colour, the
centre in the chat's column (not in the pane), and the answers D1
to D9 above.

## Owed

- The keys: to go to the next and the last topic, to open the
  narrow list, to rename, to archive, and the two drags.
- How a topic's name is asked from the model and when (after the
  first reply?), and what shows if the model fails ("New topic"
  stays; a double click names it).
- Only light was looked at, at one width for each form; the
  drags' states are drawn fixed for the screenshots.

## Empty topics (user, 2026-12-12)

- A topic with no turn and no held message is empty. It is not
  shown: not in the wide widget, the narrow title's count, the
  Popup or Control-Tab. The "+ new topic" chat before its first
  send is not such a topic.
- When the shown topic becomes empty (its last turn moved or
  merged away), the page shows the topic that received the turn,
  at the moved turn.
- A topic with only a held message is not empty: it stays, with
  "queued". An empty topic does not come back: nothing can start
  a turn in it, and its colour is free for the next new topic.
- A draft is never thrown away. The draft of the topic that
  becomes empty follows koa's rule for a merge: it goes to the
  topic that received the turn, as the draft of a merged topic
  does (from @ko, 2026-12-12; it replaces the designer's first
  detail, which dropped it when the target had a draft).

## No unread line (user, 2026-12-12)

The user removed the "new messages" line: "we don't need this at
all now". koa draws no line above the first unseen row, in any
view. `.ko-unread` and `unread.css` leave the library. Kept
(the user did not object and approved the final demo with it): the counts of new replies (the
topic widget, the narrow title, "↓ N new") and the landing place:
a view with unseen rows still opens at the first unseen row.

## "archive" and "restore" are words (the user approved it, 2026-12-12)

The user dislikes the × and ↺ on a topic's row and wants text. The
proposal changes the glyph only; when the control shows and what it
does stay as built.

- The words: "archive" on a topic, "restore" on an archived topic.
  Lower case, as "queued" and "archived" in the same widget.
- Type: the prose font at `--fs-mini` on `--lh-ui`, regular weight
  (the user, 2026-12-13, at the topic-messages demo: not the code
  font; first built in the slot's code font). The counts, the times
  and "queued" in the same slot stay in the code font. No
  underline, no fill, no border.
- Colour: `--secondary` while the row has the pointer or the
  keyboard's mark; `--ko-fg` while the pointer is on the word. On an
  archived row the word is at full strength (the name stays at
  45%).
- Place: the row's mark slot, at its right end, on the name's
  baseline. It takes the place of the slot's rest content (the
  time, the count, "queued") while it shows, as the glyph did.
- No shift: the slot's width is fixed for every row at
  max(44 design px, 7ch) in the slot's font ("archive" and
  "restore" both have seven letters), so the name's width is the
  same with and without the word.
- When: only on the row under the pointer and on the row with the
  keyboard's mark. Not always for "restore". Never on a working or
  a waiting topic, and never on "+ new topic", as built.
- Click: the word alone archives or restores; it does not show the
  topic. Its hit area is the word's width and the row's height.
- The narrow form: the popup's rows are the same rows with the same
  word. The line at the top has no such control.
- Keys: Delete and Backspace on the marked row stay.
- Accessibility: the button's label is "Archive NAME" or
  "Restore NAME".

## The list's order follows every activity (user, 2026-12-12; the user approved the details too)

The user: the list reorders on any activity, the newest first. This
replaces "a change of order happens only on the user's own send".
The details below were my proposal; the user approved them as they
stand (from @ko, 2026-12-12). They are built on the branch
`topic-messages`, unit 3.

- The key: a topic's activity time is the time of its newest
  message: a user's message (at the send, also a held or queued
  one), an agent's message or post (once, when it starts; its
  streaming is not new activity), and a notice that belongs to that
  topic alone. The live topics stand by that time, the newest first.
- Not activity: a run's steps, a session-wide row (it shows in
  every chat and would move every topic), a rename, archive and
  restore, showing a topic, reading it. A merge or a moved turn is
  not activity itself: the messages keep their times, so the target
  stands by its newest message.
- "+ new topic" is always the first row. A topic that is new stands
  by its first message, so it is first among the live topics.
  Archived topics stay under their label, by the same key.
- The order holds, as today, while the pointer is over the list;
  and also during a drag, during a rename, and while the list has
  the keyboard's mark. A row never moves under the pointer. When
  the hold ends the list takes koa's order at once.
- During a hold (designer's detail, 2026-12-13): a topic that the
  list sees for the first time goes after the last held live row,
  before the "archived" label (a new archived topic: after the last
  held archived row), and takes its place by its key when the hold
  ends. It does not wait unseen, and it does not go before the held
  rows. A new live topic moves the archived group down by one row;
  that is accepted. A topic that goes away leaves its row at once.
- The narrow form: the popup takes the order when it opens and
  keeps it until it closes.
- Control-Tab and Control-Shift-Tab walk the order that the list
  shows. From the first press until Control goes up the order
  holds, so a walk does not jump; then the list takes koa's order.
- No animation: the rows take their new places in one frame. The
  current topic's row moves as any other, with its band; the list
  does not scroll to follow it.

## Subagents and jobs under their topic (the user approved it with its details, 2026-12-13)

Mockup: `children.html`. The user: show subagents and async jobs in
the widget under the topic they belong to; rows (form A) for the
selected topic, dots (form C) for the others; nested subagents too.

- The selected topic: one row for each child under it, 20 px,
  secondary tone, a paler bar of the topic's colour. "@name" for an
  agent, the name for a job. A child of a subagent stands under it,
  12 px further in for each level. Right: the run time in the code
  font, then the status mark of Kido's sidebar (green dot works,
  orange waits for you, red failed, check ended). A click opens the
  child's view.
- Every other topic: dots after its name, one for each child at any
  depth that runs, waits or failed; the most urgent first (failed,
  waits, works), six at most, then "+N". The name gives way to the
  dots. No dots for a topic with no such child.
- Also approved, as the mockup draws them: an ended child stays
  as a row until the topic was seen; after six rows one line
  "+ N more".

## "all topics" and the "new messages" line again (the user approved the mockup, 2026-12-13)

Mockup: `all.html`. It replaces "The new topic's screen", "+ new
topic" as the widget's first row, and "No unread line".

- The widget's first row is "all topics" (secondary tone, neutral
  bar when chosen). Its mark is the count of all unseen replies.
- The screen has every message of every live topic in the order of
  time. Rows of one topic that follow each other are one group.
  Before a group: the topic's name, 15/22 design px, weight 600, in
  the topic's ink colour, in a 36 px row with the topic's 2 px bar
  at the pane's edge. A click on it shows that topic.
- The user's bands keep their topic's tint and bar.
- After each group: a one-line reply field for that topic, with no
  foot (28 px row). At rest the faint word "Reply" and a pale bar
  (the topic's colour at 35%); with the focus the topic's band (9%)
  and full bar. Return sends into that topic; the view stays. In
  the group of the topic whose turn runs the word is "Steer".
- The composer is at the bottom, neutral, with the placeholder "New
  topic". A send makes a new topic and the view goes to that topic
  (the user, 2026-12-14, at the closing demo: "when we create a new
  topic, let's switch to it"; it replaces "the view stays"). The
  topic says "New topic" until the model names it. A prompt and a
  `!` command both do this; a group's reply field and a typed
  built-in make no topic and no switch. The designer's details: the
  switch is at the send's answer, in the same frame as the topic's
  first row, with the normal sent-turn landing in that chat; no
  empty chat is shown. When the send waits (the session is busy),
  the switch comes when the topic enters the state, but only if
  the user has done nothing since the send (no key, no click, no
  scroll, no view change); else the view stays and the group shows
  on "all topics". "all topics" keeps its scroll place for the
  return.
- Session-wide rows stand once, between groups, at their time.
- Archived topics are not on the screen.
- The "new messages" line is back, on "all topics" and on a topic's
  screen: above the first unseen row; above the group's title when
  that row starts a group. Accent colour, code font 10 px, a 1 px
  line at each side.
- Seen is one flag for each message. A message seen on either
  screen is seen on both; both counts go down.
- Narrow form: the title row says "All topics" in the text colour
  with the neutral bar.
- An empty session: only the composer at the bottom.
- Delivery does not change (docs/design-koa.md, "Delivery": no
  gate). A reply field is the composer for its topic: the same
  path and modes. Its rest word follows the session: "Reply" with
  no run, "Steer" while the session works, in every group's field
  (the designer's correction, 2026-12-13; the mockup draws "Steer"
  on the last group only). Queued rows show in the bottom dock.
- Each row stands once. A work segment goes with the topic of the
  message that ends it (the first post, if several); while open,
  with the topic of the message that started it (the designer's).
- Not answered by the user (the designer's proposals): the line
  stays while the user reads and goes on a send or on the next
  visit; a topic's draft is one, shown in the field of its newest
  group; Control-Tab has "all topics" as its first stop.

## One work row for each turn (the user, 2026-12-14, closing demo of all topics)

The user's rule, for topic chats and "all topics": the model's
trailing output after a turn's last post is folded into the turn's
work row before that post, as that row's last step. Each turn has at
most one "Worked for", before its post. A turn whose only work is
that trailing text shows no run row; the text stays reachable from
the post.

The designer's details:
- No run row: the post has the run row's fold mark "›" in the
  run row's gutter place, on the post's first line. It shows only
  while the pointer is on the post, and while it is open; the
  gutter is always there, so nothing moves. A click opens a run row
  above the post with the one "output" step, open; a second click
  removes it. Not in Tab order; find and copy reach the text only
  while it is open, as a folded run's steps.
- The row's time is the union of all its steps, the trailing ones
  too, by the summary's rule. So it can grow by the trailing time
  when the turn ends; the digits are tabular and the row does not
  move.
- Trailing work with tool calls folds in the same way: one row.
- Posts to two topics: the trailing steps go to the row before the
  LAST post, and show wherever that row shows.
- While the trailing part still runs, it is the open segment: the
  dots, and its steps, stand under the post as a running row. At
  the turn's end that row goes and its steps join the row before
  the post in one frame, with no fade; the view's anchor keeps the
  row that the user reads in place. An error in the trailing part
  marks the one row as failed.
