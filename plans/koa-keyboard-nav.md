# koa: keyboard navigation of the page

Status: a design. Nothing is built. The user decided the first twelve
questions on 2026-12-20 ("The user's decisions") and the four that
followed ("Later decisions"). No question is open.

## The proposal

The user proposes five rules:

1. The composer has the focus by default.
2. Up moves the focus from the composer to the message above it; then
   Up and Down move between messages.
3. Prompt history in the composer moves away from plain Up and Down.
4. With the focus outside the composer, Escape gives it back.
5. Tab switches the focus between the chat (with its composer) and the
   topics widget.

## The user's decisions (2026-12-20)

1. Up leaves the composer on the first visual line of any draft.
2. The stops are only the user's messages and the agent's messages.
   Work rows, commands and notices are no stops.
3. In the Inbox, each message row is a stop, not a thread.
4. Prompt history is Control-P and Control-N. Shift-Up and Shift-Down
   keep their selection.
5. A printable key on a marked message does nothing: it does not
   return to the composer, and letters are no commands.
6. A marked row holds its place on the screen when rows arrive above
   it.
7. Tab is the region key when nothing can complete.
8. The title's link, chevron and archive control leave the Tab order.
9. The first Escape from a mark only returns to the composer.
10. After Return in the widget, the focus goes to the composer.
11. The subagent and job rows of the widget are no keyboard stops.
12. Return on a plain message has no action.

## What the code does now

The facts below come from the code at `3e8d33456`.

- **Page keys.** One `keydown` listener on the document in
  `koa/page/page.ts` (near line 2049) owns every key that is not
  text editing. The session picker has its own capture listener
  (`sessionKeys`), the question its `onKeyDownCapture`
  (`koa/page/question.tsx`), the lightbox `previewKey`
  (`koa/page/preview.ts`), a popup its own Escape listener
  (`webview/ui/popup.tsx`).
- **Composer keys.** `koa/page/composer.ts` binds Up and Down to
  `navigate`: on the first visual line, Up first moves the caret to
  the line's start and then starts the prompt history; Down acts only
  while the history is browsed. `koa/page/complete.ts` binds Tab
  (shell completion in `!` mode, else accept an open completion, and
  the key is always consumed), Shift-Tab (consumed), and Escape
  (closes a completion).
- **Control-P and Control-N.** The composer's `standardKeymap` of
  CodeMirror has, on macOS only, the Emacs keys: Control-P moves the
  caret one line up and Control-N one line down. koa's page binds
  neither key. Kido.app binds them only inside its native palette
  (docs/design-app.md), which the page does not see; Command-P is
  the app's.
- **Focus.** `focusComposer` gives the editor the focus whenever no
  control owns it. A printable key outside a field goes to the
  editor. Return outside a control sends. `composerReceivesKeys`
  decides the band's accent bar, which is true also with the focus on
  the body.
- **Arrow keys outside a field** scroll the transcript natively and
  feed `transcript.input` as reader input.
- **Escape** at page level closes the topics popup or the path
  popup; else stops a running `!` command or the turn; else arms
  and then clears the draft.
- **Tab** at page level focuses the bottom editor, with one
  exception: while the title has its "Inbox" link, the key keeps the
  browser's own order, so the title's link, chevron and archive
  control (`tabIndex = 0` in
  `koa/page/transcript/row-plain.ts`) are Tab stops now. The visual
  driver asserts that order (`koa/visual/driver.ts`, "Tab goes from
  the Inbox link to the title").
- **The widget already has keys.** `webview/ui/topics-list.tsx` is a
  listbox with `aria-activedescendant` and a mark: Up, Down, Home and
  End move the mark, Return shows the topic, F2 renames, Delete and
  Backspace archive or restore, and the "show N more" control is the
  last stop. koa cannot reach it by keys: `koa/page/topics.tsx`
  sends every focus of the listbox back to the composer.
- **Control-Tab** walks the Inbox and the live topics and shows each
  one; it acts only while the editor has the focus, or in a job view.
- **The transcript** mounts only the rows near the view. The scroll
  state has an anchor (row key, seq, pixel offset) and a `navigate`
  input that lands at an anchor. The engine keeps a focused reply
  field and the rows of a drag selection mounted, and it holds the
  screen place of a focused reply field when rows enter above it.

Three items of the first brief are not in this checkout: "Backspace
at the composer's start removes the selected topic", a "+ new topic"
stop of Control-Tab, and Command-Up and Command-Down for a view bar.
The Inbox design replaced the first two. Command-Up and Command-Down
are Kido.app's keys for its sidebar hierarchy
(`app/design/sidebar/NOTES.md`), and the app takes every Command key
before the page. This plan uses none of these keys.

## Design

### One focus model

The page has three regions. The DOM focus says which one is active,
so no variable repeats it:

- **Draft**: an editor has the focus, the dock's or a reply field's
  (`focusedReply`, as now). The body with no focus counts as the
  draft, as now.
- **Rows**: `#items` has the focus, and one row has the mark.
  `#items` has `tabindex="-1"` only while a mark exists, so a click
  in the transcript never makes this region active: without a mark
  it leaves the focus on the body, as now, and with a mark a
  `pointerdown` in `#items` clears the mark.
- **Topics**: the widget's listbox has the focus, and the list owns
  its mark, as now.

The only new state is the rows' mark. The engine owns it
(`koa/page/transcript/engine.ts`), as data: a row key and an optional seq, the
shape of the reader's anchor. It is not DOM focus on a row. Reasons:
a row leaves the DOM when it leaves the window, and real focus would
go to the body; the engine's rule is that the DOM gives back only
heights; and the widget uses the same pattern (focus on the
container, `aria-activedescendant`, a class on the marked row), so
the page has one pattern.

Typing reaches a draft only in the draft region (decision 5). From a
mark, the user presses Escape or clicks a field first. A paste with
a mark goes nowhere, by the same rule.

### Up leaves the composer

Plain Up leaves the dock's composer when the caret is on the first
visual line, with no selection, no open completion and no IME
composition (decision 1). Inside a draft of several lines, Up moves
the caret first. Plain Up and Down no longer touch the history.

The entry is relative to the view, so it does not scroll in the
usual case: Up marks the last stop that is whole in the view,
between the lead and the dock's top, not the last message of the
transcript. A reader who scrolled up and typed marks what they
read. With no whole stop, Up marks the last stop that is partly in
the view: one taller than the view gets the mark with no write, and
any other moves by the smallest distance. When the view shows no
stop (a long run fills it), Up marks the nearest stop above the
view and scrolls to it by the smallest distance.

In the Inbox the composer is the first row and the threads are below
it. So the rule is "the arrow toward the rows leaves": Down on the
last visual line of the new-topic composer marks the first stop in
the view.

Down on the last stop gives the focus back to the dock's composer,
with the caret where it was; in the Inbox, Up on the first stop
gives it back to the new-topic composer.

### The mark

**Stops** (decision 2). A stop is a row of a user's message (also a
waiting prompt and the local row of a send) or a text row of the
agent. A run, a `!` command, a notice, the "new messages" line, a
title, a reply field and the ending slot are no stops. An agent
message whose text is split by work is one stop for each text row
. A job view has no mark: it has no composer, and
its log keeps native scrolling.

A walk steps over the work between two messages. The move still
writes only the smallest distance, so a long run between two stops
can pass without a full view of it; Page Up, Page Down and the
wheel show it. This is the cost of decision 2.

**Moves.** Up and Down move the mark by one stop. A move writes the
scroll position only when the new stop is not whole in the view
(between the title's lead and the dock's top; in the Inbox the lead
is the lower edge of the stuck thread title), and then by the
smallest distance: the stop's top to the lead, or its bottom to the
dock. A stop that is taller than the view scrolls first: Down shows
its next part (the view's height less two lines) until its end is in
view, and only then moves the mark; Up does the same toward its
start. The page sends the existing `navigate` input with the
stop's anchor and an alignment: `lead` for the top to the lead,
`anchor` for a step inside a tall stop, and a new case `end` of
`Alignment` in `koa/page/transcript/scroll.ts` for the bottom to
the dock. `place` computes `end` from the row's current height, so
a measurement that replaces an estimate keeps the stop flush on the
dock while the landing settles. The engine still makes the one
write. A move has no glide, as Latest has none.

**The bottom edge.** In a chat, the view of the rows ends at the
dock's top less the work slot, in every state, so no stop lands
under Latest or the work line, and "whole in the view" uses the
same edge. Every chat ends in the ending slot, which has that
height, so the last stop of a following view is whole and an `end`
landing on it is the follower's position. The edge does not depend
on whether Latest or the work line shows: a stop must not change
from whole to cut when the line comes. In the Inbox the slot is 0.
The engine's `metrics.ending` is the one source of the slot; the
engine gives it to the mark's frame and to `place` in the geometry.

**Mode.** The Up that enters the rows is reader input, as an Up key
outside a field is now: a following view becomes a reader at the
place that it shows, so new output never moves the marked row. Down
on the last stop returns to the composer; when the content's end is
in view it follows again, by the existing rule "an input down at the
end". End marks the last stop and follows (the `latest` input). Home
marks the first loaded stop at the lead; older history then loads by
itself and the mark stays on its row. Page Up, Page Down and Space
keep their native scroll and do not move the mark.

**The hold** (decision 6). While the rows region is active and the
marked row is at least partly in the view, the marked row is the
reader's anchor: its key, its seq and the offset of its top from the
view's top. The engine gives this anchor to the scroll state in the
place of the first row in the view, at each capture (a move of the
mark, a reader's own scroll, a settled layout). The existing rule
"layout changes above the anchor keep the anchor's offset" then
holds the marked row: a history page, a new post in a thread above
it in the Inbox, a growing or remeasured row and a fold above it move the rows above
it up, and the marked row stays, within the scroll range. So
`scroll.ts` gets no new mode and no new rule; this is the hold of a
focused reply field, expressed through the anchor. A saved position
is then the marked row's, which restores exactly. With the mark out
of the view, or with the draft region active, the anchor is the
first row in the view, as now.

**A mark out of view.** The mark is data, so it stays when its row
leaves the window, and its row shows it again on return. An arrow
key with the mark's row wholly out of the view starts from the view:
Down takes the first stop at or under the lead, Up the last stop at
or above the dock. The marked row needs no pin.

**New rows and lost rows.** A row's key names its source, so a
stream, a history page and a regroup keep the mark. When the key is
gone (a move, an archive, a waiting prompt that is taken back), the
mark goes to the first stop at or after its seq, as an anchor does;
with none, the focus returns to the composer. A waiting prompt and
a local row have no seq: their mark takes the seq of the nearest
numbered row before them, and its fallback is the first stop after
that seq. With no numbered row before them the mark has no seq,
as an anchor can have none, and its fallback is the first stop of
the view; 0 is never a stand-in. A delivery keeps the row's key, so it keeps the mark. A switch of selection,
view or session and a reset of another epoch clear the mark, and the
destination's composer has the focus, as now.

**Reading.** A mark reads nothing by itself. The existing read rule
(a focused, visible page shows 100 px of a post) applies to what the
view shows. The Inbox reads nothing.

**Keys on a marked row.**

Return acts only while the marked row is at least partly in the
view; with the row out of the view it does nothing.

- Return: in a chat, a text row with trailing work toggles that fold
  (the `toggle` input holds the header); every other stop has no
  action (decision 12). In the Inbox, Return shows the row's topic,
  as a click in a thread does.
- Quote: the existing quote key (Command-O in Kido.app through
  `window.__koQuoteSelection`, Control-O or Command-O in a browser).
  With no selection, it quotes the marked row's Markdown into the
  composer and focuses it. `reportComposer` reports `quote` while a
  mark exists, so the app's menu item names the action.
- Copy: the `copy` event with a collapsed selection copies the
  marked row, as Markdown and HTML, through the same export as a
  selection. In Kido.app this needs a check: the Copy item of a web
  view is enabled only with a selection (see "Kido.app").
- Escape: back to the composer (below).
- A printable key: nothing (decision 5). The page prevents the key
  with no modifier, except Space, which keeps its native scroll. The
  rule "printable keys outside a field route to the composer" stays
  only for the body with no focus.
- Option-Up, Control-C, Control-G, Control-Tab: as in the composer.
  The Control-Tab test changes from "the editor has the focus" to
  "the draft region or the rows region is active".

Not in this plan: keys for the controls inside a row (links, paths,
code copy, reply options, thumbnails, "show more") and for runs.
They stay pointer controls.

### History on Control-P and Control-N

Decision 4. The existing `navigate` command moves unchanged from Up
and Down to Control-P and Control-N, at the highest precedence, so
it wins over CodeMirror's Emacs keys:

- Control-P inside a draft of several lines moves the caret one line
  up, as the Emacs key does now. On the first visual line it moves
  the caret to the line's start and then starts the history, as Up
  does now; the draft returns past the newest entry.
- Control-N acts only while the history is browsed; else the Emacs
  key moves the caret down, as now.
- While a completion is open, Control-P and Control-N move its
  selection, as the arrows do.

Conflicts that were checked:

- CodeMirror's Emacs keys exist only on macOS. The line move is
  kept, so nothing is lost there.
- Kido.app: Control-P and Control-N are no Command keys, so they
  reach the page; the page prevents them, so no `noop:` reaches the
  pane. The palette's own Control-P and Control-N are native and act
  only while the palette is open.
- A browser on Linux or Windows: Control-N opens a window and
  Control-P prints, and a page cannot take Control-N in every
  browser. So browser mode outside macOS has no history key. Kido.app is not affected.
- The reply fields follow the same rule, because they are the same
  editor.

### Escape

With the rows or the topics region active, Escape gives the focus to
the composer, clears the mark and does nothing else (decision 9). It
does not stop work and does not arm the draft's clear.

The order of Escape, first match wins:

1. The lightbox (`previewKey`), as now.
2. A dialog: the question, the switch confirm, a picker, the session
   picker, the rename field. Each one takes its own Escape, as now.
3. An open completion: the editor's keymap closes it, as now. It
   exists only in the draft region.
4. The topics popup of the narrow form and the path popup: Escape
   closes them, and the focus goes to the composer (path popup: to
   its "…"), as now.
5. New: the rows or the topics region is active: focus the composer.
6. The draft region: stop a running `!` command, else the turn, else
   arm and clear the draft, as now.

Kido.app's find bar is native: its Escape never reaches the page.
A find navigation places the selection and does not set the mark.

Conflict, accepted by decision 9: docs/design-koa.md says that
Escape and the stop act in every chat. From a mark the first Escape
returns and the second stops. Control-C still stops at once from
every region.

### Tab

Decision 7. In the composer, first match wins:

1. `!` mode: Tab completes, always, as now.
2. A completion is open: Tab accepts it, as now.
3. A completion is possible or pending: the caret is in a token that
   prompt completion reads (`fileToken`, `slashToken` in
   `koa/token.ts`), or a request is open. Tab is consumed, as now.
   The test is the text, not the timing, so a fast Tab after a typed
   `@` never jumps to the widget.
4. Else Tab moves the focus to the widget. Shift-Tab does the same:
   there are two regions.

From a marked row, Tab also goes to the widget and clears the mark.
From the widget, Tab, Shift-Tab and Escape return to the composer.
While a dialog, a picker, the session picker or the lightbox is
open, Tab keeps today's meaning there.

In the narrow form the widget is a popup. Tab opens the popup with
its list focused; Tab or Escape closes it and returns to the
composer. In a job view, which has no composer, Tab moves between
the widget and the page with no mark.

The title's link, chevron and archive control leave the Tab order
(decision 8, `tabIndex = -1`). Their actions have keys in the
widget: Return on "Inbox", Delete on a topic, Tab for the popup. So
Tab has exactly two stops, and the rule in the docs becomes "the
draft and the widget are koa's two Tab stops". The driver's
assertion of the old order is replaced.

### The widget's keys

The list keeps the keys that it has: Up, Down, Home and End move
the mark and do not wrap; Return shows the marked topic; F2 renames;
Delete and Backspace archive or restore; Return or Space toggles
"show N more". Changes:

- The mark starts on the row of the shown view when the focus
  arrives; in a child's view, on the child's topic.
- The list scrolls a marked row into view by the smallest distance.
- After a keyboard archive the focus stays in the list and the mark
  goes to the next row, so several topics can be archived in a
  series. A pointer action still returns the focus to the composer.
- Return shows the topic and gives the focus to the destination's
  composer (decision 10).
- The rows of subagents and jobs stay pointer rows (decision 11).
- A printable key does nothing in the list.

An arrow key does not show the topic under the mark. Showing a topic
applies its read rule, so a walk over the list would read every
topic.

Control-Tab stays the fast walk: it shows each topic at once, skips
archived topics, wraps, and never leaves the composer. Tab with the
arrows is the full list: it shows nothing until Return and reaches
archived topics. Both use the order that the list shows, and the
list's hold of that order already covers both.

### Inbox

Decision 3: the stops of the Inbox are the same row kinds as in a
chat, the message rows of each thread (the last user message, the
posts, the waiting prompts). Titles and reply fields are no stops,
so one walk function serves both views and the Inbox needs no
thread rule.

- Down on the last visual line of the new-topic composer marks the
  first stop in the view; Up on the first stop returns there.
- In a reply field, Up on the first visual line marks the stop
  above the field (the last message of its thread), and Down on the
  last line marks the first stop under it (the next thread's). A
  reply field is reached by the pointer, as now.
- Return on a marked row shows its topic, where the composer has the
  focus. So the keyboard answer to a thread is "Down, Return, type,
  Return".
- Every keyboard return to the new-topic composer (Up on the first
  stop, Escape from a mark, Escape, Tab or Shift-Tab from the
  widget) focuses it and lands the view at the top only when the
  composer's row is not whole in the view. So the focus is never in
  a field out of sight, and a view that shows the field does not
  move. One function of `koa/page/page.ts` serves the four paths.
- End marks the last stop by the move rule: no write when it is
  whole in the view, else its bottom at the viewport's bottom. The
  Inbox does not follow.
- The hold of decision 6 applies: a thread above the marked row
  that grows (a new post, a queued prompt, "show more") does not
  move it. A new thread never enters above a mark: during a visit
  it joins after the held order (`inbox` in `koa/page/topics.ts`),
  and that rule stays. A focused reply field keeps its own
  hold, as now.
- A mark reads nothing, as everything in the Inbox.

### Focus styling

- The band's accent bar shows only while the draft region is active.
  With a mark in the rows or the widget, the band has no bar, as a
  draft at rest. This now agrees with "the bar indicates where
  typing goes": with a mark, typing goes nowhere.
- The marked row has the library's marked look: a fill over the
  row's band and its bar, with no change of a box (the component
  library's rule). The mark shows only while the page has the focus.
  The designer (`@kido-app-design`) rules the exact look and draws
  the states: a marked user message, text row, waiting prompt and
  Inbox message row, the widget with a mark and no band bar, and the
  narrow popup opened by Tab; each light and dark.
- The widget keeps `.ko-topic-marked`.

### Accessibility

- `#items` gets `tabindex="-1"`, `role="group"`, the label
  "Transcript" and, while it has the focus, `aria-activedescendant`
  with the id of the marked row when that row is mounted. The row
  gets an id from its key. Rows keep their content's own roles, so
  links and headings stay readable; a listbox with options would
  flatten them.
- Risk: VoiceOver's support of `aria-activedescendant` on a group in
  WebKit is not checked. The first unit checks it by hand in Kido.app.
  The fallback is real focus on the row (`tabindex="-1"`,
  `focus({ preventScroll: true })`) with the marked row kept mounted
  as a focused reply field is; the mark stays data in both forms.
- The widget's listbox is unchanged; it becomes reachable.
- No focus call scrolls: each one passes `preventScroll`, because
  the engine is the one scroll owner.

### Kido.app

- Up, Down, Tab, Escape, Return, Control-P and Control-N are not
  Command keys, so they go to the page (docs/design-app.md, "Focus
  and keys"). The page prevents each key that it handles, so no Tab
  leaves the web view for AppKit's key view loop.
- Control-C: the page's listener prevents it in every region, so the
  forwarding to the terminal does not change. One fault exists now
  and is outside this plan: the listener returns before the
  Control-C test while the rename field has the focus, so a
  Control-C there is not prevented and, by the app's rule, reaches
  koa as an interrupt. This is read from the code, not run.
- Command-O already reaches the page through the quote hook; the
  hook gets the mark case.
- Command-C: the app's menu takes it. If the web view does not
  enable Copy without a selection, copy of a marked row works only
  in a browser until an app unit lets the page's report enable the
  item. Check first, then decide.
- Command-Up and Command-Down stay the app's.

## Conflicts with existing decisions

Each is resolved by a decision of the user.

1. **One Tab stop.** Two now, and the title's three native stops go
   (decisions 7 and 8).
2. **Tab completes.** Kept; Tab leaves only when nothing can
   complete.
3. **Up starts the history.** Control-P and Control-N do
   (decision 4).
4. **Escape stops in every chat.** One Escape later from a mark or
   the widget; Control-C unchanged (decision 9).
5. **Printable keys outside a field go to the composer.** Not from a
   mark (decision 5).
6. **The widget returns every focus to the composer.** Only pointer
   actions and Return do; a keyboard focus stays.
7. **Return outside a control sends.** With a mark, Return never
   sends.
8. **No shifts of the reading position.** Kept and made stronger:
   the entry is relative to the view, a move writes the smallest
   distance, and the marked row is the anchor (decision 6).

## Later decisions (2026-12-20)

The twelve decisions made four questions. The top-level session
answered them: the recommendation on each.

1. An agent message whose text is split by work is one stop for each
   text row.
2. In the Inbox, Return on a marked row shows its topic and the user
   types there. Escape goes to the new-topic composer at the top.
   Reply fields are no stops.
3. Control-P in a draft of several lines moves the caret a line
   first and starts the history on the first line. With a completion
   open, Control-P and Control-N move its selection. Browser mode on
   Linux and Windows has no history key.
4. A printable key with the focus in the widget does nothing.

No question is open.

## Changes

The work is one feature with three units on a branch; the widget's
part changes `webview/ui/`, so it is not a pure koa unit. The
designer's states come first.

**Unit 1: the mark in a chat.**

- `koa/page/transcript/mark.ts` (new, pure): the stop test of a row
  kind, and one function that takes the view's rows, the layout, the
  view's frame, the mark and a direction, and returns the next mark
  and, when a write is needed, the anchor to navigate to. The entry
  from a composer and the "mark out of view" case are the same
  function with no mark.
- `koa/page/transcript/engine.ts`: the mark as state; the class and
  the id on the mounted row in the frame; `aria-activedescendant`;
  the marked row as the frame's anchor while the rows region is
  active and the row is in view (the hold); the fallback by seq when
  the key is gone; clear at a scope change and a reset of another
  epoch. Exports: set, move, clear, read.
- `koa/page/composer.ts`: `navigate` binds to `Ctrl-p` and `Ctrl-n`
  and is unchanged. Plain Up and Down call a new handler
  `leave(direction)` at the first or last visual line and else
  return false. The handler is in the `handlers` record, as `send`
  is. `koa/page/complete.ts` binds `Ctrl-p` and `Ctrl-n` to the
  completion's moves while it is active.
- `koa/page/page.ts`: `leave` focuses `#items` and sets the mark;
  the key listener gets one branch for the rows region (arrows,
  Home, End, Return, Escape, and the refusal of printable keys)
  before the scroll-input lines; the Escape order; the Control-Tab
  test; `quoteSelection`, `reportComposer` and the `copy` listener
  read the mark; `composerReceivesKeys` is false in the rows and
  topics regions, so the bar follows it.
- `koa/page/transcript/copy.ts`: the content of one row, by the path
  that a selection uses.
- `koa/page/page.html`, `koa/page/transcript.css`: the container's
  attributes and the marked look.

**Unit 2: Tab and the widget.**

- `koa/page/complete.ts`: the Tab binding returns false when rule 4
  of "Tab" applies, and the composer calls a handler `tab()`;
  Shift-Tab the same.
- `koa/page/topics.tsx`: remove the return of a listbox focus to the
  composer; `after` returns the focus only for a pointer action and
  for a show; the model gets a method that focuses the list, and in
  the narrow form opens the popup first.
- `webview/ui/topics-list.tsx`: the mark starts on the shown row at
  a keyboard focus; the mark moves to the next row after an archive;
  a marked row scrolls into view. `webview/ui/catalogue.tsx` gets
  the new states.
- `koa/page/transcript/row-plain.ts`: the title controls get
  `tabIndex = -1`.
- `koa/page/page.ts`: the Tab branch of the key listener.

**Unit 3: the Inbox.**

- `koa/page/transcript/mark.ts`: no thread rule; the unit checks
  that the stop test covers the Inbox's preview rows and waiting
  prompts.
- `koa/page/page.ts`: Down from the new-topic composer and Up back
  to it, the reply field's `leave`, Return that shows the row's
  topic, End, and the one return to the new-topic composer.
- `koa/page/transcript/engine.ts`: the hold beside the reply
  field's hold: one of them applies, by the active region.

**Docs**, written by the manager when the units are built:
docs/design-koa.md, "Composer, commands and queue" (keys, history,
printable keys, the bar), "The scroll contract" (the mark's moves
and its anchor), "The page" under "Topics" (Tab stops, the widget's
keys, Control-Tab, the Inbox), "Views" (Escape's order), "Kido.app
and browser embedding" (quote and copy of a mark).

## Tests

By docs/dev-koa.md, "Choose the test boundary".

- **Pure**, `koa/koa-scroll.test.ts`: the walk function. Cases: the
  entry takes the last stop in the view, not the last row; a view
  with no stop takes the nearest stop above; a move between two
  visible stops returns no anchor; a stop under the dock lands with
  its bottom at the dock; a tall stop steps inside before the mark
  moves, in both directions; a run, a command, a notice, a title, a
  reply field, the "new messages" line and the ending slot are
  skipped; a mark out of view starts from the view; a lost key falls
  to the next seq. The hold: with the marked row as the anchor, a
  taller row above it keeps the marked row's offset in `place`.
- **Library**, `webview/ui/topics-list.test.tsx`: a keyboard focus
  marks the shown row; Delete archives and marks the next row; a kid
  row is not in the walk; the mark holds the order.
- **DOM**, `koa/koa-dom.test.ts`, on the real page:
  - Up in an empty composer focuses `#items`, sets the class and
    `aria-activedescendant` on a message row, and sends no history
    request; Up in the second line of a draft moves the caret only;
    Up with a completion open moves the completion.
  - Control-P in an empty draft asks for the history and shows the
    newest entry, and Control-N restores the draft; Shift-Up in a
    typed draft extends the selection.
  - With a turn running and a mark, the first Escape sends no abort
    and focuses the editor; the second sends the abort. Control-C
    with a mark sends the abort at once.
  - A printable key with a mark changes no draft and keeps the mark;
    after Escape the same key types. Return with a mark sends no
    prompt.
  - Tab in `!` mode asks for a shell completion and keeps the focus;
    Tab after `@fi` keeps the focus; Tab in plain text focuses the
    listbox; Tab there returns. In the narrow form Tab opens the
    popup. The title's controls have `tabindex="-1"`.
  - Control-Tab from a mark shows the next topic and focuses its
    composer. A selection switch clears the mark.
  - The quote hook with a mark and no selection writes the row's
    Markdown to the draft.
  - The Inbox: Down from the new-topic composer marks the first
    message row, not a title; Down walks into the next thread;
    Return shows the row's topic.
- **Visual**, a fixture `KeyboardNav` in `koa/visual/cases.ts` with
  its actions in `koa/visual/driver.ts`: one capture for each state
  of the designer's list, light and dark. The driver also asserts
  geometry that only a browser has: the scroll position does not
  change when the mark moves between visible rows or enters from the
  composer; a stop under the dock ends flush on the dock; the marked
  row keeps its screen top when a row above it grows and when a
  thread above it in the Inbox grows; the mark shows again after a
  scroll away and back; the band's bar is absent while a mark shows.
  The assertion "Tab goes from the Inbox link to the title" is
  replaced by the two-stop rule. The snapshots are recorded once, at
  the feature's end.
- **Kido.app**: only if the Copy check needs an app change. Then
  `WebviewPaneTests` gets a case for the Copy item with a mark.
- **By hand, once**: VoiceOver reads the marked row in Kido.app.
